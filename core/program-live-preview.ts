import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'getActiveItemId' | 'getViewMode' | 'isSeekingMedia' | 'getScrubTargetSec'>;
// 节目单 · 网格卡片视频静音跟播（从 program.js 拆出）

import { invoke, convertFileSrc } from './util.js';
import { getLiveVideoProgress } from './output-main.js';

let curEvent: () => ReturnType<Bindings["curEvent"]> | null = () => null;
let getActiveItemId: () => ReturnType<Bindings["getActiveItemId"]> | null = () => null;
let getViewMode: Bindings["getViewMode"] = () => 'grid';
let isSeekingMedia: Bindings["isSeekingMedia"] = () => false;
let getScrubTargetSec: Bindings["getScrubTargetSec"] = () => 0;

export function bindLivePreviewHost(h: Bindings) {
  curEvent = h.curEvent;
  getActiveItemId = h.getActiveItemId;
  getViewMode = h.getViewMode;
  isSeekingMedia = h.isSeekingMedia;
  getScrubTargetSec = h.getScrubTargetSec;
}

function cardMostlyVisible(card: HTMLElement) {
  try {
    const r = card.getBoundingClientRect();
    if (!(r.width > 8 && r.height > 8)) return false;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    // 卡片与视口有实质交集才跟播，避免屏幕外解码
    return r.bottom > 40 && r.top < vh - 40 && r.right > 0 && r.left < vw;
  } catch {
    return true;
  }
}

function teardownThumbLive(v: HTMLVideoElement) {
  try {
    v.muted = true;
    v.pause();
    v.style.visibility = 'hidden';
  } catch { /* ignore */ }
  v.remove();
  setTimeout(() => {
    try {
      v.removeAttribute('src');
      v.load();
    } catch { /* ignore */ }
  }, 0);
}

function setThumbLiveSrc(v: HTMLVideoElement, path: string) {
  invoke('media_url', { path })
    .then((u) => {
      if (v.dataset.path !== path) return;
      if (v.src !== u) v.src = u;
    })
    .catch(() => {
      if (v.dataset.path !== path) return;
      try { v.src = convertFileSrc(path); } catch { /* ignore */ }
    });
}

function ensureThumbLive(thumb: HTMLElement, path: string, live: NonNullable<ReturnType<typeof getLiveVideoProgress>>, forceSeek = false) {
  let v = thumb.querySelector<HTMLVideoElement & {_lastThumbSeekAt?: number}>('video.pg-thumb-live');
  if (!v) {
    v = document.createElement('video');
    v.className = 'pg-thumb-live';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    v.dataset.path = path;
    thumb.appendChild(v);
    setThumbLiveSrc(v, path);
  } else if (v.dataset.path !== path) {
    v.dataset.path = path;
    setThumbLiveSrc(v, path);
  }
  if (!live) return;
  const seeking = isSeekingMedia();
  const t = seeking ? getScrubTargetSec() : (live.t || 0);
  const now = performance.now();
  const last = v._lastThumbSeekAt || 0;
  // 播放中静音顺序跟播（丝滑不卡，避免每 0.45s 随机 seek 触发解码风暴），仅大偏差或拖条时纠偏
  if (live.playing && !seeking) {
    if (v.paused && v.readyState >= 1) v.play().catch(() => {});
    if (v.readyState >= 1 && !v.seeking) {
      const drift = Math.abs((v.currentTime || 0) - t);
      if ((forceSeek && drift > 0.35) || (drift > 1.5 && now - last > 2000)) {
        v._lastThumbSeekAt = now;
        try { v.currentTime = t; } catch { /* ignore */ }
      }
    }
  } else {
    if (!v.paused) {
      try { v.pause(); } catch { /* ignore */ }
    }
    if (v.readyState >= 1 && !v.seeking) {
      const drift = Math.abs((v.currentTime || 0) - t);
      const minDrift = seeking ? 0.08 : 0.35;
      const minGap = seeking ? 0 : 280;
      if (drift > minDrift && now - last >= minGap) {
        v._lastThumbSeekAt = now;
        try { v.currentTime = t; } catch { /* ignore */ }
      }
    }
  }
}

/** 当前视频卡片缩略图改为静音跟播预览（拖进度时也能看见画面） */
export function syncCardLivePreview(force = false) {
  if (
    getViewMode() !== 'grid'
    || document.hidden
    || document.documentElement.hasAttribute('data-low-spec')
  ) {
    document.querySelectorAll<HTMLVideoElement & {_lastThumbSeekAt?: number}>('video.pg-thumb-live').forEach(teardownThumbLive);
    return;
  }
  const activeId = getActiveItemId();
  const item = curEvent()?.items.find((i) => i.id === activeId);
  const live = item?.type === 'video' ? getLiveVideoProgress() : null;
  const wantPath = (live && live.path === item!.path) ? item!.path : '';

  document.querySelectorAll<HTMLElement>('.pg-item.card').forEach((card) => {
    const thumb = card.querySelector<HTMLElement>('.pg-thumb');
    if (!thumb) return;
    const id = card.dataset.id;
    const v = thumb.querySelector<HTMLVideoElement & {_lastThumbSeekAt?: number}>('video.pg-thumb-live');
    const active = wantPath && id === item!.id;
    if (!active) {
      if (v) teardownThumbLive(v);
      return;
    }
    // 当前卡片滚出可视区：停解码，省主线程与 GPU
    if (!cardMostlyVisible(card)) {
      if (v) teardownThumbLive(v);
      return;
    }
    ensureThumbLive(thumb, wantPath, live!, force || isSeekingMedia());
  });
}
