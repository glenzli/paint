use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tokio::{process::Command, time::timeout};

use super::transport::automatic_executables;

#[derive(Default, Deserialize, Serialize)]
struct RuntimeConfig {
    executable: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRuntime {
    source: &'static str,
    executable: Option<PathBuf>,
    available: bool,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|directory| directory.join("codex-runtime.json"))
        .map_err(|error| error.to_string())
}

fn read_config(app: &AppHandle) -> Result<RuntimeConfig, String> {
    match fs::read(config_path(app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|_| "无法读取 Codex 路径设置，请恢复自动查找。".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(RuntimeConfig::default()),
        Err(error) => Err(error.to_string()),
    }
}

fn environment_executable() -> Option<PathBuf> {
    env::var_os("PAINT_CODEX_BIN")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

pub(super) fn executable_override(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    if let Some(executable) = environment_executable() {
        return Ok(Some(executable));
    }
    Ok(read_config(app)?.executable)
}

pub(super) fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
    if !path.is_absolute() || !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[tauri::command]
pub fn codex_runtime(app: AppHandle) -> Result<CodexRuntime, String> {
    let (source, executable) = if let Some(path) = environment_executable() {
        ("environment", Some(path))
    } else if let Some(path) = read_config(&app)?.executable {
        ("custom", Some(path))
    } else {
        (
            "automatic",
            automatic_executables()
                .into_iter()
                .find(|path| is_executable(path)),
        )
    };
    Ok(CodexRuntime {
        source,
        available: executable.as_deref().is_some_and(is_executable),
        executable,
    })
}

fn write_config(app: &AppHandle, executable: Option<PathBuf>) -> Result<CodexRuntime, String> {
    let path = config_path(app)?;
    let parent = path.parent().ok_or("设置目录无效。")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let bytes =
        serde_json::to_vec(&RuntimeConfig { executable }).map_err(|error| error.to_string())?;
    crate::write_atomically(&path, &bytes).map_err(|error| error.to_string())?;
    let _ = app.emit("paint-codex-runtime-changed", ());
    codex_runtime(app.clone())
}

#[tauri::command]
pub async fn choose_codex_executable(app: AppHandle) -> Result<Option<CodexRuntime>, String> {
    let picker = app.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        picker
            .dialog()
            .file()
            .set_title("选择 Codex CLI 可执行文件")
            .blocking_pick_file()
            .map(|path| path.into_path().map_err(|error| error.to_string()))
            .transpose()
    })
    .await
    .map_err(|error| error.to_string())??;
    let Some(path) = path else {
        return Ok(None);
    };
    if !is_executable(&path) {
        return Err("请选择可运行的 Codex CLI 文件。".into());
    }
    let output = timeout(
        Duration::from_secs(5),
        Command::new(&path)
            .arg("--version")
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "检查 Codex CLI 版本超时。")?
    .map_err(|error| error.to_string())?;
    if !output.status.success()
        || !String::from_utf8_lossy(&output.stdout)
            .trim_start()
            .starts_with("codex-cli ")
    {
        return Err("所选文件未返回 Codex CLI 版本。".into());
    }
    write_config(&app, Some(path)).map(Some)
}

#[tauri::command]
pub fn reset_codex_executable(app: AppHandle) -> Result<CodexRuntime, String> {
    write_config(&app, None)
}
