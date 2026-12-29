use std::{
    collections::BTreeMap,
    io::{Cursor, Write},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use infer_runtime_client::{
    Client, Error as RuntimeError, SegmentationPromptLabel, SegmentationPromptPoint,
    SubjectSegmentationSoftMaskResponse,
};
use sha2::{Digest, Sha256};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, State,
};

use crate::local_repair::{client, credential_path, png_dimensions, JobSlot};

pub(crate) const CAPABILITY: &str = "infer.vision.subject-segmentation-soft-mask";
pub(crate) const CONTRACT: &str = "infer.vision.subject-segmentation-soft-mask@20260814.1";
const EDGE: u32 = 256;
const MAX_INPUT_EDGE: u32 = 1536;
const MAX_PNG: usize = 12 * 1024 * 1024;

#[derive(Default)]
pub struct SubjectJobs(JobSlot);

fn admit_mask(
    result: SubjectSegmentationSoftMaskResponse,
    revision: &str,
    input_dimensions: (u32, u32),
) -> Result<Vec<u8>, String> {
    if result.object != "vision.subject_segmentation_soft_mask"
        || result.status != "completed"
        || result.source_revision != revision
        || result.prompt_count != 1
        || !(0.0..=1.0).contains(&result.score)
        || result.input_coordinate_extent.orientation != "display_pixels_orientation_normalized"
        || (
            result.input_coordinate_extent.width,
            result.input_coordinate_extent.height,
        ) != input_dimensions
        || (result.raster_extent.width, result.raster_extent.height) != (EDGE, EDGE)
        || result.raster_extent.coordinate_mapping != "linear_full_extent_pixel_centers_v1"
        || (result.mask.width, result.mask.height) != (EDGE, EDGE)
        || result.mask.encoding != "gray8_sigmoid_probability_png"
        || result.mask.content_type != "image/png"
        || result.mask.data_base64.len() > 256 * 1024
    {
        return Err("SAM 主体蒙版与当前图像的尺寸或格式不匹配。".into());
    }
    let png = STANDARD
        .decode(result.mask.data_base64)
        .map_err(|_| "SAM 蒙版编码无效。")?;
    if png_dimensions(&png) != Some((EDGE, EDGE))
        || format!("{:x}", Sha256::digest(&png)) != result.mask.sha256
    {
        return Err("SAM 主体蒙版校验失败。".into());
    }
    let mut reader = png::Decoder::new(Cursor::new(png))
        .read_info()
        .map_err(|_| "SAM 蒙版无法解码。")?;
    if reader.info().color_type != png::ColorType::Grayscale
        || reader.info().bit_depth != png::BitDepth::Eight
    {
        return Err("SAM 蒙版需要 8 位灰度数据。".into());
    }
    let mut samples = vec![0; (EDGE * EDGE) as usize];
    let frame = reader
        .next_frame(&mut samples)
        .map_err(|_| "SAM 蒙版像素不完整。")?;
    if frame.buffer_size() != samples.len() {
        return Err("SAM 蒙版像素尺寸无效。".into());
    }
    Ok(samples)
}

async fn segment(
    client: Client,
    image: &[u8],
    extent: (u32, u32),
    point: SegmentationPromptPoint,
) -> Result<Response, String> {
    let mut file = tempfile::Builder::new()
        .prefix("paint-subject-")
        .suffix(".png")
        .tempfile()
        .map_err(|error| error.to_string())?;
    file.write_all(image).map_err(|error| error.to_string())?;
    let revision = format!("paint-subject:{:x}", Sha256::digest(image));
    let result = client
        .segment_subject_soft_mask(
            file.path(),
            "image/png",
            &revision,
            &[point],
            None,
            &BTreeMap::new(),
        )
        .await
        .map_err(|error| match &error {
            RuntimeError::Api { code, .. } if code == "intent_forbidden" =>
                "Paint 的主体选择权限尚未生效。请在 Infer Runtime 中确认已授予 vision.segment_subject 并应用配置。".into(),
            _ => format!("主体选择失败：{error}"),
        })?;
    Ok(Response::new(admit_mask(result, &revision, extent)?))
}

#[tauri::command]
pub async fn select_local_subject(
    app: AppHandle,
    jobs: State<'_, SubjectJobs>,
    request: Request<'_>,
) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要画布和主体点击坐标。".into());
    };
    let id = request
        .headers()
        .get("x-paint-subject-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .ok_or("主体选择请求编号无效。")?
        .to_owned();
    let (prompt, image) = bytes.split_at_checked(8).ok_or("主体选择请求不完整。")?;
    let x = f32::from_le_bytes(prompt[..4].try_into().map_err(|_| "主体坐标无效。")?);
    let y = f32::from_le_bytes(prompt[4..].try_into().map_err(|_| "主体坐标无效。")?);
    if !(0.0..1.0).contains(&x) || !(0.0..1.0).contains(&y) || image.len() > MAX_PNG {
        return Err("主体坐标或画布大小无效。".into());
    }
    let extent = png_dimensions(image)
        .filter(|(w, h)| (1..=MAX_INPUT_EDGE).contains(w) && (1..=MAX_INPUT_EDGE).contains(h))
        .ok_or("主体选择画布尺寸无效。")?;
    let credential = credential_path(&app)?.ok_or("请先为 Paint 选择本地推理凭证。")?;
    let client = client(Some(credential))?;
    let point = SegmentationPromptPoint {
        x,
        y,
        label: SegmentationPromptLabel::Foreground,
    };
    let cancelled = jobs.0.begin(id).await?;
    let result = tokio::select! {
        _ = cancelled => Err("主体选择已取消。".into()),
        result = tokio::time::timeout(Duration::from_secs(60), segment(client, image, extent, point)) =>
            result.unwrap_or_else(|_| Err("SAM 主体选择超时。".into())),
    };
    jobs.0.finish().await;
    result
}

#[tauri::command]
pub async fn cancel_local_subject(
    jobs: State<'_, SubjectJobs>,
    request_id: String,
) -> Result<(), String> {
    jobs.0.cancel(&request_id).await;
    Ok(())
}
