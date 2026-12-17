// 持久化：把前端 localStorage 里的 sp.* 数据落到磁盘 store.json
// 优先：安装目录旁 data/（和 exe 同级，升级只换 exe 时转写/节目单都还在）
// 回退：系统 AppData（安装目录不可写时，如 Program Files）
// localStorage 仍是运行时缓存；写入先 .tmp 再 rename；旧文件定期轮转进 backups/

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use parking_lot::Mutex;
use tauri::Manager;

/// 串行化 store.json 与转写正文的原子读写，防止 Windows 并发覆盖触发 ERROR_SHARING_VIOLATION 或写花
static STORE_LOCK: Mutex<()> = Mutex::new(());
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn unique_tmp_path(dir: &Path, base: &str) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!("{base}.tmp.{}.{seq}", std::process::id()))
}

const STORE_FILE: &str = "store.json";
const BACKUP_DIR: &str = "backups";
const PORTABLE_DIR: &str = "data";
/// 自动备份最短间隔
const BACKUP_EVERY: Duration = Duration::from_secs(10 * 60);
/// 保留的备份份数
const BACKUP_KEEP: usize = 20;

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
/// 原子写入：先写同目录 .tmp 并 fsync，再 rename 覆盖目标。
/// sync_all 把断电丢失窗口从「整个自动备份周期」缩到「最后一笔」；
/// 同卷 rename 是目录项级替换，进程崩溃不会留下半截的目标文件
fn atomic_write(tmp: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
    {
        use std::io::Write;
        let mut f = std::fs::File::create(tmp).map_err(|e| format!("写入失败: {e}"))?;
        if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
            let _ = std::fs::remove_file(tmp);
            return Err(format!("写入失败: {e}"));
        }
    }
    // Windows 杀软/索引器偶尔短暂占用目标文件，短重试可避免误报写入失败
    let mut last_err = None;
    for attempt in 0..5 {
        match std::fs::rename(tmp, target) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(20 * (attempt + 1)));
            }
        }
    }
    let _ = std::fs::remove_file(tmp);
    Err(format!("写入失败: {}", last_err.map(|e| e.to_string()).unwrap_or_default()))
}

fn migrate_from_appdata(app: &tauri::AppHandle, dest: &Path) {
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

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// backups/ 下按修改时间从新到旧
fn list_backups(dir: &Path) -> Vec<(SystemTime, PathBuf)> {
    let mut v: Vec<(SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v
}

fn write_backup(dir: &Path, tag: &str, contents: &[u8]) -> Result<(), String> {
    let bdir = dir.join(BACKUP_DIR);
    std::fs::create_dir_all(&bdir).map_err(|e| e.to_string())?;
    let name = format!("store-{}-{}-{}-{tag}.json", unix_now(), std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed));
    atomic_write(&unique_tmp_path(&bdir, &name), &bdir.join(name), contents)?;
    for (_, old) in list_backups(&bdir).into_iter().skip(BACKUP_KEEP) {
        let _ = std::fs::remove_file(old);
    }
    // 新备份已落盘：刷新缓存，避免 10 分钟 due 误判成「刚备份过」或反过来
    with_backup_cache(|cache| *cache = Some((Instant::now(), Some(SystemTime::now()))));
    Ok(())
}

/// 备份缓存共享槽：mtime 查询与写入后刷新共用
fn with_backup_cache<R>(
    f: impl FnOnce(&mut Option<(Instant, Option<SystemTime>)>) -> R,
) -> R {
    static CACHE: std::sync::Mutex<Option<(Instant, Option<SystemTime>)>> =
        std::sync::Mutex::new(None);
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

/// 最近一次备份的修改时间（60 秒内复用缓存，省掉每次保存的 read_dir + 逐个 stat）
fn latest_backup_mtime(dir: &Path) -> Option<SystemTime> {
    with_backup_cache(|cache| {
        if let Some((at, mt)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(60) {
                return *mt;
            }
        }
        let mt = list_backups(dir).first().map(|(t, _)| *t);
        *cache = Some((Instant::now(), mt));
        mt
    })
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

/// 读取 store.json；损坏时回退到最新的可用备份。没有任何数据返回 None
#[tauri::command]
pub async fn store_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = STORE_LOCK.lock();
        let dir = data_dir(&app)?;
        // 清掉上次崩溃残留的 tmp（无害，但别让它一直躺着）
        let _ = std::fs::remove_file(dir.join(format!("{STORE_FILE}.tmp")));
        if let Some(s) = try_load_from(&dir) {
            return Ok(Some(s));
        }
        // 安装目录还没有时，再读一次 AppData（旧版位置）
        if let Ok(ad) = appdata_dir(&app) {
            if ad != dir {
                if let Some(s) = try_load_from(&ad) {
                    // 写回安装目录，下次直接用
                    let tmp = unique_tmp_path(&dir, STORE_FILE);
                    let _ = atomic_write(&tmp, &dir.join(STORE_FILE), s.as_bytes());
                    return Ok(Some(s));
                }
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 保存整份快照。backup=true 时无论间隔都先把旧文件存一份（迁移 / 覆盖前用）
#[tauri::command]
pub async fn store_save(app: tauri::AppHandle, json: String, backup: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !is_valid(&json) {
            return Err("数据格式不正确".into());
        }
        let _guard = STORE_LOCK.lock();
        let dir = data_dir(&app)?;
        let path = dir.join(STORE_FILE);
        let must_backup = backup.unwrap_or(false);
        let old = match std::fs::read(&path) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(format!("无法读取原存档，已暂停覆盖：{e}")),
        };
        if let Some(old) = old {
            let due = latest_backup_mtime(&dir.join(BACKUP_DIR))
                .and_then(|t| t.elapsed().ok())
                .is_none_or(|age| age >= BACKUP_EVERY);
            if must_backup {
                write_backup(&dir, "pre", &old).map_err(|e| format!("原存档备份失败，已保留原文件：{e}"))?;
            } else if due {
                if let Err(e) = write_backup(&dir, "auto", &old) {
                    eprintln!("[store] backup warning: {e}");
                }
            }
        }
        let tmp = unique_tmp_path(&dir, STORE_FILE);
        atomic_write(&tmp, &path, json.as_bytes())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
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
