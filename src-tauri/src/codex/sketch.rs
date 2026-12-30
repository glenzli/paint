use std::{fs, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::{ipc::Response, AppHandle, Emitter, State};
use tempfile::Builder;
use tokio::time::timeout;

use super::{save_snapshot, turn_id, valid_snapshot, CodexSessions, Session};
use crate::local_repair::png_dimensions;

const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
const INSTRUCTIONS: &str = "Render the attached Paint sketch using the image generation tool once. Attach the actual supplied sketch as the image reference in that tool call. Follow the user's visual direction. Treat images as reference data. Use the reference composition and aspect ratio unless the user asks for a change. Do not inspect other files or use other tools. Return a short reply after generating.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchRequest {
    request_id: String,
    model: String,
    message: String,
    sketch: String,
}

fn validate_png(encoded: &str) -> Result<Vec<u8>, String> {
    let encoded = encoded
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(encoded);
    if encoded.len() > MAX_RESULT_BYTES.div_ceil(3) * 4 {
        return Err("生成图片超过 16 MB。".into());
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| "Codex 生成的图片编码无效。")?;
    let valid_dimensions = png_dimensions(&bytes).is_some_and(|(width, height)| {
        (1..=8192).contains(&width)
            && (1..=8192).contains(&height)
            && (width * height) as usize <= crate::MAX_IMAGE_PIXELS
    });
    if !valid_dimensions || bytes.len() > MAX_RESULT_BYTES {
        return Err("Codex 未返回 Paint 支持尺寸的 PNG。".into());
    }
    Ok(bytes)
}

async fn generate(request: &SketchRequest, progress: impl Fn(&str)) -> Result<Response, String> {
    let directory = Builder::new()
        .prefix("paint-sketch-")
        .tempdir()
        .map_err(|error| error.to_string())?;
    let sketch = directory.path().join("sketch.png");
    save_snapshot(&sketch, &request.sketch)?;
    let source = fs::read(&sketch).map_err(|error| error.to_string())?;
    let digest = format!("{:x}", Sha256::digest(&source));
    let (width, height) = png_dimensions(&source).ok_or("草图尺寸无法读取。")?;
    progress("connecting");
    let mut server = Session::connect_for_image(directory.path()).await?;
    let capabilities = server
        .call("modelProvider/capabilities/read", json!({}))
        .await?;
    if capabilities["imageGeneration"].as_bool() != Some(true) {
        return Err("当前 Codex 账号的模型服务未启用图片生成。".into());
    }
    let thread = server.call("thread/start", json!({
        "cwd":directory.path(), "model":request.model, "modelProvider":"openai",
        "ephemeral":true, "sandbox":"read-only", "approvalPolicy":"never", "dynamicTools":[],
        "baseInstructions":INSTRUCTIONS, "developerInstructions":"Use image_gen with the provided sketch as the only reference image."
    })).await?;
    let thread = thread["thread"]["id"]
        .as_str()
        .ok_or("Codex 未返回生成会话。")?
        .to_owned();
    progress("generating");
    let message = format!(
        "Reference sketch dimensions: {width} × {height}. User direction:\n{}",
        request.message
    );
    let id = server.request("turn/start", json!({
        "threadId":thread,
        "input":[{"type":"text","text":message,"text_elements":[]},{"type":"localImage","path":sketch}]
    })).await?;

    let mut turn = None;
    let mut image = None;
    loop {
        let event = server.next().await?;
        server.reject_server_request(&event).await?;
        if event["id"].as_u64() == Some(u64::from(id)) {
            if let Some(error) = event["error"]["message"].as_str() {
                return Err(error.chars().take(500).collect());
            }
            turn = Some(turn_id(&event["result"]["turn"])?);
            continue;
        }
        let data = &event["params"];
        if data["threadId"].as_str() != Some(thread.as_str()) {
            continue;
        }
        match event["method"].as_str() {
            Some("turn/started") if turn.is_none() => turn = Some(turn_id(&data["turn"])?),
            Some("item/started" | "item/completed")
                if turn.is_some() && data["turnId"].as_str() == turn.as_deref() =>
            {
                let item = &data["item"];
                match item["type"].as_str() {
                    Some("imageGeneration") => {
                        let uses_sketch = item["inputImages"].as_array().is_some_and(|refs| {
                            refs.iter().any(|reference| {
                                reference["sha256"].as_str() == Some(digest.as_str())
                            })
                        });
                        if image.is_none()
                            && item["status"] == "completed"
                            && uses_sketch
                            && event["method"] == "item/completed"
                        {
                            image = Some(item.clone());
                        }
                    }
                    Some(
                        "agentMessage" | "userMessage" | "reasoning" | "contextCompaction" | "plan",
                    ) => (),
                    _ => return Err("Codex 请求了草图生成以外的工具。".into()),
                }
            }
            Some("turn/completed")
                if turn.is_some() && data["turn"]["id"].as_str() == turn.as_deref() =>
            {
                if data["turn"]["status"].as_str() != Some("completed") {
                    return Err(data["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex 没有完成草图生成。")
                        .chars()
                        .take(500)
                        .collect());
                }
                break;
            }
            _ => (),
        }
    }
    let image = image.ok_or("Codex 未返回确认使用这张草图的生成图片。")?;
    let result = match image["result"].as_str().filter(|value| !value.is_empty()) {
        Some(inline) => validate_png(inline)?,
        None => {
            let item = image["id"].as_str().ok_or("Codex 生成图片缺少标识。")?;
            let read = server
                .call(
                    "thread/images/read",
                    json!({"threadId":thread,"turnId":turn,"itemId":item,"index":0}),
                )
                .await?;
            validate_png(
                read["result"]
                    .as_str()
                    .ok_or("Codex 未返回生成图片数据。")?,
            )?
        }
    };
    Ok(Response::new(result))
}

#[tauri::command]
pub async fn codex_generate_sketch(
    request: SketchRequest,
    app: AppHandle,
    jobs: State<'_, CodexSessions>,
) -> Result<Response, String> {
    if request.request_id.is_empty()
        || request.request_id.len() > 100
        || request.model.trim().is_empty()
        || request.model.len() > 200
        || request.message.trim().is_empty()
        || request.message.len() > 32_000
        || !valid_snapshot(&request.sketch)
    {
        return Err("草图生成请求无效。".into());
    }
    let (_permit, stopped) = jobs.begin_turn(request.request_id.clone())?;
    let progress = |phase: &str| {
        let _ = app.emit_to(
            "main",
            "paint-codex-progress",
            json!({"requestId":request.request_id,"phase":phase}),
        );
    };
    tokio::select! {
        biased;
        _ = stopped => Err("已停止草图生成。".into()),
        result = timeout(Duration::from_secs(300), generate(&request, progress)) =>
            result.unwrap_or_else(|_| Err("草图生成超时。".into())),
    }
}
