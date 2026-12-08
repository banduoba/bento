//! 系统图标：macOS 上用 NSWorkspace `iconForFile:` 栅格化成 PNG data URL。
//! 文件列表、搜索、位置卷和自定义收藏共用。
//! 侧边栏里的主目录、桌面、文稿等已知目录不用这套图（那是蓝文件夹加角标），
//! 前端改用内置的独立彩色字形。非 macOS 返回空图标。

use serde::Serialize;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
use std::sync::{LazyLock, Mutex};

#[derive(Serialize)]
pub struct FileIcon {
    path: String,
    /// `data:image/png;base64,...`，取不到则为 null
    icon: Option<String>,
    /// 单色模板图标。深色模式只反色这类图，彩色系统图标必须保持原色。
    template: bool,
}

const MAX_PATHS: usize = 128;
#[cfg(any(target_os = "macos", test))]
const MAX_CACHE_ENTRIES: usize = 512;
/// 侧边栏 CSS 16px；64px 位图在 Retina 上仍超过 2x。
#[cfg(target_os = "macos")]
const ICON_PX: f64 = 64.0;

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct IconCache {
    map: std::collections::HashMap<String, (String, bool)>,
    order: std::collections::VecDeque<String>,
}

#[cfg(any(target_os = "macos", test))]
impl IconCache {
    fn get(&mut self, key: &str) -> Option<(String, bool)> {
        let value = self.map.get(key).cloned()?;
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            if let Some(k) = self.order.remove(pos) {
                self.order.push_back(k);
            }
        }
        Some(value)
    }

    fn insert(&mut self, key: String, value: (String, bool)) {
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

#[cfg(target_os = "macos")]
static CACHE: LazyLock<Mutex<IconCache>> = LazyLock::new(|| Mutex::new(IconCache::default()));

#[cfg(any(target_os = "macos", test))]
fn is_unique_file_ext(ext: &str) -> bool {
    matches!(
        ext,
        "app"
            | "icns"
            | "ico"
            | "exe"
            | "lnk"
            | "webloc"
            | "url"
            | "alias"
            | "dmg"
            | "pkg"
            | "mpkg"
            | "prefpane"
            | "qlgenerator"
            | "plugin"
            | "bundle"
            | "framework"
            | "action"
            | "workflow"
            | "scptd"
    )
}

#[cfg(any(target_os = "macos", test))]
fn is_package_dir_ext(ext: &str) -> bool {
    matches!(
        ext,
        "app"
            | "bundle"
            | "framework"
            | "pkg"
            | "mpkg"
            | "prefpane"
            | "qlgenerator"
            | "plugin"
            | "xcodeproj"
            | "xcworkspace"
            | "playground"
            | "photoslibrary"
            | "photolibrary"
            | "musiclibrary"
            | "tvlibrary"
            | "rtfd"
            | "pages"
            | "numbers"
            | "key"
            | "scptd"
            | "workflow"
            | "action"
            | "appex"
            | "kext"
            | "xpc"
    )
}

#[cfg(any(target_os = "macos", test))]
fn icon_cache_key_with_home(path: &str, home: Option<&str>) -> String {
    let p = std::path::Path::new(path);
    let Ok(md) = std::fs::symlink_metadata(p) else {
        return format!("path:{path}");
    };
    if md.file_type().is_symlink() {
        return format!("path:{path}");
    }
    let ext = p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if md.is_file() {
        if !is_unique_file_ext(&ext) {
            return format!("file-ext:{ext}");
        }
        return format!("path:{path}");
    }
    if md.is_dir() {
        if path == "/" || is_package_dir_ext(&ext) {
            return format!("path:{path}");
        }
        if let Some(parent) = p.parent().and_then(|d| d.to_str()) {
            if parent == "/" || parent == "/Volumes" || home.is_some_and(|h| h == parent) {
                return format!("path:{path}");
            }
        }
        if p.join("Icon\r").exists() {
            return format!("path:{path}");
        }
        return "dir-generic".to_string();
    }
    format!("path:{path}")
}

#[cfg(target_os = "macos")]
fn icon_cache_key(path: &str) -> String {
    static HOME: LazyLock<Option<String>> = LazyLock::new(|| std::env::var("HOME").ok());
    icon_cache_key_with_home(path, HOME.as_deref())
}

#[tauri::command]
pub async fn file_icons(paths: Vec<String>, app: AppHandle) -> Result<Vec<FileIcon>, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        return Ok(paths
            .into_iter()
            .take(MAX_PATHS)
            .map(|path| FileIcon {
                path,
                icon: None,
                template: false,
            })
            .collect());
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        // 绘图状态是线程局部的，必须在主线程画，和剪贴板写入同一约定。
        app.run_on_main_thread(move || {
            let _ = tx.send(render_all(paths));
        })
        .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())?
    }
}

#[cfg(target_os = "macos")]
fn render_all(paths: Vec<String>) -> Vec<FileIcon> {
    paths
        .into_iter()
        .take(MAX_PATHS)
        .map(|path| {
            if !path.starts_with('/') {
                return FileIcon {
                    path,
                    icon: None,
                    template: false,
                };
            }
            match cached_icon(&path) {
                Some((icon, template)) => FileIcon {
                    path,
                    icon: Some(icon),
                    template,
                },
                None => FileIcon {
                    path,
                    icon: None,
                    template: false,
                },
            }
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn cached_icon(path: &str) -> Option<(String, bool)> {
    let key = icon_cache_key(path);
    if let Some(hit) = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
    {
        return Some(hit);
    }
    // 每张图标独立 autoreleasepool，避免批量渲染时临时 NSImage / 位图缓冲堆积在主线程。
    let rendered = objc2::rc::autoreleasepool(|_| render_icon(path))?;
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, rendered.clone());
    Some(rendered)
}

#[cfg(target_os = "macos")]
fn render_icon(path: &str) -> Option<(String, bool)> {
    use objc2_app_kit::{NSCalibratedRGBColorSpace, NSWorkspace};
    use objc2_foundation::{NSSize, NSString};

    let icon = NSWorkspace::sharedWorkspace().iconForFile(&NSString::from_str(path));
    if !icon.isValid() {
        return None;
    }
    let template = icon.isTemplate();
    icon.setSize(NSSize::new(ICON_PX, ICON_PX));
    // 颜色空间名是 AppKit 导出的静态引用，内容由系统保证有效。
    let color_space = unsafe { NSCalibratedRGBColorSpace };
    let bytes = draw_png(&icon, color_space).or_else(|| tiff_png(&icon))?;
    Some((format!("data:image/png;base64,{}", b64(&bytes)), template))
}

#[cfg(target_os = "macos")]
fn draw_png(
    icon: &objc2_app_kit::NSImage,
    color_space: &objc2_foundation::NSString,
) -> Option<Vec<u8>> {
    use objc2::AnyThread;
    use objc2_app_kit::{NSBitmapImageRep, NSCompositingOperation, NSGraphicsContext};
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let px = ICON_PX as isize;
    let rep = unsafe {
        // planes 传 null：由 AppKit 分配像素缓冲。
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(),
            std::ptr::null_mut(),
            px,
            px,
            8,
            4,
            true,
            false,
            color_space,
            0,
            0,
        )
    }?;
    let ctx = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
    let _restore = GraphicsStateGuard::push();
    NSGraphicsContext::setCurrentContext(Some(&ctx));
    let dest = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(ICON_PX, ICON_PX));
    // fromRect 为 NSZeroRect 时画出整张图。先清成透明，避免位图缓冲里的脏像素。
    let zero = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(0.0, 0.0));
    icon.drawInRect_fromRect_operation_fraction(dest, zero, NSCompositingOperation::Clear, 1.0);
    icon.drawInRect_fromRect_operation_fraction(
        dest,
        zero,
        NSCompositingOperation::SourceOver,
        1.0,
    );
    drop(_restore);
    png_bytes(&rep)
}

#[cfg(target_os = "macos")]
fn tiff_png(icon: &objc2_app_kit::NSImage) -> Option<Vec<u8>> {
    use objc2_app_kit::NSBitmapImageRep;
    let tiff = icon.TIFFRepresentation()?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
    png_bytes(&rep)
}

#[cfg(target_os = "macos")]
fn png_bytes(rep: &objc2_app_kit::NSBitmapImageRep) -> Option<Vec<u8>> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRepPropertyKey};
    use objc2_foundation::NSDictionary;

    let props = NSDictionary::<NSBitmapImageRepPropertyKey, AnyObject>::new();
    // 空属性字典是 PNG 导出的正确参数。
    let data =
        unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &props) }?;
    let bytes = data.to_vec();
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(bytes)
    } else {
        None
    }
}

/// 配对 +saveGraphicsState / +restoreGraphicsState，绘图中途失败也会还原当前上下文。
#[cfg(target_os = "macos")]
struct GraphicsStateGuard;

#[cfg(target_os = "macos")]
impl GraphicsStateGuard {
    fn push() -> Self {
        objc2_app_kit::NSGraphicsContext::saveGraphicsState_class();
        Self
    }
}

#[cfg(target_os = "macos")]
impl Drop for GraphicsStateGuard {
    fn drop(&mut self) {
        objc2_app_kit::NSGraphicsContext::restoreGraphicsState_class();
    }
}

#[cfg(any(target_os = "macos", test))]
fn b64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut chunks = data.chunks_exact(3);
    for c in chunks.by_ref() {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
    }
    let rem = chunks.remainder();
    if rem.len() == 1 {
        let n = (rem[0] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem.len() == 2 {
        let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{b64, icon_cache_key_with_home, IconCache, MAX_CACHE_ENTRIES};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn base64_vectors() {
        assert_eq!(b64(b""), "");
        assert_eq!(b64(b"f"), "Zg==");
        assert_eq!(b64(b"fo"), "Zm8=");
        assert_eq!(b64(b"foo"), "Zm9v");
        assert_eq!(b64(b"hello"), "aGVsbG8=");
    }

    #[test]
    fn icon_cache_evicts_least_recently_used_when_full() {
        let mut cache = IconCache::default();
        for i in 0..=MAX_CACHE_ENTRIES {
            cache.insert(format!("k{i}"), (format!("v{i}"), false));
            if i == 1 {
                assert!(cache.get("k0").is_some());
            }
        }
        assert_eq!(cache.map.len(), MAX_CACHE_ENTRIES);
        assert!(cache.get("k1").is_none());
        assert!(cache.get("k0").is_some());
    }

    #[test]
    fn icon_cache_key_shares_regular_files_and_ordinary_dirs_but_preserves_special_items() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("bento-icon-key-{}-{nonce}", std::process::id()));
        let home = root.join("home");
        let docs = home.join("Documents");
        let sub1 = docs.join("sub1");
        let sub2 = docs.join("sub2");
        let custom = docs.join("custom");
        let app = docs.join("Demo.app");
        fs::create_dir_all(&sub1).unwrap();
        fs::create_dir_all(&sub2).unwrap();
        fs::create_dir_all(&custom).unwrap();
        fs::create_dir_all(&app).unwrap();
        fs::write(custom.join("Icon\r"), b"").unwrap();
        let a = sub1.join("a.rs");
        let b = sub2.join("b.rs");
        let pkg = sub1.join("install.pkg");
        fs::write(&a, b"fn main(){}").unwrap();
        fs::write(&b, b"fn other(){}").unwrap();
        fs::write(&pkg, b"pkg").unwrap();

        let h = home.to_str();
        assert_eq!(icon_cache_key_with_home(a.to_str().unwrap(), h), "file-ext:rs");
        assert_eq!(icon_cache_key_with_home(b.to_str().unwrap(), h), "file-ext:rs");
        assert_eq!(icon_cache_key_with_home(sub1.to_str().unwrap(), h), "dir-generic");
        assert_eq!(icon_cache_key_with_home(sub2.to_str().unwrap(), h), "dir-generic");
        assert!(icon_cache_key_with_home(docs.to_str().unwrap(), h).starts_with("path:"));
        assert!(icon_cache_key_with_home(custom.to_str().unwrap(), h).starts_with("path:"));
        assert!(icon_cache_key_with_home(app.to_str().unwrap(), h).starts_with("path:"));
        assert!(icon_cache_key_with_home(pkg.to_str().unwrap(), h).starts_with("path:"));

        let _ = fs::remove_dir_all(&root);
    }
}
