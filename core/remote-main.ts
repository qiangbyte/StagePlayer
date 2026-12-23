import type { Frame } from './stage.js';
import type { Slide, LyricShow } from './render.js';
type ThumbEntries = [key: string, source: string][];
export interface RemoteStatus {
  running: boolean; addr: string; code: string; qrSvg: string;
  clientConnected: boolean; clientCount: number; ipCandidates: string[];
}
export interface StandbyCommand {
  name: 'cueProgram' | 'cancelProgram' | 'takeProgram';
  eventId: string; id: string; version: number; clientId: number;
}
export type PeerStatus = Pick<RemoteStatus, 'running' | 'clientConnected' | 'clientCount'>;
export type RemoteCommand = {clientId: number} & (
  | StandbyCommand
  | {name: 'toggleBlack' | 'toggleFreeze' | 'toggleEmergency' | 'clearOutput' | 'prev' | 'next' | 'play'}
  | {name: 'switchModule'; module: 'program' | 'lyrics' | 'audio' | 'video' | 'ppt' | 'pdf'}
  | {name: 'jumpProgram'; id: string; index?: never}
  | {name: 'jumpProgram'; index: number; id?: never}
  | {name: 'jumpLyricLine' | 'jumpLyricSection' | 'jumpPage' | 'selectPptDoc' | 'selectPdfDoc'; index: number}
  | {name: 'playMedia'; path: string; kind: 'audio' | 'video'}
  | {name: 'setVolume' | 'seekMedia'; value: number}
  | {name: 'nudgeVolume'; delta: number}
  | {name: 'selectEvent' | 'selectLyricSong'; id: string}
  | {name: 'addStageNote'; text: string; color?: string}
);
export type RemoteState = ReturnType<typeof buildState>['state'];
import { enableRemotePreview, refreshRemotePreview, previewRevision } from './remote-preview.js';
import { sharedStandby, applyRemoteStandby } from './program-standby.js';
import { interruptionInfo, toggleEmergencyBg } from './stage-room.js';
import { showTiming } from './show-plan.js';
import { isReplayGuardOn } from './replay-guard.js';
// 手机 & Pad 远程控制主控侧：
// 接收 remote.rs 转发的演出动作（remote:cmd），并把实时状态与当前模块列表回推给手机 / Pad。
// 状态推送以事件驱动为主（预监、切出 / 走台变更），仅在远程服务运行时启用 500ms 兜底轮询。

import { emit, invoke, listen, toast, lsGet, lsSet } from './util.js';
import { uiConfirm } from './ui-dialog.js';
import {
  isPreviewPending, toggleBlack, isOutputBlack, clearOutput, getProgramOutput, isOutputFrozen, toggleFreeze, getLiveVideoProgress,
} from './output-main.js';
import { getActiveModule } from './workspace.js';
import {
  getAudioSnapshot, toggleAudio, audioStep, getAudioNeighbors,
  getAudioRemoteList, playByPath as playAudioByPath, setAudioVolume, nudgeAudioVolume, seekAudio,
} from './audio.js';
import {
  toggleVideo, videoStep, getVideoNeighbors,
  getVideoRemoteList, playByPath as playVideoByPath, setVideoVolume, nudgeVideoVolume, seekVideo,
} from './video.js';
import {
  programStep, programGo, programActiveType, programNowInfo, programNeighbors,
  getProgramRemoteList, programActivateById, programSelectEvent,
} from './program.js';
import {
  getLyricsRemoteState, lyricsJumpLine, lyricsJumpSection, lyricsStep, lyricsSelectSong,
} from './lyrics-show.js';
import { getPptRemoteState, pptNavigate, pptJumpPage, pptSelectDoc, getPptSlideRaster } from './ppt.js';
import { getPdfRemoteState, pdfNavigate, pdfJumpPage, pdfSelectDoc, getPdfThumbDataUrl, renderPdfThumbnail } from './pdf.js';
import { getCachedPdfThumb } from './program-thumbs.js';
import { getStageNotesSnapshot, addStageNoteFromRemote } from './stage-notes.js';

const $ = (id: string) => document.getElementById(id);
let lastState = '';
/** 仅在远程控制服务运行时才同步与轮询，空闲 0 开销 */
let remoteRunning = false;
let peerCount = 0;
let cueFeedback: {clientId: number; seq: number; message: string} | null = null;
let feedbackSeq = 0;

function updatePeerCount(st: PeerStatus | null) {
  const previous = peerCount;
  peerCount = Number(st?.clientCount) || (st?.clientConnected ? 1 : 0);
  syncRemotePolling();
  if (previous > 0 && peerCount > previous) refreshRemotePreview();
  if (remoteRunning && previous > 0 && peerCount < previous) {
    const dropped = previous - peerCount;
    const pill = $('btn-remote-pill');
    pill?.classList.add('is-warn');
    setTimeout(() => pill?.classList.remove('is-warn'), 4500);
    toast(
      peerCount === 0
        ? 'Pad 无线导播台已断开连接'
        : `有 ${dropped} 台 Pad 远控已断开（当前在线 ${peerCount} 台）`,
      3800,
    );
  }
  const el = document.getElementById('show-peers');
  if (el) el.textContent = peerCount ? '远控在线 ' + peerCount + ' 台' : '';
}
let pollTimer: number | null = null;
/** 粘性主控上下文：查看声压/讲话/转写时，遥控端仍延续刚才演播模块的控制对象 */
let stageMod = 'program';

const MODULE_LABEL: Record<string, string> = {
  program: '节目单',
  lyrics: '歌词',
  audio: '音频',
  video: '视频',
  ppt: '文稿',
  pdf: '文稿',
};

const regFiles = new Set<string>();
const regData = new Set<string>();
const MAX_REG_FILES = 2000;
const MAX_REG_DATA = 400;

function rememberRegKey(set: Set<string>, key: string, max: number): boolean {
  if (set.has(key)) {
    set.delete(key);
    set.add(key);
    return false;
  }
  while (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(key);
  return true;
}
const videoThumbCache = new Map<string, string>();
const videoThumbInflight = new Set<string>();
const pdfThumbCache = new Map<string, string>();
const pdfThumbQueued = new Set<string>();
const pdfThumbQueue: {path: string; page: number; key: string}[] = [];
let pdfThumbWorkerRunning = false;
let pdfThumbPushTimer = 0;
const MAX_PDF_THUMB_CACHE = 260;

function rememberPdfThumb(key: string, val: string) {
  if (pdfThumbCache.has(key)) pdfThumbCache.delete(key);
  pdfThumbCache.set(key, val);
  while (pdfThumbCache.size > MAX_PDF_THUMB_CACHE) {
    const oldest = pdfThumbCache.keys().next().value;
    if (oldest !== undefined) pdfThumbCache.delete(oldest);
  }
}

function schedulePdfThumbPush() {
  if (pdfThumbPushTimer) return;
  pdfThumbPushTimer = window.setTimeout(() => {
    pdfThumbPushTimer = 0;
    if (!remoteRunning) return;
    lastState = '';
    void pushState();
  }, 350);
}

function requestPdfThumbAsync(path: string, page = 0, priority = false) {
  if (!path || !remoteRunning || !peerCount) return;
  const p = Math.max(0, Number(page) || 0);
  const key = `${path}#${p}`;
  if (pdfThumbCache.has(key)) return;
  if (pdfThumbQueued.has(key)) {
    if (priority) {
      const idx = pdfThumbQueue.findIndex((j) => j.key === key);
      if (idx > 0) {
        const [job] = pdfThumbQueue.splice(idx, 1);
        pdfThumbQueue.unshift(job);
      }
    }
    return;
  }
  pdfThumbQueued.add(key);
  const job = { path, page: p, key };
  if (priority) pdfThumbQueue.unshift(job);
  else pdfThumbQueue.push(job);
  if (!pdfThumbWorkerRunning) void runPdfThumbWorker();
}

async function runPdfThumbWorker() {
  pdfThumbWorkerRunning = true;
  try {
    while (remoteRunning && peerCount > 0 && pdfThumbQueue.length) {
      const job = pdfThumbQueue.shift()!;
      if (pdfThumbCache.has(job.key)) {
        pdfThumbQueued.delete(job.key);
        continue;
      }
      const existing = getCachedPdfThumb(job.path, job.page) || getPdfThumbDataUrl(job.path, job.page);
      if (existing) {
        rememberPdfThumb(job.key, existing);
        pdfThumbQueued.delete(job.key);
        schedulePdfThumbPush();
        continue;
      }
      const ac = new AbortController();
      const timer = window.setTimeout(() => ac.abort(), 12000);
      try {
        const canvas = await renderPdfThumbnail(job.path, job.page, ac.signal);
        if (canvas) {
          let url = '';
          try {
            url = canvas.toDataURL('image/jpeg', 0.68);
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
          rememberPdfThumb(job.key, url);
          schedulePdfThumbPush();
        } else {
          rememberPdfThumb(job.key, '');
        }
      } catch {
        rememberPdfThumb(job.key, '');
      } finally {
        clearTimeout(timer);
        pdfThumbQueued.delete(job.key);
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  } finally {
    pdfThumbWorkerRunning = false;
  }
}

function clearPadPdfThumbsForPath(path: string) {
  if (!path) return;
  const prefix = `${path}#`;
  for (const key of [...pdfThumbCache.keys()]) {
    if (key.startsWith(prefix)) {
      const page = key.slice(prefix.length);
      regData.delete(shortKey('d', `pdf|${path}|${page}`));
      pdfThumbCache.delete(key);
    }
  }
  for (const key of [...pdfThumbQueued]) {
    if (key.startsWith(prefix)) pdfThumbQueued.delete(key);
  }
  for (let i = pdfThumbQueue.length - 1; i >= 0; i--) {
    if (pdfThumbQueue[i].path === path) pdfThumbQueue.splice(i, 1);
  }
}

function resolvePdfThumbForPad(path: string, page = 0, priority = false): string {
  const p = Math.max(0, Number(page) || 0);
  const hit = getCachedPdfThumb(path, p) || getPdfThumbDataUrl(path, p) || pdfThumbCache.get(`${path}#${p}`) || '';
  if (hit) return hit;
  requestPdfThumbAsync(path, p, priority);
  return '';
}

function shortKey(prefix: string, raw: string) {
  let h = 2166136261;
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}_${(h >>> 0).toString(36)}`;
}

function queueThumbFile(path: string, pendingFiles: ThumbEntries) {
  if (!path || !remoteRunning) return '';
  const key = shortKey('f', path);
  if (rememberRegKey(regFiles, key, MAX_REG_FILES)) {
    pendingFiles.push([key, path]);
  }
  return key;
}

function queueThumbData(idSeed: string, dataUrl: string, pendingData: ThumbEntries) {
  if (!dataUrl || !dataUrl.startsWith('data:image/') || !remoteRunning) return '';
  const key = shortKey('d', idSeed);
  if (rememberRegKey(regData, key, MAX_REG_DATA)) {
    pendingData.push([key, dataUrl]);
  }
  return key;
}

function queueThumbSource(source: string, seed: string, pendingFiles: ThumbEntries, pendingData: ThumbEntries) {
  if (!source || !remoteRunning) return '';
  const s = String(source).trim();
  if (!s) return '';
  if (s.startsWith('data:image/')) {
    return queueThumbData(seed || s.slice(0, 64), s, pendingData);
  }
  if (/^(https?:|asset:|blob:)/i.test(s)) return '';
  return queueThumbFile(s, pendingFiles);
}

const MAX_VIDEO_THUMB_CACHE = 120;
function rememberVideoThumb(path: string, val: string) {
  if (videoThumbCache.has(path)) videoThumbCache.delete(path);
  videoThumbCache.set(path, val);
  if (videoThumbCache.size > MAX_VIDEO_THUMB_CACHE) {
    const oldest = videoThumbCache.keys().next().value;
    if (oldest !== undefined) videoThumbCache.delete(oldest);
  }
}

function requestVideoThumbAsync(path: string) {
  if (!path || !remoteRunning || videoThumbCache.has(path) || videoThumbInflight.has(path)) return;
  videoThumbInflight.add(path);
  invoke('make_video_thumb', { path })
    .then((res) => {
      if (res) {
        rememberVideoThumb(path, res);
        lastState = '';
        pushState();
      } else {
        rememberVideoThumb(path, '');
      }
    })
    .catch(() => rememberVideoThumb(path, ''))
    .finally(() => videoThumbInflight.delete(path));
}

function syncRemotePolling() {
  const active = remoteRunning && peerCount > 0;
  enableRemotePreview(active);
  if (active) {
    if (!pollTimer) pollTimer = setInterval(pushState, 500);
    lastState = '';
    void pushState();
  } else {
    if (pdfThumbPushTimer) {
      clearTimeout(pdfThumbPushTimer);
      pdfThumbPushTimer = 0;
    }
    pdfThumbQueue.length = 0;
    pdfThumbQueued.clear();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!remoteRunning) {
      regFiles.clear();
      regData.clear();
      videoThumbCache.clear();
      pdfThumbCache.clear();
      lastState = '';
    }
  }
}

function setRemotePolling(running: boolean) {
  remoteRunning = !!running;
  syncRemotePolling();
}

function currentModule() {
  const active = getActiveModule();
  if (MODULE_LABEL[active]) stageMod = active;
  return active;
}

function remoteControlModule() {
  currentModule();
  return stageMod;
}

function fmtPos(sec: number) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function buildState() {
  // 讲台提词器与 Pad 直播状态始终读取 PGM（正在大屏播出的画面），绝不把手动预监/冻结时的后台找歌泄露给讲台。
  const cur = getProgramOutput() as Frame & {
    index?: number; total?: number; slide?: Slide & {text?: string}; secOf?: number[];
    sections?: LyricShow['sections']; verses?: {n?: number; text: string}[]; dataUrl?: string;
  };
  const snap = getAudioSnapshot();
  const now = programNowInfo();
  const mod = remoteControlModule();
  const frozen = isOutputFrozen();

  let kind = cur?.kind || '';
  let title = '';
  let detail = '';
  if (kind === 'audio') {
    title = cur?.title || snap.name || '';
    if (cur?.mode === 'lyrics' && Array.isArray(cur.lines)) {
      detail = String(cur.lines[cur.active!] || '').trim();
    }
    if (snap.path) {
      const dur = snap.duration > 0 ? ` / ${fmtPos(snap.duration)}` : '';
      detail = `${detail ? detail + '　' : ''}${fmtPos(snap.pos)}${dur}${snap.playing ? '' : ' · 已暂停'}`;
    }
  } else if (kind === 'video') {
    title = cur?.title || cur?.name || (cur?.path ? String(cur.path).split(/[/\\]/).pop() : '') || '';
    detail = title ? '视频输出' : '';
  } else if (kind === 'lyricshow') {
    title = cur?.title || '';
    detail = String(Array.isArray(cur?.lines) ? cur.lines[cur.active!] || '' : '').trim();
  } else if (kind === 'ppt' || kind === 'pdf') {
    title = cur?.name || cur?.title || '';
    if (Number.isInteger(cur?.index)) {
      detail = `第 ${cur.index! + 1} / ${cur.total} 页`;
    }
  } else if (kind === 'bible' || kind === 'blank' || kind === 'lobby') {
    title = cur?.title || cur?.ref || '';
  }

  let prev = null;
  let next = null;
  let nowName = now?.name || title || '';
  let step = now ? `${now.index}/${now.total}` : '';
  const interruption = mod === 'program' && interruptionInfo();
  if (mod === 'audio') {
    const nb = getAudioNeighbors();
    prev = nb.prev;
    next = nb.next;
    if (nb.now?.name) nowName = nb.now.name;
    if (nb.now?.index) step = `${nb.now.index}`;
  } else if (mod === 'video') {
    const nb = getVideoNeighbors();
    prev = nb.prev;
    next = nb.next;
    if (nb.now?.name) nowName = nb.now.name;
    if (nb.now?.index) step = `${nb.now.index}`;
  } else if (interruption) {
    nowName = interruption.title;
    step = interruption.step;
  } else {
    const nb = programNeighbors();
    prev = nb.prev;
    next = nb.next;
  }

  // 音视频实时进度与音量（供 Pad 触控进度条 / 音量推子）
  let media = null;
  const audioList = mod === 'audio' ? getAudioRemoteList() : null;
  const videoList = mod === 'video' ? getVideoRemoteList() : null;
  if (kind === 'video' || mod === 'video') {
    const lv = getLiveVideoProgress();
    const volEl = $('video-volume');
    media = {
      kind: 'video',
      pos: lv?.t || 0,
      duration: lv?.d || 0,
      volume: volEl ? +(volEl as HTMLInputElement).value : 1,
      playing: !!lv?.playing,
    };
  } else if (snap.path || mod === 'audio' || (mod === 'program' && programActiveType() === 'audio')) {
    const volEl = $('audio-volume');
    media = {
      kind: 'audio',
      pos: snap.pos || 0,
      duration: snap.duration || 0,
      volume: volEl ? +(volEl as HTMLInputElement).value : 1,
      playing: !!snap.playing,
    };
  }

  // 按当前模块附带 Pad 导播台列表数据 + 16:9 缩略图 key（图片走 /thumb/{key}，不进 WebSocket）
  const pendingFiles: ThumbEntries = [];
  const pendingData: ThumbEntries = [];

  let programPad = null;
  if (mod === 'program') {
    const rawPg = getProgramRemoteList();
    const rawItems = rawPg.items || [];
    const activePgIdx = rawItems.findIndex((x) => x.active);
    programPad = {
      ...rawPg,
      items: rawItems.map((it, idx) => {
        let thumbKey = '';
        if (it.type === 'image' && it.path) {
          thumbKey = queueThumbSource(it.path, `img|${it.path}`, pendingFiles, pendingData);
        } else if (it.type === 'ppt' && it.path) {
          const hit = getPptSlideRaster(it.path, it.page);
          if (hit?.raster) thumbKey = queueThumbSource(hit.raster, `ppt|${it.path}|${it.page}`, pendingFiles, pendingData);
        } else if (it.type === 'pdf' && it.path) {
          const near = activePgIdx >= 0 && Math.abs(idx - activePgIdx) <= 10;
          const u = resolvePdfThumbForPad(it.path, it.page, !!it.active || near);
          if (u) thumbKey = queueThumbSource(u, `pdf|${it.path}|${it.page}`, pendingFiles, pendingData);
        } else if (it.type === 'video' && it.path) {
          const vt = videoThumbCache.get(it.path);
          if (vt) thumbKey = queueThumbSource(vt, `vid|${it.path}`, pendingFiles, pendingData);
          else requestVideoThumbAsync(it.path);
        } else if (it.bgImage) {
          thumbKey = queueThumbSource(it.bgImage, `bg|${it.bgImage}`, pendingFiles, pendingData);
        }
        return {
          id: it.id,
          index: it.index,
          name: it.name,
          type: it.type,
          typeLabel: it.typeLabel,
          missing: it.missing,
          color: it.color,
          note: it.note,
          page: it.page,
          pages: it.pages,
          previewText: it.previewText,
          accent: it.accent,
          thumbKey,
          active: it.active,
          done: it.done,
          played: !!it.played,
        };
      }),
    };
  }

  let pptPad = null;
  if (mod === 'ppt') {
    const rawPpt = getPptRemoteState();
    pptPad = {
      docIndex: rawPpt.docIndex,
      name: rawPpt.name,
      page: rawPpt.page,
      total: rawPpt.total,
      docs: rawPpt.docs,
      slides: (rawPpt.slides || []).map((s) => ({
        index: s.index,
        thumbKey: s.raster ? queueThumbSource(s.raster, `ppts|${rawPpt.docIndex}|${s.index}`, pendingFiles, pendingData) : '',
        text: s.text || '',
      })),
    };
  }

  let pdfPad = null;
  if (mod === 'pdf') {
    const rawPdf = getPdfRemoteState();
    pdfPad = {
      docIndex: rawPdf.docIndex,
      name: rawPdf.name,
      page: rawPdf.page,
      total: rawPdf.total,
      docs: rawPdf.docs,
      pages: (rawPdf.thumbs || []).map((t) => {
        const near = Number.isInteger(rawPdf.page) && Math.abs(t.index - rawPdf.page) <= 10;
        const u = t.dataUrl || (rawPdf.path ? resolvePdfThumbForPad(rawPdf.path, t.index, near) : '');
        return {
          index: t.index,
          thumbKey: u ? queueThumbSource(u, `pdf|${rawPdf.path}|${t.index}`, pendingFiles, pendingData) : '',
        };
      }),
    };
  }

  let videoPad = null;
  if (videoList) {
    videoPad = {
      volume: videoList.volume,
      items: (videoList.items || []).map((it) => {
        let thumbKey = '';
        const vt = videoThumbCache.get(it.path);
        if (vt) thumbKey = queueThumbSource(vt, `vid|${it.path}`, pendingFiles, pendingData);
        else requestVideoThumbAsync(it.path);
        return { ...it, thumbKey };
      }),
    };
  }

  // 当前正在大屏输出的 16:9 画面缩略图（供 Pad 右侧监看窗）
  let nowThumbKey = '';
  if (kind === 'image' && cur?.path) {
    nowThumbKey = queueThumbSource(cur.path, `img|${cur.path}`, pendingFiles, pendingData);
  } else if (kind === 'ppt' && cur?.slide?.raster) {
    nowThumbKey = queueThumbSource(cur.slide.raster, `outppt|${cur.path}|${cur.index}|${cur.total}`, pendingFiles, pendingData);
  } else if (kind === 'pdf' && cur?.dataUrl) {
    const thumb = cur.path ? resolvePdfThumbForPad(cur.path, cur.index ?? 0, true) : cur.dataUrl;
    if (thumb) nowThumbKey = queueThumbSource(thumb, `outpdf|${cur.path}|${cur.index}|${cur.total}|${thumb.length}`, pendingFiles, pendingData);
  } else if (kind === 'video' && cur?.path) {
    const vt = videoThumbCache.get(cur.path);
    if (vt) nowThumbKey = queueThumbSource(vt, `vid|${cur.path}`, pendingFiles, pendingData);
    else requestVideoThumbAsync(cur.path);
  }

  const pad = {
    program: programPad,
    lyrics: mod === 'lyrics' || kind === 'lyricshow' ? getLyricsRemoteState() : null,
    audio: audioList,
    video: videoPad,
    ppt: pptPad,
    pdf: pdfPad,
    notes: getStageNotesSnapshot(),
  };

  // 走台 HUD：剩余秒 / 下一条预告（手机一眼能看）
  let remainSec = null;
  if (kind === 'audio' && snap?.duration > 0) {
    remainSec = Math.max(0, Math.floor(snap.duration - (snap.pos || 0)));
  } else if (kind === 'video') {
    const vLive = getLiveVideoProgress();
    if (vLive?.d! > 0) remainSec = Math.max(0, Math.floor(vLive!.d - (vLive!.t || 0)));
  }

  // 讲台提词器（Confidence Monitor）结构化当前段 + 下一段预告
  const prompter = (() => {
    let currentLabel = '';
    let currentLines: string[] = [];
    let nextLabel = '';
    let nextLines: string[] = [];
    let cleared = false;
    if (cur?.emergencyBg) {
      currentLabel = '应急背景';
      currentLines = [cur?.title, cur?.subtitle]
        .map((s) => String(s || '').trim())
        .filter((s) => s && s !== '应急背景');
      if (!currentLines.length && Array.isArray(cur?.lines)) {
        currentLines = cur.lines.map((s) => String(s || '').trim()).filter(Boolean);
      }
    } else if (kind === 'lyricshow' && Array.isArray(cur?.lines)) {
      const idx = Math.max(0, Number(cur.active) || 0);
      const secIdx = Array.isArray(cur.secOf) ? cur.secOf[idx] : -1;
      const sec = (secIdx >= 0 && Array.isArray(cur.sections)) ? cur.sections[secIdx] : null;
      const pageLike = cur.view === 'page' || sec?.type === 'bible';
      if (cur.cleared || !cur.lines.length) {
        cleared = true;
        currentLabel = '已清字幕';
        currentLines = [];
      } else if (pageLike && sec) {
        currentLabel = sec.name || '';
        currentLines = (cur.lines as string[]).slice(sec.start, sec.end).filter(Boolean);
      } else {
        const stepSize = Math.max(1, Number(cur.step) || 1);
        const end = sec ? Math.min(sec.end, idx + stepSize) : idx + stepSize;
        currentLabel = sec?.name || '';
        currentLines = (cur.lines as string[]).slice(idx, Math.max(idx + 1, end)).filter(Boolean);
      }
      if (!cleared) {
        if (pageLike && sec && Array.isArray(cur.sections) && cur.sections[secIdx + 1]) {
          const nSec = cur.sections[secIdx + 1];
          nextLabel = nSec.name ? `下一段 · ${nSec.name}` : '下一段';
          nextLines = (cur.lines as string[]).slice(nSec.start, nSec.end).filter(Boolean).slice(0, 4);
        } else if (!pageLike) {
          const stepSize = Math.max(1, Number(cur.step) || 1);
          const nextStart = sec ? Math.min(sec.end, idx + stepSize) : idx + stepSize;
          const nSlice = (cur.lines as string[]).slice(nextStart, nextStart + 2).filter(Boolean);
          if (nSlice.length) {
            nextLabel = '下一句';
            nextLines = nSlice;
          }
        }
      }
    } else if (kind === 'bible') {
      currentLabel = cur?.ref || cur?.title || '圣经经文';
      if (Array.isArray(cur?.verses) && cur.verses.length) {
        currentLines = cur.verses.map((v) => `${v.n ? v.n + ' ' : ''}${v.text || ''}`.trim()).filter(Boolean);
      } else if (cur?.text) {
        currentLines = String(cur.text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      }
    } else if (kind === 'audio' && cur?.mode === 'lyrics' && Array.isArray(cur.lines)) {
      const idx = Math.max(0, Number(cur.active) || 0);
      currentLabel = cur.title || snap.name || '歌词';
      if (cur.lines[idx]) currentLines = [String(cur.lines[idx]).trim()];
      if (cur.lines[idx + 1]) {
        nextLabel = '下一句';
        nextLines = [String(cur.lines[idx + 1]).trim()];
      }
    } else if (kind === 'ppt' || kind === 'pdf') {
      currentLabel = (Number.isInteger(cur?.index) && cur?.total! > 0)
        ? `第 ${cur.index! + 1} / ${cur.total} 页`
        : (kind.toUpperCase());
      const rawTxt = String(cur?.slide?.text || cur?.text || '').trim();
      currentLines = rawTxt
        ? rawTxt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 6)
        : [title || nowName || '演示文稿'];
    } else if (kind === 'blank' || kind === 'lobby') {
      currentLabel = kind === 'lobby' ? '开场页' : '文字页';
      currentLines = [cur?.title, cur?.subtitle].map((s) => String(s || '').trim()).filter(Boolean);
    } else if (title || nowName) {
      currentLabel = MODULE_LABEL[mod] || '';
      currentLines = [title || nowName];
    }

    if (!nextLines.length && next?.name) {
      nextLabel = `下一条 #${next.index || ''}`.trim();
      nextLines = [next.name];
    }
    return {
      title: title || nowName || '',
      currentLabel,
      currentLines,
      nextLabel,
      nextLines,
      cleared,
    };
  })();

  return {
    state: {
      collaboration: { peers: peerCount, cue: sharedStandby(), timing: showTiming(), feedback: cueFeedback },
      previewRevision: previewRevision(),
      black: isOutputBlack(),
      frozen,
      emergency: !!cur?.emergencyBg,
      replayGuard: isReplayGuardOn(),
      outKind: kind,
      module: mod,
      moduleLabel: MODULE_LABEL[mod] || mod,
      programType: programActiveType() || '',
      now: {
        name: isPreviewPending() ? '预监 · ' + nowName : nowName,
        step,
        show: now?.show || MODULE_LABEL[mod] || '',
        kind,
        title,
        detail,
        thumbKey: nowThumbKey,
        playing: !!snap.playing || (kind === 'video' && cur?.autoplay !== false),
        remainSec,
      },
      prev,
      next,
      media,
      pad,
      prompter,
      hud: {
        remainSec,
        nextName: next?.name || '',
        nextIndex: next?.index || null,
        frozen,
        black: isOutputBlack(),
      },
    },
    pendingFiles,
    pendingData,
  };
}

let pushInFlight = false;
let pushDirty = false;
async function pushState() {
  if (!remoteRunning) return;
  if (pushInFlight) {
    pushDirty = true;
    return;
  }
  pushInFlight = true;
  try {
    do {
      pushDirty = false;
      const { state, pendingFiles, pendingData } = buildState();
      const encoded = JSON.stringify(state);
      if (encoded === lastState && !pendingFiles.length && !pendingData.length) break;
      // 必须先等 Rust 侧把新缩略图写进 /thumb 缓存，再把状态发给 Pad，彻底消除首帧 404 问号；
      // 大批量 PDF 缩略图分片注册，避免单次 IPC 过大阻塞主线程或饿死状态推送。
      if (pendingFiles.length) {
        await invoke('remote_register_thumb_files', { entries: pendingFiles }).catch(() => {});
      }
      if (pendingData.length) {
        for (let i = 0; i < pendingData.length; i += 6) {
          if (!remoteRunning) return;
          await invoke('remote_register_thumb_data', { entries: pendingData.slice(i, i + 6) }).catch(() => {});
        }
      }
      if (!remoteRunning) return;
      if (encoded !== lastState) {
        lastState = encoded;
        emit('sp-remote-state', state).catch(() => {});
      }
    } while (pushDirty && remoteRunning);
  } finally {
    pushInFlight = false;
  }
}

function switchToModule(m: string) {
  if (!MODULE_LABEL[m]) return;
  stageMod = m;
  document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: m }));
  toast(`已切换到${MODULE_LABEL[m]}`, 1800);
  lastState = '';
  pushState();
}

async function toggleFreezeFromRemote() {
  const next = (await toggleFreeze())?.frozen;
  if (next == null) return;
  toast(next ? '已冻结大屏输出' : '已解冻大屏输出', 1800);
}

let prevRemoteClients = 0;
let remoteWaitingSince = 0;
let remoteWaitTick = 0;
let remoteWaitLongToastAt = 0;
let lastRemoteWaitCode = '';

function ensureRemoteWaitTick() {
  if (remoteWaitTick) return;
  remoteWaitTick = setInterval(() => {
    if (!remoteWaitingSince) {
      clearInterval(remoteWaitTick);
      remoteWaitTick = 0;
      return;
    }
    invoke('remote_status').then(paintRemotePill).catch(() => {});
  }, 1000);
}

function paintRemotePill(st: RemoteStatus | null) {
  const pill = $('btn-remote-pill');
  if (!pill) return;
  const running = !!st?.running;
  const cnt = Number(st?.clientCount) || (st?.clientConnected ? 1 : 0);
  if (running && prevRemoteClients > 0 && cnt === 0) {
    pill.classList.add('is-warn');
    toast('遥控已断开 · 手机/Pad 可能已离线', 4000);
    setTimeout(() => pill.classList.remove('is-warn'), 5000);
  }
  prevRemoteClients = running ? cnt : 0;
  pill.classList.toggle('is-on', running);
  pill.classList.toggle('is-linked', running && cnt > 0);
  pill.classList.toggle('is-waiting', running && cnt === 0);
  if (!running) {
    remoteWaitingSince = 0;
    lastRemoteWaitCode = '';
    pill.classList.remove('is-warn', 'is-waiting');
    pill.textContent = '手机遥控';
    pill.title = '点此打开设置并启动手机遥控（同一 Wi‑Fi 扫码）';
  } else if (cnt > 0) {
    remoteWaitingSince = 0;
    lastRemoteWaitCode = '';
    pill.classList.remove('is-warn', 'is-waiting');
    pill.textContent = cnt > 1 ? `遥控 · ${cnt} 台` : '遥控已连';
    pill.title = `配对码 ${st.code || ''} · ${st.addr || ''}（点开设置）`;
  } else {
    if (!remoteWaitingSince) {
      remoteWaitingSince = Date.now();
      remoteWaitLongToastAt = 0;
      ensureRemoteWaitTick();
    }
    lastRemoteWaitCode = String(st.code || '').trim();
    const sec = Math.max(0, Math.floor((Date.now() - remoteWaitingSince) / 1000));
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    const code = lastRemoteWaitCode ? ` · 码 ${lastRemoteWaitCode}` : '';
    pill.textContent = `等待手机 ${m}:${String(r).padStart(2, '0')}${code}`;
    pill.title = `${st.addr || '等待手机连接'} · 单击复制配对码 / 再点设置可看二维码`;
    if (sec >= 180 && Date.now() - remoteWaitLongToastAt > 90000) {
      remoteWaitLongToastAt = Date.now();
      toast('仍在等待手机遥控接入 · 点顶栏可复制配对码', 3500);
    }
  }
}

/** 设置面板的远程块：启动 / 停止 / 地址与配对码展示 */
function initRemotePanel() {
  const btnToggle = $('btn-remote-toggle');
  const openRemoteSettings = () => {
    $('btn-settings')?.click();
    setTimeout(() => {
      document.querySelector<HTMLElement>('[data-pop-tab="audio"]')?.click();
      document.querySelector<HTMLElement>('[data-lan-scene="phone"]')?.click();
    }, 40);
  };

  async function refresh() {
    const st = await invoke('remote_status').catch(() => null);
    const running = !!st?.running;
    updatePeerCount(st);
    setRemotePolling(running);
    paintRemotePill(st);
    if (btnToggle) {
      btnToggle.textContent = running ? '停止远程控制' : '启动远程控制';
      btnToggle.classList.toggle('danger', running);
    }
    $('remote-info')?.classList.toggle('hidden', !running);
    if (!running || !st) return;
    if ($('remote-addr')) $('remote-addr')!.textContent = st.addr || '（启动中…）';
    if ($('remote-code')) $('remote-code')!.textContent = st.code || '';
    if ($('remote-qr')) $('remote-qr')!.innerHTML = st.qrSvg || '';
    const clientEl = $('remote-client');
    if (clientEl) {
      const cnt = Number(st.clientCount) || (st.clientConnected ? 1 : 0);
      clientEl.classList.toggle('hidden', cnt <= 0);
      clientEl.textContent = cnt > 1 ? `· 已连接 ${cnt} 台设备` : '· 设备已连接';
    }
    if (!st.addr) setTimeout(refresh, 600);
  }

  btnToggle?.addEventListener('click', async () => {
    const st = await invoke('remote_status').catch(() => null);
    if (st?.running) {
      await invoke('remote_stop').catch(() => {});
      toast('远程控制已停止');
    } else {
      if (!lsGet('sp.remote.startAck', false)) {
        const ok = await uiConfirm(
          '将在本机开启手机遥控服务（同一 Wi‑Fi 可扫码控制走台 / 黑屏）。\n请确认现场网络可信；启动后可用配对码限制接入。',
          { title: '启动手机遥控', okText: '启动', cancelText: '取消' },
        );
        if (!ok) return;
        lsSet('sp.remote.startAck', true);
      }
      const started = await invoke('remote_start').catch((err) => {
        toast('启动失败：' + (err?.message || err), 6000);
        return null;
      });
      if (started) {
        const code = started.code ? ` · 配对码 ${started.code}` : '';
        toast(`远程控制已启动${code}：手机 / Pad 连同一 Wi‑Fi，扫码或输入地址`, 6000);
      }
    }
    refresh();
  });

  $('btn-remote-pill')?.addEventListener('click', async () => {
    const pill = $('btn-remote-pill');
    if (pill?.classList.contains('is-waiting') && lastRemoteWaitCode) {
      try {
        await navigator.clipboard.writeText(lastRemoteWaitCode);
        toast(`已复制配对码 ${lastRemoteWaitCode}`, 2200);
        return;
      } catch { /* fall through */ }
    }
    openRemoteSettings();
  });
  $('btn-settings')?.addEventListener('click', () => setTimeout(refresh, 150));
  listen('sp-remote-status', () => refresh()).catch(() => {});
  refresh();
}

export function initRemote() {
  listen('remote:cmd', (e) => {
    const p = e?.payload || ({} as {name?: undefined});
    const name = p.name;
    const mod = remoteControlModule();
    switch (name) {
      case 'cueProgram':
      case 'cancelProgram':
      case 'takeProgram': {
        const allowed = mod === 'program' && !document.querySelector<HTMLElement>('dialog[open], .sp-modal-mask:not(.hidden)');
        const ok = allowed && applyRemoteStandby(p);
        cueFeedback = { clientId: p.clientId, seq: ++feedbackSeq,
          message: ok ? '' : '主控状态已变化或操作不可用，请核对最新预选' };
        break;
      }
      case 'toggleBlack': toggleBlack(); break;
      case 'toggleFreeze': toggleFreezeFromRemote(); break;
      case 'toggleEmergency': toggleEmergencyBg(); break;
      case 'clearOutput': clearOutput(true); break;
      case 'switchModule':
        switchToModule(p.module);
        return;
      case 'prev':
        if (mod === 'audio') audioStep(-1);
        else if (mod === 'video') videoStep(-1);
        else if (mod === 'lyrics') lyricsStep(-1);
        else if (mod === 'ppt') pptNavigate(-1);
        else if (mod === 'pdf') pdfNavigate(-1);
        else programStep(-1);
        break;
      case 'next':
        if (mod === 'audio') audioStep(1);
        else if (mod === 'video') videoStep(1);
        else if (mod === 'lyrics') lyricsStep(1);
        else if (mod === 'ppt') pptNavigate(1);
        else if (mod === 'pdf') pdfNavigate(1);
        else programStep(1);
        break;
      case 'play':
        if (mod === 'audio') toggleAudio();
        else if (mod === 'video') toggleVideo();
        else if (mod === 'lyrics') lyricsStep(1);
        else if (mod === 'ppt') pptNavigate(1);
        else if (mod === 'pdf') pdfNavigate(1);
        else programGo();
        break;
      case 'jumpProgram':
        programActivateById(p.id, Number.isInteger(p.index) ? p.index! : null);
        break;
      case 'jumpLyricLine':
        lyricsJumpLine(p.index);
        break;
      case 'jumpLyricSection':
        lyricsJumpSection(p.index);
        break;
      case 'jumpPage':
        if (mod === 'ppt') pptJumpPage(p.index);
        else if (mod === 'pdf') pdfJumpPage(p.index);
        break;
      case 'playMedia':
        if (p.kind === 'video') playVideoByPath(p.path);
        else playAudioByPath(p.path);
        break;
      case 'setVolume': {
        const curKind = getProgramOutput()?.kind;
        if (curKind === 'video' || mod === 'video') setVideoVolume(p.value);
        else setAudioVolume(p.value);
        break;
      }
      case 'nudgeVolume': {
        const curKind = getProgramOutput()?.kind;
        if (curKind === 'video' || mod === 'video') nudgeVideoVolume(p.delta);
        else nudgeAudioVolume(p.delta);
        break;
      }
      case 'seekMedia': {
        const curKind = getProgramOutput()?.kind;
        if (curKind === 'video' || mod === 'video') seekVideo(p.value);
        else seekAudio(p.value);
        break;
      }
      case 'selectEvent':
        if (!document.body.classList.contains('live-locked')) programSelectEvent(p.id);
        break;
      case 'selectLyricSong':
        lyricsSelectSong(p.id);
        break;
      case 'selectPptDoc':
        pptSelectDoc(p.index);
        break;
      case 'selectPdfDoc':
        pdfSelectDoc(p.index);
        break;
      case 'addStageNote':
        if (addStageNoteFromRemote(p.text, p.color)) toast('Pad 已添加一条演出备忘', 2000);
        break;
      default: return;
    }
    lastState = '';
    pushState();
  }).catch(() => {});

  for (const type of ['sp:output-changed', 'sp:output-pushed', 'sp:output-black-change', 'sp:output-freeze-change', 'sp:replay-guard-changed']) {
    document.addEventListener(type, () => {
      refreshRemotePreview();
      if (remoteRunning && peerCount) pushState();
    });
  }
  document.addEventListener('sp:replace-media-doc', (e) => {
    const d = e.detail;
    if (d?.oldPath) clearPadPdfThumbsForPath(d.oldPath);
    if (d?.newPath && d.newPath !== d.oldPath) clearPadPdfThumbsForPath(d.newPath);
    if (remoteRunning) {
      lastState = '';
      void pushState();
    }
  });
  document.addEventListener('sp:program-changed', () => {
    if (remoteRunning && peerCount) {
      lastState = '';
      void pushState();
    }
  });
  document.addEventListener('sp:module-change', () => {
    lastState = '';
    pushState();
  });

  document.addEventListener('sp:program-transition', () => queueMicrotask(pushState));
  document.addEventListener('sp:standby-changed', () => queueMicrotask(pushState));
  invoke('remote_status').then((st) => { updatePeerCount(st); setRemotePolling(!!st?.running); }).catch(() => {});
  listen('sp-remote-status', (e) => {
    updatePeerCount(e?.payload);
    if (typeof e?.payload?.running === 'boolean') setRemotePolling(e.payload.running);
    if (e?.payload?.clientConnected) {
      lastState = '';
      pushState();
    }
  }).catch(() => {});
  initRemotePanel();
}
