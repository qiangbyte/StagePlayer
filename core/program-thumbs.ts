import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'TYPE_META' | 'curEvent' | 'syncCueCountdowns' | 'syncItemRemain' | 'viewMode'>;
interface Controls {
}
import { upsertMediaMeta } from './media-index.js';
// 节目单 · 网格缩略图（图片/视频/PPT/PDF/空白页/经文），限并发 + LRU 缓存

import { esc, convertFileSrc, invoke } from './util.js';
import { mountSlidePreview } from './ppt.js';
import { on } from './sp-bus.js';
import { renderPdfThumbnail } from './pdf.js';
import { mountBlankPreview } from './blank-page.js';
import { mountBiblePreview } from './bible-page.js';
import { mountLyricsPreview } from './lyrics-show-render.js';
import { mediaPageKey, overrideStamp, applyOverlayToContainer } from './page-overrides.js';

const $ = <K extends string>(id: K) => document.getElementById(id) as
  K extends keyof Controls ? Controls[K] : HTMLElement;

let thumbToken = 0;
let lyricsStyleRev = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('sp:lshow-style-change', () => { lyricsStyleRev += 1; });
}
/** 节目缩略图缓存（LRU），避免切换/重绘时重复解码 */
const thumbCache = new Map<string, Node | string>();
/** 轻量 PDF 缩略图 JPEG dataURL 缓存（供 Pad 远控复用，不随 64 条 DOM 缓存淘汰） */
const pdfThumbDataCache = new Map<string, string>();
const PDF_THUMB_DATA_MAX = 260;
const THUMB_CONCURRENCY = 2; // 2 路并发：兼顾速度与内存

function rememberPdfThumbData(path: string, pageIndex: number, url: string) {
  const key = `${path}#${pageIndex}#${overrideStamp(mediaPageKey(path,pageIndex))}`;
  if (pdfThumbDataCache.has(key)) pdfThumbDataCache.delete(key);
  pdfThumbDataCache.set(key, url);
  while (pdfThumbDataCache.size > PDF_THUMB_DATA_MAX) {
    pdfThumbDataCache.delete(pdfThumbDataCache.keys().next().value!);
  }
}

export function getCachedPdfThumb(path: string, pageIndex = 0): string {
  return pdfThumbDataCache.get(`${path}#${pageIndex || 0}#${overrideStamp(mediaPageKey(path,pageIndex))}`) || '';
}

export function clearPdfThumbCache(path: string) {
  if (!path) return;
  const prefix = `${path}#`;
  for (const key of [...pdfThumbDataCache.keys()]) {
    if (key.startsWith(prefix)) pdfThumbDataCache.delete(key);
  }
  const thumbPrefix = `pdf|${path}|`;
  for (const key of [...thumbCache.keys()]) {
    if (key.startsWith(thumbPrefix)) thumbCache.delete(key);
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('sp:replace-media-doc', (e) => {
    const d = e.detail;
    if (d?.oldPath) clearPdfThumbCache(d.oldPath);
    if (d?.newPath && d.newPath !== d.oldPath) clearPdfThumbCache(d.newPath);
  });
}
on('sp:ppt-rasters-ready', path => {
  const prefix = `ppt|${path}|`;
  for (const key of thumbCache.keys()) if (key.startsWith(prefix)) thumbCache.delete(key);
  if (!viewMode || viewMode() !== 'grid') return;
  let changed = false;
  for (const el of document.querySelectorAll<HTMLElement>('#pg-items .pg-thumb')) {
    if (!el.dataset.thumbKey?.startsWith(prefix)) continue;
    delete el.dataset.thumbKey;
    changed = true;
  }
  if (changed) void fillItemThumbs();
});

/** 作废进行中的缩略图任务（列表清空/切换视图时） */
export function cancelThumbs() {
  thumbToken++;
  thumbObserver?.disconnect();
  thumbObserver = null;
}

// 由 program.js 注入的宿主回调（避免与 program.js 循环引用）
let TYPE_META: Bindings['TYPE_META'],
  curEvent: Bindings['curEvent'],
  syncCueCountdowns: Bindings['syncCueCountdowns'],
  syncItemRemain: Bindings['syncItemRemain'],
  viewMode: Bindings['viewMode'];

export function bindThumbsHost(h: Bindings) {
  ({ TYPE_META, curEvent, syncCueCountdowns, syncItemRemain, viewMode } = h);
}

// 预览须反映正文后半段的修改，又不能把整首歌词写进每张卡片的 data 属性。
function textStamp(text = '') {
  if (!text || text.length <= 80) return text;
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length}:${hash >>> 0}`;
}

export function thumbCacheKey(item: Item) {
  if (item.type === 'blank') {
    return [
      'blank', item.id, item.blankKind, item.title, item.subtitle,
      textStamp(item.body), item.accent, item.bgPreset, item.bgImage || '',
    ].join('|');
  }
  if (item.type === 'bible') {
    return [
      'bible', item.id, item.ref, textStamp(item.body),
      item.theme || '', item.accent || '',
      item.pageIndex, item.pageTotal,
    ].join('|');
  }
  if (item.type === 'lyrics') {
    const bg = item.bg || {};
    return [
      'lyrics', item.id, item.songId || '', item.sectionIndex ?? '', item.name || '',
      textStamp(item.text), JSON.stringify(item.lyricTheme),
      item.fontScale ?? `g:${lyricsStyleRev}`, item.coverScale ?? '',
      bg.mode || '', bg.color || '', bg.image || '', bg.video || '', bg.dim ?? '',
    ].join('|');
  }
  if (item.type === 'audio') {
    return [
      'audio', item.id, item.path || '', item.name || '',
      (item.note || '').slice(0, 40),
      item.startAt ?? '', item.fadeIn ?? '', item.fadeOut ?? '',
      item.loop || '', item.vocalCancel ? 1 : 0, item.volume ?? '',
    ].join('|');
  }
  if (item.type === 'ppt' || item.type === 'pdf') {
    const stamp = overrideStamp(mediaPageKey(item.path, item.page ?? 0));
    return `${item.type}|${item.path}|${item.page ?? 0}|ov:${stamp}`;
  }
  return `${item.type}|${item.path}|${item.page ?? 0}`;
}

function touchThumb(key: string): Node | string | undefined {
  if (!thumbCache.has(key)) return undefined;
  const val = thumbCache.get(key)!;
  thumbCache.delete(key);
  thumbCache.set(key, val);
  return val;
}

function rememberThumb(key: string, value: Node | string) {
  if (thumbCache.has(key)) thumbCache.delete(key);
  thumbCache.set(key, value);
  while (thumbCache.size > 64) {
    thumbCache.delete(thumbCache.keys().next().value!);
  }
}

async function captureVideoThumb(path: string) {
  const key = `video|${path}|0`;
  const hit = touchThumb(key);
  if (hit) return hit as string;
  // 系统缩略图（Rust 侧，不在 WebView 里加载视频）；无系统解码器时回退截帧
  const url = await invoke('make_video_thumb', { path }).catch(() => null)
    || await captureVideoFrame(path);
  if (url) rememberThumb(key, url);
  return url || null;
}

/** 回退：用 <video> 加载并截取开头一帧 */
function captureVideoFrame(path: string) {
  return new Promise<string | null>((resolve) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = convertFileSrc(path);
    let settled = false;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      try { v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
      v.remove();
      resolve(url || null);
    };
    const timer = setTimeout(() => finish(null), 4000);
    v.addEventListener('seeked', () => {
      try {
        const w = 320;
        const h = 180;
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        let url: string | null = null;
        try {
          c.getContext('2d')!.drawImage(v, 0, 0, w, h);
          url = c.toDataURL('image/jpeg', 0.72);
        } finally {
          c.width = c.height = 0;
        }
        clearTimeout(timer);
        finish(url);
      } catch {
        clearTimeout(timer);
        finish(null);
      }
    }, { once: true });
    v.addEventListener('loadeddata', () => {
      if (Number.isFinite(v.duration) && v.duration > 0) upsertMediaMeta(path, { duration: v.duration });
      try { v.currentTime = Math.min(0.25, (v.duration || 1) * 0.05); } catch {
        clearTimeout(timer);
        finish(null);
      }
    }, { once: true });
    v.addEventListener('error', () => {
      clearTimeout(timer);
      finish(null);
    }, { once: true });
  });
}

let thumbObserver: IntersectionObserver | null = null;
let thumbScrollBound = false;

function thumbNearView(el: HTMLElement) {
  const row = el.closest('.pg-item');
  if (row?.classList.contains('pg-filtered-out')) return false;
  const rect = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  return rect.bottom > -240 && rect.top < vh + 240 && rect.right > 0 && rect.left < vw;
}

async function mountVisibleThumbs(token: number, thumbs: HTMLElement[]) {
  const byId = new Map((curEvent()?.items || []).map((i) => [i.id, i]));
  let cursor = 0;
  const worker = async () => {
    while (cursor < thumbs.length) {
      if (token !== thumbToken || viewMode() !== 'grid') return;
      const el = thumbs[cursor++];
      const row = el.closest<HTMLElement>('.pg-item');
      const id = row?.dataset.id;
      const item = byId.get(id);
      if (!item || thumbReady(el, item)) continue;
      try {
        await mountItemThumb(el, item, () => token === thumbToken && viewMode() === 'grid');
      } catch {
        if (token !== thumbToken) return;
        restoreThumbFallback(el, item);
      }
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
  };
  const n = Math.min(THUMB_CONCURRENCY, thumbs.length || 1);
  await Promise.all(Array.from({ length: n }, () => worker()));
}

export async function fillItemThumbs() {
  const token = ++thumbToken;
  const box = $('pg-items');
  if (!box || viewMode() !== 'grid') return;
  if (!thumbScrollBound) {
    thumbScrollBound = true;
    const refill = () => {
      if (viewMode() !== 'grid') return;
      const host = $('pg-items');
      if (!host) return;
      const near = [...host.querySelectorAll<HTMLElement>('.pg-thumb')].filter(thumbNearView);
      if (near.length) void mountVisibleThumbs(thumbToken, near);
    };
    box.addEventListener('scroll', refill, { passive: true });
    window.addEventListener('scroll', refill, { passive: true });
  }
  thumbObserver?.disconnect();
  const thumbs = [...box.querySelectorAll<HTMLElement>('.pg-thumb')];
  thumbObserver = new IntersectionObserver((entries) => {
    if (token !== thumbToken || viewMode() !== 'grid') return;
    const visible = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target as HTMLElement);
    if (visible.length) void mountVisibleThumbs(token, visible);
  }, { root: null, rootMargin: '240px 0px' });
  for (const el of thumbs) thumbObserver.observe(el);
  await mountVisibleThumbs(token, thumbs.filter(thumbNearView));
  if (token === thumbToken) {
    syncItemRemain();
    syncCueCountdowns();
  }
}

function restoreThumbFallback(el: HTMLElement, item: Item) {
  preserveThumbChrome(el, () => {
    el.innerHTML = `<span class="pg-thumb-ph">${TYPE_META[item.type!]?.icon || '▪'}</span>`;
  });
}

/** 填充预览时保留角标与悬停操作条 */
function preserveThumbChrome(el: HTMLElement, fillFn: () => void) {
  const keep = el.querySelectorAll<HTMLElement>('.pg-corner-num, .pg-corner-tag, .pg-hover-bar, .pg-remain, .pg-cue');
  try {
    fillFn();
  } finally {
    for (const node of keep) el.appendChild(node);
  }
}

function putThumbImage(el: HTMLElement, url: string, alt = '') {
  preserveThumbChrome(el, () => {
    el.innerHTML = '';
    const img = document.createElement('img');
    img.className = 'pg-thumb-img';
    img.src = url;
    img.draggable = false;
    img.alt = alt;
    el.appendChild(img);
  });
}

async function captureImageThumb(path: string) {
  const key = `image|${path}|0`;
  const hit = touchThumb(key);
  if (hit) return hit as string;
  try {
    // 由 Rust 原生生成小图 dataURL，避免渲染进程解码原图 OOM
    const url = await invoke('make_image_thumb', { path });
    if (url) rememberThumb(key, url);
    return url || null;
  } catch {
    return null;
  }
}

/** 该格子已画好当前版本的缩略图（复用行无需重画） */
function thumbReady(el: HTMLElement, item: Item) {
  return el.dataset.thumbKey === thumbCacheKey(item)
    && !!el.querySelector<HTMLElement>('.pg-thumb-img, .slide-canvas, .pg-blank-thumb, .pg-bible-thumb, .pg-lyrics-thumb, .pg-audio-thumb, .pg-thumb-audio');
}

function fmtAudioHms(sec: number) {
  const t = Math.max(0, Math.floor(+sec || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function audioCueBadge(item: Item) {
  const bits = [];
  const startAt = Math.max(0, Number(item?.startAt) || 0);
  const fadeIn = Math.max(0, Number(item?.fadeIn) || 0);
  const fadeOut = Math.max(0, Number(item?.fadeOut) || 0);
  if (startAt > 0) {
    const m = Math.floor(startAt / 60);
    const s = Math.floor(startAt % 60);
    bits.push(`${m}:${String(s).padStart(2, '0')}起`);
  }
  if (fadeIn > 0) bits.push(`渐起${fadeIn}s`);
  if (fadeOut > 0) bits.push(`渐弱${fadeOut}s`);
  if (item?.volume != null && Number.isFinite(+item.volume)) {
    bits.push(`音量${Math.round(+item.volume * 100)}%`);
  }
  return bits.join(' · ');
}

/** 与音乐模块卡片同款：蓝底 + 歌名 + 时长 / 备注 / 起播信息 */
function mountAudioPreview(el: HTMLElement, item: Item) {
  if (!el || !item) return false;
  const title = String(item.name || '').trim()
    || String(item.path || '').split(/[/\\]/).pop()?.replace(/\.[^.]+$/, '')
    || '音频';
  const note = String(item.note || '').trim();
  const cue = audioCueBadge(item);
  const vocal = !!item.vocalCancel;
  const loop = item.loop === 'one' || item.loop === true ? 'one'
    : item.loop === 'stop' ? 'stop' : '';
  const vol = item.volume != null && Number.isFinite(+item.volume)
    ? `🔊 ${Math.round(+item.volume * 100)}%`
    : '🔊 默认';

  const stage = document.createElement('div');
  stage.className = `pg-audio-thumb${loop === 'one' ? ' loop-one' : ''}${loop === 'stop' ? ' loop-stop' : ''}${vocal ? ' vocal-on' : ''}`;
  stage.innerHTML = `
    <div class="pg-audio-thumb-body">
      <span class="pg-audio-thumb-vol">${esc(vol)}</span>
      <div class="pg-audio-thumb-name">${esc(title)}</div>
      ${note ? `<div class="pg-audio-thumb-note">${esc(note)}</div>` : ''}
      ${cue ? `<div class="pg-audio-thumb-cue">${esc(cue)}</div>` : ''}
      ${vocal ? '<div class="pg-audio-thumb-badge">仅伴奏</div>' : ''}
      ${loop === 'stop' ? '<div class="pg-audio-thumb-badge is-stop">播完即停</div>' : ''}
      ${loop === 'one' ? '<div class="pg-audio-thumb-badge is-loop">单曲循环</div>' : ''}
    </div>
    <div class="pg-audio-thumb-foot">
      <span class="pg-audio-thumb-dur mono" data-audio-dur>--</span>
    </div>`;
  preserveThumbChrome(el, () => el.replaceChildren(stage));

  // 异步补时长（与音乐模块一致）
  if (item.path) {
    const durEl = stage.querySelector<HTMLElement>('[data-audio-dur]');
    const a = new Audio();
    a.preload = 'metadata';
    a.src = convertFileSrc(item.path);
    const done = () => {
      try {
        const d = a.duration;
        if (Number.isFinite(d) && d > 0) {
          upsertMediaMeta(item.path, { duration: d });
          if (durEl) durEl.textContent = fmtAudioHms(d);
        }
      } catch { /* ignore */ }
      try { a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
    };
    a.addEventListener('loadedmetadata', done, { once: true });
    a.addEventListener('error', () => {
      try { a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
    }, { once: true });
  }
  return true;
}

/** 预选区独立于网格渲染队列，列表模式也能使用静态预览。 */
export async function mountStandbyThumb(el: HTMLElement, item: Item) {
  await mountItemThumb(el, item, () => el.isConnected);
  return thumbReady(el, item);
}

async function mountItemThumb(el: HTMLElement, item: Item, isCurrent: () => boolean) {
  if (!el || !item || !isCurrent()) return;
  if (thumbReady(el, item)) return;
  const key = thumbCacheKey(item);

  if (item.type === 'image') {
    let url = touchThumb(key) as string | null | undefined;
    if (!url) url = await captureImageThumb(item.path);
    if (!isCurrent()) return;
    if (url) {
      putThumbImage(el, url, item.name || '');
      el.dataset.thumbKey = key;
      return;
    }
    restoreThumbFallback(el, item);
    return;
  }
  if (item.type === 'video') {
    let url = touchThumb(key) as string | null | undefined;
    if (!url) url = await captureVideoThumb(item.path);
    if (!isCurrent()) return;
    if (url) {
      putThumbImage(el, url, item.name || '');
      el.dataset.thumbKey = key;
      return;
    }
    restoreThumbFallback(el, item);
    return;
  }
  if (item.type === 'blank') {
    const cached = touchThumb(key) as Node | undefined;
    if (cached?.nodeType === 1) {
      preserveThumbChrome(el, () => {
        el.innerHTML = '';
        el.appendChild(cached.cloneNode(true));
      });
      el.dataset.thumbKey = key;
      return;
    }
    mountBlankPreview(el, item);
    const stage = el.querySelector<HTMLElement>('.pg-blank-thumb');
    if (stage) rememberThumb(key, stage.cloneNode(true));
    el.dataset.thumbKey = key;
    return;
  }
  if (item.type === 'bible') {
    const cached = touchThumb(key) as Node | undefined;
    if (cached?.nodeType === 1) {
      preserveThumbChrome(el, () => {
        el.innerHTML = '';
        el.appendChild(cached.cloneNode(true));
      });
      el.dataset.thumbKey = key;
      return;
    }
    mountBiblePreview(el, item);
    const stage = el.querySelector<HTMLElement>('.pg-bible-thumb');
    if (stage) rememberThumb(key, stage.cloneNode(true));
    el.dataset.thumbKey = key;
    return;
  }
  if (item.type === 'lyrics') {
    const cached = touchThumb(key) as Node | undefined;
    if (cached?.nodeType === 1) {
      preserveThumbChrome(el, () => {
        el.innerHTML = '';
        el.appendChild(cached.cloneNode(true));
      });
      el.dataset.thumbKey = key;
      return;
    }
    mountLyricsPreview(el, item);
    const stage = el.querySelector<HTMLElement>('.pg-lyrics-thumb');
    if (stage) rememberThumb(key, stage.cloneNode(true));
    el.dataset.thumbKey = key;
    return;
  }
  // PPT：缓存克隆的 slide-canvas，避免每次重解析/重渲
  if (item.type === 'ppt') {
    const cached = touchThumb(key) as Node | undefined;
    if (cached?.nodeType === 1) {
      preserveThumbChrome(el, () => {
        el.innerHTML = '';
        const node = cached.cloneNode(true) as HTMLElement;
        node.style.width = '100%';
        node.style.height = '100%';
        node.style.aspectRatio = 'auto';
        el.appendChild(node);
      });
      el.dataset.thumbKey = key;
      return;
    }
    const ok = await mountSlidePreview(el, item.path, item.page ?? 0);
    if (!isCurrent()) return;
    const canvas = el.querySelector<HTMLElement>('.slide-canvas');
    if (!ok || !canvas) {
      restoreThumbFallback(el, item);
      return;
    }
    rememberThumb(key, canvas.cloneNode(true));
    el.dataset.thumbKey = key;
    return;
  }
  if (item.type === 'pdf') {
    let url = touchThumb(key) as string | null | undefined;
    if (!url) {
      const canvas = await renderPdfThumbnail(item.path, item.page ?? 0, undefined, 'card');
      if (!canvas) {
        if (isCurrent()) restoreThumbFallback(el, item);
        return;
      }
      try {
        if (!isCurrent()) return;
        url = canvas.toDataURL('image/jpeg', 0.9);
      } finally {
        canvas.width = canvas.height = 0;
      }
      rememberThumb(key, url);
      rememberPdfThumbData(item.path, item.page ?? 0, url);
    }
    if (!isCurrent()) return;
    preserveThumbChrome(el, () => {
      el.innerHTML = '';
      const wrap = document.createElement('div');
      wrap.className = 'pg-page-stage';
      const img = document.createElement('img');
      img.className = 'pg-thumb-img';
      img.src = url;
      img.draggable = false;
      img.alt = item.name || '';
      wrap.appendChild(img);
      el.appendChild(wrap);
      applyOverlayToContainer(wrap, item.path, item.page ?? 0);
    });
    el.dataset.thumbKey = key;
    return;
  }
  if (item.type === 'audio') {
    const cached = touchThumb(key) as Node | undefined;
    if (cached?.nodeType === 1) {
      preserveThumbChrome(el, () => {
        el.innerHTML = '';
        el.appendChild(cached.cloneNode(true));
      });
      el.dataset.thumbKey = key;
      // 克隆后时长可能还是 --，再探一次
      const durEl = el.querySelector<HTMLElement>('[data-audio-dur]');
      if (durEl && (!durEl.textContent || durEl.textContent === '--') && item.path) {
        const a = new Audio();
        a.preload = 'metadata';
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearTimeout(timer);
          try { a.removeAttribute('src'); a.load(); } catch { /* ignore */ }
        };
        const timer = setTimeout(cleanup, 6000);
        a.addEventListener('loadedmetadata', () => {
          try {
            if (Number.isFinite(a.duration) && a.duration > 0) {
              upsertMediaMeta(item.path, { duration: a.duration });
              durEl.textContent = fmtAudioHms(a.duration);
            }
          } catch { /* ignore */ }
          cleanup();
        }, { once: true });
        a.addEventListener('error', cleanup, { once: true });
        a.src = convertFileSrc(item.path);
      }
      return;
    }
    mountAudioPreview(el, item);
    const stage = el.querySelector<HTMLElement>('.pg-audio-thumb');
    // 不缓存带 live Audio 的节点；只缓存结构，时长下次再探
    if (stage) rememberThumb(key, stage.cloneNode(true));
    el.dataset.thumbKey = key;
    return;
  }

  // fallback
  const meta = TYPE_META[item.type!] || { icon: '♪', label: '音乐', color: '#3dd55f' };
  preserveThumbChrome(el, () => {
    el.innerHTML = `<div class="pg-thumb-audio" style="--c:${meta.color}"><span>${meta.icon}</span><em>${esc(meta.label)}</em></div>`;
  });
  el.dataset.thumbKey = key;
}
