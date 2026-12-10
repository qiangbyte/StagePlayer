// 节目单 = 一场演出的时间轴（按顺序混排：音频/视频/图片/PPT页/PDF页，逐条播放）

import {
  pickFiles, esc, fileName, fileExt, lsGet, lsSet, toast, convertFileSrc, listen, lsApproxBytes,
  invoke, AUDIO_EXT, VIDEO_EXT, IMAGE_EXT, PPT_EXT, PDF_EXT, detectMediaType,
} from './util.js';
import { emitBus } from './sp-bus.js';
import {
  getLiveVideoProgress, sendVideoControl,
} from './output-main.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  seekAudio,
  toggleAudio,
  stopAudio,
  fadeOutPauseAudio,
  audioStep,
  isAudioBgOnly,
} from './audio.js';
import { bindCardDrag } from './list-drag.js';
import { getDisplayName, getMediaNote } from './media-library.js';
import { isVideoLoop, toggleVideoLoopByPath } from './video.js';
import { getPageCount as pptPages } from './ppt.js';
import { getPageCount as pdfPages } from './pdf.js';
import {
  LS_BODIES, bodyStore, normalizeItem, normalizeEvents, countItems,
} from './program-store.js';
import { bindBlankHost, hideBlankPanels, initBlankPanels } from './program-blank.js';
import { bindBibleHost, initBiblePanel } from './program-bible.js';
import { bindThumbsHost, cancelThumbs, fillItemThumbs } from './program-thumbs.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';
import { openPageEditor } from './page-edit.js';
import { extractPdfPageText } from './pdf-text.js';
import {
  bindCueHost, editItemCue, syncCueCountdowns, tickCueAutoPlay,
} from './program-cue.js';
import {
  bindLobbyHost, tickLobbyAutoStart, defaultLobby, ensureLobby, fillLobbyForm, readLobbyForm,
  syncLobbyRemain, pushLobbyPage,
} from './program-lobby.js';
import { exportEvent, exportShowPack, importEvent } from './program-io.js';
import { lyricPreviewSnippet, parseLyricSheet } from './lyrics-show-render.js';
import { pushUndo } from './undo.js';
import { ensureLocalMedia } from './media-vault.js';
import {
  bindTickHost, syncItemRemain, syncWalkTimes, clearWalkTimes,
} from './program-tick.js';
import { bindLivePreviewHost, syncCardLivePreview } from './program-live-preview.js';
import {
  bindActivateHost, activate, programGo as activateProgramGo, programStep as activateProgramStep,
  syncPlayGoBtn,
} from './program-activate.js';

const LS_EVENTS = 'sp.program.events';
const LS_CURRENT = 'sp.program.current';
const LS_VIEW = 'sp.program.view';
const LS_ZOOM = 'sp.program.zoom';
const LS_INSERT = 'sp.program.insertAt';

let events = normalizeEvents(lsGet(LS_EVENTS, []));
let currentId = lsGet(LS_CURRENT, null);
let activeItemId = null;
let activateSeq = 0; // 快速切条时只采纳最后一次
/** 多选：批量移动 / 删除 */
let selectMode = false;
const selectedIds = new Set();
let lastSelectAnchorId = null;
/** 导入插入位置：end | after | ask */
let insertAtMode = (() => {
  const v = lsGet(LS_INSERT, 'end');
  return v === 'after' || v === 'ask' ? v : 'end';
})();
/** 顶部进度条 / 卡片进度条拖拽中（松手后短暂保持，防同步抢滑块） */
let seekingMedia = false;
let seekReleaseTimer = 0;
let lastScrubEmitAt = 0;
let scrubTargetSec = 0;
const _savedView = lsGet(LS_VIEW, 'grid');
let viewMode = _savedView === 'list' ? 'list' : 'grid';
function initialCardZoom() {
  const z = Number(lsGet(LS_ZOOM, 260));
  if (!z || z < 140) return 260;
  return Math.min(420, Math.max(140, z));
}
let cardZoom = initialCardZoom();

const $ = (id) => document.getElementById(id);

const TYPE_META = {
  audio: { icon: '♪', label: '音乐', color: '#3dd55f' },
  video: { icon: '▶', label: '视频', color: '#4f8cff' },
  image: { icon: '图', label: '图片', color: '#e8a23a' },
  ppt: { icon: 'P', label: 'PPT', color: '#ff6b4a' },
  pdf: { icon: 'PDF', label: 'PDF', color: '#c45cff' },
  blank: { icon: '页', label: '空白页', color: '#e8c56a' },
  bible: { icon: '经', label: '圣经', color: '#c9a227' },
  lyrics: { icon: '词', label: '歌词', color: '#ff8fb1' },
};

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const LS_PG_AUDIO_MODE = 'sp.pg.audioMode';
const LS_PG_SPLIT_AV = 'sp.pg.splitAv';
const PG_AUDIO_MODES = ['stop', 'one', 'next-audio', 'next-all'];
const PG_AUDIO_MODE_LABELS = {
  stop: '播完停',
  one: '单曲循环',
  'next-audio': '顺播下首',
  'next-all': '顺播下条',
};
let pgAudioMode = PG_AUDIO_MODES.includes(lsGet(LS_PG_AUDIO_MODE, 'stop'))
  ? lsGet(LS_PG_AUDIO_MODE, 'stop')
  : 'stop';
let splitAvMode = !!lsGet(LS_PG_SPLIT_AV, false);
let bgAudioItemId = null;
let lastPrefsEventId = null;

/** 切换节目单场次时，加载该场次独立的「音画分离」与「音乐播完策略」偏好 */
function syncEventPrefs(force = false) {
  const ev = curEvent();
  const id = ev?.id || '';
  if (!force && id === lastPrefsEventId) return;
  lastPrefsEventId = id;
  splitAvMode = typeof ev?.splitAv === 'boolean' ? ev.splitAv : !!lsGet(LS_PG_SPLIT_AV, false);
  pgAudioMode = PG_AUDIO_MODES.includes(ev?.audioMode)
    ? ev.audioMode
    : (PG_AUDIO_MODES.includes(lsGet(LS_PG_AUDIO_MODE, 'stop')) ? lsGet(LS_PG_AUDIO_MODE, 'stop') : 'stop');
  paintSplitAvBtn();
  paintPgAudioModeBtns();
}

function pgAudioModeLabel() {
  return PG_AUDIO_MODE_LABELS[pgAudioMode] || '播完停';
}

function cyclePgAudioMode() {
  const i = PG_AUDIO_MODES.indexOf(pgAudioMode);
  pgAudioMode = PG_AUDIO_MODES[(i + 1) % PG_AUDIO_MODES.length];
  lsSet(LS_PG_AUDIO_MODE, pgAudioMode);
  const ev = curEvent();
  if (ev) {
    ev.audioMode = pgAudioMode;
    save({ soft: true });
  }
  paintPgAudioModeBtns();
  const tips = {
    stop: '音乐播完策略：播完停（放完这首即停止）',
    one: '音乐播完策略：单曲循环（循环播放当前这首）',
    'next-audio': '音乐播完策略：顺播下首音乐（自动连播节目单中的音频）',
    'next-all': '音乐播完策略：顺播下条节目（完整时间轴走台）',
  };
  toast(tips[pgAudioMode] || pgAudioModeLabel());
  return pgAudioMode;
}

function paintPgAudioModeBtns() {
  const lbl = pgAudioModeLabel();
  const floatBtn = $('audio-float-mode');
  if (floatBtn) {
    floatBtn.textContent = lbl;
    floatBtn.classList.toggle('accent', pgAudioMode !== 'stop');
  }
  const dockBtn = $('bg-audio-mode');
  if (dockBtn) {
    dockBtn.textContent = lbl;
    dockBtn.classList.toggle('accent', pgAudioMode !== 'stop');
  }
  const pgLoop = $('pg-audio-loop');
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  if (pgLoop && item?.type === 'audio') {
    pgLoop.textContent = lbl;
    pgLoop.dataset.mode = pgAudioMode;
    pgLoop.classList.toggle('accent', pgAudioMode !== 'stop');
  }
}

function isRightAudioDockActive() {
  return splitAvMode || isAudioBgOnly();
}

function paintSplitAvBtn() {
  const btn = $('pg-split-av');
  if (btn) {
    btn.classList.toggle('accent', splitAvMode);
    btn.textContent = splitAvMode ? '🎵 音画分离：开' : '🎵 音画分离';
  }
  document.body.classList.toggle('pg-split-av', splitAvMode);
  const showDock = isRightAudioDockActive();
  const notes = $('stage-notes');
  const dock = $('bg-audio-dock');
  if (notes) notes.classList.toggle('hidden', showDock);
  if (dock) dock.classList.toggle('hidden', !showDock);
  if (showDock) renderBgAudioDock();
}

let lastBgAudioSig = '';

function renderBgAudioDock() {
  const listEl = $('bg-audio-list');
  const countEl = $('bg-audio-count');
  if (!listEl) return;
  const ev = curEvent();
  const audios = (ev?.items || []).filter((i) => i.type === 'audio');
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
  listEl.querySelectorAll('.bg-audio-row').forEach((row) => {
    const it = audioById.get(row.dataset.id);
    if (!it) return;
    const isCur = (bgAudioItemId && it.id === bgAudioItemId) || (!bgAudioItemId && snap.path && it.path === snap.path);
    const isPlay = isCur && !!snap.playing;
    row.classList.toggle('is-active', isCur);
    const idxEl = row.querySelector('.bg-audio-row-idx');
    const wantIdx = isPlay ? '▶' : (row.dataset.idx || '');
    if (idxEl && idxEl.textContent !== wantIdx) idxEl.textContent = wantIdx;
    const stEl = row.querySelector('.bg-audio-row-state');
    if (stEl) {
      stEl.classList.toggle('hidden', !isCur);
      const wantSt = isPlay ? '播放中' : '已暂停';
      if (isCur && stEl.textContent !== wantSt) stEl.textContent = wantSt;
    }
  });
  syncBgAudioDockProgress();
}

function syncBgAudioDockProgress() {
  if (!isRightAudioDockActive()) return;
  const snap = getAudioSnapshot();
  const tog = $('bg-audio-toggle');
  if (tog) tog.textContent = snap.playing ? '⏸' : '▶';
  const nowBox = $('bg-audio-now');
  const nowName = $('bg-audio-now-name');
  const nowSrc = $('bg-audio-now-src');
  if (nowBox && nowName) {
    const hasTrack = !!snap.path;
    nowBox.classList.toggle('is-playing', hasTrack && !!snap.playing);
    nowBox.classList.toggle('is-paused', hasTrack && !snap.playing);
    const label = hasTrack ? (snap.name || fileName(snap.path) || '背景音乐') : '暂无播放中的背景音乐';
    if (nowName.textContent !== label) nowName.textContent = label;
    if (nowSrc) {
      nowSrc.classList.toggle('hidden', !hasTrack);
      const srcLabel = snap.source === 'library' ? '音频库' : '节目单';
      if (hasTrack && nowSrc.textContent !== srcLabel) nowSrc.textContent = srcLabel;
    }
  }
  const posEl = $('bg-audio-pos');
  const durEl = $('bg-audio-dur');
  const seekEl = $('bg-audio-seek');
  const dur = snap.duration || 0;
  const pos = snap.pos || 0;
  if (posEl) posEl.textContent = fmtClock(pos);
  if (durEl) durEl.textContent = fmtClock(dur);
  if (seekEl && !seekEl._dragging) {
    seekEl.disabled = !dur;
    seekEl.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
  }
}

function initBgAudioDock() {
  document.addEventListener('sp:audio-bg-only-changed', () => {
    paintSplitAvBtn();
    syncAudioFloat();
  });
  $('bg-audio-add')?.addEventListener('click', () => $('pg-add-audio')?.click());
  $('bg-audio-prev')?.addEventListener('click', () => {
    if (getAudioSnapshot().source === 'library') audioStep(-1);
    else stepBgAudio(-1);
  });
  $('bg-audio-next')?.addEventListener('click', () => {
    if (getAudioSnapshot().source === 'library') audioStep(1);
    else stepBgAudio(1);
  });
  $('bg-audio-toggle')?.addEventListener('click', () => {
    const snap = getAudioSnapshot();
    if (!snap.path) {
      const first = (curEvent()?.items || []).find((i) => i.type === 'audio');
      if (first) playBgAudioItem(first);
      else toast('当前节目单暂无音乐');
      return;
    }
    toggleAudio();
    renderBgAudioDock();
  });
  $('bg-audio-mode')?.addEventListener('click', () => {
    cyclePgAudioMode();
    $('bg-audio-mode')?.blur();
  });
  $('bg-audio-fade')?.addEventListener('click', async () => {
    await fadeOutPauseAudio(2.5);
    renderBgAudioDock();
    syncAudioFloat();
  });
  $('bg-audio-stop')?.addEventListener('click', async () => {
    await stopAudio();
    bgAudioItemId = null;
    renderBgAudioDock();
    syncAudioFloat();
    toast('已停止背景音乐');
  });
  const seekEl = $('bg-audio-seek');
  if (seekEl) {
    seekEl.addEventListener('pointerdown', () => { seekEl._dragging = true; });
    const commitSeek = () => {
      seekEl._dragging = false;
      const snap = getAudioSnapshot();
      if (snap.duration > 0) seekAudio((+seekEl.value / 1000) * snap.duration);
    };
    seekEl.addEventListener('pointerup', commitSeek);
    seekEl.addEventListener('change', commitSeek);
  }
  const bgList = $('bg-audio-list');
  const bgDrag = bindCardDrag(bgList, {
    cardSelector: '.bg-audio-row',
    dataKey: 'id',
    disabled: () => document.body.classList.contains('live-locked'),
    onReorder(srcId, targetId, where) {
      const ev = curEvent();
      if (!ev) return;
      const from = ev.items.findIndex((i) => i.id === srcId);
      const to = ev.items.findIndex((i) => i.id === targetId);
      if (from < 0 || to < 0 || from === to) return;
      const [moved] = ev.items.splice(from, 1);
      const nextTo = ev.items.findIndex((i) => i.id === targetId);
      if (nextTo < 0) return;
      ev.items.splice(where === 'before' ? nextTo : nextTo + 1, 0, moved);
      save();
      renderItems({ soft: false });
      renderBgAudioDock();
      toast('已同步调整音乐顺序', 1400);
    },
  });
  bgList?.addEventListener('click', (e) => {
    if (bgDrag.consumeClickIfDragged()) return;
    const row = e.target.closest('.bg-audio-row');
    if (!row) return;
    const item = (curEvent()?.items || []).find((i) => i.id === row.dataset.id);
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
    const row = e.target.closest('.bg-audio-row');
    if (!row) return;
    const ev = curEvent();
    const item = (ev?.items || []).find((i) => i.id === row.dataset.id);
    if (!item) return;
    showCtxMenu(e, [
      {
        label: '移到最前',
        action: () => {
          const idx = ev.items.indexOf(item);
          if (idx <= 0) return;
          ev.items.splice(idx, 1);
          ev.items.unshift(item);
          save();
          renderItems({ soft: false });
          renderBgAudioDock();
          toast('已移到最前', 1200);
        },
      },
      { sep: true },
      {
        label: '从节目单移除',
        danger: true,
        action: () => {
          const idx = ev.items.indexOf(item);
          if (idx < 0) return;
          ev.items.splice(idx, 1);
          if (bgAudioItemId === item.id) bgAudioItemId = null;
          save();
          renderItems({ soft: false });
          renderBgAudioDock();
          toast(`已移除「${item.name || fileName(item.path)}」`, 1600);
        },
      },
    ]);
  });
}

/** 多节目单时弹窗选择目标场次（只有 1 个节目单且未指定 excludeId/alwaysPrompt 时直接返回） */
function pickTargetProgramEvent({ title = '选择要加入的节目单', excludeId = null, alwaysPrompt = false } = {}) {
  if (!excludeId && !alwaysPrompt) {
    if (!events.length) return Promise.resolve(ensureCurrentEvent());
    if (events.length === 1) return Promise.resolve(events[0]);
  }
  const candidates = excludeId ? events.filter((ev) => ev.id !== excludeId) : events;
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    const msg = excludeId
      ? (candidates.length ? '请选择目标节目单（或新建一个节目单）：' : '暂无其他节目单，可点左下角「＋ 新建节目单」：')
      : `当前共有 ${events.length} 个节目单，请选择要插入的目标场次：`;
    mask.innerHTML = `
      <div class="sp-modal-card" style="width:min(420px,92vw)">
        <div class="sp-modal-title">${esc(title)}</div>
        <div class="sp-modal-msg">${msg}</div>
        <div class="pg-pick-list">
          ${candidates.map((ev) => `
            <button type="button" class="pg-pick-btn ${ev.id === currentId ? 'is-cur' : ''}" data-eid="${esc(ev.id)}">
              <span>${esc(ev.name || '未命名演出')}${ev.id === currentId ? '（当前）' : ''}</span>
              <span class="pg-pick-meta">${(ev.items || []).length} 项</span>
            </button>`).join('')}
        </div>
        <div class="sp-modal-actions">
          <button type="button" class="btn" data-role="new" style="margin-right:auto">＋ 新建节目单</button>
          <button type="button" class="btn" data-role="cancel">取消</button>
        </div>
      </div>`;
    let done = false;
    const finish = (ev) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(ev);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(null); }
    };
    mask.querySelectorAll('.pg-pick-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const hit = events.find((x) => x.id === b.dataset.eid) || null;
        finish(hit);
      });
    });
    mask.querySelector('[data-role="new"]')?.addEventListener('click', async () => {
      const defName = `演出 ${events.length + 1}`;
      const raw = await uiPrompt('新建节目单并加入', defName, '输入新节目单名称');
      const name = (raw || '').trim();
      if (!name) return;
      const ev = { id: genId(), name, items: [], lobby: defaultLobby(name) };
      events.push(ev);
      if (!excludeId) currentId = ev.id;
      save();
      renderEvents();
      finish(ev);
    });
    mask.querySelector('[data-role="cancel"]').addEventListener('click', () => finish(null));
    mask.addEventListener('click', (e) => { if (e.target === mask) finish(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    (mask.querySelector('.pg-pick-btn.is-cur') || mask.querySelector('.pg-pick-btn') || mask.querySelector('[data-role="new"]'))?.focus();
  });
}

function paintBgAudioCards() {
  const snap = getAudioSnapshot();
  document.querySelectorAll('#pg-items .pg-item').forEach((el) => {
    const id = el.dataset.id;
    const isBg = !!(bgAudioItemId && id === bgAudioItemId && snap.path);
    el.classList.toggle('is-bg-audio', isBg);
    el.classList.toggle('is-bg-playing', isBg && !!snap.playing);
  });
  if (splitAvMode) renderBgAudioDock();
}

async function playBgAudioItem(item) {
  if (!item || item.type !== 'audio') return false;
  bgAudioItemId = item.id;
  paintBgAudioCards();
  try {
    await Promise.resolve(audioPlay(item.path, { stay: true, pushOutput: false }));
    syncAudioFloat();
    paintBgAudioCards();
    return true;
  } catch (err) {
    toast('背景音乐播放失败：' + err);
    return false;
  }
}

export function stepBgAudio(delta) {
  const ev = curEvent();
  const audios = (ev?.items || []).filter((i) => i.type === 'audio');
  if (!audios.length) {
    toast('当前节目单里没有音乐');
    return false;
  }
  const snap = getAudioSnapshot();
  let idx = audios.findIndex((i) => i.id === bgAudioItemId);
  if (idx < 0 && snap.path) idx = audios.findIndex((i) => i.path === snap.path);
  if (idx < 0) idx = delta > 0 ? -1 : 0;
  const next = (idx + delta + audios.length) % audios.length;
  const target = audios[next];
  playBgAudioItem(target);
  toast(`♪ ${target.name || fileName(target.path)}`, 1400);
  return true;
}

export function toggleBgAudio() {
  const snap = getAudioSnapshot();
  if (!snap.path) {
    const first = (curEvent()?.items || []).find((i) => i.type === 'audio');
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

function initAudioFloat() {
  $('audio-float-prev')?.addEventListener('click', () => stepBgAudio(-1));
  $('audio-float-next')?.addEventListener('click', () => stepBgAudio(1));
  $('audio-float-mode')?.addEventListener('click', () => {
    cyclePgAudioMode();
    $('audio-float-mode')?.blur();
  });
  $('audio-float-toggle')?.addEventListener('click', () => {
    toggleAudio();
    syncAudioFloat();
  });
  $('audio-float-fade')?.addEventListener('click', async () => {
    await fadeOutPauseAudio(2.5);
    syncAudioFloat();
    syncAudioBar(true);
    syncPlayGoBtn();
  });
  $('audio-float-stop')?.addEventListener('click', async () => {
    await stopAudio();
    bgAudioItemId = null;
    paintBgAudioCards();
    syncAudioFloat();
    syncAudioBar(true);
    syncPlayGoBtn();
    toast('已停止背景音乐');
  });
  paintPgAudioModeBtns();
  document.addEventListener('sp:module-change', () => syncAudioFloat());
}

/** 音乐叠播其它节目时显示漂浮条（音频模块自身已有完整底栏，绝不遮挡；播放/暂停都保留） */
function syncAudioFloat() {
  const dock = $('audio-float');
  if (!dock) return;
  const snap = getAudioSnapshot();
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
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
  const title = $('audio-float-title');
  const sub = $('audio-float-sub');
  const btn = $('audio-float-toggle');
  if (title) title.textContent = snap.name || fileName(snap.path) || '音乐播放中';
  if (sub) {
    const state = snap.playing ? '' : '已暂停 · ';
    sub.textContent = `${state}${fmtClock(snap.pos)} / ${fmtClock(snap.duration)}`;
  }
  if (btn) {
    btn.textContent = snap.playing ? '⏸' : '▶';
    btn.title = snap.playing ? '暂停' : '继续';
  }
}

function curEvent() {
  return events.find((e) => e.id === currentId);
}

/** 若当前没有任何演出，自动新建一场「本场演出」（删空后直接导入文件时无缝衔接） */
function ensureCurrentEvent() {
  let ev = curEvent();
  if (ev) return ev;
  ev = { id: genId(), name: '本场演出', items: [], lobby: defaultLobby('本场演出') };
  events.push(ev);
  currentId = ev.id;
  save();
  renderEvents();
  return ev;
}

/** 把长歌词/圣经正文外置；bodies 失败时绝不把主表写成空正文（防重启空白） */
function persistEventsToStorage() {
  const bodies = { ...bodyStore() };
  const used = new Set();
  let needExternal = false;

  const slim = events.map((ev) => ({
    ...ev,
    items: (ev.items || []).map((it) => {
      if (it.type !== 'blank' && it.type !== 'bible') return it;
      const body = it.body || '';
      if (body.length < 64) {
        const { _bodyRef, ...rest } = it;
        return rest;
      }
      needExternal = true;
      const id = it.id;
      bodies[id] = body;
      used.add(id);
      const { body: _b, ...rest } = it;
      return { ...rest, body: '', _bodyRef: id };
    }),
  }));

  for (const k of Object.keys(bodies)) {
    if (!used.has(k)) delete bodies[k];
  }

  // 无需外置：直接写完整事件
  if (!needExternal) {
    return lsSet(LS_EVENTS, slim);
  }

  // 先写 bodies，成功才写瘦身主表；失败则主表保留完整正文
  const okBodies = lsSet(LS_BODIES, bodies);
  if (!okBodies) {
    return lsSet(LS_EVENTS, events);
  }
  const okEvents = lsSet(LS_EVENTS, slim);
  if (!okEvents) {
    // 主表失败时尽量回退写带正文的完整表，避免只剩空引用
    return lsSet(LS_EVENTS, events);
  }
  return true;
}

/** 内存为权威；写入失败时绝不回读旧 LS 覆盖节目
 *  opts.soft：UI 只做软刷新（不拆缩略图）
 */
function save(opts = {}) {
  const ok = persistEventsToStorage();
  lsSet(LS_CURRENT, currentId);
  if (!ok) {
    const kb = Math.round(lsApproxBytes() / 1024);
    toast(`节目单未能写入本地存储（约已用 ${kb}KB，空间可能不足），当前列表仍保留在内存中`, 7000);
  }
  document.dispatchEvent(new CustomEvent('sp:program-changed', {
    detail: { source: 'program', soft: !!opts.soft },
  }));
}

/** 仅在外部（如音频页）改 LS 时合并；禁止用更空的数据盖掉内存里的演出 */
function adoptFromStorage() {
  const next = normalizeEvents(lsGet(LS_EVENTS, null));
  if (!next.length && events.length) return;
  const memN = countItems(events);
  const lsN = countItems(next);
  if (lsN < memN) {
    // 外模块读到了过期空数据 — 把内存写回
    lsSet(LS_EVENTS, events);
    lsSet(LS_CURRENT, currentId);
    return;
  }
  events = next;
  const cid = lsGet(LS_CURRENT, null);
  if (cid) currentId = cid;
  if (!curEvent() && events.length) currentId = events[0].id;
}

function activeIndex() {
  const ev = curEvent();
  if (!ev || !activeItemId) return -1;
  return ev.items.findIndex((i) => i.id === activeItemId);
}

function programItemBrief(it, index1based) {
  if (!it) return null;
  const meta = TYPE_META[it.type] || {};
  const name = String(it.name || it.title || fileName(it.path || '') || '未命名');
  const note = (it.path ? getMediaNote(it.path) : '') || it.note || '';
  return {
    name,
    type: it.type || '',
    typeLabel: meta.label || it.type || '',
    note: String(note).trim().slice(0, 60),
    index: index1based || 0,
  };
}

/** 远程控制 / 状态展示用：当前走台到哪一条（名称 + 序号） */
export function programNowInfo() {
  const ev = curEvent();
  const idx = activeIndex();
  if (!ev || idx < 0) return null;
  const it = ev.items[idx];
  return {
    name: it.name || it.path || it.title || '',
    type: it.type,
    index: idx + 1,
    total: ev.items.length,
    show: ev.name || '',
  };
}

/** 手机遥控防误播：刚才一条 + 下一条（相对当前走台） */
export function programNeighbors() {
  const ev = curEvent();
  if (!ev?.items?.length) return { prev: null, next: null, total: 0 };
  const idx = activeIndex();
  const total = ev.items.length;
  if (idx < 0) {
    return {
      prev: null,
      next: programItemBrief(ev.items[0], 1),
      total,
    };
  }
  return {
    prev: idx > 0 ? programItemBrief(ev.items[idx - 1], idx) : null,
    next: idx < total - 1 ? programItemBrief(ev.items[idx + 1], idx + 2) : null,
    total,
  };
}

/** Pad 触控导播台：当前演出完整节目列表与进度 */
export function getProgramRemoteList() {
  const ev = curEvent();
  const aidx = activeIndex();
  const items = (ev?.items || []).map((it, i) => {
    const meta = TYPE_META[it.type] || { label: it.type || '?', color: '#9a9aa6' };
    const note = ((it.path ? getMediaNote(it.path) : '') || it.note || '').trim().slice(0, 60);
    return {
      id: it.id,
      index: i + 1,
      name: String(it.name || it.title || fileName(it.path || '') || '未命名'),
      type: it.type || '',
      typeLabel: meta.label,
      color: meta.color || '#9a9aa6',
      note,
      path: it.path || '',
      page: it.page ?? 0,
      pages: it.pages || 0,
      previewText: String(it.body || it.text || it.subtitle || it.ref || '').trim().slice(0, 90),
      accent: it.accent || '',
      bgImage: it.bgImage || '',
      active: it.id === activeItemId,
      done: aidx >= 0 && i < aidx,
    };
  });
  return {
    show: ev?.name || '本场演出',
    eventId: currentId,
    events: events.map((e) => ({ id: e.id, name: e.name || '未命名演出', count: (e.items || []).length })),
    activeIndex: aidx,
    items,
  };
}

/** Pad 触控导播台：切换当前演出场次 */
export function programSelectEvent(id) {
  if (!id || !events.some((e) => e.id === id)) return false;
  currentId = id;
  activeItemId = null;
  selectedIds.clear();
  lastSelectAnchorId = null;
  save();
  renderEvents();
  renderItems();
  updateNowBar();
  syncAudioBar();
  syncSelectionUi();
  fillLobbyForm();
  syncLobbyRemain();
  return true;
}

/** Pad 触控导播台：按 id 或序号直接激活某条节目 */
export function programActivateById(id, index = null) {
  const ev = curEvent();
  if (!ev?.items?.length) return false;
  let item = id ? ev.items.find((x) => x.id === id) : null;
  if (!item && Number.isInteger(index) && index >= 0 && index < ev.items.length) {
    item = ev.items[index];
  }
  if (!item) return false;
  activate(item);
  emitBus('sp:program-activate', { id: item.id, type: item.type, name: item.name || '' });
  return true;
}

function fmtClock(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function getCurrentProgramEvent() {
  return curEvent();
}

export function appendImportedProgramEvent(ev) {
  if (!ev) return;
  if (!ev.lobby) ev.lobby = defaultLobby(ev.name);
  events.push(ev);
  currentId = ev.id;
  activeItemId = null;
  save();
  renderEvents();
  renderItems();
  updateNowBar();
  syncAudioBar();
  fillLobbyForm();
}

export function initProgram() {
  // 拆出的子模块需要回调本模块
  bindTickHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    save,
  });
  bindLivePreviewHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    getViewMode: () => viewMode,
    isSeekingMedia: () => seekingMedia,
    getScrubTargetSec: () => scrubTargetSec,
  });
  bindActivateHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    setActiveItemId: (id) => { activeItemId = id; },
    getActivateSeq: () => activateSeq,
    setActivateSeq: (n) => { activateSeq = n; },
    getSplitAvMode: () => splitAvMode,
    getBgAudioItemId: () => bgAudioItemId,
    setBgAudioItemId: (id) => { bgAudioItemId = id; },
    playBgAudioItem,
    paintActiveState,
    updateNowBar,
    syncAudioBar,
    syncAudioFloat,
    scrollActiveIntoView,
    paintBgAudioCards,
    $,
  });
  bindBlankHost({ curEvent, renderItems, save, updateNowBar });
  bindBibleHost({ activate, curEvent, renderItems, save, updateNowBar });
  bindThumbsHost({ TYPE_META, curEvent, syncCueCountdowns, syncItemRemain, viewMode: () => viewMode });
  bindCueHost({ activate, curEvent, renderItems, save });
  bindLobbyHost({ activate, curEvent, save });
  if (!events.length) {
    events.push({ id: genId(), name: '本场演出', items: [] });
    currentId = events[0].id;
    save();
  }
  if (!curEvent()) {
    currentId = events[0].id;
    save();
  }
  // 圣经改为首次使用时再加载（启动预热易与 PDF/波形叠成 OOM）

  // 旧数据：整份 PPT/PDF 未按页展开时，启动时自动拆页
  expandLegacyDocs().finally(() => {
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
  });

  document.addEventListener('sp:page-override-changed', () => {
    cancelThumbs();
    renderItems({ soft: false });
  });

  // 节目单内存权威：仅 source=storage 时才考虑合并 LS；自身 save 只刷新 UI
  document.addEventListener('sp:program-changed', (e) => {
    if (e.detail?.source === 'storage') adoptFromStorage();
    renderEvents();
    // soft：备注/定时等小改动；增删/重排由调用方显式 hard 刷新或 soft 失败回落
    renderItems({ soft: !!e.detail?.soft });
    updateNowBar();
    syncAudioBar();
    syncAudioFloat();
    if (!$('pg-lobby-panel')?.classList.contains('hidden')) fillLobbyForm();
    syncLobbyRemain();
  });

  // 节目单音频播完：按节目单策略（播完停 / 单曲循环 / 顺播下首音乐 / 顺播下条节目）执行
  document.addEventListener('sp:program-audio-ended', (e) => {
    const ev = curEvent();
    if (!ev?.items?.length) return;
    const endedPath = e?.detail?.path || '';
    const bgItem = (bgAudioItemId && ev.items.find((i) => i.id === bgAudioItemId))
      || ev.items.find((i) => i.id === activeItemId && i.type === 'audio')
      || (endedPath ? ev.items.find((i) => i.type === 'audio' && i.path === endedPath) : null);

    if (pgAudioMode === 'one') {
      if (bgItem) playBgAudioItem(bgItem);
      return;
    }
    if (pgAudioMode === 'stop') {
      updateNowBar();
      syncAudioBar(true);
      syncAudioFloat();
      syncPlayGoBtn();
      toast('音乐已播完（播完停）', 1800);
      return;
    }
    if (pgAudioMode === 'next-audio') {
      const startIdx = bgItem ? ev.items.indexOf(bgItem) : activeIndex();
      const nextAudio = ev.items.slice(Math.max(0, startIdx + 1)).find((i) => i.type === 'audio');
      if (!nextAudio) {
        updateNowBar();
        syncAudioBar(true);
        syncAudioFloat();
        syncPlayGoBtn();
        toast('节目单音乐已全部播完', 2000);
        return;
      }
      if (splitAvMode) playBgAudioItem(nextAudio);
      else activate(nextAudio);
      return;
    }
    // next-all：完整时间轴进下一条
    let idx = activeIndex();
    if (idx < 0) return;
    const next = idx + 1;
    if (next >= ev.items.length) {
      updateNowBar();
      syncAudioBar(true);
      syncPlayGoBtn();
      toast('节目单已到末条');
      return;
    }
    activate(ev.items[next]);
  });

  // 音频库改备注时，同步同路径节目条目
  document.addEventListener('sp:media-note-changed', (e) => {
    const path = e.detail?.path;
    if (!path) return;
    const note = (e.detail.note || '').trim();
    let changed = false;
    for (const ev of events) {
      for (const it of ev.items || []) {
        if (it.type === 'audio' && it.path === path && (it.note || '') !== note) {
          it.note = note;
          changed = true;
        }
      }
    }
    if (!changed) return;
    save({ soft: true });
    renderItems({ soft: true });
    updateNowBar();
  });

  initAudioFloat();
  initBgAudioDock();

  // 供音频/歌词等模块改节目（pickEvent=true 且多场次时弹窗选目标节目单）
  document.addEventListener('sp:program-mutate', (e) => {
    const detail = e.detail || {};
    if (detail.pickEvent && events.length > 1) {
      detail.promise = pickTargetProgramEvent({ title: '选择要加入的节目单' }).then((ev) => {
        if (!ev) { detail.ok = false; return false; }
        if (typeof detail.fn === 'function') detail.fn(ev);
        detail.eventName = ev.name || '节目单';
        currentId = ev.id;
        save();
        renderEvents();
        renderItems();
        updateNowBar();
        detail.ok = true;
        return true;
      }).catch((err) => {
        detail.ok = false;
        toast(`更新节目失败：${err}`, 5000);
        return false;
      });
      return;
    }
    const ev = curEvent();
    if (!ev) {
      detail.ok = false;
      toast('请先在「节目单」新建一个活动');
      return;
    }
    try {
      if (typeof detail.fn === 'function') detail.fn(ev);
      detail.eventName = ev.name || '节目单';
      save();
      renderEvents();
      renderItems();
      detail.ok = true;
    } catch (err) {
      detail.ok = false;
      toast(`更新节目失败：${err}`, 5000);
    }
  });

  // 各模块「右键 → 加入节目单」：多场次时先选目标节目单，完成后写 detail.count / detail.eventName
  document.addEventListener('sp:add-to-program', (e) => {
    const detail = e.detail || {};
    detail.promise = (async () => {
      const targetEv = await pickTargetProgramEvent({ title: '选择要加入的节目单' });
      if (!targetEv) { detail.count = 0; detail.ok = false; return 0; }
      detail.eventName = targetEv.name || '节目单';
      const n = await addFilesToProgram(detail.paths || [], detail.type || null, targetEv);
      if (n > 0 && targetEv?.id && currentId !== targetEv.id) {
        currentId = targetEv.id;
        save();
        renderEvents();
        renderItems();
        updateNowBar();
      }
      detail.count = n;
      detail.ok = true;
      return n;
    })().catch((err) => { detail.ok = false; detail.error = err; throw err; });
  });

  // PPT / PDF 覆盖替换后，原地同步更新所有包含该文件的节目单（保留顺序、备注与倒计时设置）
  document.addEventListener('sp:replace-media-doc', (e) => {
    const d = e.detail || {};
    const { oldPath, newPath, newType, newPages, newName } = d;
    if (!oldPath || !newPath || !newPages) return;
    const snapshots = [];
    let updatedEvents = 0;
    let updatedBlocks = 0;
    const fallbackBase = newName || fileName(newPath).replace(/\.(pptx|pdf)$/i, '');

    for (const ev of events) {
      if (!Array.isArray(ev.items) || !ev.items.length) continue;
      if (!ev.items.some((it) => it && it.path === oldPath && (it.type === 'ppt' || it.type === 'pdf'))) continue;
      snapshots.push({ id: ev.id, items: ev.items.slice() });
      const nextItems = [];
      let i = 0;
      let evChanged = false;
      while (i < ev.items.length) {
        const it = ev.items[i];
        if (it && it.path === oldPath && (it.type === 'ppt' || it.type === 'pdf')) {
          const block = [];
          while (i < ev.items.length && ev.items[i]?.path === oldPath && (ev.items[i]?.type === 'ppt' || ev.items[i]?.type === 'pdf')) {
            block.push(ev.items[i]);
            i += 1;
          }
          const byPage = new Map();
          for (const b of block) {
            const p = Number.isInteger(b.page) ? b.page : 0;
            if (!byPage.has(p)) byPage.set(p, b);
          }
          const hadActive = block.some((b) => b.id === activeItemId);
          const replacedBlock = [];
          for (let p = 0; p < newPages; p += 1) {
            const prev = byPage.get(p);
            const item = {
              id: prev ? prev.id : genId(),
              type: newType,
              path: newPath,
              page: p,
              name: newPages > 1 ? `${fallbackBase} · P${p + 1}/${newPages}` : fallbackBase,
            };
            if (prev?.note) item.note = prev.note;
            if (prev?.cue) item.cue = { ...prev.cue };
            replacedBlock.push(item);
          }
          if (hadActive && !replacedBlock.some((b) => b.id === activeItemId) && replacedBlock.length) {
            activeItemId = replacedBlock[replacedBlock.length - 1].id;
          }
          nextItems.push(...replacedBlock);
          updatedBlocks += 1;
          evChanged = true;
        } else {
          nextItems.push(it);
          i += 1;
        }
      }
      if (evChanged) {
        ev.items = nextItems;
        updatedEvents += 1;
      }
    }

    d.updatedEvents = updatedEvents;
    d.updatedBlocks = updatedBlocks;
    if (!updatedEvents) return;
    save();
    renderEvents();
    renderItems({ soft: false });
    updateNowBar();
    pushUndo(`覆盖替换「${fallbackBase}」（${updatedEvents} 个节目单）`, () => {
      for (const s of snapshots) {
        const ev = events.find((x) => x.id === s.id);
        if (ev) ev.items = s.items;
      }
      save();
      renderEvents();
      renderItems({ soft: false });
      updateNowBar();
    });
  });

  $('pg-new').addEventListener('click', () => {
    const ev = { id: genId(), name: `演出 ${events.length + 1}`, items: [], lobby: defaultLobby(`演出 ${events.length + 1}`) };
    events.push(ev);
    currentId = ev.id;
    activeItemId = null;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
    fillLobbyForm();
    startRename();
  });

  $('pg-export')?.addEventListener('click', () => exportEvent(curEvent()));
  $('pg-pack-export')?.addEventListener('click', () => exportShowPack(curEvent()));
  $('pg-import')?.addEventListener('click', async () => {
    const ev = await importEvent(genId);
    if (!ev) return;
    if (!ev.lobby) ev.lobby = defaultLobby(ev.name);
    events.push(ev);
    currentId = ev.id;
    activeItemId = null;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
    fillLobbyForm();
  });

  $('pg-add-mixed')?.addEventListener('click', () => addMixed());
  $('pg-add-audio').addEventListener('click', () => addItems('audio'));
  $('pg-add-video').addEventListener('click', () => addItems('video'));
  $('pg-add-image')?.addEventListener('click', () => addItems('image'));
  $('pg-add-ppt').addEventListener('click', () => addItems('ppt'));
  $('pg-add-pdf').addEventListener('click', () => addItems('pdf'));
  initBlankPanels();
  initBiblePanel();

  $('pg-prev')?.addEventListener('click', () => programStep(-1));
  $('pg-go')?.addEventListener('click', () => programGo());
  $('pg-next')?.addEventListener('click', () => programStep(1));

  $('pg-view-list')?.addEventListener('click', () => setViewMode('list'));
  $('pg-view-grid')?.addEventListener('click', () => setViewMode('grid'));
  $('pg-walk-clear')?.addEventListener('click', () => {
    clearWalkTimes();
    toast('已清除走台用时统计');
  });

  // 多选 / 批量编排
  const insertSel = $('pg-insert-at');
  if (insertSel) {
    insertSel.value = insertAtMode;
    insertSel.addEventListener('change', () => {
      insertAtMode = insertSel.value === 'after' || insertSel.value === 'ask' ? insertSel.value : 'end';
      lsSet(LS_INSERT, insertAtMode);
    });
  }
  $('pg-select-mode')?.addEventListener('click', () => setSelectMode(!selectMode));
  $('pg-select-all')?.addEventListener('click', () => {
    const items = curEvent()?.items || [];
    if (!items.length) return;
    if (selectedIds.size === items.length) selectedIds.clear();
    else items.forEach((it) => selectedIds.add(it.id));
    syncSelectionUi();
  });
  $('pg-move-sel')?.addEventListener('click', () => moveSelectedItems());
  $('pg-del-sel')?.addEventListener('click', () => deleteSelectedItems());
  $('pg-clear-items')?.addEventListener('click', () => clearAllItems());

  const zoom = $('pg-zoom');
  if (zoom) {
    zoom.value = String(cardZoom);
    zoom.addEventListener('input', () => setCardZoom(+zoom.value));
  }
  document.querySelectorAll('.pg-zoom-preset').forEach((btn) => {
    btn.addEventListener('click', () => setCardZoom(+btn.dataset.zoom));
  });
  syncViewToggle();
  applyCardZoom();

  initProgramDragDrop();

  $('pg-split-av')?.addEventListener('click', () => {
    splitAvMode = !splitAvMode;
    lsSet(LS_PG_SPLIT_AV, splitAvMode);
    const ev = curEvent();
    if (ev) {
      ev.splitAv = splitAvMode;
      save({ soft: true });
    }
    paintSplitAvBtn();
    syncAudioFloat();
    toast(splitAvMode
      ? '已开启「音画分离」：本场次独立记住此设置，点音乐只在右侧后台播放'
      : '已关闭「音画分离」：本场次恢复按顺序时间轴走台');
    $('pg-split-av')?.blur();
  });
  syncEventPrefs(true);

  $('pg-audio-loop')?.addEventListener('click', () => {
    const item = curEvent()?.items.find((i) => i.id === activeItemId);
    if (item?.type === 'video') {
      const on = toggleVideoLoopByPath(item.path);
      toast(on ? '已开启本视频循环播放' : '已关闭本视频循环播放');
      syncAudioBar(true);
      $('pg-audio-loop')?.blur();
      return;
    }
    cyclePgAudioMode();
    syncAudioBar(true);
    $('pg-audio-loop')?.blur();
  });
  // 点完节目单进度条控件后清焦点，避免空格误触
  $('pg-audio-bar')?.addEventListener('pointerup', (e) => {
    const el = e.target.closest?.('input[type="range"], button, select');
    if (!el) return;
    setTimeout(() => {
      if (document.activeElement === el) el.blur();
    }, 0);
  });

  bindMediaSeek($('pg-audio-seek'));
  // 卡片上的进度条（事件委托）；阻止冒泡以免误触卡片播放
  $('pg-items')?.addEventListener('pointerdown', (e) => {
    const el = e.target;
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    beginMediaSeek(el, e);
  });
  $('pg-items')?.addEventListener('click', (e) => {
    if (e.target?.classList?.contains('pg-item-seek') || e.target?.closest?.('.pg-seek-row')) {
      e.stopPropagation();
    }
  });
  $('pg-items')?.addEventListener('pointerup', (e) => {
    if (!e.target?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    finishMediaSeek(e.target);
  });
  $('pg-items')?.addEventListener('pointercancel', (e) => {
    if (!e.target?.classList?.contains('pg-item-seek')) return;
    finishMediaSeek(e.target);
  });
  $('pg-items')?.addEventListener('input', (e) => {
    const el = e.target;
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    scrubMediaSeek(el);
  });
  $('pg-items')?.addEventListener('change', (e) => {
    const el = e.target;
    if (!el?.classList?.contains('pg-item-seek')) return;
    e.stopPropagation();
    finishMediaSeek(el);
  });

  setInterval(() => {
    try {
      // 功能性定时（大厅到点自动开演 / 定时开播）藏在后台也得跑；
      // 纯显示同步在窗口最小化 / 遮挡时跳过，别空烧主线程
      tickLobbyAutoStart();
      tickCueAutoPlay();
      if (document.hidden) return;
      syncAudioBar();
      if (programVisible()) {
        syncItemRemain();
        syncItemSeek();
        syncCardLivePreview();
        syncCueCountdowns();
        syncWalkTimes();
      }
      syncPlayGoBtn();
      syncAudioFloat();
      syncLobbyRemain();
    } catch (err) {
      console.warn('[program] tick', err);
    }
  }, 250);

  document.addEventListener('sp:audio-state', () => {
    syncPlayGoBtn();
    syncItemRemain();
    syncAudioBar();
    syncAudioFloat();
  });
  // 大屏视频进度回报：节目单行剩余立即校准
  document.addEventListener('sp:output-video-time', () => {
    if (programVisible()) syncItemRemain();
  });

  $('pg-lobby-toggle')?.addEventListener('click', () => {
    const panel = $('pg-lobby-panel');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    if (show) {
      hideBlankPanels();
      fillLobbyForm();
      panel.classList.remove('hidden');
      $('pg-lobby-toggle')?.classList.add('active');
    } else {
      panel.classList.add('hidden');
      $('pg-lobby-toggle')?.classList.remove('active');
    }
  });
  $('pg-lobby-save')?.addEventListener('click', () => {
    readLobbyForm(true);
    toast('开场页已保存');
  });
  $('pg-lobby-push')?.addEventListener('click', () => pushLobbyPage());
  $('pg-lobby-push2')?.addEventListener('click', () => pushLobbyPage());
  $('pg-lobby-bgimg-pick')?.addEventListener('click', async () => {
    const files = await pickFiles([{ name: '图片', extensions: IMAGE_EXT }], '选择开场背景图');
    if (!files.length) return;
    const ev = curEvent();
    if (!ev) return;
    try {
      const local = await ensureLocalMedia(files[0], 'image');
      ensureLobby(ev).bgImage = local;
      fillLobbyForm();
      readLobbyForm(true);
      toast('已设置开场背景图');
    } catch (err) {
      toast('复制开场背景图失败：' + (err?.message || err), 6000);
    }
  });
  $('pg-lobby-bgimg-clear')?.addEventListener('click', () => {
    const ev = curEvent();
    if (!ev) return;
    ensureLobby(ev).bgImage = '';
    fillLobbyForm();
    readLobbyForm(true);
    toast('已清除背景图');
  });
  $('pg-lobby-autostart')?.addEventListener('change', () => readLobbyForm(true));
  ['pg-lobby-date', 'pg-lobby-time', 'pg-lobby-title', 'pg-lobby-sub',
    'pg-lobby-note', 'pg-lobby-kicker', 'pg-lobby-accent', 'pg-lobby-bg'].forEach((id) => {
    $(id)?.addEventListener('change', () => readLobbyForm(true));
    $(id)?.addEventListener('input', () => {
      if (id === 'pg-lobby-date' || id === 'pg-lobby-time') syncLobbyRemain();
    });
  });

  $('pg-rename').addEventListener('click', startRename);
  $('pg-rename-ok').addEventListener('click', applyRename);
  $('pg-rename-cancel').addEventListener('click', () => $('pg-rename-row').classList.add('hidden'));
  $('pg-rename-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyRename();
    if (e.key === 'Escape') $('pg-rename-row').classList.add('hidden');
  });

  async function deleteEventById(targetId) {
    const ev = events.find((e) => e.id === targetId);
    if (!ev) return;
    if (!(await uiConfirm(`确定删除整场演出「${ev.name || '未命名演出'}」（共 ${(ev.items || []).length} 条节目）？`, { title: '删除演出', okText: '删除', danger: true }))) return;
    const removed = ev;
    const at = events.findIndex((e) => e.id === removed.id);
    const oldActive = activeItemId;
    const wasCurrent = removed.id === currentId;
    events = events.filter((e) => e.id !== removed.id);
    if (wasCurrent) {
      currentId = events[0]?.id || null;
      activeItemId = null;
      selectedIds.clear();
      lastSelectAnchorId = null;
    }
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
    syncSelectionUi();
    fillLobbyForm();
    syncLobbyRemain();
    pushUndo(`删除演出「${removed.name || '未命名演出'}」`, () => {
      if (events.some((x) => x.id === removed.id)) return;
      events.splice(Math.min(Math.max(0, at), events.length), 0, removed);
      currentId = removed.id;
      activeItemId = oldActive;
      save();
      renderEvents();
      renderItems();
      updateNowBar();
      syncAudioBar();
      fillLobbyForm();
      syncLobbyRemain();
    });
  }

  $('pg-delete').addEventListener('click', () => {
    const ev = curEvent();
    if (!ev) return toast('当前没有可删除的演出');
    deleteEventById(ev.id);
  });

  // 节目单拖拽排序（复用 pointer 拖拽，支持网格与列表，多选/现场锁开启时自动禁用）
  const pgDrag = bindCardDrag($('pg-items'), {
    cardSelector: '.pg-item',
    dataKey: 'id',
    disabled: () => selectMode || document.body.classList.contains('live-locked'),
    onReorder(srcId, targetId, where) {
      const ev = curEvent();
      if (!ev) return;
      const from = ev.items.findIndex((i) => i.id === srcId);
      const to = ev.items.findIndex((i) => i.id === targetId);
      if (from < 0 || to < 0 || from === to) return;
      const [moved] = ev.items.splice(from, 1);
      const nextTo = ev.items.findIndex((i) => i.id === targetId);
      if (nextTo < 0) return;
      ev.items.splice(where === 'before' ? nextTo : nextTo + 1, 0, moved);
      save();
      renderItems({ soft: false });
      if (splitAvMode) renderBgAudioDock();
      updateNowBar();
      toast('已调整节目顺序', 1400);
    },
  });

  // 双击左上角序号 → 快速改播放顺序
  $('pg-items').addEventListener('dblclick', (e) => {
    const numEl = e.target.closest('.pg-corner-num, .pg-num');
    if (!numEl) return;
    e.preventDefault();
    e.stopPropagation();
    const row = numEl.closest('.pg-item');
    const ev = curEvent();
    const item = ev?.items.find((i) => i.id === row?.dataset.id);
    if (item) editItemOrder(item);
  });

  $('pg-items').addEventListener('click', (e) => {
    if (pgDrag.consumeClickIfDragged()) return;
    const noteEl = e.target.closest('.pg-note');
    const numEl = e.target.closest('.pg-corner-num, .pg-num');
    const btn = e.target.closest('button[data-op]');
    const row = e.target.closest('.pg-item');
    if (!row) return;
    const ev = curEvent();
    const item = ev?.items.find((i) => i.id === row.dataset.id);
    if (!item) return;

    // 多选模式 / Ctrl / Shift：点选而不播放
    if (selectMode || e.ctrlKey || e.metaKey || e.shiftKey) {
      e.stopPropagation();
      e.preventDefault();
      if (!selectMode) setSelectMode(true);
      toggleSelectItem(item.id, { range: e.shiftKey, additive: e.ctrlKey || e.metaKey || selectMode });
      return;
    }

    // 单击序号不播放（留给双击改序）
    if (numEl) {
      e.stopPropagation();
      return;
    }
    // 备注文字仅展示，避免误触；只能点「备」按钮编辑
    if (noteEl) {
      e.stopPropagation();
      return;
    }
    if (btn?.dataset.op === 'note') {
      e.stopPropagation();
      editItemNote(item);
      return;
    }
    if (btn?.dataset.op === 'edit') {
      e.stopPropagation();
      editItemContent(item);
      return;
    }
    if (btn?.dataset.op === 'cue' || e.target.closest('.pg-cue')) {
      e.stopPropagation();
      editItemCue(item);
      return;
    }

    if (btn) {
      const op = btn.dataset.op;
      const idx = ev.items.indexOf(item);
      if (op === 'play') {
        // 正在播同一首歌时点 ▶ 改为暂停
        if (item.type === 'audio') {
          const snap = getAudioSnapshot();
          if (snap.path === item.path && snap.playing) {
            toggleAudio();
            syncPlayGoBtn();
            return;
          }
        }
        activate(item);
      } else if (op === 'up' && idx > 0) {
        [ev.items[idx - 1], ev.items[idx]] = [ev.items[idx], ev.items[idx - 1]];
        save(); renderItems({ soft: false }); updateNowBar();
      } else if (op === 'down' && idx < ev.items.length - 1) {
        [ev.items[idx + 1], ev.items[idx]] = [ev.items[idx], ev.items[idx + 1]];
        save(); renderItems({ soft: false }); updateNowBar();
      } else if (op === 'replace') {
        replaceDocAtItem(item);
      } else if (op === 'del') {
        const [removed] = ev.items.splice(idx, 1);
        if (activeItemId === item.id) activeItemId = null;
        selectedIds.delete(item.id);
        save(); renderItems({ soft: false }); updateNowBar(); syncAudioBar(); syncSelectionUi();
        const evId = ev.id;
        pushUndo(`从节目单移除「${removed.name || TYPE_META[removed.type]?.label || '节目'}」`, () => {
          const target = events.find((x) => x.id === evId);
          if (!target || target.items.some((x) => x.id === removed.id)) return;
          target.items.splice(Math.min(idx, target.items.length), 0, removed);
          save(); renderItems({ soft: false }); updateNowBar(); syncAudioBar();
        });
      }
      return;
    }
    // 点缩略图或卡片空白处播放；点文字标题也可
    activate(item);
  });

  $('program-events').addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-act="del"]');
    if (delBtn) {
      e.stopPropagation();
      const row = delBtn.closest('.file-item');
      if (row?.dataset.id) deleteEventById(row.dataset.id);
      return;
    }
    const item = e.target.closest('.file-item');
    if (!item) return;
    currentId = item.dataset.id;
    activeItemId = null;
    selectedIds.clear();
    lastSelectAnchorId = null;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
    syncSelectionUi();
    fillLobbyForm();
    syncLobbyRemain();
  });

  fillLobbyForm();
  syncLobbyRemain();

  $('pg-search')?.addEventListener('input', (e) => {
    pgSearch = e.target.value || '';
    applyProgramFilter();
  });
  $('preview-next')?.addEventListener('click', () => {
    programStep(1);
  });
}

/** 当前激活条目的音频/视频进度（同源时钟） */
function getActiveMediaProgress() {
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  if (!item) return null;
  if (item.type === 'audio') {
    const snap = getAudioSnapshot();
    if (!(snap.path && snap.path === item.path && snap.duration > 0)) {
      return { kind: 'audio', path: item.path, pos: 0, duration: 0, playing: false };
    }
    return {
      kind: 'audio',
      path: item.path,
      pos: snap.pos || 0,
      duration: snap.duration || 0,
      playing: !!snap.playing,
    };
  }
  if (item.type === 'video') {
    const live = getLiveVideoProgress();
    if (!(live && live.path === item.path && live.d > 0)) {
      return { kind: 'video', path: item.path, pos: 0, duration: 0, playing: false };
    }
    return {
      kind: 'video',
      path: item.path,
      pos: live.t || 0,
      duration: live.d || 0,
      playing: !!live.playing,
    };
  }
  return null;
}

function beginMediaSeek(el, e) {
  seekingMedia = true;
  clearTimeout(seekReleaseTimer);
  lastScrubEmitAt = 0;
  try { el.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
}

function scrubTimeFromEl(el) {
  const live = getActiveMediaProgress();
  if (!live?.duration) return null;
  const t = Math.max(0, Math.min(live.duration, (+el.value / 1000) * live.duration));
  scrubTargetSec = t;
  return { live, t };
}

/** 拖动中：只刷本地预览/时钟；视频节流推大屏，避免卡顿和滑块回弹 */
function scrubMediaSeek(el) {
  seekingMedia = true;
  clearTimeout(seekReleaseTimer);
  const hit = scrubTimeFromEl(el);
  if (!hit) return;
  const { live, t } = hit;
  const posEl = $('pg-audio-pos');
  if (posEl) posEl.textContent = fmtClock(t);
  document.querySelectorAll('.pg-seek-pos').forEach((p) => {
    const row = p.closest('.pg-seek-row');
    if (row && !row.classList.contains('hidden')) p.textContent = fmtClock(t);
  });
  // 同步另一个滑块显示，但不触发其事件
  const top = $('pg-audio-seek');
  if (top && top !== el && live.duration) {
    top.value = String(Math.round((t / live.duration) * 1000));
  }
  document.querySelectorAll('.pg-item-seek').forEach((s) => {
    if (s === el || !live.duration) return;
    const row = s.closest('.pg-seek-row');
    if (row && !row.classList.contains('hidden')) {
      s.value = String(Math.round((t / live.duration) * 1000));
    }
  });
  if (live.kind === 'video') {
    const now = performance.now();
    // 拖动中优先跟本地预览；隔一会儿才推大屏，手感更稳
    sendVideoControl('seek', t, { localOnly: true });
    if (now - lastScrubEmitAt > 140) {
      lastScrubEmitAt = now;
      sendVideoControl('seek', t);
    }
    syncCardLivePreview(true);
  }
}

async function finishMediaSeek(el) {
  const hit = scrubTimeFromEl(el);
  if (hit) {
    const { live, t } = hit;
    if (live.kind === 'audio') await seekAudio(t);
    else if (live.kind === 'video') sendVideoControl('seek', t);
  }
  try { el.blur?.(); } catch { /* ignore */ }
  clearTimeout(seekReleaseTimer);
  // 松手后短暂锁住滑块，等大屏回报追上，避免被旧进度拽回
  seekReleaseTimer = setTimeout(() => {
    seekingMedia = false;
    syncAudioBar(true);
    syncItemSeek();
  }, 420);
}

function bindMediaSeek(seek) {
  if (!seek) return;
  seek.addEventListener('pointerdown', (e) => beginMediaSeek(seek, e));
  seek.addEventListener('pointerup', () => finishMediaSeek(seek));
  seek.addEventListener('pointercancel', () => finishMediaSeek(seek));
  seek.addEventListener('input', () => scrubMediaSeek(seek));
  seek.addEventListener('change', () => finishMediaSeek(seek));
}

/** 顶部进度条：音频 + 视频都可拖拽跳转 */
function syncAudioBar(forceLabel = false) {
  syncBgAudioDockProgress();
  const bar = $('pg-audio-bar');
  if (!bar) return;
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const isMedia = item?.type === 'audio' || item?.type === 'video';
  bar.classList.toggle('hidden', !isMedia);
  bar.classList.toggle('is-video', item?.type === 'video');
  if (!isMedia) return;

  const live = getActiveMediaProgress();
  const dur = live?.duration || 0;
  const pos = live?.pos || 0;
  const posEl = $('pg-audio-pos');
  const durEl = $('pg-audio-dur');
  const seek = $('pg-audio-seek');
  const loopBtn = $('pg-audio-loop');

  if (posEl && !seekingMedia) posEl.textContent = fmtClock(pos);
  if (durEl) durEl.textContent = fmtClock(dur);
  if (seek && !seekingMedia) {
    seek.disabled = !dur;
    seek.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
    seek.title = item.type === 'video' ? '拖动跳转视频进度' : '拖动跳转音频进度';
  }
  if (loopBtn) {
    const isAudio = item.type === 'audio';
    const isVideo = item.type === 'video';
    loopBtn.classList.toggle('hidden', !isAudio && !isVideo);
    if (isAudio) {
      loopBtn.textContent = pgAudioModeLabel();
      loopBtn.dataset.mode = pgAudioMode;
      loopBtn.classList.toggle('accent', pgAudioMode !== 'stop');
      loopBtn.title = '切换节目单音乐播完策略：播完停 / 单曲循环 / 顺播下首音乐 / 顺播下条节目';
    } else if (isVideo) {
      const on = isVideoLoop(item.path);
      loopBtn.textContent = on ? '↻ 循环中' : '↻ 单曲循环';
      loopBtn.dataset.mode = on ? 'one' : 'none';
      loopBtn.classList.toggle('accent', on);
      loopBtn.title = on ? '当前视频循环播放中（点击关闭）' : '点击开启当前视频循环播放';
    }
  }
  syncItemSeek();
}

/** 卡片内进度条：仅当前激活的音/视频显示 */
function syncItemSeek() {
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const live = getActiveMediaProgress();
  document.querySelectorAll('.pg-seek-row').forEach((row) => {
    const card = row.closest('.pg-item');
    const id = card?.dataset.id;
    const show = item && id === item.id && (item.type === 'audio' || item.type === 'video')
      && live && live.duration > 0;
    row.classList.toggle('hidden', !show);
    if (!show || seekingMedia) return;
    const seek = row.querySelector('.pg-item-seek');
    const posEl = row.querySelector('.pg-seek-pos');
    const durEl = row.querySelector('.pg-seek-dur');
    const pos = live.pos || 0;
    const dur = live.duration || 0;
    if (posEl) posEl.textContent = fmtClock(pos);
    if (durEl) durEl.textContent = fmtClock(dur);
    if (seek) {
      seek.disabled = !dur;
      seek.value = dur ? String(Math.round((pos / dur) * 1000)) : '0';
    }
  });
}

let expandLegacyGen = 0;

/** 按条目 id 原地拆页，避免 await 期间用户新加的节目被整表覆盖 */
async function expandLegacyDocs() {
  const gen = ++expandLegacyGen;
  let changed = false;

  for (const ev of events) {
    if (gen !== expandLegacyGen) return;
    if (!Array.isArray(ev.items) || !ev.items.length) continue;

    // 先收集需要拆的 id（快照），再逐个按 id 定位替换
    const legacyIds = ev.items
      .filter((it) => (it.type === 'ppt' || it.type === 'pdf') && (it.page == null || it.pages == null))
      .map((it) => it.id);

    for (const id of legacyIds) {
      if (gen !== expandLegacyGen) return;
      const idx = ev.items.findIndex((x) => x.id === id);
      if (idx < 0) continue; // 等待期间已被用户删除
      const it = ev.items[idx];
      if ((it.type !== 'ppt' && it.type !== 'pdf') || (it.page != null && it.pages != null)) continue;

      try {
        const pages = it.type === 'ppt' ? await pptPages(it.path) : await pdfPages(it.path);
        if (gen !== expandLegacyGen) return;
        // await 后再找一次位置
        const at = ev.items.findIndex((x) => x.id === id);
        if (at < 0) continue;
        if (!pages || pages < 1) continue;

        const base = (it.name || fileName(it.path)).replace(/\s*·\s*\d+\/\d+$/, '').replace(/\.[^.]+$/, '');
        const expanded = [];
        for (let i = 0; i < pages; i++) {
          expanded.push(normalizeItem({
            id: genId(),
            type: it.type,
            path: it.path,
            name: `${base} · ${i + 1}/${pages}`,
            page: i,
            pages,
            note: it.note || '',
            cueTime: it.cueTime || '',
            cueDate: it.cueDate || '',
          }));
        }
        ev.items.splice(at, 1, ...expanded);
        changed = true;
      } catch (err) {
        toast(`拆页失败：${it.name || fileName(it.path)} — ${err}`, 5000);
      }
      // 让出主线程，保持界面流畅
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
  }
  if (changed && gen === expandLegacyGen) save();
}

async function addItems(type) {
  const ev = curEvent();
  if (!ev) return;
  const filters = {
    audio: [{ name: '音频', extensions: AUDIO_EXT }],
    video: [{ name: '视频', extensions: VIDEO_EXT }],
    image: [{ name: '图片', extensions: IMAGE_EXT }],
    ppt: [{ name: 'PowerPoint', extensions: PPT_EXT }],
    pdf: [{ name: 'PDF', extensions: PDF_EXT }],
  }[type];
  const files = await pickFiles(filters, '添加到节目单');
  if (!files.length) return;
  await appendFiles(ev, files, type);
}

async function addMixed() {
  const ev = curEvent();
  if (!ev) return;
  const all = [...AUDIO_EXT, ...VIDEO_EXT, ...IMAGE_EXT, ...PPT_EXT, ...PDF_EXT];
  const files = await pickFiles([{ name: '演出素材', extensions: all }], '混排导入（可多选）');
  if (!files.length) return;
  toast('正在导入并拆页…');
  const built = [];
  for (const f of files) {
    const type = detectMediaType(f);
    if (!type) {
      toast(`跳过不支持的格式：${fileName(f)}`);
      continue;
    }
    built.push(...await buildMediaItems(f, type));
  }
  if (!built.length) {
    toast('没有可添加的节目');
    return;
  }
  const at = await resolveInsertIndex(ev, built.length);
  if (at == null) return;
  insertItemsAt(ev, built, at);
  save();
  renderItems();
  updateNowBar();
  toast(`已加入 ${built.length} 条节目（第 ${at + 1} 位起）`);
}

async function appendFiles(ev, files, type) {
  toast(type === 'ppt' || type === 'pdf' ? '正在按页展开…' : '正在添加…');
  const built = [];
  for (const f of files) built.push(...await buildMediaItems(f, type));
  if (!built.length) {
    toast('没有可添加的节目');
    return;
  }
  const at = await resolveInsertIndex(ev, built.length);
  if (at == null) return;
  insertItemsAt(ev, built, at);
  save();
  renderItems();
  updateNowBar();
  toast(`已添加 ${built.length} 条${TYPE_META[type]?.label || ''}节目（第 ${at + 1} 位起）`);
}

/** 构造节目条目（不直接写入列表） */
async function buildMediaItems(path, type) {
  if (type === 'ppt' || type === 'pdf') {
    try {
      const pages = type === 'ppt' ? await pptPages(path) : await pdfPages(path);
      const base = fileName(path).replace(/\.[^.]+$/, '');
      if (!pages) throw new Error('文档没有页面');
      const out = [];
      for (let i = 0; i < pages; i++) {
        out.push({
          id: genId(),
          type,
          path,
          name: `${base} · ${i + 1}/${pages}`,
          page: i,
          pages,
          note: '',
        });
      }
      return out;
    } catch (err) {
      toast(`导入失败：${fileName(path)} — ${err}`, 6000);
      return [];
    }
  }
  const libNote = (getMediaNote(path) || '').trim();
  const item = {
    id: genId(),
    type,
    path,
    name: fileName(path).replace(/\.[^.]+$/, ''),
    note: libNote,
  };
  // 音频：带上曲库里的本曲设置（起播/渐变/循环/伴奏）
  if (type === 'audio') {
    try {
      const lib = (lsGet('sp.audio.library', []) || []).find((i) => i.path === path);
      if (lib) {
        if ((lib.note || '').trim()) item.note = lib.note.trim();
        if (lib.name) item.name = lib.name;
        if (lib.startAt != null) item.startAt = lib.startAt;
        if (lib.fadeIn != null) item.fadeIn = lib.fadeIn;
        if (lib.fadeOut != null) item.fadeOut = lib.fadeOut;
        if (lib.loop) item.loop = lib.loop;
        if (lib.vocalCancel != null) item.vocalCancel = !!lib.vocalCancel;
      }
    } catch { /* ignore */ }
  }
  return [item];
}

async function pushMedia(ev, path, type, insertAt = null) {
  const items = await buildMediaItems(path, type);
  if (!items.length) return 0;
  const at = insertAt == null ? ev.items.length : insertAt;
  insertItemsAt(ev, items, at);
  return items.length;
}

async function editItemNote(item) {
  if (!item) return;
  const cur = item.note || '';
  const v = await uiPrompt('节目备注（如：第 2:30 切入 / 说完「欢迎」后起）', cur, { title: '编辑节目备注' });
  if (v === null) return;
  item.note = v.trim();
  save({ soft: true });
  renderItems({ soft: true });
  updateNowBar();
  toast(item.note ? '备注已保存' : '已清除备注');
}

/** 编辑本页/本条投屏内容（PPT/PDF 叠字；圣经/空白/歌词改正文） */
async function editItemContent(item) {
  if (!item) return;
  const editable = ['ppt', 'pdf', 'bible', 'blank', 'lyrics'];
  if (!editable.includes(item.type)) {
    toast('该类型暂不支持改内容（可用备注）');
    return;
  }

  const afterSave = () => {
    save({ soft: true });
    renderItems({ soft: false });
    updateNowBar();
    if (item.id === activeItemId) {
      activate(item).catch(() => {});
    }
  };

  if (item.type === 'ppt') {
    await openPageEditor({
      kind: 'ppt',
      path: item.path,
      page: item.page ?? 0,
      item,
      loadText: async () => {
        try {
          const mod = await import('./ppt.js');
          await mod.getPageCount(item.path);
          return mod.getPptSlideText(item.path, item.page ?? 0) || '';
        } catch {
          return '';
        }
      },
      onSaved: afterSave,
    });
    return;
  }

  if (item.type === 'pdf') {
    await openPageEditor({
      kind: 'pdf',
      path: item.path,
      page: item.page ?? 0,
      item,
      loadText: () => extractPdfPageText(item.path, item.page ?? 0).catch(() => ''),
      onSaved: afterSave,
    });
    return;
  }

  await openPageEditor({
    kind: item.type,
    item,
    onSaved: afterSave,
  });
}

/** 双击序号：把本条快速移到指定位置（1-based） */
async function editItemOrder(item) {
  const ev = curEvent();
  if (!ev?.items?.length || !item) return;
  const from = ev.items.findIndex((i) => i.id === item.id);
  if (from < 0) return;
  const total = ev.items.length;
  const v = await uiPrompt(
    `当前第 ${from + 1} 条 / 共 ${total} 条\n输入要移到的位置（1–${total}）`,
    String(from + 1),
    { title: '调整播放顺序' },
  );
  if (v === null) return;
  const n = parseInt(String(v).trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > total) {
    toast(`请输入 1–${total} 之间的整数`);
    return;
  }
  moveItemToIndex(from, n - 1);
}

function moveItemToIndex(from, to) {
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const len = ev.items.length;
  if (from < 0 || from >= len) return;
  to = Math.max(0, Math.min(len - 1, to));
  if (to === from) return;
  const [it] = ev.items.splice(from, 1);
  ev.items.splice(to, 0, it);
  save();
  renderItems();
  updateNowBar();
  toast(`已移到第 ${to + 1} 位`);
}

function setSelectMode(on) {
  selectMode = !!on;
  if (!selectMode) {
    selectedIds.clear();
    lastSelectAnchorId = null;
  }
  $('pg-select-mode')?.classList.toggle('is-on', selectMode);
  $('pg-select-all')?.classList.toggle('hidden', !selectMode);
  $('pg-move-sel')?.classList.toggle('hidden', !selectMode);
  $('pg-del-sel')?.classList.toggle('hidden', !selectMode);
  $('pg-sel-bar')?.classList.toggle('hidden', !selectMode);
  $('pg-items')?.classList.toggle('select-mode', selectMode);
  syncSelectionUi();
  if (selectMode) toast('多选已开：点选节目，可批量「移到…」或「删除所选」', 3500);
}

function toggleSelectItem(id, { range = false, additive = true } = {}) {
  const items = curEvent()?.items || [];
  if (!items.some((it) => it.id === id)) return;
  if (range && lastSelectAnchorId) {
    const a = items.findIndex((it) => it.id === lastSelectAnchorId);
    const b = items.findIndex((it) => it.id === id);
    if (a >= 0 && b >= 0) {
      if (!additive) selectedIds.clear();
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) selectedIds.add(items[i].id);
      syncSelectionUi();
      return;
    }
  }
  if (!additive) selectedIds.clear();
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  lastSelectAnchorId = id;
  syncSelectionUi();
}

function syncSelectionUi() {
  const n = selectedIds.size;
  const countEl = $('pg-sel-count');
  if (countEl) countEl.textContent = `已选 ${n} 条`;
  document.querySelectorAll('#pg-items .pg-item').forEach((row) => {
    row.classList.toggle('is-selected', selectedIds.has(row.dataset.id));
  });
  const has = n > 0;
  $('pg-move-sel')?.classList.toggle('disabled', !has);
  $('pg-del-sel')?.classList.toggle('disabled', !has);
}

function selectedItemsInOrder() {
  const items = curEvent()?.items || [];
  return items.filter((it) => selectedIds.has(it.id));
}

async function moveSelectedItems() {
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const picked = selectedItemsInOrder();
  if (!picked.length) {
    toast('请先点选要移动的节目');
    return;
  }
  const total = ev.items.length;
  const v = await uiPrompt(
    `批量移动 ${picked.length} 条\n输入目标位置（1–${total}，将插入到该位置）`,
    '1',
    { title: '批量移动节目' },
  );
  if (v === null) return;
  const n = parseInt(String(v).trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > total) {
    toast(`请输入 1–${total} 之间的整数`);
    return;
  }
  const ids = new Set(picked.map((it) => it.id));
  const moving = [];
  const rest = [];
  for (const it of ev.items) {
    if (ids.has(it.id)) moving.push(it);
    else rest.push(it);
  }
  let insertAt = Math.max(0, Math.min(rest.length, n - 1));
  // 目标按「原列表序号」理解：若目标落在被移走条目之后，需按剩余列表校正
  const beforeCount = ev.items.slice(0, n - 1).filter((it) => !ids.has(it.id)).length;
  insertAt = beforeCount;
  rest.splice(insertAt, 0, ...moving);
  ev.items = rest;
  save();
  renderItems({ soft: false });
  updateNowBar();
  syncSelectionUi();
  toast(`已将 ${moving.length} 条移到第 ${insertAt + 1} 位起`);
}

async function deleteSelectedItems() {
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const picked = selectedItemsInOrder();
  if (!picked.length) {
    toast('请先点选要删除的节目');
    return;
  }
  if (!(await uiConfirm(`确定删除所选 ${picked.length} 条节目？`, { title: '批量删除节目', okText: '删除', danger: true }))) return;
  const ids = new Set(picked.map((it) => it.id));
  const removed = picked.slice();
  const snap = ev.items.slice();
  ev.items = ev.items.filter((it) => !ids.has(it.id));
  if (ids.has(activeItemId)) activeItemId = null;
  selectedIds.clear();
  save();
  renderItems({ soft: false });
  updateNowBar();
  syncAudioBar();
  syncSelectionUi();
  const evId = ev.id;
  pushUndo(`批量删除 ${removed.length} 条节目`, () => {
    const target = events.find((x) => x.id === evId);
    if (!target) return;
    target.items = snap;
    save();
    renderItems({ soft: false });
    updateNowBar();
    syncAudioBar();
  });
  toast(`已删除 ${removed.length} 条`);
}

async function clearAllItems() {
  const ev = curEvent();
  if (!ev?.items?.length) {
    toast('本场没有节目');
    return;
  }
  const n = ev.items.length;
  if (!(await uiConfirm(`清空本场全部 ${n} 条节目？\n（活动结束后常用；可用撤销找回）`, { title: '清空本场节目', okText: '清空', danger: true }))) return;
  const snap = ev.items.slice();
  const evId = ev.id;
  ev.items = [];
  activeItemId = null;
  selectedIds.clear();
  save();
  renderItems({ soft: false });
  updateNowBar();
  syncAudioBar();
  syncSelectionUi();
  pushUndo(`清空本场 ${n} 条节目`, () => {
    const target = events.find((x) => x.id === evId);
    if (!target) return;
    target.items = snap;
    save();
    renderItems({ soft: false });
    updateNowBar();
    syncAudioBar();
  });
  toast(`已清空 ${n} 条节目`);
}

/** 解析「导入插到哪」：返回 splice 下标；ask 时可能取消返回 null */
async function resolveInsertIndex(ev, addCount) {
  const len = ev.items.length;
  if (insertAtMode === 'end' || !len) return len;
  if (insertAtMode === 'after') {
    const idx = activeItemId ? ev.items.findIndex((i) => i.id === activeItemId) : -1;
    return idx >= 0 ? idx + 1 : len;
  }
  // ask
  const def = activeItemId
    ? String((ev.items.findIndex((i) => i.id === activeItemId) + 1) || len)
    : String(len + 1);
  const v = await uiPrompt(
    `本次将加入约 ${addCount || '?'} 条\n插入位置：1=最前，${len + 1}=末尾\n输入要插入的位置序号`,
    def,
    { title: '选择插入位置' },
  );
  if (v === null) return null;
  const n = parseInt(String(v).trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > len + 1) {
    toast(`请输入 1–${len + 1} 之间的整数`);
    return null;
  }
  return n - 1;
}

function insertItemsAt(ev, newItems, at) {
  if (!newItems?.length) return;
  const idx = Math.max(0, Math.min(ev.items.length, at ?? ev.items.length));
  ev.items.splice(idx, 0, ...newItems);
}

/** 用新文件替换某 PPT/PDF 在节目单中的全部页（插回原位置） */
async function replaceDocAtItem(item) {
  const ev = curEvent();
  if (!ev || !item || (item.type !== 'ppt' && item.type !== 'pdf')) return;
  const type = item.type;
  const filters = type === 'ppt'
    ? [{ name: 'PowerPoint', extensions: PPT_EXT }]
    : [{ name: 'PDF', extensions: PDF_EXT }];
  const files = await pickFiles(filters, `替换「${fileName(item.path)}」`);
  if (!files.length) return;
  const path = files[0];
  const oldPath = item.path;
  const firstIdx = ev.items.findIndex((it) => it.path === oldPath && it.type === type);
  if (firstIdx < 0) return;
  const removed = ev.items.filter((it) => it.path === oldPath && it.type === type);
  toast('正在按页展开替换…');
  const added = await buildMediaItems(path, type);
  if (!added.length) return;
  ev.items = ev.items.filter((it) => !(it.path === oldPath && it.type === type));
  ev.items.splice(firstIdx, 0, ...added);
  if (removed.some((it) => it.id === activeItemId)) activeItemId = added[0]?.id || null;
  removed.forEach((it) => selectedIds.delete(it.id));
  save();
  renderItems({ soft: false });
  updateNowBar();
  syncSelectionUi();
  toast(`已替换为新${TYPE_META[type]?.label || '文档'}（${added.length} 页），位置保持第 ${firstIdx + 1} 位起`);
}

/** 节目单面板是否可见（列表上的倒计时等仅可见时刷新） */
function programVisible() {
  return !!$('panel-program')?.classList.contains('active');
}

function initProgramDragDrop() {
  const panel = $('panel-program');
  const box = $('pg-items');
  if (!panel || !box) return;

  let dragDepth = 0;
  const DROP_MODS = new Set(['program', 'audio', 'video', 'ppt', 'pdf', 'lyrics']);
  const setActive = (on) => {
    if (!on) {
      dragDepth = 0;
      document.querySelectorAll('.pg-drop-active').forEach((el) => el.classList.remove('pg-drop-active'));
      return;
    }
    const tab = document.querySelector('.tab.active')?.dataset.module || 'program';
    if (!DROP_MODS.has(tab)) return;
    const activePanel = document.querySelector('.panel.active') || panel;
    activePanel.classList.add('pg-drop-active');
    if (tab === 'program') box.classList.add('pg-drop-active');
  };
  const clearDropStyle = () => setActive(false);

  /** 节目单接收拖入的文件（只有当前在节目单页时才走这里） */
  const ingestPaths = async (paths) => {
    const list = (paths || []).filter(Boolean);
    clearDropStyle();
    if (!list.length) return;
    const n = await addFilesToProgram(list);
    if (n) toast(`拖拽导入 ${n} 条节目 · 双击左上角序号可改顺序`);
  };

  /** 按当前所在页分流：节目单收全部；音频/视频/PPT/PDF/歌词各进自己的库 */
  const routeDrop = (paths) => {
    const list = (paths || []).filter(Boolean);
    clearDropStyle();
    if (!list.length) return;
    const tab = document.querySelector('.tab.active')?.dataset.module || 'program';
    if (tab === 'program') {
      ingestPaths(list);
      return;
    }
    if (!['audio', 'video', 'ppt', 'pdf', 'lyrics'].includes(tab)) {
      toast('请先切到「节目单」或对应素材页（音频/视频/PPT/PDF/歌词）再拖入');
      return;
    }
    document.dispatchEvent(new CustomEvent('sp:drop-files', { detail: { module: tab, paths: list } }));
  };

  ['dragenter', 'dragover'].forEach((type) => {
    panel.addEventListener(type, (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (type === 'dragenter') dragDepth += 1;
      setActive(true);
    });
  });
  panel.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || !panel.contains(e.relatedTarget)) clearDropStyle();
  });
  panel.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearDropStyle();
    const files = [...(e.dataTransfer?.files || [])];
    const paths = files.map((f) => f.path || f.name).filter((p) => p && /[\\/]/.test(p));
    // Tauri WebView 的 File 带 path；若只有文件名则等 tauri://drag-drop
    if (paths.length) routeDrop(paths);
  });
  // 系统拖放取消 / 失焦时也清掉高亮
  window.addEventListener('dragend', clearDropStyle);
  window.addEventListener('blur', clearDropStyle);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearDropStyle();
  });

  listen('tauri://drag-drop', (e) => {
    clearDropStyle();
    const paths = e.payload?.paths || [];
    if (paths.length) routeDrop(paths);
  }).catch(() => {});
  listen('tauri://drag-enter', () => {
    setActive(true);
  }).catch(() => {});
  listen('tauri://drag-leave', () => clearDropStyle()).catch(() => {});
  listen('tauri://drag-over', () => {
    setActive(true);
  }).catch(() => {});
}

/**
 * 把本地文件加入当前节目单（音频会带上曲库设置；PPT/PDF 按页展开）。
 * 供各模块「右键 → 加入节目单」和节目单拖放共用。
 * @returns {Promise<number>} 实际加入的条目数
 */
export async function addFilesToProgram(paths, forcedType = null, targetEvent = null) {
  const ev = targetEvent || ensureCurrentEvent();
  const list = (paths || []).filter(Boolean);
  if (!list.length) return 0;
  toast(list.some((p) => (forcedType || detectMediaType(p)) === 'ppt' || (forcedType || detectMediaType(p)) === 'pdf')
    ? `正在复制并按页展开加入「${ev.name || '节目单'}」…`
    : `正在复制到应用库并加入「${ev.name || '节目单'}」…`);
  const built = [];
  for (const p of list) {
    const type = forcedType || detectMediaType(p);
    if (!type) {
      toast(`跳过不支持的格式：${fileName(p)}`);
      continue;
    }
    let local = p;
    try {
      local = await ensureLocalMedia(p, type === 'image' ? 'image' : type);
    } catch (err) {
      toast(`复制失败：${fileName(p)}（${err?.message || err}）`, 6000);
      continue;
    }
    built.push(...await buildMediaItems(local, type));
  }
  if (!built.length) return 0;
  const at = await resolveInsertIndex(ev, built.length);
  if (at == null) return 0;
  insertItemsAt(ev, built, at);
  const n = built.length;
  save();
  renderEvents();
  if (ev.id === currentId) {
    renderItems();
    updateNowBar();
  }
  return n;
}

/** 只更新高亮，避免整表重绘 + 重刷缩略图（切换卡顿主因） */
function paintActiveState() {
  const box = $('pg-items');
  if (!box) return;
  const rows = box.querySelectorAll('.pg-item');
  if (!rows.length) {
    renderItems();
    return;
  }
  const aidx = activeIndex();
  rows.forEach((el, i) => {
    const on = el.dataset.id === activeItemId;
    el.classList.toggle('active', on);
    el.classList.toggle('done', aidx >= 0 && i < aidx);
  });
}

/** 播放当前条；若还没选则播第一条。音乐正在播时改为暂停/继续 */
export function programGo() {
  return activateProgramGo();
}

/** 上一条 / 下一条并立即播放（演出走台核心；音画分离开启时自动跳过音频条） */
export function programStep(delta) {
  return activateProgramStep(delta);
}

export function programHasItems() {
  return !!curEvent()?.items?.length;
}

export function programActiveItem() {
  const ev = curEvent();
  return ev?.items.find((i) => i.id === activeItemId) || null;
}

export function programActiveType() {
  return programActiveItem()?.type || null;
}

/** 全局圣经快插：插到当前条后面（没有当前条则末尾），可选立即投屏 */
export function programInsertItems(items, { play = false, focus = true } = {}) {
  const ev = ensureCurrentEvent();
  if (!ev) return { ok: false, reason: 'no-event' };
  if (!items?.length) return { ok: false, reason: 'empty' };
  if (!Array.isArray(ev.items)) ev.items = [];
  // 跟在当前节目后面，而不是总扔到末尾
  let at = ev.items.length;
  if (activeItemId) {
    const i = ev.items.findIndex((x) => x.id === activeItemId);
    if (i >= 0) at = i + 1;
  }
  insertItemsAt(ev, items, at);
  save();
  renderItems({ soft: false });
  updateNowBar();
  // 从歌词/视频等模块加入时，跳到节目单才能看见
  if (focus) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'program' }));
    requestAnimationFrame(() => {
      const row = document.querySelector(`.pg-item[data-id="${items[0]?.id}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }
  if (play && items[0]) activate(items[0]);
  else if (items[0]) {
    // 标成当前条（不高亮投屏），方便用户确认已入库
    activeItemId = items[0].id;
    renderItems({ soft: true });
    updateNowBar();
  }
  return { ok: true, items, eventName: ev.name || '本场演出', index: at + 1 };
}

let pgSearch = '';

/** 按名称 / 备注 / 类型快速过滤节目单（不改动原序号与缩略图缓存） */
function applyProgramFilter() {
  const box = $('pg-items');
  if (!box) return;
  const q = pgSearch.trim().toLowerCase();
  const ev = curEvent();
  const byId = new Map((ev?.items || []).map((i) => [i.id, i]));
  box.querySelectorAll(':scope > .pg-item').forEach((row) => {
    if (!q) {
      row.classList.remove('pg-filtered-out');
      return;
    }
    const it = byId.get(row.dataset.id);
    if (!it) {
      row.classList.add('pg-filtered-out');
      return;
    }
    const label = TYPE_META[it.type]?.label || '';
    const hay = `${it.name || ''} ${it.note || ''} ${label}`.toLowerCase();
    row.classList.toggle('pg-filtered-out', !hay.includes(q));
  });
}

function updatePreviewNext(ev, idx) {
  const wrap = $('preview-next');
  const txt = $('preview-next-text');
  if (!wrap || !txt) return;
  const items = ev?.items || [];
  const nextIdx = idx < 0 ? 0 : idx + 1;
  const next = items[nextIdx];
  if (!next) {
    wrap.classList.add('hidden');
    return;
  }
  const meta = TYPE_META[next.type]?.label || next.type || '';
  const note = (next.note || '').trim();
  txt.textContent = `#${nextIdx + 1} [${meta}] ${next.name || '未命名'}${note ? ' · ' + note : ''}`;
  wrap.title = `下一条：${txt.textContent}（点击切到下一条 / Enter）`;
  wrap.classList.remove('hidden');
}

function updateNowBar() {
  const now = $('pg-now');
  const ev = curEvent();
  if (!now) return;
  if (!ev?.items.length) {
    now.innerHTML = '<span class="pg-now-empty">还没有节目 · 用「混排导入」按演出顺序一次加齐</span>';
    updatePreviewNext(ev, -1);
    return;
  }
  const idx = activeIndex();
  const total = ev.items.length;
  updatePreviewNext(ev, idx);
  if (idx < 0) {
    now.innerHTML = `<span class="pg-now-meta">共 ${total} 条</span>
      <span class="pg-now-title">准备就绪 · 点「播放」或按 Enter 开始第 1 条</span>`;
    return;
  }
  const it = ev.items[idx];
  const meta = TYPE_META[it.type] || { label: '?', color: '#888' };
  const next = ev.items[idx + 1];
  const pageHint = (it.type === 'ppt' || it.type === 'pdf') && it.pages
    ? ` · 第 ${(it.page ?? 0) + 1}/${it.pages} 页`
    : it.type === 'blank'
      ? (it.blankKind === 'lyric' ? ` · 歌词段${it.lyricIndex != null ? it.lyricIndex : ''}` : ' · 歌名片')
      : '';
  const noteText = (it.note || '').trim();
  const noteCls = noteText ? 'pg-now-note' : 'pg-now-note is-empty';
  now.innerHTML = `
    <span class="pg-now-meta" style="color:${meta.color}">${idx + 1} / ${total} · ${meta.label}${pageHint}</span>
    <span class="pg-now-title">${esc(it.name)}</span>
    <span class="pg-now-note-row">
      <span class="${noteCls}" title="${esc(noteText || '无备注')}">${esc(noteText || '无备注')}</span>
      <button type="button" class="mini-btn" id="pg-now-note" title="编辑本条备注">备注</button>
    </span>
    <span class="pg-now-next">${next ? '下一条：' + esc(next.name) : '（最后一条）'}</span>`;
  $('pg-now-note')?.addEventListener('click', (e) => {
    e.stopPropagation();
    editItemNote(it);
  });
}

function scrollActiveIntoView() {
  const el = document.querySelector('.pg-item.active');
  // auto：避免 smooth 与输出渲染叠在一起造成卡顿感
  el?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
}

function startRename() {
  const row = $('pg-rename-row');
  row.classList.remove('hidden');
  const input = $('pg-rename-input');
  input.value = curEvent()?.name || '';
  input.focus();
  input.select();
}

function applyRename() {
  const ev = curEvent();
  const v = $('pg-rename-input').value.trim();
  if (ev && v) {
    ev.name = v;
    save();
    renderEvents();
  }
  $('pg-rename-row').classList.add('hidden');
}

function renderEvents() {
  const box = $('program-events');
  if (!box) return;
  if (!events.length) {
    box.innerHTML = '<div class="empty-tip">暂无演出<br/><span style="font-size:11.5px;opacity:.75">点「演出管理 → 新建演出」或直接导入节目</span></div>';
    return;
  }
  box.innerHTML = events.map((e) => `
    <div class="file-item ${e.id === currentId ? 'active' : ''}" data-id="${esc(e.id)}">
      <span class="fi-icon">📅</span>
      <span class="fi-name" title="${esc(e.name)}">${esc(e.name)}</span>
      <span class="fi-badge">${(e.items || []).length}项</span>
      <button type="button" class="fi-del" data-act="del" title="删除本场演出">✕</button>
    </div>`).join('');
}

function setViewMode(mode) {
  if (mode !== 'list' && mode !== 'grid') return;
  if (mode === viewMode) {
    syncViewToggle();
    return;
  }
  // 先取消进行中的缩略图任务，避免旧任务写穿新 DOM
  cancelThumbs();
  viewMode = mode;
  lsSet(LS_VIEW, mode);
  syncViewToggle();
  renderItems({ soft: false });
}

function syncViewToggle() {
  $('pg-view-list')?.classList.toggle('active', viewMode === 'list');
  $('pg-view-grid')?.classList.toggle('active', viewMode === 'grid');
  const bar = $('pg-zoom-bar');
  if (bar) bar.classList.toggle('hidden', viewMode === 'list');
  const zoom = $('pg-zoom');
  if (zoom) zoom.value = String(cardZoom);
  const val = $('pg-zoom-val');
  if (val) val.textContent = String(cardZoom);
}

function setCardZoom(v) {
  cardZoom = Math.min(420, Math.max(140, Number(v) || 260));
  lsSet(LS_ZOOM, cardZoom);
  const zoom = $('pg-zoom');
  if (zoom) zoom.value = String(cardZoom);
  applyCardZoom();
}

function applyCardZoom() {
  const box = $('pg-items');
  if (!box) return;
  // 卡片实际宽度 = 滑条值，整体像右侧预览一样变大变小
  box.style.setProperty('--pg-card-w', `${cardZoom}px`);
  const val = $('pg-zoom-val');
  if (val) val.textContent = String(cardZoom);
  const nearest = [180, 260, 340].reduce((a, b) =>
    (Math.abs(b - cardZoom) < Math.abs(a - cardZoom) ? b : a), 260);
  document.querySelectorAll('.pg-zoom-preset').forEach((btn) => {
    btn.classList.toggle('active', +btn.dataset.zoom === nearest && Math.abs(nearest - cardZoom) < 12);
  });
}

/** 条目顺序未变时只改文案/状态，保留缩略图 DOM */
function trySoftRefreshItems() {
  const ev = curEvent();
  const box = $('pg-items');
  if (!box || !ev) return false;
  const items = Array.isArray(ev.items) ? ev.items : [];
  const rows = [...box.querySelectorAll('.pg-item')];
  if (!items.length || rows.length !== items.length) return false;
  if (!rows.every((r, i) => r.dataset.id === items[i].id)) return false;
  const isGrid = viewMode === 'grid';
  // 列表/网格 DOM 结构不同，不能软刷
  if (isGrid !== rows[0].classList.contains('card')) return false;

  const aidx = activeIndex();
  items.forEach((it, i) => {
    const row = rows[i];
    row.classList.toggle('active', it.id === activeItemId);
    row.classList.toggle('done', aidx >= 0 && i < aidx);
    const meta = TYPE_META[it.type] || { icon: '▪', label: '', color: '#888' };
    const pageBadge = itemPageBadge(it);
    const displayName = String(it.name ?? fileName(it.path || '') ?? '未命名');
    const noteText = (it.note || '').trim();
    const lyricHint = (!noteText && it.type === 'lyrics')
      ? lyricPreviewSnippet(it.text || '', { maxLines: 2, maxChars: 56 })
      : '';
    const audioHint = (!noteText && it.type === 'audio')
      ? (() => {
        const bits = [];
        const startAt = Math.max(0, Number(it.startAt) || 0);
        if (startAt > 0) {
          const m = Math.floor(startAt / 60);
          const s = Math.floor(startAt % 60);
          bits.push(`${m}:${String(s).padStart(2, '0')}起`);
        }
        if (+it.fadeIn > 0) bits.push(`渐起${+it.fadeIn}s`);
        if (+it.fadeOut > 0) bits.push(`渐弱${+it.fadeOut}s`);
        if (it.vocalCancel) bits.push('仅伴奏');
        if (it.loop === 'one' || it.loop === true) bits.push('单曲循环');
        if (it.loop === 'stop') bits.push('播完即停');
        return bits.join(' · ');
      })()
      : '';
    const subHint = lyricHint || audioHint;
    const noteShow = noteText || subHint || '无备注';

    const numEl = row.querySelector('.pg-corner-num, .pg-num');
    if (numEl && numEl.textContent !== String(i + 1)) numEl.textContent = String(i + 1);

    const nameEl = row.querySelector('.pg-name');
    if (nameEl) {
      const short = isGrid && displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
      if (nameEl.textContent !== short) nameEl.textContent = short;
      nameEl.title = isGrid
        ? `${displayName}${noteText ? ' · ' + noteText : ''}${subHint ? ' · ' + subHint : ''}`
        : (it.path || displayName);
    }

    const noteEl = row.querySelector('.pg-note');
    if (noteEl) {
      noteEl.textContent = noteShow;
      noteEl.title = noteShow;
      noteEl.classList.toggle('has-text', !!(noteText || subHint));
      noteEl.classList.toggle('is-empty', !(noteText || subHint));
    }

    const tag = row.querySelector('.pg-corner-tag');
    if (tag) {
      tag.textContent = `${meta.label}${pageBadge ? ' · ' + pageBadge : ''}`;
      tag.style.color = meta.color;
    }
    const pageEl = row.querySelector('.pg-page');
    if (pageEl) pageEl.textContent = pageBadge || '';

    const cue = row.querySelector('.pg-cue');
    if (cue) cue.classList.toggle('hidden', !it.cueTime);
  });
  syncItemRemain();
  syncCueCountdowns();
  syncPlayGoBtn();
  return true;
}

function itemPageBadge(it) {
  if ((it.type === 'ppt' || it.type === 'pdf') && it.pages != null) {
    return `${(it.page ?? 0) + 1}/${it.pages}`;
  }
  if (it.type === 'blank') {
    return it.blankKind === 'lyric' ? `歌词${it.lyricIndex != null ? it.lyricIndex : ''}` : '歌名';
  }
  if (it.type === 'lyrics') {
    if (Number.isInteger(it.sectionIndex) && Number(it.totalSections) > 1) {
      return `歌词 · ${it.sectionIndex + 1}/${it.totalSections}`;
    }
    const secs = parseLyricSheet(it.text || '').sections || [];
    const n = secs.filter((s) => s.type !== 'cover').length || secs.length;
    return n > 1 ? `${n} 段` : '歌词';
  }
  if (it.type === 'audio') {
    const bits = [];
    const startAt = Math.max(0, Number(it.startAt) || 0);
    if (startAt > 0) {
      const m = Math.floor(startAt / 60);
      const s = Math.floor(startAt % 60);
      bits.push(`${m}:${String(s).padStart(2, '0')}起`);
    }
    if (it.vocalCancel) bits.push('仅伴奏');
    if (it.loop === 'one' || it.loop === true) bits.push('循环');
    if (it.loop === 'stop') bits.push('播完停');
    return bits.join(' · ') || '音频';
  }
  if (it.type === 'bible') {
    if (it.pageTotal > 1) return `${it.pageIndex || 1}/${it.pageTotal}`;
    return it.ref || '经文';
  }
  return fileExt(it.path);
}

/**
 * 单条节目的 HTML。序号/状态（active、done）与剩余时间由 patchRow / syncItemRemain 补，
 * 因此 itemRowHtml(it, 0, '') 可作为「内容签名」：签名不变的行直接复用 DOM（连同缩略图）
 */
function itemRowHtml(it, i, state, isGrid) {
  const meta = TYPE_META[it.type] || { icon: '▪', label: '', color: '#888' };
  const pageBadge = itemPageBadge(it);
  const noteText = (it.note || '').trim();
  // 歌词无备注时，用首段歌词作副标题；音频无备注时露出起播/循环信息
  const lyricHint = (!noteText && it.type === 'lyrics')
    ? lyricPreviewSnippet(it.text || '', { maxLines: 2, maxChars: 56 })
    : '';
  const audioHint = (!noteText && it.type === 'audio')
    ? (() => {
      const bits = [];
      const startAt = Math.max(0, Number(it.startAt) || 0);
      if (startAt > 0) {
        const m = Math.floor(startAt / 60);
        const s = Math.floor(startAt % 60);
        bits.push(`${m}:${String(s).padStart(2, '0')}起`);
      }
      if (+it.fadeIn > 0) bits.push(`渐起${+it.fadeIn}s`);
      if (+it.fadeOut > 0) bits.push(`渐弱${+it.fadeOut}s`);
      if (it.vocalCancel) bits.push('仅伴奏');
      if (it.loop === 'one' || it.loop === true) bits.push('单曲循环');
      if (it.loop === 'stop') bits.push('播完即停');
      return bits.join(' · ');
    })()
    : '';
  const subHint = lyricHint || audioHint;
  const noteShow = noteText || subHint || '无备注';
  const noteCls = (noteText || subHint) ? 'pg-note has-text' : 'pg-note is-empty';
  const displayName = String(it.name ?? fileName(it.path || '') ?? '未命名');
  const remainSlot = (it.type === 'audio' || it.type === 'video')
    ? `<span class="pg-remain hidden" title="剩余播放时间"></span>`
    : '';
  const seekSlot = (it.type === 'audio' || it.type === 'video')
    ? `<div class="pg-seek-row hidden" title="拖动跳转进度">
        <span class="pg-seek-pos mono">0:00</span>
        <input type="range" class="pg-item-seek" min="0" max="1000" value="0" step="1" />
        <span class="pg-seek-dur mono">0:00</span>
      </div>`
    : '';
  const cueSlot = `<span class="pg-cue ${it.cueTime ? '' : 'hidden'}" title="开播倒计时">
      <span class="pg-cue-at"></span>
      <span class="pg-cue-cd"></span>
    </span>`;

  const replaceBtn = (it.type === 'ppt' || it.type === 'pdf')
    ? `<button type="button" data-op="replace" title="用新文件替换该文档全部页（位置不变）">替换</button>`
    : '';
  const editBtn = ['ppt', 'pdf', 'bible', 'blank', 'lyrics'].includes(it.type)
    ? `<button type="button" data-op="edit" title="编辑本页内容">编辑</button>`
    : '';

  if (isGrid) {
    const shortName = displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
    // 倒计时/定时放在标题区，避免被缩略图悬停条挡住
    return `
    <div class="pg-item card ${state}" data-id="${it.id}" title="${esc(displayName)}${noteText ? ' · ' + esc(noteText) : ''}${subHint ? ' · ' + esc(subHint) : ''}">
      <div class="pg-thumb" data-thumb-for="${it.id}">
        <span class="pg-thumb-ph">${meta.icon || '▪'}</span>
        <span class="pg-corner-num" title="双击改顺序">${i + 1}</span>
        <span class="pg-corner-tag" style="color:${meta.color}">${meta.label}${pageBadge ? ' · ' + esc(pageBadge) : ''}</span>
        <span class="pg-check" title="多选"></span>
        <div class="pg-hover-bar">
          <button type="button" data-op="play" class="primary" title="播放">▶ 播放</button>
          ${editBtn}
          <button type="button" data-op="cue" title="定时开播">定时</button>
          <button type="button" data-op="note" title="备注">备注</button>
          ${replaceBtn}
          <button type="button" data-op="up" title="上移">↑</button>
          <button type="button" data-op="down" title="下移">↓</button>
          <button type="button" data-op="del" class="danger" title="删除">删除</button>
        </div>
      </div>
      <div class="pg-caption">
        <div class="pg-caption-row">
          <span class="pg-name">${esc(shortName)}</span>
          ${remainSlot}
          ${cueSlot}
          <span class="pg-walk hidden" title="走台用时"></span>
        </div>
        ${seekSlot}
        <span class="${noteCls}" title="${esc(noteShow)}">${esc(noteShow)}</span>
      </div>
    </div>`;
  }

  return `
  <div class="pg-item ${state}" data-id="${it.id}">
    <span class="pg-num" title="双击改顺序">${i + 1}</span>
    <span class="pg-type-badge" style="background:${meta.color}22;color:${meta.color};border-color:${meta.color}55">${meta.label}</span>
    <div class="pg-main">
      <span class="pg-name" title="${esc(it.path || displayName)}">${esc(displayName)}</span>
      <span class="${noteCls}" title="${esc(noteShow)}">${esc(noteShow)}</span>
      ${seekSlot}
    </div>
    ${cueSlot}
    ${remainSlot}
    <span class="pg-walk hidden" title="走台用时"></span>
    <span class="pg-page mono">${esc(pageBadge)}</span>
    <div class="pg-toolbar inline">
      <button type="button" data-op="play" title="播放">▶</button>
      ${editBtn ? `<button type="button" data-op="edit" title="编辑本页内容">改</button>` : ''}
      <button type="button" data-op="cue" title="设定开播时间">⏱</button>
      <button type="button" data-op="note" title="编辑备注">备</button>
      ${replaceBtn}
      <button type="button" data-op="up" title="上移">↑</button>
      <button type="button" data-op="down" title="下移">↓</button>
      <button type="button" data-op="del" class="danger" title="移除">✕</button>
    </div>
  </div>`;
}

/** 只改序号与 active/done 状态（复用行在重排后调用） */
function patchRowPosition(row, it, i, aidx) {
  row.classList.toggle('active', it.id === activeItemId);
  row.classList.toggle('done', aidx >= 0 && i < aidx);
  row.classList.toggle('is-selected', selectedIds.has(it.id));
  const numEl = row.querySelector('.pg-corner-num, .pg-num');
  if (numEl && numEl.textContent !== String(i + 1)) numEl.textContent = String(i + 1);
}

/** 清理本地缓存路径里的 16 位哈希前缀，让目录名更干净直观 */
function cleanOutlineTitle(raw) {
  const s = String(raw || '').trim();
  if (!s) return '未命名';
  return s.replace(/^[0-9a-f]{12,24}_/i, '').trim() || s;
}

/**
 * 把节目单扁平条目按「连续同来源」聚合成左侧节目目录：
 * - 连续同 path 的 PPT/PDF 页 → 合并为 1 条（显示文稿名 + N页）
 * - 连续同 songId 的歌词段 → 合并为 1 条（显示歌名 + N段）
 * - 音频 / 视频 / 图片 / 圣经 / 空白页 → 独立 1 条
 */
function buildProgramOutline(items) {
  const groups = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    let groupKey = null;
    if ((it.type === 'ppt' || it.type === 'pdf') && it.path) {
      groupKey = `${it.type}:${it.path}`;
    } else if (it.type === 'lyrics' && it.songId) {
      groupKey = `lyrics:${it.songId}`;
    }

    const prev = groups[groups.length - 1];
    if (groupKey && prev && prev.groupKey === groupKey) {
      prev.end = i + 1;
      prev.count += 1;
      prev.ids.push(it.id);
      if (it.id === activeItemId) prev.active = true;
      continue;
    }

    let icon = '•';
    let typeCls = '';
    let title = '';
    if (it.type === 'ppt') {
      icon = 'P';
      typeCls = 't-ppt';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PPT');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'pdf') {
      icon = 'PDF';
      typeCls = 't-pdf';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PDF');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'lyrics') {
      icon = '词';
      typeCls = 't-lyrics';
      const rawName = String(it.name || '歌词').replace(/\s*·\s*(歌名|歌名页|T\s*封面|T\s*歌名页|第\d+段|V\d*\s*主歌|C\d*\s*副歌|经文\d*).*$/i, '');
      title = cleanOutlineTitle(rawName || it.name || '歌词');
    } else if (it.type === 'video') {
      icon = '▶';
      typeCls = 't-video';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '视频'));
    } else if (it.type === 'audio') {
      icon = '♪';
      typeCls = 't-audio';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '音乐'));
    } else if (it.type === 'image') {
      icon = '图';
      typeCls = 't-image';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '图片'));
    } else if (it.type === 'bible') {
      icon = '经';
      typeCls = 't-bible';
      title = String(it.name || it.ref || '经文').trim();
    } else {
      icon = '页';
      typeCls = 't-blank';
      title = String(it.name || '空白页').trim();
    }

    groups.push({
      groupKey,
      type: it.type,
      start: i,
      end: i + 1,
      count: 1,
      ids: [it.id],
      active: it.id === activeItemId,
      icon,
      typeCls,
      title,
    });
  }
  return groups;
}

function moveOutlineGroup(fromIdx, toIdx, placeAfter = false) {
  const ev = curEvent();
  if (!ev || !Array.isArray(ev.items)) return;
  const groups = buildProgramOutline(ev.items);
  if (fromIdx < 0 || fromIdx >= groups.length || toIdx < 0 || toIdx >= groups.length || fromIdx === toIdx) return;

  const snap = ev.items.slice();
  const moved = groups[fromIdx];
  const nextGroups = groups.slice();
  const [g] = nextGroups.splice(fromIdx, 1);
  let targetPos = nextGroups.findIndex((x) => x.start === groups[toIdx].start && x.end === groups[toIdx].end);
  if (targetPos < 0) return;
  if (placeAfter) targetPos += 1;
  nextGroups.splice(targetPos, 0, g);

  const reordered = [];
  for (const grp of nextGroups) {
    reordered.push(...ev.items.slice(grp.start, grp.end));
  }
  if (reordered.length === snap.length && reordered.every((it, idx) => it.id === snap[idx].id)) return;
  ev.items = reordered;
  save();
  renderItems();
  updateNowBar();
  pushUndo(`调整「${moved.title}」顺序`, () => {
    const cur = curEvent();
    if (!cur) return;
    cur.items = snap;
    save();
    renderItems();
    updateNowBar();
  });
}

function removeOutlineGroup(groupIdx) {
  const ev = curEvent();
  if (!ev || !Array.isArray(ev.items)) return;
  const groups = buildProgramOutline(ev.items);
  const g = groups[groupIdx];
  if (!g) return;
  const snap = ev.items.slice();
  const idSet = new Set(g.ids);
  ev.items = ev.items.filter((it) => !idSet.has(it.id));
  if (idSet.has(activeItemId)) activeItemId = null;
  save();
  renderEvents();
  renderItems();
  updateNowBar();
  pushUndo(`移除「${g.title}」（${g.count} 项）`, () => {
    const cur = curEvent();
    if (!cur) return;
    cur.items = snap;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
  });
  toast(`已移除「${g.title}」（共 ${g.count} 项）`);
}

async function transferOutlineGroup(groupIdx, { copy = false } = {}) {
  const srcEv = curEvent();
  if (!srcEv || !Array.isArray(srcEv.items)) return;
  const groups = buildProgramOutline(srcEv.items);
  const g = groups[groupIdx];
  if (!g) return;
  const verb = copy ? '复制' : '移动';
  const dstEv = await pickTargetProgramEvent({
    title: `${verb}「${g.title}」到哪个节目单？`,
    excludeId: srcEv.id,
    alwaysPrompt: true,
  });
  if (!dstEv || dstEv.id === srcEv.id) return;

  const srcSnap = srcEv.items.slice();
  const dstSnap = Array.isArray(dstEv.items) ? dstEv.items.slice() : [];
  const idSet = new Set(g.ids);
  const moving = srcEv.items.filter((it) => idSet.has(it.id));
  if (!moving.length) return;
  const payload = moving.map((it) => ({ ...it, id: copy ? genId() : it.id }));

  if (!Array.isArray(dstEv.items)) dstEv.items = [];
  dstEv.items.push(...payload);
  if (!copy) {
    srcEv.items = srcEv.items.filter((it) => !idSet.has(it.id));
    if (idSet.has(activeItemId)) activeItemId = null;
  }
  save();
  renderEvents();
  renderItems();
  updateNowBar();

  const srcId = srcEv.id;
  const dstId = dstEv.id;
  pushUndo(`${verb}「${g.title}」到「${dstEv.name || '节目单'}」`, () => {
    const s = events.find((x) => x.id === srcId);
    const d = events.find((x) => x.id === dstId);
    if (s) s.items = srcSnap;
    if (d) d.items = dstSnap;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
  });
  toast(`已将「${g.title}」（共 ${payload.length} 项）${verb}到「${dstEv.name || '节目单'}」`);
}

function jumpToOutlineGroup(g, playFirst = false) {
  if (!g?.ids?.length) return;
  const firstId = g.ids[0];
  if (playFirst) {
    const ev = curEvent();
    const it = ev?.items?.find((x) => x.id === firstId);
    if (it) activate(it);
  }
  const card = $('pg-items')?.querySelector(`.pg-item[data-id="${CSS.escape(firstId)}"]`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('pg-item-jump-flash');
    void card.offsetWidth;
    card.classList.add('pg-item-jump-flash');
    setTimeout(() => card.classList.remove('pg-item-jump-flash'), 900);
  }
}

let outlineSuppressClick = false;

function renderProgramOutline(ev) {
  const box = $('pg-outline');
  const countEl = $('pg-outline-count');
  if (!box) return;
  const items = Array.isArray(ev?.items) ? ev.items : [];
  const groups = buildProgramOutline(items);
  if (countEl) countEl.textContent = `${groups.length} 组`;
  if (!groups.length) {
    box.innerHTML = '<div class="empty-tip" style="font-size:11.5px;padding:12px 6px">导入 PPT / PDF / 歌词 / 音视频后，这里会显示完整目录，支持按住上下拖动调序或右键管理</div>';
    return;
  }

  box.innerHTML = groups.map((g, gi) => {
    const badge = g.type === 'ppt' || g.type === 'pdf'
      ? `${g.count}页`
      : g.type === 'lyrics'
        ? (g.count > 1 ? `${g.count}段` : '词')
        : '';
    return `
      <div class="pg-outline-row ${g.active ? 'is-active' : ''}" data-gi="${gi}" title="${esc(g.title)}${badge ? `（${badge}）` : ''}&#10;单击定位 · 双击播第一页 · 按住上下拖动调序 · 右键删除或移到别的节目单">
        <span class="pg-outline-grip" aria-hidden="true">⋮⋮</span>
        <span class="pg-outline-ic ${g.typeCls}">${esc(g.icon)}</span>
        <span class="pg-outline-name">${esc(g.title)}</span>
        ${badge ? `<span class="pg-outline-badge">${esc(badge)}</span>` : ''}
      </div>`;
  }).join('');

  const rows = [...box.querySelectorAll('.pg-outline-row')];
  rows.forEach((row) => {
    const gi = +row.dataset.gi;
    row.addEventListener('click', () => {
      if (outlineSuppressClick) { outlineSuppressClick = false; return; }
      jumpToOutlineGroup(groups[gi], false);
    });
    row.addEventListener('dblclick', () => {
      jumpToOutlineGroup(groups[gi], true);
    });
    row.addEventListener('contextmenu', (e) => {
      const g = groups[gi];
      if (!g) return;
      const firstItem = ev?.items?.[g.start];
      const canReplaceDoc = (g.type === 'ppt' || g.type === 'pdf') && firstItem?.path;
      const menu = [
        { label: '定位到第一页', action: () => jumpToOutlineGroup(g, false) },
        { label: '立即播放第一页', action: () => jumpToOutlineGroup(g, true) },
        { sep: true },
        { label: '上移整组', disabled: gi === 0, action: () => moveOutlineGroup(gi, gi - 1, false) },
        { label: '下移整组', disabled: gi >= groups.length - 1, action: () => moveOutlineGroup(gi, gi + 1, true) },
        { label: '移到最前面', disabled: gi === 0, action: () => moveOutlineGroup(gi, 0, false) },
        { label: '移到最后面', disabled: gi >= groups.length - 1, action: () => moveOutlineGroup(gi, groups.length - 1, true) },
        { sep: true },
        { label: '移动到其他节目单…', action: () => transferOutlineGroup(gi, { copy: false }) },
        { label: '复制到其他节目单…', action: () => transferOutlineGroup(gi, { copy: true }) },
      ];
      if (canReplaceDoc) {
        menu.push({ sep: true });
        menu.push({
          label: '替换 PPT/PDF 文件（同步更新节目单）…',
          action: () => document.dispatchEvent(new CustomEvent('sp:request-replace-doc', { detail: { oldPath: firstItem.path } })),
        });
      }
      menu.push({ sep: true });
      menu.push({ label: `删除整组（共 ${g.count} 项）`, danger: true, action: () => removeOutlineGroup(gi) });
      showCtxMenu(e, menu);
    });

    // 使用 Pointer Events 实现零冲突拖拽排序（绕开 WebView2 原生文件拖拽拦截）
    row.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || groups.length < 2) return;
      const startY = e.clientY;
      const startX = e.clientX;
      let dragging = false;
      let ghost = null;
      let targetIdx = -1;
      let placeAfter = false;

      const clearIndicators = () => {
        rows.forEach((n) => n.classList.remove('drop-before', 'drop-after'));
      };

      const onMove = (evMove) => {
        const dy = evMove.clientY - startY;
        const dx = evMove.clientX - startX;
        if (!dragging) {
          if (Math.hypot(dx, dy) < 5) return;
          dragging = true;
          row.classList.add('is-dragging');
          document.body.classList.add('pg-outline-dragging');
          ghost = document.createElement('div');
          ghost.className = 'pg-outline-ghost';
          ghost.textContent = `${groups[gi].icon} ${groups[gi].title}`;
          document.body.appendChild(ghost);
        }
        if (ghost) {
          ghost.style.left = `${evMove.clientX + 12}px`;
          ghost.style.top = `${evMove.clientY - 14}px`;
        }
        clearIndicators();
        targetIdx = -1;
        for (let idx = 0; idx < rows.length; idx += 1) {
          const r = rows[idx].getBoundingClientRect();
          if (evMove.clientY >= r.top && evMove.clientY <= r.bottom) {
            targetIdx = idx;
            placeAfter = (evMove.clientY - r.top) > r.height / 2;
            break;
          }
        }
        if (targetIdx < 0 && rows.length) {
          const firstR = rows[0].getBoundingClientRect();
          const lastR = rows[rows.length - 1].getBoundingClientRect();
          if (evMove.clientY < firstR.top) { targetIdx = 0; placeAfter = false; }
          else if (evMove.clientY > lastR.bottom) { targetIdx = rows.length - 1; placeAfter = true; }
        }
        if (targetIdx >= 0 && targetIdx !== gi) {
          rows[targetIdx].classList.toggle('drop-before', !placeAfter);
          rows[targetIdx].classList.toggle('drop-after', placeAfter);
        }
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        row.classList.remove('is-dragging');
        document.body.classList.remove('pg-outline-dragging');
        clearIndicators();
        if (ghost) { ghost.remove(); ghost = null; }
      };

      const onUp = () => {
        const didDrag = dragging;
        const tIdx = targetIdx;
        const pAfter = placeAfter;
        cleanup();
        if (didDrag) {
          outlineSuppressClick = true;
          setTimeout(() => { outlineSuppressClick = false; }, 120);
          if (tIdx >= 0 && tIdx !== gi) moveOutlineGroup(gi, tIdx, pAfter);
        }
      };

      const onCancel = () => cleanup();

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onCancel, true);
    });
  });
}

function renderItems(opts = {}) {
  syncEventPrefs();
  if (splitAvMode) renderBgAudioDock();
  const ev = curEvent();
  renderProgramOutline(ev);
  const box = $('pg-items');
  if (!box) return;
  const items = Array.isArray(ev?.items) ? ev.items : [];
  box.classList.remove('view-list', 'view-grid', 'view-small', 'view-large');
  box.classList.add(`view-${viewMode}`);
  applyCardZoom();
  syncViewToggle();
  if (!ev || !items.length) {
    cancelThumbs();
    box.innerHTML = `<div class="empty-tip big">
      按演出时间顺序添加节目<br/>
      <span style="font-size:13px;opacity:.8">混排导入 · 或直接把音乐/图片/视频/PPT/PDF 拖进这里</span>
    </div>`;
    syncPlayGoBtn();
    return;
  }
  if (opts.soft !== false && trySoftRefreshItems()) {
    applyProgramFilter();
    return;
  }

  const aidx = activeIndex();
  const isGrid = viewMode === 'grid';
  try {
    // 按 id 复用内容未变的行：增删/排序时不再整表重建，已出的缩略图保留
    const existing = new Map();
    box.querySelectorAll(':scope > .pg-item').forEach((r) => existing.set(r.dataset.id, r));
    const tpl = document.createElement('template');
    const nodes = items.map((it, i) => {
      const sig = itemRowHtml(it, 0, '', isGrid);
      const old = existing.get(it.id);
      if (old && old.dataset.sig === sig) return old;
      const state = it.id === activeItemId ? 'active' : (aidx >= 0 && i < aidx ? 'done' : '');
      tpl.innerHTML = itemRowHtml(it, i, state, isGrid).trim();
      const node = tpl.content.firstElementChild;
      node.dataset.sig = sig;
      return node;
    });
    box.replaceChildren(...nodes);
    items.forEach((it, i) => patchRowPosition(nodes[i], it, i, aidx));
  } catch (err) {
    console.error('renderItems failed', err);
    toast(`列表渲染异常：${err}`, 5000);
    // 保底列表，避免整页空白
    box.classList.remove('view-grid');
    box.classList.add('view-list');
    box.innerHTML = items.map((it, i) => `
      <div class="pg-item" data-id="${it.id}">
        <span class="pg-num">${i + 1}</span>
        <div class="pg-main"><span class="pg-name">${esc(it.name || it.path || '未命名')}</span></div>
      </div>`).join('');
  }
  syncItemRemain();
  syncCueCountdowns();
  syncPlayGoBtn();
  syncSelectionUi();
  applyProgramFilter();
  if (isGrid && viewMode === 'grid') queueThumbs();
}

/** 缩略图流水线是启动后最重的活（PPT/PDF 解析 + 渲染）：推迟到浏览器空闲，
 * 先把界面交还给用户；连续重渲染时挂起的排程作废 */
let thumbsIdleId = 0;
function queueThumbs() {
  if (thumbsIdleId) {
    if (typeof requestIdleCallback === 'function') cancelIdleCallback(thumbsIdleId);
    else clearTimeout(thumbsIdleId);
    thumbsIdleId = 0;
  }
  const run = () => {
    thumbsIdleId = 0;
    if (viewMode === 'grid') fillItemThumbs();
  };
  thumbsIdleId = typeof requestIdleCallback === 'function'
    ? requestIdleCallback(run, { timeout: 2000 })
    : setTimeout(run, 300);
}
