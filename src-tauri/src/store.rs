// 主业务存档使用 stage.db。仅首次迁移读取 store.json，正文文件仍独立保存。
mod db;
mod disk;

use std::path::{Path, PathBuf};
use disk::{atomic_write, list_backups, unique_tmp_path, write_backup, BACKUP_DIR, STORE_FILE};
use parking_lot::Mutex;
use tauri::Manager;

/// 串行化 store.json 与转写正文的原子读写，防止 Windows 并发覆盖触发 ERROR_SHARING_VIOLATION 或写花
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

/// 从 AppData 迁到安装目录 data/（只在目标还没有有效 store 时）
fn migrate_from_appdata(app: &tauri::AppHandle, dest: &Path) {
    if dest.join(db::FILE).exists() { return; }
    let dest_store = dest.join(STORE_FILE);
    if dest_store.is_file() {
        if let Ok(s) = std::fs::read_to_string(&dest_store) {
            if is_valid(&s) {
                return;
            }
        }
    }
    let Ok(src_dir) = appdata_dir(app) else {
        return;
    };
    if src_dir == dest {
        return;
    }
    if src_dir.join(db::FILE).exists() { return; }
    let src_store = src_dir.join(STORE_FILE);
    if let Ok(bytes) = std::fs::read(&src_store) {
        if is_valid(&String::from_utf8_lossy(&bytes)) {
            let tmp = unique_tmp_path(dest, STORE_FILE);
            let _ = atomic_write(&tmp, &dest_store, &bytes);
        }
    }
    // 顺带把 backups 拷一份（不覆盖已有）
    let src_b = src_dir.join(BACKUP_DIR);
    let dest_b = dest.join(BACKUP_DIR);
    if src_b.is_dir() {
        let _ = std::fs::create_dir_all(&dest_b);
        if let Ok(rd) = std::fs::read_dir(&src_b) {
            for e in rd.flatten() {
                let to = dest_b.join(e.file_name());
                if !to.exists() {
                    let _ = std::fs::copy(e.path(), to);
                }
            }
        }
    }
}

pub(crate) fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    // 迁移会整份读旧 store.json 并校验，每进程只做一次（OnceLock::get_or_init 保证并发安全）
    static MIGRATED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    if let Some(dir) = portable_dir() {
        MIGRATED.get_or_init(|| {
            migrate_from_appdata(app, &dir);
        });
        return Ok(dir);
    }
    appdata_dir(app)
}

/// 轻量校验：整份文档可解析且顶层有 data 对象。不建 Value DOM——
/// 几十 MB 存档每次保存都全量建树要数百 ms，流式校验快 5–10 倍
fn is_valid(s: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Check {
        #[serde(rename = "data")]
        _data: std::collections::HashMap<String, serde::de::IgnoredAny>,
    }
    serde_json::from_str::<Check>(s).is_ok()
}

fn try_load_from(dir: &Path) -> Option<String> {
    if let Ok(s) = std::fs::read_to_string(dir.join(STORE_FILE)) {
        if is_valid(&s) {
            return Some(s);
        }
    }
    for (_, p) in list_backups(&dir.join(BACKUP_DIR)) {
        if let Ok(s) = std::fs::read_to_string(&p) {
            if is_valid(&s) {
                return Some(s);
            }
        }
    }
    None
}

/// 首次启动从旧数据目录迁移；有效的本地数据库永远优先。
#[tauri::command]
pub async fn store_load(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        let dir = data_dir(&app)?;
        let target = dir.join(db::FILE);
        let fallback = appdata_dir(&app).ok().filter(|ad| ad != &dir);
        if !target.exists() && !dir.join(STORE_FILE).exists() {
            if let Some(ad) = &fallback {
                if ad.join(db::FILE).exists() {
                    db::copy_online(&ad.join(db::FILE), &target)?;
                }
            }
        }
        db::load(&dir, || try_load_from(&dir).or_else(|| fallback.and_then(|ad| try_load_from(&ad))))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn store_save(app: tauri::AppHandle, patch: db::Patch, backup: Option<bool>) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        db::save(&data_dir(&app)?, patch, backup.unwrap_or(false))
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn store_export(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        db::export(&data_dir(&app)?)
    }).await.map_err(|e| e.to_string())?
}

/// 单独存一份备份（例如被文件数据覆盖前的本机旧数据）
#[tauri::command]
pub async fn store_backup(app: tauri::AppHandle, json: String, tag: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let tag: String = tag.chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();
        let _guard = STORE_LOCK.lock();
        write_backup(&data_dir(&app)?, if tag.is_empty() { "manual" } else { &tag }, json.as_bytes())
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
    Ok(data_dir(app)?.join("transcribe").join(format!("{safe}.txt")))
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
pub async fn transcribe_write_text(app: tauri::AppHandle, id: String, text: String) -> Result<(), String> {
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
