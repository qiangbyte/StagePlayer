import {skipped as isSkipped} from './program-skip.js';
import type { ProgramEvent, ProgramItem } from './program-store.js';

type Id = ProgramItem['id'] | null;
interface Transition {
  seq: number;
  controller: AbortController;
  eventId?: string;
  id: ProgramItem['id'];
  target: string;
  phase: 'loading' | 'failed';
  message: string;
}
export interface ActivateHost {
  curEvent(): ProgramEvent | null | undefined;
  getActiveItemId(): Id;
  setActiveItemId(id: Id): void;
  getActivateSeq(): number;
  setActivateSeq(seq: number): void;
  getSplitAvMode(): boolean;
  getBgAudioItemId(): Id;
  setBgAudioItemId(id: Id): void;
  playBgAudioItem(item: ProgramItem, opts?: { stepTrack?: boolean; skipGuard?: boolean }): Promise<boolean>;
  paintActiveState(): void;
  updateNowBar(): void;
  syncAudioBar(force?: boolean): void;
  syncAudioFloat(): void;
  scrollActiveIntoView(): void;
  paintBgAudioCards(): void;
  $(id: string): HTMLElement | null;
}

import { sermonBoundary, isSermonPart } from './service-plan.js';
// 节目单 · 激活 / 上一条下一条 / 播放按钮（从 program.js 拆出）

import { toast, convertFileSrc } from './util.js';
import {
  isReplayGuardOn as isGuardOn,
  isReplayPlayed,
  markReplayPlayed,
  setReplayGuardState,
  guardReplayClick as checkReplayGuard,
} from './replay-guard.js';
import {
  pushToOutput, outputConfirmation, claimOutputSeq, currentOutputSeq, isOutputFrozen, isOutputWindowOpen, getCurrentOutput, getLiveVideoProgress,
} from './output-main.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  toggleAudio,
  fadeOutPauseAudio,
} from './audio.js';
import { playByPath as videoPlay, toggleVideo } from './video.js';
import { playPage as pptPlayPage } from './ppt.js';
import { playPage as pdfPlayPage } from './pdf.js';
import { blankToOutputPayload } from './blank-page.js';
import { bibleToOutputPayload } from './bible-page.js';
import { playLyricsItem } from './lyrics-show.js';
import { walkStart, syncItemRemain } from './program-tick.js';

let h: ActivateHost = {
  curEvent: () => null,
  getActiveItemId: () => null,
  setActiveItemId: () => {},
  getActivateSeq: () => 0,
  setActivateSeq: () => {},
  getSplitAvMode: () => false,
  getBgAudioItemId: () => null,
  setBgAudioItemId: () => {},
  playBgAudioItem: async () => false,
  paintActiveState: () => {},
  updateNowBar: () => {},
  syncAudioBar: () => {},
  syncAudioFloat: () => {},
  scrollActiveIntoView: () => {},
  paintBgAudioCards: () => {},
  $: (id) => document.getElementById(id),
};

export function bindActivateHost(host: Partial<ActivateHost>) {
  h = { ...h, ...host };
}

/** 正式活动防重放保护（与音频库、视频库共用状态；默认关闭，进入现场模式自动开启） */
export function isReplayGuardOn() {
  return isGuardOn();
}

export function isItemPlayed(itemId: string | number | null | undefined) {
  const eventId = h.curEvent()?.id;
  if (!eventId) return false;
  return isReplayPlayed('program', itemId, eventId);
}

export function setReplayGuard(next: boolean, silent = false) {
  const out = setReplayGuardState(next, {
    silent,
    seedProgram: { eventId: h.curEvent()?.id, activeId: h.getActiveItemId() },
  });
  h.paintActiveState();
  return out;
}

export function toggleReplayGuard() {
  return setReplayGuard(!isGuardOn(), false);
}

function guardReplayClick(item: ProgramItem): boolean {
  if (!item.id) return false;
  const eventId = h.curEvent()?.id;
  if (!eventId) return false;
  const id = String(item.id);
  const escaped = CSS.escape(id);
  return checkReplayGuard({
    scope: 'program',
    group: eventId,
    key: id,
    currentKey: h.getActiveItemId(),
    label: item.name || item.title || '该节目',
    selectors: [
      `#pg-items .pg-item[data-id="${escaped}"]`,
      `#room-board button[data-id="${escaped}"]`,
    ],
  });
}

export function syncPlayGoBtn() {
  const go = h.$('pg-go');
  if (!go) return;
  const activeId = h.getActiveItemId();
  const item = h.curEvent()?.items.find((i) => i.id === activeId);
  const snap = getAudioSnapshot();
  const vLive = item?.type === 'video' ? getLiveVideoProgress() : null;
  const live = (item?.type === 'audio' && snap.path === item.path && snap.playing)
    || !!(vLive && vLive.path === item!.path && vLive.playing);
  go.textContent = live ? '⏸' : '▶';
  go.title = live ? '暂停（G / 空格）；连按 G 两次重新播放' : '播放当前（G / 空格）；连按 G 两次重新播放';
  go.classList.toggle('is-pause', live);
}

let lastGateToastAt = 0;
let lastGateKind = '';
function toastOutputGate(kind: string, msg: string) {
  const now = Date.now();
  if (kind === lastGateKind && now - lastGateToastAt < 4200) return;
  lastGateKind = kind;
  lastGateToastAt = now;
  toast(msg, 2800);
}

function warnOutputGates(item: ProgramItem) {
  // 纯后台音乐不强制要求输出窗
  if (item?.type === 'audio' && (h.getSplitAvMode() || !(document.getElementById('audio-auto-push') as HTMLInputElement | null)?.checked)) {
    if (isOutputFrozen()) toastOutputGate('frozen', '观众画面仍冻结 · 点「解冻」后再换页');
    return;
  }
  if (!isOutputWindowOpen()) {
    if (item?.type === 'video') {
      toastOutputGate('local-video', '视频在本机播放 · 按 F 投屏');
      return;
    }
    toastOutputGate('closed', '仅预览 · 观众还看不到 · 按 F 或点「全屏输出」');
  } else if (isOutputFrozen()) {
    toastOutputGate('frozen', '观众画面仍冻结 · 点「解冻」后再换页');
  }
}

// 请求中的节目只作连续翻页的游标。当前节目、计时和远控状态在输出采纳后统一提交。
let transition: Transition | null = null;
let loadingTimer: number | undefined;
function targetOf(item: ProgramItem) {
  return JSON.stringify([item.id, item.type, item.path, item.page, item.songId, item.sectionIndex]);
}

export function programTransition() {
  if (!transition || transition.eventId !== h.curEvent()?.id) return null;
  if (transition.phase === 'loading' && transition.seq !== currentOutputSeq()) return null;
  const item = h.curEvent()!.items.find(it => it.id === transition!.id);
  if (!item || transition.target !== targetOf(item)) return null;
  const { id, phase, message } = transition;
  return { id, phase, message, type: item.type, index: h.curEvent()!.items.indexOf(item) + 1,
    name: item.name || item.title || '未命名' };
}

function announce() {
  document.dispatchEvent(new CustomEvent('sp:program-transition'));
}

// 进出证道或切页尚未完成时，翻页笔不能拿加载中的目标再往后跳一页。
export function sermonLoading() {
  const pending = programTransition();
  if (pending?.phase !== 'loading') return false;
  const ev = h.curEvent();
  const active = h.getActiveItemId();
  return !!ev?.service && ev.items.some(i => isSermonPart(i.servicePart) && (i.id === pending.id || i.id === active));
}

export function clearTransition() {
  if (!transition) return;
  clearTimeout(loadingTimer);
  transition.controller.abort();
  if (transition.phase === 'loading' && transition.seq === currentOutputSeq()) claimOutputSeq();
  transition = null;
  announce();
}

async function decodeImage(src: string) {
  const image = new Image();
  image.src = src;
  try { await image.decode(); }
  catch { throw new Error('图片缺失或无法读取'); }
}

export async function activate(
  item: ProgramItem | null | undefined,
  restoreFrame: ((seq: number) => boolean) | null = null,
  opts?: { skipReplayGuard?: boolean; autoStart?: boolean },
) {
  if (!item) return false;
  if(isSkipped(item) && !restoreFrame){toast('该节目已跳过，请先恢复');return false;}
  // 活动防重放：已播过的条目需间隔 500ms 后（3.5 秒内）再点一次或再按一次上一条才重播；未播过的临场跳播与明确设定的定时/倒计时自动开播不受影响。
  if (typeof restoreFrame !== 'function' && !opts?.skipReplayGuard && guardReplayClick(item)) return false;
  // 音画分离模式：点击音乐只切背景声，绝不抢走当前大屏 PPT/PDF/经文/歌词的焦点
  if (h.getSplitAvMode() && item.type === 'audio') {
    const snap = getAudioSnapshot();
    if (snap.path === item.path && h.getBgAudioItemId() === item.id) {
      if(opts?.autoStart && snap.playing)return true;
      toggleAudio();
      h.syncAudioFloat();
      h.paintBgAudioCards();
      return true;
    }
    return h.playBgAudioItem(item, opts?.skipReplayGuard ? { skipGuard: true } : undefined);
  }
  const seq = claimOutputSeq();
  h.setActivateSeq(seq);
  transition?.controller.abort();
  const request: Transition = {
    seq, controller: new AbortController(), eventId: h.curEvent()?.id,
    id: item.id, target: targetOf(item), phase: 'loading', message: '正在准备',
  };
  clearTimeout(loadingTimer);
  const hadNotice = !!transition;
  transition = request;
  if (hadNotice) announce();
  loadingTimer = setTimeout(announce, 250);
  const valid = () => transition === request && seq === currentOutputSeq() && !!programTransition();
  const stay = { stay: true, outputSeq: seq };
  try {
    if (typeof restoreFrame === 'function') {
      if (!valid() || !restoreFrame(seq)) return false;
    } else if (item.type === 'image') {
      const src = convertFileSrc(item.path);
      await decodeImage(src);
      if (!valid() || !pushToOutput({ kind: 'image', path: item.path, src }, seq)) return false;
    } else if (item.type === 'blank') {
      if (!pushToOutput(blankToOutputPayload(item), seq)) return false;
    } else if (item.type === 'bible') {
      if (!pushToOutput(bibleToOutputPayload(item), seq)) return false;
    } else if (item.type === 'lyrics') {
      if (!playLyricsItem(item, seq)) throw new Error('请检查歌词内容和分段');
    } else if (item.type === 'ppt') {
      await pptPlayPage(item.path, item.page ?? 0, stay);
    } else if (item.type === 'pdf') {
      await pdfPlayPage(item.path, item.page ?? 0, stay);
    } else if (item.type === 'audio') {
      // 叠播：只出声，不推音频卡盖掉当前画面；需要标题卡可在音频页手动推
      await Promise.resolve(audioPlay(item.path, { ...stay, pushOutput: false }));
    } else if (item.type === 'video') {
      await videoPlay(item.path, { ...stay, verify: true, signal: request.controller.signal });
    } else {
      throw new Error('未知类型：' + item.type);
    }
    const confirmed = outputConfirmation(seq);
    if (confirmed && !await confirmed) throw new Error('画面指令未被采纳，请核对后重试');
    if (!valid()) return false;
    clearTimeout(loadingTimer);
    transition = null;
    warnOutputGates(item);
    const committed = h.curEvent()!.items.find(it => it.id === request.id)!;
    if (isGuardOn() && committed.id != null && request.eventId) {
      markReplayPlayed('program', committed.id, request.eventId);
    }
    walkStart(committed);
    // 有声视频开播时自动平滑淡出正在播的背景音乐，避免双音轨撞车；若视频本身已静音（如纯视觉背景）则保留音乐。
    if (committed.type === 'video' && getAudioSnapshot().playing) {
      const vVolEl = document.getElementById('video-volume') as HTMLInputElement | null;
      const vVol = vVolEl ? Number(vVolEl.value) : 0.9;
      if (!Number.isFinite(vVol) || vVol > 0.02) {
        void fadeOutPauseAudio(1.2);
        toast('已自动淡出背景音乐，避免与视频声音冲突', 2800);
      }
    }
    h.setActiveItemId(committed.id);
    document.dispatchEvent(new CustomEvent('sp:program-activated', { detail: { id: item.id, type: item.type } }));
    if (item.type === 'audio') h.setBgAudioItemId(item.id);
    h.paintActiveState();
    h.updateNowBar();
    syncPlayGoBtn();
    syncItemRemain();
    h.scrollActiveIntoView();
    announce();
    // 进条备注闪提示（同条重进不刷）
    flashItemNote(item);
    flashStartAt(item);
    return true;
  } catch (err) {
    if (valid()) {
      clearTimeout(loadingTimer);
      request.phase = 'failed';
      request.message = (err as Error)?.message || String(err);
      announce();
      if (!h.$('panel-program')?.classList.contains('active')) toast('未切换 · ' + request.message, 3500);
    }
    return false;
  } finally {
    if (transition === request && request.phase === 'loading') clearTransition();
    if (seq === h.getActivateSeq()) {
      h.syncAudioBar(true);
      h.syncAudioFloat();
    }
  }
}

let lastNoteFlashId: Id = '';
function flashItemNote(item: ProgramItem) {
  const note = (item?.note || '').trim();
  if (!note || item.id === lastNoteFlashId) return;
  lastNoteFlashId = item.id;
  const short = note.length > 40 ? `${note.slice(0, 40)}…` : note;
  toast(`备注：${short}`, 3200);
  const el = document.querySelector('.pg-now-note.has-text') || document.getElementById('pg-now-note');
  if (el) {
    el.classList.add('is-flash');
    setTimeout(() => el.classList.remove('is-flash'), 1200);
  }
}

let lastStartAtFlashId: Id = '';
function flashStartAt(item: ProgramItem) {
  if (item?.type !== 'audio') return;
  const sec = Math.max(0, Number(item.startAt) || 0);
  if (sec <= 0 || item.id === lastStartAtFlashId) return;
  lastStartAtFlashId = item.id;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  toast(`从 ${m}:${String(s).padStart(2, '0')} 起播（非曲头）`, 2800);
}

/** 播放当前条；若还没选则播第一条。音乐正在播时改为暂停/继续 */
export function programGo() {
  const ev = h.curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  const activeId = h.getActiveItemId();
  let idx = -1;
  if (activeId) idx = ev.items.findIndex((i) => i.id === activeId);
  if (idx < 0 || isSkipped(ev.items[idx])) idx = ev.items.findIndex(it=>!isSkipped(it));
  if(idx<0){toast('本场节目均已跳过');return false;}
  const item = ev.items[idx];
  if (item.type === 'audio') {
    const snap = getAudioSnapshot();
    if (snap.path === item.path) {
      toggleAudio();
      syncPlayGoBtn();
      syncItemRemain();
      return true;
    }
  }
  if (item.type === 'video') {
    const out = getCurrentOutput();
    if (out.kind === 'video' && out.path === item.path) {
      toggleVideo();
      syncPlayGoBtn();
      syncItemRemain();
      return true;
    }
  }
  activate(item);
  return true;
}

/** 指挥条、遥控预告和实际切换共用同一套顺序。-1 表示该方向没有可切换的节目。 */
export function programStepIndex(items: ProgramItem[], index: number, delta: number, split = h.getSplitAvMode()) {
  if (!delta) return -1;
  let next = index + delta;
  while (isSkipped(items[next]) || (split && items[next]?.type === 'audio')) next += Math.sign(delta);
  return items[next] ? next : -1;
}

/** 上一条 / 下一条并立即播放（演出走台核心；音画分离开启时自动跳过音频条） */
export function programStep(delta: number) {
  if (sermonLoading()) return true;
  const ev = h.curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  const pending = programTransition();
  const activeId = pending?.phase === 'loading' ? pending.id : h.getActiveItemId();
  const idx = activeId ? ev.items.findIndex((i) => i.id === activeId) : -1;
  const next = programStepIndex(ev.items, idx, delta);
  if (sermonBoundary(ev, idx, next)) {
    toast(delta > 0 ? '证道已到末页 · 请在流程栏选择下一环节' : '证道已到首页');
    return true;
  }
  if (next < 0) {
    if (idx < 0 && delta > 0 && h.getSplitAvMode()) toast('本场只有背景音乐，请直接选择音乐播放');
    else if (delta > 0) toast('已到末条 · 点指挥条「回第一条」或 Shift+Enter 回上一条', 2600);
    else toast('已到第一条', 1600);
    return false;
  }
  activate(ev.items[next]);
  return true;
}
