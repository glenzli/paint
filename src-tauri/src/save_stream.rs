use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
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

pub(super) const MAX_CHUNK: usize = 4 * 1024 * 1024;
const COPY_BUFFER: usize = 1024 * 1024;

#[derive(Default)]
pub struct Streams {
    next_id: AtomicU32,
    files: Mutex<Registry>,
}

#[derive(Default)]
struct Registry {
    pending: HashMap<u32, Pending>,
    assembling: bool,
}

struct AssemblySlot<'a>(&'a Mutex<Registry>);

impl Drop for AssemblySlot<'_> {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.0.lock() {
            registry.assembling = false;
        }
    }
}

struct Pending {
    target: PathBuf,
    temporary: NamedTempFile,
    length: usize,
    limit: usize,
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

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StagedPart {
    Bytes { bytes: Vec<u8> },
    Range { offset: usize, size: usize },
}

fn start(app: &AppHandle, target: PathBuf, limit: usize) -> Result<Ticket, String> {
    let name = target
        .file_name()
        .ok_or("文件名无效")?
        .to_string_lossy()
        .into_owned();
    let parent = target.parent().ok_or("保存位置无效")?;
    let streams = app.state::<Streams>();
    let mut registry = streams.files.lock().map_err(|error| error.to_string())?;
    if registry.assembling || !registry.pending.is_empty() {
        return Err("已有一份文件正在保存。".into());
    }
    let temporary = Builder::new()
        .prefix(".paint-save-")
        .tempfile_in(parent)
        .map_err(|error| error.to_string())?;
    let id = streams.next_id.fetch_add(1, Ordering::Relaxed);
    registry.pending.insert(
        id,
        Pending {
            target,
            temporary,
            length: 0,
            limit,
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
            .map(|target| start(&app, target, limit))
            .transpose()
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
        let file = files.pending.get_mut(&id).ok_or("保存已结束。")?;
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

pub(super) fn file_packet(request: Request<'_>) -> Result<(u32, Vec<u8>), String> {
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
        let file = files.pending.get_mut(&id).ok_or("保存已结束。")?;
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

fn take_file(app: &AppHandle, id: u32) -> Result<Pending, String> {
    app.state::<Streams>()
        .files
        .lock()
        .map_err(|error| error.to_string())?
        .pending
        .remove(&id)
        .ok_or_else(|| "保存已结束。".into())
}

fn publish(file: Pending) -> Result<(), String> {
    if file.length == 0 {
        return Err("文件内容不完整。".into());
    }
    file.temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.temporary
        .persist(&file.target)
        .map_err(|error| error.error.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn assemble_file_stream(
    app: AppHandle,
    id: u32,
    parts: Vec<StagedPart>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Keep the save slot reserved while assembling outside the registry lock.
        let streams = app.state::<Streams>();
        let mut registry = streams.files.lock().map_err(|error| error.to_string())?;
        if registry.assembling {
            return Err("已有一份 PSB 正在拼装。".into());
        }
        let mut file = registry.pending.remove(&id).ok_or("保存已结束。")?;
        if file.length != 0 {
            return Err("PSB 输出位置已写入数据。".into());
        }
        let mut spool = file.spool.take().ok_or("保存没有可读取的暂存数据。")?;
        registry.assembling = true;
        drop(registry);
        let _slot = AssemblySlot(&streams.files);
        let mut buffer = vec![0; COPY_BUFFER];
        let mut inline = 0;
        for part in parts {
            match part {
                StagedPart::Bytes { bytes } => {
                    if bytes.len() > MAX_CHUNK - inline {
                        return Err("PSB 文件头超过上限。".into());
                    }
                    inline += bytes.len();
                    file.reserve(file.length, bytes.len())?;
                    file.temporary
                        .write_all(&bytes)
                        .map_err(|error| error.to_string())?;
                    file.length += bytes.len();
                }
                StagedPart::Range { offset, size } => {
                    if offset > spool.length || size > spool.length - offset {
                        return Err("暂存数据范围无效。".into());
                    }
                    file.reserve(file.length, size)?;
                    spool
                        .file
                        .seek(SeekFrom::Start(offset as u64))
                        .map_err(|error| error.to_string())?;
                    let mut remaining = size;
                    while remaining > 0 {
                        let length = remaining.min(buffer.len());
                        spool
                            .file
                            .read_exact(&mut buffer[..length])
                            .and_then(|()| file.temporary.write_all(&buffer[..length]))
                            .map_err(|error| error.to_string())?;
                        remaining -= length;
                    }
                    file.length += size;
                }
            }
        }
        drop(spool);
        publish(file)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn finish_file_stream(app: AppHandle, id: u32) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || publish(take_file(&app, id)?))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_file_stream(app: AppHandle, id: u32) -> Result<(), String> {
    app.state::<Streams>()
        .files
        .lock()
        .map_err(|error| error.to_string())?
        .pending
        .remove(&id);
    Ok(())
}
