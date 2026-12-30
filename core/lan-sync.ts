import type { Frame, Picture } from './stage.js';
import type { Slide, LyricShow } from './render.js';
type CaptionPage = Picture<'lyricshow'>;
type Style = NonNullable<LyricShow['style']>;
export interface LanStatus {
  running: boolean; ip: string; ipCandidates: string[]; port: number; pin: string;
  name: string; clients: number; hasPack: boolean; packName: string; packSize: number;
}
type LanMessage =
  | {type: 'hello'; name: string; black: boolean}
  | {type: 'output'; seq: number; frozen?: boolean; force?: boolean; payload: Frame; cleared?: boolean}
  | {type: 'clear-sub'; cleared: boolean}
  | {type: 'black'; black: boolean}
  | {type: 'pack-ready'; name: string; size: number};
// 局域网双机联动（LAN Sync）：
// - 主控机（A 机）：毫秒级广播当前画面与黑屏状态给局域网从机；支持一键推送当前整场包（含素材）
// - 从机（B 机）：支持「🟢 直播绿幕字幕跟随（接 BMD 导播台，非字幕自动清字留纯绿幕）」与「🖥 主备镜像跟随（接视频矩阵）」，随时一键开关或暂停跟随

import { appLog, invoke, listen, lsGet, lsSet, toast } from './util.js';
import {
  pushToOutput,
  claimOutputSeq,
  setOutputBlack,
  isCurrentOutput, getProgramOutput, isPreviewPending,
  isOutputBlack,
  isOutputFrozen,
  isOutputWindowOpen,
} from './output-main.js';
import { exportShowPackToPath, importShowPackFromPath } from './program-io.js';
import { getCurrentProgramEvent, appendImportedProgramEvent } from './program.js';
import { bibleChromaLines, compactChromaLines, sliceLyricChromaWindow } from './chroma-format.js';
import { emitBus } from './sp-bus.js';
import { captionPacket, monitorHost, receiveCaption } from './lan-caption.js';

type LanElement<K extends string> = K extends `btn-lan-${string}` ? HTMLButtonElement : K extends 'lan-role' | 'lan-slave-mode' | 'lan-chroma-layout'
  ? HTMLSelectElement : K extends 'lan-master-pin' | 'lan-slave-host' | 'lan-slave-port' | 'lan-slave-pin'
  | 'lshow-chroma-bottom' | 'lshow-text-color' | 'lan-chroma-scale' | 'lan-chroma-bottom' ? HTMLInputElement : HTMLElement;
const $ = <K extends string>(id: K) => document.getElementById(id) as LanElement<K> | null;

const LS_CFG = 'sp.lanSync.cfg';

let cfg = {
  role: 'off', // 'off' | 'master' | 'slave'
  pin: '',
  host: '',
  port: 19830,
  slaveMode: 'chroma', // 'chroma' | 'mirror'
};

let masterStatus: Pick<LanStatus, "running" | "ip" | "port" | "clients"> & Partial<LanStatus> = { running: false, ip: '', port: 0, clients: 0 };
let slaveWs: WebSocket | null = null;
let slaveConnected = false;
let slavePaused = false;
let slaveReconnectTimer = 0;
let slaveMasterName = '';
let applyingRemote = false;
let lastPackNotice: Extract<LanMessage, {type: 'pack-ready'}> | null = null;
let pendingRemoteOutput: Frame | null = null;
let pendingRemoteBlack = false;
let remoteSeq = 0, appliedCaption: CaptionPage | null = null, captionTimer = 0;

// 合并快速翻页和拖动字号时的回传，不在主控本地推屏。
function queueCaption() {
  if (cfg.role !== 'slave' || !slaveConnected || captionTimer) return;
  captionTimer = setTimeout(() => {
    captionTimer = 0;
    if (!slaveConnected || slaveWs?.readyState !== WebSocket.OPEN) return;
    const state = slavePaused ? 'paused' : cfg.slaveMode !== 'chroma' ? 'mirror'
      : isOutputFrozen() ? 'frozen' : isOutputBlack() || isPreviewPending() || !isCurrentOutput(appliedCaption!) ? 'local'
      : pendingRemoteBlack ? 'black' : subCleared ? 'clear' : 'live';
    const packet = captionPacket(remoteSeq, state, isOutputWindowOpen(), state === 'live' ? appliedCaption : null);
    try { slaveWs.send(packet); } catch { /* 心跳负责重连 */ }
  }, 55);
}
let subCleared = false;
let subClearedSince = 0;
let subClearTick = 0;
let subClearLongToastAt = 0;
let slavePausedSince = 0;
let slavePauseTick = 0;
let slavePauseLongToastAt = 0;
let masterWaitSince = 0;
let masterWaitTick = 0;
let masterWaitLongToastAt = 0;

function ensureMasterWaitTick() {
  if (masterWaitTick) return;
  masterWaitTick = setInterval(() => {
    if (!masterStatus.running || (masterStatus.clients || 0) > 0) {
      clearInterval(masterWaitTick);
      masterWaitTick = 0;
      return;
    }
    paintUi();
    const sec = Math.floor((Date.now() - masterWaitSince) / 1000);
    if (sec >= 180 && Date.now() - masterWaitLongToastAt > 90000) {
      masterWaitLongToastAt = Date.now();
      toast('仍在等待从机接入 · 点顶栏可复制配对码', 3500);
    }
  }, 1000);
}

function setSlavePaused(on: boolean) {
  const next = !!on;
  if (next && !slavePaused) {
    slavePausedSince = Date.now();
    slavePauseLongToastAt = 0;
    ensureSlavePauseTick();
  }
  if (!next) slavePausedSince = 0;
  slavePaused = next;
}

function ensureSlavePauseTick() {
  if (slavePauseTick) return;
  slavePauseTick = setInterval(() => {
    if (!slavePaused) {
      clearInterval(slavePauseTick);
      slavePauseTick = 0;
      return;
    }
    paintUi();
    const sec = Math.floor((Date.now() - slavePausedSince) / 1000);
    if (sec >= 180 && Date.now() - slavePauseLongToastAt > 90000) {
      slavePauseLongToastAt = Date.now();
      toast('仍暂停跟随主控 · 点顶栏恢复', 3500);
    }
  }, 1000);
}
function loadCfg() {
  const saved = lsGet(LS_CFG, null) as typeof cfg | null;
  if (saved && typeof saved === 'object') {
    cfg = {
      role: ['off', 'master', 'slave'].includes(saved.role) ? saved.role : 'off',
      pin: String(saved.pin || '').trim(),
      host: String(saved.host || '').trim(),
      port: Number(saved.port) || 19830,
      slaveMode: saved.slaveMode === 'mirror' ? 'mirror' : 'chroma',
    };
  }
}

function saveCfg() {
  lsSet(LS_CFG, cfg);
}

function fmtSizeMB(bytes: number) {
  const n = Number(bytes) || 0;
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** 生成纯绿幕空字幕帧（BMD 抠像专用：清字但保持纯绿底 #00b140，绝不闪黑） */
function makeEmptyChromaPayload(): CaptionPage {
  return {
    kind: 'lyricshow',
    songId: '__lan_chroma_empty__',
    title: '',
    lines: [''],
    secOf: [0],
    sections: [{ name: '', type: 'verse', start: 0, end: 1 }],
    active: 0,
    view: 'page',
    step: 1,
    bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
    style: {
      scale: 1,
      font: 'fzchs',
      anim: 'none',
      showLabel: false,
      showTitle: false,
      textColor: '#ffffff',
      chromaBox: false,
    },
  };
}

/** 从 PPT 单页（slide.overlay 或 slide.text_boxes）提取干净字幕行，自动过滤常见页眉水印与纯页码 */
function extractPptSubtitleLines(slide: Slide) {
  if (!slide || typeof slide !== 'object') return [];
  const raw = [];
  if (slide.overlay?.text) {
    for (const ln of String(slide.overlay.text).split(/\r?\n/)) {
      const t = ln.trim();
      if (t) raw.push(t);
    }
  } else {
    const boxes = Array.isArray(slide.text_boxes) ? [...slide.text_boxes] : [];
    // 按页面从上到下排序
    boxes.sort((a, b) => (Number(a?.y) || 0) - (Number(b?.y) || 0));
    for (const tb of boxes) {
      for (const ln of tb?.lines || []) {
        const t = String(ln?.text || '').replace(/\s+/g, ' ').trim();
        if (t) raw.push(t);
      }
    }
  }
  // 通用过滤：任意教会的页眉/水印（如“XX基督教会 / XX CHURCH”）与纯页码
  const NOISE_RE = /^(.{0,18}(基督教会|教堂|教会)|[a-z\s·•\-]{2,42}church|church|\d{1,3}\s*\/\s*\d{1,3}|\d{1,3})$/i;
  const seen = new Set<string>();
  const out = [];
  for (const t of raw) {
    if (NOISE_RE.test(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function readLyricsStyle() {
  return (lsGet('sp.lyrics.style', null) || lsGet('sp.lshow.style', {}) || {}) as Style;
}

/** 把主控推送的任意载荷转换为「直播绿幕下三分之一字幕」载荷 */
function toChromaSubtitlePayload(p: Frame | null, isBlack: boolean): CaptionPage {
  if (isBlack || !p || !p.kind || p.emergencyBg) return makeEmptyChromaPayload();
  const savedStyle = readLyricsStyle();
  const textColor = /^#[0-9a-fA-F]{6}$/.test(String(savedStyle.textColor || '')) ? savedStyle.textColor : '#ffffff';
  const chromaLayout = ['pair', 'stack', 'single'].includes(savedStyle.chromaLayout!) ? savedStyle.chromaLayout! : 'pair';
  const baseStyle = {
    scale: Number(savedStyle.scale) || 1,
    font: savedStyle.font || 'fzchs',
    anim: 'none',
    letterSpacing: Number(savedStyle.letterSpacing) || 0,
    lineHeight: Number(savedStyle.lineHeight) || 1.35,
    showLabel: false,
    showTitle: false,
    textColor,
    chromaBox: !!savedStyle.chromaBox,
    chromaBottom: Number.isFinite(+savedStyle.chromaBottom!) ? +savedStyle.chromaBottom! : 4.5,
    chromaLayout,
  };

  if (p.kind === 'lyricshow') {
    const srcLines = Array.isArray(p.lines) ? p.lines : [];
    const activeIdx = Math.max(0, Math.min(srcLines.length - 1, p.active! | 0));
    const si = Array.isArray(p.secOf) ? (p.secOf[activeIdx] | 0) : 0;
    const sec = Array.isArray(p.sections) ? p.sections[si] : null;
    const isCover = sec?.type === 'cover';

    // 非封面：按段内固定页（4句→2行，2句→1行）稳定跟随，翻句不抖动、不错位重配
    if (!isCover && chromaLayout !== 'stack' && srcLines.length) {
      const win = sliceLyricChromaWindow(p, chromaLayout);
      if (!win) return makeEmptyChromaPayload();
      const { lines, blockIndex } = win;
      return {
        kind: 'lyricshow',
        // 带上段号与页块号，翻页/换歌必变，同页 4 句内保持稳定不闪烁
        songId: `__lan_live_${p.songId || ''}_${si}_b${blockIndex}_${chromaLayout}__`,
        title: p.title || '',
        lines,
        secOf: lines.map(() => 0),
        sections: [{ name: sec?.name || '', type: sec?.type || 'verse', start: 0, end: lines.length }],
        active: 0,
        view: 'page',
        step: 1,
        bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
        style: { ...(p.style || {}), ...baseStyle },
      };
    }

    return {
      ...p,
      bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
      style: { ...(p.style || {}), ...baseStyle },
    };
  }

  if (p.kind === 'bible') {
    const ref = String(p.refFull || p.ref || p.title || '').trim();
    const lines = bibleChromaLines(p, chromaLayout);
    if (!lines.length) return makeEmptyChromaPayload();
    return {
      kind: 'lyricshow',
      songId: `__lan_bible_${ref}_${chromaLayout}__`,
      title: ref,
      lines,
      secOf: lines.map(() => 0),
      sections: [{ name: '经文', type: 'bible', start: 0, end: lines.length }],
      active: 0,
      view: 'page',
      step: 1,
      bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
      style: baseStyle,
    };
  }

  if (p.kind === 'ppt') {
    const rawLines = extractPptSubtitleLines(p.slide);
    const lines = compactChromaLines(rawLines, chromaLayout);
    if (!lines.length) return makeEmptyChromaPayload();
    return {
      kind: 'lyricshow',
      songId: `__lan_ppt_${p.path || ''}_${p.page ?? p.index ?? 0}_${chromaLayout}__`,
      title: '',
      lines,
      secOf: lines.map(() => 0),
      sections: [{ name: '', type: 'verse', start: 0, end: lines.length }],
      active: 0,
      view: 'page',
      step: 1,
      bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
      style: baseStyle,
    };
  }

  if (p.kind === 'audio' && p.mode === 'lyrics' && Array.isArray(p.lines) && p.lines.length) {
    const activeIdx = Math.max(0, Math.min(p.lines.length - 1, p.active! | 0));
    const win = chromaLayout === 'pair' ? 2 : 1;
    const rawLines = p.lines
      .slice(activeIdx, Math.min(p.lines.length, activeIdx + win))
      .map((item) => (typeof item === 'string' ? item : String(item?.text || '')).trim())
      .filter(Boolean);
    const lines = compactChromaLines(rawLines, chromaLayout);
    if (!lines.length) return makeEmptyChromaPayload();
    return {
      kind: 'lyricshow',
      songId: `__lan_audio_lrc_${p.title || ''}_${activeIdx}_${chromaLayout}__`,
      title: p.title || '',
      lines,
      secOf: lines.map(() => 0),
      sections: [{ name: '', type: 'verse', start: 0, end: lines.length }],
      active: 0,
      view: 'page',
      step: 1,
      bg: { mode: 'chroma', color: '#00b140', anim: false, speed: 24, dim: 0, image: '', video: '' },
      style: baseStyle,
    };
  }

  // PDF / 图片 / 视频 / 音频 / 黑屏 / 清屏：自动清字留纯绿幕，让导播台干净露出摄像机画面
  return makeEmptyChromaPayload();
}

/** 主控机在广播前把本机文件路径注册成局域网 HTTP URL，供镜像从机拉取 */
async function rewritePayloadForLan(payload: Frame) {
  if (!payload || typeof payload !== 'object') return payload;
  const copy: Frame = JSON.parse(JSON.stringify(payload));
  const regPath = async (rawPath: string) => {
    if (!rawPath || typeof rawPath !== 'string') return null;
    if (/^(https?:|asset:|data:|blob:)/i.test(rawPath)) {
      try {
        const url = new URL(rawPath);
        const asset = url.hostname === 'asset.localhost' || (url.protocol === 'asset:' && url.hostname === 'localhost');
        if (!asset) return rawPath;
        let local = decodeURIComponent(url.pathname);
        if (/^\/[A-Za-z]:/.test(local)) local = local.slice(1);
        if (!local || local === rawPath) return rawPath;
        rawPath = local;
      } catch {
        return rawPath;
      }
    }
    try {
      return await invoke('lan_sync_register_media', { path: rawPath });
    } catch {
      return null;
    }
  };

  if (copy.kind === 'ppt' && copy.slide && typeof copy.slide === 'object') {
    if (copy.slide.raster) {
      const u = await regPath(copy.slide.raster);
      if (u) copy.slide.raster = u;
    }
    if (copy.slide.background) {
      const u = await regPath(copy.slide.background);
      if (u) copy.slide.background = u;
    }
    if (Array.isArray(copy.slide.pictures)) {
      for (const pic of copy.slide.pictures) {
        if (pic?.src) {
          const u = await regPath(pic.src);
          if (u) pic.src = u;
        }
      }
    }
  }
  let stagedPage = false;
  if ((copy.kind === 'image' || copy.kind === 'pdf') && copy.dataUrl) {
    try {
      const url = await invoke('lan_sync_stage_image', { dataUrl: copy.dataUrl });
      if (url) {
        copy.src = url;
        delete (copy as {dataUrl?: string}).dataUrl;
        stagedPage = true;
      }
    } catch { /* 落盘失败时仍发原 data URL */ }
  }
  if (!stagedPage && (copy.kind === 'image' || copy.kind === 'pdf') && !copy.dataUrl && copy.path) {
    const url = await regPath(copy.path);
    if (url) copy.src = url;
  }
  if (copy.bgImage) {
    const url = await regPath(String(copy.bgImage));
    if (url) copy.bgImage = url;
  }
  if (copy.kind === 'video' && copy.path) {
    let file = copy.path;
    try {
      const playable = await invoke('ensure_playable_video', { path: copy.path });
      if (typeof playable === 'string' && playable) file = playable;
    } catch { /* 转码失败时仍尝试原文件 */ }
    const url = await regPath(file);
    if (url) copy.src = url;
    // 镜像从机静音跟播，避免双机同时出声回啸
    copy.volume = 0;
  }
  if (copy.kind === 'lyricshow' && copy.bg) {
    if (copy.bg.mode === 'image' && copy.bg.image) {
      const url = await regPath(copy.bg.image);
      if (url) copy.bg.image = url;
    }
    if (copy.bg.mode === 'video' && copy.bg.video) {
      const url = await regPath(copy.bg.video);
      if (url) copy.bg.video = url;
    }
  }
  return copy;
}

let masterBroadcastSeq = 0;

async function broadcastOutputFromMaster({ preserveClear = false } = {}) {
  if (cfg.role !== 'master' || !masterStatus.running || applyingRemote) return;
  const payload = getProgramOutput();
  const seq = ++masterBroadcastSeq;
  // 主控翻到新页/新行时自动解除「间隙清字」状态，让从机直播字幕自然恢复
  if (subCleared && !preserveClear) {
    markSubCleared(false);
    paintUi();
  }
  try {
    let wire = payload;
    try {
      wire = await rewritePayloadForLan(payload);
    } catch {
      wire = payload;
    }
    // 异步媒体注册期间若主控已翻到更新的一页，丢弃旧页，绝不倒退覆盖
    if (seq !== masterBroadcastSeq || cfg.role !== 'master' || !masterStatus.running) return;
    const frozen = isOutputFrozen();
    // 兼容旧版镜像从机，冻结时补发的也是已切出的 PGM。
    const force = frozen;
    const msg = JSON.stringify({
      type: 'output',
      seq,
      payload: wire,
      cleared: subCleared,
      chromaKey: '#00b140',
      frozen,
      force: !!force,
    });
    monitorHost(true, masterStatus.clients, seq);
    await invoke('lan_sync_broadcast', { msgJson: msg, isOutput: true, black: null });
    appLog(
      'INFO',
      'lan-master',
      `broadcast seq=${seq} kind=${payload?.kind || 'none'} song=${payload?.songId || ''} active=${payload?.active ?? '-'} frozen=${frozen} force=${!!force}`,
    );
    return true;
  } catch (err) {
    appLog('ERROR', 'lan-master', `broadcast failed: ${(err as Error)?.message || err}`);
  }
}

function markSubCleared(on: boolean) {
  const next = !!on;
  if (next && !subCleared) {
    subClearedSince = Date.now();
    subClearLongToastAt = 0;
    ensureSubClearTick();
  }
  if (!next) subClearedSince = 0;
  subCleared = next;
}

function ensureSubClearTick() {
  if (subClearTick) return;
  subClearTick = setInterval(() => {
    if (!subCleared) {
      clearInterval(subClearTick);
      subClearTick = 0;
      return;
    }
    paintUi();
    const sec = Math.floor((Date.now() - subClearedSince) / 1000);
    if (sec >= 45 && Date.now() - subClearLongToastAt > 60000) {
      subClearLongToastAt = Date.now();
      toast('直播清字已超过 45 秒 · 点顶栏恢复或翻下一页', 3500);
    }
  }, 1000);
}

let lastClearUiSig = '';
function notifyClearSubState() {
  const sig = `${cfg.role}|${masterStatus.running ? 1 : 0}|${masterStatus.clients}|${!!slaveWs ? 1 : 0}|${cfg.slaveMode}|${subCleared ? 1 : 0}`;
  if (sig === lastClearUiSig) return;
  lastClearUiSig = sig;
  document.dispatchEvent(new CustomEvent('sp:lan-clear-sub-change'));
}

export function getLanClearSubState() {
  return {
    masterRunning: cfg.role === 'master' && !!masterStatus.running,
    clients: masterStatus.clients || 0,
    slaveChroma: cfg.role === 'slave' && !!slaveWs && cfg.slaveMode === 'chroma',
    cleared: !!subCleared,
  };
}

export function toggleLanClearSub() {
  if (cfg.role === 'master' && masterStatus.running) {
    broadcastClearSubFromMaster(!subCleared);
    toast(subCleared ? '已清空从机直播字幕（现场大屏不变，翻下一页自动恢复）' : '已恢复从机直播字幕');
    return { handled: true, cleared: subCleared };
  }
  if (cfg.role === 'slave' && cfg.slaveMode === 'chroma') {
    markSubCleared(!subCleared);
    applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
    paintUi();
    toast(subCleared ? '已清空本机绿幕字幕（翻下一页自动恢复）' : '已恢复绿幕字幕');
    return { handled: true, cleared: subCleared };
  }
  return { handled: false, cleared: false };
}

async function broadcastClearSubFromMaster(cleared: boolean) {
  markSubCleared(cleared);
  paintUi();
  if (cfg.role !== 'master' || !masterStatus.running) return;
  try {
    const msg = JSON.stringify({ type: 'clear-sub', cleared: subCleared });
    await invoke('lan_sync_broadcast', { msgJson: msg, isOutput: false, black: null, clearSub: subCleared });
  } catch { /* ignore */ }
}

async function broadcastBlackFromMaster(black: boolean) {
  if (cfg.role !== 'master' || !masterStatus.running || applyingRemote) return;
  try {
    const msg = JSON.stringify({ type: 'black', black: !!black });
    await invoke('lan_sync_broadcast', { msgJson: msg, isOutput: false, black: !!black });
  } catch { /* ignore */ }
}

function applyRemoteState(payload: Frame | null, black: boolean) {
  if (cfg.role !== 'slave' || slavePaused) {
    appLog('INFO', 'lan-slave', `skip apply role=${cfg.role} paused=${slavePaused}`);
    return;
  }
  applyingRemote = true;
  try {
    if (cfg.slaveMode === 'chroma') {
      // 直播绿幕字幕模式：始终不盖黑幕；间隙清字 / 黑屏 / 非字幕页均转成纯绿幕空字帧
      if (isOutputBlack()) setOutputBlack(false);
      let chromaPayload = subCleared
        ? makeEmptyChromaPayload()
        : toChromaSubtitlePayload(payload, black);
      if (!chromaPayload || chromaPayload.songId === '__lan_chroma_empty__') {
        // 保持纯绿，不要闪黑
        chromaPayload = makeEmptyChromaPayload();
      }
      appliedCaption = chromaPayload;
      pushToOutput(chromaPayload, claimOutputSeq(), undefined, { direct: true });
      appLog(
        'INFO',
        'lan-slave',
        `apply chroma srcKind=${payload?.kind || 'none'} srcActive=${payload?.active ?? '-'} outSong=${chromaPayload.songId || ''} lines=${chromaPayload.lines?.length || 0} cleared=${subCleared} black=${!!black}`,
      );
    } else {
      // 主备镜像模式：完整同步画面与黑屏
      if (payload) pushToOutput(payload, claimOutputSeq(), undefined, { direct: true });
      setOutputBlack(!!black);
      appLog(
        'INFO',
        'lan-slave',
        `apply mirror kind=${payload?.kind || 'none'} active=${payload?.active ?? '-'} black=${!!black}`,
      );
    }
  } finally {
    applyingRemote = false;
  }
}

function paintUi() {
  monitorHost(cfg.role === 'master' && masterStatus.running, masterStatus.clients, masterBroadcastSeq);
  queueCaption();
  const roleSel = $('lan-role');
  const masterBox = $('lan-master-box');
  const slaveBox = $('lan-slave-box');
  const masterBtn = $('btn-lan-master-toggle');
  const masterStat = $('lan-master-status');
  const slaveBtn = $('btn-lan-slave-toggle');
  const slavePauseBtn = $('btn-lan-slave-pause');
  const slaveStat = $('lan-slave-status');
  const pill = $('btn-lan-pill');
  const clearSubBtn = $('btn-lan-clear-sub');
  const slaveClearBtn = $('btn-lan-slave-clear-sub');
  const chromaTune = $('lan-chroma-tune');

  if (roleSel && roleSel.value !== cfg.role) roleSel.value = cfg.role;
  masterBox?.classList.toggle('hidden', cfg.role !== 'master');
  slaveBox?.classList.toggle('hidden', cfg.role !== 'slave');
  chromaTune?.classList.toggle('hidden', cfg.slaveMode !== 'chroma');

  if (slaveClearBtn) {
    slaveClearBtn.textContent = subCleared ? '恢复字幕' : '🧹 清字幕';
    slaveClearBtn.classList.toggle('active', subCleared);
  }
  if (clearSubBtn) {
    const showClear =
      (cfg.role === 'master' && masterStatus.running && masterStatus.clients > 0) ||
      (cfg.role === 'slave' && !!slaveWs && cfg.slaveMode === 'chroma');
    clearSubBtn.classList.toggle('hidden', !showClear);
    clearSubBtn.classList.toggle('is-paused', subCleared);
    if (subCleared && subClearedSince) {
      const sec = Math.max(0, Math.floor((Date.now() - subClearedSince) / 1000));
      const m = Math.floor(sec / 60);
      const r = sec % 60;
      clearSubBtn.textContent = `清字 ${m}:${String(r).padStart(2, '0')} · 点恢复`;
      clearSubBtn.title = '直播绿幕字幕已清 · 点击恢复（翻下一页也会自动恢复）';
    } else {
      clearSubBtn.textContent = subCleared ? '🟢 恢复直播字' : '🧹 直播清字';
      clearSubBtn.title = '仅清空直播绿幕字幕（保持纯绿底、不影响现场大屏），翻下一页自动恢复（快捷键 Alt+K）';
    }
  }
  notifyClearSubState();

  if (masterBtn) {
    masterBtn.textContent = masterStatus.running ? '关闭主控服务' : '开启主控服务';
    masterBtn.classList.toggle('danger', masterStatus.running);
    masterBtn.classList.toggle('primary', !masterStatus.running);
  }
  if (masterStat) {
    masterStat.textContent = masterStatus.running
      ? `运行中 · ${masterStatus.ip}:${masterStatus.port}${masterStatus.pin ? ` · 配对码 ${masterStatus.pin}` : ' · 无配对码'} · 已连 ${masterStatus.clients} 台从机${
        Array.isArray(masterStatus.ipCandidates) && masterStatus.ipCandidates.length > 1
          ? ` · 本机网卡 ${masterStatus.ipCandidates.join(' / ')}`
          : ''
      }`
      : '未开启（开启后同局域网另一台电脑可自动发现并跟随翻页）';
  }

  const pushBtn = $('btn-lan-push-pack');
  if (pushBtn) pushBtn.disabled = !masterStatus.running;

  if (slaveBtn) {
    const active = !!slaveWs;
    slaveBtn.textContent = active ? '断开主控' : '连接主控';
    slaveBtn.classList.toggle('danger', active);
    slaveBtn.classList.toggle('primary', !active);
  }
  if (slavePauseBtn) {
    slavePauseBtn.classList.toggle('hidden', !slaveWs);
    slavePauseBtn.textContent = slavePaused ? '恢复跟随' : '暂停跟随';
    slavePauseBtn.classList.toggle('active', slavePaused);
  }
  if (slaveStat) {
    if (!slaveWs) {
      slaveStat.textContent = '未连接（点「扫描局域网」或手动填主控 IP 连接）';
    } else if (!slaveConnected) {
      slaveStat.textContent = `正在重连 ${cfg.host}:${cfg.port}…（画面已保持最后一帧不动）`;
    } else if (slavePaused) {
      slaveStat.textContent = `已连接 ${slaveMasterName || cfg.host} · 已暂停跟随（当前可本地独立操作）`;
    } else {
      const mTxt = cfg.slaveMode === 'chroma' ? '🟢 直播绿幕字幕跟随中' : '🖥 主备镜像跟随中';
      slaveStat.textContent = `已连接 ${slaveMasterName || cfg.host} · ${mTxt}`;
    }
  }

  // 顶栏状态胶囊：关闭时隐藏，开启时一目了然（人话状态）
  if (pill) {
    if (cfg.role === 'master' && masterStatus.running) {
      pill.classList.remove('hidden', 'is-warn', 'is-paused', 'is-idle');
      pill.classList.add('is-master');
      pill.classList.remove('is-slave');
      const n = masterStatus.clients || 0;
      const pin = masterStatus.pin || cfg.pin || '';
      const pinBit = pin ? ` · 码 ${pin}` : '';
      if (n > 0) {
        masterWaitSince = 0;
        pill.classList.remove('is-waiting');
        pill.textContent = `已连接 · ${n} 台${pinBit}`;
      } else {
        if (!masterWaitSince) {
          masterWaitSince = Date.now();
          masterWaitLongToastAt = 0;
          ensureMasterWaitTick();
        }
        pill.classList.add('is-waiting');
        const sec = Math.max(0, Math.floor((Date.now() - masterWaitSince) / 1000));
        const m = Math.floor(sec / 60);
        const r = sec % 60;
        pill.textContent = `等待从机 ${m}:${String(r).padStart(2, '0')}${pinBit}`;
      }
      pill.title = pin
        ? `局域网主控 ${masterStatus.ip}:${masterStatus.port} · 配对码 ${pin}（点击复制配对码）`
        : `局域网主控已开启（${masterStatus.ip}:${masterStatus.port}），点此打开设置`;
    } else if (cfg.role === 'slave' && slaveWs) {
      masterWaitSince = 0;
      pill.classList.remove('hidden', 'is-master');
      pill.classList.add('is-slave');
      pill.classList.toggle('is-warn', !slaveConnected);
      pill.classList.toggle('is-paused', slaveConnected && slavePaused);
      if (!slaveConnected) {
        pill.textContent = '已掉线 · 重连中';
        pill.title = '与主控机断线，画面已保持不动，正在自动重连';
      } else if (slavePaused) {
        if (slavePausedSince) {
          const sec = Math.max(0, Math.floor((Date.now() - slavePausedSince) / 1000));
          const m = Math.floor(sec / 60);
          const r = sec % 60;
          pill.textContent = `已暂停 · ${m}:${String(r).padStart(2, '0')}`;
        } else {
          pill.textContent = '已暂停跟随';
        }
        pill.title = '点击恢复跟随主控机翻页';
      } else {
        pill.textContent = cfg.slaveMode === 'chroma' ? '从机跟随中 · 绿幕' : '从机跟随中 · 镜像';
        pill.title = '点击可临时暂停/恢复跟随（本地接管）';
      }
    } else if (document.documentElement.getAttribute('data-hide-feat_livestream') == null) {
      // 功能已开但尚未配置主从：弱提示，避免礼拜日模式里完全看不见
      pill.classList.remove('hidden', 'is-master', 'is-slave', 'is-warn', 'is-paused');
      pill.classList.add('is-idle');
      pill.textContent = '直播 · 去配置';
      pill.title = '点此打开设置 → 副机直播字幕 / 主从机联动';
    } else {
      pill.classList.add('hidden');
      pill.classList.remove('is-idle');
    }
  }
}

async function startMaster() {
  const pin = ($('lan-master-pin')?.value || cfg.pin || '').trim();
  cfg.pin = pin;
  saveCfg();
  try {
    masterStatus = await invoke('lan_sync_start_master', { pin, name: null });
    toast(`局域网主控已开启：${masterStatus.ip}:${masterStatus.port}`, 4500);
    // 立即写入当前画面，刚连上的从机能立刻同步
    await broadcastOutputFromMaster();
    await broadcastBlackFromMaster(isOutputBlack());
  } catch (err) {
    toast('开启局域网主控失败：' + ((err as Error)?.message || err), 6000);
  }
  paintUi();
}

async function stopMaster() {
  try {
    masterStatus = await invoke('lan_sync_stop_master');
    masterBroadcastSeq++;
  } catch { /* ignore */ }
  paintUi();
}

let slavePingTimer = 0;
let slaveLastRxAt = 0;

function stopSlaveHeartbeat() {
  if (slavePingTimer) {
    clearInterval(slavePingTimer);
    slavePingTimer = 0;
  }
}

function disconnectSlave(silent = false) {
  clearTimeout(captionTimer);
  captionTimer = 0;
  remoteSeq = 0;
  appliedCaption = pendingRemoteOutput = null;
  clearTimeout(slaveReconnectTimer);
  slaveReconnectTimer = 0;
  stopSlaveHeartbeat();
  if (slaveWs) {
    try {
      slaveWs.onopen = null;
      slaveWs.onclose = null;
      slaveWs.onerror = null;
      slaveWs.onmessage = null;
      slaveWs.close();
    } catch { /* ignore */ }
    slaveWs = null;
  }
  slaveConnected = false;
  slaveMasterName = '';
  if (!silent) toast('已断开局域网联动');
  paintUi();
}

function connectSlave() {
  const host = ($('lan-slave-host')?.value || cfg.host || '').trim();
  const port = Number($('lan-slave-port')?.value || cfg.port || 19830) || 19830;
  const pin = ($('lan-slave-pin')?.value || cfg.pin || '').trim();
  if (!host) return toast('请先扫描或输入主控机局域网 IP');
  cfg.host = host;
  cfg.port = port;
  cfg.pin = pin;
  saveCfg();

  disconnectSlave(true);
  const q = pin ? `?pin=${encodeURIComponent(pin)}` : '';
  const url = `ws://${host}:${port}/ws${q}`;

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    toast('连接主控失败：' + ((err as Error)?.message || err), 5000);
    paintUi();
    return;
  }
  slaveWs = ws;
  slaveConnected = false;
  paintUi();

  ws.onopen = () => {
    if (slaveWs !== ws) return;
    slaveConnected = true;
    slaveLastRxAt = Date.now();
    stopSlaveHeartbeat();
    // 每 4 秒发心跳；14 秒未收到任何响应判定半开死链并自动重连
    slavePingTimer = setInterval(() => {
      if (slaveWs !== ws) { stopSlaveHeartbeat(); return; }
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - slaveLastRxAt > 14000) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      queueCaption();
      try { ws.send('ping'); } catch {
        try { ws.close(); } catch { /* ignore */ }
      }
    }, 4000);
    toast(`已连接局域网主控 ${host}:${port}`);
    appLog('INFO', 'lan-slave', `ws open host=${host}:${port} mode=${cfg.slaveMode}`);
    try { ws.send('sync'); } catch { /* ignore */ }
    paintUi();
  };

  ws.onmessage = (ev) => {
    if (slaveWs !== ws) return;
    slaveLastRxAt = Date.now();
    const raw = String(ev.data || '');
    if (raw === 'pong') return;
    let msg: LanMessage;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || !msg.type) return;
    if (msg.type === 'hello') {
      slaveMasterName = msg.name || host;
      pendingRemoteBlack = !!msg.black;
      paintUi();
      return;
    }
    if (msg.type === 'output') {
      const incoming = Number.isSafeInteger(msg.seq) && msg.seq >= 0 ? msg.seq : 0;
      // 旧版无序号只在整条连接都未使用序号时兼容，不能把已确认的序号清零。
      if (incoming < remoteSeq) return;
      // 旧版主控冻结时可能发送尚未切出的预监，不能缓存给后续黑幕或重连使用。
      if (msg.frozen && !msg.force) return;
      if (!msg.payload || typeof msg.payload.kind !== 'string') return;
      remoteSeq = incoming;
      pendingRemoteOutput = msg.payload;
      // 主控翻到新页时自动恢复显示字幕（间隙清字仅针对当前停顿期间）
      if (subCleared !== !!msg.cleared) {
        markSubCleared(!!msg.cleared);
        paintUi();
      }
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
      return;
    }
    if (msg.type === 'clear-sub') {
      markSubCleared(!!msg.cleared);
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
      paintUi();
      return;
    }
    if (msg.type === 'black') {
      pendingRemoteBlack = !!msg.black;
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
      return;
    }
    if (msg.type === 'pack-ready') {
      lastPackNotice = msg;
      toast(`主控机推送了整场包「${msg.name || '演出'}」（${fmtSizeMB(msg.size)}），可在局域网联动里一键拉取`, 7000);
    }
  };

  ws.onerror = (err) => {
    appLog('WARN', 'lan-slave', `ws error host=${host}:${port} ${(err as ErrorEvent)?.message || ''}`);
    // 交给 onclose 统一重连
  };

  ws.onclose = (ev) => {
    if (slaveWs !== ws) return;
    stopSlaveHeartbeat();
    const wasConnected = slaveConnected;
    slaveConnected = false;
    appLog('WARN', 'lan-slave', `ws closed host=${host}:${port} code=${ev?.code ?? 0} wasConnected=${wasConnected}`);
    paintUi();
    if (wasConnected) {
      toast('与主控机断线：当前画面保持不动，正在自动重连…', 5000);
    }
    if (cfg.role === 'slave') {
      clearTimeout(slaveReconnectTimer);
      slaveReconnectTimer = setTimeout(() => {
        if (cfg.role === 'slave' && slaveWs === ws) connectSlave();
      }, 2500);
    }
  };
}

async function discoverPeers() {
  const btn = $('btn-lan-discover');
  const box = $('lan-peer-list');
  if (btn) btn.disabled = true;
  if (box) {
    box.classList.remove('hidden');
    box.innerHTML = '<div class="pop-tip" style="margin:4px 0">正在扫描同一 Wi‑Fi/局域网主控机（约 3～4 秒）…</div>';
  }
  try {
    const peers = await invoke('lan_sync_discover');
    if (!box) return;
    if (!peers || !peers.length) {
      box.innerHTML = '<div class="pop-tip" style="margin:4px 0">未扫描到主控机。请确认：①主控已点「开启主控服务」②两台连同一 Wi‑Fi（不要访客网络）③防火墙允许 UDP 19829 / TCP 19830；也可把主控「运行中」后面的局域网 IP 手动填到下面。</div>';
      return;
    }
    box.innerHTML = '';
    for (const p of peers) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mini-btn lan-peer-item';
      row.textContent = `📡 ${p.name} (${p.ip}:${p.port})${p.hasPin ? ' 🔒' : ''}`;
      row.addEventListener('click', () => {
        if ($('lan-slave-host')) $('lan-slave-host')!.value = p.ip;
        if ($('lan-slave-port')) $('lan-slave-port')!.value = String(p.port);
        cfg.host = p.ip;
        cfg.port = p.port;
        saveCfg();
        if (!p.hasPin || ($('lan-slave-pin')?.value || '').trim()) {
          connectSlave();
        } else {
          $('lan-slave-pin')?.focus();
          toast('该主控机设置了配对码，请输入配对码后点「连接主控」');
        }
      });
      box.appendChild(row);
    }
  } catch (err) {
    if (box) box.innerHTML = `<div class="pop-tip" style="margin:4px 0">扫描失败：${(err as Error)?.message || err}</div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function pushCurrentShowPack() {
  if (!masterStatus.running) return toast('请先开启主控服务');
  const ev = getCurrentProgramEvent();
  if (!ev) return toast('当前没有可同步的节目单');
  const btn = $('btn-lan-push-pack');
  if (btn) btn.disabled = true;
  try {
    toast(`正在打包「${ev.name}」准备推送到局域网从机…`, 5000);
    const dest = await invoke('lan_sync_temp_pack_path');
    await exportShowPackToPath(ev, dest);
    const info = await invoke('lan_sync_stage_pack', { path: dest, name: ev.name || '演出' });
    masterStatus = await invoke('lan_sync_status');
    toast(`已推送「${info.name}」（${fmtSizeMB(info.size)}），从机可直接一键拉取`, 6000);
    paintUi();
  } catch (err) {
    toast('推送整场包失败：' + ((err as Error)?.message || err), 6000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function pullShowPackFromMaster() {
  const host = ($('lan-slave-host')?.value || cfg.host || '').trim();
  const port = Number($('lan-slave-port')?.value || cfg.port || 19830) || 19830;
  const pin = ($('lan-slave-pin')?.value || cfg.pin || '').trim();
  if (!host) return toast('请先填写或扫描主控机 IP');
  const btn = $('btn-lan-pull-pack');
  if (btn) btn.disabled = true;
  try {
    toast(`正在从主控机 ${host} 拉取整场演出包…`, 6000);
    const localPath = await invoke('lan_sync_pull_pack', { host, port, pin: pin || null });
    const genId = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const ev = await importShowPackFromPath(localPath, genId);
    if (ev) {
      appendImportedProgramEvent(ev);
      lastPackNotice = null;
    }
  } catch (err) {
    toast('拉取整场包失败：' + ((err as Error)?.message || err), 6000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function resendStage() {
  if (cfg.role !== 'master' || !masterStatus.running || !masterStatus.clients) return toast('请先连接从机');
  const sent = await broadcastOutputFromMaster({preserveClear:true});
  if (!sent) return toast('未能补发，请检查连接或当前画面是否已经切换');
  toast(subCleared ? '已补发，保留直播清字' : '已补发当前内容，请核对从机回传');
}

export function initLanSync() {
  listen('lan-sync:caption', e => receiveCaption(e.payload)).catch(() => {});
  for (const event of ['sp:output-changed', 'sp:output-pushed', 'sp:output-open-change', 'sp:output-freeze-change', 'sp:output-black-change']) {
    document.addEventListener(event, queueCaption);
  }
  loadCfg();

  // 场景卡：手机遥控 vs 副机直播字幕
  const showLanScene = (scene: string) => {
    const phone = scene === 'phone';
    document.querySelectorAll<HTMLElement>('.lan-scene-card').forEach((b) => {
      b.classList.toggle('active', b.dataset.lanScene === scene);
    });
    $('lan-scene-phone')?.classList.toggle('hidden', !phone);
    $('lan-scene-lan')?.classList.toggle('hidden', phone);
  };
  document.querySelectorAll<HTMLElement>('[data-lan-scene]').forEach((btn) => {
    btn.addEventListener('click', () => showLanScene(btn.dataset.lanScene || 'phone'));
  });
  showLanScene(cfg.role === 'master' || cfg.role === 'slave' ? 'lan' : 'phone');

  // 回填设置表单
  if ($('lan-role')) $('lan-role')!.value = cfg.role;
  if ($('lan-master-pin')) $('lan-master-pin')!.value = cfg.pin;
  if ($('lan-slave-host')) $('lan-slave-host')!.value = cfg.host;
  if ($('lan-slave-port')) $('lan-slave-port')!.value = String(cfg.port || 19830);
  if ($('lan-slave-pin')) $('lan-slave-pin')!.value = cfg.pin;
  if ($('lan-slave-mode')) $('lan-slave-mode')!.value = cfg.slaveMode;

  $('lan-role')?.addEventListener('change', async (e) => {
    const next = (e.target as HTMLInputElement | HTMLSelectElement).value;
    if (next !== 'master' && masterStatus.running) await stopMaster();
    if (next !== 'slave' && slaveWs) disconnectSlave(true);
    cfg.role = next;
    saveCfg();
    paintUi();
  });

  $('btn-lan-master-toggle')?.addEventListener('click', () => {
    if (masterStatus.running) stopMaster();
    else startMaster();
  });

  $('btn-lan-push-pack')?.addEventListener('click', pushCurrentShowPack);
  $('btn-lan-discover')?.addEventListener('click', discoverPeers);

  $('btn-lan-slave-toggle')?.addEventListener('click', () => {
    if (slaveWs) disconnectSlave();
    else connectSlave();
  });

  $('btn-lan-slave-pause')?.addEventListener('click', () => {
    setSlavePaused(!slavePaused);
    if (!slavePaused && pendingRemoteOutput) {
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
    }
    paintUi();
  });

  $('lan-slave-mode')?.addEventListener('change', (e) => {
    cfg.slaveMode = (e.target as HTMLInputElement | HTMLSelectElement).value === 'mirror' ? 'mirror' : 'chroma';
    saveCfg();
    if (slaveConnected && !slavePaused && pendingRemoteOutput) {
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
    }
    paintUi();
  });

  $('btn-lan-pull-pack')?.addEventListener('click', pullShowPackFromMaster);

  // 同步当前绿幕字号滑条初值
  const savedStyle = readLyricsStyle();
  const initScale = Number(savedStyle.scale) || 1;
  const initBottom = Number.isFinite(+savedStyle.chromaBottom!) ? +savedStyle.chromaBottom! : 4.5;
  if ($('lan-chroma-scale')) $('lan-chroma-scale')!.value = String(initScale);
  if ($('lan-chroma-scale-val')) $('lan-chroma-scale-val')!.textContent = initScale.toFixed(2);
  if ($('lan-chroma-bottom')) $('lan-chroma-bottom')!.value = String(initBottom);
  if ($('lan-chroma-bottom-val')) $('lan-chroma-bottom-val')!.textContent = `${initBottom.toFixed(1)}%`;
  const initLayout = ['pair', 'stack', 'single'].includes(savedStyle.chromaLayout!) ? savedStyle.chromaLayout! : 'pair';
  if ($('lan-chroma-layout')) $('lan-chroma-layout')!.value = initLayout;
  const paintLanColorBtns = (hex: string) => {
    const want = String(hex || '#ffffff').toLowerCase();
    $('lan-chroma-colors')?.querySelectorAll<HTMLElement>('[data-lcolor]').forEach((b) => {
      b.classList.toggle('accent', String(b.dataset.lcolor || '').toLowerCase() === want);
    });
  };
  paintLanColorBtns(savedStyle.textColor || '#ffffff');

  // B 机实时调节绿幕字幕字号、距底高度与颜色（原地更新 CSS 变量，零闪动）
  const updateChromaStyle = (patch: Style) => {
    const cur = { ...readLyricsStyle(), ...patch };
    lsSet('sp.lyrics.style', cur);
    emitBus('sp:lan-chroma-style', patch);
    if (patch.scale != null) {
      if ($('lan-chroma-scale')) $('lan-chroma-scale')!.value = String(patch.scale);
      if ($('lan-chroma-scale-val')) $('lan-chroma-scale-val')!.textContent = Number(patch.scale).toFixed(2);
    }
    if (patch.chromaBottom != null) {
      if ($('lan-chroma-bottom')) $('lan-chroma-bottom')!.value = String(patch.chromaBottom);
      if ($('lan-chroma-bottom-val')) $('lan-chroma-bottom-val')!.textContent = `${Number(patch.chromaBottom).toFixed(1)}%`;
      if ($('lshow-chroma-bottom')) $('lshow-chroma-bottom')!.value = String(patch.chromaBottom);
      if ($('lshow-chroma-bottom-val')) $('lshow-chroma-bottom-val')!.textContent = `${Number(patch.chromaBottom).toFixed(1)}%`;
    }
    if (patch.textColor) {
      if ($('lshow-text-color')) $('lshow-text-color')!.value = patch.textColor;
      paintLanColorBtns(patch.textColor);
    }
    if (patch.chromaLayout && $('lan-chroma-layout')) $('lan-chroma-layout')!.value = patch.chromaLayout;
    if (cfg.role === 'slave' && cfg.slaveMode === 'chroma' && slaveConnected && !slavePaused && pendingRemoteOutput) {
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
    }
  };
  $('lan-chroma-scale')?.addEventListener('input', (e) => {
    updateChromaStyle({ scale: +(e.target as HTMLInputElement | HTMLSelectElement).value });
  });
  $('lan-chroma-bottom')?.addEventListener('input', (e) => {
    updateChromaStyle({ chromaBottom: +(e.target as HTMLInputElement | HTMLSelectElement).value });
  });
  $('lan-chroma-layout')?.addEventListener('change', (e) => {
    updateChromaStyle({ chromaLayout: (e.target as HTMLInputElement | HTMLSelectElement).value || 'pair' });
  });
  $('lan-chroma-colors')?.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-lcolor]');
    if (!b) return;
    updateChromaStyle({ textColor: b.dataset.lcolor });
  });

  // 歌词面板里调字号/字体/颜色时，仅在「从机已连接主控且处于绿幕联动中」才同步到 B 机绿幕输出
  // （未连接或单机使用时绝不能推送空绿幕覆盖本机大屏！）
  document.addEventListener('sp:lshow-style-change', (e) => {
    const st = (e as CustomEvent<Style>)?.detail || {};
    if (st.scale != null) {
      if ($('lan-chroma-scale')) $('lan-chroma-scale')!.value = String(st.scale);
      if ($('lan-chroma-scale-val')) $('lan-chroma-scale-val')!.textContent = Number(st.scale).toFixed(2);
    }
    if (cfg.role === 'slave' && cfg.slaveMode === 'chroma' && slaveConnected && !slavePaused && pendingRemoteOutput) {
      const cur = readLyricsStyle();
      const next = { ...cur };
      if (st.scale != null) next.scale = +st.scale;
      if (st.textColor) next.textColor = st.textColor;
      if (st.font) next.font = st.font;
      if (st.chromaBottom != null) next.chromaBottom = +st.chromaBottom;
      lsSet('sp.lyrics.style', next);
      applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
    }
  });

  // 一键间隙清字幕（A 机可遥控 B 机清字，B 机也可本地清字；翻下一页自动恢复）
  const toggleClearSub = () => { toggleLanClearSub(); };
  $('btn-lan-clear-sub')?.addEventListener('click', toggleClearSub);
  $('btn-lan-slave-clear-sub')?.addEventListener('click', toggleClearSub);

  // 顶栏胶囊快捷操作：从机点一下切暂停/恢复；主控有配对码则复制，否则打开设置
  $('btn-lan-pill')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if ($('btn-lan-pill')?.classList.contains('is-idle')) {
      $('btn-settings')?.click();
      setTimeout(() => {
        document.querySelector<HTMLElement>('[data-pop-tab="audio"]')?.click();
        document.querySelector<HTMLElement>('[data-lan-scene="lan"]')?.click();
      }, 40);
      return;
    }
    if (cfg.role === 'slave' && slaveWs) {
      setSlavePaused(!slavePaused);
      if (!slavePaused && pendingRemoteOutput) {
        applyRemoteState(pendingRemoteOutput, pendingRemoteBlack);
      }
      paintUi();
      toast(slavePaused ? '已暂停跟随主控（可本地独立操作）' : '已恢复跟随主控翻页');
      return;
    }
    if (cfg.role === 'master' && masterStatus.running) {
      const pin = String(masterStatus.pin || cfg.pin || '').trim();
      if (pin) {
        try {
          await navigator.clipboard.writeText(pin);
          toast(`已复制配对码 ${pin}`, 2200);
          return;
        } catch { /* fall through to settings */ }
      }
    }
    $('btn-settings')?.click();
    document.querySelector<HTMLElement>('[data-pop-tab="audio"]')?.click();
  });

  // 镜像与绿幕都只跟随已切出的直播帧，冻结期间不外发预监。
  document.addEventListener('sp:output-pushed', () => broadcastOutputFromMaster());
  document.addEventListener('sp:output-black-change', (e) => {
    broadcastBlackFromMaster(!!(e as CustomEvent<boolean>).detail);
  });
  // 监听后端上报的从机连接数变化
  let prevLanClients = masterStatus.clients || 0;
  listen('lan-sync:refresh', () => {
    if (cfg.role === 'master' && masterStatus.running) broadcastOutputFromMaster();
  }).catch(() => {});
  listen('lan-sync:clients', (e) => {
    const n = Number(e?.payload) || 0;
    const prev = prevLanClients;
    masterStatus.clients = n;
    prevLanClients = n;
    paintUi();
    if (cfg.role === 'master' && masterStatus.running && n > prev) {
      broadcastOutputFromMaster();
    }
    if (cfg.role === 'master' && masterStatus.running && prev > 0 && n < prev) {
      const pill = $('btn-lan-pill');
      pill?.classList.add('is-warn');
      toast(
        n === 0
          ? '从机已掉线 · 绿幕/镜像可能停在最后一帧'
          : `有 ${prev - n} 台局域网从机已断开（当前在线 ${n} 台）`,
        4500,
      );
      setTimeout(() => pill?.classList.remove('is-warn'), 5000);
    }
  }).catch(() => {});

  // 网络恢复或切回窗口时，若从机处于断线重连态则立即重连
  const tryQuickReconnect = () => {
    if (cfg.role === 'slave' && cfg.host && slaveWs && !slaveConnected) {
      connectSlave();
    }
  };
  window.addEventListener('online', tryQuickReconnect);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tryQuickReconnect();
  });

  paintUi();
}
