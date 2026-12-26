import {skipped as isSkipped} from './program-skip.js';
import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'getActiveItemId' | 'save' | 'renderItems' | 'syncAudioBar' | 'syncPlayGoBtn' | 'updateNowBar' | 'activate' | 'activeIndex' | '$'>;
// 节目单背景音乐坞 + 底部漂浮播控（从 program.js 拆出）

import { esc, fileName, toast, lsGet, lsSet } from './util.js';
import { guardReplayClick, isReplayGuardOn, isReplayPlayed, markReplayPlayed } from './replay-guard.js';
import { showCtxMenu } from './ctx-menu.js';
import { bindCardDrag } from './list-drag.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  toggleAudio,
  stopAudio,
  fadeOutPauseAudio,
  audioStep,
  isAudioBgOnly,
  setAudioBgOnly,
  seekAudio,
} from './audio.js';
import { fmtClock } from './program-seek-ui.js';

const LS_PG_AUDIO_MODE = 'sp.pg.audioMode';
const LS_PG_SPLIT_AV = 'sp.pg.splitAv';
const PG_AUDIO_MODES = ['stop', 'one', 'next-audio', 'next-all'];
const PG_AUDIO_MODE_LABELS: Record<string, string> = {
  stop: '播完停',
  one: '单曲循环',
  'next-audio': '顺播下首',
  'next-all': '顺播下条',
};

let pgAudioMode = PG_AUDIO_MODES.includes(lsGet(LS_PG_AUDIO_MODE, 'stop') as string)
  ? lsGet(LS_PG_AUDIO_MODE, 'stop') as string
  : 'stop';
let splitAvMode = !!lsGet(LS_PG_SPLIT_AV, false);
let bgAudioItemId: Item['id'] | null = null;
let lastPrefsEventId: Show['id'] | null = null;
let lastBgAudioSig = '';
let nextAllTimer = 0;
let nextAllPending: {id: Item['id']; name: string; at: number} | null = null;

/** 取消「顺播下条」倒计时（指挥条 chip / Esc） */
export function cancelPendingNextAll({ silent = false } = {}) {
  if (!nextAllTimer) return false;
  clearTimeout(nextAllTimer);
  nextAllTimer = 0;
  nextAllPending = null;
  document.dispatchEvent(new CustomEvent('sp:next-all-pending', { detail: null }));
  if (!silent) toast('已取消自动切条', 1800);
  return true;
}

export function getPendingNextAll() {
  return nextAllPending;
}

let h: Omit<Bindings, '$' | 'curEvent' | 'save'> & {
  $(id: string): HTMLElement | null;
  curEvent(): Show | null | undefined;
  save(options?: {soft?: boolean}): void;
} = {
  $: (id) => document.getElementById(id),
  curEvent: () => null,
  getActiveItemId: () => null,
  save: () => {},
  renderItems: () => {},
  syncAudioBar: () => {},
  syncPlayGoBtn: () => {},
  updateNowBar: () => {},
  activate: async () => false,
  activeIndex: () => -1,
};

export function bindAudioDockHost(host: Bindings) {
  h = { ...h, ...host };
}

export function getSplitAvMode() {
  return splitAvMode;
}

export function setSplitAvMode(v: boolean) {
  splitAvMode = !!v;
}

export function getBgAudioItemId() {
  return bgAudioItemId;
}

export function setBgAudioItemId(id: Item['id'] | null) {
  bgAudioItemId = id || null;
}

export function getPgAudioMode() {
  return pgAudioMode;
}

/** 切换节目单场次时，加载该场次独立的「音画分离」与「音乐播完策略」偏好 */
export function syncEventPrefs(force = false) {
  const ev = h.curEvent();
  const id = ev?.id || '';
  if (!force && id === lastPrefsEventId) return;
  lastPrefsEventId = id;
  splitAvMode = typeof ev?.splitAv === 'boolean' ? ev.splitAv : !!lsGet(LS_PG_SPLIT_AV, false);
  pgAudioMode = PG_AUDIO_MODES.includes(ev?.audioMode!)
    ? ev!.audioMode!
    : (PG_AUDIO_MODES.includes(lsGet(LS_PG_AUDIO_MODE, 'stop') as string) ? lsGet(LS_PG_AUDIO_MODE, 'stop') as string : 'stop');
  paintSplitAvBtn();
  paintPgAudioModeBtns();
}

export function pgAudioModeLabel() {
  return PG_AUDIO_MODE_LABELS[pgAudioMode] || '播完停';
}

export function cyclePgAudioMode() {
  const i = PG_AUDIO_MODES.indexOf(pgAudioMode);
  pgAudioMode = PG_AUDIO_MODES[(i + 1) % PG_AUDIO_MODES.length];
  lsSet(LS_PG_AUDIO_MODE, pgAudioMode);
  const ev = h.curEvent();
  if (ev) {
    ev.audioMode = pgAudioMode;
    h.save({ soft: true });
  }
  paintPgAudioModeBtns();
  h.updateNowBar?.();
  const tips: Record<string, string> = {
    stop: '音乐播完策略：播完停（放完这首即停止）',
    one: '音乐播完策略：单曲循环（循环播放当前这首）',
    'next-audio': '音乐播完策略：顺播下首音乐（自动连播节目单中的音频）',
    'next-all': '音乐播完策略：顺播下条节目（完整时间轴走台）',
  };
  toast(tips[pgAudioMode] || pgAudioModeLabel());
  return pgAudioMode;
}

export function paintPgAudioModeBtns() {
  const lbl = pgAudioModeLabel();
  const floatBtn = h.$('audio-float-mode');
  if (floatBtn) {
    floatBtn.textContent = lbl;
    floatBtn.classList.toggle('accent', pgAudioMode !== 'stop');
  }
  const dockBtn = h.$('bg-audio-mode');
  if (dockBtn) {
    dockBtn.textContent = lbl;
    dockBtn.classList.toggle('accent', pgAudioMode !== 'stop');
  }
  const pgLoop = h.$('pg-audio-loop');
  const item = h.curEvent()?.items.find((i) => i.id === h.getActiveItemId());
  if (pgLoop && item?.type === 'audio') {
    pgLoop.textContent = lbl;
    pgLoop.dataset.mode = pgAudioMode;
    pgLoop.classList.toggle('accent', pgAudioMode !== 'stop');
  }
}

export function isRightAudioDockActive() {
  return splitAvMode || isAudioBgOnly();
}

export function paintSplitAvBtn() {
  const btn = h.$('pg-split-av');
  if (btn) {
    btn.classList.toggle('accent', splitAvMode);
    btn.textContent = '音画分离';
    btn.setAttribute('aria-pressed', String(splitAvMode));
  }
  document.body.classList.toggle('pg-split-av', splitAvMode);
  const showDock = isRightAudioDockActive();
  const previewCol = h.$('preview');
  const notes = h.$('stage-notes');
  const dock = h.$('bg-audio-dock');
  if (previewCol) previewCol.classList.toggle('has-bg-audio-dock', showDock);
  // 音画分离时保留备忘区（压缩高度），不再整块藏掉——现场备忘仍要看得见
  if (notes) {
    notes.classList.remove('hidden');
    notes.classList.toggle('is-compact', showDock);
  }
  if (dock) dock.classList.toggle('hidden', !showDock);
  if (showDock) renderBgAudioDock();
}

export function toggleSplitAvMode() {
  splitAvMode = !splitAvMode;
  lsSet(LS_PG_SPLIT_AV, splitAvMode);
  const ev = h.curEvent();
  if (ev) {
    ev.splitAv = splitAvMode;
    h.save({ soft: true });
  }
  // 开启节目单分离时同步音频库「只放背景乐」，避免从音频页点播仍盖大屏
  if (splitAvMode) setAudioBgOnly(true, { silent: true });
  paintSplitAvBtn();
  syncAudioFloat();
  h.updateNowBar?.();
  toast(splitAvMode
    ? '已开启「音画分离」：点音乐只后台播放；已同步音频库不盖大屏'
    : '已关闭「音画分离」：本场次恢复按顺序时间轴走台');
  return splitAvMode;
}

export function renderBgAudioDock() {
  const listEl = h.$('bg-audio-list');
  const countEl = h.$('bg-audio-count');
  if (!listEl) return;
  const ev = h.curEvent();
  const audios = (ev?.items || []).filter((i) => !isSkipped(i) && i.type === 'audio');
  if (countEl && countEl.textContent !== String(audios.length)) {
    countEl.textContent = String(audios.length);
  }
  const snap = getAudioSnapshot();
  const sig = `${ev?.id || ''}|${audios.map((it) => `${it.id}:${it.name || fileName(it.path)}`).join('\u0001')}`;

  if (sig !== lastBgAudioSig) {
    lastBgAudioSig = sig;
    if (!audios.length) {
      listEl.innerHTML = '<div class="empty-tip" style="margin:auto;font-size:12px">当前节目单暂无音乐，点右上角「＋ 加音乐」或从音频库加入</div>';
    } else {
      listEl.innerHTML = audios.map((it, idx) => `
        <button type="button" class="bg-audio-row" data-id="${esc(it.id)}" data-idx="${idx + 1}" title="${esc(it.name || fileName(it.path))}">
          <span class="bg-audio-row-idx mono">${idx + 1}</span>
          <span class="bg-audio-row-name">${esc(it.name || fileName(it.path) || '未命名音乐')}</span>
          <span class="bg-audio-row-state hidden"></span>
        </button>`).join('');
    }
  }

  // 原地刷新高亮与播放状态，避免定时 tick 重建 innerHTML 导致鼠标悬停蓝框闪烁/打断拖拽
  const audioById = new Map(audios.map((it) => [it.id, it]));
  listEl.querySelectorAll<HTMLElement>('.bg-audio-row').forEach((row) => {
    const it = audioById.get(row.dataset.id);
    if (!it) return;
    const isCur = (bgAudioItemId && it.id === bgAudioItemId) || (!bgAudioItemId && snap.path && it.path === snap.path);
    const isPlay = isCur && !!snap.playing;
    const isPlayed = !isCur && isReplayPlayed('program', it.id, ev?.id);
    row.classList.toggle('is-active', isCur as boolean);
    row.classList.toggle('is-played', isPlayed);
    const idxEl = row.querySelector<HTMLElement>('.bg-audio-row-idx');
    const wantIdx = isPlay ? '▶' : (row.dataset.idx || '');
    if (idxEl && idxEl.textContent !== wantIdx) idxEl.textContent = wantIdx;
    const stEl = row.querySelector<HTMLElement>('.bg-audio-row-state');
    if (stEl) {
      stEl.classList.toggle('hidden', !isCur && !isPlayed);
      stEl.classList.toggle('is-played-tag', isPlayed);
      const wantSt = isCur ? (isPlay ? '播放中' : '已暂停') : '已播';
      if ((isCur || isPlayed) && stEl.textContent !== wantSt) stEl.textContent = wantSt;
    }
  });
  syncBgAudioDockProgress();
}

export function syncBgAudioDockProgress() {
  if (!isRightAudioDockActive()) return;
  const snap = getAudioSnapshot();
  const tog = h.$('bg-audio-toggle');
  if (tog) tog.textContent = snap.playing ? '⏸' : '▶';
  const nowBox = h.$('bg-audio-now');
  const nowName = h.$('bg-audio-now-name');
  const nowSrc = h.$('bg-audio-now-src');
  if (nowBox && nowName) {
    const hasTrack = !!snap.path;
    nowBox.classList.toggle('is-playing', hasTrack && !!snap.playing);
    nowBox.classList.toggle('is-paused', hasTrack && !snap.playing);
    const label = hasTrack ? (snap.name || fileName(snap.path!) || '背景音乐') : '暂无播放中的背景音乐';
    if (nowName.textContent !== label) nowName.textContent = label;
    if (nowSrc) {
      nowSrc.classList.toggle('hidden', !hasTrack);
      const srcLabel = snap.source === 'library' ? '音频库' : '节目单';
      if (hasTrack && nowSrc.textContent !== srcLabel) nowSrc.textContent = srcLabel;
    }
  }
  const posEl = h.$('bg-audio-pos');
  const durEl = h.$('bg-audio-dur');
  const seekEl = h.$('bg-audio-seek') as (HTMLInputElement & {_dragging?: boolean}) | null;
  const dur = snap.duration || 0;
  const pos = snap.pos || 0;
  if (posEl) posEl.textContent = fmtClock(pos);
  if (durEl) durEl.textContent = fmtClock(dur);
  if (seekEl && !seekEl._dragging) {
    seekEl.disabled = !dur;
    seekEl.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
  }
}

export function initBgAudioDock() {
  document.addEventListener('sp:audio-bg-only-changed', () => {
    paintSplitAvBtn();
    syncAudioFloat();
  });
  const blurDock = () => {
    const ae = document.activeElement as HTMLElement | null;
    if (ae?.closest?.('#bg-audio-dock')) ae.blur();
  };
  h.$('bg-audio-add')?.addEventListener('click', () => { h.$('pg-add-audio')?.click(); blurDock(); });
  h.$('bg-audio-prev')?.addEventListener('click', () => {
    if (getAudioSnapshot().source === 'library') audioStep(-1);
    else stepBgAudio(-1);
    blurDock();
  });
  h.$('bg-audio-next')?.addEventListener('click', () => {
    if (getAudioSnapshot().source === 'library') audioStep(1);
    else stepBgAudio(1);
    blurDock();
  });
  h.$('bg-audio-toggle')?.addEventListener('click', () => {
    const snap = getAudioSnapshot();
    if (!snap.path) {
      const first = (h.curEvent()?.items || []).find((i) => !isSkipped(i) && i.type === 'audio');
      if (first) playBgAudioItem(first);
      else toast('当前节目单暂无音乐');
      blurDock();
      return;
    }
    toggleAudio();
    renderBgAudioDock();
    blurDock();
  });
  h.$('bg-audio-mode')?.addEventListener('click', () => {
    cyclePgAudioMode();
    blurDock();
  });
  h.$('bg-audio-fade')?.addEventListener('click', async () => {
    await fadeOutPauseAudio(2.5);
    renderBgAudioDock();
    syncAudioFloat();
    blurDock();
  });
  h.$('bg-audio-stop')?.addEventListener('click', async () => {
    if (!await stopAudio()) return;
    bgAudioItemId = null;
    renderBgAudioDock();
    syncAudioFloat();
    toast('已停止背景音乐');
    blurDock();
  });
  const seekEl = h.$('bg-audio-seek') as (HTMLInputElement & {_dragging?: boolean}) | null;
  if (seekEl) {
    let dragPath: string | null = null;
    seekEl.addEventListener('pointerdown', () => {
      seekEl._dragging = true;
      dragPath = getAudioSnapshot().path;
    });
    const commitSeek = () => {
      const snap = getAudioSnapshot();
      if (dragPath && dragPath !== snap.path) return;
      if (snap.duration > 0) seekAudio((+seekEl.value / 1000) * snap.duration);
    };
    const release = () => {
      seekEl._dragging = false;
      // change 在不同 WebView 中可能早于或晚于 pointerup。
      setTimeout(() => { if (!seekEl._dragging) dragPath = null; }, 0);
    };
    seekEl.addEventListener('pointerup', release);
    seekEl.addEventListener('pointercancel', release);
    seekEl.addEventListener('change', commitSeek);
  }
  const bgList = h.$('bg-audio-list');
  const bgDrag = bindCardDrag(bgList, {
    cardSelector: '.bg-audio-row',
    dataKey: 'id',
    disabled: () => document.body.classList.contains('live-locked'),
    onReorder(srcId, targetId, where) {
      const ev = h.curEvent();
      if (!ev) return;
      const from = ev.items.findIndex((i) => i.id === srcId);
      const to = ev.items.findIndex((i) => i.id === targetId);
      if (from < 0 || to < 0 || from === to) return;
      const [moved] = ev.items.splice(from, 1);
      const nextTo = ev.items.findIndex((i) => i.id === targetId);
      if (nextTo < 0) return;
      ev.items.splice(where === 'before' ? nextTo : nextTo + 1, 0, moved);
      h.save();
      h.renderItems({ soft: false });
      renderBgAudioDock();
      toast('已同步调整音乐顺序', 1400);
    },
  });
  bgList?.addEventListener('click', (e) => {
    if (bgDrag.consumeClickIfDragged()) return;
    const row = (e.target as Element).closest<HTMLElement>('.bg-audio-row');
    if (!row) return;
    const item = (h.curEvent()?.items || []).find((i) => i.id === row.dataset.id);
    if (!item) return;
    const snap = getAudioSnapshot();
    if (snap.path === item.path && bgAudioItemId === item.id) {
      toggleAudio();
      renderBgAudioDock();
      return;
    }
    playBgAudioItem(item);
  });
  // 右键菜单：移到最前 / 从节目单移除（音画分离模式下直接在右侧即可完整管理音乐）
  bgList?.addEventListener('contextmenu', (e) => {
    const row = (e.target as Element).closest<HTMLElement>('.bg-audio-row');
    if (!row) return;
    const ev = h.curEvent();
    const item = (ev?.items || []).find((i) => i.id === row.dataset.id);
    if (!item) return;
    if (document.body.classList.contains('live-locked')) {
      e.preventDefault();
      toast('已开启现场防误触锁：请先解锁再调序/移除');
      return;
    }
    showCtxMenu(e, [
      {
        label: '移到最前',
        action: () => {
          if (document.body.classList.contains('live-locked')) {
            toast('已开启现场防误触锁：请先解锁再调序');
            return;
          }
          const idx = ev!.items.indexOf(item);
          if (idx <= 0) return;
          ev!.items.splice(idx, 1);
          ev!.items.unshift(item);
          h.save();
          h.renderItems({ soft: false });
          renderBgAudioDock();
          toast('已移到最前', 1200);
        },
      },
      { sep: true },
      {
        label: '从节目单移除',
        danger: true,
        action: () => {
          if (document.body.classList.contains('live-locked')) {
            toast('已开启现场防误触锁：请先解锁再移除');
            return;
          }
          const idx = ev!.items.indexOf(item);
          if (idx < 0) return;
          ev!.items.splice(idx, 1);
          if (bgAudioItemId === item.id) bgAudioItemId = null;
          h.save();
          h.renderItems({ soft: false });
          renderBgAudioDock();
          toast(`已移除「${item.name || fileName(item.path)}」`, 1600);
        },
      },
    ]);
  });
}

export function paintBgAudioCards() {
  const snap = getAudioSnapshot();
  document.querySelectorAll<HTMLElement>('#pg-items .pg-item').forEach((el) => {
    const id = el.dataset.id;
    const isBg = !!(bgAudioItemId && id === bgAudioItemId && snap.path);
    if (!isBg && !el.classList.contains('is-bg-audio')) return;
    el.classList.toggle('is-bg-audio', isBg);
    el.classList.toggle('is-bg-playing', isBg && !!snap.playing);
    const play = el.querySelector<HTMLElement>('[data-op="play"]');
    if (play) {
      const pause = isBg && !!snap.playing;
      const label = pause ? '暂停音乐' : '播放';
      if (play.title !== label) {
        play.title = label;
        play.setAttribute('aria-label', label);
        play.textContent = pause ? 'Ⅱ' : '▶';
      }
    }
  });
  if (splitAvMode) renderBgAudioDock();
}

let bgRequest = 0;
export async function playBgAudioItem(item: Item, opts?: { stepTrack?: boolean; skipGuard?: boolean }) {
  if (!item || isSkipped(item) || item.type !== 'audio') return false;
  const ev = h.curEvent();
  if (!opts?.skipGuard && isReplayGuardOn() && ev?.id && item.id != null && item.id !== bgAudioItemId) {
    const escaped = CSS.escape(String(item.id));
    if (guardReplayClick({
      scope: 'program',
      group: ev.id,
      key: item.id,
      currentKey: bgAudioItemId,
      label: item.name || fileName(item.path),
      selectors: [`#pg-items .pg-item[data-id="${escaped}"]`, `#bg-audio-dock [data-id="${escaped}"]`],
    })) return false;
  }
  const request = ++bgRequest;
  try {
    await Promise.resolve(audioPlay(item.path, { stay: true, pushOutput: false, stepTrack: opts?.stepTrack }));
    if (request !== bgRequest || getAudioSnapshot().path !== item.path) return false;
    bgAudioItemId = item.id;
    if (ev?.id && item.id != null) markReplayPlayed('program', item.id, ev.id);
    syncAudioFloat();
    paintBgAudioCards();
    return true;
  } catch (err) {
    if (request !== bgRequest) return false;
    paintBgAudioCards();
    toast('背景音乐播放失败：' + err);
    return false;
  }
}

/** 浮条 / 坞 / 快捷键共用：音频库曲目走库内切歌，节目单曲目走场次音乐列表 */
export function stepBgAudio(delta: number) {
  const snap = getAudioSnapshot();
  // 当前就是音频库在播：与坞控台一致，走库内上一曲/下一曲（旧浮条只走节目单会「按了没反应」）
  if (snap.source === 'library' && snap.path) {
    const ok = audioStep(delta);
    syncAudioFloat();
    return ok;
  }
  const ev = h.curEvent();
  const audios = (ev?.items || []).filter((i) => !isSkipped(i) && i.type === 'audio');
  if (!audios.length) {
    // 节目单无音乐时再退回音频库，避免浮条上一曲/下一曲完全失灵
    if (snap.path) {
      const ok = audioStep(delta);
      syncAudioFloat();
      if (!ok) toast('当前没有可切换的音乐');
      return ok;
    }
    toast('当前节目单里没有音乐');
    return false;
  }
  let idx = audios.findIndex((i) => i.id === bgAudioItemId);
  if (idx < 0 && snap.path) idx = audios.findIndex((i) => i.path === snap.path);
  if (idx < 0 && snap.path) {
    // 正在播的不在本场节目单（例如从音频库起的），改走库内切歌
    const ok = audioStep(delta);
    syncAudioFloat();
    return ok;
  }
  if (idx < 0) idx = delta > 0 ? -1 : 0;
  const raw = idx + delta;
  if ((pgAudioMode === 'stop' || isReplayGuardOn()) && (raw < 0 || raw >= audios.length)) {
    toast(delta > 0 ? '已到最后一首背景音乐' : '已到第一首背景音乐', 1800);
    return false;
  }
  const next = ((raw % audios.length) + audios.length) % audios.length;
  const target = audios[next];
  playBgAudioItem(target, { stepTrack: true }).then((ok) => {
    if (ok) toast(`♪ ${target.name || fileName(target.path)}`, 1400);
  });
  return true;
}

export function toggleBgAudio() {
  const snap = getAudioSnapshot();
  if (!snap.path) {
    const first = (h.curEvent()?.items || []).find((i) => !isSkipped(i) && i.type === 'audio');
    if (first) {
      playBgAudioItem(first);
      toast(`♪ ${first.name || fileName(first.path)}`, 1400);
      return true;
    }
    toast('当前节目单里没有音乐');
    return false;
  }
  toggleAudio();
  if (splitAvMode) renderBgAudioDock();
  syncAudioFloat();
  return true;
}

function blurAudioFloat() {
  const ae = document.activeElement as HTMLElement | null;
  if (ae?.closest?.('#audio-float')) ae.blur();
}

export function initAudioFloat() {
  // 点完浮条立刻失焦：否则空格会点到「暂停/下一曲」按钮，歌词/文稿翻页全废
  h.$('audio-float-prev')?.addEventListener('click', () => {
    stepBgAudio(-1);
    blurAudioFloat();
  });
  h.$('audio-float-next')?.addEventListener('click', () => {
    stepBgAudio(1);
    blurAudioFloat();
  });
  h.$('audio-float-mode')?.addEventListener('click', () => {
    cyclePgAudioMode();
    blurAudioFloat();
  });
  h.$('audio-float-toggle')?.addEventListener('click', () => {
    toggleAudio();
    syncAudioFloat();
    blurAudioFloat();
  });
  h.$('audio-float-fade')?.addEventListener('click', async () => {
    await fadeOutPauseAudio(2.5);
    syncAudioFloat();
    h.syncAudioBar(true);
    h.syncPlayGoBtn();
    blurAudioFloat();
  });
  h.$('audio-float-stop')?.addEventListener('click', async () => {
    if (!await stopAudio()) return;
    bgAudioItemId = null;
    paintBgAudioCards();
    syncAudioFloat();
    h.syncAudioBar(true);
    h.syncPlayGoBtn();
    toast('已停止背景音乐');
    blurAudioFloat();
  });
  h.$('audio-float-duck')?.addEventListener('click', () => {
    blurAudioFloat();
  });
  paintPgAudioModeBtns();
  document.addEventListener('sp:module-change', () => syncAudioFloat());
}

/** 音乐叠播其它节目时显示漂浮条（音频模块自身已有完整底栏，绝不遮挡；播放/暂停都保留） */
export function syncAudioFloat() {
  const dock = h.$('audio-float');
  if (!dock) return;
  const snap = getAudioSnapshot();
  const item = h.curEvent()?.items.find((i) => i.id === h.getActiveItemId());
  const onThisAudio = item?.type === 'audio' && snap.path && item.path === snap.path;
  const onAudioTab = !!document.getElementById('panel-audio')?.classList.contains('active');
  // 音频页已有完整播控底栏、右侧已有完整背景音乐面板时，不再重复弹出底部浮条
  const live = !!(snap.path && (snap.playing || snap.pos > 0.2));
  const show = live && !onAudioTab && !isRightAudioDockActive() && !onThisAudio;
  dock.classList.toggle('hidden', !show);
  paintBgAudioCards();
  if (!show) return;
  paintPgAudioModeBtns();
  dock.classList.toggle('is-paused', !snap.playing);
  const title = h.$('audio-float-title');
  const sub = h.$('audio-float-sub');
  const btn = h.$('audio-float-toggle');
  if (title) title.textContent = snap.name || fileName(snap.path!) || '音乐播放中';
  if (sub) {
    const state = snap.playing ? '' : '已暂停 · ';
    sub.textContent = `叠播临时条 · ${state}${fmtClock(snap.pos)} / ${fmtClock(snap.duration)}`;
  }
  if (btn) {
    btn.textContent = snap.playing ? '⏸' : '▶';
    btn.title = snap.playing ? '暂停' : '继续';
  }
}

/** 节目单音频播完策略（由 program.js 订阅 sp:program-audio-ended 调用） */
export function handleProgramAudioEnded(detail: {path?: string}) {
  const ev = h.curEvent();
  if (!ev?.items?.length) return;
  const endedPath = detail?.path || '';
  const activeItemId = h.getActiveItemId();
  const bgItem = (bgAudioItemId && ev.items.find((i) => i.id === bgAudioItemId))
    || ev.items.find((i) => i.id === activeItemId && i.type === 'audio')
    || (endedPath ? ev.items.find((i) => !isSkipped(i) && i.type === 'audio' && i.path === endedPath) : null);

  if (pgAudioMode === 'one') {
    if (bgItem) playBgAudioItem(bgItem, { skipGuard: true });
    return;
  }
  if (pgAudioMode === 'stop') {
    h.updateNowBar();
    h.syncAudioBar(true);
    syncAudioFloat();
    h.syncPlayGoBtn();
    toast('音乐已播完（播完停）', 1800);
    return;
  }
  if (pgAudioMode === 'next-audio') {
    const startIdx = bgItem ? ev.items.indexOf(bgItem) : h.activeIndex();
    const nextAudio = ev.items.slice(Math.max(0, startIdx + 1)).find((i) => !isSkipped(i) && i.type === 'audio');
    if (!nextAudio) {
      h.updateNowBar();
      h.syncAudioBar(true);
      syncAudioFloat();
      h.syncPlayGoBtn();
      toast('节目单音乐已全部播完', 2000);
      return;
    }
    if (splitAvMode) playBgAudioItem(nextAudio, { skipGuard: true });
    else h.activate(nextAudio);
    return;
  }
  // next-all：完整时间轴进下一条（给 3 秒取消窗口，避免讲话中突然切 PPT）
  let idx = h.activeIndex();
  if (idx < 0) return;
  const next = idx + 1;
  if (next >= ev.items.length) {
    h.updateNowBar();
    h.syncAudioBar(true);
    h.syncPlayGoBtn();
    toast(`节目单已到末条（当前策略：${pgAudioModeLabel()}）· 可点指挥条「回第一条」`, 3200);
    h.updateNowBar();
    return;
  }
  cancelPendingNextAll({ silent: true });
  const nextItem = ev.items[next];
  nextAllPending = { id: nextItem.id, name: nextItem.name || '下一条', at: Date.now() + 3000 };
  document.dispatchEvent(new CustomEvent('sp:next-all-pending', { detail: nextAllPending }));
  toast('3 秒后切下一条 · 点指挥条「取消切条」可拦', 2800);
  h.updateNowBar();
  nextAllTimer = setTimeout(() => {
    nextAllTimer = 0;
    const pending = nextAllPending;
    nextAllPending = null;
    document.dispatchEvent(new CustomEvent('sp:next-all-pending', { detail: null }));
    if (!pending) return;
    const cur = h.curEvent();
    const it = cur?.items?.find((i) => i.id === pending.id) || nextItem;
    h.activate(it);
  }, 3000);
}
