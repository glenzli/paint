use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};
use tauri::{ipc::Response, AppHandle, Manager};

const CHUNK: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct Streams {
    next_id: AtomicU32,
    files: Mutex<HashMap<u32, Pending>>,
}

struct Pending {
    file: File,
    length: usize,
    offset: usize,
}

impl Pending {
    fn read(&mut self, offset: usize, length: usize) -> Result<Response, String> {
        if length > CHUNK || offset > self.length || length > self.length - offset {
            return Err("文件读取范围无效。".into());
        }
        self.file
            .seek(SeekFrom::Start(offset as u64))
            .map_err(|error| error.to_string())?;
        let mut bytes = vec![0; length];
        self.file
            .read_exact(&mut bytes)
            .map_err(|error| error.to_string())?;
        Ok(Response::new(bytes))
    }
}

#[derive(serde::Serialize)]
pub struct Ticket {
    id: u32,
    name: String,
    length: usize,
}

pub(super) fn start(
    app: &AppHandle,
    file: File,
    name: String,
    limit: usize,
) -> Result<Ticket, String> {
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("所选路径不是文件。".into());
    }
    if metadata.len() > limit as u64 {
        return Err(format!("文件超过 {} MiB。", limit / (1024 * 1024)));
    }
    let length = metadata.len() as usize;
    let streams = app.state::<Streams>();
    let mut files = streams.files.lock().map_err(|error| error.to_string())?;
    let id = streams.next_id.fetch_add(1, Ordering::Relaxed);
    files.insert(
        id,
        Pending {
            file,
            length,
            offset: 0,
        },
    );
    Ok(Ticket { id, name, length })
}

#[tauri::command]
pub async fn read_file_stream_chunk(app: AppHandle, id: u32) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut files = streams.files.lock().map_err(|error| error.to_string())?;
        let input = files.get_mut(&id).ok_or("文件读取已结束。")?;
        let length = (input.length - input.offset).min(CHUNK);
        let response = input.read(input.offset, length)?;
        input.offset += length;
        Ok(response)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn read_file_stream_range(
    app: AppHandle,
    id: u32,
    offset: usize,
    length: usize,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let streams = app.state::<Streams>();
        let mut files = streams.files.lock().map_err(|error| error.to_string())?;
        files
            .get_mut(&id)
            .ok_or("文件读取已结束。")?
            .read(offset, length)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn close_file_read(app: AppHandle, id: u32) -> Result<(), String> {
    app.state::<Streams>()
        .files
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&id);
    Ok(())
}
