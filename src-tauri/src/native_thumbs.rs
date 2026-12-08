//! 原生缩略图服务（`bento-thumb://localhost/?path=...`）。
//!
//! macOS 优先通过 `QuickLookThumbnailing`（`QLThumbnailGenerator`）生成缩略图：
//! - 直接复用 macOS 系统缩略图缓存（`ThumbnailsAgent`），与 Finder 共享缓存；
//! - 原生支持图片、PDF、视频（mp4/mov/mkv 等）、PSD/AI/EPS、HEIC/RAW 等多种格式；
//! - 重型解码在系统独立 XPC 服务内完成，不膨胀 Bento 进程内存。
//! 若 QuickLook 不可用或未返回图像，对常见光栅图片自动回退到 ImageIO 96px 硬件子采样。

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::UNIX_EPOCH;
use tauri::http::{Response, StatusCode};

const MAX_THUMB_PX: i32 = 96;
const MAX_CACHE_ENTRIES: usize = 256;
const MAX_SVG_BYTES: u64 = 512 * 1024;
const MAX_CONCURRENT_DECODES: usize = 6;

#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    path: String,
    mtime_secs: u64,
    size: u64,
}

#[derive(Clone)]
struct CachedThumb {
    bytes: Vec<u8>,
    mime: &'static str,
}

#[derive(Default)]
struct ThumbCache {
    map: HashMap<CacheKey, CachedThumb>,
    order: VecDeque<CacheKey>,
}

impl ThumbCache {
    fn get(&mut self, key: &CacheKey) -> Option<CachedThumb> {
        let val = self.map.get(key).cloned()?;
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            if let Some(k) = self.order.remove(pos) {
                self.order.push_back(k);
            }
        }
        Some(val)
    }

    fn insert(&mut self, key: CacheKey, value: CachedThumb) {
        if self.map.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        } else if self.map.len() >= MAX_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.map.insert(key, value);
    }
}

static CACHE: LazyLock<Mutex<ThumbCache>> = LazyLock::new(|| Mutex::new(ThumbCache::default()));

struct DecodeGate {
    active: Mutex<usize>,
    cv: Condvar,
}

struct GateGuard(&'static DecodeGate);

impl Drop for GateGuard {
    fn drop(&mut self) {
        let mut active = self.0.active.lock().unwrap_or_else(|e| e.into_inner());
        *active = active.saturating_sub(1);
        self.0.cv.notify_one();
    }
}

impl DecodeGate {
    fn acquire(&'static self) -> GateGuard {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *active >= MAX_CONCURRENT_DECODES {
            active = self.cv.wait(active).unwrap_or_else(|e| e.into_inner());
        }
        *active += 1;
        GateGuard(self)
    }
}

static DECODE_GATE: LazyLock<DecodeGate> = LazyLock::new(|| DecodeGate {
    active: Mutex::new(0),
    cv: Condvar::new(),
});

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(crate) fn decode_query_path(query: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some(raw) = pair.strip_prefix("path=") {
            let decoded = percent_decode(raw)?;
            if decoded.starts_with('/') && !decoded.contains('\0') {
                return Some(decoded);
            }
            return None;
        }
    }
    None
}

fn is_imageio_raster_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "tiff"
            | "tif"
            | "avif"
            | "heic"
            | "heif"
            | "jxl"
            | "psd"
            | "psb"
            | "raw"
            | "dng"
            | "cr2"
            | "cr3"
            | "nef"
            | "arw"
            | "orf"
            | "rw2"
    )
}

fn is_supported_thumb_ext(ext: &str) -> bool {
    is_imageio_raster_ext(ext)
        || matches!(
            ext,
            "pdf"
                | "ai"
                | "eps"
                | "mp4"
                | "mov"
                | "m4v"
                | "mkv"
                | "avi"
                | "webm"
                | "wmv"
                | "flv"
                | "mts"
                | "m2ts"
                | "ts"
                | "3gp"
        )
}

fn prefers_jpeg(ext: &str) -> bool {
    matches!(
        ext,
        "jpg"
            | "jpeg"
            | "heic"
            | "heif"
            | "avif"
            | "jxl"
            | "raw"
            | "dng"
            | "cr2"
            | "cr3"
            | "nef"
            | "arw"
            | "orf"
            | "rw2"
            | "mp4"
            | "mov"
            | "m4v"
            | "mkv"
            | "avi"
            | "webm"
            | "wmv"
            | "flv"
            | "mts"
            | "m2ts"
            | "ts"
            | "3gp"
    )
}

fn response_with(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Cache-Control", "private, max-age=60")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub(crate) fn handle_request(query: &str) -> Response<Vec<u8>> {
    let Some(path_str) = decode_query_path(query) else {
        return not_found();
    };
    let path = Path::new(&path_str);
    let Ok(md) = fs::metadata(path) else {
        return not_found();
    };
    if !md.is_file() {
        return not_found();
    }
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    if ext == "svg" {
        if md.len() > MAX_SVG_BYTES {
            return not_found();
        }
        return match fs::read(path) {
            Ok(bytes) => response_with(StatusCode::OK, "image/svg+xml", bytes),
            Err(_) => not_found(),
        };
    }

    if !is_supported_thumb_ext(&ext) {
        return not_found();
    }

    let mtime_secs = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = CacheKey {
        path: path_str.clone(),
        mtime_secs,
        size: md.len(),
    };

    if let Some(hit) = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
    {
        return response_with(StatusCode::OK, hit.mime, hit.bytes);
    }

    let _permit = DECODE_GATE.acquire();
    let Some(thumb) = render_thumbnail(&path_str, &ext) else {
        return not_found();
    };

    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, thumb.clone());

    response_with(StatusCode::OK, thumb.mime, thumb.bytes)
}

#[cfg(not(target_os = "macos"))]
fn render_thumbnail(_path: &str, _ext: &str) -> Option<CachedThumb> {
    None
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{is_imageio_raster_ext, prefers_jpeg, CachedThumb, MAX_THUMB_PX};
    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSSize, NSString, NSURL};
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::Mutex;
    use std::time::Duration;

    type CFTypeRef = *const c_void;
    type CFMutableDictionaryRef = *mut c_void;
    type CFMutableDataRef = *mut c_void;

    const K_CF_NUMBER_SINT32_TYPE: i32 = 3;
    const K_CF_NUMBER_FLOAT64_TYPE: i32 = 6;
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    // QLThumbnailGenerationRequestRepresentationTypes: LowQualityThumbnail (1<<1) | Thumbnail (1<<2)
    // 不请求 Icon (1<<0)，生成不出内容缩略图时交给前端回退到已按类型缓存的系统文件图标。
    const QL_REP_THUMBNAILS: usize = (1 << 1) | (1 << 2);

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: CFTypeRef;
        static kCFBooleanFalse: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;

        fn CFURLCreateFromFileSystemRepresentation(
            allocator: CFTypeRef,
            buffer: *const u8,
            buf_len: isize,
            is_directory: u8,
        ) -> CFTypeRef;
        fn CFDictionaryCreateMutable(
            allocator: CFTypeRef,
            capacity: isize,
            key_callbacks: *const u8,
            value_callbacks: *const u8,
        ) -> CFMutableDictionaryRef;
        fn CFDictionarySetValue(
            the_dict: CFMutableDictionaryRef,
            key: CFTypeRef,
            value: CFTypeRef,
        );
        fn CFNumberCreate(
            allocator: CFTypeRef,
            the_type: i32,
            value_ptr: *const c_void,
        ) -> CFTypeRef;
        fn CFStringCreateWithBytes(
            allocator: CFTypeRef,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> CFTypeRef;
        fn CFDataCreateMutable(allocator: CFTypeRef, capacity: isize) -> CFMutableDataRef;
        fn CFDataGetBytePtr(the_data: CFTypeRef) -> *const u8;
        fn CFDataGetLength(the_data: CFTypeRef) -> isize;
        fn CFRelease(cf: CFTypeRef);
    }

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        static kCGImageSourceCreateThumbnailFromImageAlways: CFTypeRef;
        static kCGImageSourceCreateThumbnailWithTransform: CFTypeRef;
        static kCGImageSourceThumbnailMaxPixelSize: CFTypeRef;
        static kCGImageSourceShouldCache: CFTypeRef;
        static kCGImageSourceShouldCacheImmediately: CFTypeRef;
        static kCGImageDestinationLossyCompressionQuality: CFTypeRef;

        fn CGImageSourceCreateWithURL(url: CFTypeRef, options: CFTypeRef) -> CFTypeRef;
        fn CGImageSourceCreateThumbnailAtIndex(
            isrc: CFTypeRef,
            index: usize,
            options: CFTypeRef,
        ) -> CFTypeRef;
        fn CGImageDestinationCreateWithData(
            data: CFMutableDataRef,
            uti: CFTypeRef,
            count: usize,
            options: CFTypeRef,
        ) -> CFTypeRef;
        fn CGImageDestinationAddImage(idst: CFTypeRef, image: CFTypeRef, properties: CFTypeRef);
        fn CGImageDestinationFinalize(idst: CFTypeRef) -> u8;
    }

    struct CfGuard(CFTypeRef);
    impl Drop for CfGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    unsafe fn encode_cg_image(cg_img: CFTypeRef, use_jpeg: bool) -> Option<CachedThumb> {
        if cg_img.is_null() {
            return None;
        }
        let (uti_bytes, mime): (&[u8], &'static str) = if use_jpeg {
            (b"public.jpeg", "image/jpeg")
        } else {
            (b"public.png", "image/png")
        };

        let uti = CfGuard(CFStringCreateWithBytes(
            ptr::null(),
            uti_bytes.as_ptr(),
            uti_bytes.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        ));
        if uti.0.is_null() {
            return None;
        }

        let data = CfGuard(CFDataCreateMutable(ptr::null(), 0) as CFTypeRef);
        if data.0.is_null() {
            return None;
        }

        let dest = CfGuard(CGImageDestinationCreateWithData(
            data.0 as CFMutableDataRef,
            uti.0,
            1,
            ptr::null(),
        ));
        if dest.0.is_null() {
            return None;
        }

        let dest_props = if use_jpeg {
            let q: f64 = 0.82;
            let q_num = CfGuard(CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_FLOAT64_TYPE,
                (&q as *const f64).cast(),
            ));
            let dict = CfGuard(CFDictionaryCreateMutable(
                ptr::null(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            ) as CFTypeRef);
            if !q_num.0.is_null() && !dict.0.is_null() {
                CFDictionarySetValue(
                    dict.0 as CFMutableDictionaryRef,
                    kCGImageDestinationLossyCompressionQuality,
                    q_num.0,
                );
            }
            Some((dict, q_num))
        } else {
            None
        };

        let props_ref = dest_props
            .as_ref()
            .map(|(d, _)| d.0)
            .unwrap_or(ptr::null());
        CGImageDestinationAddImage(dest.0, cg_img, props_ref);
        if CGImageDestinationFinalize(dest.0) == 0 {
            return None;
        }

        let len = CFDataGetLength(data.0);
        if len <= 0 {
            return None;
        }
        let ptr = CFDataGetBytePtr(data.0);
        if ptr.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(ptr, len as usize).to_vec();
        Some(CachedThumb { bytes, mime })
    }

    fn render_with_quicklook(path: &str, use_jpeg: bool) -> Option<CachedThumb> {
        objc2::rc::autoreleasepool(|_| {
            let req_cls = AnyClass::get(c"QLThumbnailGenerationRequest")?;
            let gen_cls = AnyClass::get(c"QLThumbnailGenerator")?;
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            let alloc: *mut AnyObject = unsafe { msg_send![req_cls, alloc] };
            if alloc.is_null() {
                return None;
            }
            let pt = (MAX_THUMB_PX as f64) / 2.0;
            let req_raw: *mut AnyObject = unsafe {
                msg_send![
                    alloc,
                    initWithFileAtURL: &*url,
                    size: NSSize::new(pt, pt),
                    scale: 2.0_f64,
                    representationTypes: QL_REP_THUMBNAILS,
                ]
            };
            let req = unsafe { Retained::from_raw(req_raw)? };
            let generator: Option<Retained<AnyObject>> =
                unsafe { msg_send![gen_cls, sharedGenerator] };
            let generator = generator?;

            let (tx, rx) = std::sync::mpsc::sync_channel::<Option<CachedThumb>>(1);
            let tx_slot = Mutex::new(Some(tx));
            let block = RcBlock::new(move |thumb: *mut AnyObject, _err: *mut AnyObject| {
                let encoded = objc2::rc::autoreleasepool(|_| {
                    if thumb.is_null() {
                        return None;
                    }
                    let cg_img: CFTypeRef = unsafe { msg_send![thumb, CGImage] };
                    unsafe { encode_cg_image(cg_img, use_jpeg) }
                });
                if let Ok(mut guard) = tx_slot.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(encoded);
                    }
                }
            });

            let _: () = unsafe {
                msg_send![
                    &*generator,
                    generateBestRepresentationForRequest: &*req,
                    completionHandler: &*block,
                ]
            };

            match rx.recv_timeout(Duration::from_secs(4)) {
                Ok(result) => result,
                Err(_) => {
                    let _: () = unsafe { msg_send![&*generator, cancelRequest: &*req] };
                    None
                }
            }
        })
    }

    fn render_with_imageio(path: &str, use_jpeg: bool) -> Option<CachedThumb> {
        unsafe {
            let path_bytes = path.as_bytes();
            let url = CfGuard(CFURLCreateFromFileSystemRepresentation(
                ptr::null(),
                path_bytes.as_ptr(),
                path_bytes.len() as isize,
                0,
            ));
            if url.0.is_null() {
                return None;
            }

            let src_opts = CfGuard(CFDictionaryCreateMutable(
                ptr::null(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            ) as CFTypeRef);
            if src_opts.0.is_null() {
                return None;
            }
            CFDictionarySetValue(
                src_opts.0 as CFMutableDictionaryRef,
                kCGImageSourceShouldCache,
                kCFBooleanFalse,
            );

            let src = CfGuard(CGImageSourceCreateWithURL(url.0, src_opts.0));
            if src.0.is_null() {
                return None;
            }

            let max_px = MAX_THUMB_PX;
            let max_px_num = CfGuard(CFNumberCreate(
                ptr::null(),
                K_CF_NUMBER_SINT32_TYPE,
                (&max_px as *const i32).cast(),
            ));
            if max_px_num.0.is_null() {
                return None;
            }

            let thumb_opts = CfGuard(CFDictionaryCreateMutable(
                ptr::null(),
                5,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            ) as CFTypeRef);
            if thumb_opts.0.is_null() {
                return None;
            }
            let thumb_dict = thumb_opts.0 as CFMutableDictionaryRef;
            CFDictionarySetValue(
                thumb_dict,
                kCGImageSourceCreateThumbnailFromImageAlways,
                kCFBooleanTrue,
            );
            CFDictionarySetValue(
                thumb_dict,
                kCGImageSourceCreateThumbnailWithTransform,
                kCFBooleanTrue,
            );
            CFDictionarySetValue(
                thumb_dict,
                kCGImageSourceThumbnailMaxPixelSize,
                max_px_num.0,
            );
            CFDictionarySetValue(thumb_dict, kCGImageSourceShouldCache, kCFBooleanFalse);
            CFDictionarySetValue(
                thumb_dict,
                kCGImageSourceShouldCacheImmediately,
                kCFBooleanFalse,
            );

            let cg_img = CfGuard(CGImageSourceCreateThumbnailAtIndex(
                src.0,
                0,
                thumb_opts.0,
            ));
            encode_cg_image(cg_img.0, use_jpeg)
        }
    }

    pub(super) fn render_thumbnail(path: &str, ext: &str) -> Option<CachedThumb> {
        let use_jpeg = prefers_jpeg(ext);
        render_with_quicklook(path, use_jpeg)
            .or_else(|| is_imageio_raster_ext(ext).then(|| render_with_imageio(path, use_jpeg))?)
    }
}

#[cfg(target_os = "macos")]
use macos::render_thumbnail;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_query_path_handles_utf8_spaces_and_rejects_invalid() {
        assert_eq!(
            decode_query_path("path=%2FUsers%2Fmeng%2F%E6%88%AA%E5%9B%BE%201.png"),
            Some("/Users/meng/截图 1.png".into())
        );
        assert_eq!(
            decode_query_path("other=1&path=%2Ftmp%2Fa%23b.jpg"),
            Some("/tmp/a#b.jpg".into())
        );
        assert_eq!(decode_query_path("path=relative/a.png"), None);
        assert_eq!(decode_query_path("path=%2Fbad%00path.png"), None);
        assert_eq!(decode_query_path("foo=bar"), None);
    }

    #[test]
    fn supported_extensions_cover_images_pdf_video_and_psd() {
        for ext in ["png", "jpg", "heic", "pdf", "mp4", "mov", "mkv", "psd", "ai", "dng"] {
            assert!(is_supported_thumb_ext(ext), "expected {ext} to be supported");
        }
        for ext in ["txt", "rs", "json", "zip", "app", ""] {
            assert!(!is_supported_thumb_ext(ext), "expected {ext} not to be supported");
        }
    }

    #[test]
    fn thumb_cache_evicts_least_recently_used_entry() {
        let mut cache = ThumbCache::default();
        for i in 0..=MAX_CACHE_ENTRIES {
            cache.insert(
                CacheKey {
                    path: format!("/img/{i}.png"),
                    mtime_secs: 1,
                    size: 100,
                },
                CachedThumb {
                    bytes: vec![i as u8],
                    mime: "image/png",
                },
            );
        }
        assert_eq!(cache.map.len(), MAX_CACHE_ENTRIES);
        assert!(cache
            .get(&CacheKey {
                path: "/img/0.png".into(),
                mtime_secs: 1,
                size: 100
            })
            .is_none());
        assert!(cache
            .get(&CacheKey {
                path: format!("/img/{MAX_CACHE_ENTRIES}.png"),
                mtime_secs: 1,
                size: 100
            })
            .is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn renders_downsampled_png_thumbnail_for_real_image() {
        let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../app-icon.png");
        assert!(icon.exists(), "app-icon.png fixture should exist");
        let thumb = render_thumbnail(icon.to_str().unwrap(), "png").expect("thumbnail bytes");
        assert_eq!(thumb.mime, "image/png");
        assert!(thumb.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(
            thumb.bytes.len() < 40_000,
            "expected compact thumbnail, got {} bytes",
            thumb.bytes.len()
        );
    }
}
