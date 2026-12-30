use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU32, Ordering},
        Mutex,
    },
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Manager,
};
use tauri_plugin_dialog::DialogExt;

use crate::read_stream::{snapshot_range, FileRange};

pub(super) const MAX_ICC_BYTES: usize = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = crate::MAX_FILE_BYTES;
const PIXEL_PACKET_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct DecodedImages {
    next_id: AtomicU32,
    buffers: Mutex<HashMap<u32, platform::DecodedP3>>,
}

fn output_profile(bytes: &[u8]) -> Result<&[u8], String> {
    if bytes.is_empty() {
        return Ok(bytes);
    }
    if bytes.len() < 132 || bytes.len() > MAX_ICC_BYTES || &bytes[36..40] != b"acsp" {
        return Err("ICC 配置档无效或超过 4 MB。".into());
    }
    let declared = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
    if declared < 132 || declared > bytes.len() {
        return Err("ICC 配置档长度无效。".into());
    }
    if &bytes[12..16] != b"prtr" || &bytes[16..20] != b"CMYK" {
        return Err("请选择印刷用的 CMYK 输出 ICC 配置档。".into());
    }
    Ok(&bytes[..declared])
}

fn check_png(image: &[u8]) -> Result<(), String> {
    if image.len() < 33
        || image.len() > MAX_IMAGE_BYTES
        || &image[..8] != b"\x89PNG\r\n\x1a\n"
        || &image[12..16] != b"IHDR"
    {
        return Err("导出的画布快照无效。".into());
    }
    let width = u32::from_be_bytes(image[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(image[20..24].try_into().unwrap());
    if !(1..=8192).contains(&width)
        || !(1..=8192).contains(&height)
        || (width * height) as usize > crate::MAX_IMAGE_PIXELS
    {
        return Err("TIFF 尺寸超过 Paint 的画布范围。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn color_available() -> bool {
    cfg!(target_os = "macos")
}

#[tauri::command]
pub fn display_p3_profile() -> Result<Response, String> {
    platform::display_p3_profile().map(Response::new)
}

#[tauri::command]
pub async fn prepare_color_proof(request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制打样设置。".into());
    };
    if bytes.len() < 3 || bytes[..3].iter().any(|flag| *flag > 1) {
        return Err("打样设置无效。".into());
    }
    let intent = bytes[0];
    let paper = bytes[1] != 0;
    let p3 = bytes[2] != 0;
    let profile = output_profile(&bytes[3..])?.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        platform::proof(&profile, intent, paper, p3).map(Response::new)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn decode_p3_image(app: AppHandle, request: Request<'_>) -> Result<Response, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制图像数据。".into());
    };
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return Err("图像文件大小无效。".into());
    }
    let image = bytes.to_vec();
    tauri::async_runtime::spawn_blocking(move || decode_p3(&app, &image))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn decode_p3_snapshot_range(
    app: AppHandle,
    range: FileRange,
) -> Result<Response, String> {
    if range.size == 0 || range.size > MAX_IMAGE_BYTES {
        return Err("图像文件大小无效。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let source = snapshot_range(&app, &range)?;
        let mut image = Vec::with_capacity(range.size);
        source
            .copy_to(&mut image)
            .map_err(|error| error.to_string())?;
        decode_p3(&app, &image)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn decode_p3(app: &AppHandle, image: &[u8]) -> Result<Response, String> {
    let decoded = platform::decode_p3(image)?;
    let bytes = decoded.bytes()?;
    if bytes.len() <= PIXEL_PACKET_BYTES {
        return Ok(Response::new(bytes.to_vec()));
    }
    let state = app.state::<DecodedImages>();
    let mut buffers = state.buffers.lock().map_err(|error| error.to_string())?;
    if buffers.len() >= 2 {
        return Err("已有图片正在载入。".into());
    }
    let id = state.next_id.fetch_add(1, Ordering::Relaxed);
    let mut header = bytes[..8].to_vec();
    header.extend_from_slice(&id.to_le_bytes());
    buffers.insert(id, decoded);
    Ok(Response::new(header))
}

#[tauri::command]
pub fn read_p3_pixels_chunk(app: AppHandle, id: u32, offset: usize) -> Result<Response, String> {
    let state = app.state::<DecodedImages>();
    let buffers = state.buffers.lock().map_err(|error| error.to_string())?;
    let bytes = buffers.get(&id).ok_or("16 位像素传输已结束。")?.bytes()?;
    let start = offset
        .checked_add(8)
        .filter(|start| *start < bytes.len())
        .ok_or("16 位像素分块位置无效。")?;
    Ok(Response::new(
        bytes[start..(start + PIXEL_PACKET_BYTES).min(bytes.len())].to_vec(),
    ))
}

#[tauri::command]
pub fn close_p3_pixels(app: AppHandle, id: u32) -> Result<(), String> {
    app.state::<DecodedImages>()
        .buffers
        .lock()
        .map_err(|error| error.to_string())?
        .remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn export_p3_image(
    app: AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制 16 位像素数据。".into());
    };
    if bytes.len() < 16 || bytes[14] > 2 || bytes[15] > 1 {
        return Err("16 位导出设置无效。".into());
    }
    let width = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let height = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    let profile_size = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
    let name_size = u16::from_le_bytes(bytes[12..14].try_into().unwrap()) as usize;
    let output = bytes[14];
    let intent = bytes[15];
    if !(1..=8192).contains(&width)
        || !(1..=8192).contains(&height)
        || width * height > crate::MAX_IMAGE_PIXELS
        || profile_size > MAX_ICC_BYTES
        || (output != 2 && profile_size != 0)
    {
        return Err("16 位图像尺寸或输出配置档无效。".into());
    }
    let profile_end = 16 + profile_size;
    let name_end = profile_end + name_size;
    let profile = output_profile(bytes.get(16..profile_end).ok_or("ICC 数据不完整。")?)?.to_vec();
    let name = std::str::from_utf8(
        bytes
            .get(profile_end..name_end)
            .ok_or("16 位文件名数据不完整。")?,
    )
    .map_err(|_| "16 位文件名无效。")?
    .replace(['/', '\\', '\0'], "-");
    let pixels = bytes.get(name_end..).ok_or("16 位像素数据不完整。")?;
    if pixels.len() != width * height * 8 {
        return Err("16 位像素数据尺寸不匹配。".into());
    }
    let pixels = pixels.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        if !color_available() {
            return Err("16 位文件导出需要 macOS 桌面版。".into());
        }
        let format: &[&str] = if output == 0 {
            &["png"]
        } else {
            &["tiff", "tif"]
        };
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(name)
            .add_filter("16 位图片", format)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        let saved_name = path
            .file_name()
            .ok_or("文件名无效。")?
            .to_string_lossy()
            .into_owned();
        platform::save_p3(&path, &pixels, width, height, output, &profile, intent)?;
        Ok(Some(saved_name))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_color_tiff(
    app: AppHandle,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("需要二进制 TIFF 导出数据。".into());
    };
    if bytes.len() < 8 || bytes[6] > 1 || bytes[7] > 1 {
        return Err("TIFF 导出设置无效。".into());
    }
    let profile_size = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    let name_size = u16::from_le_bytes(bytes[4..6].try_into().unwrap()) as usize;
    let intent = bytes[6];
    let cmyk = bytes[7] != 0;
    if profile_size > MAX_ICC_BYTES || (!cmyk && profile_size != 0) {
        return Err("TIFF 输出配置档无效。".into());
    }
    let profile_end = 8 + profile_size;
    let name_end = profile_end + name_size;
    let profile = output_profile(bytes.get(8..profile_end).ok_or("ICC 数据不完整。")?)?;
    let name = std::str::from_utf8(
        bytes
            .get(profile_end..name_end)
            .ok_or("TIFF 文件名数据不完整。")?,
    )
    .map_err(|_| "TIFF 文件名无效。")?
    .replace(['/', '\\', '\0'], "-");
    let image = bytes.get(name_end..).ok_or("画布快照不完整。")?;
    check_png(image)?;
    let profile = profile.to_vec();
    let image = image.to_vec();
    tauri::async_runtime::spawn_blocking(move || {
        if !color_available() {
            return Err("色彩管理 TIFF 导出需要 macOS 桌面版。".into());
        }
        let Some(path) = app
            .dialog()
            .file()
            .set_file_name(name)
            .add_filter("TIFF 图片", &["tiff", "tif"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        let name = path
            .file_name()
            .ok_or("TIFF 文件名无效。")?
            .to_string_lossy()
            .into_owned();
        platform::save_tiff(&path, &image, &profile, intent, cmyk)?;
        Ok(Some(name))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{Path, MAX_IMAGE_BYTES};
    use std::{
        ffi::{c_char, c_void, CStr},
        ptr::NonNull,
        slice,
    };

    extern "C" {
        fn paint_prepare_proof(
            profile: *const u8,
            length: usize,
            intent: u8,
            paper: bool,
            p3: bool,
            edge: usize,
            rgb: *mut u8,
            cmyk: *mut u8,
            label: *mut c_char,
            label_length: usize,
        ) -> bool;
        fn paint_display_p3_profile() -> *mut c_void;
        fn paint_decode_p3(bytes: *const u8, length: usize) -> *mut c_void;
        fn paint_encode_p3(
            pixels: *const u8,
            width: usize,
            height: usize,
            output: u8,
            profile: *const u8,
            profile_length: usize,
            intent: u8,
        ) -> *mut c_void;
        fn paint_color_tiff(
            png: *const u8,
            png_length: usize,
            profile: *const u8,
            profile_length: usize,
            intent: u8,
            cmyk: bool,
        ) -> *mut c_void;
        fn CFDataGetLength(data: *const c_void) -> isize;
        fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
        fn CFRelease(data: *const c_void);
    }

    pub fn proof(profile: &[u8], intent: u8, paper: bool, p3: bool) -> Result<Vec<u8>, String> {
        let edge = if p3 { 65_usize } else { 33 };
        let samples = edge.pow(3);
        let mut rgb = vec![0; samples * if p3 { 6 } else { 3 }];
        let mut cmyk = vec![0; samples * 4];
        let mut label = [0 as c_char; 1024];
        // The ColorSync bridge writes one RGB and one CMYK sample per grid point.
        let success = unsafe {
            paint_prepare_proof(
                profile.as_ptr(),
                profile.len(),
                intent,
                paper,
                p3,
                edge,
                rgb.as_mut_ptr(),
                cmyk.as_mut_ptr(),
                label.as_mut_ptr(),
                label.len(),
            )
        };
        if !success {
            return Err("ColorSync 无法使用此 ICC 配置档生成打样。".into());
        }
        let label = unsafe { CStr::from_ptr(label.as_ptr()) }.to_string_lossy();
        let mut packet = Vec::with_capacity(3 + label.len() + rgb.len() + cmyk.len());
        packet.extend_from_slice(&(label.len() as u16).to_le_bytes());
        packet.push(edge as u8);
        packet.extend_from_slice(label.as_bytes());
        packet.extend_from_slice(&rgb);
        packet.extend_from_slice(&cmyk);
        Ok(packet)
    }

    struct TiffData(NonNull<c_void>);

    impl Drop for TiffData {
        fn drop(&mut self) {
            unsafe { CFRelease(self.0.as_ptr()) };
        }
    }

    impl TiffData {
        fn bytes(&self) -> Result<&[u8], String> {
            let size = unsafe { CFDataGetLength(self.0.as_ptr()) };
            if size < 1 || size as usize > MAX_IMAGE_BYTES {
                return Err("图像数据超过文件大小上限。".into());
            }
            Ok(unsafe { slice::from_raw_parts(CFDataGetBytePtr(self.0.as_ptr()), size as usize) })
        }
    }

    pub struct DecodedP3(TiffData);
    // The decoded CFData is only read after creation and each retained buffer has one owner.
    unsafe impl Send for DecodedP3 {}

    impl DecodedP3 {
        pub fn bytes(&self) -> Result<&[u8], String> {
            self.0.bytes()
        }
    }

    pub fn decode_p3(image: &[u8]) -> Result<DecodedP3, String> {
        let data = unsafe { paint_decode_p3(image.as_ptr(), image.len()) };
        let data =
            TiffData(NonNull::new(data).ok_or("ImageIO 无法将图片解码到 Display P3 16 位。")?);
        Ok(DecodedP3(data))
    }

    pub fn display_p3_profile() -> Result<Vec<u8>, String> {
        let data = unsafe { paint_display_p3_profile() };
        let profile = TiffData(NonNull::new(data).ok_or("macOS 无法读取 Display P3 ICC 配置档。")?);
        Ok(profile.bytes()?.to_vec())
    }

    pub fn save_p3(
        path: &Path,
        pixels: &[u8],
        width: usize,
        height: usize,
        output: u8,
        profile: &[u8],
        intent: u8,
    ) -> Result<(), String> {
        let data = unsafe {
            paint_encode_p3(
                pixels.as_ptr(),
                width,
                height,
                output,
                profile.as_ptr(),
                profile.len(),
                intent,
            )
        };
        let data = TiffData(NonNull::new(data).ok_or("ImageIO 无法编码这张 16 位图片。")?);
        crate::write_atomically(path, data.bytes()?).map_err(|error| error.to_string())
    }

    pub fn save_tiff(
        path: &Path,
        png: &[u8],
        profile: &[u8],
        intent: u8,
        cmyk: bool,
    ) -> Result<(), String> {
        let data = unsafe {
            paint_color_tiff(
                png.as_ptr(),
                png.len(),
                profile.as_ptr(),
                profile.len(),
                intent,
                cmyk,
            )
        };
        let data = TiffData(NonNull::new(data).ok_or("ColorSync 或 ImageIO 无法编码这张 TIFF。")?);
        crate::write_atomically(path, data.bytes()?).map_err(|error| error.to_string())
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::Path;

    pub fn display_p3_profile() -> Result<Vec<u8>, String> {
        Err("读取 Display P3 ICC 需要 macOS 桌面版。".into())
    }

    pub fn proof(_: &[u8], _: u8, _: bool, _: bool) -> Result<Vec<u8>, String> {
        Err("ICC 软打样需要 macOS 桌面版。".into())
    }

    pub struct DecodedP3;

    impl DecodedP3 {
        pub fn bytes(&self) -> Result<&[u8], String> {
            Err("Display P3 16 位导入需要 macOS 桌面版。".into())
        }
    }

    pub fn decode_p3(_: &[u8]) -> Result<DecodedP3, String> {
        Err("Display P3 16 位导入需要 macOS 桌面版。".into())
    }

    pub fn save_p3(
        _: &Path,
        _: &[u8],
        _: usize,
        _: usize,
        _: u8,
        _: &[u8],
        _: u8,
    ) -> Result<(), String> {
        Err("16 位文件导出需要 macOS 桌面版。".into())
    }

    pub fn save_tiff(_: &Path, _: &[u8], _: &[u8], _: u8, _: bool) -> Result<(), String> {
        Err("色彩管理 TIFF 导出需要 macOS 桌面版。".into())
    }
}
