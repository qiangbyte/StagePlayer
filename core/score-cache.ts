interface ScoreEntry {
  id: string; title: string; hymnal: string; lyricist: string; singer: string; text: string; img: string;
  score: {kind: string; path?: string | null; url?: string} | null;
  cues: unknown[];
  source: string; category: string; updatedAt: number; local: boolean;
}
// AI 识谱 / 手改后的本地缓存：从歌词库删除后，搜歌谱仍优先出现，可再编辑加入

import { lsGet, lsSet } from './util.js';

const LS_CACHE = 'sp.lyrics.scoreCache';

function loadAll() {
  return (lsGet(LS_CACHE, []) as ScoreEntry[] || []).filter((x) => x && (x.id || x.img || x.title));
}

function saveAll(list: ScoreEntry[]) {
  lsSet(LS_CACHE, list);
}

function genId() {
  return 'sc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function normKey(s?: string) {
  return String(s || '').trim().toLowerCase().replace(/[《》\s]/g, '');
}

/** 写入/更新缓存（按 title+hymnal+img 去重） */
export function upsertScoreCache(entry: Partial<ScoreEntry> & {scorePath?: string}) {
  const title = String(entry.title || '').trim() || '未命名';
  const hymnal = String(entry.hymnal || '').trim();
  const img = String(entry.img || entry.score?.url || '').trim();
  const text = String(entry.text || '').trim();
  if (!text) return null;

  const list = loadAll();
  const hit = list.findIndex((x) =>
    (img && x.img === img)
    || (normKey(x.title) === normKey(title) && normKey(x.hymnal) === normKey(hymnal) && hymnal)
  );
  const row: ScoreEntry = {
    id: hit >= 0 ? list[hit].id : genId(),
    title,
    hymnal,
    lyricist: String(entry.lyricist || '').trim(),
    singer: String(entry.singer || '').trim(),
    text,
    img,
    score: entry.score || (img ? { kind: 'image', path: entry.scorePath || null, url: img } : null),
    cues: Array.isArray(entry.cues) ? entry.cues : [],
    source: entry.source || 'ai',
    category: entry.category || '',
    updatedAt: Date.now(),
    local: true,
  };
  if (hit >= 0) list[hit] = { ...list[hit], ...row };
  else list.unshift(row);
  // 最多保留 200 条
  saveAll(list.slice(0, 200));
  return row;
}

/** 按关键字搜本地缓存（歌名 / 诗本 / 歌词） */
export function searchScoreCache(keyword: string) {
  const q = normKey(keyword);
  if (!q) return loadAll().slice(0, 30);
  return loadAll().filter((x) => {
    const blob = normKey(`${x.title} ${x.hymnal} ${x.text}`);
    return blob.includes(q);
  });
}

export function getScoreCache(id: string) {
  return loadAll().find((x) => x.id === id) || null;
}

export function removeScoreCache(id: string) {
  saveAll(loadAll().filter((x) => x.id !== id));
}

export function listScoreCache() {
  return loadAll();
}
