//! 项目内歌谱缓存库：data/score-library/scores.db + images/
//! 搜谱时优先返回已落地的本地多版本谱图。

use rusqlite::{params, Connection, OpenFlags};
use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::score_search::ScoreHit;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreLibraryStatus {
    pub available: bool,
    pub path: String,
    pub songs: i64,
    pub songs_hit: i64,
    pub songs_miss: i64,
    pub songs_pending: i64,
    pub sheets: i64,
    pub sheets_downloaded: i64,
}

fn walk_up_file(rel: &str) -> Option<PathBuf> {
    let mut starts = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    for start in starts {
        let mut cur = start;
        for _ in 0..8 {
            let cand = cur.join(rel);
            if cand.is_file() {
                return Some(cand);
            }
            if !cur.pop() {
                break;
            }
        }
    }
    None
}

pub fn project_songs_db() -> Option<PathBuf> {
    walk_up_file("data/score-library/songs.db")
}

pub fn resolve_scores_db() -> Option<PathBuf> {
    if let Some(dir) = crate::store::portable_dir() {
        let p = dir.join("score-library").join("scores.db");
        if p.is_file() {
            return Some(p);
        }
    }
    walk_up_file("data/score-library/scores.db")
}

fn open_ro(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("无法打开歌谱库 {}: {e}", path.display()))
}

fn clean_keyword(keyword: &str) -> String {
    keyword
        .trim()
        .replace(['《', '》'], "")
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

fn local_img(lib_dir: &Path, local_path: Option<String>, img_url: String) -> String {
    if let Some(rel) = local_path {
        let rel = rel.trim();
        if !rel.is_empty() {
            let p = lib_dir.join(rel);
            if p.is_file() {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    img_url
}

/// 按歌名从本地歌谱库取多版本谱图。未命中返回空，由调用方再走在线接口。
pub fn search_local(keyword: &str) -> Result<Vec<ScoreHit>, String> {
    let key = clean_keyword(keyword);
    if key.is_empty() {
        return Ok(vec![]);
    }
    let Some(db) = resolve_scores_db() else {
        return Ok(vec![]);
    };
    let lib_dir = db
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let con = open_ro(&db)?;
    let mut stmt = con
        .prepare(
            "SELECT DISTINCT sh.title, sh.hymnal, sh.img_url, sh.word, sh.local_path
             FROM songs s
             INNER JOIN song_sheets ss ON ss.song_id = s.song_id
             INNER JOIN sheets sh ON sh.id = ss.sheet_id
             WHERE s.query_name = ?1 OR s.clean_name = ?1 OR sh.title = ?1
             ORDER BY sh.hymnal, sh.title
             LIMIT 30",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![key], |r| {
            let title: String = r.get::<_, Option<String>>(0)?.unwrap_or_default();
            let hymnal: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let img_url: String = r.get::<_, Option<String>>(2)?.unwrap_or_default();
            let word: Option<String> = r.get(3)?;
            let local_path: Option<String> = r.get(4)?;
            Ok(ScoreHit {
                title: title.trim().to_string(),
                img: local_img(&lib_dir, local_path, img_url),
                hymnal: hymnal.trim().to_string(),
                word: word.map(|w| w.trim().to_string()).filter(|w| !w.is_empty()),
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in rows.flatten() {
        if item.img.is_empty() || !seen.insert(item.img.clone()) {
            continue;
        }
        out.push(item);
    }
    Ok(out)
}

#[tauri::command]
pub async fn score_library_status() -> Result<ScoreLibraryStatus, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(path) = resolve_scores_db() else {
            return Ok(ScoreLibraryStatus {
                available: false,
                path: String::new(),
                songs: 0,
                songs_hit: 0,
                songs_miss: 0,
                songs_pending: 0,
                sheets: 0,
                sheets_downloaded: 0,
            });
        };
        let con = open_ro(&path)?;
        let count = |sql: &str| -> i64 { con.query_row(sql, [], |r| r.get(0)).unwrap_or(0) };
        Ok(ScoreLibraryStatus {
            available: true,
            path: path.to_string_lossy().into_owned(),
            songs: count("SELECT COUNT(*) FROM songs"),
            songs_hit: count("SELECT COUNT(*) FROM songs WHERE sheet_status='hit'"),
            songs_miss: count("SELECT COUNT(*) FROM songs WHERE sheet_status='miss'"),
            songs_pending: count("SELECT COUNT(*) FROM songs WHERE sheet_status='pending'"),
            sheets: count("SELECT COUNT(*) FROM sheets"),
            sheets_downloaded: count("SELECT COUNT(*) FROM sheets WHERE download_status='ok'"),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
