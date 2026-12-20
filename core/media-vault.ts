// 把外部拖入 / 导入的文件复制进应用数据目录，避免源文件被误删后播不了

import { invoke, toast, fileName } from './util.js';
import { runImport } from './import-progress.js';

/**
 * 确保文件在应用素材库里；已在库中则原样返回。
 * kind: audio | video | ppt | pdf | image | lyrics | other
 */
export async function ensureLocalMedia(path: string, kind: string | null | undefined = 'other') {
  const p = String(path || '').trim();
  if (!p) return p;
  const safeKind = String(kind || 'other').trim() || 'other';
  return invoke('import_media', { path: p, kind: safeKind });
}

/** 批量复制；失败的跳过并提示，返回成功后的本地路径列表 */
export async function ensureLocalMediaMany(paths: string[], kind = 'other', { quiet, progress }: {quiet?: boolean; progress?: import('./import-progress.js').Progress} = {}): Promise<string[]> {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return [];
  if (!quiet && !progress) {
    const name = ({ audio:'音频', video:'视频', ppt:'文稿', pdf:'PDF' } as Record<string, string>)[kind] || '素材';
    return await runImport('正在导入'+name, list, p => ensureLocalMediaMany(list, kind, {progress:p})) || [];
  }
  const out = [];
  for (const [index,p] of list.entries()) {
    progress?.file(index,'正在复制到素材库…');
    try {
      out.push(await ensureLocalMedia(p, kind));
    } catch (err) {
      toast(`复制失败：${fileName(p)}（${(err as Error)?.message || err}）`, 6000);
    }
  }
  return out;
}

function collectStringsFromValue(val: unknown, out: Set<string>) {
  if (typeof val === 'string') {
    if (val.includes('\\') || val.includes('/')) out.add(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const x of val) collectStringsFromValue(x, out);
    return;
  }
  if (val && typeof val === 'object') {
    for (const v of Object.values(val)) collectStringsFromValue(v, out);
  }
}

/** 扫描所有 sp.* 存储数据，提取被引用的本地媒体路径（防止误删任何模块或节目单还在用的文件） */
export function collectReferencedMediaPaths() {
  const refs = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('sp.') || k.startsWith('sp.__')) continue;
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        collectStringsFromValue(JSON.parse(raw), refs);
      } catch {
        if (raw.includes('\\') || raw.includes('/')) refs.add(raw);
      }
    }
  } catch { /* ignore */ }
  return [...refs];
}

export async function getMediaLibraryStats() {
  return invoke('media_library_stats', { keepPaths: collectReferencedMediaPaths() });
}

export async function cleanupMediaLibrary() {
  return invoke('media_library_cleanup', { keepPaths: collectReferencedMediaPaths() });
}
