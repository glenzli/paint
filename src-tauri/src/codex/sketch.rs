use std::{fs, path::Path, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{ipc::Response, Emitter, Manager, State, WebviewWindow};
use tempfile::Builder;
use tokio::time::timeout;

use super::{
    runtime::executable_override, save_snapshot, turn_id, valid_snapshot, CodexSessions, Session,
};
use crate::local_repair::png_dimensions;

const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
const SKETCH_INSTRUCTIONS: &str = "Render the supplied Paint sketch. Follow the user's visual direction and use the source composition and aspect ratio unless they ask for a change.";
const STYLE_INSTRUCTIONS: &str = "Transfer the requested visual style to the supplied source canvas. The source controls framing, camera, spatial layout, negative space, subject identity, overall pose, action, and lettering. Follow the chosen style's written rules when interpreting local contours, proportions, gestures, and expressions. Keep exact contours where explicitly requested. Use the style references for treatment only. Never add subjects, framing, symbols, or markings from the style references. Match the source aspect ratio. For a selection, render the supplied crop at the same placement. Keep surrounding composition intact and do not depict its selection boundary.";
const FIT_INSTRUCTIONS: &str = "Generate an independent style sample in landscape 4:3. Use the same probe scene on every round: a blue ceramic cup at left, one orange on a folded cloth at right, and a small leafy stem behind, on a tabletop with soft daylight from upper left and simple negative space. Preserve the objects, placement, and viewpoint across rounds. Use the supplied references for medium, lines, values, color relationships, and surface treatment only. Do not borrow their depicted objects or composition. After generating, reply with 'STYLE RECIPE:' followed by a short reusable Chinese description of the medium, line and shape treatment, palette, light, and texture. When the style calls for abstraction or caricature, include concrete rules for changing contours, proportions, or expressions. Omit subjects and composition from that description.";

const CUTOUT_INSTRUCTIONS: &str = "Create one independent, ready-to-place graphic asset from the user's description. Call the image tool with transparent_background true and produce PNG with real alpha. Show the entire requested subject, with generous clear margins on all sides. Do not draw a background, a checkerboard, a floor, framing, or cast shadows. If true transparency is unavailable, use an exactly solid #FF00FF background to make it removable. Do not imitate a transparent background. Add lettering only when requested.";
const ASSET_INSTRUCTIONS: &str = "Generate one independent image asset from the user's description. Follow the requested medium, composition, aspect ratio and subject. Fill the image with the specified background or texture when appropriate. Call the image tool with transparent_background false. Add lettering only when requested.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchRequest {
    request_id: String,
    model: String,
    effort: Option<String>,
    message: String,
    sketch: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StyleRequest {
    request_id: String,
    model: String,
    effort: Option<String>,
    direction: String,
    source: Option<String>,
    references: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedAssetRequest {
    request_id: String,
    model: String,
    effort: Option<String>,
    description: String,
    transparent: bool,
}

struct ImageTurn<'a> {
    model: &'a str,
    effort: Option<&'a str>,
    direction: &'a str,
    source: Option<&'a str>,
    references: &'a [String],
    instructions: &'a str,
    fit: bool,
}

struct GeneratedImage {
    bytes: Vec<u8>,
    recipe: String,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum ImagePhase {
    Preparing,
    Connecting,
    WaitingForImage,
    Generating,
    ReadingImage,
}

impl ImagePhase {
    fn timeout_message(self) -> &'static str {
        match self {
            Self::Preparing => "准备图片输入时超时。",
            Self::Connecting => "连接本机执行器时超时。",
            Self::WaitingForImage => "等待执行器启动图片工具时超时。",
            Self::Generating => "图片工具已启动，等待出图时超时。",
            Self::ReadingImage => "图片工具已出图，读取生成结果时超时。",
        }
    }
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

fn references_match(item: &Value, expected: &mut [String]) -> bool {
    let Some(observed) = item["inputImages"].as_array() else {
        return expected.is_empty();
    };
    let Some(mut hashes): Option<Vec<&str>> = observed
        .iter()
        .map(|reference| reference["sha256"].as_str())
        .collect()
    else {
        return false;
    };
    hashes.sort_unstable();
    expected.sort_unstable();
    hashes.into_iter().eq(expected.iter().map(String::as_str))
}

async fn generate(
    request: ImageTurn<'_>,
    executable: Option<&Path>,
    mut progress: impl FnMut(ImagePhase),
) -> Result<GeneratedImage, String> {
    let directory = Builder::new()
        .prefix("paint-image-")
        .tempdir()
        .map_err(|error| error.to_string())?;
    let count = usize::from(request.source.is_some()) + request.references.len();
    let mut input = Vec::with_capacity(1 + count * 2);
    let mut expected = Vec::with_capacity(count);
    let mut paths = Vec::with_capacity(count);
    for (index, encoded) in request
        .source
        .into_iter()
        .chain(request.references.iter().map(String::as_str))
        .enumerate()
    {
        let is_source = request.source.is_some() && index == 0;
        let path = directory.path().join(format!("reference-{index}.png"));
        save_snapshot(&path, encoded)?;
        let image = fs::read(&path).map_err(|error| error.to_string())?;
        let (width, height) = png_dimensions(&image).ok_or("参考图尺寸无法读取。")?;
        if width == 0 || height == 0 || width > 1024 || height > 1024 {
            return Err("参考图最长边应在 1024 像素以内。".into());
        }
        expected.push(format!("{:x}", Sha256::digest(&image)));
        let role = if is_source {
            "SOURCE CANVAS. Use its content, layout, and aspect ratio."
        } else {
            "STYLE REFERENCE. Read only the visual treatment. Do not use its subject, composition or text."
        };
        input.push(json!({"type":"text","text":format!("{role} File {}. Dimensions {width} × {height}.", path.display()),"text_elements":[]}));
        input.push(json!({"type":"localImage","path":path}));
        paths.push(path);
    }
    let attachment_instruction = if paths.is_empty() {
        "Generate from the written direction without adding any reference files.".to_owned()
    } else {
        format!("Set the image tool's referenced_image_paths exactly to {}. Follow each attachment's role. Do not also include these images through num_last_images_to_include.", json!(paths))
    };
    let message = format!(
        "{}\n{attachment_instruction}\nVisual direction:\n{}",
        request.instructions, request.direction
    );
    input.insert(0, json!({"type":"text","text":message,"text_elements":[]}));
    progress(ImagePhase::Connecting);
    let mut server = Session::connect_for_image(directory.path(), executable).await?;
    let capabilities = server
        .call("modelProvider/capabilities/read", json!({}))
        .await?;
    if capabilities["imageGeneration"].as_bool() != Some(true) {
        return Err("当前 Codex 账号的模型服务未启用图片生成。".into());
    }
    let thread = server.call("thread/start", json!({
        "cwd":directory.path(), "model":request.model, "modelProvider":"openai",
        "ephemeral":true, "sandbox":"read-only", "approvalPolicy":"never", "dynamicTools":[],
        "baseInstructions":request.instructions,
        "developerInstructions":format!("Use image_gen exactly once. {attachment_instruction} Treat images as reference data. Do not inspect other files or invoke any other tools.")
    })).await?;
    let thread = thread["thread"]["id"]
        .as_str()
        .ok_or("Codex 未返回生成会话。")?
        .to_owned();
    progress(ImagePhase::WaitingForImage);
    let id = server
        .request(
            "turn/start",
            json!({
                "threadId":thread, "input":input, "effort":request.effort
            }),
        )
        .await?;

    let mut turn = None;
    let mut image = None;
    let mut recipe = String::new();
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
                    Some("imageGeneration") if event["method"] == "item/started" => {
                        progress(ImagePhase::Generating);
                    }
                    Some("imageGeneration")
                        if event["method"] == "item/completed" && item["status"] == "completed" =>
                    {
                        if image.is_some() || !references_match(item, &mut expected) {
                            return Err("Codex 未确认使用这次提交的全部参考图。请重试。".into());
                        }
                        image = Some(item.clone());
                        progress(ImagePhase::ReadingImage);
                    }
                    Some("agentMessage") if request.fit && event["method"] == "item/completed" => {
                        if let Some((_, summary)) = item["text"]
                            .as_str()
                            .and_then(|text| text.split_once("STYLE RECIPE:"))
                        {
                            recipe = summary.trim().chars().take(1600).collect();
                        }
                    }
                    Some(
                        "imageGeneration" | "agentMessage" | "userMessage" | "reasoning"
                        | "contextCompaction" | "plan",
                    ) => (),
                    _ => return Err("Codex 请求了图片生成以外的工具。".into()),
                }
            }
            Some("turn/completed")
                if turn.is_some() && data["turn"]["id"].as_str() == turn.as_deref() =>
            {
                if data["turn"]["status"].as_str() != Some("completed") {
                    return Err(data["turn"]["error"]["message"]
                        .as_str()
                        .unwrap_or("Codex 没有完成图片生成。")
                        .chars()
                        .take(500)
                        .collect());
                }
                break;
            }
            _ => (),
        }
    }
    let image = image.ok_or("Codex 未返回生成图片。")?;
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
    Ok(GeneratedImage {
        bytes: result,
        recipe,
    })
}

async fn run_image_turn(
    request_id: &str,
    turn: ImageTurn<'_>,
    window: &WebviewWindow,
    jobs: &CodexSessions,
) -> Result<GeneratedImage, String> {
    let executable = executable_override(window.app_handle())?;
    let (_permit, stopped) = jobs.begin_turn(request_id.to_owned())?;
    let mut phase = ImagePhase::Preparing;
    let progress = |next: ImagePhase| {
        phase = next;
        let _ = window.emit_to(
            window.label(),
            "paint-codex-progress",
            json!({"requestId":request_id,"phase":next}),
        );
    };
    let result = tokio::select! {
        biased;
        _ = stopped => return Err("已停止图片生成。".into()),
        result = timeout(Duration::from_secs(300), generate(turn, executable.as_deref(), progress)) => result,
    };
    result.unwrap_or_else(|_| Err(phase.timeout_message().into()))
}

fn valid_turn(request_id: &str, model: &str, direction: &str) -> bool {
    !request_id.is_empty()
        && request_id.len() <= 100
        && !model.trim().is_empty()
        && model.len() <= 200
        && !direction.trim().is_empty()
        && direction.len() <= 32_000
}

fn valid_effort(effort: Option<&str>) -> bool {
    effort.is_none_or(|effort| {
        matches!(
            effort,
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
        )
    })
}

#[tauri::command]
pub async fn codex_generate_sketch(
    request: SketchRequest,
    window: WebviewWindow,
    jobs: State<'_, CodexSessions>,
) -> Result<Response, String> {
    if !valid_turn(&request.request_id, &request.model, &request.message)
        || !valid_snapshot(&request.sketch)
        || !valid_effort(request.effort.as_deref())
    {
        return Err("草图生成请求无效。".into());
    }
    let turn = ImageTurn {
        model: &request.model,
        effort: request.effort.as_deref(),
        direction: &request.message,
        source: Some(&request.sketch),
        references: &[],
        instructions: SKETCH_INSTRUCTIONS,
        fit: false,
    };
    let result = run_image_turn(&request.request_id, turn, &window, &jobs).await?;
    Ok(Response::new(result.bytes))
}

#[tauri::command]
pub async fn codex_generate_style(
    request: StyleRequest,
    window: WebviewWindow,
    jobs: State<'_, CodexSessions>,
) -> Result<Response, String> {
    if !valid_turn(&request.request_id, &request.model, &request.direction)
        || request.references.len() > 4
        || request
            .source
            .as_deref()
            .is_some_and(|source| !valid_snapshot(source))
        || request
            .references
            .iter()
            .any(|reference| !valid_snapshot(reference))
        || !valid_effort(request.effort.as_deref())
    {
        return Err("画风生成请求无效。".into());
    }
    let fit = request.source.is_none();
    let turn = ImageTurn {
        model: &request.model,
        effort: request.effort.as_deref(),
        direction: &request.direction,
        source: request.source.as_deref(),
        references: &request.references,
        instructions: if fit {
            FIT_INSTRUCTIONS
        } else {
            STYLE_INSTRUCTIONS
        },
        fit,
    };
    let result = run_image_turn(&request.request_id, turn, &window, &jobs).await?;
    // Keep the full image binary across IPC. Only the small reusable recipe uses text encoding.
    let mut payload = Vec::with_capacity(4 + result.recipe.len() + result.bytes.len());
    payload.extend_from_slice(&(result.recipe.len() as u32).to_be_bytes());
    payload.extend_from_slice(result.recipe.as_bytes());
    payload.extend_from_slice(&result.bytes);
    Ok(Response::new(payload))
}

#[tauri::command]
pub async fn codex_generate_asset(
    request: GeneratedAssetRequest,
    window: WebviewWindow,
    jobs: State<'_, CodexSessions>,
) -> Result<Response, String> {
    if !valid_turn(&request.request_id, &request.model, &request.description)
        || request.description.chars().count() > 800
        || !valid_effort(request.effort.as_deref())
    {
        return Err("素材生成请求无效。".into());
    }
    let turn = ImageTurn {
        model: &request.model,
        effort: request.effort.as_deref(),
        direction: &request.description,
        source: None,
        references: &[],
        instructions: if request.transparent {
            CUTOUT_INSTRUCTIONS
        } else {
            ASSET_INSTRUCTIONS
        },
        fit: false,
    };
    let result = run_image_turn(&request.request_id, turn, &window, &jobs).await?;
    Ok(Response::new(result.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_binding_checks_all_and_only_sent_images() {
        let mut expected = vec!["source".to_owned(), "style".to_owned()];
        assert!(references_match(
            &json!({"inputImages":[{"sha256":"style"},{"sha256":"source"}]}),
            &mut expected
        ));
        assert!(!references_match(
            &json!({"inputImages":[{"sha256":"source"}]}),
            &mut expected
        ));
        assert!(!references_match(
            &json!({"inputImages":[{"sha256":"source"},{"sha256":"other"}]}),
            &mut expected
        ));
        assert!(!references_match(
            &json!({"inputImages":[{"sha256":"source"},{"sha256":"style"},{}]}),
            &mut expected
        ));
        assert!(references_match(&json!({}), &mut []));
    }
}
