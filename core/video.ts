import {balancedVolume,enabledGain} from './show-records.js';
import {mediaCaption} from './util.js';
import { getActiveModule } from './workspace.js';
import type { VideoTime } from './render.js';
interface VideoElements {
  'btn-video-convert-pill': HTMLButtonElement;
  'btn-fs-output': HTMLButtonElement;
  'video-dir-add': HTMLButtonElement;
  'video-dir-rename': HTMLButtonElement;
  'video-dir-del': HTMLButtonElement;
  'video-search': HTMLInputElement;
  'video-move-folder': HTMLSelectElement;
  'video-note': HTMLInputElement;
  'video-note-save': HTMLButtonElement;
  'video-preview': HTMLVideoElement;
  'video-play': HTMLButtonElement;
  'video-volume': HTMLInputElement;
  'video-push': HTMLButtonElement;
  'video-stop': HTMLButtonElement;
  'video-loop': HTMLButtonElement;
  'video-replay-guard': HTMLButtonElement;
  'video-note-toggle': HTMLButtonElement;
  'monitor-mute': HTMLButtonElement;
  'monitor-volume': HTMLInputElement;
  'monitor-restart': HTMLButtonElement;
}
// 视频播放模块：目录 + 卡片网格 + 紧凑预览

import { pickFiles, esc, fileName, fileExt, lsGet, lsSet, fmtTime, fmtTimeLong, toast, invoke, VIDEO_EXT } from './util.js';
import {
  guardReplayClick, isReplayGuardOn, isReplayPlayed, markReplayPlayed,
  resetReplayBucket, toggleReplayGuardState, syncReplayGuardButton,
} from './replay-guard.js';
import { showCtxMenu } from './ctx-menu.js';
import { bindCardDrag } from './list-drag.js';
import { requestAddToProgram } from './program-bridge.js';
import { ensureLocalMediaMany } from './media-vault.js';
import {
  pushToOutput, clearOutput, currentOutputSeq, sendVideoControl, getCurrentOutput, getOutputVideoReport,
  isPreviewPending, getLiveVideoProgress, noteVideoDuration, isOutputWindowOpen, isOutputFrozen,
} from './output-main.js';
import {
  renderDirList, filterByFolder, folderTitle,
  assignPath, assignToSelectedFolder, revealImportedMedia, listFolders, getSelectedFolder, FOLDER_UNCAT,
  getDisplayName, promptRenameMedia, bindViewZoom, getMediaNote, setMediaNote,
  uncatLabelOf, promptAddFolder, promptRenameFolder, promptRemoveFolder, buildMoveFolderMenuItems,
} from './media-library.js';
import { pushUndo } from './undo.js';

const LS_KEY = 'sp.video.list';

let videos = lsGet(LS_KEY, []) as string[];
// 节目单能播放已从库中移除的文件，但临时播放索引不能变成持久的库条目。
const programOnly = new Set<string>();
function libraryVideos() {
  return videos.filter(path => !programOnly.has(path));
}
function saveVideos() {
  return lsSet(LS_KEY, libraryVideos());
}
let current = -1;
let videoSearch = '';
/** path → 秒 */
const durCache = new Map<string, number>();
let durProbeToken = 0;
/** path → 封面缩略图 JPEG dataURL */
const thumbCache = new Map<string, string>();
let thumbProbeToken = 0;

type VideoElement<K extends string> = K extends keyof VideoElements ? VideoElements[K] : HTMLElement;
const $ = <K extends string>(id: K) => document.getElementById(id) as VideoElement<K> | null;
const convertSrc = (p: string) => window.__TAURI__!.core.convertFileSrc(p);

/** 本地媒体服务器地址（127.0.0.1 HTTP + Range）：视频播放/预览/拖动走它，
 *  缓冲与 seek 响应远好于 asset: 自定义协议。按路径缓存。
 *  非常规容器（mkv/avi/wmv/ts…）会先走 ensure_playable_video（本机有 ffmpeg 时转成 mp4 缓存）。 */
const mediaUrls = new Map<string, string>();
const playablePaths = new Map<string, string>();
const NATIVE_VIDEO_EXT = new Set(['mp4', 'webm', 'm4v', 'mov']);

function needsVideoConvert(path: string) {
  const ext = fileExt(path).toLowerCase();
  return ext && !NATIVE_VIDEO_EXT.has(ext);
}

function paintVideoConvertPill(on: boolean, label = '转码中…') {
  let pill = $('btn-video-convert-pill');
  if (!pill) {
    const host = document.querySelector<HTMLElement>('.output-controls');
    const before = $('btn-fs-output');
    if (!host) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'btn-video-convert-pill';
    pill.className = 'btn btn-ghost-top video-convert-pill hidden';
    pill.title = '非常规视频格式正在转封装 / 转码，完成后自动可播';
    if (before) host.insertBefore(pill, before);
    else host.appendChild(pill);
  }
  pill.classList.toggle('hidden', !on);
  pill.classList.toggle('is-on', !!on);
  if (on) pill.textContent = label;
}

async function resolvePlayablePath(path: string) {
  if (playablePaths.has(path)) return playablePaths.get(path)!;
  const converting = needsVideoConvert(path);
  if (converting) paintVideoConvertPill(true, '转码中…');
  try {
    const p = await invoke('ensure_playable_video', { path });
    playablePaths.set(path, p || path);
    if (converting) {
      const changed = playablePaths.get(path)! !== path;
      paintVideoConvertPill(false);
      if (changed) toast('视频已转码，可以播放', 2200);
    }
    return playablePaths.get(path)!;
  } catch (err) {
    playablePaths.set(path, path);
    if (converting) {
      paintVideoConvertPill(false);
      toast('视频转码失败，将尝试原格式播放', 3500);
    }
    return path;
  }
}
function mediaUrl(path: string) {
  if (mediaUrls.has(path)) return Promise.resolve(mediaUrls.get(path)!);
  return resolvePlayablePath(path)
    .then(async (playable) => invoke('media_url', { path: playable }))
    .then((u) => {
      mediaUrls.set(path, u);
      return u;
    });
}

/** 预热下一首（读前 2MB 进 OS 文件缓存）：走台切到它时更快起播 */
function warmNext(i: number) {
  const next = videos[i + 1];
  if (!next) return;
  const cached = playablePaths.get(next);
  if (!cached && needsVideoConvert(next)) return;
  invoke('media_warm', { path: cached || next }).catch(() => {});
}

function nameOf(p: string) {
  const raw = fileName(p).replace(/\.[^.]+$/, '');
  const clean = raw.replace(/^[0-9a-f]{12,20}_/i, '') || raw;
  return getDisplayName(p, clean);
}

function cardLabel(path: string) {
  const base = nameOf(path);
  if (/\.[a-z0-9]+$/i.test(base)) return base;
  const ext = (path.match(/\.[^.]+$/) || [''])[0];
  return base + ext;
}

function videoItems() {
  return libraryVideos().map((path) => ({ path, name: nameOf(path) }));
}

/** 把 path 挪到 targetPath 之前（videos 数组换位；文件夹/搜索过滤下的相对顺序一致） */
function videoMoveBefore(path: string, targetPath: string) {
  if (!path || !targetPath || path === targetPath) return;
  const i = videos.indexOf(path);
  if (i < 0) return;
  videos.splice(i, 1);
  let j = videos.indexOf(targetPath);
  if (j < 0) videos.push(path);
  else videos.splice(j, 0, path);
  saveVideos();
  renderList();
}

/** dir=-1 上移 / dir=1 下移（按当前可见列表的相邻项换位） */
function videoMoveBy(path: string, dir: number) {
  const vis = visibleVideos().map((i) => i.path);
  const pos = vis.indexOf(path);
  if (pos < 0) return;
  if (dir < 0 && pos === 0) {
    toast('已经在最前面了');
    return;
  }
  if (dir > 0 && pos === vis.length - 1) {
    toast('已经在最后面了');
    return;
  }
  const other = vis[pos + dir];
  videoMoveBefore(dir < 0 ? path : other, dir < 0 ? other : path);
}

function videoMoveTop(path: string) {
  const vis = visibleVideos().map((i) => i.path);
  if (vis[0] === path) {
    toast('已经在最前面了');
    return;
  }
  videoMoveBefore(path, vis[0]);
}

async function renameVideoItem(path: string) {
  if (!path) return;
  const n = await promptRenameMedia(path, nameOf(path));
  if (n == null) return;
  if (n === false) return toast('名称不能为空');
  renderList();
  toast('已重命名');
}

function visibleVideos() {
  let items = filterByFolder('video', videoItems());
  const q = videoSearch.trim().toLowerCase();
  if (q) {
    items = items.filter((it) =>
      it.name.toLowerCase().includes(q)
      || it.path.toLowerCase().includes(q)
      || cardLabel(it.path).toLowerCase().includes(q));
  }
  return items;
}

function durationOf(path: string) {
  if (!path) return 0;
  return durCache.get(path) || 0;
}

function rememberDuration(path: string, sec: number) {
  if (!path || !(sec > 0)) return;
  durCache.set(path, sec);
  noteVideoDuration(path, sec);
}

function paintCardDuration(path: string, sec: number) {
  const list = $('video-song-list');
  if (!list || !path) return;
  list.querySelectorAll<HTMLElement>('.video-card').forEach((card) => {
    if (card.dataset.path !== path) return;
    const el = card.querySelector<HTMLElement>('.audio-card-dur');
    if (el) el.textContent = fmtTimeLong(sec);
  });
}

function paintCardThumb(path: string, url: string) {
  const list = $('video-song-list');
  if (!list || !path || !url) return;
  list.querySelectorAll<HTMLElement>('.video-card').forEach((card) => {
    if (card.dataset.path !== path) return;
    card.classList.add('has-thumb');
    let poster = card.querySelector<HTMLElement>('.video-card-poster');
    if (!poster) {
      const body = card.querySelector<HTMLElement>('.audio-card-body');
      if (!body) return;
      poster = document.createElement('div');
      poster.className = 'video-card-poster';
      body.insertBefore(poster, body.firstChild);
    }
    let img = poster.querySelector<HTMLImageElement>('img.video-card-thumb');
    if (!img) {
      img = document.createElement('img');
      img.className = 'video-card-thumb';
      img.alt = '';
      img.draggable = false;
      poster.appendChild(img);
    }
    if (img.src !== url) img.src = url;
  });
}

/** 回退：通过离屏 <video> 截取首帧（系统壳缩略图不可用时启用） */
function captureVideoFrameThumb(path: string) {
  return new Promise<string | null>((resolve) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    let settled = false;
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
      v.remove();
      resolve(url || null);
    };
    const timer = setTimeout(() => finish(null), 5000);
    const grab = () => {
      try {
        const vw = v.videoWidth || 320;
        const vh = v.videoHeight || 180;
        const scale = Math.min(1, 320 / Math.max(vw, vh));
        const cw = Math.max(1, Math.round(vw * scale));
        const ch = Math.max(1, Math.round(vh * scale));
        const c = document.createElement('canvas');
        c.width = cw;
        c.height = ch;
        let url: string | null = null;
        try {
          c.getContext('2d')!.drawImage(v, 0, 0, cw, ch);
          url = c.toDataURL('image/jpeg', 0.78);
        } finally {
          c.width = 0;
          c.height = 0;
        }
        finish(url);
      } catch {
        finish(null);
      }
    };
    v.addEventListener('seeked', grab, { once: true });
    v.addEventListener('loadeddata', () => {
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      const t = d > 1 ? Math.min(0.5, d * 0.1) : 0;
      if (t > 0) {
        try { v.currentTime = t; } catch { grab(); }
      } else {
        grab();
      }
    }, { once: true });
    v.addEventListener('error', () => finish(null), { once: true });
    mediaUrl(path)
      .then((u) => { if (!settled) v.src = u; })
      .catch(() => { if (!settled) v.src = convertSrc(path); });
  });
}

async function resolveVideoThumb(path: string) {
  if (!path) return null;
  if (thumbCache.has(path)) {
    const hit = thumbCache.get(path)!;
    thumbCache.delete(path);
    thumbCache.set(path, hit);
    return hit;
  }
  let url = await invoke('make_video_thumb', { path }).catch(() => null);
  if (!url) url = await captureVideoFrameThumb(path);
  if (url) {
    thumbCache.delete(path);
    thumbCache.set(path, url);
    while (thumbCache.size > 160) {
      thumbCache.delete(thumbCache.keys().next().value!);
    }
  }
  return url || null;
}

function scheduleThumbLoad(paths: string[]) {
  const token = ++thumbProbeToken;
  const need = (paths || []).filter((p) => p && !thumbCache.has(p));
  if (!need.length) return;
  let i = 0;
  const worker = async () => {
    while (token === thumbProbeToken && i < need.length) {
      const p = need[i++];
      const url = await resolveVideoThumb(p);
      if (token !== thumbProbeToken) return;
      if (url) paintCardThumb(p, url);
    }
  };
  setTimeout(() => {
    worker();
    if (need.length > 1) worker();
  }, 0);
}

function scheduleDurProbe(paths: string[]) {
  const token = ++durProbeToken;
  const need = (paths || []).filter((p) => p && !durationOf(p));
  if (!need.length) return;
  let i = 0;
  const next = () => {
    if (token !== durProbeToken) return;
    if (i >= need.length) return;
    const path = need[i++];
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    let settled = false;
    let timer: number | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        const d = v.duration;
        if (Number.isFinite(d) && d > 0) {
          rememberDuration(path, d);
          paintCardDuration(path, d);
        }
      } catch { /* ignore */ }
      v.removeAttribute('src');
      v.load?.();
      const ric = window.requestIdleCallback || ((cb) => setTimeout(cb, 16));
      ric(() => next());
    };
    timer = setTimeout(finish, 5000);
    v.addEventListener('loadedmetadata', finish, { once: true });
    v.addEventListener('error', finish, { once: true });
    try { v.src = convertSrc(path); } catch { finish(); }
  };
  setTimeout(next, 0);
}

function fillMoveSelect() {
  const sel = $('video-move-folder');
  if (!sel) return;
  const folders = listFolders('video');
  sel.innerHTML = `<option value="">移入目录…</option>`
    + `<option value="${FOLDER_UNCAT}">${esc(uncatLabelOf('video'))}</option>`
    + folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
}

function volumePct() {
  return Math.round(+($('video-volume')?.value || 0.9) * 100);
}

/** 输出播/停乐观标记（推送后回报未到前先当真） */
let lastOutPlaying: boolean | null = null;
let lastUiPlaying: boolean | null = null;
/** 用户刚操作过时，输出窗口的回报可能还是旧状态，短时间内不据此对时 */
let userCtlAt = 0;

/**
 * 进度时钟（UI 唯一依据）：
 * - 大屏回报用来校准 t/d
 * - 播放中本地外推，暂停后再播不会因回报空窗把时间卡住
 * - 用户点暂停/续播立刻改 playing，不被过期回报打回
 */
const prog = { path: '', t: 0, d: 0, playing: false, at: 0 };

function setProg(partial: Partial<typeof prog>) {
  if (partial.path != null) prog.path = partial.path;
  if (Number.isFinite(partial.t)) prog.t = Math.max(0, partial.t!);
  if (Number.isFinite(partial.d) && partial.d! > 0) {
    prog.d = partial.d!;
    rememberDuration(prog.path || partial.path!, partial.d!);
  }
  if (partial.playing != null) prog.playing = !!partial.playing;
  prog.at = performance.now();
}

function readProg() {
  let t = prog.t;
  if (prog.playing) t += (performance.now() - prog.at) / 1000;
  if (prog.d > 0) t = Math.min(t, prog.d);
  return { t, d: prog.d, playing: prog.playing, path: prog.path };
}

function clearProg() {
  prog.path = '';
  prog.t = 0;
  prog.d = 0;
  prog.playing = false;
  prog.at = performance.now();
}

/** 大屏正在播的视频在列表中的下标（与预览选中可不同） */
function hasOutputVideo() {
  const out = getCurrentOutput();
  return out.kind === 'video' && !!out.path;
}

function outputVideoIndex() {
  const out = getCurrentOutput();
  if (out.kind !== 'video' || !out.path) return -1;
  return videos.indexOf(out.path);
}

function userGuardActive() {
  return performance.now() - userCtlAt < 900;
}

/** 输出窗口是否正在播（预览为省解码常暂停，不能只看 preview.paused） */
function videoIsOutputPlaying() {
  if (!hasOutputVideo()) return false;
  const live = getLiveVideoProgress();
  // 播完必须视为未在播，否则再点播放会被当成暂停，看起来像没重头
  if (live?.ended || (prog.d > 0 && !prog.playing && prog.t >= prog.d - 0.2)) return false;
  // 用户刚点播/停：以乐观状态为准
  if (userGuardActive()) return lastOutPlaying === true;
  if (live && live.path === (getCurrentOutput().path || '')) return !!live.playing;
  return prog.playing && prog.path === (getCurrentOutput().path || '');
}

/** 是否“在播”：大屏在播，或（无大屏片时）本地预览在播 */
function videoIsLivePlaying() {
  if (outputVideoIndex() >= 0) return videoIsOutputPlaying();
  if (current < 0) return false;
  const preview = $('video-preview')!;
  return !!(preview && !preview.paused);
}

function paintVideoProgress(t: number, d: number) {
  const fill = $('video-bar-fill');
  const timeEl = $('video-time');
  const remainEl = $('video-remain');
  const overlay = $('video-remain-overlay');
  const sec = Number.isFinite(t) ? t : 0;
  let dur = Number.isFinite(d) && d > 0 ? d : 0;
  if (!(dur > 0)) {
    const preview = $('video-preview')!;
    const fallback = (preview?.duration > 0 ? preview.duration : 0)
      || (prog.d > 0 ? prog.d : 0)
      || (current >= 0 ? durationOf(videos[current]) : 0);
    if (fallback > 0) dur = fallback;
  }
  const remain = Math.max(0, dur - sec);
  const remTxt = dur > 0 ? fmtTime(remain) : '--:--';
  if (timeEl) {
    timeEl.textContent = dur > 0
      ? `${fmtTime(sec)} / ${fmtTime(dur)}`
      : `${fmtTime(sec)} / --:--`;
  }
  if (remainEl) {
    remainEl.textContent = remTxt;
    remainEl.title = dur > 0 ? `还有 ${remTxt} 播放完` : '等待视频时长…';
    remainEl.classList.toggle('is-ending', dur > 0 && remain > 0 && remain <= 30);
    remainEl.classList.toggle('is-ready', dur > 0);
  }
  if (overlay) {
    const show = dur > 0 && (videoIsLivePlaying() || outputVideoIndex() >= 0 || prog.path);
    overlay.hidden = !show;
    if (show) {
      overlay.textContent = `剩 ${remTxt}`;
      overlay.classList.toggle('is-ending', remain > 0 && remain <= 30);
    }
  }
  if (fill) fill.style.width = (dur ? (sec / dur) * 100 : 0) + '%';
}

/** 把时钟画到进度条 / 剩余时间（播放中会外推） */
function paintFromProg() {
  const p = readProg();
  paintVideoProgress(p.t, p.d);
}

/** 暂停大屏 + 预览（空格 / G / 卡片 ⏸ 共用） */
function pauseOutputAndPreview() {
  const p = readProg();
  userCtlAt = performance.now();
  lastOutPlaying = false;
  lastUiPlaying = false;
  setProg({ t: p.t, d: p.d || prog.d, playing: false });
  if (getCurrentOutput().kind === 'video') sendVideoControl('pause');
  const preview = $('video-preview')!;
  if (preview && !preview.paused) silently(() => preview.pause());
  paintFromProg();
  updatePlayBtn();
  paintVideoActive();
  paintMonitorTag();
}

/** 大屏已有视频时继续播（不重推，避免闪黑；不要求预览选中同一条） */
function resumeOutputIfCurrent() {
  if (!hasOutputVideo()) return false;
  const p = readProg();
  const out = getCurrentOutput();
  userCtlAt = performance.now();
  lastOutPlaying = true;
  lastUiPlaying = true;
  setProg({
    path: out.path || prog.path,
    t: p.t,
    d: p.d || prog.d || durationOf(out.path!) || 0,
    playing: true,
  });
  const live = getLiveVideoProgress();
  const dur = p.d || live?.d || durationOf(out.path!) || 0;
  const ended = !!(live?.ended || (dur > 0 && p.t >= dur - 0.5));
  // 播完再播必须从头；续播只 play，不要紧跟 seek（WebView 里 seek 会卡住一两拍）
  if (ended) {
    setProg({ t: 0, playing: true });
    sendVideoControl('restart');
  } else {
    sendVideoControl('play');
  }
  const preview = $('video-preview')!;
  if (preview && panelVisible() && outputIsMine()) {
    preview.muted = true;
    if (ended) {
      try { preview.currentTime = 0; } catch { /* ignore */ }
    }
    silently(() => preview.play().catch(() => {}));
  }
  paintFromProg();
  updatePlayBtn();
  paintVideoActive();
  paintMonitorTag();
  return true;
}

/** 播放/暂停：优先控大屏（点了下一张卡片时，空格仍停大屏上的片） */
export function toggleVideo() {
  if (hasOutputVideo()) {
    if (videoIsOutputPlaying()) pauseOutputAndPreview();
    else resumeOutputIfCurrent();
    return;
  }
  if (current < 0) {
    if (videos.length) loadInPreview(0, true);
    return;
  }
  const preview = $('video-preview')!;
  if (preview?.paused) preview.play().catch(() => {});
  else preview?.pause();
}

/** 音量 ±step（0~1），供 ↑/↓ 快捷键 */
export function nudgeVideoVolume(step: number) {
  const el = $('video-volume')!;
  if (!el) return null;
  const next = Math.min(1, Math.max(0, Math.round((+el.value + step) * 100) / 100));
  return setVideoVolume(next);
}

/** 手机遥控：切上/下一条视频并推大屏 */
export function videoStep(delta: number) {
  const items = visibleVideos();
  if (!items.length) return false;
  const outIdx = outputVideoIndex();
  let pos = outIdx >= 0
    ? items.findIndex((it) => videos.indexOf(it.path) === outIdx)
    : items.findIndex((it) => videos.indexOf(it.path) === current);
  if (pos < 0) pos = delta > 0 ? -1 : 0;
  const raw = pos + delta;
  if (isReplayGuardOn() && (raw < 0 || raw >= items.length)) {
    toast(delta > 0 ? '已到最后一条视频（防重放中）' : '已到第一条视频', 1800);
    return false;
  }
  const next = items[((raw % items.length) + items.length) % items.length];
  if (guardVideoManualReplay(next.path)) return false;
  const i = videos.indexOf(next.path);
  if (i < 0) return false;
  loadInPreview(i, false);
  mediaUrl(next.path)
    .then((src) => pushCurrent(null, src))
    .catch(() => pushCurrent());
  return true;
}

/** 手机遥控：刚才 / 当前 / 下一条 */
export function getVideoNeighbors() {
  const items = visibleVideos();
  if (!items.length) return { prev: null, now: null, next: null };
  const outIdx = outputVideoIndex();
  let pos = outIdx >= 0
    ? items.findIndex((it) => videos.indexOf(it.path) === outIdx)
    : items.findIndex((it) => videos.indexOf(it.path) === current);
  const brief = (it: {path: string} | undefined, i: number) => (it ? {
    name: cardLabel(it.path),
    type: 'video',
    typeLabel: '视频',
    note: getMediaNote(it.path).trim().slice(0, 60),
    index: i + 1,
  } : null);
  if (pos < 0) {
    return { prev: null, now: null, next: brief(items[0], 0) };
  }
  return {
    prev: pos > 0 ? brief(items[pos - 1], pos - 1) : null,
    now: brief(items[pos], pos),
    next: pos < items.length - 1 ? brief(items[pos + 1], pos + 1) : null,
  };
}

/** Pad 触控导播台：可见视频列表 + 当前音量 */
export function getVideoRemoteList() {
  const outIdx = outputVideoIndex();
  const activePath = outIdx >= 0 ? videos[outIdx] : (current >= 0 ? videos[current] : '');
  const items = visibleVideos().map((it, i) => ({
    index: i + 1,
    path: it.path,
    name: cardLabel(it.path),
    note: getMediaNote(it.path).trim().slice(0, 60),
    active: it.path === activePath,
  }));
  const el = $('video-volume')!;
  return { items, volume: el ? +el.value : 1 };
}

/** Pad 触控导播台：直接设置视频音量（0~1） */
export function setVideoVolume(v: number) {
  const clamped = Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100) / 100;
  const el = $('video-volume')!;
  if (el) el.value = String(clamped);
  sendVideoControl('volume', clamped);
  syncMonitorVolume(clamped);
  paintVideoActive();
  return clamped;
}

/** Pad 触控导播台：跳转视频进度（秒） */
export function seekVideo(sec: number) {
  const t = Math.max(0, Number(sec) || 0);
  sendVideoControl('seek', t);
  const preview = $('video-preview')!;
  if (preview && Number.isFinite(preview.duration)) {
    try { preview.currentTime = Math.min(t, preview.duration); } catch { /* ignore */ }
  }
}

function syncVideoCardBadge(card: HTMLElement, on: boolean, playing: boolean) {
  let badge = card.querySelector<HTMLElement>('.audio-card-paused-badge, .audio-card-playing-badge');
  if (!on) {
    badge?.remove();
    return;
  }
  const cls = playing ? 'audio-card-playing-badge' : 'audio-card-paused-badge';
  const text = playing ? '播放中' : '已暂停';
  if (!badge) {
    badge = document.createElement('div');
    const body = card.querySelector<HTMLElement>('.audio-card-body');
    const name = body?.querySelector<HTMLElement>('.audio-card-name');
    if (body && name) body.insertBefore(badge, name);
    else body?.appendChild(badge);
  }
  badge.className = cls;
  badge.textContent = text;
}

function videoVolumeLabel(path:string,percent:number) {
  if(enabledGain(path)===null)return '🔊 '+percent+'%';
  return '均衡 '+Math.round(balancedVolume(path,percent/100)*100)+'%';
}

function paintVideoActive() {
  const list = $('video-song-list') || $('video-list')!;
  if (!list) return;
  const outIdx = outputVideoIndex();
  const playing = videoIsLivePlaying();
  const vol = volumePct();
  list.querySelectorAll<HTMLElement>('.video-card').forEach((card) => {
    const idx = +card.dataset.i!;
    const isOut = outIdx >= 0 && idx === outIdx;
    const isSel = idx === current;
    // 绿底优先标大屏那条；仅预览选中时用紫 active
    card.classList.toggle('active', isSel && !isOut);
    card.classList.toggle('current', isOut || (outIdx < 0 && isSel));
    card.classList.toggle('playing', isOut ? playing : (outIdx < 0 && isSel && playing));
    const path = card.dataset.path || videos[idx] || '';
    const played = !isOut && isReplayPlayed('video', path);
    card.classList.toggle('is-played', played);
    let playedBadge = card.querySelector<HTMLElement>('.media-played-badge');
    if (played && !playedBadge) {
      playedBadge = document.createElement('span');
      playedBadge.className = 'media-played-badge';
      playedBadge.textContent = '已播';
      (card.querySelector('.audio-card-foot') || card).appendChild(playedBadge);
    } else if (!played && playedBadge) {
      playedBadge.remove();
    }
    syncVideoCardBadge(card, isOut || (outIdx < 0 && isSel), isOut ? playing : (outIdx < 0 && isSel && playing));
    const volEl = card.querySelector<HTMLElement>('.audio-card-vol');
    if (volEl) volEl.textContent = videoVolumeLabel(path,vol);
    const go = card.querySelector<HTMLElement>('.audio-card-go');
    if (go) {
      go.textContent = isOut && playing ? '⏸' : '⇥';
      go.title = isOut && playing ? '暂停输出' : (isOut ? '继续播放' : '推送到输出');
    }
  });
  const title = $('video-folder-title');
  if (title) title.textContent = folderTitle('video');
  const count = $('video-card-count');
  if (count) count.textContent = `[${visibleVideos().length}]`;
}

function renderList() {
  renderDirList($('video-dirs'), 'video', videoItems(), () => renderList());
  const title = $('video-folder-title');
  if (title) title.textContent = folderTitle('video');
  fillMoveSelect();

  const list = $('video-song-list') || $('video-list')!;
  if (!list) return;
  const items = visibleVideos();
  const count = $('video-card-count');
  if (count) count.textContent = `[${items.length}]`;
  if (!items.length) {
    list.innerHTML = `<div class="empty-tip library-start">
      <svg class="ui-icon" aria-hidden="true"><use href="#ic-video"/></svg>
      <strong>暂无视频</strong><p>拖入视频文件，选中后可在本机预览</p>
      <button type="button" class="mini-btn primary" id="video-empty-import">导入视频</button>
    </div>`;
    list.querySelector<HTMLElement>('#video-empty-import')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('sp:import-video'));
    });
    return;
  }
  const outIdx = outputVideoIndex();
  const playing = videoIsLivePlaying();
  const vol = volumePct();
  list.innerHTML = items.map((it) => {
    const idx = videos.indexOf(it.path);
    const isOut = outIdx >= 0 && idx === outIdx;
    const isSel = idx === current;
    const on = isOut || (outIdx < 0 && isSel);
    const livePlay = isOut ? playing : (outIdx < 0 && isSel && playing);
    const label = cardLabel(it.path);
    const dur = durationOf(it.path);
    const note = getMediaNote(it.path).trim();
    const tip = note ? `${label} · ${note}` : label;
    const thumbUrl = thumbCache.get(it.path) || '';
    const stateCls = [
      isSel && !isOut ? 'active' : '',
      on ? 'current' : '',
      livePlay ? 'playing' : '',
      thumbUrl ? 'has-thumb' : '',
    ].filter(Boolean).join(' ');
    return `
    <div class="audio-card video-card ${stateCls}"
         data-i="${idx}" data-path="${esc(it.path)}" title="${esc(tip)}">
      <div class="audio-card-body">
        <div class="video-card-poster">${thumbUrl ? `<img class="video-card-thumb" src="${thumbUrl}" alt="" draggable="false" />` : ''}</div>
        <div class="audio-card-top">
          <span class="audio-card-vol" title="下次播放的起始音量">${videoVolumeLabel(it.path,vol)}</span>
          <div class="audio-card-actions">
            <button type="button" class="audio-card-rename" data-act="rename" title="重命名显示名">✎</button>
            <button type="button" class="audio-card-go" data-push="${idx}" title="${isOut && livePlay ? '暂停输出' : (isOut ? '继续播放' : '推送到输出')}">${isOut && livePlay ? '⏸' : '⇥'}</button>
          </div>
        </div>
        ${on && livePlay ? '<div class="audio-card-playing-badge" aria-live="polite">播放中</div>' : ''}
        ${on && !livePlay ? '<div class="audio-card-paused-badge" aria-live="polite">已暂停</div>' : ''}
        <div class="audio-card-name">${esc(mediaCaption(label))}</div>
        ${note ? `<div class="audio-card-note" title="${esc(note)}">📝 ${esc(note)}</div>` : ''}
      </div>
      <div class="audio-card-foot">
        <span class="audio-card-dur mono">${dur > 0 ? fmtTimeLong(dur) : '--:--:--'}</span>
        <button type="button" class="card-del" data-act="del" title="从列表移除（不删除电脑上的文件）">✕</button>
      </div>
    </div>`;
  }).join('');
  scheduleDurProbe(items.map((it) => it.path));
  scheduleThumbLoad(items.map((it) => it.path));
  if (isReplayGuardOn()) paintVideoActive();
}

/** 从视频列表移除一个（不删除电脑上的文件） */
function removeVideoItem(path: string) {
  const i = videos.indexOf(path);
  if (i < 0) return;
  const snap = libraryVideos();
  videos.splice(i, 1);
  saveVideos();
  if (i === current) {
    const preview = $('video-preview')!;
    if (preview) {
      preview.pause();
      preview.removeAttribute('src');
      preview.load();
    }
    current = -1;
    setPreviewTitle(null);
    fillVideoNote(null);
    updatePlayBtn();
  } else if (i < current) {
    current -= 1;
  }
  renderList();
  pushUndo(`移除「${cardLabel(path)}」`, () => restoreVideos(snap));
}

/** 撤销：只放回快照里、当前列表没有的视频（删除后新导入的保持不动），正在预览的那个保持选中 */
function restoreVideos(snap: string[]) {
  const curPath = videos[current];
  snap.forEach((p, k) => {
    programOnly.delete(p);
    if (videos.includes(p)) return;
    const prev = k > 0 ? videos.indexOf(snap[k - 1]) : -1;
    videos.splice(prev + 1, 0, p);
  });
  saveVideos();
  current = curPath ? videos.indexOf(curPath) : -1;
  renderList();
}

function setPreviewTitle(path: string | null) {
  const el = $('video-preview-title');
  if (!el) return;
  el.textContent = path ? cardLabel(path) : '未选择视频';
  el.title = path || '';
}

function fillVideoNote(path: string | null) {
  const el = $('video-note');
  if (!el) return;
  el.value = path ? getMediaNote(path) : '';
}

function saveVideoNote() {
  if (current < 0 || !videos[current]) return toast('请先选中一个视频');
  const path = videos[current];
  const note = ($('video-note')?.value || '').trim();
  setMediaNote(path, note);
  renderList();
  toast(note ? '备注已保存' : '已清除备注');
}

/** 立刻用输出进度时钟刷新（切回视频页 / 点回当前片时用，与节目单/输出预览同源） */
function refreshProgressFromOutput() {
  const out = getCurrentOutput();
  if (out.kind !== 'video') return false;
  const live = getLiveVideoProgress();
  const rep = getOutputVideoReport();
  if (live && live.d > 0) {
    const playing = userGuardActive()
      ? lastOutPlaying === true
      : !!live.playing;
    setProg({
      path: live.path || out.path,
      t: live.t,
      d: live.d,
      playing,
    });
    if (!userGuardActive()) lastOutPlaying = playing;
  } else if (rep) {
    const playing = userGuardActive()
      ? lastOutPlaying === true
      : !rep.paused && !rep.ended;
    setProg({
      path: rep.path || out.path,
      t: rep.t,
      d: rep.d,
      playing,
    });
    if (!userGuardActive()) lastOutPlaying = playing;
  } else if (prog.path && prog.path === out.path) {
    // 尚无回报：保持时钟，只保证 path
    setProg({ path: out.path, playing: lastOutPlaying === true });
  } else {
    setProg({
      path: out.path,
      t: 0,
      d: durationOf(out.path!) || 0,
      playing: lastOutPlaying === true,
    });
  }
  paintFromProg();
  updatePlayBtn();
  paintVideoActive();
  paintMonitorTag();
  return true;
}

const LS_VIDEO_LOOP = 'sp.video.loops';
let videoLoops = lsGet(LS_VIDEO_LOOP, {}) as Record<string, boolean> || {};

export function isVideoLoop(path: string) {
  return !!(path && videoLoops[path]);
}

export function toggleVideoLoopByPath(path: string) {
  if (!path) return false;
  const next = !videoLoops[path];
  if (next) videoLoops[path] = true;
  else delete videoLoops[path];
  lsSet(LS_VIDEO_LOOP, videoLoops);
  const preview = $('video-preview')!;
  if (preview && preview.dataset.path === path) {
    preview.loop = next;
    if (next && preview.ended) {
      try { preview.currentTime = 0; preview.play().catch(() => {}); } catch { /* ignore */ }
    }
  }
  if (getCurrentOutput().kind === 'video' && getCurrentOutput().path === path) {
    sendVideoControl('loop', next);
  }
  paintVideoLoopBtn();
  return next;
}

function paintVideoLoopBtn() {
  const btn = $('video-loop');
  if (!btn) return;
  const path = videos[current] || getCurrentOutput().path || '';
  const on = isVideoLoop(path);
  btn.classList.toggle('accent', on);
  btn.textContent = on ? '↻ 循环中' : '↻ 单曲循环';
  btn.title = on ? '当前视频已开启循环播放（点击关闭）' : '切换当前视频单曲循环（同步大屏）';
}

function loadInPreview(i: number, autoplay = false) {
  const preview = $('video-preview')!;
  if (!preview || i < 0 || i >= videos.length) return;
  current = i;
  const path = videos[i];
  setPreviewTitle(path);
  fillVideoNote(path);
  preview.muted = true;
  preview.loop = isVideoLoop(path);
  paintVideoLoopBtn();

  const outIdx = outputVideoIndex();
  const sameAsOutput = outIdx === i;
  const alreadyLoaded = preview.dataset.path === path && !!preview.src;

  // 点回大屏正在播的那条：不要重载 src（会误触 pause 把大屏停掉，进度也没了）
  if (alreadyLoaded && sameAsOutput) {
    silently(() => { if (!preview.paused) preview.pause(); });
    refreshProgressFromOutput();
    const rep = getOutputVideoReport();
    if (rep && preview.readyState >= 1) {
      try { preview.currentTime = Number(rep.t) || 0; } catch { /* ignore */ }
    }
    updatePlayBtn();
    paintVideoActive();
    paintMonitorTag();
    return;
  }

  preview.dataset.path = path;
  // 换源期间拉长静默，避免 loaded/pause 事件误控大屏
  silentUntil = performance.now() + 1200;
  mediaUrl(path)
    .then((u) => {
      if (current !== i || preview.dataset.path !== path) return;
      silentUntil = performance.now() + 800;
      if (preview.src !== u) preview.src = u;
      silently(() => { if (!autoplay) preview.pause(); });
      if (sameAsOutput) {
        const sync = () => {
          const rep = getOutputVideoReport();
          if (rep && preview.readyState >= 1) {
            try { preview.currentTime = Number(rep.t) || 0; } catch { /* ignore */ }
          }
          refreshProgressFromOutput();
        };
        if (preview.readyState >= 1) sync();
        else preview.addEventListener('loadedmetadata', sync, { once: true });
      }
    })
    .catch(() => {
      if (current !== i || preview.dataset.path !== path) return;
      silentUntil = performance.now() + 800;
      preview.src = convertSrc(path);
      silently(() => { if (!autoplay) preview.pause(); });
    });
  if (autoplay && !sameAsOutput) preview.play().catch(() => {});
  else silently(() => preview.pause());
  // 大屏有片时进度始终跟时钟；无大屏才用本地 0
  if (!refreshProgressFromOutput()) {
    setProg({ path, t: 0, d: durationOf(path) || 0, playing: !!autoplay });
    paintFromProg();
  }
  updatePlayBtn();
  paintVideoActive();
  paintMonitorTag();
  const onMeta = () => {
    const d = preview.duration;
    if (Number.isFinite(d) && d > 0) {
      rememberDuration(path, d);
      paintCardDuration(path, d);
      if (outputVideoIndex() < 0) {
        setProg({ path, t: preview.currentTime || 0, d, playing: !preview.paused });
        paintFromProg();
      } else {
        refreshProgressFromOutput();
      }
    }
  };
  preview.addEventListener('loadedmetadata', onMeta, { once: true });
}

function paintMonitorTag() {
  const tag = $('video-monitor-tag');
  if (!tag) return;
  if (outputIsMine() && videoIsOutputPlaying()) tag.textContent = '跟播预览';
  else if (outputIsMine()) tag.textContent = '大屏同片';
  else tag.textContent = '本地预览';
}

/** 程序内部的 play/pause（对时、面板隐藏）不转发给输出窗口 */
let silentUntil = 0;
const DRIFT_MAX = 0.4;

function silently(fn: () => void) {
  silentUntil = performance.now() + 400;
  fn();
}
function isSilent() { return performance.now() < silentUntil; }
function panelVisible() { return !!$('panel-video')?.classList.contains('active'); }
function outputIsMine() {
  return outputVideoIndex() >= 0 && current >= 0 && outputVideoIndex() === current;
}

/** 预览跟大屏对帧（静音暂停 + seek，避免双解码卡顿；画面仍会实时跟着走） */
let lastPreviewSeekAt = 0;
function syncPreviewToOutput(preview: HTMLVideoElement, rep: VideoTime | null, outPlaying: boolean) {
  if (!preview || !rep || current < 0 || videos[current] !== rep.path) return;
  preview.muted = true;
  preview.preload = 'metadata';
  // 预览还没切到大屏同片时先对齐 src
  if (preview.dataset.path !== rep.path) {
    preview.dataset.path = rep.path;
    mediaUrl(rep.path)
      .then((u) => {
        if (preview.dataset.path !== rep.path) return;
        preview.src = u;
        if (outPlaying && panelVisible()) silently(() => preview.play().catch(() => {}));
      })
      .catch(() => {
        if (preview.dataset.path !== rep.path) return;
        preview.src = convertSrc(rep.path);
        if (outPlaying && panelVisible()) silently(() => preview.play().catch(() => {}));
      });
    return;
  }
  const target = Number(rep.t) || 0;
  const now = performance.now();
  // 播放中静音顺序跟播（丝滑 60fps，不触发随机 seek 解码风暴），仅偏差超过 1.5s 才纠偏
  if (outPlaying && panelVisible()) {
    if (preview.paused && preview.readyState >= 1) {
      silently(() => preview.play().catch(() => {}));
    }
    if (preview.readyState < 1 || preview.seeking) return;
    const drift = Math.abs((preview.currentTime || 0) - target);
    if (drift > 1.5 && now - lastPreviewSeekAt > 2000) {
      lastPreviewSeekAt = now;
      try { preview.currentTime = target; } catch { /* ignore */ }
    }
  } else {
    if (!preview.paused) silently(() => preview.pause());
    if (preview.readyState < 1 || preview.seeking) return;
    const drift = Math.abs((preview.currentTime || 0) - target);
    if (drift > DRIFT_MAX && now - lastPreviewSeekAt > 300) {
      lastPreviewSeekAt = now;
      try { preview.currentTime = target; } catch { /* ignore */ }
    }
  }
}

/** 视频面板进度/状态跟随输出窗口（输出窗口是观众看到的，以它为准） */
function followOutput(rep: VideoTime | null, preview: HTMLVideoElement) {
  const out = getCurrentOutput();
  if (!rep || out.kind !== 'video' || rep.path !== out.path) return;
  const outPlaying = !rep.paused && !rep.ended;
  // 播完回报必须立刻采纳：否则 900ms 防抖会吞掉 ended，界面仍显示在播
  const guard = userGuardActive() && !rep.ended;

  // 校准时钟：用户刚点播/停时，只接受与乐观状态一致的回报，避免过期包把进度打回卡住
  if (guard) {
    if (outPlaying === (lastOutPlaying === true)) {
      setProg({ path: rep.path, t: rep.t, d: rep.d, playing: outPlaying });
    }
    // 状态不一致的过期包一律忽略；播放中时钟自行外推
  } else {
    setProg({ path: rep.path, t: rep.t, d: rep.d, playing: outPlaying });
    if (outPlaying !== lastOutPlaying) {
      lastOutPlaying = outPlaying;
      lastUiPlaying = outPlaying;
      updatePlayBtn();
      paintVideoActive();
    }
  }
  paintFromProg();
  updatePlayBtn();
  paintMonitorTag();
  if (!preview || !panelVisible()) return;
  if (guard) return;
  syncPreviewToOutput(preview, rep, outPlaying);
}

/** 推到大屏。opts.startAt 可强制从头；默认仅同片才沿用预览进度 */
function pushCurrent(outputSeq?: number | null, src: string | null = null, opts: {restart?: boolean; startAt?: number} = {}) {
  if (current < 0) return false;
  const preview = $('video-preview')!;
  const vol = $('video-volume')!;
  const path = videos[current];
  const samePreview = preview?.dataset?.path === path;
  const startAt = opts.startAt != null
    ? opts.startAt
    : (samePreview ? (preview.currentTime || 0) : 0);
  const loop = isVideoLoop(path);
  const ok = pushToOutput({
    kind: 'video',
    duration: durationOf(path) || (samePreview && Number.isFinite(preview.duration) ? preview.duration : 0),
    path,
    src: src || undefined, // 缺省回退 asset: 协议
    autoplay: true,
    loop,
    volume: balancedVolume(path, vol ? +vol.value : 0.9),
    startAt,
    restart: !!(opts.restart || opts.startAt === 0),
  }, outputSeq) !== false;
  paintVideoLoopBtn();
  if (!ok) return false;
  markReplayPlayed('video', path);
  // 视频页或遥控直接推有声视频时，通知音频模块自动淡出正在播的背景音乐（节目单走 activate 确认后再淡出）
  const outVol = vol ? +vol.value : 0.9;
  if (outputSeq == null && !isOutputFrozen() && (!Number.isFinite(outVol) || outVol > 0.02)) {
    document.dispatchEvent(new CustomEvent('sp:video-audible-started'));
  }
  warmNext(current);
  const btnPush = $('video-push')!;
  if (btnPush) {
    btnPush.textContent = '已在输出播放';
    setTimeout(() => (btnPush.textContent = '推送到输出'), 1200);
  }
  if (preview) {
    preview.muted = true;
    preview.dataset.path = path;
    if (panelVisible()) {
      if (opts.restart || opts.startAt === 0) {
        try { preview.currentTime = 0; } catch { /* ignore */ }
      }
      silently(() => preview.play().catch(() => {}));
    } else {
      silently(() => preview.pause());
    }
  }
  // 输出回报尚未到达时先乐观标「播放中」，并启动进度时钟
  userCtlAt = performance.now();
  lastOutPlaying = true;
  lastUiPlaying = true;
  setProg({
    path,
    t: startAt || 0,
    d: durationOf(path) || prog.d || 0,
    playing: true,
  });
  paintFromProg();
  updatePlayBtn();
  paintVideoActive();
  paintMonitorTag();
  return true;
}

function videoCardSelector(path: string) {
  return `.video-card[data-path="${CSS.escape(path)}"]`;
}

function guardVideoManualReplay(path: string) {
  if (!isReplayGuardOn() || !path) return false;
  const outIdx = outputVideoIndex();
  const outPath = outIdx >= 0 ? videos[outIdx] : null;
  if (outPath === path) return false;
  return guardReplayClick({
    scope: 'video',
    key: path,
    currentKey: outPath,
    label: getDisplayName(path),
    selectors: [videoCardSelector(path)],
  });
}

/** 切另一条并推大屏：先对齐预览 src，再推，避免带上旧片进度、减少闪一下 */
async function pushByIndex(i: number) {
  if (i < 0 || i >= videos.length) return false;
  const targetPath = videos[i];
  if (guardVideoManualReplay(targetPath)) return false;
  current = i;
  const path = targetPath;
  setPreviewTitle(path);
  fillVideoNote(path);
  paintVideoActive();
  const preview = $('video-preview')!;
  let src = null;
  try { src = await mediaUrl(path); } catch { src = null; }
  if (current !== i) return false;
  if (preview) {
    preview.muted = true;
    silently(() => preview.pause());
    const nextSrc = src || convertSrc(path);
    if (preview.dataset.path !== path || !preview.src) {
      preview.src = nextSrc;
      preview.dataset.path = path;
    }
  }
  return pushCurrent(null, src, { startAt: 0 });
}

function updatePlayBtn() {
  const btn = $('video-play')!;
  if (!btn) return;
  const playing = videoIsLivePlaying();
  btn.textContent = playing ? '⏸' : '▶';
  btn.title = playing ? '暂停（空格 / G）' : '播放（空格 / G）';
  if (playing !== lastUiPlaying) {
    lastUiPlaying = playing;
    paintVideoActive();
  }
  paintMonitorTag();
}


let lastAudibleVolume = 0.9;

function syncMonitorVolume(value: number) {
  const slider = $('monitor-volume');
  if (!slider) return;
  if (value > 0) lastAudibleVolume = value;
  const percent = Math.round(value * 100);
  slider.value = String(percent);
  slider.setAttribute('aria-valuetext', percent + '%');
  $('monitor-percent')!.textContent = percent + '%';
  const mute = $('monitor-mute')!;
  mute.setAttribute('aria-pressed', String(!percent));
  mute.title = percent ? '静音当前视频' : '恢复视频音量至 ' + Math.round(lastAudibleVolume * 100) + '%';
}

function initMonitorVideo() {
  const bar = $('monitor-video');
  if (!bar) return;
  const sync = () => {
    const out = getCurrentOutput();
    bar.classList.toggle('hidden', out.kind !== 'video');
    if (out.kind !== 'video') return;
    const projected = isOutputWindowOpen();
    const frozen = projected && isOutputFrozen();
    bar.classList.toggle('is-frozen', frozen);
    $('monitor-route')!.textContent = isPreviewPending() ? '预监' : frozen ? '冻结' : projected ? '投屏' : '本机';
    $('monitor-route')!.title = isPreviewPending() ? '仅预监，尚未切出' : frozen ? '大屏已冻结，解冻后可操作' :
      projected ? '输出窗口播放声音，主控静音' : '主控播放声音，未投屏';
    bar.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button,input').forEach(el => { el.disabled = frozen; });
    syncMonitorVolume(out.volume ?? Number($('video-volume')!.value));
  };
  for (const type of ['sp:output-changed','sp:output-pushed','sp:output-open-change','sp:output-freeze-change']) {
    document.addEventListener(type, sync);
  }
  $('monitor-volume')!.addEventListener('input', e => setVideoVolume(+(e.target as HTMLInputElement).value / 100));
  $('monitor-mute')!.addEventListener('click', () => {
    setVideoVolume(+$('monitor-volume')!.value ? 0 : lastAudibleVolume);
  });
  $('monitor-restart')!.addEventListener('click', () => restartVideo());
  bar.querySelectorAll<HTMLElement>('[data-skip]').forEach(btn => btn.addEventListener('click', () => {
    const live = getLiveVideoProgress();
    if (!live?.d) return toast('正在读取视频时长');
    const target = Math.max(0, Math.min(live.d, live.t + Number(btn.dataset.skip)));
    sendVideoControl('seek', target);
    setProg({ path: live.path, t: target, d: live.d, playing: live.playing });
    paintFromProg();
  }));
  bar.addEventListener('pointerup', e => {
    const control = (e.target as Element).closest<HTMLElement>('button,input');
    if (control) setTimeout(() => control.blur(), 0);
  });
  sync();
}

export function initVideo() {
  document.addEventListener('show-gain-change',paintVideoActive);
  initMonitorVideo();
  const preview = $('video-preview')!;
  const list = $('video-song-list') || $('video-list')!;
  const btnPlay = $('video-play')!;
  const btnPush = $('video-push')!;
  const btnStop = $('video-stop')!;
  const vol = $('video-volume')!;
  const bar = $('video-bar')!;
  // 旧版过小预览（如 120）自动抬到默认，避免监视器条太空
  const savedH = lsGet('sp.ui.videoSize', 200);
  if (typeof savedH === 'number' && savedH < 160) lsSet('sp.ui.videoSize', 200);
  bindViewZoom('video', { def: 200 });
  bindViewZoom('videoCard', { def: 176 });
  renderList();
  // 与 PPT/PDF 一致：有列表时自动选中第一条，避免「有数量却未选择」
  if (videos.length) {
    if (current < 0 || current >= videos.length) loadInPreview(0, false);
    else {
      setPreviewTitle(videos[current]);
      fillVideoNote(videos[current]);
    }
  } else {
    setPreviewTitle(null);
    fillVideoNote(null);
  }

  $('video-note-save')?.addEventListener('click', () => saveVideoNote());
  $('video-note')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveVideoNote();
    }
  });

  list?.addEventListener('contextmenu', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.audio-card, .video-card, .file-item');
    if (!item?.dataset.path) return;
    const path = item.dataset.path;
    showCtxMenu(e, [
      { label: '加入节目单', action: () => requestAddToProgram([path], 'video') },
      { sep: true },
      ...buildMoveFolderMenuItems('video', path, () => renderList()),
      { sep: true },
      { label: '上移', action: () => videoMoveBy(path, -1) },
      { label: '下移', action: () => videoMoveBy(path, 1) },
      { label: '移到最前', action: () => videoMoveTop(path) },
      { sep: true },
      { label: '从视频库移除', danger: true, action: () => removeVideoItem(path) },
    ]);
  });

  // 卡片拖拽排序（pointer 实现）：松手按插入位置落盘
  const videoDragCtl = bindCardDrag(list, {
    cardSelector: '.video-card',
    onReorder: (src, target, where) => {
      const i = videos.indexOf(src);
      if (i < 0) return;
      videos.splice(i, 1);
      let j = videos.indexOf(target);
      if (j < 0) videos.push(src);
      else {
        if (where === 'after') j += 1;
        videos.splice(j, 0, src);
      }
      saveVideos();
      renderList();
    },
  });

  list?.addEventListener('click', (e) => {
    if (videoDragCtl.consumeClickIfDragged()) return;
    const pushBtn = (e.target as Element).closest<HTMLElement>('[data-push]');
    if (pushBtn) {
      const i = +pushBtn.dataset.push!;
      // 该片已在大屏：⏸=暂停，⇥=继续；避免重推闪黑
      if (i === outputVideoIndex()) {
        if (videoIsOutputPlaying()) pauseOutputAndPreview();
        else resumeOutputIfCurrent();
        e.stopPropagation();
        return;
      }
      pushByIndex(i);
      e.stopPropagation();
      return;
    }
    const renameBtn = (e.target as Element).closest<HTMLElement>('[data-act="rename"]');
    const item = (e.target as Element).closest<HTMLElement>('.video-card, .song-row, .file-item');
    if ((e.target as Element).closest<HTMLElement>('[data-act="del"]') && item?.dataset.path) {
      removeVideoItem(item.dataset.path);
      return;
    }
    if (renameBtn && item?.dataset.path) {
      renameVideoItem(item.dataset.path);
      return;
    }
    // 单击只选中/加载预览，不自动播（大屏另有片时避免误控、双解码）
    if (item) loadInPreview(+item.dataset.i!, false);
  });

  // 双击视频卡片直接推大屏
  list?.addEventListener('dblclick', (e) => {
    if ((e.target as Element).closest<HTMLElement>('button')) return;
    const item = (e.target as Element).closest<HTMLElement>('.video-card, .song-row, .file-item');
    if (!item) return;
    e.preventDefault();
    pushByIndex(+item.dataset.i!);
  });

  $('video-search')?.addEventListener('input', (e) => {
    videoSearch = (e.target as HTMLInputElement).value || '';
    renderList();
  });
  $('video-dir-add')?.addEventListener('click', () => {
    promptAddFolder('video', { defaultName: '宣教视频', onDone: () => renderList() });
  });
  $('video-dir-rename')?.addEventListener('click', () => {
    promptRenameFolder('video', getSelectedFolder('video'), { onDone: () => renderList() });
  });
  $('video-dir-del')?.addEventListener('click', () => {
    promptRemoveFolder('video', getSelectedFolder('video'), { onDone: () => renderList() });
  });
  $('video-move-folder')?.addEventListener('change', (e) => {
    const fid = (e.target as HTMLInputElement).value;
    if (!fid || current < 0) { (e.target as HTMLInputElement).value = ''; return; }
    assignPath('video', videos[current], fid === FOLDER_UNCAT ? null : fid);
    (e.target as HTMLInputElement).value = '';
    renderList();
  });

  preview.addEventListener('timeupdate', () => {
    // 仅本地预览（大屏没片）时用预览进度；大屏有片一律走时钟
    if (outputVideoIndex() < 0) {
      setProg({
        path: videos[current] || '',
        t: preview.currentTime || 0,
        d: preview.duration || 0,
        playing: !preview.paused,
      });
      paintFromProg();
    }
    updatePlayBtn();
  });

  // 预览元素的 play/pause 不再转发大屏：换源/对帧会产生假 pause，会把大屏停掉、进度卡死。
  // 播停只走 toggleVideo / 空格 / 卡片 ⏸。
  preview.addEventListener('play', () => { updatePlayBtn(); });
  preview.addEventListener('pause', () => { updatePlayBtn(); });
  preview.addEventListener('ended', () => { updatePlayBtn(); });

  document.addEventListener('sp:output-video-time', (e) => followOutput((e as CustomEvent<VideoTime>).detail, preview));
  // 时钟外推：播放中每 250ms 刷新 UI，暂停/续播都连续，不依赖回报频率
  setInterval(() => {
    if (getCurrentOutput().kind !== 'video' && !prog.playing) return;
    if (!panelVisible() && document.hidden) return;
    paintFromProg();
  }, 250);

  const panel = $('panel-video');
  if (panel) {
    let wasVisible = panelVisible();
    new MutationObserver(() => {
      const vis = panelVisible();
      if (vis === wasVisible) return;
      wasVisible = vis;
      if (outputVideoIndex() < 0) return;
      if (!vis) {
        if (!preview.paused) silently(() => preview.pause());
      } else {
        // 切回视频页：立刻恢复进度显示并对帧
        refreshProgressFromOutput();
        followOutput(getOutputVideoReport(), preview);
        paintVideoActive();
        paintMonitorTag();
      }
    }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  }

  document.addEventListener('sp:module-change', (e) => {
    if ((e as CustomEvent<string>).detail !== 'video') return;
    refreshProgressFromOutput();
    followOutput(getOutputVideoReport(), preview);
  });

  btnPlay.addEventListener('click', () => toggleVideo());

  btnPush.addEventListener('click', async () => {
    // 预览选中的就是大屏那条且已暂停：继续播，不重载
    if (outputIsMine() && !videoIsOutputPlaying()) {
      resumeOutputIfCurrent();
      return;
    }
    if (current >= 0 && !outputIsMine() && guardVideoManualReplay(videos[current])) return;
    const src = current >= 0 ? await mediaUrl(videos[current]).catch(() => null) : null;
    pushCurrent(null, src);
  });
  btnStop.addEventListener('click', () => {
    silently(() => preview.pause());
    sendVideoControl('stop');
    clearOutput();
    lastOutPlaying = false;
    lastUiPlaying = false;
    clearProg();
    paintFromProg();
    updatePlayBtn();
    paintVideoActive();
  });

  $('video-loop')?.addEventListener('click', () => {
    const path = videos[current] || (getCurrentOutput().kind === 'video' ? getCurrentOutput().path : '');
    if (!path) return toast('请先选择一条视频');
    const on = toggleVideoLoopByPath(path);
    toast(on ? '已开启本视频循环播放' : '已关闭本视频循环播放');
    $('video-loop')?.blur();
  });

  const btnVideoGuard = $('video-replay-guard');
  btnVideoGuard?.addEventListener('click', () => {
    toggleReplayGuardState();
    btnVideoGuard.blur();
  });
  syncReplayGuardButton(btnVideoGuard);
  document.addEventListener('sp:replay-guard-changed', (e) => {
    if ((e as CustomEvent<{on?: boolean}>)?.detail?.on) {
      const outIdx = outputVideoIndex();
      resetReplayBucket('video', 'lib', outIdx >= 0 ? videos[outIdx] : null);
    }
    syncReplayGuardButton(btnVideoGuard);
    paintVideoActive();
  });

  // 视频预览原生 ended 兜底（部分微信/MP4 编码在 WebView2 下 loop 偶发停在末帧）
  preview?.addEventListener('ended', () => {
    const p = preview.dataset.path || videos[current] || '';
    if (preview.loop || (p && isVideoLoop(p))) {
      try { preview.currentTime = 0; preview.play().catch(() => {}); } catch { /* ignore */ }
    }
  });

  // 视频备注栏默认收起，小屏留出更多视频卡片空间
  const LS_VIDEO_NOTE = 'sp.video.dock.note';
  const vNoteBar = $('video-note-bar');
  const vNoteBtn = $('video-note-toggle');
  const applyVideoNoteToggle = () => {
    const show = !!lsGet(LS_VIDEO_NOTE, false);
    vNoteBar?.classList.toggle('hidden', !show);
    vNoteBtn?.classList.toggle('is-on', show);
  };
  vNoteBtn?.addEventListener('click', () => {
    lsSet(LS_VIDEO_NOTE, !lsGet(LS_VIDEO_NOTE, false));
    applyVideoNoteToggle();
  });
  applyVideoNoteToggle();

  vol.addEventListener('input', () => {
    setVideoVolume(+vol.value);
  });

  // 进度条支持拖拽寻址（拖动实时预览本地画面，松手再同步大屏）+ 悬停时间气泡
  const barTip = document.createElement('span');
  barTip.className = 'video-bar-tip hidden';
  bar.style.position = 'relative';
  bar.appendChild(barTip);

  const calcBarTime = (clientX: number) => {
    const p = readProg();
    const rep = getOutputVideoReport();
    const dur = p.d
      || (preview.duration > 0 ? preview.duration : 0)
      || (rep?.d! > 0 ? rep!.d : 0)
      || durationOf(videos[current]);
    if (!dur) return null;
    const r = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width)));
    return { t: ratio * dur, dur, ratio };
  };

  const applyLocalScrub = (info: NonNullable<ReturnType<typeof calcBarTime>>) => {
    userCtlAt = performance.now();
    setProg({
      path: getCurrentOutput().path || videos[current] || prog.path,
      t: info.t,
      d: info.dur,
      playing: lastOutPlaying === true || (outputVideoIndex() < 0 && preview && !preview.paused),
    });
    try { preview.currentTime = info.t; } catch { /* ignore */ }
    paintFromProg();
  };

  let barScrubbing = false;
  let lastScrubInfo: ReturnType<typeof calcBarTime> = null;
  bar.addEventListener('pointermove', (e) => {
    const info = calcBarTime(e.clientX);
    if (!info) { barTip.classList.add('hidden'); return; }
    const mm = Math.floor(info.t / 60);
    const ss = String(Math.floor(info.t % 60)).padStart(2, '0');
    barTip.textContent = `${mm}:${ss}`;
    barTip.style.left = `${(info.ratio * 100).toFixed(1)}%`;
    barTip.classList.remove('hidden');
    if (barScrubbing) {
      lastScrubInfo = info;
      applyLocalScrub(info);
    }
  });
  bar.addEventListener('pointerleave', () => {
    if (!barScrubbing) barTip.classList.add('hidden');
  });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const info = calcBarTime(e.clientX);
    if (!info) return;
    barScrubbing = true;
    lastScrubInfo = info;
    try { bar.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    applyLocalScrub(info);
  });
  const finishBarScrub = (e: PointerEvent) => {
    if (!barScrubbing) return;
    barScrubbing = false;
    try { bar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const info = calcBarTime(e.clientX) || lastScrubInfo;
    barTip.classList.add('hidden');
    if (!info) return;
    applyLocalScrub(info);
    if (getCurrentOutput().kind === 'video') sendVideoControl('seek', info.t);
  };
  bar.addEventListener('pointerup', finishBarScrub);
  bar.addEventListener('pointercancel', finishBarScrub);

  async function importVideoPaths(paths: string[]) {
    const raw = (paths || []).filter((p) => VIDEO_EXT.includes(fileExt(p)));
    const skipped = (paths || []).length - raw.length;
    if (!raw.length) {
      toast(skipped ? '当前是视频页，请拖入视频文件' : '没有可导入的视频');
      return 0;
    }
    const files = await ensureLocalMediaMany(raw, 'video');
    if (!files.length) return 0;
    let added = 0;
    let movedToDir = 0;
    for (const f of new Set(files)) {
      if (programOnly.delete(f)) {
        assignToSelectedFolder('video', f);
        added++;
        continue;
      }
      if (videos.includes(f)) {
        if (assignToSelectedFolder('video', f)) movedToDir++;
        continue;
      }
      videos.push(f);
      assignToSelectedFolder('video', f);
      added++;
    }
    saveVideos();
    if (videoSearch && !visibleVideos().some(it => it.path === files[0])) {
      videoSearch = '';
      if ($('video-search')) $('video-search')!.value = '';
    }
    renderList();
    revealImportedMedia('video', files[0]);
    if (current < 0 && videos.length) loadInPreview(0, false);
    const tip = added
      ? `已添加 ${added} 个到视频库（已存应用目录）`
      : (movedToDir ? `已归入当前目录（${movedToDir} 个）` : '已定位到视频库中的原文件');
    toast(skipped ? `${tip}（跳过 ${skipped} 个非视频）` : tip);
    return added;
  }

  document.addEventListener('sp:import-video', async () => {
    const files = await pickFiles([{ name: '视频', extensions: VIDEO_EXT }], '导入视频');
    if (!files.length) return;
    await importVideoPaths(files);
  });

  document.addEventListener('sp:drop-files', (e) => {
    if ((e as CustomEvent<{module: string}>).detail?.module !== 'video') return;
    importVideoPaths((e as CustomEvent<{paths: string[]}>).detail.paths || []);
  });

  document.addEventListener('sp:clear-list', () => {
    if (getActiveModule() !== 'video') return;
    const snap = libraryVideos();
    if (!snap.length) return;
    pushUndo(`清空视频列表（${snap.length} 个）`, () => restoreVideos(snap));
    videos = [];
    programOnly.clear();
    saveVideos();
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    current = -1;
    setPreviewTitle(null);
    fillVideoNote(null);
    sendVideoControl('stop');
    clearOutput();
    lastOutPlaying = false;
    lastUiPlaying = false;
    clearProg();
    paintFromProg();
    updatePlayBtn();
    renderList();
  });
}

/** 从头重新播放当前视频；G 连按两次用。大屏在播时只控输出，避免双解码卡顿 */
export function restartVideo() {
  const preview = $('video-preview')!;
  // 视频页可预选下一条。重播和暂停始终指向同一个输出，避免把预选片推上屏。
  const live = getLiveVideoProgress();
  const path = live?.path || videos[current];
  if (!path) {
    toast('请先选择视频');
    return false;
  }
  const samePreview = preview?.dataset.path === path;
  const dur = live?.d || (samePreview && preview.duration) || durationOf(path) || 0;
  userCtlAt = performance.now();
  setProg({ path, t: 0, d: dur, playing: true });
  paintFromProg();
  if (live) {
    if (samePreview) {
      preview.muted = true;
      try { preview.currentTime = 0; } catch { /* ignore */ }
      if (panelVisible()) silently(() => preview.play().catch(() => {}));
      else silently(() => preview.pause());
    }
    lastOutPlaying = true;
    lastUiPlaying = true;
    sendVideoControl('restart');
    updatePlayBtn();
    paintVideoActive();
  } else {
    if (samePreview) { try { preview.currentTime = 0; } catch { /* ignore */ } }
    mediaUrl(path).catch(() => null).then(src => {
      if (videos[current] === path && !hasOutputVideo()) pushCurrent(null, src, { startAt: 0, restart: true });
    });
  }
  toast('已重新播放');
  return true;
}

// 先用静音临时元素验证首帧，不替换正在播放的视频或输出预览。
export async function verifyVideoFrame(path: string, signal: AbortSignal | undefined) {
  const src = await mediaUrl(path).catch(() => null);
  signal?.throwIfAborted();
  const probe = document.createElement('video');
  probe.muted = true;
  probe.preload = 'auto';
  let timer: number | undefined, abort: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      abort = () => reject(signal!.reason);
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('视频首帧加载超时，请检查磁盘或网络')), 10000);
      probe.onloadeddata = () => probe.videoWidth ? resolve() : reject(new Error('视频没有可显示的画面'));
      probe.onerror = () => reject(new Error('视频缺失或无法解码，请检查文件和格式'));
      probe.src = src || convertSrc(path);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort!);
    probe.onloadeddata = probe.onerror = null;
    probe.removeAttribute('src');
    probe.load();
  }
}

/** 节目单/外部调用；opts.stay=true 时不切换 Tab */
export async function playByPath(path: string, opts: {stay?: boolean; outputSeq?: number; verify?: boolean; signal?: AbortSignal} = {}) {
  if (!opts.stay) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'video' }));
  }
  if (opts.verify && !(hasOutputVideo() && getCurrentOutput().path === path)) {
    await verifyVideoFrame(path, opts.signal);
    if (opts.outputSeq !== currentOutputSeq()) throw new Error('输出已被更新的节目取代');
  }
  let i = videos.indexOf(path);
  if (i < 0) {
    videos.push(path);
    if (opts.stay) programOnly.add(path);
    else saveVideos();
    i = videos.length - 1;
  } else if (!opts.stay && programOnly.delete(path)) {
    saveVideos();
  }
  loadInPreview(i, false);
  const out = getCurrentOutput();
  // 同一条已在大屏：直接重头播，避免再走 mediaUrl + 原地重推（startAt:0 会被忽略，看起来像没重放）
  if (out.kind === 'video' && out.path === path) {
    userCtlAt = performance.now();
    lastOutPlaying = true;
    lastUiPlaying = true;
    setProg({ path, t: 0, d: durationOf(path) || prog.d || 0, playing: true });
    sendVideoControl('restart');
    paintFromProg();
    updatePlayBtn();
    paintVideoActive();
    return true;
  }
  const src = await mediaUrl(path).catch(() => null);
  if (pushCurrent(opts.outputSeq, src, { startAt: 0, restart: true }) === false) {
    throw new Error('输出已被更新的节目取代');
  }
  warmNext(i);
}
