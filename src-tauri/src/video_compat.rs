//! 视频播放兼容：WebView2 对 mkv/avi/wmv/ts 等容器/编码支持不完整。
//! 本机若有 ffmpeg，则转成缓存 mp4（优先流拷贝，失败再软编码）供扩展屏播放。

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use tauri::Manager;

/// WebView2 / Edge 通常能直接播的容器（仍依赖系统编解码器）
fn webview_native_ext(ext: &str) -> bool {
    matches!(ext, "mp4" | "webm" | "m4v" | "mov")
}

fn file_ext(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub(crate) fn ffmpeg_bin() -> Option<PathBuf> {
    static BIN: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);
    if let Ok(g) = BIN.lock() {
        if let Some(p) = g.as_ref() {
            if p.is_file() {
                return Some(p.clone());
            }
        }
    }
    // 查找顺序：环境变量 → 程序旁 binaries/ → 当前目录 → PATH
    let found = std::env::var("FFMPEG_PATH")
        .ok()
        .map(PathBuf::from)
        .filter(|pb| pb.is_file())
        .or_else(|| {
            let mut cands: Vec<PathBuf> = Vec::new();
            if let Ok(exe) = std::env::current_exe() {
                if let Some(dir) = exe.parent() {
                    cands.push(dir.join("binaries").join("ffmpeg.exe"));
                    cands.push(dir.join("ffmpeg.exe"));
                    cands.push(dir.join("resources").join("ffmpeg.exe"));
                }
            }
            cands.push(PathBuf::from("binaries").join("ffmpeg.exe"));
            cands.push(PathBuf::from("ffmpeg.exe"));
            cands.into_iter().find(|p| p.is_file())
        })
        .or_else(|| which("ffmpeg"));
    if let Some(ref pb) = found {
        if let Ok(mut g) = BIN.lock() {
            *g = Some(pb.clone());
        }
    }
    found
}

fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let cand = dir.join(if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.to_string()
        });
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn cache_key(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取视频信息: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(path.as_bytes());
    h.update(format!("|{mtime}|{}", meta.len()).as_bytes());
    let d = h.finalize();
    Ok(d[..16].iter().map(|b| format!("{b:02x}")).collect())
}

fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("video-compat"))
}

fn run_ffmpeg(bin: &Path, args: &[&str]) -> Result<(), String> {
    let mut cmd = Command::new(bin);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 防止演出时闪出黑色 ffmpeg 控制台窗口
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd
        .output()
        .map_err(|e| format!("无法启动 ffmpeg：{e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let tip = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("转码失败");
    Err(tip.to_string())
}

/// 返回可给 WebView 播放的本地路径：原生格式原样返回；否则尝试 ffmpeg 转成 mp4 缓存。
#[tauri::command]
pub async fn ensure_playable_video(app: tauri::AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ensure_playable_video_blocking(&app, &path))
        .await
        .map_err(|e| e.to_string())?
}

fn ensure_playable_video_blocking(app: &tauri::AppHandle, path: &str) -> Result<String, String> {
    if !Path::new(path).is_file() {
        return Err("视频文件不存在".into());
    }
    let ext = file_ext(path);
    if webview_native_ext(&ext) {
        return Ok(path.to_string());
    }

    let Some(ffmpeg) = ffmpeg_bin() else {
        // 无 ffmpeg：仍返回原路径，让 WebView 尽力播；前端可提示装 ffmpeg
        return Ok(path.to_string());
    };

    let key = cache_key(path)?;
    // 同一个视频并发转码串行化，避免双写 .part 与 Windows rename 锁冲突
    static KEY_LOCKS: OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::Mutex<()>>>>> = OnceLock::new();
    let key_mu = {
        let map_mu = KEY_LOCKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        let mut map = map_mu.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(key.clone())
            .or_insert_with(|| std::sync::Arc::new(std::sync::Mutex::new(())))
            .clone()
    };
    let _guard = key_mu.lock().unwrap_or_else(|e| e.into_inner());

    let dir = cache_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("{key}.mp4"));
    if out.is_file() {
        if let Ok(meta) = out.metadata() {
            if meta.len() > 0 {
                return Ok(out.to_string_lossy().into_owned());
            }
        }
    }
    static PART_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = PART_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let part = dir.join(format!("{key}.{}.{seq}.mp4.part", std::process::id()));
    let _ = std::fs::remove_file(&part);

    let src = path;
    let dst = part.to_string_lossy();
    // 优先无损转封装（H.264/AAC 在 mkv/avi/ts 里很常见）
    let copy_ok = run_ffmpeg(
        &ffmpeg,
        &[
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            src,
            "-map",
            "0:v:0?",
            "-map",
            "0:a:0?",
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            dst.as_ref(),
        ],
    )
    .is_ok();

    if !copy_ok {
        let _ = std::fs::remove_file(&part);
        // 软编码兜底：兼容 HEVC/WMV/MPEG2 等 WebView 常播不了的轨
        run_ffmpeg(
            &ffmpeg,
            &[
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                src,
                "-map",
                "0:v:0?",
                "-map",
                "0:a:0?",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "20",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                "-f",
                "mp4",
                dst.as_ref(),
            ],
        )?;
    }

    std::fs::rename(&part, &out).map_err(|e| format!("写入转码缓存失败：{e}"))?;
    prune_cache(&dir, 40);
    Ok(out.to_string_lossy().into_owned())
}

fn prune_cache(dir: &Path, keep: usize) {
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "mp4"))
        .filter_map(|e| {
            let t = e.metadata().ok()?.modified().ok()?;
            Some((t, e.path()))
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(p);
    }
}

/// 前端提示用：本机是否检测到 ffmpeg
#[tauri::command]
pub fn ffmpeg_available() -> bool {
    ffmpeg_bin().is_some()
}
