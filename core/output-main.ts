import type { Frame, Change, Mixer, VideoEdit } from './stage.js';
import type { NativeReport } from './native-video.js';
import type { Player } from './output-core.js';
import type { Fit, Fade, OutputConfig, VideoTime, OutputTime } from './render.js';
// 输出推送 + 主控预览

import {
  VIDEO_TIME_EVENT, renderOutput, applyFitMode, applyTransitionMode, paintVideoTime, setOutputAudioDevice,
} from './output-core.js';
import { emit, invoke, listen, lsGet, lsSet, toast } from './util.js';
import { emitBus, on } from './sp-bus.js';

import { mixer, applyStage, bindStage, setConnected } from './stage-bus.js';

type LocalOptions = {localOnly?: boolean};
type VideoArgs<E extends VideoEdit> = E extends {value: infer V}
  ? [action: E['action'], value: V, opts?: LocalOptions]
  : [action: E['action'], value?: undefined, opts?: LocalOptions];

let previewEl: HTMLElement | null = null;
let current = mixer.preview;
let programReport: {path: string; t: number; playing: boolean} | null = null;
let programNativeSerial = 0;
export const isPreviewPending = () => mixer.pending;
export const isManualPreview = () => mixer.manual;
export function getProgramOutput(): Frame {
  if (mixer.program.kind !== 'video') return mixer.program;
  // 解码器编号和声卡名称仅在本机有效。
  const {nativeFrame, nativePreview, deviceName, ...payload} = mixer.program;
  const live = getLiveVideoProgress();
  // 预监隔离时 current 跟的是 PVW，直播时钟改用节目回报。
  if (mixer.pending || mixer.manual) {
    if (!programReport || programReport.path !== payload.path) return payload;
    return {
      ...payload,
      startAt: programReport.t,
      autoplay: payload.autoplay !== false && programReport.playing,
    };
  }
  if (!live || live.path !== payload.path) return payload;
  return {
    ...payload,
    startAt: live.t,
    autoplay: payload.autoplay !== false && live.playing,
  };
}

function reflectStage(previous: Mixer) {
  const {frozen, black, frame, selection_revision} = mixer;
  const changed = previous.selection_revision !== selection_revision;
  if (frame !== previous.frame || mixer.video_revision !== previous.video_revision) {
    programReport = null;
    programNativeSerial = 0;
  }
  if (mixer.pending && !previous.pending) lastVideoReport = null;
  if (previous.manual !== mixer.manual) claimOutputSeq();
  paintPreviewMask();
  if (previous.pending !== mixer.pending && !changed) {
    const video = previewEl?.querySelector<Player>('video.out-preview-video');
    if (video) video.muted = outputWindowOpen || mixer.pending;
  }
  if (changed || current.nativeFrame !== mixer.preview.nativeFrame ||
      current.nativePreview !== mixer.preview.nativePreview) showPreview(mixer.preview);
  else {
    current = mixer.preview;
    if (previous.pending !== mixer.pending && mixer.pending) emitBus('sp:output-changed', current);
  }
  if (frame !== previous.frame || mixer.video_revision !== previous.video_revision) {
    if (frame !== previous.frame && !changed && !outputWindowOpen && current.kind === 'video') renderCurrent();
    emitBus('sp:output-pushed', getProgramOutput());
  }
  if (previous.frozen !== frozen) {
    frozenSince = mixer.frozen ? performance.now() : 0;
    document.dispatchEvent(new CustomEvent('sp:output-freeze-change', {detail:{frozen}}));
    if (!frozen) document.dispatchEvent(new CustomEvent('sp:output-unfrozen'));
  }
  if (previous.black !== black) {
    blackSince = black ? performance.now() : 0;
    document.dispatchEvent(new CustomEvent('sp:output-black-change', {detail:black}));
  }
}

function paintPreviewMask() {
  // 黑幕属于直播，手动预监和冻结备选画面仍须可见。
  document.getElementById('preview-wrap')?.classList.toggle('is-blackout',
    mixer.black && !mixer.manual && !mixer.pending);
}

export function initStageBuses() {
  paintPreviewMask();
  bindStage({
    changed: reflectStage,
    toggle() {
      if (mixer.manual && mixer.pending) return toast('请先切出或撤回预监画面');
      applyStage({toggle:'manual'});
    },
    take(take) {
      applyStage({take, previewRevision:mixer.preview_revision, clock:previewClock()});
    },
    discard() {
      claimOutputSeq();
      applyStage({discard:true, previewRevision:mixer.preview_revision, clock:programClock()});
    },
  });
  on('sp:stage-recovered', () => { if (outputWindowOpen) resyncOutput(); });
}
/** 快速切条时只采纳最新一次输出 */
let outputSeq = 0;
// 保留最近一次有序推屏的确认。同步返回值只表示已入队，不能据此提交走台状态。
let submission: {seq: number; confirmed: Promise<boolean>} | undefined;
export function outputConfirmation(seq: number) {
  return submission?.seq === seq ? submission.confirmed : null;
}
/** 输出屏宽高比：预览框按它显示（2048×896 这类长条屏与 16:9 差别很大） */
const LS_OUT_AR = 'sp.output.aspect';
function applyOutputAspect(ar: number) {
  if (!(ar > 0.3 && ar < 6)) return;
  document.documentElement.style.setProperty('--out-ar', String(ar));
}
applyOutputAspect(+(lsGet(LS_OUT_AR, 0) as number));

/** 场地方案用：写入并应用输出宽高比（输出窗口连上后会以实测值刷新） */
export function setOutputAspect(ar: number) {
  if (!(ar > 0.3 && ar < 6)) return;
  lsSet(LS_OUT_AR, ar);
  applyOutputAspect(ar);
  renderCurrent();
}
listen('output:size', (e) => {
  const { w, h } = e.payload || {};
  if (!(w > 0 && h > 0)) return;
  const ar = Math.round((w / h) * 1000) / 1000;
  if (ar === +(lsGet(LS_OUT_AR, 0) as number)) return;
  lsSet(LS_OUT_AR, ar);
  applyOutputAspect(ar);
  renderCurrent();
}).catch(() => {});

/** 输出窗口最近一次回报的视频进度 { path, t, d, paused, ended, at } */
let lastVideoReport: (VideoTime & {at: number}) | null = null;

/**
 * 视频进度时钟（节目单 / 任意模块下的「输出预览」剩余倒计时都靠它）
 * 大屏回报校准；播放中本地外推，暂停后再播不会卡住
 */
const videoClock = { path: '', t: 0, d: 0, playing: false, at: 0, ended: false };

function setVideoClock(partial: Partial<typeof videoClock>) {
  let bumpAt = false;
  if (partial.path != null) videoClock.path = partial.path;
  if (Number.isFinite(partial.t)) {
    videoClock.t = Math.max(0, partial.t!);
    bumpAt = true;
  }
  if (Number.isFinite(partial.d) && partial.d! >= 0) videoClock.d = partial.d!;
  if (partial.playing != null) {
    // 仅改 playing 时先把已外推的 t 落账，再换状态
    if (!!partial.playing !== videoClock.playing && Number.isFinite(partial.t) === false) {
      if (videoClock.playing) {
        videoClock.t += (performance.now() - videoClock.at) / 1000;
        if (videoClock.d > 0) videoClock.t = Math.min(videoClock.t, videoClock.d);
      }
    }
    videoClock.playing = !!partial.playing;
    bumpAt = true;
  }
  if (partial.ended != null) videoClock.ended = !!partial.ended;
  if (bumpAt) videoClock.at = performance.now();
}

function clearVideoClock() {
  videoClock.path = '';
  videoClock.t = 0;
  videoClock.d = 0;
  videoClock.playing = false;
  videoClock.ended = false;
  videoClock.at = performance.now();
}

/** 视频库 / 探测到的时长写入时钟（path 对上才采纳） */
export function noteVideoDuration(path: string, sec: number) {
  if (!path || !(sec > 0) || current.kind !== 'video') return;
  if (path !== current.path && path !== videoClock.path) return;
  setVideoClock({ d: sec });
  paintPreviewBadgesFromClock();
}

/** 从右侧静音预览 video 补时长（大屏回报偶发 d=0） */
function seedDurationFromPreview() {
  if (!previewEl || current.kind !== 'video') return;
  const v = previewEl.querySelector<Player>('video.out-preview-video');
  if (!v) return;
  if (v.dataset.path && current.path && v.dataset.path !== current.path) return;
  const d = v.duration;
  if (Number.isFinite(d) && d > 0) setVideoClock({ d });
}

/** 预览 video 就绪后挂一次，把时长灌进时钟 */
function bindPreviewDurationHook() {
  if (!previewEl || current.kind !== 'video') return;
  const v = previewEl.querySelector<Player>('video.out-preview-video');
  if (!v || v.dataset.durHook === '1') return;
  v.dataset.durHook = '1';
  // 未投屏时由本机解码器校准进度和结束状态，避免播放受阻时倒计时仍向前走。
  const reportLocal = () => {
    if (mixer.pending || outputWindowOpen || !v.isConnected || v.seeking || current.kind !== 'video'
        || current.path !== v.dataset.path || !v.hasAttribute('src')) return;
    const rep = { path: current.path, t: v.currentTime, d: v.duration,
      paused: v.paused, ended: v.ended };
    setVideoClock({ ...rep, playing: !rep.paused && !rep.ended });
    lastVideoReport = { ...rep, at: performance.now() };
    paintPreviewBadgesFromClock();
    document.dispatchEvent(new CustomEvent('sp:output-video-time', { detail: lastVideoReport }));
  };
  for (const event of ['playing', 'pause', 'timeupdate', 'seeked', 'ended']) {
    v.addEventListener(event, reportLocal);
  }
  const onDur = () => {
    const d = v.duration;
    if (Number.isFinite(d) && d > 0) {
      setVideoClock({ d });
      paintPreviewBadgesFromClock();
    }
  };
  v.addEventListener('loadedmetadata', onDur);
  v.addEventListener('durationchange', onDur);
  if (v.readyState >= 1) onDur();
}

/** 外推后的实时进度（供节目单剩余 / 输出预览角标） */
export function getLiveVideoProgress() {
  if (current.kind !== 'video' || !current.path) return null;
  seedDurationFromPreview();
  if (videoClock.path && videoClock.path !== current.path) {
    // 刚换片、回报未到
    return {
      path: current.path,
      t: Number(current.startAt) || 0,
      d: videoClock.d || 0,
      playing: current.autoplay !== false,
      paused: current.autoplay === false,
      ended: false,
    };
  }
  let t = videoClock.t;
  if (videoClock.playing) t += (performance.now() - videoClock.at) / 1000;
  if (videoClock.d > 0) {
    if (current.loop && videoClock.playing) {
      t = t % videoClock.d;
    } else {
      t = Math.min(t, videoClock.d);
    }
  }
  return {
    path: current.path,
    t,
    d: videoClock.d,
    playing: videoClock.playing,
    paused: !videoClock.playing,
    ended: videoClock.ended && !videoClock.playing,
  };
}

function paintPreviewBadgesFromClock() {
  if (!previewEl || current.kind !== 'video') return;
  const live = getLiveVideoProgress();
  if (!live) return;
  paintVideoTime(previewEl, {
    path: live.path,
    t: live.t,
    d: live.d,
    paused: live.paused,
    ended: live.ended,
  }, { badgesOnly: true });
}

listen(VIDEO_TIME_EVENT, (e) => {
  const rep = e.payload;
  if (rep?.frame !== mixer.frame || !outputWindowOpen || mixer.program.nativeFrame != null ||
      (rep.revision != null && rep.revision < mixer.video_revision!)) return;
  if (rep && mixer.program.kind === 'video' && rep.path === mixer.program.path) {
    programReport = {path:rep.path, t:Number(rep.t) || 0, playing:!rep.paused && !rep.ended};
  }
  if (mixer.pending && rep?.error && mixer.program.kind === 'video' && rep.path === mixer.program.path) {
    toast('大屏视频无法播放：' + rep.error, 7000);
  }
  if (mixer.pending || !outputWindowOpen || !rep || current.kind !== 'video' || rep.path !== current.path) return;
  receiveVideoTime(rep);
}).catch(() => {});

// 原生失败回报不带时钟。旧接收逻辑读取缺省字段，保留 undefined 参与比较和 Number 转换的行为。
type ReceivedNative = NativeReport & Partial<Pick<VideoTime, 'd' | 't' | 'ended'> & {revision: number}>;
function nativeReport(rep: ReceivedNative) {
  if (rep.frame !== current.nativeFrame || rep.preview !== !!current.nativePreview ||
      rep.path !== current.path || rep.revision! < (rep.preview ? mixer.preview_video_revision : mixer.video_revision)!) return;
  receiveVideoTime(rep);
}

function receiveVideoTime(rep: OutputTime | ReceivedNative) {
  const repD = Number(rep.d) || 0;
  const repT = Number(rep.t) || 0;
  const guarding = current.nativeFrame == null && performance.now() < seekGuardUntil && !rep.ended;
  // 拖进度后大屏旧回报会把时钟拽回去：守卫期内只采纳时长/播放态，不改 t
  // 播完必须立刻落账，否则重放仍停在片尾
  setVideoClock({
    path: rep.path,
    t: guarding ? undefined : (rep.ended && (repD > 0 || videoClock.d > 0) ? (repD || videoClock.d) : repT),
    d: repD > 0 ? repD : undefined,
    playing: guarding ? undefined : (!rep.paused && !rep.ended),
    ended: guarding ? undefined : !!rep.ended,
  });
  seedDurationFromPreview();
  const live = getLiveVideoProgress();
  const merged = {
    ...rep,
    t: live?.t ?? repT,
    d: (repD > 0 ? repD : (live?.d || 0)),
    paused: live ? live.paused : !!rep.paused,
    ended: live ? live.ended : !!rep.ended,
  };
  lastVideoReport = { ...merged, at: performance.now() };
  // 跟播对帧用 merged；角标也用有时长的版本，避免刷成「/ 00:00:00」
  paintVideoTime(previewEl, merged, { badgesOnly: guarding });
  if (rep.error) toast(`大屏视频无法播放：${rep.error}`, 7000);
  document.dispatchEvent(new CustomEvent('sp:output-video-time', { detail: lastVideoReport }));
}

// 输出预览剩余倒计时：任何模块下都持续刷新（含节目单页）
setInterval(() => {
  if (current.kind === 'video') paintPreviewBadgesFromClock();
  const isolated = mixer.pending || mixer.manual;
  const frame = mixer.program?.nativeFrame;
  if (!isolated || mixer.program?.kind !== 'video' || typeof frame !== 'number' || !Number.isSafeInteger(frame) || !window.__TAURI_INTERNALS__) return;
  invoke('video_frame', { frame, preview: false, after: programNativeSerial }).then((buf) => {
    const bytes = new Uint8Array(buf);
    const split = bytes.indexOf(10);
    if (split < 0) return;
    const state = JSON.parse(new TextDecoder().decode(bytes.subarray(0, split)));
    if (state.serial) programNativeSerial = state.serial;
    if (mixer.program?.path) {
      programReport = { path: mixer.program.path, t: Number(state.t) || 0, playing: !state.paused && !state.ended };
    }
  }).catch(() => {});
}, 250);

// 输出窗口渲染 / 脚本异常的全局兜底（output.js 上报）：主控必须能感知大屏出了问题
listen('output:error', (e) => {
  const where = e.payload?.where || '';
  const msg = e.payload?.message || '未知错误';
  toast(`大屏异常（${where}）：${msg}，画面可能停留在出错前`, 7000);
}).catch(() => {});

/** 输出窗口正在放的视频进度（无回报 / 已换内容时为 null） */
export function getOutputVideoReport() {
  if (!lastVideoReport || current.kind !== 'video' || lastVideoReport.path !== current.path) return null;
  return lastVideoReport;
}

export function fitMode() {
  return lsGet('sp.output.fit', 'contain') as Fit;
}

export function transitionMode() {
  return lsGet('sp.output.transition', 'fast') as Fade;
}

export function setPreviewEl(el: HTMLElement) {
  current = mixer.preview;
  if (current.kind === 'video') {
    setVideoClock({path:current.path, t:Number(current.startAt) || 0, playing:current.autoplay !== false});
  }
  previewEl = el;
  applyTransitionMode(previewEl, transitionMode());
  renderCurrent();
}

// IPC 会复制对象，用提交成功时的 PVW 版本识别快插和绿幕来源。
const previewVersions = new WeakMap<Frame, number>();
export function isCurrentOutput(payload: Frame) {
  return previewVersions.get(payload) === mixer.selection_revision;
}

export function getCurrentOutput() {
  return current;
}

export function isOutputFrozen() {
  return mixer.frozen;
}

/** 冻结 / 黑屏开始时刻（performance.now），供指挥条「已持续」计时 */
let frozenSince = mixer.frozen ? performance.now() : 0;
let blackSince = mixer.black ? performance.now() : 0;

export function getOutputFrozenElapsedSec() {
  if (!mixer.frozen || !frozenSince) return 0;
  return Math.max(0, Math.floor((performance.now() - frozenSince) / 1000));
}

export function getOutputBlackElapsedSec() {
  if (!mixer.black || !blackSince) return 0;
  return Math.max(0, Math.floor((performance.now() - blackSince) / 1000));
}

function fmtGateClock(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function formatOutputGateElapsed(sec: number) {
  return fmtGateClock(sec);
}

/** 主控侧记录输出窗是否已打开（走台提示用，不替代 IPC） */
let outputWindowOpen = false;
export function noteOutputWindowOpen(v: boolean) {
  if (outputWindowOpen === !!v) return;
  outputWindowOpen = !!v;
  setConnected(outputWindowOpen);
  if (current.kind !== 'video' || !previewEl) return;
  lastVideoReport = null;
  const video = previewEl.querySelector<Player>('video.out-preview-video');
  if (video) video.muted = outputWindowOpen || mixer.pending;
  if (!video || document.documentElement.hasAttribute('data-low-spec')) renderCurrent();
  else if (!outputWindowOpen) setOutputAudioDevice(lsGet('sp.audio.deviceName', '') as string);
}
export function isOutputWindowOpen() {
  return outputWindowOpen;
}

export function isOutputBlack() {
  return mixer.black;
}

export function isLowSpecMode() {
  return !!lsGet('sp.ui.lowSpec', false);
}

/** 推送低配流畅模式到输出窗口（静态背景、无切屏转场、禁预览双路解码） */
export function pushLowSpecMode(on: boolean) {
  const v = !!on;
  lsSet('sp.ui.lowSpec', v);
  document.documentElement.toggleAttribute('data-low-spec', v);
  sendOutputConfig({ lowSpec: v });
  renderCurrent();
}

/** 解冻 / 重同步前把视频 payload 对到输出窗口的实际进度：
 * 冻结期间大屏视频仍在播，直接重发原始 payload 会回跳到当初推送的时刻重播；
 * 同时去掉 restart 标记并尊重当前暂停态，避免暂停中重连/解冻意外自动起播 */
function liveVideoPayload(): Frame {
  if (current.kind !== 'video') return current;
  const live = getLiveVideoProgress();
  if (!live) return { ...current, restart: false };
  return {
    ...current,
    startAt: Math.max(0, Number(live.t) || 0),
    autoplay: !!live.playing,
    restart: false,
  };
}

export function setOutputFrozen(v: boolean) {
  return applyStage(v ? {frozen:true} : releaseCommand({frozen:false}));
}

export function toggleFreeze() {
  return applyStage(releaseCommand({toggle:'frozen'}));
}

function previewClock(): Change['clock'] {
  if (mixer.preview.kind !== 'video' || !mixer.preview.path) return undefined;
  const live = getLiveVideoProgress();
  const matched = live?.path === mixer.preview.path;
  return {
    frame: mixer.frame,
    path: mixer.preview.path,
    t: Math.max(0, Number(matched ? live!.t : mixer.preview.startAt) || 0),
    playing: matched ? !!live!.playing : mixer.preview.autoplay !== false,
  };
}

function releaseCommand(change: Change): Change {
  return mixer.manual ? change : {...change, take:'auto', previewRevision:mixer.preview_revision, clock:previewClock()};
}

/** 声明新的输出世代；旧的异步 push 会被丢弃 */
export function claimOutputSeq() {
  return ++outputSeq;
}

export function currentOutputSeq() {
  return outputSeq;
}

/** 独立黑幕不销毁底层内容，冻结时也可切换。 */
export function setOutputBlack(v: boolean) {
  return applyStage({black:!!v});
}

export function toggleBlack() {
  return applyStage({toggle:'black'});
}

/** 手动清屏（同样作废在途的异步推送）；direct=true 时即使处于手动预监也直切清屏 */
export function clearOutput(direct = false) {
  return pushToOutput({ kind: 'clear' }, claimOutputSeq(), undefined, direct ? { direct: true } : undefined);
}

export function renderCurrent(payload: Frame = liveVideoPayload()) {
  if (previewEl) {
    const localVideo = current.kind === 'video' && !outputWindowOpen && !mixer.pending;
    renderOutput(previewEl, payload, { muted: !localVideo, videoPoster: true, nativeReport,
      onMediaError: message => toast('预览：' + message),
    });
    if (localVideo) setOutputAudioDevice(lsGet('sp.audio.deviceName', '') as string);
    applyFitMode(previewEl, fitMode());
    if (current.kind === 'video') {
      bindPreviewDurationHook();
      seedDurationFromPreview();
      paintPreviewBadgesFromClock();
    }
  }
}

/**
 * 推送到输出窗口并更新预览（冻结时仅更新预览，不改输出）
 * @param {object} payload
 * @param {number} [seq] 传入时必须等于当前 outputSeq，否则忽略（防乱序）
 * @param {Function} [beforeChange] 采纳后、刷新预监前同步执行
 */
export function pushToOutput(
  payload: Frame,
  seq?: number | null,
  beforeChange?: Parameters<typeof applyStage>[1],
  opts?: { direct?: boolean },
) {
  if (seq != null && seq !== outputSeq) return false;
  const original = payload;
  // 撤回和插播恢复会跨 IPC 复制载荷，保留原选择的标识。
  if (!payload.selectionId) payload = {...payload, selectionId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')};
  if (payload.kind === 'video') payload = {...payload, deviceName:lsGet('sp.audio.deviceName','') as string};
  const change: Change = (mixer.manual && !opts?.direct) ? {preview:payload} : {preview:payload, take:'auto'};
  const confirmed = applyStage(change, beforeChange).then(state => {
    if (state) previewVersions.set(original, state.selection_revision);
    return !!state && state.selection_revision === mixer.selection_revision;
  });
  if (seq != null && window.__TAURI_INTERNALS__) submission = {seq, confirmed};
  return true;
}

function showPreview(payload: Frame) {
  if (current?.kind === 'video') emitBus('sp:leaving-video', liveVideoPayload());
  current = payload;
  if (payload?.kind === 'video') {
    lastVideoReport = null;
    setVideoClock({
      path: payload.path || '',
      t: Number(payload.startAt) || 0,
      d: videoClock.path === payload.path ? videoClock.d : 0,
      playing: payload.autoplay !== false,
      ended: false,
    });
  } else {
    clearVideoClock();
    lastVideoReport = null;
  }
  renderCurrent(payload);
  // 仅供主控编辑和定位，直播订阅 sp:output-pushed。
  emitBus('sp:output-changed', payload);
}

async function sendOutputConfig(config: OutputConfig) {
  try { await emit('output:config', config); }
  catch (err) { toast('输出设置同步失败，请核对大屏：' + err); }
}

/** 强制把当前内容同步到输出窗口（打开窗口后调用） */
export function resyncOutput() {
  sendOutputConfig({
    fitMode: fitMode(),
    transition: transitionMode(),
    lowSpec: isLowSpecMode(),
    audioDeviceName: lsGet('sp.audio.deviceName', null) as string | null || '',
  });
  applyStage({sync:true, clock:programClock()});
}

function programClock(): Change['clock'] {
  const isolated = mixer.pending || mixer.manual;
  const pgm = isolated ? mixer.program : liveVideoPayload();
  if (pgm.kind !== 'video' || !pgm.path) return undefined;
  return {
    frame:mixer.frame, path: pgm.path, t: Number(pgm.startAt) || 0, playing: pgm.autoplay !== false,
    ...(isolated && programReport?.path === pgm.path ? programReport : {}),
    volume: Number.isFinite(pgm.volume) ? pgm.volume : undefined, loop: !!pgm.loop,
  };
}

/** 实时推送所选声卡到输出窗口（视频音频热切无需重启） */
export function pushAudioOutputDevice(name: string) {
  if (current.nativeFrame != null && current.deviceName !== name && !mixer.manual && !mixer.pending) {
    sendVideoControl('device', String(name || ''));
  }
  setOutputAudioDevice(name);
  sendOutputConfig({ audioDeviceName: String(name || '') });
}

/** 推送适配模式设置到输出窗口 */
export function pushFitMode(mode: Fit) {
  sendOutputConfig({ fitMode: mode });
  if (previewEl) applyFitMode(previewEl, mode);
}

/** 推送切屏转场模式到输出窗口 */
export function pushTransitionMode(mode: Fade) {
  sendOutputConfig({ transition: mode });
  if (previewEl) applyTransitionMode(previewEl, mode);
}

/** 拖进度后短时忽略落后的大屏回报，避免滑块被拽回去 */
let seekGuardUntil = 0;

export function armVideoSeekGuard(ms = 500) {
  seekGuardUntil = performance.now() + ms;
}

/**
 * 视频控制：大屏 + 右侧静音跟播预览
 * @param {string} action
 * @param {*} value
 * @param {{ localOnly?: boolean }} [opts] localOnly=true 时只改时钟/预览，不推大屏（拖动中用）
 */
export function sendVideoControl(...args: VideoArgs<VideoEdit>): Promise<void>;
export async function sendVideoControl(action: VideoEdit['action'], value?: VideoEdit['value'], opts: LocalOptions = {}) {
  if (!opts.localOnly) {
    if (current.kind !== 'video' || (mixer.frozen && !mixer.pending && !mixer.manual)) return;
    const bus = mixer.manual || mixer.pending ? 'pvw' : 'pgm';
    const position = bus === 'pvw' && !mixer.pending ? getLiveVideoProgress()?.t : undefined;
    const state = await applyStage({
      video:{bus, path:current.path, action, value, position} as VideoEdit, previewRevision:mixer.preview_revision,
    });
    if (!state || state.preview_revision !== mixer.preview_revision) return;
  }

  // 按确认结果更新预览时钟，拖动进度时允许本地试看。
  // 播/停同样加短守卫，防止大屏刚发出的旧 paused 状态回报把刚按下的「继续播放」打回暂停造成卡顿
  if (action === 'play') {
    setVideoClock({ playing: true, ended: false });
    if (!opts.localOnly) armVideoSeekGuard(450);
  } else if (action === 'pause') {
    if (videoClock.playing) {
      videoClock.t += (performance.now() - videoClock.at) / 1000;
    }
    setVideoClock({ t: videoClock.t, playing: false });
    if (!opts.localOnly) armVideoSeekGuard(450);
  } else if (action === 'seek' && typeof value === 'number' && Number.isFinite(value)) {
    setVideoClock({ t: value, ended: false });
    if (!opts.localOnly) armVideoSeekGuard(550);
  } else if (action === 'restart') {
    setVideoClock({ t: 0, playing: true, ended: false });
    if (!opts.localOnly) armVideoSeekGuard(550);
  } else if (action === 'loop') {
    if (value && videoClock.d > 0 && videoClock.t >= videoClock.d - 0.15) {
      setVideoClock({ t: 0, playing: true, ended: false });
    }
  } else if (action === 'stop') {
    clearVideoClock();
    lastVideoReport = null;
  }
  paintPreviewBadgesFromClock();

  const v = previewEl?.querySelector<Player>('video.out-preview-video');
  if (!v) return;
  const bumpPvGen = () => {
    v._playGen = (v._playGen || 0) + 1;
    return v._playGen;
  };
  switch (action) {
    case 'play':
      bumpPvGen();
      if (v.ended || (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.35)) {
        try { v.currentTime = 0; } catch { /* ignore */ }
      }
      v.play().catch(() => {});
      break;
    case 'pause':
      bumpPvGen();
      if (!v.paused) v.pause();
      break;
    case 'restart': {
      const gen = bumpPvGen();
      try { v.pause(); } catch { /* ignore */ }
      let started = false;
      const go = () => {
        if (started || !v.isConnected || v._playGen !== gen) return;
        started = true;
        v.play().catch(() => {});
      };
      v.addEventListener('seeked', go, { once: true });
      try { v.currentTime = 0; } catch { /* ignore */ }
      setTimeout(go, 140);
      break;
    }
    case 'seek':
      bumpPvGen();
      if (typeof value === 'number') {
        try { v.currentTime = value; } catch { /* ignore */ }
      }
      if (videoClock.playing && !opts.localOnly) {
        v.play().catch(() => {});
      } else if (!videoClock.playing && !v.paused) {
        v.pause();
      }
      break;
    case 'volume':
      v.volume = value as number;
      break;
    case 'loop':
      v.loop = !!value;
      if (v.loop && v.ended) {
        try { v.currentTime = 0; v.play().catch(() => {}); } catch { /* ignore */ }
      }
      break;
    case 'stop':
      bumpPvGen();
      try { v.muted = true; v.pause(); } catch { /* ignore */ }
      setTimeout(() => {
        try { v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
      }, 0);
      break;
    default: break;
  }
}
