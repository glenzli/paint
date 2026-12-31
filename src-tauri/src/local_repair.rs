use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use infer_runtime_client::{Client, DiscoveryResolver, Error as RuntimeError};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Manager, State,
};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{oneshot, Mutex};

use crate::subject_selection::{CAPABILITY as SUBJECT_CAPABILITY, CONTRACT as SUBJECT_CONTRACT};

const EDGE: u32 = 512;
const MAX_PNG: usize = 2 * 1024 * 1024;
const CAPABILITY: &str = "infer.vision.image-completion";
const PAINT_BUNDLE_ID: &str = "com.glenzli.paint";
const CREDENTIAL_SETTING: &str = "infer-credential-path.json";
const MAX_SETTING_BYTES: u64 = 8192;

#[derive(Default)]
pub struct RepairJobs(JobSlot);

#[derive(Default)]
pub(crate) struct JobSlot(Mutex<Option<LocalJob>>);

struct LocalJob {
    id: String,
    cancel: Option<oneshot::Sender<()>>,
}

impl JobSlot {
    pub(crate) async fn begin(&self, id: String) -> Result<oneshot::Receiver<()>, String> {
        let mut active = self.0.lock().await;
        if active.is_some() {
            return Err("上一项本地任务仍在结束，请稍后再试。".into());
        }
        let (cancel, cancelled) = oneshot::channel();
        *active = Some(LocalJob {
            id,
            cancel: Some(cancel),
        });
        Ok(cancelled)
    }

    pub(crate) async fn finish(&self) {
        *self.0.lock().await = None;
    }

    pub(crate) async fn cancel(&self, id: &str) {
        let mut active = self.0.lock().await;
        if let Some(cancel) = active
            .as_mut()
            .filter(|job| job.id == id)
            .and_then(|job| job.cancel.take())
        {
            let _ = cancel.send(());
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepairStatus {
    has_credential: bool,
    offers_completion: bool,
    offers_subject_selection: bool,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join(CREDENTIAL_SETTING))
        .map_err(|error| error.to_string())
}

fn read_credential_selection(path: &Path) -> Result<Option<PathBuf>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETTING_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_SETTING_BYTES {
        return Err("本地推理连接配置过大。".into());
    }
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

pub(crate) fn credential_path(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    if let Some(path) = std::env::var_os("PAINT_INFER_CREDENTIAL_FILE") {
        return Ok(Some(path.into()));
    }
    let selected = read_credential_selection(&config_path(app)?)?;
    let preview = app
        .config()
        .identifier
        .strip_prefix(PAINT_BUNDLE_ID)
        .is_some_and(|suffix| suffix.starts_with('.'));
    if selected.is_some() || !preview || std::env::var_os("PAINT_INFER_ENDPOINT").is_some() {
        return Ok(selected);
    }
    let shared = app.path().config_dir().map_err(|error| error.to_string())?;
    read_credential_selection(&shared.join(PAINT_BUNDLE_ID).join(CREDENTIAL_SETTING))
}

pub(crate) fn client(credential: Option<PathBuf>) -> Result<Client, String> {
    let mut resolver = DiscoveryResolver::local();
    if let Ok(endpoint) = std::env::var("PAINT_INFER_ENDPOINT") {
        resolver = resolver
            .with_explicit_endpoint(endpoint)
            .map_err(|error| error.to_string())?;
    }
    let builder = Client::with_discovery(resolver);
    let builder = match credential {
        Some(path) => builder.credential_file(path),
        None => builder,
    };
    builder.build().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn local_repair_status(app: AppHandle) -> Result<RepairStatus, String> {
    let client = client(None)?;
    let catalog = tokio::time::timeout(Duration::from_secs(4), client.capabilities())
        .await
        .map_err(|_| "本机 Infer Runtime 响应超时。")?
        .map_err(|error| error.to_string())?;
    Ok(RepairStatus {
        has_credential: credential_path(&app)?.is_some_and(|path| path.is_file()),
        offers_completion: catalog
            .select_preferred(
                CAPABILITY,
                infer_runtime_client::IMAGE_COMPLETION_CAPABILITIES,
            )
            .is_ok(),
        offers_subject_selection: catalog
            .select_preferred(SUBJECT_CAPABILITY, &[SUBJECT_CONTRACT])
            .is_ok(),
    })
}

#[tauri::command]
pub async fn select_repair_credential(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_title("选择 Paint 的 Infer Runtime 凭证文件")
            .blocking_pick_file()
        else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        if !path.is_file() {
            return Err("请选择 Paint 的凭证文件。".into());
        }
        let target = config_path(&app)?;
        let directory = target.parent().ok_or("无法定位 Paint 配置目录。")?;
        fs::create_dir_all(directory).map_err(|error| error.to_string())?;
        let mut saved =
            tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
        serde_json::to_writer(&mut saved, &Some(path)).map_err(|error| error.to_string())?;
        saved
            .persist(target)
            .map_err(|error| error.error.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 33 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        return None;
    }
    Some((
        u32::from_be_bytes(bytes[16..20].try_into().ok()?),
        u32::from_be_bytes(bytes[20..24].try_into().ok()?),
    ))
}

fn valid_png(bytes: &[u8]) -> bool {
    bytes.len() <= MAX_PNG && png_dimensions(bytes) == Some((EDGE, EDGE))
}

async fn complete(client: Client, image: &[u8], mask: &[u8]) -> Result<Response, String> {
    let files = tempfile::tempdir().map_err(|error| error.to_string())?;
    let image_path = files.path().join("crop.png");
    let mask_path = files.path().join("mask.png");
    for (path, bytes) in [(&image_path, image), (&mask_path, mask)] {
        fs::File::create(path)
            .and_then(|mut file| file.write_all(bytes))
            .map_err(|error| error.to_string())?;
    }
    let source_revision = format!("paint-source:{:x}", Sha256::digest(image));
    let mask_revision = format!("paint-mask:{:x}", Sha256::digest(mask));
    let result = client
        .complete_image(
            &image_path,
            "image/png",
            &mask_path,
            &source_revision,
            &mask_revision,
            &BTreeMap::new(),
        )
        .await
        .map_err(|error| match &error {
            RuntimeError::Api { code, .. } if code == "intent_forbidden" => {
                "请在 Infer Runtime 的「Apps 与访问」为 Paint 授予 vision.complete_image 并应用配置。".into()
            }
            RuntimeError::Api { code, .. } if code == "invalid_api_key" => {
                "Paint 的本地推理凭证已失效。请在修复设置中重新选择凭证。".into()
            }
            _ => format!("本地修复失败：{error}"),
        })?;
    let raster = result.raster;
    if result.source_revision != source_revision
        || result.mask_revision != mask_revision
        || result.status != "completed"
        || result.input_coordinate_extent.width != EDGE
        || result.input_coordinate_extent.height != EDGE
        || raster.width != EDGE
        || raster.height != EDGE
        || raster.encoding != "srgb_rgb8_png_mask_bounded_v1"
        || raster.content_type != "image/png"
        || raster.data_base64.len() > MAX_PNG * 2
    {
        return Err("本地修复结果与请求不匹配。".into());
    }
    let bytes = STANDARD
        .decode(raster.data_base64)
        .map_err(|error| error.to_string())?;
    if !valid_png(&bytes) || format!("{:x}", Sha256::digest(&bytes)) != raster.sha256 {
        return Err("本地修复结果校验失败。".into());
    }
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn complete_local_repair(
    app: AppHandle,
    jobs: State<'_, RepairJobs>,
    request: Request<'_>,
) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要修复图和蒙版。".into());
    };
    let request_id = request
        .headers()
        .get("x-paint-repair-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .ok_or("修复请求编号无效。")?
        .to_owned();
    let size = u32::from_le_bytes(
        bytes
            .get(..4)
            .and_then(|value| value.try_into().ok())
            .ok_or("修复图数据不完整。")?,
    ) as usize;
    if size > MAX_PNG || bytes.len() > MAX_PNG * 2 + 4 || bytes.len() <= 4 + size {
        return Err("修复图数据大小无效。".into());
    }
    let (image, mask) = bytes[4..].split_at(size);
    if !valid_png(image) || !valid_png(mask) {
        return Err("本地模型需要 512 × 512 的 PNG 图像和蒙版。".into());
    }
    let credential = credential_path(&app)?.ok_or("请先为 Paint 选择本地推理凭证。")?;
    let client = client(Some(credential))?;
    let cancelled = jobs.0.begin(request_id).await?;
    let result = tokio::select! {
        _ = cancelled => Err("本地修复已取消。".into()),
        result = tokio::time::timeout(Duration::from_secs(120), complete(client, image, mask)) => {
            result.unwrap_or_else(|_| Err("本地修复超时。".into()))
        }
    };
    jobs.0.finish().await;
    result
}

#[tauri::command]
pub async fn cancel_local_repair(
    jobs: State<'_, RepairJobs>,
    request_id: String,
) -> Result<(), String> {
    jobs.0.cancel(&request_id).await;
    Ok(())
}
