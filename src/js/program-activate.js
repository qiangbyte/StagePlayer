// 节目单 · 激活 / 上一条下一条 / 播放按钮（从 program.js 拆出）

import { toast, convertFileSrc } from './util.js';
import {
  pushToOutput, claimOutputSeq, isOutputFrozen, isOutputWindowOpen, getCurrentOutput, getLiveVideoProgress,
} from './output-main.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  toggleAudio,
} from './audio.js';
import { playByPath as videoPlay, toggleVideo } from './video.js';
import { playPage as pptPlayPage } from './ppt.js';
import { playPage as pdfPlayPage } from './pdf.js';
import { blankToOutputPayload } from './blank-page.js';
import { bibleToOutputPayload } from './bible-page.js';
import { playLyricsItem } from './lyrics-show.js';
import { walkStart, syncItemRemain } from './program-tick.js';

let h = {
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

export function bindActivateHost(host) {
  h = { ...h, ...host };
}

export function syncPlayGoBtn() {
  const go = h.$('pg-go');
  if (!go) return;
  const activeId = h.getActiveItemId();
  const item = h.curEvent()?.items.find((i) => i.id === activeId);
  const snap = getAudioSnapshot();
  const vLive = item?.type === 'video' ? getLiveVideoProgress() : null;
  const live = (item?.type === 'audio' && snap.path === item.path && snap.playing)
    || !!(vLive && vLive.path === item.path && vLive.playing);
  go.textContent = live ? '⏸' : '▶';
  go.title = live ? '暂停（G / 空格）；连按 G 两次重新播放' : '播放当前（G / 空格）；连按 G 两次重新播放';
  go.classList.toggle('is-pause', live);
}

let lastGateToastAt = 0;
let lastGateKind = '';
function toastOutputGate(kind, msg) {
  const now = Date.now();
  if (kind === lastGateKind && now - lastGateToastAt < 4200) return;
  lastGateKind = kind;
  lastGateToastAt = now;
  toast(msg, 2800);
}

function warnOutputGates(item) {
  // 纯后台音乐不强制要求输出窗
  if (item?.type === 'audio' && (h.getSplitAvMode() || !document.getElementById('audio-auto-push')?.checked)) {
    if (isOutputFrozen()) toastOutputGate('frozen', '观众画面仍冻结 · 点「解冻」后再换页');
    return;
  }
  if (!isOutputWindowOpen()) {
    toastOutputGate('closed', '仅预览 · 观众还看不到 · 按 F 或点「全屏输出」');
  } else if (isOutputFrozen()) {
    toastOutputGate('frozen', '观众画面仍冻结 · 点「解冻」后再换页');
  }
}

export async function activate(item) {
  if (!item) return false;
  // 音画分离模式：点击音乐只切背景声，绝不抢走当前大屏 PPT/PDF/经文/歌词的焦点
  if (h.getSplitAvMode() && item.type === 'audio') {
    const snap = getAudioSnapshot();
    if (snap.path === item.path && h.getBgAudioItemId() === item.id) {
      toggleAudio();
      h.syncAudioFloat();
      h.paintBgAudioCards();
      return true;
    }
    return h.playBgAudioItem(item);
  }
  warnOutputGates(item);
  walkStart(item);
  document.dispatchEvent(new CustomEvent('sp:program-activated', { detail: { id: item.id, type: item.type } }));
  const seq = claimOutputSeq();
  h.setActivateSeq(seq);
  h.setActiveItemId(item.id);
  if (item.type === 'audio') h.setBgAudioItemId(item.id);
  h.paintActiveState();
  h.updateNowBar();
  h.syncAudioBar(true);
  h.syncAudioFloat();
  syncPlayGoBtn();
  syncItemRemain();
  h.scrollActiveIntoView();

  const stay = { stay: true, outputSeq: seq };
  try {
    if (item.type === 'image') {
      if (!pushToOutput({ kind: 'image', src: convertFileSrc(item.path) }, seq)) return false;
    } else if (item.type === 'blank') {
      if (!pushToOutput(blankToOutputPayload(item), seq)) return false;
    } else if (item.type === 'bible') {
      if (!pushToOutput(bibleToOutputPayload(item), seq)) return false;
    } else if (item.type === 'lyrics') {
      if (!playLyricsItem(item, seq)) return false;
    } else if (item.type === 'ppt') {
      await pptPlayPage(item.path, item.page ?? 0, stay);
    } else if (item.type === 'pdf') {
      await pdfPlayPage(item.path, item.page ?? 0, stay);
    } else if (item.type === 'audio') {
      // 叠播：只出声，不推音频卡盖掉当前画面；需要标题卡可在音频页手动推
      await Promise.resolve(audioPlay(item.path, { ...stay, pushOutput: false }));
    } else if (item.type === 'video') {
      await Promise.resolve(videoPlay(item.path, stay));
    } else {
      throw new Error('未知类型：' + item.type);
    }
    if (seq !== h.getActivateSeq()) return false;
    // 进条备注闪提示（同条重进不刷）
    flashItemNote(item);
    flashStartAt(item);
    return true;
  } catch (err) {
    if (seq === h.getActivateSeq()) toast('播放失败：' + err);
    return false;
  } finally {
    if (seq === h.getActivateSeq()) {
      h.syncAudioBar(true);
      h.syncAudioFloat();
    }
  }
}

let lastNoteFlashId = '';
function flashItemNote(item) {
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

let lastStartAtFlashId = '';
function flashStartAt(item) {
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
  if (idx < 0) idx = 0;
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
export function programStepIndex(items, index, delta, split = h.getSplitAvMode()) {
  if (!delta) return -1;
  let next = index + delta;
  while (split && items[next]?.type === 'audio') next += Math.sign(delta);
  return items[next] ? next : -1;
}

/** 上一条 / 下一条并立即播放（演出走台核心；音画分离开启时自动跳过音频条） */
export function programStep(delta) {
  const ev = h.curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  const activeId = h.getActiveItemId();
  const idx = activeId ? ev.items.findIndex((i) => i.id === activeId) : -1;
  const next = programStepIndex(ev.items, idx, delta);
  if (next < 0) {
    if (idx < 0 && delta > 0 && h.getSplitAvMode()) toast('本场只有背景音乐，请直接选择音乐播放');
    else if (delta > 0) toast('已到末条 · 点指挥条「回第一条」或 Shift+Enter 回上一条', 2600);
    else toast('已到第一条', 1600);
    return false;
  }
  activate(ev.items[next]);
  return true;
}
