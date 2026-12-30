//! 主存档。命令在阻塞线程持有 STORE_LOCK；每个补丁使用独立事务及乐观版本检查。
use super::disk::{self, BACKUP_DIR, STORE_FILE};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, path::Path, time::Duration};

pub(super) const FILE: &str = "stage.db";
const EVENTS: &str = "sp.program.events";
const COLLECTIONS: [&str; 3] = [EVENTS, "sp.audio.library", "sp.video.list"];
type Result<T> = std::result::Result<T, String>;
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    revision: i64,
    #[serde(default)]
    saved_at: i64,
    data: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Patch {
    base: i64,
    saved_at: i64,
    changes: BTreeMap<String, Option<String>>,
}

pub(super) fn valid_legacy(raw: &str) -> Result<bool> {
    let Ok(old) = serde_json::from_str::<Snapshot>(raw) else {
        return Ok(false);
    };
    if old.version > 2 {
        return Err("旧存档版本不支持".into());
    }
    Ok(true)
}

fn schema_version(db: &Connection) -> Result<i64> {
    match db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(err)?
    {
        v @ 0..=1 => Ok(v),
        _ => Err("数据库版本不支持，请升级播放器".into()),
    }
}

fn open(dir: &Path, initialize: bool) -> Result<Connection> {
    use rusqlite::OpenFlags;
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
    if initialize {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let mut db = Connection::open_with_flags(dir.join(FILE), flags).map_err(err)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(err)?;
    let version = schema_version(&db)?;
    if version == 0 && !initialize {
        return Err("存档尚未初始化".into());
    }
    if version == 0 {
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        if schema_version(&tx)? == 0 {
            if tx
                .prepare("SELECT 1 FROM sqlite_schema")
                .map_err(err)?
                .exists([])
                .map_err(err)?
            {
                return Err("无法识别已有数据库，已停止初始化".into());
            }
            tx.execute_batch("
            CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, saved_at INTEGER NOT NULL);
            INSERT INTO metadata VALUES(1,0,0);
            CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE entries(
                key TEXT NOT NULL REFERENCES kv(key) ON DELETE CASCADE,
                parent INTEGER NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY(key,parent,position)
            ) WITHOUT ROWID;
            PRAGMA user_version=1;").map_err(err)?;
        }
        tx.commit().map_err(err)?;
    }
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")
        .map_err(err)?;
    Ok(db)
}

// parent=-1 是场次或媒体列表；非负数是场次位置，保留顺序和重复的旧 ID。
// kv.value=NULL 标记拆行的数组，与缺失键、原始字符串和空数组区分。
fn put(db: &Connection, key: &str, raw: Option<&str>) -> Result<()> {
    let rows = raw
        .filter(|_| COLLECTIONS.contains(&key))
        .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok());
    let Some(rows) = rows else {
        db.execute("DELETE FROM kv WHERE key=?1", [key])
            .map_err(err)?;
        if let Some(value) = raw {
            db.execute("INSERT INTO kv VALUES(?1,?2)", params![key, value])
                .map_err(err)?;
        }
        return Ok(());
    };
    db.execute("INSERT INTO kv VALUES(?1,NULL) ON CONFLICT(key) DO UPDATE SET value=NULL WHERE value IS NOT NULL",[key]).map_err(err)?;
    let mut upsert = db
        .prepare_cached(
            "INSERT INTO entries VALUES(?1,?2,?3,?4)
        ON CONFLICT(key,parent,position) DO UPDATE SET payload=excluded.payload
        WHERE entries.payload<>excluded.payload",
        )
        .map_err(err)?;
    let mut trim = db
        .prepare_cached("DELETE FROM entries WHERE key=?1 AND parent=?2 AND position>=?3")
        .map_err(err)?;
    trim.execute(params![key, -1, rows.len() as i64])
        .map_err(err)?;
    db.execute(
        "DELETE FROM entries WHERE key=?1 AND parent>=?2",
        params![key, rows.len() as i64],
    )
    .map_err(err)?;
    for (i, mut row) in rows.into_iter().enumerate() {
        if key == EVENTS {
            let items = row.get_mut("items").and_then(Value::as_array_mut);
            trim.execute(params![
                key,
                i as i64,
                items.as_ref().map_or(0, |v| v.len()) as i64
            ])
            .map_err(err)?;
            if let Some(items) = items {
                for (j, item) in items.drain(..).enumerate() {
                    upsert
                        .execute(params![key, i as i64, j as i64, item.to_string()])
                        .map_err(err)?;
                }
            }
        }
        upsert
            .execute(params![key, -1, i as i64, row.to_string()])
            .map_err(err)?;
    }
    Ok(())
}

// IPC 使用 JS Number，版本和时间戳必须能精确递增。
const MAX_SAFE: i64 = (1 << 53) - 1;

fn validate_metadata(revision: i64, saved_at: i64) -> Result<()> {
    if !(0..=MAX_SAFE).contains(&revision)
        || !(0..=MAX_SAFE).contains(&saved_at)
        || (revision == 0) != (saved_at == 0)
    {
        return Err("存档版本或时间戳异常，已停止自动覆盖".into());
    }
    Ok(())
}

fn snapshot(db: &Connection) -> Result<Snapshot> {
    let (revision, saved_at) = db
        .query_row(
            "SELECT revision,saved_at FROM metadata WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    validate_metadata(revision, saved_at)?;
    let mut data = BTreeMap::new();
    let mut keys = db.prepare("SELECT key,value FROM kv").map_err(err)?;
    let mut records = db
        .prepare(
            "SELECT parent,payload,position FROM entries WHERE key=?1 ORDER BY parent,position",
        )
        .map_err(err)?;
    let pairs = keys
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(err)?;
    for pair in pairs {
        let (key, raw) = pair.map_err(err)?;
        if let Some(raw) = raw {
            data.insert(key, raw);
            continue;
        }
        let mut list: Vec<Value> = Vec::new();
        let mut rows = records.query([&key]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let parent: i64 = row.get(0).map_err(err)?;
            let value =
                serde_json::from_str(&row.get::<_, String>(1).map_err(err)?).map_err(err)?;
            let position: i64 = row.get(2).map_err(err)?;
            let dest = if parent == -1 {
                &mut list
            } else {
                list.get_mut(parent as usize)
                    .and_then(|v| v.get_mut("items"))
                    .and_then(Value::as_array_mut)
                    .ok_or("节目与场次不匹配")?
            };
            if position != dest.len() as i64 {
                return Err("存档列表序号不连续".into());
            }
            dest.push(value);
        }
        data.insert(key, serde_json::to_string(&list).map_err(err)?);
    }
    if revision == 0 && !data.is_empty() {
        return Err("未初始化的存档已有数据，已停止自动迁移".into());
    }
    Ok(Snapshot {
        version: 2,
        revision,
        saved_at,
        data,
    })
}

fn check(db: &Connection) -> Result<()> {
    let status: String = db
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(err)?;
    if status != "ok" {
        return Err(format!("数据库检查失败：{status}"));
    }
    if db
        .prepare("PRAGMA foreign_key_check")
        .map_err(err)?
        .exists([])
        .map_err(err)?
    {
        return Err("存档外键校验失败".into());
    }
    Ok(())
}

// AppData 中也可能只有刚建表、尚未完成首次迁移的空库。
pub(super) fn has_saved_data(path: &Path) -> Result<bool> {
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(err)?;
    if schema_version(&db)? == 0 {
        return Ok(false);
    }
    db.query_row("SELECT revision <> 0 FROM metadata WHERE id=1", [], |row| {
        row.get(0)
    })
    .map_err(err)
}

// 读取 WAL 在内的一致快照，不直接复制活动数据库文件。
// 空库还没存过数据，挪开后才能把 AppData 的库拷进来。目标已存在时 copy_online 不会覆盖。
pub(super) fn aside_empty(dir: &Path) -> Result<Vec<(std::path::PathBuf, std::path::PathBuf)>> {
    let mut moved = Vec::new();
    for name in [FILE, "stage.db-wal", "stage.db-shm", "stage.db-journal"] {
        let path = dir.join(name);
        if path.try_exists().map_err(err)? {
            let dest = dir.join(format!("{name}.empty"));
            if dest.try_exists().map_err(err)? {
                fs::remove_file(&dest).map_err(err)?;
            }
            fs::rename(&path, &dest).map_err(err)?;
            moved.push((path, dest));
        }
    }
    Ok(moved)
}

pub(super) fn restore_aside(moved: &[(std::path::PathBuf, std::path::PathBuf)]) -> Result<()> {
    for (path, dest) in moved.iter().rev() {
        if dest.try_exists().map_err(err)? {
            fs::rename(dest, path).map_err(err)?;
        }
    }
    Ok(())
}

pub(super) fn copy_online(source: &Path, target: &Path) -> Result<()> {
    let db = Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(err)?;
    schema_version(&db)?;
    check(&db)?;
    let dir = target.parent().ok_or("备份路径无效")?;
    let tmp = disk::unique_tmp_path(dir, FILE);
    std::fs::File::create_new(&tmp).map_err(err)?;
    let result = (|| {
        db.backup("main", &tmp, None::<fn(rusqlite::backup::Progress)>)
            .map_err(err)?;
        let copy = Connection::open(&tmp).map_err(err)?;
        check(&copy)?;
        snapshot(&copy)?;
        drop(copy);
        disk::publish(&tmp, target)
    })();
    let _ = std::fs::remove_file(tmp);
    result
}

fn quarantine_db(dir: &Path) -> Result<()> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(err)?
        .as_secs();
    for name in [FILE, "stage.db-wal", "stage.db-shm", "stage.db-journal"] {
        let path = dir.join(name);
        if path.try_exists().map_err(err)? {
            fs::rename(&path, dir.join(format!("{name}.bad-{stamp}"))).map_err(err)?;
        }
    }
    Ok(())
}

pub(super) fn load(dir: &Path, legacy: impl FnOnce() -> Result<Option<String>>) -> Result<String> {
    let existed = dir.join(FILE).try_exists().map_err(err)?;
    let mut db = match open(dir, true).and_then(|db| {
        check(&db)?;
        Ok(db)
    }) {
        Ok(db) => db,
        Err(error) if existed => {
            // 更新版本或无法识别的库必须原样留下，不能改名后当成损坏库重建。
            if error.contains("请升级播放器") || error.contains("已停止初始化") {
                return Err(error);
            }
            quarantine_db(dir)?;
            let db = open(dir, true)?;
            check(&db)?;
            db
        }
        Err(error) => return Err(error),
    };
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let mut state = snapshot(&tx)?;
    if state.revision == 0 {
        if let Some(raw) = legacy()? {
            let old: Snapshot = serde_json::from_str(&raw).map_err(err)?;
            if old.version > 2 {
                return Err("旧存档版本不支持".into());
            }
            for (key, value) in &old.data {
                put(&tx, key, Some(value))?;
            }
            tx.execute(
                "UPDATE metadata SET revision=1,saved_at=?1",
                [old.saved_at.max(1)],
            )
            .map_err(err)?;
            state = snapshot(&tx)?;
            for (key, old_value) in &old.data {
                let new = state.data.get(key).ok_or("迁移缺少数据")?;
                if new != old_value
                    && serde_json::from_str::<Value>(new).map_err(err)?
                        != serde_json::from_str::<Value>(old_value).map_err(err)?
                {
                    return Err(format!("迁移校验失败：{key}"));
                }
            }
            disk::write_backup(dir, "migration", raw.as_bytes())?;
        } else if dir.join(STORE_FILE).exists() {
            return Err("旧存档损坏，已停止自动覆盖".into());
        }
    }
    tx.commit().map_err(err)?;
    serde_json::to_string(&state).map_err(err)
}

pub(super) fn save(dir: &Path, patch: Patch, force: bool) -> Result<i64> {
    let mut db = open(dir, false)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let (rev, at): (i64, i64) = tx
        .query_row(
            "SELECT revision,saved_at FROM metadata WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    validate_metadata(rev, at)?;
    validate_metadata(rev + 1, patch.saved_at)?;
    if rev == 0
        && tx
            .query_row("SELECT EXISTS(SELECT 1 FROM kv)", [], |r| {
                r.get::<_, bool>(0)
            })
            .map_err(err)?
    {
        return Err("未初始化的存档已有数据，已停止保存".into());
    }
    if rev == 0 && dir.join(STORE_FILE).try_exists().map_err(err)? {
        return Err("旧存档尚未完成迁移，已停止保存".into());
    }
    if patch.base != rev || patch.saved_at <= at {
        return Err("存档已由其它窗口更新，请保留本机数据并重新核对".into());
    }
    if rev > 0 && (force || disk::backup_due(&dir.join(BACKUP_DIR))) {
        let bytes = serde_json::to_vec(&snapshot(&tx)?).map_err(err)?;
        disk::write_backup(dir, if force { "pre" } else { "auto" }, &bytes)
            .map_err(|e| format!("备份失败，未覆盖原存档：{e}"))?;
    }
    for (key, value) in patch.changes {
        if !key.starts_with("sp.") || key.starts_with("sp.__") {
            return Err("非法存档键".into());
        }
        put(&tx, &key, value.as_deref())?;
    }
    tx.execute(
        "UPDATE metadata SET revision=revision+1,saved_at=?1",
        [patch.saved_at],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(rev + 1)
}

pub(super) fn export(dir: &Path) -> Result<String> {
    let mut db = open(dir, false)?;
    let tx = db.transaction().map_err(err)?;
    check(&tx)?;
    let mut data = snapshot(&tx)?;
    tx.commit().map_err(err)?;
    data.version = 1;
    let name = format!(
        "store-export-{}-{}-{}.json",
        data.saved_at,
        data.revision,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(err)?
            .as_nanos()
    );
    let path = dir.join(&name);
    disk::write_new(&path, &serde_json::to_vec(&data).map_err(err)?)?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn isolated(test: impl FnOnce(&Path)) {
        let dir = disk::unique_tmp_path(&std::env::temp_dir(), "stage-db");
        fs::create_dir(&dir).unwrap();
        test(&dir);
        fs::remove_dir_all(dir).unwrap();
    }
    fn read(dir: &Path) -> Snapshot {
        serde_json::from_str(&load(dir, || Ok(None)).unwrap()).unwrap()
    }
    fn patch(base: i64, changes: Value) -> Patch {
        Patch {
            base,
            saved_at: base + 100,
            changes: serde_json::from_value(changes).unwrap(),
        }
    }
    #[test]
    fn corrupt_metadata_never_triggers_migration_or_overwrite() {
        isolated(|dir| {
            read(dir);
            save(dir, patch(0, json!({"sp.program":"original"})), false).unwrap();
            let db = open(dir, false).unwrap();
            for (rev, at) in [(0, 0), (-1, 1), (1, 0), (i64::MAX, 1), (1, i64::MAX)] {
                db.execute(
                    "UPDATE metadata SET revision=?1,saved_at=?2",
                    params![rev, at],
                )
                .unwrap();
                assert!(load(dir, || panic!("must not migrate")).is_err());
                assert!(save(
                    dir,
                    Patch {
                        base: rev,
                        saved_at: 200,
                        changes: BTreeMap::new()
                    },
                    false
                )
                .is_err());
            }
            db.execute("UPDATE metadata SET revision=1,saved_at=100", [])
                .unwrap();
            assert_eq!(read(dir).data["sp.program"], "original");
        });
    }

    #[test]
    fn upgrade_v01_then_reopen_first_stage_schema() {
        isolated(|dir| {
            let raw = json!({"version":1,"savedAt":17,"data":{
                "sp.program.events":r#"[{"id":"a","items":[{"id":"x"},{"id":"x"}]}]"#,
                "sp.program.bodies":r#"{"x":"经文与歌词"}"#,
                "sp.video.list":"[]","sp.audio.library":"[]"
            }})
            .to_string();
            fs::write(dir.join(STORE_FILE), &raw).unwrap();
            let load_current = || -> Snapshot {
                serde_json::from_str(&super::super::load_from(dir, None).unwrap()).unwrap()
            };
            let migrated = load_current();
            assert_eq!(
                migrated.data,
                serde_json::from_str::<Snapshot>(&raw).unwrap().data
            );
            assert_eq!(load_current().revision, 1);
            assert_eq!(fs::read_to_string(dir.join(STORE_FILE)).unwrap(), raw);
        });
        isolated(|dir| {
            // 40537d3 的建表格式，独立构造，不走当前初始化代码。
            let db = Connection::open(dir.join(FILE)).unwrap();
            db.execute_batch(r#"
                CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, saved_at INTEGER NOT NULL);
                INSERT INTO metadata VALUES(1,7,40);
                CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE entries(key TEXT NOT NULL REFERENCES kv(key) ON DELETE CASCADE,
                  parent INTEGER NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
                  PRIMARY KEY(key,parent,position)) WITHOUT ROWID;
                INSERT INTO kv VALUES('sp.program.events',NULL);
                INSERT INTO entries VALUES('sp.program.events',-1,0,'{"id":"a","items":[]}');
                INSERT INTO entries VALUES('sp.program.events',0,0,'{"id":"x"}');
                PRAGMA user_version=1;"#).unwrap();
            drop(db);
            let before = read(dir);
            assert_eq!(before.revision, 7);
            assert_eq!(before.data[EVENTS], r#"[{"id":"a","items":[{"id":"x"}]}]"#);
            save(dir, patch(7, json!({"sp.theme":"1"})), false).unwrap();
            let after = read(dir);
            assert_eq!(after.revision, 8);
            assert_eq!(after.data[EVENTS], before.data[EVENTS]);
        });
    }

    #[test]
    fn migration_round_trip_and_online_copy() {
        isolated(|dir| {
            assert!(rusqlite::version_number() >= 3_055_000);
            let old=json!({"version":1,"savedAt":10,"data":{
                "sp.program.events":r#"[{"id":"a","items":[{"id":"1","_bodyRef":"1"},{"id":"2"}]},{"id":"b","items":[]}]"#,
                "sp.program.bodies":r#"{"1":"中文正文"}"#,
                "sp.video.list":r#"["a.mp4","b.mp4"]"#,
                "sp.audio.library":"[]","sp.ui.theme":"\"light\""
            }}).to_string();
            fs::write(dir.join(STORE_FILE), &old).unwrap();
            load(dir, || Ok(Some(old.clone()))).unwrap();
            assert_eq!(fs::read_to_string(dir.join(STORE_FILE)).unwrap(), old);
            assert_eq!(read(dir).revision, 1);
            load(dir, || panic!("不能重复导入")).unwrap();
            let copy = dir.join("portable");
            fs::create_dir(&copy).unwrap();
            copy_online(&dir.join(FILE), &copy.join(FILE)).unwrap();
            assert_eq!(read(dir).data, read(&copy).data);
            let out = export(dir).unwrap();
            let snap: Snapshot = serde_json::from_str(&fs::read_to_string(out).unwrap()).unwrap();
            assert_eq!(snap.version, 1);
            assert_eq!(snap.data, read(dir).data);
        });
    }
    #[test]
    fn patch_removes_obsolete_rows_and_rejects_old_writer() {
        isolated(|dir| {
            assert_eq!(read(dir).revision, 0);
            save(
                dir,
                patch(
                    0,
                    json!({"sp.program.events":r#"[{"items":[1,2]},{"items":[3]}]"#,"sp.x":"old"}),
                ),
                false,
            )
            .unwrap();
            save(
                dir,
                patch(
                    1,
                    json!({"sp.program.events":r#"[{"items":[4]}]"#,"sp.x":null}),
                ),
                true,
            )
            .unwrap();
            assert!(save(dir, patch(1, json!({"sp.x":"stale"})), false).is_err());
            assert!(save(
                dir,
                patch(2, json!({"sp.x":"partial","zz":"invalid"})),
                false
            )
            .is_err());
            let snap = read(dir);
            assert_eq!(snap.revision, 2);
            assert!(!snap.data.contains_key("sp.x"));
            assert_eq!(snap.data[EVENTS], r#"[{"items":[4]}]"#);
            assert_eq!(
                open(dir, false)
                    .unwrap()
                    .query_row("SELECT count(*) FROM entries", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                2
            );
        });
    }
    #[test]
    fn failed_migration_or_backup_cannot_replace_saved_data() {
        isolated(|dir| {
            fs::write(dir.join(BACKUP_DIR), b"blocked").unwrap();
            let old = json!({"data":{"sp.keep":"old"}}).to_string();
            assert!(load(dir, || Ok(Some(old))).is_err());
            assert_eq!(read(dir).revision, 0);
            save(dir, patch(0, json!({"sp.keep":"first"})), false).unwrap();
            assert!(save(dir, patch(1, json!({"sp.keep":"new"})), true).is_err());
            assert_eq!(read(dir).data["sp.keep"], "first");
        });
    }

    #[test]
    fn legacy_recovery_preserves_original_and_retries_after_failure() {
        isolated(|dir| {
            let raw = json!({"data":{"sp.keep":"来自备份"}}).to_string();
            let primary = dir.join(STORE_FILE);
            fs::write(&primary, r#"{"data":{"sp.x":123}}"#).unwrap();
            let original = fs::read(&primary).unwrap();
            assert!(super::super::load_from(dir, None).is_err());
            assert!(save(dir, patch(0, json!({"sp.keep":"wrong"})), false).is_err());
            let backups = dir.join(BACKUP_DIR);
            fs::create_dir(&backups).unwrap();
            fs::write(backups.join("store-old.json"), &raw).unwrap();
            super::super::load_from(dir, None).unwrap();
            assert_eq!(read(dir).data["sp.keep"], "来自备份");
            assert_eq!(fs::read(&primary).unwrap(), original);
            for _ in 0..22 {
                disk::write_backup(dir, "auto", raw.as_bytes()).unwrap();
            }
            assert_eq!(
                fs::read_to_string(backups.join("store-old.json")).unwrap(),
                raw
            );
            assert_eq!(disk::list_backups(&backups).unwrap().len(), 22);
        });
    }

    #[test]
    fn appdata_json_is_read_only_and_migrated_once() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            let raw = json!({"version":1,"data":{"sp.x":"old"}}).to_string();
            fs::write(ad.join(STORE_FILE), &raw).unwrap();
            super::super::load_from(dir, Some(&ad)).unwrap();
            assert!(!dir.join(STORE_FILE).exists());
            assert_eq!(fs::read_to_string(ad.join(STORE_FILE)).unwrap(), raw);
            save(dir, patch(1, json!({"sp.x":"new"})), false).unwrap();
            super::super::load_from(dir, Some(&ad)).unwrap();
            assert_eq!(read(dir).data["sp.x"], "new");
        });
    }

    #[test]
    fn refuse_unknown_schema_and_never_replace_existing_copy() {
        isolated(|dir| {
            let path = dir.join(FILE);
            assert!(save(dir, patch(0, json!({})), false).is_err());
            assert!(!path.exists());
            let db = Connection::open(&path).unwrap();
            db.execute_batch("CREATE TABLE other(x)").unwrap();
            assert!(load(dir, || panic!()).is_err());
            db.execute_batch("PRAGMA user_version=9").unwrap();
            drop(db);
            assert!(load(dir, || panic!()).is_err());
            assert!(path.exists());
            let db = Connection::open(&path).unwrap();
            assert_eq!(
                db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                9
            );
            let source = dir.join("src");
            fs::create_dir(&source).unwrap();
            read(&source);
            assert!(copy_online(&source.join(FILE), &path).is_err());
            assert!(disk::write_new(&path, b"replacement").is_err());
            assert!(db.prepare("SELECT x FROM other").is_ok());
        });
    }

    #[test]
    fn rejects_broken_entry_order_and_orphans() {
        isolated(|dir| {
            read(dir);
            save(dir, patch(0, json!({"sp.program.events":"[1,2]"})), false).unwrap();
            let db = open(dir, false).unwrap();
            db.execute_batch("DELETE FROM entries WHERE position=0")
                .unwrap();
            assert!(load(dir, || panic!()).is_err());
            assert!(export(dir).is_err());
            db.execute_batch("PRAGMA foreign_keys=OFF; DELETE FROM kv")
                .unwrap();
            assert!(check(&db).is_err());
        });
    }

    #[test]
    fn resume_unfinished_appdata_import() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            read(&ad);
            let old = json!({"data":{"sp.keep":"before"}}).to_string();
            fs::write(ad.join(STORE_FILE), &old).unwrap();
            super::super::load_from(dir, Some(&ad)).unwrap();
            assert_eq!(read(dir).data["sp.keep"], "before");
            assert!(!has_saved_data(&ad.join(FILE)).unwrap());
            assert_eq!(fs::read_to_string(ad.join(STORE_FILE)).unwrap(), old);
        });
    }

    #[test]
    fn missing_database_preserves_orphan_wal() {
        isolated(|dir| {
            let wal = dir.join("stage.db-wal");
            fs::write(&wal, b"recoverable").unwrap();
            assert!(super::super::load_from(dir, None).is_err());
            assert!(!dir.join(FILE).exists());
            assert_eq!(fs::read(wal).unwrap(), b"recoverable");
        });
    }

    #[test]
    fn restart_after_interrupted_wal_write() {
        const CHILD: &str = "STAGE_TEST_WAL_CHILD";
        if let Some(path) = std::env::var_os(CHILD) {
            let mut db = open(Path::new(&path), false).unwrap();
            db.execute_batch("PRAGMA cache_size=5").unwrap();
            let tx = db.transaction().unwrap();
            put(&tx, EVENTS, Some(r#"[{"items":[42]}]"#)).unwrap();
            put(&tx, "sp.keep", Some(&"x".repeat(1_000_000))).unwrap();
            tx.execute("UPDATE metadata SET revision=99", []).unwrap();
            // 不运行析构和回滚，模拟写入期间进程被终止。
            std::process::exit(77);
        }
        isolated(|dir| {
            read(dir);
            save(
                dir,
                patch(0, json!({"sp.keep":"committed","sp.program.events":"[]"})),
                false,
            )
            .unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "store::db::tests::restart_after_interrupted_wal_write",
                ])
                .env(CHILD, dir)
                .status()
                .unwrap();
            assert_eq!(status.code(), Some(77));
            assert!(dir.join("stage.db-wal").metadata().unwrap().len() > 0);
            let snap = read(dir);
            assert_eq!((snap.revision, snap.saved_at), (1, 100));
            assert_eq!(snap.data["sp.keep"], "committed");
            assert_eq!(snap.data[EVENTS], "[]");
            assert_eq!(
                save(dir, patch(1, json!({"sp.keep":"retry"})), false).unwrap(),
                2
            );
        });
    }

    #[test]
    fn missing_db_prefers_newer_backup_over_frozen_store_json() {
        isolated(|dir| {
            fs::write(
                dir.join(STORE_FILE),
                json!({"version":1,"savedAt":10,"data":{"sp.keep":"old"}}).to_string(),
            )
            .unwrap();
            fs::create_dir(dir.join(BACKUP_DIR)).unwrap();
            fs::write(
                dir.join(BACKUP_DIR).join("stage-v2-1-1-1-auto.json"),
                json!({"version":2,"revision":4,"savedAt":40,"data":{"sp.keep":"new"}}).to_string(),
            )
            .unwrap();
            let snap: Snapshot =
                serde_json::from_str(&super::super::load_from(dir, None).unwrap()).unwrap();
            assert_eq!(snap.data["sp.keep"], "new");
        });
    }

    #[test]
    fn portable_db_with_saved_data_wins_over_appdata() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            load(&ad, || Ok(None)).unwrap();
            save(&ad, patch(0, json!({"sp.keep":"appdata"})), false).unwrap();
            load(dir, || Ok(None)).unwrap();
            save(dir, patch(0, json!({"sp.keep":"portable"})), false).unwrap();
            let snap: Snapshot =
                serde_json::from_str(&super::super::load_from(dir, Some(&ad)).unwrap()).unwrap();
            assert_eq!(snap.data["sp.keep"], "portable");
        });
    }

    #[test]
    fn empty_portable_db_copies_appdata_when_portable_has_no_saved_data() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            load(&ad, || Ok(None)).unwrap();
            save(&ad, patch(0, json!({"sp.keep":"live"})), false).unwrap();
            load(dir, || Ok(None)).unwrap();
            let snap: Snapshot =
                serde_json::from_str(&super::super::load_from(dir, Some(&ad)).unwrap()).unwrap();
            assert_eq!(snap.data["sp.keep"], "live");
        });
    }

    #[test]
    fn missing_portable_db_copies_appdata_even_if_store_json_remains() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            load(&ad, || Ok(None)).unwrap();
            save(&ad, patch(0, json!({"sp.keep":"live"})), false).unwrap();
            fs::write(
                dir.join(STORE_FILE),
                json!({"version":1,"savedAt":1,"data":{"sp.keep":"stale"}}).to_string(),
            )
            .unwrap();
            let snap: Snapshot =
                serde_json::from_str(&super::super::load_from(dir, Some(&ad)).unwrap()).unwrap();
            assert_eq!(snap.data["sp.keep"], "live");
        });
    }

    #[test]
    fn corrupt_db_recovers_from_newest_backup() {
        isolated(|dir| {
            load(dir, || Ok(None)).unwrap();
            save(dir, patch(0, json!({"sp.keep":"saved"})), false).unwrap();
            save(dir, patch(1, json!({"sp.keep":"saved"})), true).unwrap();
            fs::write(dir.join(FILE), b"not a database").unwrap();
            let snap: Snapshot =
                serde_json::from_str(&super::super::load_from(dir, None).unwrap()).unwrap();
            assert_eq!(snap.data["sp.keep"], "saved");
            assert!(dir.join(FILE).exists());
            assert!(fs::read_dir(dir).unwrap().any(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with("stage.db.bad-")
            }));
        });
    }

    #[test]
    fn quarantined_portable_db_does_not_import_stale_appdata() {
        isolated(|dir| {
            let ad = dir.join("ad");
            fs::create_dir(&ad).unwrap();
            load(&ad, || Ok(None)).unwrap();
            save(&ad, patch(0, json!({"sp.keep":"appdata-old"})), false).unwrap();
            load(dir, || Ok(None)).unwrap();
            save(dir, patch(0, json!({"sp.keep":"portable-new"})), false).unwrap();
            save(dir, patch(1, json!({"sp.keep":"portable-new"})), true).unwrap();
            fs::write(dir.join(FILE), b"not a database").unwrap();
            let snap: Snapshot = serde_json::from_str(
                &super::super::load_from(dir, Some(&ad)).unwrap(),
            )
            .unwrap();
            assert_eq!(snap.data["sp.keep"], "portable-new");
        });
    }
}
