//! 存档磁盘操作。调用者持有 STORE_LOCK，本层不依赖 Tauri。
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn unique_tmp_path(dir: &Path, base: &str) -> PathBuf {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!("{base}.tmp.{}.{seq}", std::process::id()))
}

pub(super) const STORE_FILE: &str = "store.json";
pub(super) const BACKUP_DIR: &str = "backups";
/// 自动备份最短间隔
const BACKUP_EVERY: Duration = Duration::from_secs(10 * 60);
/// 保留的备份份数
const BACKUP_KEEP: usize = 20;

/// 原子写入：先写同目录 .tmp 并 fsync，再 rename 覆盖目标。
/// sync_all 把断电丢失窗口从「整个自动备份周期」缩到「最后一笔」；
/// 同卷 rename 是目录项级替换，进程崩溃不会留下半截的目标文件
pub(super) fn atomic_write(tmp: &Path, target: &Path, bytes: &[u8]) -> Result<(), String> {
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
    Err(format!(
        "写入失败: {}",
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// backups/ 下按修改时间从新到旧
pub(super) fn list_backups(dir: &Path) -> Vec<(SystemTime, PathBuf)> {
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

pub(super) fn write_backup(dir: &Path, tag: &str, contents: &[u8]) -> Result<(), String> {
    let bdir = dir.join(BACKUP_DIR);
    std::fs::create_dir_all(&bdir).map_err(|e| e.to_string())?;
    let name = format!(
        "store-{}-{}-{}-{tag}.json",
        unix_now(),
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    atomic_write(&unique_tmp_path(&bdir, &name), &bdir.join(name), contents)?;
    for (_, old) in list_backups(&bdir).into_iter().skip(BACKUP_KEEP) {
        let _ = std::fs::remove_file(old);
    }
    // 新备份已落盘：刷新缓存，避免 10 分钟 due 误判成「刚备份过」或反过来
    with_backup_cache(|cache| *cache = Some((bdir, Instant::now(), Some(SystemTime::now()))));
    Ok(())
}

type BackupCache = (PathBuf, Instant, Option<SystemTime>);

/// 备份缓存共享槽：mtime 查询与写入后刷新共用
fn with_backup_cache<R>(f: impl FnOnce(&mut Option<BackupCache>) -> R) -> R {
    static CACHE: std::sync::Mutex<Option<BackupCache>> = std::sync::Mutex::new(None);
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

/// 最近一次备份的修改时间（60 秒内复用缓存，省掉每次保存的 read_dir + 逐个 stat）
fn latest_backup_mtime(dir: &Path) -> Option<SystemTime> {
    with_backup_cache(|cache| {
        if let Some((path, at, mt)) = cache.as_ref() {
            if path == dir && at.elapsed() < Duration::from_secs(60) {
                return *mt;
            }
        }
        let mt = list_backups(dir).first().map(|(t, _)| *t);
        *cache = Some((dir.to_owned(), Instant::now(), mt));
        mt
    })
}

pub(super) fn backup_due(dir: &Path) -> bool {
    latest_backup_mtime(dir)
        .and_then(|t| t.elapsed().ok())
        .is_none_or(|age| age >= BACKUP_EVERY)
}
