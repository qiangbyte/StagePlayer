#!/usr/bin/env python3
"""把 PerfectCast songs.db 的全部歌曲导入本项目，并按歌名缓存多版本歌谱图。

产物目录：<项目>/data/score-library/
  songs.db          源库快照
  scores.db         歌曲 ↔ 歌谱关联库
  images/           谱图文件
  progress.json     进度

可断点续跑：
  python scripts/cache-score-library.py
  python scripts/cache-score-library.py --status
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sqlite3
import ssl
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIB_DIR = ROOT / "data" / "score-library"
SONGS_SRC = Path(r"F:\perfectcast\resources\app\assets\songs.db")
SONGS_COPY = LIB_DIR / "songs.db"
SCORES_DB = LIB_DIR / "scores.db"
IMAGE_DIR = LIB_DIR / "images"
PROGRESS_FILE = LIB_DIR / "progress.json"

SEARCH_URL = "https://hzjh.hangzhouchurch.com/api/npc/paryRoom/searchSong"
UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
)
CTX = ssl.create_default_context()

DB_LOCK = threading.Lock()
PROGRESS_LOCK = threading.Lock()

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS songs (
  song_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  author_id INTEGER,
  author_name TEXT,
  lang INTEGER,
  query_name TEXT NOT NULL,
  clean_name TEXT NOT NULL,
  sheet_status TEXT NOT NULL DEFAULT 'pending',
  sheet_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_songs_query ON songs(query_name);
CREATE INDEX IF NOT EXISTS idx_songs_clean ON songs(clean_name);
CREATE INDEX IF NOT EXISTS idx_songs_status ON songs(sheet_status);
CREATE INDEX IF NOT EXISTS idx_songs_lang ON songs(lang);

CREATE TABLE IF NOT EXISTS queries (
  query_key TEXT PRIMARY KEY,
  search_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  hit_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  queried_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_queries_status ON queries(status);

CREATE TABLE IF NOT EXISTS sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  img_url TEXT NOT NULL UNIQUE,
  title TEXT,
  hymnal TEXT,
  word TEXT,
  local_path TEXT,
  bytes INTEGER,
  sha256 TEXT,
  download_status TEXT NOT NULL DEFAULT 'pending',
  download_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_sheets_dl ON sheets(download_status);
CREATE INDEX IF NOT EXISTS idx_sheets_title ON sheets(title);

CREATE TABLE IF NOT EXISTS query_sheets (
  query_key TEXT NOT NULL,
  sheet_id INTEGER NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (query_key, sheet_id)
);

CREATE TABLE IF NOT EXISTS song_sheets (
  song_id INTEGER NOT NULL,
  sheet_id INTEGER NOT NULL,
  via TEXT NOT NULL,
  PRIMARY KEY (song_id, sheet_id)
);
CREATE INDEX IF NOT EXISTS idx_song_sheets_sheet ON song_sheets(sheet_id);
"""


def now_ts() -> int:
    return int(time.time())


def connect() -> sqlite3.Connection:
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(SCORES_DB), timeout=60, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def init_db(con: sqlite3.Connection) -> None:
    con.executescript(SCHEMA)
    con.commit()


def set_meta(con: sqlite3.Connection, key: str, value: str) -> None:
    con.execute(
        "INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
        (key, value),
    )


def clean_name(name: str) -> str:
    s = (name or "").strip()
    s = re.sub(r"^第?\s*\d{1,4}\s*首?\s*[-—_:]?\s*", "", s)
    s = re.sub(r"^\d{2,4}(?=[\u4e00-\u9fffA-Za-z])", "", s)
    s = re.sub(
        r"[（(【\[].*?(伴奏|伴唱|音乐|纯音乐|KTV|karaoke|钢琴演奏版|男女对唱版).*?[)）】\]]",
        "",
        s,
        flags=re.I,
    )
    s = re.sub(r"(伴奏|伴唱|纯音乐|音乐版)$", "", s)
    s = s.replace("／", "/").split("/")[0]
    s = re.sub(r"[（(][^)）]{0,24}[)）]$", "", s).strip()
    s = s.strip(" -—_·•")
    return s or (name or "").strip()


def query_key(search_name: str, kind: str) -> str:
    return f"{kind}|{search_name}"


def copy_source_db() -> None:
    if not SONGS_SRC.is_file():
        raise SystemExit(f"找不到源库：{SONGS_SRC}")
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    if (not SONGS_COPY.is_file()) or SONGS_COPY.stat().st_size != SONGS_SRC.stat().st_size:
        shutil.copy2(SONGS_SRC, SONGS_COPY)


def import_songs(con: sqlite3.Connection) -> dict:
    src = sqlite3.connect(f"file:{SONGS_COPY.as_posix()}?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    rows = src.execute(
        """
        SELECT s.id, COALESCE(s.name, ''), COALESCE(s.authorId, 0),
               COALESCE(a.name, ''), COALESCE(s.lang, 2)
        FROM song_info s
        LEFT JOIN song_author_info a ON a.id = s.authorId
        ORDER BY s.id
        """
    ).fetchall()
    src.close()

    existing = {
        int(r["song_id"]): r
        for r in con.execute("SELECT song_id, sheet_status, sheet_count FROM songs")
    }
    inserted = 0
    updated = 0
    query_rows = {}
    for r in rows:
        song_id = int(r[0])
        name = str(r[1] or "").strip()
        author_id = int(r[2] or 0)
        author_name = str(r[3] or "").strip()
        lang = int(r[4] or 2)
        qn = name
        cn = clean_name(name)
        prev = existing.get(song_id)
        status = prev["sheet_status"] if prev else "pending"
        count = int(prev["sheet_count"]) if prev else 0
        con.execute(
            """
            INSERT INTO songs(song_id, name, author_id, author_name, lang, query_name, clean_name, sheet_status, sheet_count)
            VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(song_id) DO UPDATE SET
              name=excluded.name,
              author_id=excluded.author_id,
              author_name=excluded.author_name,
              lang=excluded.lang,
              query_name=excluded.query_name,
              clean_name=excluded.clean_name
            """,
            (song_id, name, author_id, author_name, lang, qn, cn, status, count),
        )
        if prev:
            updated += 1
        else:
            inserted += 1
        if qn:
            query_rows[query_key(qn, "raw")] = (qn, "raw")
        if cn and cn != qn:
            query_rows[query_key(cn, "clean")] = (cn, "clean")

    for qk, (search_name, kind) in query_rows.items():
        con.execute(
            """
            INSERT INTO queries(query_key, search_name, kind, status)
            VALUES(?,?,?,'pending')
            ON CONFLICT(query_key) DO NOTHING
            """,
            (qk, search_name, kind),
        )

    total = con.execute("SELECT COUNT(*) FROM songs").fetchone()[0]
    set_meta(con, "source_db", str(SONGS_SRC))
    set_meta(con, "song_count", str(total))
    set_meta(con, "imported_at", str(now_ts()))
    con.commit()
    return {
        "source_rows": len(rows),
        "song_count": total,
        "inserted": inserted,
        "updated": updated,
        "queries": con.execute("SELECT COUNT(*) FROM queries").fetchone()[0],
    }


def http_json(url: str, body: dict, timeout: int = 30) -> dict:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/plain, */*",
            "Origin": "https://live.meilizhou.live",
            "Referer": "https://live.meilizhou.live/",
            "User-Agent": UA,
        },
    )
    with urllib.request.urlopen(req, context=CTX, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def api_search_name(name: str) -> str:
    s = (name or "").strip()
    # 上游搜索历史字段 skey 过长会直接 500，截到安全长度再查
    if len(s) > 40:
        s = s[:40].rstrip(" /,-:：")
    return s or (name or "").strip()


def search_remote(name: str, retries: int = 4) -> list[dict]:
    name = api_search_name(name)
    url = SEARCH_URL + "?key=" + urllib.parse.quote(name)
    last_err = None
    for i in range(retries):
        try:
            payload = http_json(url, {"key": name})
            if int(payload.get("code") or 0) != 200:
                raise RuntimeError(payload.get("msg") or f"upstream {payload.get('code')}")
            out = []
            seen = set()
            for item in payload.get("data") or []:
                img = str(item.get("img") or "").strip()
                if not img or img in seen:
                    continue
                seen.add(img)
                out.append(
                    {
                        "title": str(item.get("title") or "").strip(),
                        "hymnal": str(item.get("auth") or "").strip(),
                        "img": img,
                        "word": str(item.get("word") or "").strip(),
                    }
                )
            return out
        except Exception as e:
            last_err = e
            time.sleep(0.6 * (i + 1))
    raise RuntimeError(str(last_err))


def encode_img_url(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    path = urllib.parse.quote(parts.path, safe="/%")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, parts.query, parts.fragment))


def download_image(url: str, retries: int = 3) -> bytes:
    encoded = encode_img_url(url)
    last_err = None
    for i in range(retries):
        try:
            req = urllib.request.Request(
                encoded,
                headers={
                    "User-Agent": UA,
                    "Referer": "https://live.meilizhou.live/",
                    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
                },
            )
            with urllib.request.urlopen(req, context=CTX, timeout=45) as resp:
                data = resp.read()
            if len(data) < 64:
                raise RuntimeError("图片太小")
            if len(data) > 12 * 1024 * 1024:
                raise RuntimeError("图片过大")
            return data
        except Exception as e:
            last_err = e
            time.sleep(0.5 * (i + 1))
    raise RuntimeError(str(last_err))


def sniff_ext(data: bytes, url: str) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if data[:2] == b"\xff\xd8":
        return ".jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    suffix = Path(urllib.parse.urlsplit(url).path).suffix.lower()
    return suffix if suffix in {".jpg", ".jpeg", ".png", ".webp", ".gif"} else ".img"


def save_image(data: bytes, url: str) -> tuple[str, str, int]:
    digest = hashlib.sha256(data).hexdigest()
    ext = sniff_ext(data, url)
    dest_dir = IMAGE_DIR / digest[:2]
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"{digest}{ext}"
    if not dest.is_file():
        tmp = dest.with_suffix(dest.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(dest)
    rel = dest.relative_to(LIB_DIR).as_posix()
    return rel, digest, len(data)


def upsert_sheet(con: sqlite3.Connection, hit: dict) -> int:
    con.execute(
        """
        INSERT INTO sheets(img_url, title, hymnal, word, download_status)
        VALUES(?,?,?,?, 'pending')
        ON CONFLICT(img_url) DO UPDATE SET
          title=COALESCE(NULLIF(excluded.title, ''), sheets.title),
          hymnal=COALESCE(NULLIF(excluded.hymnal, ''), sheets.hymnal),
          word=COALESCE(NULLIF(excluded.word, ''), sheets.word)
        """,
        (hit["img"], hit["title"], hit["hymnal"], hit["word"] or None),
    )
    row = con.execute("SELECT id FROM sheets WHERE img_url=?", (hit["img"],)).fetchone()
    return int(row["id"])


def download_sheet(con: sqlite3.Connection, sheet_id: int) -> None:
    row = con.execute(
        "SELECT id, img_url, download_status, local_path FROM sheets WHERE id=?",
        (sheet_id,),
    ).fetchone()
    if not row:
        return
    if row["download_status"] == "ok" and row["local_path"]:
        p = LIB_DIR / row["local_path"]
        if p.is_file() and p.stat().st_size >= 64:
            return
    try:
        data = download_image(row["img_url"])
        rel, digest, nbytes = save_image(data, row["img_url"])
        con.execute(
            """
            UPDATE sheets
            SET local_path=?, bytes=?, sha256=?, download_status='ok', download_error=NULL
            WHERE id=?
            """,
            (rel, nbytes, digest, sheet_id),
        )
    except Exception as e:
        con.execute(
            "UPDATE sheets SET download_status='error', download_error=? WHERE id=?",
            (str(e)[:400], sheet_id),
        )


def relink_songs(con: sqlite3.Connection) -> None:
    con.execute("DELETE FROM song_sheets")
    songs = con.execute(
        "SELECT song_id, lang, query_name, clean_name FROM songs"
    ).fetchall()
    qmap = {}
    for r in con.execute("SELECT query_key, status FROM queries"):
        qmap[r["query_key"]] = r["status"]
    sheets_by_q = {}
    for r in con.execute("SELECT query_key, sheet_id FROM query_sheets"):
        sheets_by_q.setdefault(r["query_key"], []).append(int(r["sheet_id"]))

    for s in songs:
        raw_key = query_key(s["query_name"], "raw")
        clean_key = query_key(s["clean_name"], "clean") if s["clean_name"] != s["query_name"] else None
        keys = [raw_key] + ([clean_key] if clean_key else [])
        statuses = [qmap.get(k, "pending") for k in keys]
        sheet_ids = []
        via = []
        for k, label in ((raw_key, "raw"), (clean_key, "clean")):
            if not k:
                continue
            for sid in sheets_by_q.get(k, []):
                if sid not in sheet_ids:
                    sheet_ids.append(sid)
                    via.append(label)
        for sid, label in zip(sheet_ids, via):
            con.execute(
                "INSERT OR IGNORE INTO song_sheets(song_id, sheet_id, via) VALUES(?,?,?)",
                (int(s["song_id"]), sid, label),
            )
        if sheet_ids:
            status = "hit"
        elif any(st == "pending" for st in statuses):
            status = "pending"
        elif any(st == "error" for st in statuses) and not all(st in ("done", "error") for st in statuses):
            status = "error"
        elif any(st == "error" for st in statuses) and not sheet_ids:
            # 全部结束但仍有失败，且没命中
            status = "error" if all(st == "error" for st in statuses) else "miss"
        else:
            status = "miss"
        con.execute(
            "UPDATE songs SET sheet_status=?, sheet_count=? WHERE song_id=?",
            (status, len(sheet_ids), int(s["song_id"])),
        )


def snapshot_progress(con: sqlite3.Connection, extra: dict | None = None) -> dict:
    songs = con.execute("SELECT COUNT(*) FROM songs").fetchone()[0]
    by_status = {
        r["sheet_status"]: r["n"]
        for r in con.execute("SELECT sheet_status, COUNT(*) AS n FROM songs GROUP BY sheet_status")
    }
    q_total = con.execute("SELECT COUNT(*) FROM queries").fetchone()[0]
    q_done = con.execute("SELECT COUNT(*) FROM queries WHERE status='done'").fetchone()[0]
    q_err = con.execute("SELECT COUNT(*) FROM queries WHERE status='error'").fetchone()[0]
    q_pending = con.execute("SELECT COUNT(*) FROM queries WHERE status='pending'").fetchone()[0]
    sheets = con.execute("SELECT COUNT(*) FROM sheets").fetchone()[0]
    sheets_ok = con.execute("SELECT COUNT(*) FROM sheets WHERE download_status='ok'").fetchone()[0]
    sheets_err = con.execute("SELECT COUNT(*) FROM sheets WHERE download_status='error'").fetchone()[0]
    linked = con.execute("SELECT COUNT(DISTINCT song_id) FROM song_sheets").fetchone()[0]
    img_bytes = con.execute("SELECT COALESCE(SUM(bytes),0) FROM sheets WHERE download_status='ok'").fetchone()[0]
    info = {
        "updatedAt": now_ts(),
        "songs": songs,
        "songsHit": by_status.get("hit", 0),
        "songsMiss": by_status.get("miss", 0),
        "songsPending": by_status.get("pending", 0),
        "songsError": by_status.get("error", 0),
        "songsLinked": linked,
        "queries": q_total,
        "queriesDone": q_done,
        "queriesPending": q_pending,
        "queriesError": q_err,
        "sheets": sheets,
        "sheetsDownloaded": sheets_ok,
        "sheetsDownloadError": sheets_err,
        "imageBytes": img_bytes,
        "db": str(SCORES_DB),
    }
    if extra:
        info.update(extra)
    PROGRESS_FILE.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    return info


def process_query(qk: str, search_name: str) -> tuple[str, str, int, str]:
    try:
        hits = search_remote(search_name)
        sheet_ids = []
        with DB_LOCK:
            con = connect()
            try:
                con.execute("DELETE FROM query_sheets WHERE query_key=?", (qk,))
                for i, hit in enumerate(hits):
                    sid = upsert_sheet(con, hit)
                    con.execute(
                        "INSERT OR REPLACE INTO query_sheets(query_key, sheet_id, rank) VALUES(?,?,?)",
                        (qk, sid, i),
                    )
                    sheet_ids.append(sid)
                con.commit()
            finally:
                con.close()
        for sid in sheet_ids:
            _download_one(sid)
        with DB_LOCK:
            con = connect()
            try:
                con.execute(
                    "UPDATE queries SET status='done', hit_count=?, error=NULL, queried_at=? WHERE query_key=?",
                    (len(hits), now_ts(), qk),
                )
                con.commit()
            finally:
                con.close()
        return qk, "done", len(hits), ""
    except Exception as e:
        with DB_LOCK:
            con = connect()
            try:
                con.execute(
                    "UPDATE queries SET status='error', error=?, queried_at=? WHERE query_key=?",
                    (str(e)[:400], now_ts(), qk),
                )
                con.commit()
            finally:
                con.close()
        return qk, "error", 0, str(e)


def fetch_all(workers: int, limit: int | None, retry_errors: bool) -> None:
    con = connect()
    init_db(con)
    if retry_errors:
        con.execute("UPDATE queries SET status='pending', error=NULL WHERE status='error'")
        con.execute("UPDATE songs SET sheet_status='pending' WHERE sheet_status='error'")
        con.execute("UPDATE sheets SET download_status='pending', download_error=NULL WHERE download_status='error'")
        con.commit()
    pending = con.execute(
        "SELECT query_key, search_name, kind FROM queries WHERE status='pending'"
    ).fetchall()
    # 先补下已搜到但未落盘的图
    leftover = [
        int(r["id"])
        for r in con.execute(
            "SELECT id FROM sheets WHERE download_status!='ok' OR local_path IS NULL"
        )
    ]
    con.close()

    if leftover:
        print(f"补下载未完成谱图 {len(leftover)} 张…", flush=True)
        with ThreadPoolExecutor(max_workers=max(2, workers)) as pool:
            futs = []
            for sid in leftover:
                futs.append(pool.submit(_download_one, sid))
            for fut in as_completed(futs):
                fut.result()

    def has_cjk(s: str) -> bool:
        return any("\u4e00" <= ch <= "\u9fff" for ch in s)

    todo = [(r["query_key"], r["search_name"]) for r in pending]
    todo.sort(key=lambda x: (0 if has_cjk(x[1]) else 1, 0 if x[0].startswith("raw|") else 1, len(x[1]), x[1]))
    if limit is not None:
        todo = todo[: max(0, limit)]
    total = len(todo)
    print(f"待查询 {total} 个歌名，并发 {workers}", flush=True)
    done = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futs = [pool.submit(process_query, qk, name) for qk, name in todo]
        for fut in as_completed(futs):
            qk, status, hits, err = fut.result()
            done += 1
            if done % 20 == 0 or done == total or status == "error":
                with DB_LOCK:
                    con = connect()
                    try:
                        if done % 80 == 0 or done == total:
                            relink_songs(con)
                            con.commit()
                        info = snapshot_progress(
                            con,
                            {
                                "phase": "fetch",
                                "batchDone": done,
                                "batchTotal": total,
                                "elapsedSec": round(time.time() - t0, 1),
                            },
                        )
                    finally:
                        con.close()
                rate = done / max(0.001, time.time() - t0)
                eta = (total - done) / max(0.001, rate)
                msg = (
                    f"[{done}/{total}] {status} hits={hits} "
                    f"songsHit={info['songsHit']} downloaded={info['sheetsDownloaded']} "
                    f"eta={int(eta)}s"
                )
                if err:
                    msg += f" err={err[:80]}"
                print(msg, flush=True)

    with DB_LOCK:
        con = connect()
        try:
            relink_songs(con)
            set_meta(con, "fetched_at", str(now_ts()))
            con.commit()
            info = snapshot_progress(con, {"phase": "done", "batchDone": total, "batchTotal": total})
        finally:
            con.close()
    print(json.dumps(info, ensure_ascii=False, indent=2), flush=True)


def _download_one(sheet_id: int) -> None:
    with DB_LOCK:
        con = connect()
        try:
            download_sheet(con, sheet_id)
            con.commit()
        finally:
            con.close()


def print_status() -> None:
    if not SCORES_DB.is_file():
        print("尚未建立 scores.db")
        return
    con = connect()
    init_db(con)
    info = snapshot_progress(con, {"phase": "status"})
    con.close()
    print(json.dumps(info, ensure_ascii=False, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--import-only", action="store_true")
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--retry-errors", action="store_true")
    args = parser.parse_args()

    if args.status:
        print_status()
        return

    copy_source_db()
    con = connect()
    init_db(con)
    imported = import_songs(con)
    snapshot_progress(con, {"phase": "imported", **imported})
    con.close()
    print("导入完成：", json.dumps(imported, ensure_ascii=False), flush=True)
    if args.import_only:
        print_status()
        return
    fetch_all(workers=max(1, args.workers), limit=args.limit, retry_errors=args.retry_errors)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("已中断，可重新运行继续。", flush=True)
        sys.exit(130)
    except Exception:
        traceback.print_exc()
        sys.exit(1)
