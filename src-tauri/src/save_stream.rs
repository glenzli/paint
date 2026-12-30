use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager,
};
use tempfile::{Builder, NamedTempFile};

const MAX_CHUNK: usize = 4 * 1024 * 1024;
const MAX_COPY: usize = 16 * 1024 * 1024;

#[derive(Default)]
pub struct Streams {
    next_id: AtomicU32,
    files: Mutex<HashMap<u32, Pending>>,
}

struct Pending {
    target: PathBuf,
    temporary: NamedTempFile,
    length: usize,
    limit: usize,
    recovery: bool,
    spool: Option<Spool>,
}

struct Spool {
    file: File,
    length: usize,
}

impl Pending {
    fn reserve(&self, length: usize, more: usize) -> Result<(), String> {
        if more > self.limit - length {
            return Err(format!("文件超过 {} MiB。", self.limit / (1024 * 1024)));
        }
        Ok(())
    }
}

#[derive(serde::Serialize)]
pub struct Ticket {
    id: u32,
    name: String,
}

fn start(app: &AppHandle, target: PathBuf, recovery: bool, limit: usize) -> Result<Ticket, String> {
    let name = target
        .file_name()
        .ok_or("文件名无效")?
        .to_string_lossy()
        .into_owned();
    let parent = target.parent().ok_or("保存位置无效")?;
    if recovery {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let streams = app.state::<Streams>();
    let mut files = streams.files.lock().map_err(|error| error.to_string())?;
    if files
        .values()
        .any(|file| file.recovery == recovery || file.target == target)
    {
        return Err("已有一份文件正在保存。".into());
    }
    let temporary = Builder::new()
        .prefix(".paint-save-")
        .tempfile_in(parent)
        .map_err(|error| error.to_string())?;
    let id = streams.next_id.fetch_add(1, Ordering::Relaxed);
    files.insert(
        id,
        Pending {
            target,
            temporary,
            length: 0,
            limit,
            recovery,
            spool: None,
        },
    );
    Ok(Ticket { id, name })
}

#[tauri::command]
pub async fn start_file_stream(app: AppHandle, name: String) -> Result<Option<Ticket>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let limit = if name.ends_with(".paint") {
            crate::MAX_PROJECT_BYTES
        } else if name.ends_with(".psb") {
            crate::MAX_PSB_BYTES
        } else {
            crate::MAX_FILE_BYTES
        };
        crate::file_destination(&app, name)?
            .map(|target| start(&app, target, false, limit))
            .transpose()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn start_recovery_stream(app: AppHandle) -> Result<Ticket, String> {
    tauri::async_runtime::spawn_blocking(move || {
        start(
            &app,
            crate::recovery::draft_path(&app)?,
            true,
            crate::recovery::MAX_PACKET,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn append_file_stream(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let (id, bytes) = file_packet(request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut files = streams.files.lock().map_err(|error| error.to_string())?;
        let file = files.get_mut(&id).ok_or("保存已结束。")?;
        file.reserve(file.length, bytes.len())?;
        file.temporary
            .write_all(&bytes)
            .map_err(|error| error.to_string())?;
        file.length += bytes.len();
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn file_packet(request: Request<'_>) -> Result<(u32, Vec<u8>), String> {
    let InvokeBody::Raw(packet) = request.body() else {
        return Err("需要二进制文件数据。".into());
    };
    if packet.len() <= 4 || packet.len() > 4 + MAX_CHUNK {
        return Err("文件数据分块大小无效。".into());
    }
    let id = u32::from_le_bytes(packet[..4].try_into().unwrap());
    Ok((id, packet[4..].to_vec()))
}

#[tauri::command]
pub async fn stage_file_stream_chunk(
    app: AppHandle,
    request: Request<'_>,
) -> Result<usize, String> {
    let (id, bytes) = file_packet(request)?;
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut files = streams.files.lock().map_err(|error| error.to_string())?;
        let file = files.get_mut(&id).ok_or("保存已结束。")?;
        if file.recovery {
            return Err("自动保存不接受暂存数据。".into());
        }
        let offset = file.spool.as_ref().map_or(0, |spool| spool.length);
        file.reserve(offset, bytes.len())?;
        if file.spool.is_none() {
            let parent = file.target.parent().ok_or("保存位置无效")?;
            let spool = tempfile::tempfile_in(parent).map_err(|error| error.to_string())?;
            file.spool = Some(Spool {
                file: spool,
                length: 0,
            });
        }
        let spool = file.spool.as_mut().unwrap();
        spool
            .file
            .seek(SeekFrom::Start(offset as u64))
            .and_then(|_| spool.file.write_all(&bytes))
            .map_err(|error| error.to_string())?;
        spool.length += bytes.len();
        Ok(offset)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn copy_file_stream_range(
    app: AppHandle,
    id: u32,
    offset: usize,
    length: usize,
) -> Result<(), String> {
    if length == 0 || length > MAX_COPY {
        return Err("暂存分块大小无效。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut files = streams.files.lock().map_err(|error| error.to_string())?;
        let file = files.get_mut(&id).ok_or("保存已结束。")?;
        file.reserve(file.length, length)?;
        let spool = file.spool.as_mut().ok_or("保存没有可读取的暂存数据。")?;
        if offset > spool.length || length > spool.length - offset {
            return Err("暂存数据范围无效。".into());
        }
        spool
            .file
            .seek(SeekFrom::Start(offset as u64))
            .map_err(|error| error.to_string())?;
        let copied = io::copy(
            &mut (&mut spool.file).take(length as u64),
            file.temporary.as_file_mut(),
        )
        .map_err(|error| error.to_string())?;
        if copied != length as u64 {
            return Err("暂存文件内容不完整。".into());
        }
        file.length += length;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn finish_file_stream(app: AppHandle, id: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut file = streams
            .files
            .lock()
            .map_err(|error| error.to_string())?
            .remove(&id)
            .ok_or("保存已结束。")?;
        if file.length == 0 {
            return Err("文件内容不完整。".into());
        }
        if file.recovery {
            let prefix_len = file.length.min(crate::recovery::MAX_PREFIX);
            let mut prefix = vec![0; prefix_len];
            file.temporary
                .rewind()
                .and_then(|()| file.temporary.read_exact(&mut prefix))
                .map_err(|error| error.to_string())?;
            crate::recovery::validate_prefix(&prefix, file.length)?;
        }
        file.temporary
            .as_file()
            .sync_all()
            .map_err(|error| error.to_string())?;
        file.temporary
            .persist(&file.target)
            .map_err(|error| error.error.to_string())?;
        #[cfg(unix)]
        if file.recovery {
            if let Some(parent) = file.target.parent() {
                File::open(parent)
                    .and_then(|directory| directory.sync_all())
                    .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_file_stream(app: AppHandle, id: u32) -> Result<(), String> {
    app.state::<Streams>()
        .files
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&id);
    Ok(())
}
