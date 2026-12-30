// 主业务存档使用 stage.db。仅首次迁移读取 store.json，正文文件仍独立保存。
mod db;
mod disk;

use disk::{atomic_write, list_backups, unique_tmp_path, write_backup, BACKUP_DIR, STORE_FILE};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// 串行化 stage.db 与转写正文的原子读写，防止 Windows 并发覆盖触发 ERROR_SHARING_VIOLATION 或写花
static STORE_LOCK: Mutex<()> = Mutex::new(());
const PORTABLE_DIR: &str = "data";

fn appdata_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {e}"))?;
    Ok(dir)
}

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
}

/// 探测目录是否可写（创建 + 写唯一探针文件，避免并发碰撞）
fn dir_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = unique_tmp_path(dir, ".sp_write_probe");
    let ok = std::fs::write(&probe, b"ok").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

pub(crate) fn portable_dir() -> Option<PathBuf> {
    // 每次读写都写探针文件是纯 IO 浪费；目录可写性一个进程内基本不变，缓存即可
    // （用户中途改了目录权限，重启应用生效）
    static CACHE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    CACHE
        .get_or_init(|| {
            let base = exe_dir()?;
            let dir = base.join(PORTABLE_DIR);
            dir_writable(&dir).then_some(dir)
        })
        .clone()
}

pub(crate) fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    portable_dir().map(Ok).unwrap_or_else(|| appdata_dir(app))
}

// 只读旧目录。即使本地 JSON 损坏，也保留原件供人工核对。
fn legacy(dir: &Path, fallback: Option<&Path>) -> Result<Option<String>, String> {
    let mut damaged = false;
    let mut best: Option<(i64, String)> = None;
    for root in std::iter::once(dir).chain(fallback) {
        let primary = root.join(STORE_FILE);
        let backups = root.join(BACKUP_DIR);
        let candidates = std::iter::once(primary).chain(
            list_backups(&backups)
                .map_err(|e| e.to_string())?
                .into_iter()
                .map(|(_, p)| p),
        );
        for path in candidates {
            if !path.try_exists().map_err(|e| e.to_string())? {
                continue;
            }
            let bytes =
                std::fs::read(&path).map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
            if let Ok(raw) = String::from_utf8(bytes) {
                match db::valid_legacy(&raw) {
                    Ok(true) => {
                        let saved_at = serde_json::from_str::<serde_json::Value>(&raw)
                            .ok()
                            .and_then(|v| v.get("savedAt").and_then(|n| n.as_i64()))
                            .unwrap_or(0);
                        if best.as_ref().map(|(at, _)| saved_at > *at).unwrap_or(true) {
                            best = Some((saved_at, raw));
                        }
                        continue;
                    }
                    Ok(false) | Err(_) => {}
                }
            }
            damaged = true;
        }
    }
    if let Some((_, raw)) = best {
        return Ok(Some(raw));
    }
    if let Some(root) = fallback {
        if root.join(db::FILE).try_exists().map_err(|e| e.to_string())?
            && db::has_saved_data(&root.join(db::FILE))?
        {
            return Err("发现另一份 stage.db，请核对数据目录后再恢复".into());
        }
    }
    if damaged {
        return Err("旧存档及备份无法解析，已停止自动覆盖".into());
    }
    Ok(None)
}

fn load_from(dir: &Path, fallback: Option<&Path>) -> Result<String, String> {
    let target = dir.join(db::FILE);
    let exists = target.try_exists().map_err(|e| e.to_string())?;
    if !exists {
        // 新库不能接管另一份数据库遗留的日志。
        for suffix in ["-wal", "-shm", "-journal"] {
            if dir
                .join(format!("{}{suffix}", db::FILE))
                .try_exists()
                .map_err(|e| e.to_string())?
            {
                return Err("主库缺失但仍有 SQLite 日志，请保留数据目录并核对原库".into());
            }
        }
    }
    let portable_empty = exists && db::has_saved_data(&target).map(|saved| !saved).unwrap_or(false);
    let quarantined = std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("stage.db.bad-")
        });
    if !exists || (portable_empty && !quarantined) {
        if let Some(ad) = fallback {
            let source = ad.join(db::FILE);
            if source.try_exists().map_err(|e| e.to_string())? && db::has_saved_data(&source)? {
                let moved = if portable_empty {
                    Some(db::aside_empty(dir)?)
                } else {
                    None
                };
                if let Err(error) = db::copy_online(&source, &target) {
                    if let Some(moved) = moved {
                        let _ = db::restore_aside(&moved);
                    }
                    return Err(error);
                }
                if let Some(moved) = moved {
                    for (_, dest) in moved {
                        let _ = std::fs::remove_file(dest);
                    }
                }
            }
        }
    }
    db::load(dir, || legacy(dir, fallback))
}

/// 首次启动从旧数据目录迁移；有效的本地数据库永远优先。
#[tauri::command]
pub async fn store_load(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        let dir = data_dir(&app)?;
        let fallback = app.path().app_data_dir().map_err(|e| e.to_string())?;
        load_from(&dir, (fallback != dir).then_some(fallback.as_path()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn store_save(
    app: tauri::AppHandle,
    patch: db::Patch,
    backup: Option<bool>,
) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        db::save(&data_dir(&app)?, patch, backup.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn store_export(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        db::export(&data_dir(&app)?)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 单独存一份备份（例如被文件数据覆盖前的本机旧数据）
#[tauri::command]
pub async fn store_backup(app: tauri::AppHandle, json: String, tag: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let tag: String = tag
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(16)
            .collect();
        let _guard = STORE_LOCK.lock();
        if !db::valid_legacy(&json)? {
            return Err("备份格式错误".into());
        }
        write_backup(
            &data_dir(&app)?,
            if tag.is_empty() { "manual" } else { &tag },
            json.as_bytes(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 打开数据目录（设置里“打开数据文件夹”）
#[tauri::command]
pub fn store_dir(app: tauri::AppHandle) -> Result<String, String> {
    Ok(data_dir(&app)?.to_string_lossy().into_owned())
}

// ───────── 转写正文文件：data\transcribe\<id>.txt ─────────
// 正文几 MB 级，不进 localStorage / store.json（索引与记录键只存 textLen/preview），
// 按需读写文件。id 仅放行字母数字（genId 产物域），拼路径前过滤防穿越；
// 不收绝对路径、不走 ApprovedSavePaths——与白名单等价的另一套安全模型。

fn transcribe_txt_path(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    if safe.is_empty() || safe != id {
        return Err("记录 id 不合法".into());
    }
    Ok(data_dir(app)?
        .join("transcribe")
        .join(format!("{safe}.txt")))
}

#[tauri::command]
pub async fn transcribe_read_text(app: tauri::AppHandle, id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcribe_txt_path(&app, &id)?;
        Ok(std::fs::read_to_string(path).unwrap_or_default()) // 缺文件 = 空正文
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn transcribe_write_text(
    app: tauri::AppHandle,
    id: String,
    text: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        let path = transcribe_txt_path(&app, &id)?;
        let dir = path.parent().ok_or("路径异常")?.to_path_buf();
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建转写目录失败: {e}"))?;
        let tmp = unique_tmp_path(&dir, &format!("{id}.txt"));
        atomic_write(&tmp, &path, text.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn transcribe_delete_text(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = transcribe_txt_path(&app, &id)?;
        let _ = std::fs::remove_file(path); // 不存在也算成功
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 全文搜索：对给定记录 id 的正文文件顺序扫描（spawn_blocking，不卡 UI），返回命中 id。
/// id 列表来自前端索引，杜绝任意路径
#[tauri::command]
pub async fn transcribe_search_text(
    app: tauri::AppHandle,
    ids: Vec<String>,
    query: String,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let q = query.to_lowercase();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let dir = data_dir(&app)?.join("transcribe");
        let mut hits = Vec::new();
        for id in ids {
            let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            if safe != id || safe.is_empty() {
                continue;
            }
            if let Ok(s) = std::fs::read_to_string(dir.join(format!("{safe}.txt"))) {
                if s.to_lowercase().contains(&q) {
                    hits.push(id);
                }
            }
        }
        Ok(hits)
    })
    .await
    .map_err(|e| e.to_string())?
}
