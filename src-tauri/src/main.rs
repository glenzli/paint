#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod codex;
mod local_repair;
mod subject_selection;

use std::{
    fs::File,
    io::{Read, Write},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const MAX_FILE_BYTES: usize = 512 * 1024 * 1024;
const IMAGES: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "avif", "bmp", "gif", "tif", "tiff",
];

#[tauri::command]
async fn open_file(app: AppHandle, kind: String) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file();
        let dialog = match kind.as_str() {
            "image" => dialog.add_filter("图片", IMAGES),
            "proposal" => dialog.add_filter("画布提案", &["json"]),
            "lut" => dialog.add_filter("三维颜色查找表", &["cube"]),
            _ => dialog.add_filter("Paint 项目与图片", &[&["paintdoc"], IMAGES].concat()),
        };
        let Some(path) = dialog.blocking_pick_file() else {
            return Ok(Response::new(Vec::<u8>::new()));
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        let name = path.file_name().ok_or("文件名无效")?.to_string_lossy();
        let name_length = u16::try_from(name.len()).map_err(|_| "文件名过长")?;
        let file = File::open(&path).map_err(|error| error.to_string())?;
        let mut packet = Vec::new();
        packet.extend_from_slice(&name_length.to_le_bytes());
        packet.extend_from_slice(name.as_bytes());
        file.take(MAX_FILE_BYTES as u64 + 1)
            .read_to_end(&mut packet)
            .map_err(|error| error.to_string())?;
        if packet.len() - 2 - name.len() > MAX_FILE_BYTES {
            return Err("文件超过 512 MB".into());
        }
        Ok(Response::new(packet))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn save_file(app: AppHandle, request: Request<'_>) -> Result<Option<String>, String> {
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("需要二进制文件数据".into());
    };
    if raw.len() < 2 || raw.len() > MAX_FILE_BYTES + u16::MAX as usize + 2 {
        return Err("文件数据大小无效".into());
    }
    let name_end = 2 + u16::from_le_bytes([raw[0], raw[1]]) as usize;
    let name = std::str::from_utf8(raw.get(2..name_end).ok_or("文件名数据不完整")?)
        .map_err(|error| error.to_string())?
        .replace(['/', '\\', '\0'], "-");
    let (description, extension) = match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("paintdoc") => ("Paint 项目", "paintdoc"),
        Some("png") => ("PNG 图片", "png"),
        Some("jpg") => ("JPEG 图片", "jpg"),
        _ => return Err("文件扩展名无效".into()),
    };
    let bytes = raw.get(name_end..).ok_or("文件内容不完整")?.to_vec();
    if bytes.is_empty() || bytes.len() > MAX_FILE_BYTES {
        return Err("文件数据大小无效".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(name)
            .add_filter(description, &[extension])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        let saved_name = path
            .file_name()
            .ok_or("文件名无效")?
            .to_string_lossy()
            .into_owned();
        let parent = path.parent().ok_or("保存位置无效")?;
        let mut file =
            tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        file.as_file()
            .sync_all()
            .map_err(|error| error.to_string())?;
        file.persist(path)
            .map_err(|error| error.error.to_string())?;
        Ok(Some(saved_name))
    })
    .await
    .map_err(|error| error.to_string())?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(codex::CodexSessions::default())
        .manage(local_repair::RepairJobs::default())
        .manage(subject_selection::SubjectJobs::default())
        .invoke_handler(tauri::generate_handler![
            open_file,
            save_file,
            confirm_discard,
            codex::codex_models,
            codex::codex_chat,
            codex::codex_cancel,
            codex::codex_forget,
            local_repair::local_repair_status,
            local_repair::select_repair_credential,
            local_repair::complete_local_repair,
            local_repair::cancel_local_repair,
            subject_selection::select_local_subject,
            subject_selection::cancel_local_subject
        ])
        .run(tauri::generate_context!())
        .expect("could not start Paint");
}

#[tauri::command]
async fn confirm_discard(app: AppHandle, close: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message("画布有未保存的更改。")
            .title("放弃未保存的更改？")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                if close {
                    "关闭窗口"
                } else {
                    "切换文档"
                }
                .into(),
                "继续编辑".into(),
            ))
            .blocking_show()
    })
    .await
    .map_err(|error| error.to_string())
}
