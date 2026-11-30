// 节目单 = 一场演出的时间轴（按顺序混排：音频/视频/图片/PPT页/PDF页，逐条播放）

import {
  pickFiles, esc, fileName, fileExt, lsGet, lsSet, toast, convertFileSrc, listen, lsApproxBytes,
  invoke, AUDIO_EXT, VIDEO_EXT, IMAGE_EXT, PPT_EXT, PDF_EXT, detectMediaType,
} from './util.js';
import {
  pushToOutput, claimOutputSeq, isOutputFrozen, getLiveVideoProgress, sendVideoControl,
} from './output-main.js';
import {
  playByPath as audioPlay,
  getAudioSnapshot,
  seekAudio,
  cycleLoopMode,
  getLoopModeLabel,
  toggleAudio,
  stopAudio,
} from './audio.js';
import { getMediaNote } from './media-library.js';
import { playByPath as videoPlay } from './video.js';
import { getPageCount as pptPages, playPage as pptPlayPage } from './ppt.js';
import { getPageCount as pdfPages, playPage as pdfPlayPage } from './pdf.js';
import { blankToOutputPayload } from './blank-page.js';
import { bibleToOutputPayload } from './bible-page.js';
import {
  LS_BODIES, bodyStore, normalizeItem, normalizeEvents, countItems,
} from './program-store.js';
import { bindBlankHost, hideBlankPanels, initBlankPanels } from './program-blank.js';
import { bindBibleHost, initBiblePanel } from './program-bible.js';
import { bindThumbsHost, cancelThumbs, fillItemThumbs } from './program-thumbs.js';
import {
  bindCueHost, editItemCue, syncCueCountdowns, tickCueAutoPlay,
} from './program-cue.js';
import {
  bindLobbyHost, tickLobbyAutoStart, defaultLobby, ensureLobby, fillLobbyForm, readLobbyForm,
  syncLobbyRemain, pushLobbyPage,
} from './program-lobby.js';
import { exportEvent, importEvent } from './program-io.js';
import { playLyricsItem } from './lyrics-show.js';
import { pushUndo } from './undo.js';
import { ensureLocalMedia } from './media-vault.js';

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

function initAudioFloat() {
  $('audio-float-toggle')?.addEventListener('click', () => {
    toggleAudio();
    syncAudioFloat();
  });
  $('audio-float-stop')?.addEventListener('click', async () => {
    await stopAudio();
    syncAudioFloat();
    syncAudioBar(true);
    syncPlayGoBtn();
    toast('已停止背景音乐');
  });
}

/** 音乐叠播其它节目时显示漂浮条（播放/暂停都保留，方便继续或关闭） */
function syncAudioFloat() {
  const dock = $('audio-float');
  if (!dock) return;
  const snap = getAudioSnapshot();
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const onThisAudio = item?.type === 'audio' && snap.path && item.path === snap.path;
  // 有曲目且（在播 / 已开播过）且当前焦点不是这首歌 → 显示
  const live = !!(snap.path && (snap.playing || snap.pos > 0.2));
  const show = live && !onThisAudio;
  dock.classList.toggle('hidden', !show);
  if (!show) return;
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

function fmtClock(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function initProgram() {
  // 拆出的子模块需要回调本模块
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

  // 节目单叠播的音乐播完：按完整走台进下一条（不跳过中间 PPT/图片等）
  document.addEventListener('sp:program-audio-ended', () => {
    const ev = curEvent();
    if (!ev?.items?.length) return;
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

  // 供音频等模块改节目（避免它们直接读旧 LS 覆盖整场演出）
  document.addEventListener('sp:program-mutate', (e) => {
    const detail = e.detail || {};
    const ev = curEvent();
    if (!ev) {
      detail.ok = false;
      toast('请先在「节目单」新建一个活动');
      return;
    }
    try {
      if (typeof detail.fn === 'function') detail.fn(ev);
      save();
      detail.ok = true;
    } catch (err) {
      detail.ok = false;
      toast(`更新节目失败：${err}`, 5000);
    }
  });

  // 各模块「右键 → 加入节目单」：detail.paths / detail.type，完成后写 detail.count
  document.addEventListener('sp:add-to-program', (e) => {
    const detail = e.detail || {};
    detail.promise = addFilesToProgram(detail.paths || [], detail.type || null)
      .then((n) => { detail.count = n; detail.ok = true; return n; })
      .catch((err) => { detail.ok = false; detail.error = err; throw err; });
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
    for (const it of curEvent()?.items || []) {
      delete it._startedAt;
      delete it._walkSec;
    }
    syncWalkTimes();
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

  $('pg-audio-loop')?.addEventListener('click', () => {
    cycleLoopMode();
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
    ensureLobby(ev).bgImage = files[0];
    fillLobbyForm();
    readLobbyForm(true);
    toast('已设置开场背景图');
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

  $('pg-delete').addEventListener('click', () => {
    if (events.length <= 1) {
      curEvent().items = [];
      activeItemId = null;
      save();
      renderItems();
      updateNowBar();
      syncAudioBar();
      toast('至少保留一场演出，已清空节目内容');
      return;
    }
    events = events.filter((e) => e.id !== currentId);
    currentId = events[0].id;
    activeItemId = null;
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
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
    const showLoop = item.type === 'audio';
    loopBtn.classList.toggle('hidden', !showLoop);
    if (showLoop) {
      const snap = getAudioSnapshot();
      if (forceLabel || loopBtn.dataset.mode !== snap.loopMode) {
        loopBtn.textContent = getLoopModeLabel();
        loopBtn.dataset.mode = snap.loopMode;
      }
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

/** 当前视频卡片缩略图改为静音跟播预览（拖进度时也能看见画面） */
function syncCardLivePreview(force = false) {
  if (viewMode !== 'grid') {
    document.querySelectorAll('video.pg-thumb-live').forEach(teardownThumbLive);
    return;
  }
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const live = item?.type === 'video' ? getLiveVideoProgress() : null;
  const wantPath = (live && live.path === item.path) ? item.path : '';

  document.querySelectorAll('.pg-item.card').forEach((card) => {
    const thumb = card.querySelector('.pg-thumb');
    if (!thumb) return;
    const id = card.dataset.id;
    const v = thumb.querySelector('video.pg-thumb-live');
    const active = wantPath && id === item.id;
    if (!active) {
      if (v) teardownThumbLive(v);
      return;
    }
    ensureThumbLive(thumb, wantPath, live, force || seekingMedia);
  });
}

function teardownThumbLive(v) {
  try {
    v.pause();
    v.removeAttribute('src');
    v.load();
  } catch { /* ignore */ }
  v.remove();
}

function setThumbLiveSrc(v, path) {
  invoke('media_url', { path })
    .then((u) => {
      if (v.dataset.path !== path) return;
      if (v.src !== u) v.src = u;
    })
    .catch(() => {
      if (v.dataset.path !== path) return;
      try { v.src = convertFileSrc(path); } catch { /* ignore */ }
    });
}

function ensureThumbLive(thumb, path, live, forceSeek = false) {
  let v = thumb.querySelector('video.pg-thumb-live');
  if (!v) {
    v = document.createElement('video');
    v.className = 'pg-thumb-live';
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.dataset.path = path;
    thumb.appendChild(v);
    setThumbLiveSrc(v, path);
  } else if (v.dataset.path !== path) {
    v.dataset.path = path;
    setThumbLiveSrc(v, path);
  }
  if (!live) return;
  const t = seekingMedia ? scrubTargetSec : (live.t || 0);
  try {
    const drift = Math.abs((v.currentTime || 0) - t);
    if (v.readyState >= 1 && (forceSeek ? drift > 0.08 : drift > 0.45)) {
      v.currentTime = t;
    }
  } catch { /* ignore */ }
  // 拖进度时暂停跟播解码，只 seek 看帧，更跟手
  if (seekingMedia || !live.playing) {
    if (!v.paused) v.pause();
  } else if (v.paused) {
    v.play().catch(() => {});
  }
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

function editItemNote(item) {
  if (!item) return;
  const cur = item.note || '';
  const v = window.prompt('节目备注（如：第 2:30 切入 / 说完「欢迎」后起）', cur);
  if (v === null) return;
  item.note = v.trim();
  save({ soft: true });
  renderItems({ soft: true });
  updateNowBar();
  toast(item.note ? '备注已保存' : '已清除备注');
}

/** 双击序号：把本条快速移到指定位置（1-based） */
function editItemOrder(item) {
  const ev = curEvent();
  if (!ev?.items?.length || !item) return;
  const from = ev.items.findIndex((i) => i.id === item.id);
  if (from < 0) return;
  const total = ev.items.length;
  const v = window.prompt(
    `改播放顺序\n当前第 ${from + 1} 条 / 共 ${total} 条\n输入要移到的位置（1–${total}）`,
    String(from + 1),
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

function moveSelectedItems() {
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const picked = selectedItemsInOrder();
  if (!picked.length) {
    toast('请先点选要移动的节目');
    return;
  }
  const total = ev.items.length;
  const v = window.prompt(
    `批量移动 ${picked.length} 条\n输入目标位置（1–${total}，将插入到该位置）`,
    '1',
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

function deleteSelectedItems() {
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const picked = selectedItemsInOrder();
  if (!picked.length) {
    toast('请先点选要删除的节目');
    return;
  }
  if (!window.confirm(`确定删除所选 ${picked.length} 条节目？`)) return;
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

function clearAllItems() {
  const ev = curEvent();
  if (!ev?.items?.length) {
    toast('本场没有节目');
    return;
  }
  const n = ev.items.length;
  if (!window.confirm(`清空本场全部 ${n} 条节目？\n（活动结束后常用；可用撤销找回）`)) return;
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
  const v = window.prompt(
    `本次将加入约 ${addCount || '?'} 条\n插入位置：1=最前，${len + 1}=末尾\n输入要插入的位置序号`,
    def,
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
  const setActive = (on) => {
    if (!on) dragDepth = 0;
    panel.classList.toggle('pg-drop-active', on);
    box.classList.toggle('pg-drop-active', on);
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
    if (document.querySelector('.tab.active')?.dataset.module === 'program') setActive(true);
  }).catch(() => {});
  listen('tauri://drag-leave', () => clearDropStyle()).catch(() => {});
  listen('tauri://drag-over', () => {
    if (document.querySelector('.tab.active')?.dataset.module === 'program') setActive(true);
  }).catch(() => {});
}

/**
 * 把本地文件加入当前节目单（音频会带上曲库设置；PPT/PDF 按页展开）。
 * 供各模块「右键 → 加入节目单」和节目单拖放共用。
 * @returns {Promise<number>} 实际加入的条目数
 */
export async function addFilesToProgram(paths, forcedType = null) {
  const ev = curEvent();
  if (!ev) {
    toast('请先在「节目单」新建一个活动');
    return 0;
  }
  const list = (paths || []).filter(Boolean);
  if (!list.length) return 0;
  toast(list.some((p) => (forcedType || detectMediaType(p)) === 'ppt' || (forcedType || detectMediaType(p)) === 'pdf')
    ? '正在复制并按页展开加入节目单…'
    : '正在复制到应用库并加入节目单…');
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
  renderItems();
  updateNowBar();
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

async function activate(item) {
  if (!item) return false;
  walkStart(item);
  const seq = claimOutputSeq();
  activateSeq = seq;
  activeItemId = item.id;
  paintActiveState();
  updateNowBar();
  syncAudioBar(true);
  syncAudioFloat();
  syncPlayGoBtn();
  syncItemRemain();
  scrollActiveIntoView();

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
    if (seq !== activateSeq) return false;
    // 冻结时预览已更新但扩展屏未换——对 cue 视为未完成
    if (isOutputFrozen()) return true;
    return true;
  } catch (err) {
    if (seq === activateSeq) toast('播放失败：' + err);
    return false;
  } finally {
    if (seq === activateSeq) {
      syncAudioBar(true);
      syncAudioFloat();
    }
  }
}

/** 播放当前条；若还没选则播第一条。音乐正在播时改为暂停/继续 */
export function programGo() {
  const ev = curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  let idx = activeIndex();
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

function syncPlayGoBtn() {
  const go = $('pg-go');
  if (!go) return;
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const snap = getAudioSnapshot();
  const live = item?.type === 'audio' && snap.path === item.path && snap.playing;
  go.textContent = live ? '⏸' : '▶';
  go.title = live ? '暂停（G / 空格）；连按 G 两次重新播放' : '播放当前（G）；连按两次重新播放';
  go.classList.toggle('is-pause', live);
}

/** 列表行上的「还剩多久播完」LED 倒计时（音频 + 视频，视频跟输出进度时钟） */
function syncItemRemain() {
  const item = curEvent()?.items.find((i) => i.id === activeItemId);
  const snap = getAudioSnapshot();
  const vLive = getLiveVideoProgress();
  document.querySelectorAll('.pg-remain').forEach((el) => {
    const row = el.closest('.pg-item');
    const id = row?.dataset.id;
    let remainSec = -1;
    let playing = false;

    if (item?.type === 'audio' && id === item.id && snap.path === item.path && snap.duration > 0) {
      remainSec = Math.floor(Math.max(0, snap.duration - snap.pos));
      playing = !!snap.playing;
    } else if (
      item?.type === 'video'
      && id === item.id
      && vLive
      && vLive.path === item.path
      && vLive.d > 0
    ) {
      remainSec = Math.floor(Math.max(0, vLive.d - vLive.t));
      playing = !!vLive.playing;
    }

    if (remainSec < 0) {
      if (el.classList.contains('hidden') && !el.dataset.sec) return;
      el.classList.add('hidden');
      el.classList.remove('is-live', 'is-urgent', 'is-paused');
      el.dataset.sec = '';
      return;
    }
    const m = Math.floor(remainSec / 60);
    const s = remainSec % 60;
    el.classList.remove('hidden');
    el.classList.toggle('is-live', playing);
    el.classList.toggle('is-paused', !playing);
    el.classList.toggle('is-urgent', playing && remainSec <= 30);
    if (el.dataset.sec === String(remainSec) && el.querySelector('.pg-r-num')) return;
    el.dataset.sec = String(remainSec);
    el.innerHTML = `<span class="pg-r-label">剩余</span><span class="pg-r-num">${m}</span><span class="pg-r-colon">:</span><span class="pg-r-num">${String(s).padStart(2, '0')}</span>`;
  });
}

// ───────── 走台计时 ─────────
let walkSaveTimer = 0;
/** 走台计时：进 activate 时给上一条落账、本条起表。
 *  `_walkSec/_startedAt` 下划线前缀 = 本地保留、导出节目单时自动剔除（cleanItem 规则）。
 *  同一条重播（G 连按）只重起表不落账，避免把重播时间累进上一轮 */
function walkStart(item) {
  const ev = curEvent();
  if (!ev) return;
  const now = Date.now();
  const prev = ev.items.find((i) => i.id === activeItemId && i.id !== item.id);
  if (prev?._startedAt) {
    prev._walkSec = Math.round(((now - prev._startedAt) / 1000) * 10) / 10;
    prev._startedAt = null;
  }
  item._startedAt = now;
  clearTimeout(walkSaveTimer);
  walkSaveTimer = setTimeout(() => save({ soft: true }), 1200);
  syncWalkTimes();
}

function walkSecText(sec) {
  const s = Math.max(0, Math.round(sec));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

/** 行上的「⏱ 用时」：当前条实时走秒、已走完的显示落账值；值变化才写 DOM */
function syncWalkTimes() {
  const ev = curEvent();
  if (!ev) return;
  document.querySelectorAll('.pg-walk').forEach((el) => {
    const row = el.closest('.pg-item');
    const it = ev.items.find((i) => i.id === row?.dataset.id);
    const running = it?._startedAt ? (Date.now() - it._startedAt) / 1000 : null;
    const sec = running != null ? running : (Number(it?._walkSec) || 0);
    const show = running != null || sec > 0;
    const text = show ? `⏱ ${walkSecText(sec)}` : '';
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('hidden', !show);
  });
}

/** 上一条 / 下一条并立即播放（演出走台核心） */
export function programStep(delta) {
  const ev = curEvent();
  if (!ev?.items.length) {
    toast('请先添加节目内容');
    return false;
  }
  let idx = activeIndex();
  if (idx < 0) idx = delta > 0 ? -1 : 0;
  const next = idx + delta;
  if (next < 0 || next >= ev.items.length) {
    return false;
  }
  activate(ev.items[next]);
  return true;
}

export function programHasItems() {
  return !!curEvent()?.items?.length;
}

export function programActiveType() {
  const ev = curEvent();
  const item = ev?.items.find((i) => i.id === activeItemId);
  return item?.type || null;
}

function updateNowBar() {
  const now = $('pg-now');
  const ev = curEvent();
  if (!now) return;
  if (!ev?.items.length) {
    now.innerHTML = '<span class="pg-now-empty">还没有节目 · 用「混排导入」按演出顺序一次加齐</span>';
    return;
  }
  const idx = activeIndex();
  const total = ev.items.length;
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
  box.innerHTML = events.map((e) => `
    <div class="file-item ${e.id === currentId ? 'active' : ''}" data-id="${e.id}">
      <span class="fi-icon">📅</span>
      <span class="fi-name" title="${esc(e.name)}">${esc(e.name)}</span>
      <span class="fi-badge">${(e.items || []).length}项</span>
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
    const noteShow = noteText || '无备注';

    const numEl = row.querySelector('.pg-corner-num, .pg-num');
    if (numEl && numEl.textContent !== String(i + 1)) numEl.textContent = String(i + 1);

    const nameEl = row.querySelector('.pg-name');
    if (nameEl) {
      const short = isGrid && displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
      if (nameEl.textContent !== short) nameEl.textContent = short;
      nameEl.title = isGrid
        ? `${displayName}${noteText ? ' · ' + noteText : ''}`
        : (it.path || displayName);
    }

    const noteEl = row.querySelector('.pg-note');
    if (noteEl) {
      noteEl.textContent = noteShow;
      noteEl.title = noteShow;
      noteEl.classList.toggle('has-text', !!noteText);
      noteEl.classList.toggle('is-empty', !noteText);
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
  if (it.type === 'lyrics') return '↑↓ 换行 · C 副歌';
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
  const noteCls = noteText ? 'pg-note has-text' : 'pg-note is-empty';
  const noteShow = noteText || '无备注';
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

  if (isGrid) {
    const shortName = displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
    // 倒计时/定时放在标题区，避免被缩略图悬停条挡住
    return `
    <div class="pg-item card ${state}" data-id="${it.id}" title="${esc(displayName)}${noteText ? ' · ' + esc(noteText) : ''}">
      <div class="pg-thumb" data-thumb-for="${it.id}">
        <span class="pg-thumb-ph">${meta.icon || '▪'}</span>
        <span class="pg-corner-num" title="双击改顺序">${i + 1}</span>
        <span class="pg-corner-tag" style="color:${meta.color}">${meta.label}${pageBadge ? ' · ' + esc(pageBadge) : ''}</span>
        <span class="pg-check" title="多选"></span>
        <div class="pg-hover-bar">
          <button type="button" data-op="play" class="primary" title="播放">▶ 播放</button>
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
      <span class="pg-name" title="${esc(it.path)}">${esc(displayName)}</span>
      <span class="${noteCls}">${esc(noteShow || '无备注')}</span>
      ${seekSlot}
    </div>
    ${cueSlot}
    ${remainSlot}
    <span class="pg-walk hidden" title="走台用时"></span>
    <span class="pg-page mono">${esc(pageBadge)}</span>
    <div class="pg-toolbar inline">
      <button type="button" data-op="play" title="播放">▶</button>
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

function renderItems(opts = {}) {
  const ev = curEvent();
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
  if (opts.soft !== false && trySoftRefreshItems()) return;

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
