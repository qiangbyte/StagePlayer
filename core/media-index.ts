interface MediaMeta {
  path: string; exists?: boolean; duration?: number; size?: number;
  mtimeMs?: number; hash?: string; updatedAt: number;
}
// 媒体索引库（基础层）：按 path 记录 hash/时长/存在性，减轻巨型 localStorage 快照压力
// 现阶段：内存 + 独立 store 键 sp.mediaIndex.v1；后续可迁 SQLite

import { invoke, lsGet, lsSet } from './util.js';
import { emitBus } from './sp-bus.js';

const LS_KEY = 'sp.mediaIndex.v1';
const MAX_ENTRIES = 4000;

/** @type {Map<string, { path: string, exists?: boolean, duration?: number, size?: number, mtimeMs?: number, hash?: string, updatedAt: number }>} */
const index = new Map<string, MediaMeta>();
let dirty = false;
let saveTimer = 0;

function norm(p: string) {
  return String(p || '').trim().replace(/\//g, '\\').toLowerCase();
}

function load() {
  const raw = lsGet(LS_KEY, null) as {entries: MediaMeta[]} | null;
  if (!raw || typeof raw !== 'object') return;
  const entries = Array.isArray(raw.entries) ? raw.entries : [];
  for (const e of entries) {
    if (!e?.path) continue;
    index.set(norm(e.path), { ...e, path: e.path, updatedAt: e.updatedAt || Date.now() });
  }
}

function scheduleSave() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 1200);
}

export function flushMediaIndex() {
  return flush();
}

function flush() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!dirty) return true;
  // LRU：按 updatedAt 裁剪
  const all = [...index.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const kept = all.slice(0, MAX_ENTRIES);
  index.clear();
  for (const e of kept) index.set(norm(e.path), e);
  lsSet(LS_KEY, { version: 1, savedAt: Date.now(), entries: kept });
  dirty = false;
  emitBus('sp:media-index-saved', { count: kept.length });
  return true;
}

export function getMediaMeta(path: string) {
  if (!path) return null;
  return index.get(norm(path)) || null;
}

export function upsertMediaMeta(path: string, patch: Partial<MediaMeta> = {}) {
  if (!path) return null;
  const key = norm(path);
  const prev = index.get(key) || { path };
  const next = {
    ...prev,
    ...patch,
    path: prev.path || path,
    updatedAt: Date.now(),
  };
  index.set(key, next);
  scheduleSave();
  return next;
}

/** 批量探测存在性（走 Rust existing_files） */
export async function refreshMediaExists(paths: string[]) {
  const list = [...new Set((paths || []).map((p) => String(p || '').trim()).filter(Boolean))];
  if (!list.length) return [];
  let ok = [];
  try {
    ok = await invoke('existing_files', { paths: list }) || [];
  } catch {
    return [];
  }
  const okSet = new Set(ok.map((p) => norm(p)));
  for (const p of list) {
    upsertMediaMeta(p, { exists: okSet.has(norm(p)) });
  }
  return ok;
}

export function listMissing(paths: string[]) {
  return (paths || []).filter((p) => {
    const m = getMediaMeta(p);
    return m && m.exists === false;
  });
}

export function initMediaIndex() {
  load();
  window.addEventListener('beforeunload', () => {
    try { flush(); } catch { /* ignore */ }
  });
}
