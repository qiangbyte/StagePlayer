// 节目单 · 网格卡片视频静音跟播（从 program.js 拆出）

import { invoke, convertFileSrc } from './util.js';
import { getLiveVideoProgress } from './output-main.js';

let curEvent = () => null;
let getActiveItemId = () => null;
let getViewMode = () => 'grid';
let isSeekingMedia = () => false;
let getScrubTargetSec = () => 0;

export function bindLivePreviewHost(h) {
  curEvent = h.curEvent;
  getActiveItemId = h.getActiveItemId;
  getViewMode = h.getViewMode;
  isSeekingMedia = h.isSeekingMedia;
  getScrubTargetSec = h.getScrubTargetSec;
}

function cardMostlyVisible(card) {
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

function teardownThumbLive(v) {
  try {
    v.pause();
    v.removeAttribute('src');
    v.load();
  } catch { /* ignore */ }
  v.remove();
}

function setThumbLiveSrc(v, path) {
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

function ensureThumbLive(thumb, path, live, forceSeek = false) {
  let v = thumb.querySelector('video.pg-thumb-live');
  if (!v) {
    v = document.createElement('video');
    v.className = 'pg-thumb-live';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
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
  try {
    const drift = Math.abs((v.currentTime || 0) - t);
    if (v.readyState >= 1 && (forceSeek ? drift > 0.08 : drift > 0.45)) {
      v.currentTime = t;
    }
  } catch { /* ignore */ }
  // 拖进度时暂停跟播解码，只 seek 看帧，更跟手
  if (seeking || !live.playing) {
    if (!v.paused) v.pause();
  } else if (v.paused) {
    v.play().catch(() => {});
  }
}

/** 当前视频卡片缩略图改为静音跟播预览（拖进度时也能看见画面） */
export function syncCardLivePreview(force = false) {
  if (getViewMode() !== 'grid') {
    document.querySelectorAll('video.pg-thumb-live').forEach(teardownThumbLive);
    return;
  }
  const activeId = getActiveItemId();
  const item = curEvent()?.items.find((i) => i.id === activeId);
  const live = item?.type === 'video' ? getLiveVideoProgress() : null;
  const wantPath = (live && live.path === item.path) ? item.path : '';

  document.querySelectorAll('.pg-item.card').forEach((card) => {
    const thumb = card.querySelector('.pg-thumb');
    if (!thumb) return;
    const id = card.dataset.id;
    const v = thumb.querySelector('video.pg-thumb-live');
    const active = wantPath && id === item.id;
    if (!active) {
      if (v) teardownThumbLive(v);
      return;
    }
    // 当前卡片滚出可视区：停解码，省主线程与 GPU
    if (!cardMostlyVisible(card)) {
      if (v) teardownThumbLive(v);
      return;
    }
    ensureThumbLive(thumb, wantPath, live, force || isSeekingMedia());
  });
}
