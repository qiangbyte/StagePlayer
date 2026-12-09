// 节目单 · 激活 / 上一条下一条 / 播放按钮（从 program.js 拆出）

import { toast, convertFileSrc } from './util.js';
import {
  pushToOutput, claimOutputSeq, isOutputFrozen,
} from './output-main.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  toggleAudio,
} from './audio.js';
import { playByPath as videoPlay } from './video.js';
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
  const live = item?.type === 'audio' && snap.path === item.path && snap.playing;
  go.textContent = live ? '⏸' : '▶';
  go.title = live ? '暂停（G / 空格）；连按 G 两次重新播放' : '播放当前（G）；连按两次重新播放';
  go.classList.toggle('is-pause', live);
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
  walkStart(item);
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
    // 冻结时预览已更新但扩展屏未换——对 cue 视为未完成
    if (isOutputFrozen()) return true;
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
  activate(item);
  return true;
}

/** 上一条 / 下一条并立即播放（演出走台核心；音画分离开启时自动跳过音频条） */
export function programStep(delta) {
  const ev = h.curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  const activeId = h.getActiveItemId();
  let idx = activeId ? ev.items.findIndex((i) => i.id === activeId) : -1;
  if (idx < 0) idx = delta > 0 ? -1 : 0;
  let next = idx + delta;
  if (h.getSplitAvMode()) {
    while (next >= 0 && next < ev.items.length && ev.items[next].type === 'audio') {
      next += delta > 0 ? 1 : -1;
    }
  }
  if (next < 0 || next >= ev.items.length) {
    return false;
  }
  activate(ev.items[next]);
  return true;
}
