//! 应用运行日志：统一落盘到 `<data_dir>/logs/app-YYYY-MM-DD.log`（便携模式即程序同级 `data/logs/`）
//! - 按天切分，单文件超 10 MB 自动轮转，最多保留 20 个日志文件
//! - 启动时自动记录版本、PID、程序路径与数据目录，并挂载 panic 钩子
//! - 前端可通过 `app_log` 命令将关键事件与异常写入同一份日志，方便现场排查

use parking_lot::Mutex;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const LOG_SUBDIR: &str = "logs";
const MAX_FILE_BYTES: u64 = 10 * 1024 * 1024;
const KEEP_FILES: usize = 20;

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy)]
struct LocalStamp {
    year: u16,
    month: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    millis: u16,
}

#[cfg(windows)]
fn now_stamp() -> LocalStamp {
    #[repr(C)]
    struct SystemTimeWin {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    extern "system" {
        fn GetLocalTime(lp_system_time: *mut SystemTimeWin);
    }
    let mut st = SystemTimeWin {
        year: 1970,
        month: 1,
        day_of_week: 0,
        day: 1,
        hour: 0,
        minute: 0,
        second: 0,
        milliseconds: 0,
    };
    unsafe {
        GetLocalTime(&mut st);
    }
    LocalStamp {
        year: st.year,
        month: st.month,
        day: st.day,
        hour: st.hour,
        minute: st.minute,
        second: st.second,
        millis: st.milliseconds,
    }
}

#[cfg(not(windows))]
fn now_stamp() -> LocalStamp {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis() as u16;
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let hour = (rem / 3600) as u16;
    let minute = ((rem % 3600) / 60) as u16;
    let second = (rem % 60) as u16;
    // Howard Hinnant civil-from-days (UTC)
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u16;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u16;
    let year = (if month <= 2 { y + 1 } else { y }) as u16;
    LocalStamp {
        year,
        month,
        day,
        hour,
        minute,
        second,
        millis,
    }
}

pub(crate) fn format_timestamp() -> String {
    let s = now_stamp();
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        s.year, s.month, s.day, s.hour, s.minute, s.second, s.millis
    )
}

fn today_file_name() -> String {
    let s = now_stamp();
    format!("app-{:04}-{:02}-{:02}.log", s.year, s.month, s.day)
}

fn fallback_log_dir() -> PathBuf {
    if let Some(d) = crate::store::portable_dir() {
        let p = d.join(LOG_SUBDIR);
        if fs::create_dir_all(&p).is_ok() {
            return p;
        }
    }
    let tmp = std::env::temp_dir().join("StagePlayer-Logs");
    let _ = fs::create_dir_all(&tmp);
    tmp
}

pub(crate) fn log_dir() -> PathBuf {
    if let Some(d) = LOG_DIR.get() {
        return d.clone();
    }
    fallback_log_dir()
}

pub(crate) fn updater_log_path() -> PathBuf {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    dir.join("updater.log")
}

fn cleanup_old_logs(dir: &Path, active: &Path) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("log") {
                return None;
            }
            let name = p.file_name()?.to_string_lossy();
            if !name.starts_with("app-") {
                return None;
            }
            let mt = e.metadata().ok()?.modified().ok()?;
            Some((mt, p))
        })
        .collect();
    files.sort_by_key(|(time, path)| (path != active, std::cmp::Reverse(*time)));
    for (_, old) in files.into_iter().skip(KEEP_FILES) {
        let _ = fs::remove_file(old);
    }
}

fn rotate_if_large(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return true;
    };
    if meta.len() < MAX_FILE_BYTES {
        return false;
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("app");
    let rotated = path.with_file_name(format!("{stem}.{ts}.log"));
    fs::rename(path, rotated).is_ok()
}

pub(crate) fn write_line(level: &str, tag: &str, msg: &str) {
    append_line(&log_dir(), level, tag, msg);
}

fn append_line(dir: &Path, level: &str, tag: &str, msg: &str) {
    let _guard = WRITE_LOCK.lock();
    let _ = fs::create_dir_all(&dir);
    let file_path = dir.join(today_file_name());
    let created = rotate_if_large(&file_path);

    let clean_msg = msg.replace('\r', " ").replace('\n', " \\n ");
    let line = format!(
        "[{}] [{}] [{}] {}\r\n",
        format_timestamp(),
        level,
        tag,
        clean_msg
    );
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
    {
        let _ = f.write_all(line.as_bytes());
        let _ = f.flush();
        if created {
            cleanup_old_logs(dir, &file_path);
        }
    }
}

pub(crate) fn info(tag: &str, msg: impl AsRef<str>) {
    write_line("INFO", tag, msg.as_ref());
}

pub(crate) fn warn(tag: &str, msg: impl AsRef<str>) {
    write_line("WARN", tag, msg.as_ref());
}

pub(crate) fn error(tag: &str, msg: impl AsRef<str>) {
    write_line("ERROR", tag, msg.as_ref());
}

/// 初始化日志目录（优先 `<exe_dir>/data/logs`，回退 `<AppData>/logs`）并安装 panic 钩子
pub(crate) fn init(app: &tauri::AppHandle) {
    let base = crate::store::data_dir(app).unwrap_or_else(|_| fallback_log_dir());
    let dir = if base.file_name().and_then(|s| s.to_str()) == Some(LOG_SUBDIR) {
        base
    } else {
        base.join(LOG_SUBDIR)
    };
    let _ = fs::create_dir_all(&dir);
    let _ = LOG_DIR.set(dir.clone());
    cleanup_old_logs(&dir, &dir.join(today_file_name()));

    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".into());
        let payload = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(|s| s.as_str()))
            .unwrap_or("<non-string panic>");
        write_line("PANIC", "rust", &format!("{payload} at {loc}"));
        prev_hook(info);
    }));

    let exe = std::env::current_exe()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "<unknown>".into());
    info(
        "boot",
        format!(
            "StagePlayer v{} started pid={} exe={} log_dir={}",
            env!("CARGO_PKG_VERSION"),
            std::process::id(),
            exe,
            dir.display()
        ),
    );
}

#[tauri::command]
pub fn app_log(level: String, tag: String, message: String) {
    let lvl = match level.trim().to_ascii_uppercase().as_str() {
        "ERROR" | "ERR" => "ERROR",
        "WARN" | "WARNING" => "WARN",
        "DEBUG" => "DEBUG",
        _ => "INFO",
    };
    let clean_tag: String = tag
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == ':')
        .take(32)
        .collect();
    let tag_s = if clean_tag.is_empty() {
        "ui"
    } else {
        clean_tag.as_str()
    };
    // 限制单条前端日志长度，避免误传整段 base64 撑爆日志
    let msg = if message.len() > 2000 {
        let mut end = 2000;
        while end > 0 && !message.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…(truncated {} bytes)", &message[..end], message.len())
    } else {
        message
    };
    write_line(lvl, tag_s, &msg);
}

#[tauri::command]
pub fn app_log_dir() -> String {
    log_dir().to_string_lossy().into_owned()
}

#[tauri::command]
pub fn app_open_log_dir() -> Result<String, String> {
    let dir = log_dir();
    let _ = fs::create_dir_all(&dir);
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开日志目录失败：{e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开日志目录失败：{e}"))?;
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开日志目录失败：{e}"))?;
    }
    Ok(dir.to_string_lossy().into_owned())
}

#[test]
fn prune_during_rotation_without_restart() {
    let dir = std::env::temp_dir().join(format!(
        "stage-log-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    for n in 0..KEEP_FILES {
        fs::write(dir.join(format!("app-{n}.log")), "").unwrap();
    }
    fs::write(dir.join("updater.log"), "keep").unwrap();
    let active = dir.join(today_file_name());
    for _ in 0..2 {
        fs::File::create(&active)
            .unwrap()
            .set_len(MAX_FILE_BYTES)
            .unwrap();
        append_line(&dir, "INFO", "test", "ok");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), KEEP_FILES + 1);
        assert!(fs::read_to_string(&active).unwrap().contains("ok"));
        assert!(dir.join("updater.log").exists());
    }
    fs::remove_dir_all(dir).unwrap();
}
