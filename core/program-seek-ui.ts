import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'getActiveItemId' | 'syncAudioBar' | 'syncCardLivePreview' | '$' | 'fmtClock'>;
// 节目单进度条：顶栏 + 卡片 seek，DOM 事件与媒体控制逻辑同文件。

import { getAudioSnapshot, seekAudio } from './audio.js';
import { getLiveVideoProgress, sendVideoControl, isOutputFrozen } from './output-main.js';
import { toast } from './util.js';

let seekingMedia = false;
let activeSeek: HTMLInputElement | null = null;
let seekReleaseTimer = 0;
let lastScrubEmitAt = 0;
let scrubTargetSec = 0;
let lastFrozenSeekToastAt = 0;

let h: Omit<Bindings, '$' | 'curEvent' | 'save'> & {
  $(id: string): HTMLElement | null;
  curEvent(): Show | null | undefined;
} = {
  $: (id) => document.getElementById(id),
  curEvent: () => null,
  getActiveItemId: () => null,
  syncAudioBar: () => {},
  syncCardLivePreview: () => {},
  fmtClock: fmtClockLocal,
};

export function fmtClock(sec: number) {
  return fmtClockLocal(sec);
}

function fmtClockLocal(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function bindSeekHost(host: Bindings) {
  h = { ...h, ...host };
  if (!host?.fmtClock) h.fmtClock = fmtClockLocal;
}

export function isSeekingMedia() {
  return seekingMedia;
}

export function getScrubTargetSec() {
  return scrubTargetSec;
}

export function bindProgramSeek(seek: HTMLInputElement, { onStart, onInput, onFinish }: {onStart: typeof beginMediaSeek; onInput: typeof scrubMediaSeek; onFinish: typeof finishMediaSeek}) {
  if (!seek) return;
  seek.addEventListener('pointerdown', (e) => onStart(seek, e));
  seek.addEventListener('pointerup', () => onFinish(seek));
  seek.addEventListener('pointercancel', () => onFinish(seek));
  seek.addEventListener('input', () => onInput(seek));
  seek.addEventListener('change', () => onFinish(seek));
}

/** 当前激活条目的音频/视频进度（同源时钟） */
export function getActiveMediaProgress(): {kind: "audio" | "video"; path: string; pos: number; duration: number; playing: boolean} | null {
  const item = h.curEvent()?.items.find((i) => i.id === h.getActiveItemId());
  if (!item) return null;
  if (item.type === 'audio') {
    const snap = getAudioSnapshot();
    if (!(snap.path && snap.path === item.path && snap.duration > 0)) {
      return { kind: 'audio', path: item.path, pos: 0, duration: 0, playing: false };
    }
    return {
      kind: 'audio',
      path: item.path,
      pos: snap.pos || 0,
      duration: snap.duration || 0,
      playing: !!snap.playing,
    };
  }
  if (item.type === 'video') {
    const live = getLiveVideoProgress();
    if (!(live && live.path === item.path && live.d > 0)) {
      return { kind: 'video', path: item.path, pos: 0, duration: 0, playing: false };
    }
    return {
      kind: 'video',
      path: item.path,
      pos: live.t || 0,
      duration: live.d || 0,
      playing: !!live.playing,
    };
  }
  return null;
}

export function beginMediaSeek(el: HTMLInputElement, e: PointerEvent) {
  activeSeek = el;
  seekingMedia = true;
  clearTimeout(seekReleaseTimer);
  lastScrubEmitAt = 0;
  try { el.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
}

function scrubTimeFromEl(el: HTMLInputElement) {
  const live = getActiveMediaProgress();
  if (!live?.duration) return null;
  const t = Math.max(0, Math.min(live.duration, (+el.value / 1000) * live.duration));
  scrubTargetSec = t;
  return { live, t };
}

function paintSeekTip(t: number, duration: number) {
  const tip = h.$('pg-seek-tip') as (HTMLElement & {_hideTimer?: number}) | null;
  if (!tip || !(duration > 0)) return;
  tip.textContent = `${h.fmtClock(t)} / ${h.fmtClock(duration)}`;
  tip.classList.remove('hidden');
}

function hideSeekTipSoon() {
  const tip = h.$('pg-seek-tip') as (HTMLElement & {_hideTimer?: number}) | null;
  if (!tip) return;
  clearTimeout(tip._hideTimer);
  tip._hideTimer = setTimeout(() => tip.classList.add('hidden'), 700);
}

/** 拖动中：只刷本地预览/时钟；视频节流推大屏，避免卡顿和滑块回弹 */
export function scrubMediaSeek(el: HTMLInputElement) {
  activeSeek = el;
  seekingMedia = true;
  clearTimeout(seekReleaseTimer);
  const hit = scrubTimeFromEl(el);
  if (!hit) return;
  const { live, t } = hit;
  const posEl = h.$('pg-audio-pos');
  if (posEl) posEl.textContent = h.fmtClock(t);
  paintSeekTip(t, live.duration);
  document.querySelectorAll<HTMLElement>('.pg-seek-pos').forEach((p) => {
    const row = p.closest('.pg-seek-row');
    if (row && !row.classList.contains('hidden')) p.textContent = h.fmtClock(t);
  });
  // 同步另一个滑块显示，但不触发其事件
  const top = h.$('pg-audio-seek') as HTMLInputElement | null;
  if (top && top !== el && live.duration) {
    top.value = String(Math.round((t / live.duration) * 1000));
  }
  document.querySelectorAll<HTMLInputElement>('.pg-item-seek').forEach((s) => {
    if (s === el || !live.duration) return;
    const row = s.closest('.pg-seek-row');
    if (row && !row.classList.contains('hidden')) {
      s.value = String(Math.round((t / live.duration) * 1000));
    }
  });
  if (live.kind === 'video') {
    const now = performance.now();
    // 拖动中优先跟本地预览；隔一会儿才推大屏，手感更稳
    const localOnly = now - lastScrubEmitAt <= 140;
    if (!localOnly) lastScrubEmitAt = now;
    sendVideoControl('seek', t, { localOnly });
    h.syncCardLivePreview(true);
  }
}

export async function finishMediaSeek(el: HTMLInputElement) {
  // 原生 range 的 pointerup 和 change 只提交一次。
  if (activeSeek !== el) return;
  activeSeek = null;
  const hit = scrubTimeFromEl(el);
  if (hit) {
    const { live, t } = hit;
    paintSeekTip(t, live.duration);
    if (live.kind === 'audio') await seekAudio(t);
    else if (live.kind === 'video') sendVideoControl('seek', t);
    if (isOutputFrozen() && Date.now() - lastFrozenSeekToastAt > 8000) {
      lastFrozenSeekToastAt = Date.now();
      toast('画面仍冻结 · 观众进度未变 · 解冻后才会跟上', 3200);
    }
  }
  hideSeekTipSoon();
  try { el.blur?.(); } catch { /* ignore */ }
  clearTimeout(seekReleaseTimer);
  // 松手后短暂锁住滑块，等大屏回报追上，避免被旧进度拽回
  seekReleaseTimer = setTimeout(() => {
    seekingMedia = false;
    h.syncAudioBar(true);
    syncItemSeek();
  }, 420);
}

export function bindMediaSeek(seek: HTMLInputElement) {
  bindProgramSeek(seek, {
    onStart: beginMediaSeek,
    onInput: scrubMediaSeek,
    onFinish: finishMediaSeek,
  });
}

/** 卡片进度条事件委托（阻止冒泡以免误触卡片播放） */
export function bindProgramCardSeek(container: HTMLElement) {
  if (!container) return;
  container.addEventListener('pointerdown', (e) => {
    const el = (e.target as HTMLInputElement);
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    beginMediaSeek(el, e);
  });
  container.addEventListener('click', (e) => {
    if ((e.target as HTMLInputElement)?.classList?.contains('pg-item-seek') || (e.target as HTMLInputElement)?.closest?.('.pg-seek-row')) {
      e.stopPropagation();
    }
  });
  container.addEventListener('pointerup', (e) => {
    if (!(e.target as HTMLInputElement)?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    finishMediaSeek((e.target as HTMLInputElement));
  });
  container.addEventListener('pointercancel', (e) => {
    if (!(e.target as HTMLInputElement)?.classList?.contains('pg-item-seek')) return;
    finishMediaSeek((e.target as HTMLInputElement));
  });
  container.addEventListener('input', (e) => {
    const el = (e.target as HTMLInputElement);
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    scrubMediaSeek(el);
  });
  container.addEventListener('change', (e) => {
    const el = (e.target as HTMLInputElement);
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    finishMediaSeek(el);
  });
}

/** 卡片内进度条：仅当前激活的音/视频显示 */
export function syncItemSeek() {
  const item = h.curEvent()?.items.find((i) => i.id === h.getActiveItemId());
  const live = getActiveMediaProgress();
  document.querySelectorAll<HTMLElement>('.pg-seek-row').forEach((row) => {
    const card = row.closest<HTMLElement>('.pg-item');
    const id = card?.dataset.id;
    const show = item && id === item.id && (item.type === 'audio' || item.type === 'video')
      && live && live.duration > 0;
    row.classList.toggle('hidden', !show);
    if (!show || seekingMedia) return;
    const seek = row.querySelector<HTMLInputElement>('.pg-item-seek');
    const posEl = row.querySelector<HTMLElement>('.pg-seek-pos');
    const durEl = row.querySelector<HTMLElement>('.pg-seek-dur');
    const pos = live.pos || 0;
    const dur = live.duration || 0;
    if (posEl) posEl.textContent = h.fmtClock(pos);
    if (durEl) durEl.textContent = h.fmtClock(dur);
    if (seek) {
      seek.disabled = !dur;
      seek.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
    }
  });
}
