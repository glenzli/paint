use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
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
    file: Arc<Mutex<File>>,
    length: usize,
    offset: usize,
    snapshot: bool,
}

impl Pending {
    fn read(&mut self, offset: usize, length: usize) -> Result<Response, String> {
        if length > CHUNK || offset > self.length || length > self.length - offset {
            return Err("文件读取范围无效。".into());
        }
        let mut file = self.file.lock().map_err(|error| error.to_string())?;
        file.seek(SeekFrom::Start(offset as u64))
            .map_err(|error| error.to_string())?;
        let mut bytes = vec![0; length];
        file.read_exact(&mut bytes)
            .map_err(|error| error.to_string())?;
        Ok(Response::new(bytes))
    }
}

#[derive(serde::Serialize)]
pub struct Ticket {
    id: u32,
    name: String,
    length: usize,
    snapshot: bool,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileRange {
    pub file_id: u32,
    pub offset: usize,
    pub size: usize,
}

pub(super) struct SnapshotRange {
    file: Arc<Mutex<File>>,
    offset: usize,
    size: usize,
}

impl SnapshotRange {
    pub fn copy_to(&self, output: &mut impl Write) -> io::Result<()> {
        let mut file = self
            .file
            .lock()
            .map_err(|error| io::Error::other(error.to_string()))?;
        file.seek(SeekFrom::Start(self.offset as u64))?;
        if io::copy(&mut (&mut *file).take(self.size as u64), output)? != self.size as u64 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "项目资源不完整。",
            ));
        }
        Ok(())
    }
}

pub(super) fn snapshot_range(app: &AppHandle, range: &FileRange) -> Result<SnapshotRange, String> {
    let streams = app.state::<Streams>();
    let files = streams.files.lock().map_err(|error| error.to_string())?;
    let input = files
        .get(&range.file_id)
        .filter(|input| input.snapshot)
        .ok_or("项目源文件已关闭。")?;
    if range.offset > input.length || range.size > input.length - range.offset || range.size == 0 {
        return Err("项目资源读取范围无效。".into());
    }
    Ok(SnapshotRange {
        file: Arc::clone(&input.file),
        offset: range.offset,
        size: range.size,
    })
}

#[cfg(target_os = "macos")]
fn project_snapshot(source: &File) -> io::Result<File> {
    // The open clone remains readable after removing its directory entry, including
    // when the user overwrites, moves or deletes the original project.
    let directory = tempfile::tempdir()?;
    let parent = File::open(directory.path())?;
    let name = "source.paint";
    rustix::fs::fclonefileat(source, &parent, name, rustix::fs::CloneFlags::empty())?;
    File::open(directory.path().join(name))
}

pub(super) fn start(
    app: &AppHandle,
    file: File,
    name: String,
    limit: usize,
) -> Result<Ticket, String> {
    start_read(app, file, name, limit, false)
}

pub(super) fn start_project(
    app: &AppHandle,
    file: File,
    name: String,
    limit: usize,
) -> Result<Ticket, String> {
    start_read(app, file, name, limit, true)
}

fn start_read(
    app: &AppHandle,
    file: File,
    name: String,
    limit: usize,
    project: bool,
) -> Result<Ticket, String> {
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() {
        return Err("所选路径不是文件。".into());
    }
    if metadata.len() > limit as u64 {
        return Err(format!("文件超过 {} MiB。", limit / (1024 * 1024)));
    }
    #[cfg(target_os = "macos")]
    let clone = project.then(|| project_snapshot(&file).ok()).flatten();
    #[cfg(not(target_os = "macos"))]
    let clone = {
        let _ = project;
        None::<File>
    };
    let snapshot = clone.is_some();
    let length = clone
        .as_ref()
        .map_or(Ok(metadata.len()), |clone| {
            clone.metadata().map(|info| info.len())
        })
        .map_err(|error| error.to_string())?;
    if length > limit as u64 {
        return Err(format!("文件超过 {} MiB。", limit / (1024 * 1024)));
    }
    let length = length as usize;
    let streams = app.state::<Streams>();
    let mut files = streams.files.lock().map_err(|error| error.to_string())?;
    let id = streams.next_id.fetch_add(1, Ordering::Relaxed);
    files.insert(
        id,
        Pending {
            file: Arc::new(Mutex::new(clone.unwrap_or(file))),
            length,
            offset: 0,
            snapshot,
        },
    );
    Ok(Ticket {
        id,
        name,
        length,
        snapshot,
    })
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

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::recovery_store::{Asset, Catalog, Reader, Update};
    use std::fs;

    #[test]
    fn copies_a_pinned_project_range_into_independent_recovery() {
        let directory = tempfile::tempdir().unwrap();
        let project = directory.path().join("original.paint");
        fs::write(&project, b"header original payload").unwrap();
        let clone = match project_snapshot(&File::open(&project).unwrap()) {
            Ok(clone) => clone,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Unsupported | io::ErrorKind::CrossesDevices
                ) =>
            {
                return
            }
            Err(error) => panic!("clone failed: {error}"),
        };
        // Overwrite the original in place, rather than just replacing its directory entry.
        fs::write(&project, b"header CHANGED! payload").unwrap();
        let range = SnapshotRange {
            file: Arc::new(Mutex::new(clone)),
            offset: 7,
            size: 8,
        };
        let prefix = b"PNT1\x02\x00\x00\x00{}";
        let root = directory.path().join("recovery");
        let mut update = Update::start(
            &root,
            Catalog {
                selected_id: "ink".into(),
                assets: vec![Asset {
                    id: format!("{:032x}", 1),
                    size: 8,
                }],
            },
            prefix.len(),
        )
        .unwrap();
        update.copy_sources(&HashMap::from([(0, range)])).unwrap();
        assert!(update.missing().is_empty());
        update.append(prefix).unwrap();
        let receipt = update.commit(&root.join("latest.paintdraft")).unwrap();
        assert_eq!(
            (
                receipt.source_bytes,
                receipt.asset_bytes,
                receipt.new_assets
            ),
            (8, 8, 1)
        );
        fs::remove_file(project).unwrap();
        let mut reader = Reader::open(&root).unwrap().unwrap();
        assert_eq!(reader.read(0, 0, 8).unwrap(), b"original");
    }
}
