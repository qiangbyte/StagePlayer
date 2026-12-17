//! 本地离线诗歌库（songs.db）与多版本圣经库（*.db）SQLite 查询模块。
//! - 兼容 PerfectCast 标准表结构：
//!   - 诗歌库：song_author_info (id, name, orderBy) → song_info (id, name, authorId, lang) → song_content (songId, content)
//!   - 圣经库：bible_books (bookId, bookName, bookAbbName, chapterCount) + bible_verses (Book, Chapter, Verse, Scripture)
//! - 只读打开 SQLite，零写锁、不改动原库；优先读取便携目录 data/，并自动探测本机 PerfectCast 目录。

use parking_lot::Mutex;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;
use tauri::Manager;

const DB_PATHS_FILE: &str = "db_paths.json";

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
struct DbPathsConfig {
    #[serde(default)]
    songs_db: Option<String>,
    #[serde(default)]
    bible_dir: Option<String>,
}

fn app_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(dir) = crate::store::portable_dir() {
        return Ok(dir);
    }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建数据目录: {e}"))?;
    Ok(dir)
}

fn load_db_paths(app: &tauri::AppHandle) -> DbPathsConfig {
    let Ok(root) = app_data_root(app) else {
        return DbPathsConfig::default();
    };
    let p = root.join(DB_PATHS_FILE);
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_db_paths(app: &tauri::AppHandle, cfg: &DbPathsConfig) -> Result<(), String> {
    let root = app_data_root(app)?;
    let p = root.join(DB_PATHS_FILE);
    let txt = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(p, txt).map_err(|e| format!("保存库路径失败: {e}"))
}

fn open_ro(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("无法打开数据库 {}: {e}", path.display()))
}

fn candidate_perfectcast_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        for drive in ["F", "E", "D", "C"] {
            out.push(PathBuf::from(format!("{drive}:\\perfectcast")));
            out.push(PathBuf::from(format!("{drive}:\\PerfectCast")));
        }
    }
    out
}

pub fn resolve_songs_db(app: &tauri::AppHandle) -> Option<PathBuf> {
    let cfg = load_db_paths(app);
    if let Some(p) = cfg.songs_db.as_deref().map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(root) = app_data_root(app) {
        for rel in ["songs.db", "db/songs.db", "assets/songs.db", "score-library/songs.db"] {
            let p = root.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for rel in ["data/songs.db", "assets/songs.db", "songs.db"] {
                let p = parent.join(rel);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    if let Some(p) = crate::score_library::project_songs_db() {
        if p.is_file() {
            return Some(p);
        }
    }
    #[cfg(bundled_songs)]
    if let Ok(dir) = app.path().app_cache_dir() {
        if let Ok(path) = bundled_song_file(&dir) {
            return Some(path);
        }
    }
    for pc in candidate_perfectcast_roots() {
        let p = pc.join("resources").join("app").join("assets").join("songs.db");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

// 单文件发行版按内容指纹解出只读快照，不改动用户导入的库。
#[cfg(bundled_songs)]
fn bundled_song_file(dir: &Path) -> std::io::Result<PathBuf> {
    use sha2::{Digest, Sha256};
    static SONGS: &[u8] = include_bytes!(env!("STAGEPLAYER_SONGS_PATH"));
    static NAME: OnceLock<String> = OnceLock::new();
    static WRITE: Mutex<()> = Mutex::new(());
    let name = NAME.get_or_init(|| format!("songs-{:x}.db", Sha256::digest(SONGS)));
    let path = dir.join(name);
    let _guard = WRITE.lock();
    if path.metadata().is_ok_and(|meta| meta.len() == SONGS.len() as u64) {
        return Ok(path);
    }
    std::fs::create_dir_all(dir)?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, SONGS)?;
    std::fs::rename(tmp, &path)?;
    Ok(path)
}

fn discover_bible_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let cfg = load_db_paths(app);
    if let Some(p) = cfg.bible_dir.as_deref().map(PathBuf::from) {
        if p.is_dir() {
            dirs.push(p);
        }
    }
    if let Ok(root) = app_data_root(app) {
        for sub in ["bible", "db"] {
            let d = root.join(sub);
            if d.is_dir() {
                dirs.push(d);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            for sub in ["data/bible", "data/db", "bible"] {
                let d = parent.join(sub);
                if d.is_dir() {
                    dirs.push(d);
                }
            }
        }
    }
    for pc in candidate_perfectcast_roots() {
        let d = pc.join("data").join("db");
        if d.is_dir() {
            dirs.push(d);
        }
    }
    dirs
}

// ════════════════════════════════════════════════════════════════════════
// 一、离线诗歌库（songs.db）
// ════════════════════════════════════════════════════════════════════════

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongDbStatus {
    pub available: bool,
    pub path: String,
    pub song_count: i64,
    pub author_count: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongAuthorItem {
    pub id: i64,
    pub name: String,
    pub order_by: String,
    pub song_count: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongSearchItem {
    pub id: i64,
    pub name: String,
    pub author_id: i64,
    pub author_name: String,
    pub lang: i64,
    pub preview: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongDetail {
    pub id: i64,
    pub name: String,
    pub author_id: i64,
    pub author_name: String,
    pub lang: i64,
    pub content: String,
    pub lyricist: String,
    pub composer: String,
}

fn strip_html_tags(raw: &str) -> String {
    if !raw.contains('<') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut tail = raw;
    while let Some((text, rest)) = tail.split_once('<') {
        let Some((tag, next)) = rest.split_once('>') else { break };
        out.push_str(text);
        let name = tag.split_whitespace().next().unwrap_or("").trim_end_matches('/');
        if name.eq_ignore_ascii_case("br") || name.eq_ignore_ascii_case("/p") {
            out.push('\n');
        }
        tail = next;
    }
    out.push_str(tail);
    out
}

fn make_lyric_preview(content: &str) -> String {
    let clean = strip_html_tags(content);
    let mut picked = Vec::new();
    for raw in clean.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("词曲")
            || line.starts_with("詞曲")
            || line.starts_with("词、曲")
            || line.starts_with("词/曲")
            || line.starts_with("作词")
            || line.starts_with("作詞")
            || line.starts_with("作曲")
            || line.starts_with("中译词")
            || line.starts_with("译词")
            || line.starts_with("编曲")
            || line.starts_with("专辑")
            || line.starts_with("專輯")
            || line.starts_with("演唱")
            || line.starts_with("原唱")
            || line.to_ascii_lowercase().starts_with("lyrics")
            || line.to_ascii_lowercase().starts_with("words")
        {
            continue;
        }
        picked.push(line);
        if picked.len() >= 2 {
            break;
        }
    }
    let joined = picked.join(" / ");
    joined.chars().take(60).collect()
}

fn parse_lyric_credits(content: &str) -> (String, String) {
    let mut lyricist = String::new();
    let mut composer = String::new();
    for raw in content.lines().take(6) {
        let t = raw.trim();
        if let Some(rest) = t
            .strip_prefix("词曲：")
            .or_else(|| t.strip_prefix("詞曲："))
            .or_else(|| t.strip_prefix("词曲:"))
            .or_else(|| t.strip_prefix("詞曲:"))
        {
            let v = rest.trim();
            if !v.is_empty() {
                lyricist = v.to_string();
                composer = v.to_string();
            }
        } else if let Some(rest) = t
            .strip_prefix("作词：")
            .or_else(|| t.strip_prefix("作詞："))
            .or_else(|| t.strip_prefix("作词:"))
            .or_else(|| t.strip_prefix("作詞:"))
            .or_else(|| t.strip_prefix("词："))
            .or_else(|| t.strip_prefix("詞："))
        {
            let v = rest.trim();
            if !v.is_empty() {
                lyricist = v.to_string();
            }
        } else if let Some(rest) = t
            .strip_prefix("作曲：")
            .or_else(|| t.strip_prefix("作曲:"))
            .or_else(|| t.strip_prefix("曲："))
        {
            let v = rest.trim();
            if !v.is_empty() {
                composer = v.to_string();
            }
        }
    }
    (lyricist, composer)
}

#[derive(Clone)]
struct SongNameRow {
    id: i64,
    name: String,
    author_id: i64,
    author_name: String,
    lang: i64,
    name_norm: String,
    author_norm: String,
    name_len: usize,
}

struct SongNameCache {
    path: PathBuf,
    stamp: String,
    rows: Vec<SongNameRow>,
}

/// 敬拜诗歌检索归一化：小写、去空白与标点、统一 祢↔你 / 祂↔他 / 惟↔唯 及高频繁简字
fn normalize_search_key(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        let mapped = match ch {
            '祢' => '你',
            '祂' | '牠' => '他',
            '惟' => '唯',
            '臺' => '台',
            '為' => '为',
            '愛' => '爱',
            '聖' => '圣',
            '靈' => '灵',
            '榮' => '荣',
            '讚' | '贊' => '赞',
            '願' => '愿',
            '禱' => '祷',
            '歸' => '归',
            '與' => '与',
            '來' => '来',
            '們' => '们',
            '國' => '国',
            '歡' => '欢',
            '樂' => '乐',
            '聲' => '声',
            '聽' => '听',
            '見' => '见',
            '開' => '开',
            '門' => '门',
            '問' => '问',
            '進' => '进',
            '遠' => '远',
            '還' => '还',
            '這' => '这',
            '個' => '个',
            '裡' | '裏' => '里',
            '時' => '时',
            '無' => '无',
            '從' => '从',
            '當' => '当',
            '對' => '对',
            '說' => '说',
            '請' => '请',
            '謝' => '谢',
            '讓' => '让',
            '給' => '给',
            '經' => '经',
            '結' => '结',
            '絕' => '绝',
            '續' => '续',
            '總' => '总',
            '應' => '应',
            '將' => '将',
            '寶' => '宝',
            '實' => '实',
            '尋' => '寻',
            '憐' => '怜',
            '擁' => '拥',
            '擔' => '担',
            '舉' => '举',
            '獻' => '献',
            '現' => '现',
            '發' => '发',
            '盡' => '尽',
            '眾' => '众',
            '稱' => '称',
            '潔' => '洁',
            '滿' => '满',
            '獨' => '独',
            '離' => '离',
            '約' => '约',
            '純' => '纯',
            '終' => '终',
            '義' => '义',
            '臨' => '临',
            '萬' => '万',
            '處' => '处',
            '號' => '号',
            '視' => '视',
            '覺' => '觉',
            '觀' => '观',
            '觸' => '触',
            '詞' => '词',
            '詩' => '诗',
            '話' => '话',
            '誠' => '诚',
            '誰' => '谁',
            '調' => '调',
            '諸' => '诸',
            '講' => '讲',
            '證' | '証' => '证',
            '識' => '识',
            '譜' => '谱',
            '譯' => '译',
            '護' => '护',
            '讀' => '读',
            '變' => '变',
            '豐' => '丰',
            '賜' => '赐',
            '贖' => '赎',
            '輕' => '轻',
            '輝' => '辉',
            '轉' => '转',
            '連' => '连',
            '運' => '运',
            '過' => '过',
            '達' => '达',
            '選' => '选',
            '醫' => '医',
            '釋' => '释',
            '鎖' => '锁',
            '長' => '长',
            '間' => '间',
            '闊' => '阔',
            '關' => '关',
            '陽' => '阳',
            '陰' => '阴',
            '隨' => '随',
            '隱' => '隐',
            '難' => '难',
            '雲' => '云',
            '靜' => '静',
            '響' => '响',
            '順' => '顺',
            '頌' => '颂',
            '領' => '领',
            '頭' => '头',
            '題' => '题',
            '顯' => '显',
            '風' => '风',
            '飛' => '飞',
            '飲' => '饮',
            '餓' => '饿',
            '饑' => '饥',
            '馬' => '马',
            '體' => '体',
            '鮮' => '鲜',
            '鳴' => '鸣',
            '鷹' => '鹰',
            '麥' => '麦',
            '黃' => '黄',
            '點' => '点',
            '齊' => '齐',
            '異' => '异',
            '龍' => '龙',
            _ => ch,
        };
        if mapped.is_alphanumeric() {
            for lc in mapped.to_lowercase() {
                out.push(lc);
            }
        }
    }
    out
}

fn songs_stamp(path: &Path) -> String {
    let meta = std::fs::metadata(path).ok();
    let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{}|{len}|{mtime}", path.display())
}

/// 仅缓存轻量歌名+作者索引（不常驻全库歌词全文，内存占用降 ~85%、首搜秒开）
fn load_song_name_cache(path: &Path) -> Result<SongNameCache, String> {
    let con = open_ro(path)?;
    // 旧库的 song_content.songId 没有索引。先一次读取 ID 集，避免每首歌都全表扫描。
    let mut stmt = con
        .prepare(
            "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2) \
             FROM song_info s \
             LEFT JOIN song_author_info a ON a.id = s.authorId \
             WHERE s.id IN (SELECT songId FROM song_content)",
        )
        .map_err(|e| format!("加载诗歌索引失败: {e}"))?;
    let rows_iter = stmt
        .query_map([], |r| {
            let name: String = r.get::<_, String>(1)?.trim().to_string();
            let author_name: String = r.get::<_, String>(3)?.trim().to_string();
            Ok(SongNameRow {
                id: r.get(0)?,
                name_norm: normalize_search_key(&name),
                author_norm: normalize_search_key(&author_name),
                name_len: name.chars().count(),
                name,
                author_id: r.get(2)?,
                author_name,
                lang: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let rows = rows_iter.flatten().collect();
    Ok(SongNameCache {
        path: path.to_path_buf(),
        stamp: songs_stamp(path),
        rows,
    })
}

fn cached_song_names(path: &Path) -> Result<Arc<SongNameCache>, String> {
    static CACHE: OnceLock<Mutex<Option<Arc<SongNameCache>>>> = OnceLock::new();
    let slot = CACHE.get_or_init(|| Mutex::new(None));
    let stamp = songs_stamp(path);
    // 首次并发查询共享一次初始化。调用方均在 spawn_blocking 中。
    let mut guard = slot.lock();
    if let Some(cached) = guard.as_ref() {
        if cached.path == path && cached.stamp == stamp {
            return Ok(cached.clone());
        }
    }
    let loaded = Arc::new(load_song_name_cache(path)?);
    *guard = Some(loaded.clone());
    Ok(loaded)
}

fn fill_previews(con: &Connection, items: &mut [SongSearchItem]) {
    let missing: Vec<i64> = items
        .iter()
        .filter(|it| it.preview.is_empty())
        .map(|it| it.id)
        .collect();
    if missing.is_empty() {
        return;
    }
    let placeholders = vec!["?"; missing.len()].join(",");
    let sql = format!("SELECT songId, COALESCE(content,'') FROM song_content WHERE songId IN ({placeholders})");
    let Ok(mut stmt) = con.prepare(&sql) else {
        return;
    };
    let params_ref: Vec<&dyn rusqlite::ToSql> = missing.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
    let mut map: HashMap<i64, String> = HashMap::new();
    if let Ok(rows) = stmt.query_map(params_ref.as_slice(), |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    }) {
        for pair in rows.flatten() {
            map.insert(pair.0, make_lyric_preview(&pair.1));
        }
    }
    for it in items.iter_mut() {
        if it.preview.is_empty() {
            if let Some(p) = map.get(&it.id) {
                it.preview = p.clone();
            }
        }
    }
}

fn song_item_from_row(row: &SongNameRow) -> SongSearchItem {
    SongSearchItem {
        id: row.id,
        name: row.name.clone(),
        author_id: row.author_id,
        author_name: row.author_name.clone(),
        lang: row.lang,
        preview: String::new(),
    }
}

fn search_cached_titles(
    cache: &SongNameCache,
    q: &str,
    author_id: Option<i64>,
    lang: i64,
    lim: usize,
) -> Vec<SongSearchItem> {
    let q_norm = normalize_search_key(q);
    if q_norm.is_empty() {
        return Vec::new();
    }
    let q_no_ge = q_norm
        .strip_suffix('歌')
        .filter(|s| s.chars().count() >= 2);
    let mut hits: Vec<(u8, usize, i64, usize)> = Vec::new();
    for (idx, row) in cache.rows.iter().enumerate() {
        if lang != 0 && row.lang != lang {
            continue;
        }
        if author_id.is_some_and(|aid| row.author_id != aid) {
            continue;
        }
        let name_exact = row.name_norm == q_norm;
        let name_hit = name_exact || row.name_norm.contains(&q_norm);
        let alt_hit = !name_hit && q_no_ge.is_some_and(|alt| row.name_norm == alt || row.name_norm.contains(alt));
        let author_hit = row.author_norm.contains(&q_norm);
        if !name_hit && !alt_hit && !author_hit {
            continue;
        }
        let rank = if name_exact {
            0
        } else if row.name_norm.starts_with(&q_norm) {
            1
        } else if name_hit {
            2
        } else if alt_hit {
            3
        } else {
            4
        };
        hits.push((rank, row.name_len, row.id, idx));
    }
    hits.sort_unstable();
    hits.into_iter()
        .take(lim)
        .map(|(_, _, _, idx)| song_item_from_row(&cache.rows[idx]))
        .collect()
}

fn escape_like_term(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// 按需从 SQLite 查正文歌词（支持 你↔祢 / 他↔祂 互搜，不再把 8.5 万首全文常驻内存）
fn append_sql_lyrics(
    con: &Connection,
    q: &str,
    author_id: Option<i64>,
    lang: i64,
    lim: usize,
    results: &mut Vec<SongSearchItem>,
    seen: &mut HashSet<i64>,
) {
    if results.len() >= lim || q.is_empty() || normalize_search_key(q).is_empty() {
        return;
    }
    let mut variants = vec![q.to_string()];
    let alt_deity = q.replace('你', "祢").replace('他', "祂");
    if alt_deity != q {
        variants.push(alt_deity);
    }
    let alt_plain = q.replace('祢', "你").replace('祂', "他");
    if alt_plain != q && !variants.contains(&alt_plain) {
        variants.push(alt_plain);
    }
    for term in variants {
        if results.len() >= lim {
            break;
        }
        let fetch_lim = (lim.saturating_sub(results.len()).saturating_add(seen.len())) as i64;
        let pat = format!("%{}%", escape_like_term(&term));
        let sql = match (author_id.is_some(), lang != 0) {
            (true, true) => {
                "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                 FROM song_content c INNER JOIN song_info s ON s.id = c.songId LEFT JOIN song_author_info a ON a.id = s.authorId \
                 WHERE s.authorId = ?1 AND s.lang = ?2 AND c.content LIKE ?3 ESCAPE '\\' LIMIT ?4"
            }
            (true, false) => {
                "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                 FROM song_content c INNER JOIN song_info s ON s.id = c.songId LEFT JOIN song_author_info a ON a.id = s.authorId \
                 WHERE s.authorId = ?1 AND c.content LIKE ?2 ESCAPE '\\' LIMIT ?3"
            }
            (false, true) => {
                "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                 FROM song_content c INNER JOIN song_info s ON s.id = c.songId LEFT JOIN song_author_info a ON a.id = s.authorId \
                 WHERE s.lang = ?1 AND c.content LIKE ?2 ESCAPE '\\' LIMIT ?3"
            }
            (false, false) => {
                "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                 FROM song_content c INNER JOIN song_info s ON s.id = c.songId LEFT JOIN song_author_info a ON a.id = s.authorId \
                 WHERE c.content LIKE ?1 ESCAPE '\\' LIMIT ?2"
            }
        };
        let Ok(mut stmt) = con.prepare(sql) else {
            continue;
        };
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<SongSearchItem> {
            let content: String = r.get(5)?;
            Ok(SongSearchItem {
                id: r.get(0)?,
                name: r.get::<_, String>(1)?.trim().to_string(),
                author_id: r.get(2)?,
                author_name: r.get::<_, String>(3)?.trim().to_string(),
                lang: r.get(4)?,
                preview: make_lyric_preview(&content),
            })
        };
        let mapped = match (author_id, lang != 0) {
            (Some(aid), true) => stmt.query_map(params![aid, lang, pat, fetch_lim], map_row),
            (Some(aid), false) => stmt.query_map(params![aid, pat, fetch_lim], map_row),
            (None, true) => stmt.query_map(params![lang, pat, fetch_lim], map_row),
            (None, false) => stmt.query_map(params![pat, fetch_lim], map_row),
        };
        if let Ok(rows) = mapped {
            for item in rows.flatten() {
                if results.len() >= lim {
                    break;
                }
                if seen.insert(item.id) {
                    results.push(item);
                }
            }
        }
    }
}

#[tauri::command]
pub async fn songdb_status(app: tauri::AppHandle) -> Result<SongDbStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = resolve_songs_db(&app) else {
            return Ok(SongDbStatus {
                available: false,
                path: String::new(),
                song_count: 0,
                author_count: 0,
            });
        };
        let con = open_ro(&path)?;
        let song_count: i64 = con
            .query_row(
                "SELECT COUNT(*) FROM song_info s INNER JOIN song_content c ON c.songId = s.id WHERE s.lang = 2",
                [],
                |r| r.get(0),
            )
            .or_else(|_| con.query_row("SELECT COUNT(*) FROM song_content", [], |r| r.get(0)))
            .unwrap_or(0);
        let author_count: i64 = con
            .query_row(
                "SELECT COUNT(DISTINCT s.authorId) FROM song_info s INNER JOIN song_content c ON c.songId = s.id WHERE s.lang = 2",
                [],
                |r| r.get(0),
            )
            .or_else(|_| con.query_row("SELECT COUNT(*) FROM song_author_info", [], |r| r.get(0)))
            .unwrap_or(0);
        Ok(SongDbStatus {
            available: true,
            path: path.to_string_lossy().into_owned(),
            song_count,
            author_count,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn songdb_authors(
    app: tauri::AppHandle,
    lang: Option<i64>,
) -> Result<Vec<SongAuthorItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = resolve_songs_db(&app) else {
            return Ok(Vec::new());
        };
        let con = open_ro(&path)?;
        let lang_val = lang.unwrap_or(2);
        let sql = if lang_val == 0 {
            "SELECT a.id, COALESCE(a.name, ''), COALESCE(a.orderBy, ''), COUNT(s.id) AS cnt \
             FROM song_author_info a \
             INNER JOIN song_info s ON s.authorId = a.id \
             INNER JOIN song_content c ON c.songId = s.id \
             GROUP BY a.id \
             ORDER BY CASE WHEN a.orderBy IS NULL OR a.orderBy = '' THEN 1 ELSE 0 END, \
                      CAST(a.orderBy AS INTEGER), a.orderBy, cnt DESC, a.name"
        } else {
            "SELECT a.id, COALESCE(a.name, ''), COALESCE(a.orderBy, ''), COUNT(s.id) AS cnt \
             FROM song_author_info a \
             INNER JOIN song_info s ON s.authorId = a.id \
             INNER JOIN song_content c ON c.songId = s.id \
             WHERE s.lang = ?1 \
             GROUP BY a.id \
             ORDER BY CASE WHEN a.orderBy IS NULL OR a.orderBy = '' THEN 1 ELSE 0 END, \
                      CAST(a.orderBy AS INTEGER), a.orderBy, cnt DESC, a.name"
        };
        let mut stmt = con.prepare(sql).map_err(|e| format!("查询作者失败: {e}"))?;
        let mut out = Vec::new();
        let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<SongAuthorItem> {
            Ok(SongAuthorItem {
                id: r.get(0)?,
                name: r.get::<_, String>(1)?.trim().to_string(),
                order_by: r.get::<_, String>(2)?,
                song_count: r.get(3)?,
            })
        };
        if lang_val == 0 {
            let rows = stmt.query_map([], map_row).map_err(|e| e.to_string())?;
            for r in rows.flatten() {
                if !r.name.is_empty() {
                    out.push(r);
                }
            }
        } else {
            let rows = stmt
                .query_map(params![lang_val], map_row)
                .map_err(|e| e.to_string())?;
            for r in rows.flatten() {
                if !r.name.is_empty() {
                    out.push(r);
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn songdb_search(
    app: tauri::AppHandle,
    query: Option<String>,
    author_id: Option<i64>,
    lang: Option<i64>,
    search_lyrics: Option<bool>,
    title_only: Option<bool>,
    limit: Option<usize>,
) -> Result<Vec<SongSearchItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = resolve_songs_db(&app) else {
            return Ok(Vec::new());
        };
        let con = open_ro(&path)?;
        let q = query.unwrap_or_default().trim().to_string();
        let lang_val = lang.unwrap_or(2);
        let lim = limit.unwrap_or(80).clamp(1, 300) as i64;
        let include_lyrics = search_lyrics.unwrap_or(false);
        let only_title = title_only.unwrap_or(false);
        let mut results: Vec<SongSearchItem> = Vec::new();
        let mut seen: HashSet<i64> = HashSet::new();

        let push_rows = |con: &Connection,
                         sql: &str,
                         p: &[&dyn rusqlite::ToSql],
                         results: &mut Vec<SongSearchItem>,
                         seen: &mut HashSet<i64>|
         -> Result<(), String> {
            let mut stmt = con.prepare(sql).map_err(|e| format!("查询歌曲失败: {e}"))?;
            let rows = stmt
                .query_map(p, |r| {
                    let content: String = r.get(5)?;
                    Ok(SongSearchItem {
                        id: r.get(0)?,
                        name: r.get::<_, String>(1)?.trim().to_string(),
                        author_id: r.get(2)?,
                        author_name: r.get::<_, String>(3)?.trim().to_string(),
                        lang: r.get(4)?,
                        preview: make_lyric_preview(&content),
                    })
                })
                .map_err(|e| e.to_string())?;
            for item in rows.flatten() {
                if seen.insert(item.id) {
                    results.push(item);
                }
            }
            Ok(())
        };

        if q.is_empty() {
            // 无关键字：按作者或按热门顺序列出
            match (author_id, lang_val) {
                (Some(aid), 0) => push_rows(
                    &con,
                    "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                     FROM song_info s INNER JOIN song_content c ON c.songId = s.id LEFT JOIN song_author_info a ON a.id = s.authorId \
                     WHERE s.authorId = ?1 ORDER BY s.id LIMIT ?2",
                    &[&aid, &lim],
                    &mut results,
                    &mut seen,
                )?,
                (Some(aid), lv) => push_rows(
                    &con,
                    "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                     FROM song_info s INNER JOIN song_content c ON c.songId = s.id LEFT JOIN song_author_info a ON a.id = s.authorId \
                     WHERE s.authorId = ?1 AND s.lang = ?2 ORDER BY s.id LIMIT ?3",
                    &[&aid, &lv, &lim],
                    &mut results,
                    &mut seen,
                )?,
                (None, 0) => push_rows(
                    &con,
                    "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                     FROM song_info s INNER JOIN song_content c ON c.songId = s.id LEFT JOIN song_author_info a ON a.id = s.authorId \
                     ORDER BY CASE WHEN a.orderBy IS NULL OR a.orderBy = '' THEN 1 ELSE 0 END, CAST(a.orderBy AS INTEGER), s.id LIMIT ?1",
                    &[&lim],
                    &mut results,
                    &mut seen,
                )?,
                (None, lv) => push_rows(
                    &con,
                    "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
                     FROM song_info s INNER JOIN song_content c ON c.songId = s.id LEFT JOIN song_author_info a ON a.id = s.authorId \
                     WHERE s.lang = ?1 \
                     ORDER BY CASE WHEN a.orderBy IS NULL OR a.orderBy = '' THEN 1 ELSE 0 END, CAST(a.orderBy AS INTEGER), s.id LIMIT ?2",
                    &[&lv, &lim],
                    &mut results,
                    &mut seen,
                )?,
            }
            return Ok(results);
        }

        // 第一阶段：歌名 + 作者（轻量内存归一化索引，支持 祢↔你 / 祂↔他 / 繁简 / 去标点）
        let cache = cached_song_names(&path)?;
        results = search_cached_titles(&cache, &q, author_id, lang_val, lim as usize);
        fill_previews(&con, &mut results);
        for item in &results {
            seen.insert(item.id);
        }

        // 第二阶段：勾选「搜歌词」或（非仅标题模式下）歌名命中偏少时，按需走 SQLite 查正文歌词
        if !only_title && (include_lyrics || results.len() < 12) && (results.len() as i64) < lim {
            append_sql_lyrics(
                &con,
                &q,
                author_id,
                lang_val,
                lim as usize,
                &mut results,
                &mut seen,
            );
        }

        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn songdb_get(app: tauri::AppHandle, song_id: i64) -> Result<SongDetail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = resolve_songs_db(&app).ok_or_else(|| "未找到诗歌库 songs.db".to_string())?;
        let con = open_ro(&path)?;
        con.query_row(
            "SELECT s.id, COALESCE(s.name,''), COALESCE(s.authorId,0), COALESCE(a.name,''), COALESCE(s.lang,2), COALESCE(c.content,'') \
             FROM song_info s INNER JOIN song_content c ON c.songId = s.id LEFT JOIN song_author_info a ON a.id = s.authorId \
             WHERE s.id = ?1 LIMIT 1",
            params![song_id],
            |r| {
                let raw_content: String = r.get(5)?;
                let cleaned = strip_html_tags(&raw_content)
                    .replace("\r\n", "\n")
                    .lines()
                    .map(|l| l.trim_end())
                    .collect::<Vec<_>>()
                    .join("\n")
                    .trim()
                    .to_string();
                let (lyricist, composer) = parse_lyric_credits(&cleaned);
                Ok(SongDetail {
                    id: r.get(0)?,
                    name: r.get::<_, String>(1)?.trim().to_string(),
                    author_id: r.get(2)?,
                    author_name: r.get::<_, String>(3)?.trim().to_string(),
                    lang: r.get(4)?,
                    content: cleaned,
                    lyricist,
                    composer,
                })
            },
        )
        .map_err(|e| format!("读取诗歌详情失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 选择/导入外部 songs.db：校验表结构后记入配置（若勾选 copy_local 则复制到 data/songs.db）
#[tauri::command]
pub async fn songdb_set_file(
    app: tauri::AppHandle,
    src_path: String,
    copy_local: Option<bool>,
) -> Result<SongDbStatus, String> {
    let app_bg = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(&src_path);
        if !src.is_file() {
            return Err("所选 songs.db 文件不存在".into());
        }
        // 校验必需表结构
        let con = open_ro(&src)?;
        let ok: i64 = con
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('song_info','song_content','song_author_info')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        drop(con);
        if ok < 3 {
            return Err("该数据库不是有效的诗歌库（请检查 song_info、song_content 和 song_author_info 表）".into());
        }
        let final_path = if copy_local.unwrap_or(false) {
            let root = app_data_root(&app_bg)?;
            let dest = root.join("songs.db");
            if dest != src {
                std::fs::copy(&src, &dest).map_err(|e| format!("复制诗歌库失败: {e}"))?;
            }
            dest
        } else {
            src
        };
        let mut cfg = load_db_paths(&app_bg);
        cfg.songs_db = Some(final_path.to_string_lossy().into_owned());
        save_db_paths(&app_bg, &cfg)?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    songdb_status(app).await
}

// ════════════════════════════════════════════════════════════════════════
// 二、多版本圣经库（F:\perfectcast\data\db\*.db & data/bible/*.db）
// ════════════════════════════════════════════════════════════════════════

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BibleVersionInfo {
    pub id: String,
    pub name: String,
    pub short_label: String,
    pub lang: String,
    pub book_count: usize,
    pub path: String,
    pub builtin: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BibleBookData {
    pub sn: i64,
    pub name: String,
    pub short: String,
    pub nt: bool,
    pub kind: i64,
    pub chapters: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BibleVersionPayload {
    pub id: String,
    pub name: String,
    pub short_label: String,
    pub books: Vec<BibleBookData>,
    pub v: BTreeMap<i64, BTreeMap<i64, BTreeMap<i64, String>>>,
}

fn known_bible_meta(code: &str) -> (u32, &'static str, &'static str, &'static str) {
    match code.to_ascii_uppercase().as_str() {
        "CUVS" => (10, "和合本修订版（简体）", "和合本", "zh-Hans"),
        "CUVSO" => (11, "和合本旧版（简体）", "和合本旧", "zh-Hans"),
        "CCBS" => (12, "当代译本（简体）", "当代译本", "zh-Hans"),
        "CUVT" => (13, "和合本修訂版（繁體）", "和合本繁", "zh-Hant"),
        "CUVTO" => (14, "和合本舊版（繁體）", "和合本舊繁", "zh-Hant"),
        "SGS" => (15, "思高圣经（简体）", "思高", "zh-Hans"),
        "ESV" => (20, "ESV (English Standard)", "ESV", "en"),
        "KJV" => (21, "KJV (King James)", "KJV", "en"),
        "WEB" => (22, "WEB (World English)", "WEB", "en"),
        "ASV" => (23, "ASV (American Standard)", "ASV", "en"),
        "BBE" => (24, "BBE (Basic English)", "BBE", "en"),
        "DBY" => (25, "DBY (Darby)", "DBY", "en"),
        "WBT" => (26, "WBT (Webster)", "WBT", "en"),
        "YLT" => (27, "YLT (Young's Literal)", "YLT", "en"),
        "KOUGO" => (30, "日文口語訳 (Kougo)", "口語訳", "ja"),
        "BUNGO" => (31, "日文文語訳 (Bungo)", "文語訳", "ja"),
        "CRAMPON" => (35, "法文 Crampon", "Crampon", "fr"),
        "NVI" => (40, "西文 NVI", "NVI", "es"),
        "NTV" => (41, "西文 NTV", "NTV", "es"),
        "NBLH" => (42, "西文 NBLH", "NBLH", "es"),
        "RVR1995" => (43, "西文 RVR1995", "RVR1995", "es"),
        "ALXX" => (50, "希腊文七十士旧约 (LXX)", "LXX", "el"),
        "TRA" => (51, "希腊文公认新约 (TR)", "TR", "el"),
        "WHNU" => (52, "希腊文 WH/NU 新约", "WHNU", "el"),
        _ => (90, "", "", "other"),
    }
}

fn book_kind_for_sn(sn: i64) -> i64 {
    match sn {
        1..=5 => 1,   // 律法书
        6..=17 => 2,  // 历史书
        18..=22 => 3, // 诗歌智慧书
        23..=27 => 4, // 大先知书
        28..=39 => 5, // 小先知书
        40..=43 => 6, // 福音书
        44 => 7,      // 使徒行传
        45..=65 => 8, // 书信
        _ => 9,       // 启示录及其他
    }
}

fn strip_bible_tags(raw: &str) -> String {
    // 清理部分希腊原文库中的 <WG1722><WT...> 注释标签，以及段首多余全角空格
    let s = if raw.contains('<') {
        let mut out = String::with_capacity(raw.len());
        let mut in_tag = false;
        for ch in raw.chars() {
            if ch == '<' {
                in_tag = true;
            } else if ch == '>' {
                in_tag = false;
            } else if !in_tag {
                out.push(ch);
            }
        }
        out
    } else {
        raw.to_string()
    };
    s.replace('\u{3000}', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_valid_bible_db(path: &Path) -> Option<usize> {
    let con = open_ro(path).ok()?;
    let tables: i64 = con
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('bible_books','bible_verses')",
            [],
            |r| r.get(0),
        )
        .ok()?;
    if tables < 2 {
        return None;
    }
    let cnt: i64 = con
        .query_row("SELECT COUNT(*) FROM bible_books", [], |r| r.get(0))
        .ok()?;
    if cnt <= 0 {
        return None;
    }
    Some(cnt as usize)
}

fn scan_bible_versions(app: &tauri::AppHandle) -> Vec<(u32, BibleVersionInfo)> {
    let mut seen: HashMap<String, (u32, BibleVersionInfo)> = HashMap::new();
    for dir in discover_bible_dirs(app) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("db")) {
                continue;
            }
            let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let lower = stem.to_ascii_lowercase();
            if lower == "projection" || lower == "songs" {
                continue;
            }
            let id = stem.to_string();
            let key = id.to_ascii_uppercase();
            if seen.contains_key(&key) {
                continue;
            }
            let Some(book_count) = is_valid_bible_db(&p) else {
                continue;
            };
            let (prio, known_name, known_short, lang) = known_bible_meta(&id);
            let name = if known_name.is_empty() {
                id.clone()
            } else {
                known_name.to_string()
            };
            let short_label = if known_short.is_empty() {
                id.clone()
            } else {
                known_short.to_string()
            };
            seen.insert(
                key,
                (
                    prio,
                    BibleVersionInfo {
                        id,
                        name,
                        short_label,
                        lang: lang.to_string(),
                        book_count,
                        path: p.to_string_lossy().into_owned(),
                        builtin: false,
                    },
                ),
            );
        }
    }
    let mut list: Vec<(u32, BibleVersionInfo)> = seen.into_values().collect();
    list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));
    list
}

#[tauri::command]
pub async fn bible_list_versions(app: tauri::AppHandle) -> Result<Vec<BibleVersionInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scanned = scan_bible_versions(&app);
        let mut out: Vec<BibleVersionInfo> = scanned.into_iter().map(|(_, v)| v).collect();
        // 内置 JSON 和合本始终保底（若外部未提供 CUVS 放最前，否则放最后作为兜底）
        let has_cuvs = out.iter().any(|v| v.id.eq_ignore_ascii_case("CUVS"));
        let builtin = BibleVersionInfo {
            id: "CUV_BUILTIN".into(),
            name: "和合本（内置简体）".into(),
            short_label: "和合本".into(),
            lang: "zh-Hans".into(),
            book_count: 66,
            path: String::new(),
            builtin: true,
        };
        if has_cuvs {
            out.push(builtin);
        } else {
            out.insert(0, builtin);
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn bible_load_version(
    app: tauri::AppHandle,
    version_id: String,
) -> Result<BibleVersionPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let list = scan_bible_versions(&app);
        let hit = list
            .into_iter()
            .map(|(_, v)| v)
            .find(|v| v.id.eq_ignore_ascii_case(&version_id))
            .ok_or_else(|| format!("找不到圣经译本：{version_id}"))?;
        let con = open_ro(Path::new(&hit.path))?;

        let mut books = Vec::new();
        {
            let mut stmt = con
                .prepare("SELECT bookId, COALESCE(bookName,''), COALESCE(bookAbbName,''), COALESCE(chapterCount,0) FROM bible_books ORDER BY bookId")
                .map_err(|e| format!("读取圣经书卷失败: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    let sn: i64 = r.get(0)?;
                    let name: String = r.get(1)?;
                    let short: String = r.get(2)?;
                    let chapters: i64 = r.get(3)?;
                    Ok(BibleBookData {
                        sn,
                        name: name.trim().to_string(),
                        short: if short.trim().is_empty() {
                            name.trim().to_string()
                        } else {
                            short.trim().to_string()
                        },
                        nt: sn >= 40,
                        kind: book_kind_for_sn(sn),
                        chapters,
                    })
                })
                .map_err(|e| e.to_string())?;
            for b in rows.flatten() {
                books.push(b);
            }
        }

        let mut v: BTreeMap<i64, BTreeMap<i64, BTreeMap<i64, String>>> = BTreeMap::new();
        {
            let mut stmt = con
                .prepare("SELECT Book, Chapter, Verse, COALESCE(Scripture,'') FROM bible_verses ORDER BY Book, Chapter, Verse")
                .map_err(|e| format!("读取经文失败: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    let book: i64 = r.get(0)?;
                    let ch: i64 = r.get(1)?;
                    let vs: i64 = r.get(2)?;
                    let raw: String = r.get(3)?;
                    Ok((book, ch, vs, raw))
                })
                .map_err(|e| e.to_string())?;
            for row in rows.flatten() {
                let text = strip_bible_tags(&row.3);
                if text.is_empty() {
                    continue;
                }
                v.entry(row.0)
                    .or_default()
                    .entry(row.1)
                    .or_default()
                    .insert(row.2, text);
            }
        }

        Ok(BibleVersionPayload {
            id: hit.id,
            name: hit.name,
            short_label: hit.short_label,
            books,
            v,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 批量导入外部圣经 .db 文件复制到 data/bible/
#[tauri::command]
pub async fn bible_import_db_files(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = app_data_root(&app)?;
        let dest_dir = root.join("bible");
        std::fs::create_dir_all(&dest_dir).map_err(|e| format!("创建圣经目录失败: {e}"))?;
        let mut imported = 0usize;
        for raw in paths {
            let p = PathBuf::from(&raw);
            if !p.is_file() {
                continue;
            }
            if is_valid_bible_db(&p).is_none() {
                continue;
            }
            let Some(name) = p.file_name() else {
                continue;
            };
            let dest = dest_dir.join(name);
            if dest != p {
                std::fs::copy(&p, &dest).map_err(|e| format!("复制圣经库失败: {e}"))?;
            }
            imported += 1;
        }
        Ok(imported)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod song_search_tests {
    use super::*;

    fn temp_songs_db(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "stageplayer-song-search-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let db = dir.join("songs.db");
        let _ = std::fs::remove_file(&db);
        let con = Connection::open(&db).unwrap();
        con.execute_batch(
            "CREATE TABLE song_author_info (id INTEGER PRIMARY KEY, name TEXT, orderBy TEXT);
             CREATE TABLE song_info (id INTEGER PRIMARY KEY, name TEXT, authorId INTEGER, lang INTEGER);
             CREATE TABLE song_content (songId INTEGER, content TEXT);
             INSERT INTO song_author_info VALUES (1, '赞美之泉', '1');
             INSERT INTO song_info VALUES (1, '奇异恩典', 1, 2);
             INSERT INTO song_info VALUES (2, '恩典之路', 1, 2);
             INSERT INTO song_info VALUES (3, '奇異恩典', 1, 1);
             INSERT INTO song_info VALUES (4, '没有歌词', 1, 2);
             INSERT INTO song_content VALUES (1, '奇异恩典 何等甘甜');
             INSERT INTO song_content VALUES (2, '我要走在恩典的路上');
             INSERT INTO song_content VALUES (3, '奇異恩典 何等甘甜');",
        )
        .unwrap();
        db
    }

    #[test]
    fn cached_title_search_ranks_exact_then_prefix() {
        let db = temp_songs_db("title");
        let cache = load_song_name_cache(&db).unwrap();
        assert_eq!(cache.rows.len(), 3);
        let con = open_ro(&db).unwrap();
        let mut hits = search_cached_titles(&cache, "奇异恩典", None, 2, 10);
        assert_eq!(hits[0].name, "奇异恩典");
        fill_previews(&con, &mut hits);
        assert!(hits[0].preview.contains("何等甘甜"));
        let grace = search_cached_titles(&cache, "恩典", None, 2, 10);
        assert_eq!(grace.len(), 2);
        assert_eq!(grace[0].name, "恩典之路");
        // 繁简与 祢↔你 归一化命中
        let trad = search_cached_titles(&cache, "奇異恩典", None, 2, 10);
        assert_eq!(trad[0].name, "奇异恩典");
        let _ = std::fs::remove_file(&db);
    }

    #[cfg(bundled_songs)]
    #[test]
    fn bundled_lyrics_work_without_external_database() {
        let dir = std::env::temp_dir().join(format!("stageplayer-snapshot-{}", std::process::id()));
        let db = bundled_song_file(&dir).unwrap();
        assert_eq!(db, bundled_song_file(&dir).unwrap());
        let start = std::time::Instant::now();
        let cache = cached_song_names(&db).unwrap();
        let count: i64 = open_ro(&db).unwrap().query_row(
            "SELECT COUNT(DISTINCT songId) FROM song_content", [], |r| r.get(0)
        ).unwrap();
        assert!(count > 0);
        assert_eq!(cache.rows.len(), count as usize);
        let name = &cache.rows.iter().find(|r| !r.name_norm.is_empty()).unwrap().name;
        let mut hits = search_cached_titles(&cache, name, None, 0, 10);
        assert!(!hits.is_empty());
        fill_previews(&open_ro(&db).unwrap(), &mut hits);
        assert!(Arc::ptr_eq(&cache, &cached_song_names(&db).unwrap()));
        eprintln!("{} songs, cold search and count: {:?}", count, start.elapsed());
        let _ = std::fs::remove_file(&db);
        let _ = std::fs::remove_dir(dir);
    }

    #[test]
    fn cached_lyric_search_finds_phrase() {
        let db = temp_songs_db("lyric");
        let con = open_ro(&db).unwrap();
        let mut results = Vec::new();
        let mut seen = HashSet::new();
        append_sql_lyrics(&con, "何等甘甜", None, 2, 10, &mut results, &mut seen);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, 1);
        // 通配符转义不应误匹配全表
        let mut wild = Vec::new();
        let mut wild_seen = HashSet::new();
        append_sql_lyrics(&con, "%", None, 2, 10, &mut wild, &mut wild_seen);
        assert!(wild.is_empty());
        let _ = std::fs::remove_file(&db);
    }
}
