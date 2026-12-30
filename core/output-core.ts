import type { Frame, NativeVideoFrame, OutputVideo, VideoFrame, Picture } from './stage.js';
import type { Fit, Fade, RenderOptions, VideoTime } from './render.js';

import { mountNativeVideo } from './native-video.js';
// 输出内容核心：渲染任意输出载荷（主控预览 & 输出窗口共用）

import { lsGet } from './util.js';
import { renderSlide, makeSlideCanvas } from './slide-render.js';
import { convertFileSrc, fmtTimeLong } from './util.js';
import { renderBlankInto } from './blank-page.js';
import { renderBibleInto, updateBibleDom } from './bible-page.js';
import { renderLyricShowInto, updateLyricShowInPlace, rebuildLyricShowKeepChroma } from './lyrics-show-render.js';
import { renderCountdownInto, updateCountdownInPlace, stopCountdownEffect } from './countdown-render.js';
import { mountTextOverlay } from './page-overrides.js';

type Stage = HTMLElement & { _lobbyTimer?: number | null; _imgSeq?: number };
export type Player = HTMLVideoElement & {
  _playGen?: number;
  _restartAbort?: AbortController | null;
  _lastPreviewSeekAt?: number;
  _stageReport?: (report: VideoTime) => void;
};
type Action = OutputVideo['action'];
type Value = OutputVideo['value'];

export const OUTPUT_EVENT = 'output:set';
/** 输出窗口 → 主控：视频实际播放进度（以观众看到的为准） */
export const VIDEO_TIME_EVENT = 'output:video-time';

let activeVideo: Player | null = null;
let videoSwitchSeq = 0;
/** 换片缓冲期间收到的播控，swap 后补到新片上，避免暂停打在旧片、新片继续播 */
let pendingVideoCtrl: {action: Action; value: Value} | null = null;
/** 输出窗口视频音频目标声卡名（空字符串 = 系统默认），通过 setSinkId 实时热切无需重启 */
let preferredAudioDeviceName = '';
try { preferredAudioDeviceName = String(lsGet('sp.audio.deviceName', '') || ''); } catch { /* ignore */ }

async function resolveSinkIdByName(name: string) {
  const target = String(name || '').trim();
  if (!target) return '';
  if (!navigator.mediaDevices?.enumerateDevices) return '';
  try {
    const list = await navigator.mediaDevices.enumerateDevices();
    const outs = list.filter((d) => d.kind === 'audiooutput' && d.deviceId);
    if (!outs.length) return '';
    // 优先匹配物理设备 ID，排除 default / communications 虚拟别名，避免系统默认设备变化时视频音频跳走
    const physical = outs.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
    const pool = physical.length ? physical : outs;
    const norm = (s: string) => String(s || '').replace(/^(default|默认)\s*[-–—]\s*/i, '').trim().toLowerCase();
    const want = norm(target);
    const exact = pool.find((d) => norm(d.label) === want) || outs.find((d) => norm(d.label) === want);
    if (exact) return exact.deviceId;
    const partial = pool.find((d) => {
      const lbl = norm(d.label);
      return lbl && (lbl.includes(want) || want.includes(lbl));
    }) || outs.find((d) => {
      const lbl = norm(d.label);
      return lbl && (lbl.includes(want) || want.includes(lbl));
    });
    return partial ? partial.deviceId : '';
  } catch {
    return '';
  }
}

async function applyVideoSink(v: Player, name: string = preferredAudioDeviceName) {
  if (!v || v.muted || typeof v.setSinkId !== 'function') return;
  try {
    const sinkId = await resolveSinkIdByName(name);
    if (!v.isConnected) return;
    if (v.sinkId !== sinkId) await v.setSinkId(sinkId);
  } catch { /* 浏览器无权限或设备刚拔出时静默回退默认 */ }
}

/** 实时热切换输出窗口视频的音频输出设备（无需重启、不中断画面） */
export async function setOutputAudioDevice(name: string = '') {
  preferredAudioDeviceName = String(name || '').trim();
  const stage = activeVideo?.parentElement || document.getElementById('output-stage') || document.getElementById('preview-stage');
  const vids = stage ? [...stage.querySelectorAll<Player>('video.out-fit')] : [];
  if (activeVideo && !vids.includes(activeVideo)) vids.push(activeVideo);
  for (const v of vids) {
    await applyVideoSink(v, preferredAudioDeviceName);
  }
}

if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
  let sinkHotplugTimer = 0;
  navigator.mediaDevices.addEventListener('devicechange', () => {
    clearTimeout(sinkHotplugTimer);
    sinkHotplugTimer = setTimeout(() => {
      setOutputAudioDevice(preferredAudioDeviceName).catch(() => {});
    }, 500);
  });
}

function syncPageOverlay(holder: HTMLElement, payload: Picture<'image' | 'pdf'>) {
  if (!holder) return;
  holder.querySelectorAll<HTMLElement>(':scope > .page-text-overlay').forEach((n) => n.remove());
  if (payload?.overlay?.text) mountTextOverlay(holder, payload.overlay);
}

function bumpPlayGen(v: Player) {
  if (!v) return 0;
  v._restartAbort?.abort();
  v._restartAbort = null;
  const next = (v._playGen || 0) + 1;
  v._playGen = next;
  return next;
}

function unloadVideoEl(v: Player) {
  if (!v) return;
  bumpPlayGen(v);
  try {
    v.muted = true;
    v.pause();
    v.style.visibility = 'hidden';
  } catch { /* ignore */ }
  v.remove();
  // 延迟一帧释放底层解码器，避免同步 v.load() 阻塞停止指令造成播停延迟
  setTimeout(() => {
    try {
      v.removeAttribute('src');
      v.load();
    } catch { /* ignore */ }
  }, 0);
}

/** 可靠从头/定点重播：带世代守卫（防重播后立即暂停/切走被旧回调复活），等 seeked 落地再 play */
function restartVideoEl(v: Player, t = 0) {
  if (!v) return;
  const gen = bumpPlayGen(v);
  v._restartAbort = new AbortController();
  const {signal} = v._restartAbort;
  const target = Math.max(0, Number(t) || 0);
  const doSeekAndPlay = () => {
    if (!v.isConnected || v._playGen !== gen) return;
    try { v.pause(); } catch { /* ignore */ }
    let started = false;
    let timer: number;
    const go = () => {
      if (started || !v.isConnected || v._playGen !== gen) return;
      started = true;
      clearTimeout(timer);
      v.play().catch(() => {});
    };
    if (Math.abs((v.currentTime || 0) - target) < 0.05 && !v.ended) {
      try { v.currentTime = target; } catch { /* ignore */ }
      go();
      return;
    }
    v.addEventListener('seeked', go, { once: true, signal });
    try { v.currentTime = target; } catch { /* ignore */ }
    timer = setTimeout(() => {
      v.removeEventListener('seeked', go);
      go();
    }, 140);
    signal.addEventListener('abort', () => clearTimeout(timer), {once:true});
  };
  if (v.readyState >= 1) {
    doSeekAndPlay();
  } else {
    v.addEventListener('loadedmetadata', doSeekAndPlay, { once: true, signal });
  }
}

function stopLobbyTimer(stage: Stage | null = null) {
  if (stage?._lobbyTimer) {
    clearInterval(stage._lobbyTimer);
    stage._lobbyTimer = null;
  }
  stopCountdownEffect(stage);
}

export function stopActiveVideo(stage: Stage | null = null) {
  stopLobbyTimer(stage);
  videoSwitchSeq += 1;
  pendingVideoCtrl = null;
  const host = stage || activeVideo?.parentElement;
  if (host) {
    host.querySelectorAll<Player>('video.out-fit').forEach((v) => unloadVideoEl(v));
  }
  if (activeVideo && (!stage || stage.contains(activeVideo) || !activeVideo.isConnected)) {
    unloadVideoEl(activeVideo);
    activeVideo = null;
  }
}

function stageVideos(stage: Stage | null) {
  const host = stage || activeVideo?.parentElement;
  return host ? [...host.querySelectorAll<Player>('video.out-fit')] : [];
}

function liveOutputVideo(stage: Stage | null = null) {
  const list = stageVideos(stage);
  if (activeVideo && activeVideo.isConnected && activeVideo.style.opacity !== '0') return activeVideo;
  const visible = list.filter((v) => v.style.opacity !== '0');
  return visible[visible.length - 1] || list[list.length - 1] || activeVideo;
}

function applyVideoCtrl(v: Player | null, action: Action, value: Value) {
  if (!v) return;
  switch (action) {
    case 'play':
      if (v.ended || (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.35)) {
        restartVideoEl(v, 0);
      } else {
        bumpPlayGen(v);
        v.play().catch(() => {});
      }
      break;
    case 'pause':
      bumpPlayGen(v);
      v.pause();
      break;
    case 'restart':
      restartVideoEl(v, typeof value === 'number' && isFinite(value) ? value : 0);
      break;
    case 'seek':
      if (typeof value === 'number' && isFinite(value)) {
        try { v.currentTime = value; } catch { /* ignore */ }
      }
      break;
    case 'volume':
      if (typeof value === 'number') v.volume = value;
      break;
    case 'loop':
      v.loop = !!value;
      if (v.loop && v.ended) {
        try { v.currentTime = 0; v.play().catch(() => {}); } catch { /* ignore */ }
      }
      break;
    default:
      break;
  }
}

function setKind(stage: Stage, kind: Frame['kind']) {
  stage.dataset.outKind = kind || 'clear';
}

function holdLayer() {
  const layer = document.createElement('div');
  layer.className = 'out-hold-next';
  layer.style.opacity = '0';
  return layer;
}

function backgroundUrls(root: HTMLElement) {
  const urls: string[] = [];
  for (const node of [root, ...root.querySelectorAll<HTMLElement>('*')]) {
    const bg = node.style.backgroundImage;
    if (!bg) continue;
    for (const match of bg.matchAll(/url\("([^"]+)"\)/g)) urls.push(match[1]);
  }
  return urls;
}

function renderLobbyInto(host: HTMLElement, payload: Picture<'lobby'>, timerHost: Stage) {
  stopLobbyTimer(timerHost);
  const wrap = document.createElement('div');
  wrap.className = 'out-lobby';
  if (payload.accent) wrap.style.setProperty('--lobby-accent', payload.accent);
  if (payload.bgImage) {
    wrap.classList.add('has-bgimg');
    const src = String(payload.bgImage).replace(/\\/g, '/').replace(/"/g, '%22');
    wrap.style.backgroundImage = `linear-gradient(rgba(8,8,12,.55), rgba(8,8,12,.72)), url("${src}")`;
    wrap.style.backgroundSize = 'cover';
    wrap.style.backgroundPosition = 'center';
    wrap.style.backgroundRepeat = 'no-repeat';
  } else if (payload.bg) wrap.style.background = payload.bg;
  wrap.innerHTML = `
      <div class="out-lobby-kicker"></div>
      <div class="out-lobby-title"></div>
      <div class="out-lobby-sub"></div>
      <div class="out-lobby-clock">
        <div class="out-lobby-status"></div>
        <div class="out-lobby-digits">00:00:00</div>
      </div>
      <div class="out-lobby-note"></div>
      <div class="out-lobby-startat"></div>`;
  wrap.querySelector<HTMLElement>('.out-lobby-kicker')!.textContent = payload.kicker || '';
  wrap.querySelector<HTMLElement>('.out-lobby-title')!.textContent = payload.title || '';
  wrap.querySelector<HTMLElement>('.out-lobby-sub')!.textContent = payload.subtitle || '';
  wrap.querySelector<HTMLElement>('.out-lobby-note')!.textContent = payload.note || '';
  wrap.querySelector<HTMLElement>('.out-lobby-startat')!.textContent = payload.startLabel || '';
  const digits = wrap.querySelector<HTMLElement>('.out-lobby-digits');
  const status = wrap.querySelector<HTMLElement>('.out-lobby-status');
  const startAt = Number(payload.startAt) || 0;
  wrap.dataset.startAt = String(startAt);
  wrap.dataset.startedText = payload.startedText || '演出开始';
  wrap.dataset.countingText = payload.countingText || '距离开始还有';
  const tick = () => {
    const at = Number(wrap.dataset.startAt) || 0;
    const remain = at ? Math.max(0, Math.floor((at - Date.now()) / 1000)) : 0;
    digits!.textContent = fmtTimeLong(remain);
    const started = !at || remain <= 0;
    wrap.classList.toggle('is-urgent', !started && remain <= 60);
    wrap.classList.toggle('is-started', started);
    status!.textContent = started
      ? (wrap.dataset.startedText || '演出开始')
      : (wrap.dataset.countingText || '距离开始还有');
  };
  tick();
  timerHost._lobbyTimer = window.setInterval(() => {
    if (!wrap.isConnected) {
      stopLobbyTimer(timerHost);
      return;
    }
    tick();
  }, 250);
  host.appendChild(wrap);
}

function revealHeld(stage: Stage, held: ChildNode[], layer: HTMLElement, seq: number) {
  if (stage._imgSeq !== seq || !stage.isConnected) return false;
  layer.style.opacity = '';
  held.forEach((node) => { if (node.parentNode === stage) node.remove(); });
  return true;
}

/** 切屏淡入转场（遵循设置：fast=200ms / smooth=420ms / none=关闭；低配模式自动直切） */
export function triggerStageFade(stage: Stage) {
  if (!stage || stage.dataset.outTrans === 'none' || document.documentElement.hasAttribute('data-low-spec')) return;
  stage.classList.remove('is-fading');
  // 触发重排以重放淡入动画
  void stage.offsetWidth;
  stage.classList.add('is-fading');
}

/** 应用切屏转场模式 */
export function applyTransitionMode(stage: Stage | null, mode: Fade) {
  if (!stage) return;
  const m = mode === 'none' || mode === 'smooth' ? mode : 'fast';
  stage.dataset.outTrans = m;
}

/** 空白页：同类型就地改文案/背景，避免整树闪烁 */
function updateBlankInPlace(stage: Stage, payload: Picture<'blank'>) {
  if (payload.blankKind === 'prayer') return false;
  const wrap = stage.querySelector<HTMLElement>('.out-blank');
  if (!wrap) return false;
  const wantLyric = payload.blankKind === 'lyric';
  if (wantLyric !== wrap.classList.contains('is-lyric')) return false;

  wrap.classList.toggle('is-light', !!payload.light);
  wrap.classList.toggle('has-bgimg', !!payload.bgImage);
  wrap.style.setProperty('--blank-accent', payload.accent || '#e8c56a');

  if (payload.bgImage) {
    const src = String(payload.bgImage).replace(/\\/g, '/').replace(/"/g, '%22');
    wrap.style.background = '';
    wrap.style.backgroundImage = `linear-gradient(rgba(6,6,10,.62), rgba(6,6,10,.78)), url("${src}")`;
    wrap.style.backgroundSize = 'cover';
    wrap.style.backgroundPosition = 'center';
  } else {
    wrap.style.backgroundImage = '';
    wrap.style.background = payload.bg || '';
  }

  if (wantLyric) {
    const head = wrap.querySelector<HTMLElement>('.out-blank-lyric-head');
    const body = wrap.querySelector<HTMLElement>('.out-blank-body');
    if (!head || !body) return false;
    if (payload.title) {
      head.textContent = payload.subtitle ? `${payload.title}  ·  ${payload.subtitle}` : payload.title;
      head.classList.remove('is-empty');
    } else {
      head.textContent = '';
      head.classList.add('is-empty');
    }
    body.textContent = payload.body || '';
  } else {
    const title = wrap.querySelector<HTMLElement>('.out-blank-title');
    const sub = wrap.querySelector<HTMLElement>('.out-blank-sub');
    if (!title || !sub) return false;
    title.textContent = payload.title || '歌曲名称';
    sub.textContent = payload.subtitle || '';
    sub.classList.toggle('is-empty', !payload.subtitle);
  }
  return true;
}

function updateLobbyInPlace(stage: Stage, payload: Picture<'lobby'>) {
  const wrap = stage.querySelector<HTMLElement>('.out-lobby');
  if (!wrap) return false;
  const prevAt = Number(wrap.dataset.startAt) || 0;
  const startAt = Number(payload.startAt) || 0;

  if (payload.accent) wrap.style.setProperty('--lobby-accent', payload.accent);
  if (payload.bgImage) {
    wrap.classList.add('has-bgimg');
    const src = String(payload.bgImage).replace(/\\/g, '/').replace(/"/g, '%22');
    wrap.style.backgroundImage = `linear-gradient(rgba(8,8,12,.55), rgba(8,8,12,.72)), url("${src}")`;
    wrap.style.backgroundSize = 'cover';
    wrap.style.backgroundPosition = 'center';
    wrap.style.backgroundRepeat = 'no-repeat';
  } else if (payload.bg) {
    wrap.classList.remove('has-bgimg');
    wrap.style.backgroundImage = '';
    wrap.style.background = payload.bg;
  }

  const kicker = wrap.querySelector<HTMLElement>('.out-lobby-kicker');
  const title = wrap.querySelector<HTMLElement>('.out-lobby-title');
  const sub = wrap.querySelector<HTMLElement>('.out-lobby-sub');
  const note = wrap.querySelector<HTMLElement>('.out-lobby-note');
  const startLabel = wrap.querySelector<HTMLElement>('.out-lobby-startat');
  if (kicker) kicker.textContent = payload.kicker || '';
  if (title) title.textContent = payload.title || '';
  if (sub) sub.textContent = payload.subtitle || '';
  if (note) note.textContent = payload.note || '';
  if (startLabel) startLabel.textContent = payload.startLabel || '';

  wrap.dataset.startedText = payload.startedText || '演出开始';
  wrap.dataset.countingText = payload.countingText || '距离开始还有';
  wrap.dataset.startAt = String(startAt);

  // startAt 未变则复用已有 timer，避免反复拆建
  if (prevAt === startAt && stage._lobbyTimer) return true;

  stopLobbyTimer(stage);
  const digits = wrap.querySelector<HTMLElement>('.out-lobby-digits');
  const status = wrap.querySelector<HTMLElement>('.out-lobby-status');
  if (!digits || !status) return false;
  const tick = () => {
    const at = Number(wrap.dataset.startAt) || 0;
    const remain = at ? Math.max(0, Math.floor((at - Date.now()) / 1000)) : 0;
    digits.textContent = fmtTimeLong(remain);
    const started = !at || remain <= 0;
    wrap.classList.toggle('is-urgent', !started && remain <= 60);
    wrap.classList.toggle('is-started', started);
    status.textContent = started
      ? (wrap.dataset.startedText || '演出开始')
      : (wrap.dataset.countingText || '距离开始还有');
  };
  tick();
  stage._lobbyTimer = setInterval(tick, 250);
  return true;
}

function updateAudioInPlace(stage: Stage, payload: Picture<'audio'>) {
  const isLyrics = payload.mode === 'lyrics' && Array.isArray(payload.lines) && payload.lines.length;
  const lyricsWrap = stage.querySelector<HTMLElement>('.out-lyrics');
  const cardWrap = stage.querySelector<HTMLElement>('.out-audio-card');

  if (isLyrics) {
    if (!lyricsWrap) return false;
    const title = lyricsWrap.querySelector<HTMLElement>('.out-lyrics-song');
    if (title) title.textContent = payload.title || '';
    applyLyricsActive(lyricsWrap, payload);
    return true;
  }

  if (!cardWrap || lyricsWrap) return false;
  const title = cardWrap.querySelector<HTMLElement>('.out-audio-title');
  const sub = cardWrap.querySelector<HTMLElement>('.out-audio-sub');
  if (title) title.textContent = payload.title || '';
  if (sub) sub.textContent = payload.sub || '';
  return true;
}

function applyLyricsActive(wrap: HTMLElement, payload: Picture<'audio'>) {
  const lines = payload.lines || [];
  const active = Math.max(0, Math.min(lines.length - 1, payload.active! | 0));
  const track = wrap.querySelector<HTMLElement>('.out-lyrics-track');
  if (!track) return;
  // 行数变化时重建
  const kids = track.children;
  if (kids.length !== lines.length) {
    track.innerHTML = lines
      .map((l, i) => `<div class="out-lyrics-line${i === active ? ' is-active' : ''}" data-i="${i}"></div>`)
      .join('');
    [...track.children].forEach((el, i) => {
      el.textContent = lines[i]?.text || '';
    });
  } else {
    for (let i = 0; i < kids.length; i++) {
      kids[i].classList.toggle('is-active', i === active);
      if (kids[i].textContent !== (lines[i]?.text || '')) {
        kids[i].textContent = lines[i]?.text || '';
      }
    }
  }
  const lineH = (kids[0] as HTMLElement)?.offsetHeight || 64;
  const view = wrap.querySelector<HTMLElement>('.out-lyrics-viewport');
  const viewH = view?.clientHeight || 400;
  const offset = viewH / 2 - lineH / 2 - active * lineH;
  track.style.transform = `translateY(${offset}px)`;
  wrap.dataset.active = String(active);
}

/**
 * 把载荷渲染到 stage 容器
 * opts.muted：预览窗格静音
 */
export function renderOutput(stage: Stage | null, payload: Frame, opts: RenderOptions = {}) {
  if (!stage) return;
  // 缺少 kind 时与 clear 一样走末尾的空闲画面。
  const kind = payload?.kind;
  const renderSeq = (stage._imgSeq = (stage._imgSeq || 0) + 1);
  const nativeVideo = kind === 'video' && Number.isSafeInteger(payload.nativeFrame) && window.__TAURI_INTERNALS__;
  if (nativeVideo && stage.childNodes.length) {
    const held = [...stage.childNodes];
    let revealed = false;
    const reveal = (img: HTMLImageElement) => {
      if (revealed) return;
      revealed = true;
      window.clearTimeout(timer);
      img.style.opacity = '';
      img.style.position = '';
      img.style.inset = '';
      img.style.margin = '';
      held.forEach((node) => { if (node.parentNode === stage) node.remove(); });
      setKind(stage, 'video');
    };
    const timer = window.setTimeout(() => {
      if (revealed || !stage.isConnected) return;
      opts.onMediaError?.('新视频首帧超时，已保留上一画面');
    }, 5000);
    mountNativeVideo(stage, payload as NativeVideoFrame, opts.nativeReport, (img, serial, publishedMs) => {
      reveal(img);
      opts.present?.(img, serial, publishedMs);
    }, opts.onMediaError);
    const incoming = [...stage.querySelectorAll<HTMLImageElement>('img.out-fit')].find((img) => !held.includes(img));
    if (incoming) {
      incoming.style.opacity = '0';
      incoming.style.position = 'absolute';
      incoming.style.inset = '0';
      incoming.style.margin = 'auto';
      if (!opts.present) {
        const ready = () => { if (incoming.naturalWidth) reveal(incoming); };
        incoming.addEventListener('load', ready);
        ready();
      }
    }
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
    return;
  }
  const prev = nativeVideo ? '' : stage.dataset.outKind || '';
  const pptCanvas = stage.querySelector<HTMLElement>('.slide-canvas');
  const pptHolding = kind === 'ppt' && !!pptCanvas && (pptCanvas.style.opacity === '0' || [...stage.childNodes].some((node) => node !== pptCanvas));
  if (kind === 'ppt' && stage.childNodes.length && ((prev && prev !== 'ppt') || !pptCanvas || pptHolding)) {
    const held = pptHolding
      ? [...stage.childNodes].filter((node) => node !== pptCanvas)
      : [...stage.childNodes];
    stage.querySelectorAll('video').forEach((node) => {
      try { (node as HTMLVideoElement).pause(); } catch { /* ignore */ }
    });
    const canvas = pptHolding && pptCanvas ? pptCanvas : makeSlideCanvas();
    canvas.style.opacity = '0';
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.margin = 'auto';
    if (!pptHolding) stage.appendChild(canvas);
    renderSlide(canvas, payload.slide || {});
    const seq = renderSeq;
    let settled = false;
    const reveal = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      canvas.style.opacity = '';
      held.forEach((node) => { if (node.parentNode === stage) node.remove(); });
      setKind(stage, 'ppt');
    };
    const fail = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      canvas.remove();
      opts.onMediaError?.('PPT 画面读取失败，已保留上一画面，请检查素材');
    };
    const timer = window.setTimeout(fail, 5000);
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank', 'is-fading');
    const img = canvas.querySelector<HTMLImageElement>('img.slide-raster');
    if (img && typeof img.decode === 'function') {
      img.decode().then(reveal).catch(() => { if (img.naturalWidth) reveal(); else fail(); });
    } else if (img && !img.complete) {
      img.onload = reveal;
      img.onerror = fail;
    } else {
      reveal();
    }
    return;
  }
  if (kind === 'video' && !nativeVideo && !opts.videoPoster && stage.childNodes.length && (prev !== 'video' || !stage.querySelector('video.out-fit'))) {
    const held = [...stage.childNodes];
    stage.querySelectorAll('video').forEach((node) => {
      try { (node as HTMLVideoElement).pause(); } catch { /* ignore */ }
    });
    const nv = buildVideoEl(payload, opts);
    nv.style.opacity = '0';
    stage.appendChild(nv);
    const seq = renderSeq;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      if (!ok) {
        unloadVideoEl(nv);
        opts.onMediaError?.('新视频读取失败，已保留上一画面');
        return;
      }
      nv.style.opacity = '';
      activeVideo = nv;
      held.forEach((node) => { if (node.parentNode === stage) node.remove(); });
      setKind(stage, 'video');
      if (opts.send) reportVideoTime(stage, payload.path, opts.send);
    };
    const timer = window.setTimeout(() => finish(false), 5000);
    nv.addEventListener('error', () => finish(false), { once: true });
    if (nv.readyState >= 2) finish(true);
    else nv.addEventListener('loadeddata', () => finish(true), { once: true });
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank', 'is-fading');
    return;
  }
  const pageHolder = stage.querySelector('.out-page-stage');
  const pageHolding = (kind === 'pdf' || kind === 'image') && !!pageHolder && [...stage.childNodes].some((node) => node !== pageHolder);
  if ((kind === 'pdf' || kind === 'image') && stage.childNodes.length && ((prev && prev !== 'pdf' && prev !== 'image') || !pageHolder || pageHolding)) {
    const held = [...stage.childNodes];
    stage.querySelectorAll('video').forEach((node) => {
      try { (node as HTMLVideoElement).pause(); } catch { /* ignore */ }
    });
    const wrap = document.createElement('div');
    wrap.className = 'out-page-stage is-holding';
    const img = document.createElement('img');
    img.className = 'out-fit';
    img.draggable = false;
    img.style.opacity = '0';
    const next = payload.dataUrl || payload.src || '';
    img.dataset.rawSrc = next;
    const seq = renderSeq;
    let settled = false;
    const reveal = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      wrap.classList.remove('is-holding');
      img.style.opacity = '';
      held.forEach((node) => { if (node.parentNode === stage) node.remove(); });
      syncPageOverlay(wrap, payload);
      setKind(stage, kind);
    };
    const failed = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      wrap.remove();
      opts.onMediaError?.('图片或文稿页读取失败，已保留上一画面，请检查素材');
    };
    const timer = window.setTimeout(failed, 5000);
    wrap.appendChild(img);
    stage.appendChild(wrap);
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank', 'is-fading');
    if (typeof img.decode === 'function') {
      img.src = next;
      img.decode().then(reveal).catch(failed);
    } else {
      img.onload = reveal;
      img.onerror = failed;
      img.src = next;
    }
    return;
  }

  // 同类型差分：减少闪烁与主线程压力（礼拜连翻关键）
  if (kind === 'blank' && prev === 'blank' && updateBlankInPlace(stage, payload)) {
    stage.classList.add('out-stage', 'is-blank');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-bible');
    setKind(stage, 'blank');
    return;
  }
  if (kind === 'bible' && prev === 'bible') {
    const wrap = stage.querySelector<HTMLElement>('.out-bible');
    if (wrap && updateBibleDom(wrap, payload)) {
      stage.classList.add('out-stage', 'is-bible');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
      setKind(stage, 'bible');
      return;
    }
  }
  if (kind === 'ppt' && prev === 'ppt') {
    const canvas = stage.querySelector<HTMLElement>('.slide-canvas');
    if (canvas) {
      stopLobbyTimer(stage);
      renderSlide(canvas, payload.slide || {});
      stage.classList.add('out-stage');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
      setKind(stage, 'ppt');
      return;
    }
  }
  if ((kind === 'pdf' || kind === 'image') && (prev === 'pdf' || prev === 'image')) {
    const holder = stage.querySelector<Stage>('.out-page-stage') || stage;
    const img = holder.querySelector<HTMLImageElement>('img.out-fit');
    if (img) {
      stopLobbyTimer(stage);
      const next = payload.dataUrl || payload.src || '';
      const seq = (holder._imgSeq = (holder._imgSeq || 0) + 1);
      if ((img.complete && !img.naturalWidth) || (img.dataset.rawSrc !== next && img.src !== next)) {
        // 双缓冲解码后原子替换，不触发黑底淡入，PDF/图片翻页零黑闪
        const pre = document.createElement('img');
        pre.className = 'out-fit';
        pre.draggable = false;
        pre.dataset.rawSrc = next;
        const swap = () => {
          if (holder._imgSeq !== seq || !holder.isConnected) return;
          const cur = holder.querySelector<HTMLImageElement>('img.out-fit');
          if (cur) cur.replaceWith(pre);
          else holder.prepend(pre);
          syncPageOverlay(holder, payload);
        };
        const failed = () => {
          if (holder._imgSeq === seq && holder.isConnected) {
            opts.onMediaError?.('图片或文稿页读取失败，已保留上一页，请检查素材');
          }
        };
        if (typeof pre.decode === 'function') {
          pre.src = next;
          pre.decode().then(swap).catch(failed);
        } else {
          pre.onload = swap;
          pre.onerror = failed;
          pre.src = next;
        }
      } else {
        syncPageOverlay(holder, payload);
      }
      stage.classList.add('out-stage');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank', 'is-fading');
      setKind(stage, kind);
      return;
    }
  }
  if (kind === 'lobby' && prev === 'lobby' && updateLobbyInPlace(stage, payload)) {
    stage.classList.add('out-stage', 'is-lobby');
    stage.classList.remove('is-black', 'is-idle', 'is-blank', 'is-countdown');
    setKind(stage, 'lobby');
    return;
  }
  if (kind === 'countdown' && prev === 'countdown' && updateCountdownInPlace(stage, payload)) {
    stage.classList.add('out-stage', 'is-countdown');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
    setKind(stage, 'countdown');
    return;
  }
  if (kind === 'audio' && prev === 'audio' && updateAudioInPlace(stage, payload)) {
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
    setKind(stage, 'audio');
    return;
  }

  if (kind === 'lyricshow' && prev === 'lyricshow') {
    if (updateLyricShowInPlace(stage, payload)) {
      if (payload?.bg?.mode === 'chroma') {
        const c = /^#[0-9a-fA-F]{6}$/.test(String(payload.bg.color || '')) ? payload.bg.color! : '#00b140';
        stage.style.background = c;
      } else {
        stage.style.background = '';
      }
      setKind(stage, 'lyricshow');
      return;
    }
    // 绿幕换歌：保留绿底 DOM，跳过清空/淡入，避免抠像闪黑
    if (payload?.bg?.mode === 'chroma' && rebuildLyricShowKeepChroma(stage, payload)) {
      const c = /^#[0-9a-fA-F]{6}$/.test(String(payload.bg.color || '')) ? payload.bg.color! : '#00b140';
      stage.style.background = c;
      stage.classList.remove('is-fading');
      setKind(stage, 'lyricshow');
      return;
    }
  }

  // 主控右侧「输出预览」：未投屏时负责本机播放，投屏后静音跟播，同 path 不重建解码器
  if (kind === 'video' && prev === 'video' && opts.videoPoster) {
    const pv = stage.querySelector<Player>('video.out-preview-video');
    if (pv && !pv.error && pv.dataset.path === payload.path &&
        !(opts.muted && document.documentElement.hasAttribute('data-low-spec'))) {
      pv.muted = !!opts.muted;
      if (typeof payload.volume === 'number') pv.volume = payload.volume;
      pv.loop = !!payload.loop;
      const startAt = Number(payload.startAt) || 0;
      const wantPlay = payload.autoplay !== false;
      if (payload.restart) {
        restartVideoEl(pv, Math.max(0, startAt));
      } else {
        if (startAt > 0 && Math.abs((pv.currentTime || 0) - startAt) > 1.2) {
          try { pv.currentTime = startAt; } catch { /* ignore */ }
        }
        if (wantPlay) {
          if (pv.paused || pv.ended) pv.play().catch(() => {});
        } else if (!pv.paused) {
          pv.pause();
        }
      }
      stage.classList.add('out-stage');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
      setKind(stage, 'video');
      return;
    }
    // 换片：落回下面全量重建（预览窗小，重建代价可接受）
  }

  // 视频两条快速路径（都不经过全量重建）：
  // ① 同 path 重推（解冻 / 重同步 / 重复激活同一条）只对账状态，不重建解码器；
  // ② 换片：旧片定格在当前帧，新片缓冲就绪后才替换——切换不再黑屏等待
  if (kind === 'video' && prev === 'video' && !opts.videoPoster) {
    const old = (activeVideo && stage.contains(activeVideo))
      ? activeVideo
      : stage.querySelector<Player>('video.out-fit');
    const sameReady = old && !old.error && old.dataset.path === payload.path;
    if (sameReady && updateVideoInPlace(stage, payload, opts.take)) {
      videoSwitchSeq += 1;
      stage.querySelectorAll<Player>('video.out-fit').forEach((v) => {
        if (v !== old) unloadVideoEl(v);
      });
      if (opts.send) reportVideoTime(stage, payload.path, opts.send);
      stage.classList.add('out-stage');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
      setKind(stage, 'video');
      return;
    }
    const seq = ++videoSwitchSeq;
    if (old && !old.error && switchVideoLater(stage, payload, opts, seq, old)) {
      setKind(stage, 'video');
      stage.classList.add('out-stage');
      stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank');
      return;
    }
    // old 缺失或出错：落回全量重建
  }

  const holdText = kind === 'lyricshow' || kind === 'blank' || kind === 'bible' || kind === 'countdown' || kind === 'lobby' || kind === 'audio';
  const textChroma = kind === 'lyricshow' && payload?.bg?.mode === 'chroma';
  if (holdText && prev && stage.childNodes.length && !textChroma && !payload?.emergencyBg) {
    const held = [...stage.childNodes];
    stage.querySelectorAll('video').forEach((node) => {
      try { (node as HTMLVideoElement).pause(); } catch { /* ignore */ }
    });
    const layer = holdLayer();
    stage.appendChild(layer);
    const seq = renderSeq;
    if (kind === 'lyricshow') renderLyricShowInto(layer, payload, opts);
    else if (kind === 'blank') {
      layer.classList.add('is-blank');
      renderBlankInto(layer, payload);
    } else if (kind === 'bible') {
      layer.classList.add('is-bible');
      renderBibleInto(layer, payload);
    } else if (kind === 'countdown') {
      layer.classList.add('is-countdown');
      renderCountdownInto(layer, payload);
    } else if (kind === 'lobby') {
      layer.classList.add('is-lobby');
      renderLobbyInto(layer, payload, stage);
    } else if (payload.mode === 'lyrics' && Array.isArray(payload.lines) && payload.lines.length) {
      const wrap = document.createElement('div');
      wrap.className = 'out-lyrics';
      wrap.innerHTML = `<div class="out-lyrics-song"></div><div class="out-lyrics-viewport"><div class="out-lyrics-track"></div></div>`;
      wrap.querySelector<HTMLElement>('.out-lyrics-song')!.textContent = payload.title || '';
      layer.appendChild(wrap);
      requestAnimationFrame(() => applyLyricsActive(wrap, payload));
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'out-audio-card';
      wrap.innerHTML = `<div class="out-audio-icon">♪</div><div class="out-audio-title"></div><div class="out-audio-sub"></div>`;
      wrap.querySelector<HTMLElement>('.out-audio-title')!.textContent = payload.title || '';
      wrap.querySelector<HTMLElement>('.out-audio-sub')!.textContent = payload.sub || '';
      layer.appendChild(wrap);
    }
    let settled = false;
    const reveal = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      if (!revealHeld(stage, held, layer, seq)) return;
      settled = true;
      window.clearTimeout(timer);
      setKind(stage, kind);
    };
    const fail = () => {
      if (settled || stage._imgSeq !== seq || !stage.isConnected) return;
      settled = true;
      window.clearTimeout(timer);
      layer.remove();
      opts.onMediaError?.('下一画面读取超时，已保留上一画面');
    };
    const pendingImgs = [...layer.querySelectorAll<HTMLImageElement>('img')].filter((img) => !img.complete);
    const pendingVideos = [...layer.querySelectorAll<HTMLVideoElement>('video')].filter((video) => video.readyState < 2 && !video.error);
    const pendingBgs = backgroundUrls(layer).map((src) => {
      const img = new Image();
      img.src = src;
      return img;
    }).filter((img) => !img.complete);
    const pending = pendingImgs.length + pendingVideos.length + pendingBgs.length;
    const timer = window.setTimeout(fail, 5000);
    if (!pending) reveal();
    else {
      let left = pending;
      const done = () => { if (--left <= 0) reveal(); };
      pendingImgs.forEach((img) => {
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
      });
      pendingVideos.forEach((video) => {
        video.addEventListener('loadeddata', done, { once: true });
        video.addEventListener('error', done, { once: true });
      });
      pendingBgs.forEach((img) => {
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
      });
    }
    stage.classList.add('out-stage');
    stage.classList.remove('is-black', 'is-idle', 'is-fading');
    return;
  }

  // 全量重建
  stopActiveVideo(stage);
  // 歌词背景视频：先释放解码器再移除
  stage.querySelectorAll<Player>('video.lshow-media').forEach((v) => {
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
  });
  const isEmergency = !!payload?.emergencyBg;
  const nextChroma = kind === 'lyricshow' && payload?.bg?.mode === 'chroma';
  const isInstant = nextChroma || isEmergency;
  const chromaCol = nextChroma
    ? (/^#[0-9a-fA-F]{6}$/.test(String(payload.bg!.color || '')) ? payload.bg!.color! : '#00b140')
    : '';
  // 进绿幕/应急背景：先铺底再清空，避免空窗露出黑底；并跳过整屏淡入（淡入会从黑屏渐显一帧）
  if (nextChroma) stage.style.background = chromaCol;
  else if (isEmergency && kind === 'blank' && payload.bg) stage.style.background = payload.bg;
  else stage.style.background = '';
  stage.innerHTML = '';
  stage.classList.add('out-stage');
  stage.classList.remove('is-black', 'is-idle', 'is-lobby', 'is-blank', 'is-bible');
  if (isInstant) stage.classList.remove('is-fading');
  else triggerStageFade(stage);

  if (kind === 'black') {
    stage.classList.add('is-black');
    setKind(stage, 'black');
    return;
  }

  if (kind === 'lyricshow') {
    renderLyricShowInto(stage, payload, opts);
    if (nextChroma) stage.style.background = chromaCol;
    else stage.style.background = '';
    setKind(stage, 'lyricshow');
    return;
  }

  if (kind === 'blank') {
    stage.classList.add('is-blank');
    renderBlankInto(stage, payload);
    setKind(stage, 'blank');
    return;
  }

  if (kind === 'bible') {
    stage.classList.add('is-bible');
    renderBibleInto(stage, payload);
    setKind(stage, 'bible');
    return;
  }

  if (kind === 'countdown') {
    stage.classList.add('is-countdown');
    renderCountdownInto(stage, payload);
    setKind(stage, 'countdown');
    return;
  }

  if (kind === 'lobby') {
    stage.classList.add('is-lobby');
    renderLobbyInto(stage, payload, stage);
    setKind(stage, 'lobby');
    return;
  }

  if (kind === 'ppt') {
    const canvas = makeSlideCanvas();
    stage.appendChild(canvas);
    renderSlide(canvas, payload.slide || {});
    setKind(stage, 'ppt');
    return;
  }

  if (kind === 'pdf' || kind === 'image') {
    const wrap = document.createElement('div');
    wrap.className = 'out-page-stage';
    const img = document.createElement('img');
    img.className = 'out-fit';
    img.onerror = () => {
      if (img.isConnected) opts.onMediaError?.('图片或文稿页读取失败，请检查素材');
    };
    img.src = payload.dataUrl || payload.src || '';
    img.draggable = false;
    wrap.appendChild(img);
    stage.appendChild(wrap);
    syncPageOverlay(wrap, payload);
    setKind(stage, kind);
    return;
  }

  if (kind === 'video' && opts.videoPoster && opts.muted && document.documentElement.hasAttribute('data-low-spec')) {
    // 低配流畅模式：主控预览不创建第二路解码器（含原生帧流），仅展示轻量化视频状态卡与实时倒计时
    const ph = document.createElement('div');
    ph.className = 'out-video-poster is-low-spec';
    const card = document.createElement('div');
    card.className = 'out-video-lite-card';
    const title = String(payload.title || payload.path || '视频输出中').replace(/^.*[\\/]/, '');
    card.innerHTML = '<div class="out-video-lite-ic">▶</div><div class="out-video-lite-name"></div><div class="out-video-lite-tip">低配模式 · 仅大屏解码播放</div>';
    card.querySelector<HTMLElement>('.out-video-lite-name')!.textContent = title;
    const badge = document.createElement('span');
    badge.className = 'out-video-time';
    badge.textContent = '▶ 输出中';
    const rem = document.createElement('span');
    rem.className = 'out-video-remain';
    rem.textContent = '剩余 --:--:--';
    ph.append(card, videoStatus(badge, rem));
    stage.appendChild(ph);
    setKind(stage, 'video');
    return;
  }

  if (nativeVideo) {
    mountNativeVideo(stage, payload as NativeVideoFrame, opts.nativeReport, opts.present, opts.onMediaError);
    setKind(stage, 'video');
    return;
  }

  if (kind === 'video' && opts.videoPoster) {
    // 右侧输出预览复用同一个解码器，本机播放与投屏跟播仅切换声音归属。
    const ph = document.createElement('div');
    ph.className = 'out-video-poster';
    const v: Player = document.createElement('video');
    v.className = 'out-fit out-preview-video';
    // 本机媒体服务和 asset 协议均支持跨域抽帧。
    if (!payload.src || /^(asset:|https?:\/\/asset\.localhost\/|http:\/\/127\.0\.0\.1:\d+\/m\/)/i.test(payload.src)) v.crossOrigin = 'anonymous';
    v.muted = !!opts.muted;
    if (typeof payload.volume === 'number') v.volume = payload.volume;
    v.loop = !!payload.loop;
    v.autoplay = payload.autoplay !== false;
    v.playsInline = true;
    v.preload = 'metadata';
    v.dataset.path = payload.path || '';
    v.src = payload.src || convertFileSrc(payload.path);
    v.addEventListener('ended', () => {
      if (v.loop) {
        restartVideoEl(v, 0);
      }
    });
    if (payload.restart || payload.startAt! > 0) {
      v.addEventListener('loadedmetadata', () => {
        try { v.currentTime = payload.restart ? (Number(payload.startAt) || 0) : payload.startAt!; } catch { /* ignore */ }
      }, { once: true });
    }
    if (payload.autoplay !== false) {
      v.addEventListener('loadeddata', () => {
        if (v.isConnected && !v._playGen) v.play().catch(() => {});
      }, { once: true });
    }
    const badge = document.createElement('span');
    badge.className = 'out-video-time';
    badge.textContent = '▶ 输出中';
    const rem = document.createElement('span');
    rem.className = 'out-video-remain';
    rem.textContent = '剩余 --:--:--';
    ph.append(v, videoStatus(badge, rem));
    stage.appendChild(ph);
    setKind(stage, 'video');
    return;
  }

  if (kind === 'video') {
    const v = buildVideoEl(payload, opts);
    stage.appendChild(v);
    activeVideo = v;
    if (opts.send) reportVideoTime(stage, payload.path, opts.send);
    setKind(stage, 'video');
    return;
  }

  if (kind === 'audio') {
    const isLyrics = payload.mode === 'lyrics' && Array.isArray(payload.lines) && payload.lines.length;
    if (isLyrics) {
      const wrap = document.createElement('div');
      wrap.className = 'out-lyrics';
      wrap.innerHTML = `
        <div class="out-lyrics-song"></div>
        <div class="out-lyrics-viewport">
          <div class="out-lyrics-track"></div>
        </div>
        <div class="out-lyrics-hint">${payload.timed === false ? '无时间轴 · 按进度滚动' : '滚动歌词'}</div>`;
      wrap.querySelector<HTMLElement>('.out-lyrics-song')!.textContent = payload.title || '';
      stage.appendChild(wrap);
      // 下一帧再算高度，保证 viewport 已布局
      requestAnimationFrame(() => applyLyricsActive(wrap, payload));
      setKind(stage, 'audio');
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'out-audio-card';
    wrap.innerHTML = `
      <div class="out-audio-icon">♪</div>
      <div class="out-audio-title"></div>
      <div class="out-audio-sub"></div>`;
    wrap.querySelector<HTMLElement>('.out-audio-title')!.textContent = payload.title || '';
    wrap.querySelector<HTMLElement>('.out-audio-sub')!.textContent = payload.sub || '';
    stage.appendChild(wrap);
    setKind(stage, 'audio');
    return;
  }

  // clear / 待机：纯黑底，不显示任何水印文字
  stage.classList.add('is-idle');
  setKind(stage, 'clear');
}

/** 应用画面适配模式 */
export function applyFitMode(stage: Stage | null, mode: Fit) {
  if (!stage) return;
  stage.classList.remove('fit-contain', 'fit-stretch', 'fit-cover');
  stage.classList.add('fit-' + (mode || 'contain'));
}

/** 输出端视频控制 */
function videoStatus(badge: HTMLElement, remain: HTMLElement) {
  const row = document.createElement('div');
  row.className = 'out-video-status';
  row.append(badge, remain);
  return row;
}

function monitorTime(seconds: number) {
  return fmtTimeLong(seconds).replace(/^00:/, '');
}

/**
 * 更新主控预览上的视频进度角标 + 静音跟播对帧
 * @param {object} [opts]
 * @param {boolean} [opts.badgesOnly] 只刷新角标/剩余（外推 tick 用，避免频繁 seek）
 */
export function paintVideoTime(stage: Stage | null, rep: VideoTime, opts: {badgesOnly?: boolean} = {}) {
  if (!stage || !rep) return;
  const badge = stage.querySelector<HTMLElement>('.out-video-time');
  const remBadge = stage.querySelector<HTMLElement>('.out-video-remain');
  const t = Number(rep.t) || 0;
  let d = Number(rep.d) || 0;
  // 回报偶发 d=0：回退读预览/输出 video 的 metadata
  if (!(d > 0)) {
    const vv = stage.querySelector<Player>('video.out-preview-video, video.out-fit');
    const raw = vv?.duration;
    if (Number.isFinite(raw) && raw! > 0) d = raw!;
  }
  const remain = Math.max(0, d - t);
  if (badge) {
    badge.classList.toggle('is-error', !!rep.error);
    if (rep.error) {
      badge.textContent = `⚠ 大屏无法播放：${rep.error}`;
    } else {
      const state = rep.ended ? '■ 已播完' : rep.paused ? '⏸ 已暂停' : '▶ 播放中';
      badge.textContent = `${state} ${monitorTime(t)} / ${d > 0 ? monitorTime(d) : '--:--'}`;
    }
  }
  if (remBadge) {
    if (rep.error) {
      remBadge.hidden = true;
    } else {
      remBadge.hidden = false;
      remBadge.textContent = !(d > 0) ? '剩余 --:--' : `剩余 ${monitorTime(rep.ended ? 0 : Math.ceil(remain))}`;
      remBadge.classList.toggle('is-ending', d > 0 && remain > 0 && remain <= 30);
    }
  }
  if (opts.badgesOnly) return;
  // 右侧预览：播放中静音顺序跟播（丝滑不掉帧），仅偏差超过 1.5s 才纠偏；暂停/播完精准停帧
  const v = stage.querySelector<Player>('video.out-preview-video');
  if (!v || rep.error) return;
  if (rep.path && v.dataset.path && v.dataset.path !== rep.path) return;
  try {
    if (rep.paused || rep.ended) {
      if (!v.paused) v.pause();
      if (v.readyState < 1 || v.seeking) return;
      const drift = Math.abs((v.currentTime || 0) - t);
      const now = performance.now();
      const last = v._lastPreviewSeekAt || 0;
      if (drift > 0.35 && now - last > 300) {
        v._lastPreviewSeekAt = now;
        v.currentTime = t;
      }
    } else {
      if (v.paused && v.readyState >= 1) v.play().catch(() => {});
      if (v.readyState < 1 || v.seeking) return;
      const drift = Math.abs((v.currentTime || 0) - t);
      const now = performance.now();
      const last = v._lastPreviewSeekAt || 0;
      if (drift > 1.5 && now - last > 2000) {
        v._lastPreviewSeekAt = now;
        v.currentTime = t;
      }
    }
  } catch { /* ignore */ }
}

/** 输出窗口：把当前视频的实际进度回报给主控（timeupdate 约 4 次/秒） */
export /** 同 path 视频原地对账：成功返回 true（失败/异况落回全量重建） */
function updateVideoInPlace(stage: Stage, payload: VideoFrame, take = false) {
  const v = (activeVideo && stage.contains(activeVideo) && activeVideo.dataset.path === payload.path)
    ? activeVideo
    : stage.querySelector<Player>('video.out-fit');
  if (!v || v.dataset.path !== payload.path || v.error) return false;
  activeVideo = v;
  if (typeof payload.volume === 'number') v.volume = payload.volume;
  if (typeof payload.loop === 'boolean') v.loop = payload.loop;
  const startAt = Number(payload.startAt);
  // 显式重放：必须从头（或指定点）再播。旧逻辑 startAt>0 才 seek，重推 startAt:0 永远停在当前进度/片尾
  if (payload.restart) {
    const t = Number.isFinite(startAt) ? Math.max(0, startAt) : 0;
    restartVideoEl(v, t);
    return true;
  }
  const wantPlay = payload.autoplay !== false;
  if (wantPlay) {
    if (v.ended) {
      try { v.currentTime = 0; } catch { /* ignore */ }
    }
    if (v.paused || v.ended) v.play().catch(() => {});
  } else if (!v.paused) {
    v.pause();
  }
  // startAt 与当前进度偏差超过阈值才 seek：解冻 / 重推时它通常是迟到的回报进度，
  // 强制 seek 会造成回跳；阈值与主控防抖 DRIFT_MAX 同量级
  if (Number.isFinite(startAt) && startAt >= 0 && (take || (startAt > 0 && Math.abs(v.currentTime - startAt) > 0.45))) {
    try { v.currentTime = startAt; } catch { /* ignore */ }
  }
  return true;
}

/** 构建输出用 <video> 元素（src 优先走本地媒体服务器） */
function buildVideoEl(payload: VideoFrame, opts: RenderOptions = {}) {
  const v: Player = document.createElement('video');
  v.className = 'out-fit';
  v.src = payload.src || convertFileSrc(payload.path);
  v.dataset.path = payload.path; // 同 path 重推走原地更新
  v.autoplay = payload.autoplay !== false;
  v.loop = !!payload.loop;
  v.muted = !!opts.muted;
  v.playsInline = true;
  v.addEventListener('ended', () => {
    if (v.loop) {
      try {
        v.currentTime = 0;
        v.play().catch(() => {});
      } catch { /* ignore */ }
    }
  });
  if (typeof payload.volume === 'number') v.volume = payload.volume;
  if (!opts.muted) applyVideoSink(v, preferredAudioDeviceName);
  const initGen = bumpPlayGen(v);
  if (payload.restart || payload.startAt! > 0) {
    v.addEventListener('loadedmetadata', () => {
      if (!v.isConnected || v._playGen !== initGen) return;
      try { v.currentTime = payload.restart ? (Number(payload.startAt) || 0) : payload.startAt!; } catch { /* ignore */ }
    }, { once: true });
  }
  v.addEventListener('loadeddata', () => {
    if (!v.isConnected || v._playGen !== initGen) return;
    if (payload.autoplay === false) return;
    if (pendingVideoCtrl?.action === 'pause') return;
    v.play().catch(() => {});
  }, { once: true });
  return v;
}

/** 换片无缝切换：旧片暂停定格当背景，新片（隐藏）缓冲 ready 后替换。
 *  返回 false 表示条件不满足（调用方落回全量重建） */
function switchVideoLater(stage: Stage, payload: VideoFrame, opts: RenderOptions, seq: number, oldEl: Player | null = null) {
  const old = oldEl || stage.querySelector<Player>('video.out-fit');
  if (!old) return false;
  // 清掉上一次未完成换片遗留的隐藏 video，防止快速连切解码器堆积或旧回调覆盖新画面
  stage.querySelectorAll<Player>('video.out-fit').forEach((v) => {
    if (v !== old) unloadVideoEl(v);
  });
  // 上一条缓冲中视频的暂停/定位，不能套用到下一条。
  pendingVideoCtrl = null;
  const resumeOld = !old.paused && !old.ended;
  old.pause(); // 定格当前帧
  const nv = buildVideoEl(payload, opts);
  nv.style.opacity = '0';
  stage.appendChild(nv);
  const swap = () => {
    window.clearTimeout(timer);
    if (seq !== videoSwitchSeq || !stage.isConnected) {
      unloadVideoEl(nv);
      return;
    }
    // 换片完成后的播放错误由 reportVideoTime 处理，旧片已卸载。
    nv.removeEventListener('error', failed);
    unloadVideoEl(old);
    nv.style.opacity = '';
    activeVideo = nv;
    if (pendingVideoCtrl) {
      applyVideoCtrl(nv, pendingVideoCtrl.action, pendingVideoCtrl.value);
      if (pendingVideoCtrl.action === 'pause') nv.pause();
      pendingVideoCtrl = null;
    } else if (payload.autoplay === false) {
      nv.pause();
    }
    if (opts.send) reportVideoTime(stage, payload.path, opts.send);
  };
  const failed = () => {
    window.clearTimeout(timer);
    nv.removeEventListener('loadeddata', swap);
    unloadVideoEl(nv);
    if (seq !== videoSwitchSeq) return;
    // 新片打不开：撤掉隐藏的新元素。缓冲期间若操作员已暂停，旧片保持暂停。
    const holdPause = pendingVideoCtrl?.action === 'pause';
    pendingVideoCtrl = null;
    activeVideo = old;
    if (resumeOld && !holdPause) old.play().catch(() => {});
    if (opts.send) {
      opts.send({
        path: payload.path, t: 0, d: 0, paused: true, ended: false,
        error: '新视频读取失败，已保留原画面',
      });
    }
  };
  nv.addEventListener('error', failed, { once: true });
  const timer = window.setTimeout(() => failed(), 5000);
  if (nv.readyState >= 2) swap();
  else nv.addEventListener('loadeddata', swap, { once: true });
  return true;
}

export function reportVideoTime(stage: Stage, path: string, send: (report: VideoTime) => void) {
  // 缓冲期 stage 里可能同时有新旧两个 video：以 activeVideo 为准
  const v = activeVideo && stage?.contains(activeVideo)
    ? activeVideo
    : stage?.querySelector<Player>('video');
  if (!v) return;
  // 原地更新 / 换片会复用元素：同一元素同一路径不重复挂监听
  // 同片源重推也会得到新帧号，保留监听器但更新回报函数。
  v._stageReport = send;
  if (v.dataset.rtBound === path) return;
  v.dataset.rtBound = path;
  const report = () => {
    const raw = v.duration;
    const d = Number.isFinite(raw) && raw > 0 ? raw : 0;
    v._stageReport!({
      path,
      t: v.currentTime || 0,
      d,
      paused: v.paused,
      ended: v.ended,
    });
  };
  for (const ev of ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'pause', 'ended', 'seeked']) {
    v.addEventListener(ev, report);
  }
  // 已就绪时立刻回一次，避免卡住「总时长 0 / 剩余 0」
  if (v.readyState >= 1) report();
  // 文件不存在 / 格式不支持时大屏只会黑着：把原因回报给主控
  v.addEventListener('error', () => {
    const code = v.error?.code;
    const why = code === 4 ? '文件不存在或格式不支持'
      : code === 3 ? '视频解码失败（编码格式不受支持）'
        : code === 2 ? '读取文件失败' : '未知错误';
    v._stageReport!({ path, t: 0, d: 0, paused: true, ended: false, error: why });
  });
}

export function controlVideo(action: Action, value: Value) {
  if (action === 'stop') {
    stopActiveVideo();
    return;
  }
  const stage = activeVideo?.parentElement || document.getElementById('output-stage');
  const list = stageVideos(stage);
  const live = liveOutputVideo(stage);
  if (!live && (action as Action) !== 'stop') {
    pendingVideoCtrl = { action, value };
    return;
  }
  // 暂停必须打到舞台上所有输出 video：换片时旧片已 pause，新片可能仍在播
  if (action === 'pause') {
    list.forEach((v) => { bumpPlayGen(v); try { v.pause(); } catch { /* ignore */ } });
    if (live) { bumpPlayGen(live); live.pause(); }
    pendingVideoCtrl = list.some((v) => v.style.opacity === '0') ? { action, value } : null;
    return;
  }
  const hasBuffering = list.some((v) => v !== live && v.style.opacity === '0');
  if (hasBuffering && (action === 'play' || action === 'restart' || action === 'seek')) {
    // 新片尚在隐藏缓冲中：只把指令记到 pendingVideoCtrl，等新片 loadeddata 切换后直接执行，绝不唤醒旧片
    pendingVideoCtrl = { action, value };
    return;
  }
  pendingVideoCtrl = null;
  if (action === 'play' || action === 'restart') {
    list.forEach((v) => {
      if (v !== live) {
        try { v.pause(); } catch { /* ignore */ }
      }
    });
  }
  applyVideoCtrl(live, action, value);
  if (hasBuffering) {
    pendingVideoCtrl = { action, value };
  }
}
