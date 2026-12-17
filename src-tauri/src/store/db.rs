//! 主存档。命令在阻塞线程持有 STORE_LOCK；每个补丁使用独立事务及乐观版本检查。
use super::disk::{self, BACKUP_DIR, STORE_FILE};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, time::Duration};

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

fn open(dir: &Path) -> Result<Connection> {
    let db = Connection::open(dir.join(FILE)).map_err(err)?;
    db.busy_timeout(Duration::from_secs(3)).map_err(err)?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")
        .map_err(err)?;
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(err)?;
    if version > 1 {
        return Err("数据库来自更高版本，请升级播放器".into());
    }
    if version == 0 {
        db.execute_batch("BEGIN IMMEDIATE;
            CREATE TABLE metadata(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, saved_at INTEGER NOT NULL);
            INSERT INTO metadata VALUES(1,0,0);
            CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE entries(
                key TEXT NOT NULL REFERENCES kv(key) ON DELETE CASCADE,
                parent INTEGER NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
                PRIMARY KEY(key,parent,position)
            ) WITHOUT ROWID;
            PRAGMA user_version=1;
            COMMIT;").map_err(err)?;
    }
    Ok(db)
}

// parent=-1 是场次或媒体列表；非负数是场次位置，保留顺序和重复的旧 ID。
// kv.value=NULL 标记拆行的数组，与缺失键、原始字符串和空数组区分。
fn put(db: &Connection, key: &str, raw: Option<&str>) -> Result<()> {
    let rows = raw
        .filter(|_| COLLECTIONS.contains(&key))
        .and_then(|s| serde_json::from_str::<Vec<Value>>(s).ok());
    if rows.is_none() {
        db.execute("DELETE FROM kv WHERE key=?1", [key])
            .map_err(err)?;
        if let Some(value) = raw {
            db.execute("INSERT INTO kv VALUES(?1,?2)", params![key, value])
                .map_err(err)?;
        }
        return Ok(());
    }
    let rows = rows.unwrap();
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

fn snapshot(db: &Connection) -> Result<Snapshot> {
    let (revision, saved_at) = db
        .query_row(
            "SELECT revision,saved_at FROM metadata WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(err)?;
    let mut data = BTreeMap::new();
    let mut keys = db.prepare("SELECT key,value FROM kv").map_err(err)?;
    let mut records = db
        .prepare("SELECT parent,payload FROM entries WHERE key=?1 ORDER BY parent,position")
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
            if parent == -1 {
                list.push(value);
            } else {
                list.get_mut(parent as usize)
                    .and_then(|v| v.get_mut("items"))
                    .and_then(Value::as_array_mut)
                    .ok_or("节目与场次不匹配")?
                    .push(value);
            }
        }
        data.insert(key, serde_json::to_string(&list).map_err(err)?);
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
    Ok(())
}

// 读取 WAL 在内的一致快照，不直接复制活动数据库文件。
pub(super) fn copy_online(source: &Path, target: &Path) -> Result<()> {
    let db = Connection::open_with_flags(source, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(err)?;
    check(&db)?;
    let dir = target.parent().ok_or("备份路径无效")?;
    let tmp = disk::unique_tmp_path(dir, FILE);
    let result = (|| {
        db.backup("main", &tmp, None::<fn(rusqlite::backup::Progress)>)
            .map_err(err)?;
        let copy = Connection::open(&tmp).map_err(err)?;
        check(&copy)?;
        drop(copy);
        std::fs::rename(&tmp, target).map_err(err)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

pub(super) fn load(dir: &Path, legacy: impl FnOnce() -> Option<String>) -> Result<String> {
    let mut db = open(dir)?;
    check(&db)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(err)?;
    let mut state = snapshot(&tx)?;
    if state.revision == 0 {
        if let Some(raw) = legacy() {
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
    let mut db = open(dir)?;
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
    let db = open(dir)?;
    let mut data = snapshot(&db)?;
    data.version = 1;
    let name = format!("store-export-{}-{}.json", data.saved_at, data.revision);
    let path = dir.join(&name);
    disk::atomic_write(
        &disk::unique_tmp_path(dir, &name),
        &path,
        &serde_json::to_vec(&data).map_err(err)?,
    )?;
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
        serde_json::from_str(&load(dir, || None).unwrap()).unwrap()
    }
    fn patch(base: i64, changes: Value) -> Patch {
        Patch {
            base,
            saved_at: base + 100,
            changes: serde_json::from_value(changes).unwrap(),
        }
    }
    #[test]
    fn migration_round_trip_and_online_copy() {
        isolated(|dir| {
            assert!(rusqlite::version_number() >= 3_051_003);
            let old=json!({"version":1,"savedAt":10,"data":{
                "sp.program.events":r#"[{"id":"a","items":[{"id":"1","_bodyRef":"1"},{"id":"2"}]},{"id":"b","items":[]}]"#,
                "sp.program.bodies":r#"{"1":"中文正文"}"#,
                "sp.video.list":r#"["a.mp4","b.mp4"]"#,
                "sp.audio.library":"[]","sp.ui.theme":"\"light\""
            }}).to_string();
            fs::write(dir.join(STORE_FILE), &old).unwrap();
            load(dir, || Some(old.clone())).unwrap();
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
                open(dir)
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
            assert!(load(dir, || Some(old)).is_err());
            assert_eq!(read(dir).revision, 0);
            save(dir, patch(0, json!({"sp.keep":"first"})), false).unwrap();
            assert!(save(dir, patch(1, json!({"sp.keep":"new"})), true).is_err());
            assert_eq!(read(dir).data["sp.keep"], "first");
        });
    }
}
