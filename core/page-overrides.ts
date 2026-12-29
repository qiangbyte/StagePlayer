import type { PageOverlay, Slide } from './render.js';
export type PageOverride = Partial<Omit<PageOverlay, 'text'>> & {
  pageText?: string;
  pdfCorrections?: import('./pdf-corrections.js').Correction[];
  updatedAt?: number;
  title?: string;
  subtitle?: string;
  body?: string;
  ref?: string;
  refFull?: string;
  keep?: boolean;
  [field: string]: unknown;
};

// 导入后单页内容覆盖：不改原始 PPT/PDF，按 path#page / item:id 存叠字与字段修正

import { lsGetCached, lsSet, toast } from './util.js';

const LS_KEY = 'sp.page.overrides';

/** 统一路径键，避免 Windows 大小写/斜杠导致丢覆盖 */
export function normMediaPath(path: string) {
  return String(path || '').replace(/\\/g, '/').toLowerCase();
}

export function mediaPageKey(path: string, pageIndex = 0) {
  return `${normMediaPath(path)}#${Math.max(0, Number(pageIndex) || 0)}`;
}

export function itemOverrideKey(itemId: string | number) {
  return `item:${String(itemId || '')}`;
}

export function getAllOverrides(): Record<string, PageOverride> {
  const v = lsGetCached(LS_KEY, {});
  return v && typeof v === 'object' ? v as Record<string, PageOverride> : {};
}

export function getOverride(key: string) {
  if (!key) return null;
  return getAllOverrides()[key] || null;
}

/** 供缩略图缓存失效：有覆盖则带时间戳 */
export function overrideStamp(key: string) {
  const o = getOverride(key);
  return o?.updatedAt ? String(o.updatedAt) : '0';
}

export function hasPageTextOverride(key: string) {
  const o = getOverride(key);
  return !!(o?.pdfCorrections?.length || (o?.pageText != null && String(o.pageText).length));
}

/**
 * @param {string} key
 * @param {object|null} patch null 表示删除
 */
export function setOverride(key: string, patch: PageOverride | null) {
  if (!key) return null;
  const all = { ...getAllOverrides() };
  if (patch == null) {
    delete all[key];
    lsSet(LS_KEY, all);
    notify(key, null);
    return null;
  }
  const prev = all[key] && typeof all[key] === 'object' ? all[key] : { v: 1 };
  const next: PageOverride = {
    ...prev,
    ...patch,
    v: 1,
    updatedAt: Date.now(),
  };
  // 空正文视为清除叠字（仍可保留其它字段）
  if (next.pageText != null && !String(next.pageText).trim()) {
    delete next.pageText;
  }
  const empty = !next.pdfCorrections?.length && next.pageText == null
    && next.title == null
    && next.subtitle == null
    && next.body == null
    && next.ref == null
    && next.refFull == null;
  if (empty && !next.keep) {
    delete all[key];
    lsSet(LS_KEY, all);
    notify(key, null);
    return null;
  }
  all[key] = next;
  if (!lsSet(LS_KEY, all)) {
    toast('本地存储空间不足，单页编辑未保存', 5000);
    return null;
  }
  notify(key, next);
  return next;
}

export function clearOverride(key: string) {
  return setOverride(key, null);
}

function notify(key: string, override: PageOverride | null) {
  try {
    document.dispatchEvent(new CustomEvent('sp:page-override-changed', {
      detail: { key, override },
    }));
  } catch { /* ignore */ }
}

/** 从 PPT slide 抽出可编辑纯文本 */
export function slideToPageText(slide: Slide) {
  const lines = [];
  for (const tb of slide?.text_boxes || []) {
    for (const l of tb.lines || []) {
      lines.push(String(l?.text ?? ''));
    }
  }
  return lines.join('\n').replace(/\s+$/g, '');
}

/** 覆盖 → 渲染用 overlay 对象 */
export function overlayFromOverride(override: PageOverride | null): PageOverlay | null {
  if (!override || override.pdfCorrections?.length || override.pageText == null) return null;
  const text = String(override.pageText);
  if (!text.trim()) return null;
  const bgStyle = override.bgStyle || (override.cover === false ? 'none' : 'dim');
  const full = bgStyle === 'solid';
  const rawScale = Number(override.fontScale);
  const fontScale = Number.isFinite(rawScale) ? Math.max(0.6, Math.min(2.0, rawScale)) : 1.0;
  return {
    text,
    cover: bgStyle !== 'none',
    bgStyle, // 'dim' | 'solid' | 'none'
    fontScale,
    x: Number.isFinite(+override.x!) ? +override.x! : (full ? 0 : 5),
    y: Number.isFinite(+override.y!) ? +override.y! : (full ? 0 : 18),
    w: Number.isFinite(+override.w!) ? +override.w! : (full ? 100 : 90),
    h: Number.isFinite(+override.h!) ? +override.h! : (full ? 100 : 64),
    color: override.color || '#ffffff',
    align: override.align || 'center',
  };
}

/** 按字数/行数估算舒适基准字号（相对叠字框高度 cqh），再乘用户 fontScale */
function calcOverlayFontCqh(text: string, fontScale = 1, isSolid = false) {
  const rows = String(text || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  const lineN = Math.max(1, rows.length);
  const maxLen = rows.reduce((m, r) => Math.max(m, r.trim().length), 0);
  const total = rows.reduce((s, r) => s + r.trim().length, 0);
  let base = 15;
  if (total <= 12 && lineN <= 2 && maxLen <= 10) base = 24;
  else if (total <= 28 && lineN <= 3 && maxLen <= 14) base = 19;
  else if (total <= 60 && lineN <= 4 && maxLen <= 20) base = 15;
  else if (total <= 110 && lineN <= 6) base = 11.5;
  else base = 9;
  if (isSolid) base *= 0.78; // 全屏黑底容器高度更大，系数略收以保持大屏比例一致
  const scale = Number.isFinite(+fontScale) ? Math.max(0.6, Math.min(2.0, +fontScale)) : 1.0;
  return Math.max(6, Math.min(38, +(base * scale).toFixed(2)));
}

/** 构造统一叠字层 DOM（PPT / PDF / 投屏 / 编辑器预览共用） */
export function buildTextOverlayEl(overlay: PageOverlay) {
  const bgStyle = overlay.bgStyle || (overlay.cover === false ? 'none' : 'dim');
  const layer = document.createElement('div');
  layer.className = 'page-text-overlay'
    + (bgStyle === 'dim' ? ' is-cover' : bgStyle === 'solid' ? ' is-solid' : ' is-plain');
  layer.style.left = `${overlay.x ?? (bgStyle === 'solid' ? 0 : 5)}%`;
  layer.style.top = `${overlay.y ?? (bgStyle === 'solid' ? 0 : 18)}%`;
  layer.style.width = `${overlay.w ?? (bgStyle === 'solid' ? 100 : 90)}%`;
  layer.style.height = `${overlay.h ?? (bgStyle === 'solid' ? 100 : 64)}%`;
  layer.style.color = overlay.color || '#ffffff';
  layer.style.textAlign = overlay.align || 'center';
  const cqh = calcOverlayFontCqh(overlay.text, overlay.fontScale ?? 1, bgStyle === 'solid');
  const inner = document.createElement('div');
  inner.className = 'page-text-overlay-inner';
  inner.style.setProperty('--ov-fs', `${cqh}cqh`);
  inner.textContent = overlay.text;
  layer.appendChild(inner);
  return layer;
}

/** PPT：把覆盖叠到 slide 上（浅拷贝，不改缓存原文） */
export function applySlideOverride(slide: Slide, path: string, pageIndex: number) {
  if (!slide) return slide;
  const ov = overlayFromOverride(getOverride(mediaPageKey(path, pageIndex)));
  if (!ov) return slide;
  return { ...slide, overlay: ov };
}

/** 挂到任意相对定位容器上的叠字层 */
export function mountTextOverlay(container: HTMLElement | null, overlay: PageOverlay | null) {
  if (!container) return null;
  container.querySelectorAll(':scope > .page-text-overlay').forEach((n) => n.remove());
  if (!overlay?.text) return null;
  const cs = getComputedStyle(container);
  if (cs.position === 'static') container.style.position = 'relative';
  const layer = buildTextOverlayEl(overlay);
  container.appendChild(layer);
  return layer;
}

export function applyOverlayToContainer(container: HTMLElement | null, path: string, pageIndex: number) {
  const ov = overlayFromOverride(getOverride(mediaPageKey(path, pageIndex)));
  if (!ov) {
    container?.querySelectorAll(':scope > .page-text-overlay').forEach((n) => n.remove());
    return null;
  }
  return mountTextOverlay(container, ov);
}
