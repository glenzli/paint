use std::{
    fs::{self, File},
    io::{self, Read, Seek},
    path::PathBuf,
};

use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager,
};

use crate::{read_stream, write_atomically, MAX_FILE_BYTES, MAX_PROJECT_BYTES};

const MAGIC: &[u8; 4] = b"PRD1";
const HEADER: usize = 6;
const MAX_LAYER_ID: usize = 1024;
pub(super) const MAX_PACKET: usize = HEADER + MAX_LAYER_ID + MAX_PROJECT_BYTES;
pub(super) const MAX_PREFIX: usize = HEADER + MAX_LAYER_ID + 8;

pub(super) fn draft_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|directory| directory.join("recovery").join("latest.paintdraft"))
        .map_err(|error| error.to_string())
}

fn validate(bytes: &[u8]) -> Result<(), String> {
    validate_prefix(bytes, bytes.len())
}

pub(super) fn validate_prefix(bytes: &[u8], total: usize) -> Result<(), String> {
    if bytes.len() < HEADER || total > MAX_PACKET || !bytes.starts_with(MAGIC) {
        return Err("自动保存副本格式无效。".into());
    }
    let id_length = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    let project_start = HEADER + id_length;
    if id_length > MAX_LAYER_ID || project_start + 8 > bytes.len() {
        return Err("自动保存副本不完整。".into());
    }
    if std::str::from_utf8(&bytes[HEADER..project_start]).is_err()
        || total - project_start > MAX_PROJECT_BYTES
        || !bytes[project_start..].starts_with(b"PNT1")
    {
        return Err("自动保存副本中的项目无效。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn read_recovery(app: AppHandle) -> Result<Option<read_stream::Ticket>, String> {
    let path = draft_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        let total = usize::try_from(file.metadata().map_err(|error| error.to_string())?.len())
            .map_err(|_| "自动保存副本太大。")?;
        let mut prefix = vec![0; total.min(MAX_PREFIX)];
        file.read_exact(&mut prefix).map_err(|error| error.to_string())?;
        validate_prefix(&prefix, total)?;
        file.rewind().map_err(|error| error.to_string())?;
        read_stream::start(&app, file, "latest.paintdraft".into(), MAX_PACKET).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn write_recovery(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要自动保存的二进制项目。".into());
    };
    if bytes.len() > HEADER + MAX_LAYER_ID + MAX_FILE_BYTES {
        return Err("请分块写入大型自动保存副本。".into());
    }
    validate(bytes)?;
    let path = draft_path(&app)?;
    let bytes = bytes.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        let parent = path.parent().ok_or("自动保存位置无效。")?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        write_atomically(&path, &bytes).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| error.to_string())?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn clear_recovery(app: AppHandle) -> Result<(), String> {
    let path = draft_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || match fs::remove_file(&path) {
        Ok(()) => {
            #[cfg(unix)]
            if let Some(parent) = path.parent() {
                File::open(parent)
                    .and_then(|directory| directory.sync_all())
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    })
    .await
    .map_err(|error| error.to_string())?
}
