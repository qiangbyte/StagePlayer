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

// IPC 无响应时走现有同步异常路径，不能自动重发可能已生效的指令。
function stageRequest(command: 'stage_read', args: undefined): Promise<Mixer>;
function stageRequest(command: 'stage_apply', args: {request: Request}): Promise<Receipt>;
async function stageRequest(...args: ['stage_read', undefined] | ['stage_apply', {request: Request}]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke(...args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('舞台请求超时，执行结果未知')), 10000);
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
    const state = await stageRequest('stage_read', undefined);
    if (state.revision >= mixer.revision) mixer = state;
  } catch (err) { fault(err); }
}

function fault(err: unknown) {
  if (!failed) toast('画面同步异常，请重新加载主控并核对输出。' + err, 9000);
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
  const receiptEl = root.querySelector('#stage-receipt');
  if (receiptEl) receiptEl.textContent = failed ? '同步异常' : receipt;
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

let serial = 0;
let generation = 0;
let queued = 0;
let confirmed = 0;

// 同批指令只能接在上一条成功回执之后，冲突时丢弃依赖它的排队操作。
export function applyStage(change: Change, beforeChange?: ChangeHook): Promise<Mixer | null> {
  if (failed) return Promise.resolve(null);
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
  if (queued === 0) confirmed = mixer.revision;
  queued++;
  const next = queue.then(async () => {
    if (failed || batch !== generation) return null;
    // 连续拖动可接续同一片源已确认的编辑，切出与撤回始终绑定点击时的版本。
    if (editing && selection === mixer.selection_revision && confirmed === mixer.revision) {
      command.previewRevision = mixer.preview_revision;
    }
    const request = {id, issuedAt, expectedRevision:confirmed, change:command};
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
