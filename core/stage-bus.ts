import type { Mixer, Change, Frame, Receipt, Applied, Request, Rehearsal, Transition } from './stage.js';

type ChangeHook = (state: Mixer) => void;
interface Controls {
  toggle(): void;
  take(transition: Transition): void;
  discard(): void;
  changed(previous: Mixer): void;
}

import { emitBus } from './sp-bus.js';
// 主控同步投影状态，原生端按顺序提交给 Rust。浏览器演练使用同一输出信封。
import { invoke, emit, listen, toast } from './util.js';

const native = !!window.__TAURI_INTERNALS__;
const rehearsal = native ? null : await import('./stage-rehearsal.js');
const clear: Frame = { kind: 'clear' };
export let mixer: Mixer = {
  selection_revision: 0, preview_revision: 0,
  revision: 0, frame: 0, manual: false, pending: false, frozen: false, black: false,
  program: clear, preview: clear,
};
let queue: Promise<void | Mixer | null> = Promise.resolve();
let connected = false;
let receipt = '未连接';
let awaiting = 0;
let failed = false;
let timeout: ReturnType<typeof setTimeout>;
const IPC_TIMEOUT_MS = 10000;

// IPC 无响应时走现有同步异常路径，不能自动重发可能已生效的指令。
function stageRequest(command: 'stage_read', args: undefined): Promise<Mixer>;
function stageRequest(command: 'stage_apply', args: {request: Request}): Promise<Receipt>;
async function stageRequest(...args: ['stage_read', undefined] | ['stage_apply', {request: Request}]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke(...args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('舞台请求超时，执行结果未知')), IPC_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function restoreStage() {
  if (!native) return;
  try {
    await listen('stage:state', ({payload}) => accept(payload));
    await listen('stage:recover', () => { void recoverStage(true); });
    const state = await stageRequest('stage_read', undefined);
    if (state.revision >= mixer.revision) mixer = state;
  } catch (err) { fault(err); }
}

export async function recoverStage(quiet = false) {
  if (!native) {
    failed = false;
    paint();
    return true;
  }
  try {
    const previous = mixer;
    const state = await stageRequest('stage_read', undefined);
    if (state.revision >= mixer.revision) mixer = state;
    confirmed = mixer.revision;
    generation++;
    failed = false;
    receipt = connected ? '已重新同步' : '未连接';
    paint();
    onState?.(previous);
    emitBus('sp:stage-recovered');
    if (!quiet) toast('已重新同步舞台状态');
    return true;
  } catch (err) {
    fault(err);
    return false;
  }
}

function fault(err: unknown) {
  if (!failed) toast('画面同步异常，可点击状态栏「同步异常 · 重试」恢复。' + err, 9000);
  failed = true;
  paint();
}

function label(p: Frame) {
  return p.title || p.name || p.path?.split(/[\\/]/).pop() || ({
    clear:'空屏', blank:'文字', lyricshow:'歌词', image:'图片', video:'视频', bible:'经文',
  } as Partial<Record<Frame['kind'], string>>)[p.kind] || p.kind;
}

function paint() {
  const root = document.getElementById('stage-buses');
  if (!root) return;
  const {manual, frozen, program, preview} = mixer;
  const pending = mixer.pending || !!mixer.audio_preview;
  root.classList.toggle('manual', manual);
  root.classList.toggle('pending', pending);
  root.querySelector('#stage-manual')?.setAttribute('aria-pressed', String(manual));
  const receiptEl = root.querySelector<HTMLElement>('#stage-receipt');
  if (receiptEl) {
    receiptEl.textContent = failed ? '同步异常' : receipt;
    if (receiptEl.style) receiptEl.style.cursor = failed ? 'pointer' : '';
    receiptEl.title = failed ? '点击重新与后端同步舞台状态' : '';
    receiptEl.onclick = failed ? () => { recoverStage(); } : null;
  }
  const programEl = root.querySelector('#stage-program');
  if (programEl) programEl.textContent = label(program);
  const previewEl = root.querySelector('#stage-preview');
  if (previewEl) previewEl.textContent = label(preview) + (mixer.audio_preview ? ' · 音频静音预监' : '');
  for (const el of root.querySelectorAll<HTMLButtonElement>('[data-take]')) el.disabled = failed || frozen || !pending;
  const discardEl = root.querySelector<HTMLButtonElement>('#stage-discard');
  if (discardEl) discardEl.disabled = failed || !pending;
}

export function setConnected(open: boolean) {
  connected = open;
  awaiting = 0;
  early = null;
  receipt = open ? '等待回执' : '未连接';
  clearTimeout(timeout);
  paint();
}

let onState: Controls['changed'] | undefined;
export function bindStage({toggle, take, discard, changed}: Controls) {
  onState = changed;
  const manualEl = document.getElementById('stage-manual');
  if (manualEl) manualEl.onclick = toggle;
  const discardEl = document.getElementById('stage-discard');
  if (discardEl) discardEl.onclick = discard;
  for (const el of document.querySelectorAll<HTMLButtonElement>('#stage-buses [data-take]')) {
    el.onclick = () => take(el.dataset.take as Transition);
  }
  listen('stage:applied', ({payload}) => {
    if (!connected || !Number.isSafeInteger(payload?.revision)) return;
    if (!Number.isSafeInteger(payload.frame) || payload.revision < awaiting ||
        payload.revision > mixer.revision + 1 || payload.frame < mixer.frame ||
        payload.frame > mixer.frame + 1) return;
    // 输出窗可能比主控先收到 IPC。
    if (!early || early.revision <= payload.revision) early = payload;
    confirmOutput();
  }).catch(() => {});
  paint();
}

let early: Applied | null = null;
function confirmOutput() {
  if (!awaiting || early?.revision !== awaiting || early.frame !== mixer.frame) return;
  clearTimeout(timeout);
  receipt = '输出已接收';
  paint();
}

// 同一条指令可能先收到事件，也可能先收到 invoke 回执。仅在首次采纳时通知。
let pendingHook: {id: string; beforeChange: ChangeHook} | null;
function accept({id, state, output, delivery_error, error}: Receipt | Rehearsal, hook?: ChangeHook) {
  if (state.revision <= mixer.revision) return;
  const previous = mixer;
  mixer = state;
  const beforeChange = hook || (pendingHook?.id === id ? pendingHook?.beforeChange : null);
  if (!error && beforeChange) {
    try { beforeChange(state); }
    catch (err) { toast('画面已更新，操作面板刷新失败：' + err, 6000); }
  }
  if (delivery_error) {
    clearTimeout(timeout);
    awaiting = 0;
    receipt = '发送失败';
    toast('输出发送失败，请重连输出窗口。' + delivery_error);
  } else if (connected && output) {
    awaiting = state.revision;
    receipt = '同步中';
    clearTimeout(timeout);
    timeout = setTimeout(() => { receipt = '未收到回执'; paint(); }, 3000);
    confirmOutput();
  }
  paint();
  if (previous.audio_preview && !state.audio_preview) emitBus('sp:audio-preview-closed', state.audio_live);
  emitBus('sp:screen-change');
  onState?.(previous);
}

interface PendingEdit {
  bus: 'pvw' | 'pgm';
  selection: number;
  batch: number;
  volume: boolean;
  superseded?: boolean;
}
interface ApplyOptions {
  selectTrack?: boolean;
  stepTrack?: boolean;
  userStop?: boolean;
}
let serial = 0;
let generation = 0;
let queued = 0;
let confirmed = 0;
let pendingStep: PendingEdit | null = null;
let pendingVolume: PendingEdit | null = null;

export function audioTarget(): {bus: 'pvw' | 'pgm'; session: number} {
  const preview = mixer.manual || mixer.pending || mixer.frozen || !!mixer.audio_preview;
  const session = (mixer.audio_preview || mixer.audio_live)?.session || 0;
  return {bus:preview ? 'pvw' : 'pgm', session};
}

// 同批指令只能接在上一条成功回执之后，冲突时丢弃依赖它的排队操作。
export function applyStage(change: Change, beforeChange?: ChangeHook, {selectTrack = false, stepTrack = false, userStop = false}: ApplyOptions = {}): Promise<Mixer | null> {
  if (failed) {
    return recoverStage().then(ok => {
      if (!ok || failed) {
        toast('画面同步异常，操作未执行。请点击状态栏「同步异常 · 重试」。', 6000);
        return null;
      }
      // 超时后切换类指令可能已经生效，重放会把黑屏或冻结扳回去。
      if (change.toggle || change.black != null || change.frozen != null || change.manual != null) {
        toast('已重新同步舞台状态，请再操作一次。', 4000);
        return mixer;
      }
      return applyStage(change, beforeChange, {selectTrack, stepTrack, userStop});
    });
  }
  const command = structuredClone(change);
  if (rehearsal) {
    const result = rehearsal.rehearse(mixer, command);
    if (result.error) {
      toast(result.error);
      return Promise.resolve(null);
    }
    accept(result, beforeChange);
    if (result.message) emit('output:set', result.message).catch(err => toast('输出发送失败：' + err));
    return Promise.resolve(mixer);
  }
  const selection = mixer.selection_revision;
  const editing = (command.video || command.audio) && command.previewRevision === mixer.preview_revision;
  const issuedAt = Date.now();
  const id = String(++serial);
  const batch = generation;
  const stop = userStop && command.audio?.action === 'stop';
  const step = stepTrack && selectTrack && command.audio?.action === 'play';
  const volume = command.audio?.action === 'set_volume';
  const queuedAt = (step || stop || volume) && queued > 0 ? performance.now() : null;
  // 相邻的切歌或推子按类型各自合并只留最后一次。停止同时取消尚未送出的切歌和推子。
  const audioCmd = command.audio;
  const sameScope = (p: PendingEdit | null) =>
    !!p && !!audioCmd && p.bus === audioCmd.bus && p.selection === selection && p.batch === batch;
  const edit: PendingEdit | null = (step || volume) && audioCmd ? {bus:audioCmd.bus, selection, batch, volume} : null;
  if (stop) {
    if (sameScope(pendingStep)) pendingStep!.superseded = true;
    if (sameScope(pendingVolume)) pendingVolume!.superseded = true;
    pendingStep = null;
    pendingVolume = null;
  } else if (edit) {
    if (volume) {
      if (sameScope(pendingVolume)) pendingVolume!.superseded = true;
      pendingVolume = edit;
    } else {
      if (sameScope(pendingStep)) pendingStep!.superseded = true;
      pendingStep = edit;
    }
  } else {
    pendingStep = null;
    pendingVolume = null;
  }
  if (queued === 0) confirmed = mixer.revision;
  queued++;
  const next = queue.then(async () => {
    if (edit && pendingStep === edit) pendingStep = null;
    if (edit && pendingVolume === edit) pendingVolume = null;
    if (failed || batch !== generation || edit?.superseded) return null;
    let sentAt = issuedAt;
    // 连续拖动可接续同一片源已确认的编辑，切出与撤回始终绑定点击时的版本。
    if (editing && selection === mixer.selection_revision && confirmed === mixer.revision) {
      command.previewRevision = mixer.preview_revision;
      // 连续选曲在入队时可能共用旧会话。明确选曲和用户停止可接续已确认的会话，
      // 旧曲的暂停、拖动、伴奏和声卡操作不能跟到下一曲，也不能取消后续选曲。
      const audio = command.audio;
      if (audio) {
        const {bus, session} = audioTarget();
        // 慢声卡的上一曲回执可能耗尽 3 秒。仅在同一输出和已确认版本上
        // 为最终操作生成新请求，仍受 IPC 超时上限约束，绝不重发已发送的操作。
        if (audio.bus === bus && queuedAt !== null &&
            performance.now() - queuedAt < IPC_TIMEOUT_MS) sentAt = Date.now();
        if (audio.bus === bus && audio.session !== session) {
          if (!stop && (audio.action !== 'play' || !selectTrack)) return null;
          audio.session = session;
        }
      }
    }
    const request = {id, issuedAt:sentAt, expectedRevision:confirmed, change:command};
    if (beforeChange) pendingHook = {id, beforeChange};
    const result = await stageRequest('stage_apply', {request});
    if (result.id !== id || (!result.error && result.state.revision !== confirmed + 1)) {
      throw Error('画面指令回执不匹配');
    }
    confirmed = result.state.revision;
    if (result.error) {
      generation++;
      // 引擎重启会重置会话号，拒绝的指令不推进舞台版本。只校正同版本的直播会话，不重放。
      if (command.audio && result.state.revision === mixer.revision && result.state.audio_live) {
        mixer = {...mixer, audio_live:result.state.audio_live};
      }
      toast((command.audio ? '音频' : '画面') + '操作未执行，请核对后重试。' + result.error);
    }
    accept(result);
    return result.error ? null : result.state;
  }).catch(err => {
    generation++;
    fault(err);
    return null;
  }).finally(() => { pendingHook = null; queued--; });
  queue = next;
  return next;
}
