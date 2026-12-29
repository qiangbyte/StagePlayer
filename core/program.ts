import {bindCountdownHost} from './program-countdown.js';
import {watchProgramFolder,type QuickFile} from './program-folder-watch.js';
import {openFolderCreator} from './program-folder.js';
import {skipped as isSkipped} from './program-skip.js';
import {initShowDesk} from './show-desk.js';
import {openTemplates} from './program-planning.js';
import {archiveDocument,backupBeforeReplacement} from './show-records.js';
import { getActiveModule } from './workspace.js';
import type {ProgramItem as Item, ProgramEvent as Show, StoredEvent} from './program-store.js';
import type {LibrarySong} from './lyrics-show.js';
import type {Progress} from './import-progress.js';
import {replaceDocumentPages} from './program-document.js';
import {reviewReplacement, type ReviewRequest} from './program-document-review.js';
import type {PagePlan} from './program-document.js';
import type {Match} from './program-relink.js';

type Id = Item['id'] | null;
type Media = NonNullable<ReturnType<typeof detectMediaType>>;
type Group = {title: string; count: number; ids: Id[]; start: number; end: number};
export type InsertResult =
  | {ok: false; reason: 'no-event' | 'empty'}
  | {ok: false; reason: 'cache'; inMemory: true}
  | {ok: true; items: Item[]; eventName: string; index: number};
type Soft = {soft?: boolean};
type Control<K> = K extends 'pg-insert-at' ? HTMLSelectElement :
  K extends 'pg-audio-seek' | 'pg-zoom' | 'pg-rename-input' | 'audio-auto-push' ? HTMLInputElement :
  K extends 'pg-select-all' ? HTMLButtonElement : HTMLElement;
interface Replacement {
  oldPath: string; newPath: string; newName?: string; updatedEvents?: number;
}
declare global {
  interface DocumentEventMap {
    'sp:program-activated': CustomEvent<{id: Id; type: Item['type']}>;
    'sp:program-changed': CustomEvent<Soft & {source: string}>;
    'sp:program-audio-ended': CustomEvent<{path?: string}>;
    'sp:lyrics-songs-updated': CustomEvent<{songs: LibrarySong[]}>;
    'sp:module-change': CustomEvent<string>;
    'sp:offline-fire': CustomEvent<{label?: string}>;
    'sp:output-open-change': CustomEvent<{open: boolean}>;
    'sp:media-note-changed': CustomEvent<{path: string; note: string}>;
    'sp:add-to-program': CustomEvent<Partial<import('./program-bridge.js').AddRequest> & {ok?: boolean; count?: number; error?: unknown}>;
    'sp:review-media-doc': CustomEvent<ReviewRequest>;
    'sp:replace-media-doc': CustomEvent<Replacement & {newType: 'ppt' | 'pdf'; newPages: number; updatedBlocks?: number; shortened?: boolean; plan?: PagePlan}>;
    'sp:replace-audio-path': CustomEvent<Replacement>;
    'sp:request-replace-media': CustomEvent<{itemId: Id}>;
    'sp:request-insert-after': CustomEvent<{itemId: Id; lyrics?: boolean}>;
    'sp:program-mutate': CustomEvent<{
      fn?(event: Show, index: number): void; insertedAfterSermon?: boolean; eventName?: string;
      pickEvent?: boolean; targetCurrent?: boolean; promise?: Promise<boolean>; ok?: boolean;
    }>;
  }
}

// 节目单各子模块通过 Pick 只接收各自使用的回调。
export interface Host {
  curEvent: typeof curEvent;
  getActiveItemId(): Id;
  save: typeof save;
  renderItems: typeof renderItems;
  updateNowBar: typeof updateNowBar;
  activate: typeof activate;
  syncAudioBar: typeof syncAudioBar;
  syncPlayGoBtn: typeof syncPlayGoBtn;
  activeIndex: typeof activeIndex;
  $: typeof $;
  revealProgramItem: typeof revealProgramItem;
  syncCardLivePreview: typeof syncCardLivePreview;
  fmtClock: typeof fmtClock;
  getViewMode(): string;
  isSeekingMedia: typeof isSeekingMedia;
  getScrubTargetSec: typeof getScrubTargetSec;
  TYPE_META: typeof TYPE_META;
  syncCueCountdowns: typeof syncCueCountdowns;
  syncItemRemain: typeof syncItemRemain;
  viewMode(): string;
  types: typeof TYPE_META;
  reveal: typeof revealProgramItem;
  active(): Id;
  staged: typeof sharedStandby;
  selecting(): boolean;
  rememberBatch: typeof rememberBatch;
  remove: typeof removeOutlineGroup;
  transfer: typeof transferOutlineGroup;
}
export interface ServiceHost {
  events(): Show[];
  current: typeof curEvent;
  active: typeof programActiveItem;
  genId: typeof genId;
  buildMediaItems: typeof buildMediaItems;
  splitAudio(): boolean;
  standby(): boolean;
  staged: typeof sharedStandby;
  loading(): boolean;
  confirmSwitch(): Promise<boolean>;
  select(id: string): void;
  jump(item: Item, previewOnly?: boolean): void;
  commit(event: Show & {id: string; service: NonNullable<Show['service']>}): void;
}

import { hasPendingProgram } from './store-sync.js';
import { persistProgram } from './program-persistence.js';
import { renderProgramStart } from './program-start.js';
import { partLabel, sermonBoundary, afterSermonIndex, isSermonPart } from './service-plan.js';
import { initServiceFlow, paintService, dropServiceFiles } from './service-flow.js';
import { applyProgramFilter, bindProgramSearch, clearProgramFilter } from './program-search.js';
export { clearProgramFilter };
import { initShowPlan } from './show-plan.js';
// 节目单 = 一场演出的时间轴（按顺序混排：音频/视频/图片/PPT页/PDF页，逐条播放）

import {
  pickFiles, esc, fileName, mediaCaption, fileExt, lsGet, lsSet, toast, convertFileSrc, listen, lsApproxBytes,
  invoke, fmtTime, AUDIO_EXT, VIDEO_EXT, IMAGE_EXT, PPT_EXT, PDF_EXT, detectMediaType,
} from './util.js';
import { emitBus, on as onBus } from './sp-bus.js';
import { openSongTarget } from './program-song-target.js';
import { editChapters } from './program-chapters.js';
import { isOutputWindowOpen } from './output-main.js';
import {
  bindSeekHost, bindMediaSeek, bindProgramCardSeek, syncItemSeek,
  getActiveMediaProgress, isSeekingMedia, getScrubTargetSec, fmtClock,
} from './program-seek-ui.js';
import {
  bindAudioDockHost, syncEventPrefs, cyclePgAudioMode,
  toggleSplitAvMode, renderBgAudioDock, syncBgAudioDockProgress,
  initBgAudioDock, paintBgAudioCards, playBgAudioItem,
  initAudioFloat, syncAudioFloat, handleProgramAudioEnded,
  getSplitAvMode, getBgAudioItemId, setBgAudioItemId,
  getPgAudioMode, pgAudioModeLabel,
  cancelPendingNextAll, getPendingNextAll,
} from './program-audio-dock.js';
import { initProgramOutline, renderProgramOutline, syncOutline } from './program-outline.js';
import { getStageNotesCount } from './stage-notes.js';
import {
  getAudioSnapshot,
  toggleAudio,
} from './audio.js';
import { bindCardDrag } from './list-drag.js';
import { cardTools, openCardActions, showCardFeedback } from './program-card-actions.js';
import { chooseProgramSong } from './program-song-insert.js';
import { getMediaNote } from './media-library.js';
import { isVideoLoop, toggleVideoLoopByPath } from './video.js';
import { getPageCount as pptPages } from './ppt.js';
import { getPageCount as pdfPages, preparePdfReplacement } from './pdf.js';
import {
  normalizeItem, normalizeEvents, countItems,
} from './program-store.js';
import { bindBlankHost, hideBlankPanels, initBlankPanels } from './program-blank.js';
import { bindBibleHost, initBiblePanel } from './program-bible.js';
import { bindThumbsHost, cancelThumbs, fillItemThumbs } from './program-thumbs.js';
import { programLyricBg, resolveShowChanges } from './program-relink.js';
import { initStandby, sharedStandby, standbyOnClick, previewProgram, cancelStandby, syncStandby } from './program-standby.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';
import { openPageEditor } from './page-edit.js';
import { extractPdfPageText } from './pdf-text.js';
import {
  bindCueHost, editItemCue, syncCueCountdowns, tickCueAutoPlay, nextCueSummary, stuckCueSummary,
} from './program-cue.js';
import { refreshMediaExists, getMediaMeta } from './media-index.js';
import {
  bindLobbyHost, tickLobbyAutoStart, defaultLobby, ensureLobby, fillLobbyForm, readLobbyForm,
  syncLobbyRemain, pushLobbyPage, nextLobbySummary,
} from './program-lobby.js';
import { exportEvent, exportShowPack, importEvent } from './program-io.js';
import { lyricPreviewSnippet, parseLyricSheet } from './lyrics-show-render.js';
import { getLyricsLiveProgress, expandLyricSongToProgramItems, getLibrarySongsSnapshot } from './lyrics-show.js';
import { pushUndo } from './undo.js';
import { ensureLocalMedia } from './media-vault.js';
import { runImport, importInProgress, documentPhase } from './import-progress.js';
import {
  bindTickHost, syncItemRemain, syncWalkTimes, clearWalkTimes,
} from './program-tick.js';
import { bindLivePreviewHost, syncCardLivePreview } from './program-live-preview.js';
import {
  bindActivateHost, activate, programTransition, clearTransition, programGo as activateProgramGo, programStep as activateProgramStep,
  syncPlayGoBtn, programStepIndex, isReplayGuardOn, isItemPlayed, toggleReplayGuard,
} from './program-activate.js';
import { syncReplayGuardButton } from './replay-guard.js';

export { stepBgAudio, toggleBgAudio } from './program-audio-dock.js';

const LS_EVENTS = 'sp.program.events';
const LS_CURRENT = 'sp.program.current';
const LS_VIEW = 'sp.program.view';
const LS_ZOOM = 'sp.program.zoom';
const LS_INSERT = 'sp.program.insertAt';

let events = normalizeEvents(lsGet(LS_EVENTS, []) as StoredEvent[]);
let currentId = lsGet(LS_CURRENT, null) as string | null;
let activeItemId: Id = null;
let activateSeq = 0; // 快速切条时只采纳最后一次
/** 多选：批量移动 / 删除 */
let selectMode = false;
const selectedIds = new Set<Id>();
let lastSelectAnchorId: Id = null;
/** 定时/开场已触发但大屏未开：指挥条粘性提示 */
let offlineFireHint = '';
/** 导入插入位置：end | after | ask */
let insertAtMode = (() => {
  const v = lsGet(LS_INSERT, 'end');
  return v === 'after' || v === 'ask' ? v : 'end';
})();
const _savedView = lsGet(LS_VIEW, 'grid');
let viewMode = _savedView === 'list' ? 'list' : 'grid';
// 0 为自动排布，已有的手动宽度继续按像素使用。
const savedZoom = Number(lsGet(LS_ZOOM, 0));
let cardZoom = savedZoom >= 140 ? Math.min(420, savedZoom) : 0;

const $ = <K extends string>(id: K) => document.getElementById(id) as Control<K>;

const TYPE_META = {
  audio: { icon: '♪', label: '音乐', color: '#3dd55f' },
  video: { icon: '▶', label: '视频', color: '#4f8cff' },
  image: { icon: '图', label: '图片', color: '#e8a23a' },
  ppt: { icon: '文', label: '文稿', color: '#ff6b4a' },
  pdf: { icon: '文', label: 'PDF', color: '#c45cff' },
  blank: { icon: '页', label: '空白页', color: '#e8c56a' },
  bible: { icon: '经', label: '圣经', color: '#c9a227' },
  lyrics: { icon: '词', label: '歌词', color: '#ff8fb1' },
};

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);


/** 多节目单时弹窗选择目标场次（只有 1 个节目单且未指定 excludeId/alwaysPrompt 时直接返回） */
function pickTargetProgramEvent({ title = '选择要加入的节目单', excludeId = null, alwaysPrompt = false }: {title?: string; excludeId?: string | null; alwaysPrompt?: boolean} = {}) {
  if (!excludeId && !alwaysPrompt) {
    if (!events.length) return Promise.resolve(ensureCurrentEvent());
    if (events.length === 1) return Promise.resolve(events[0]);
  }
  const candidates = excludeId ? events.filter((ev) => ev.id !== excludeId) : events;
  return new Promise<Show | null>((resolve) => {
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
    const finish = (ev: Show | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(ev);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(null); }
    };
    mask.querySelectorAll<HTMLElement>('.pg-pick-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const hit = events.find((x) => x.id === b.dataset.eid) || null;
        finish(hit);
      });
    });
    mask.querySelector<HTMLElement>('[data-role="new"]')?.addEventListener('click', async () => {
      const defName = `演出 ${events.length + 1}`;
      const raw = await uiPrompt('新建节目单并加入', defName, { title: '新建节目单', placeholder: '输入新节目单名称' });
      const name = (raw || '').trim();
      if (!name) return;
      const ev = { id: genId(), name, items: [], lobby: defaultLobby(name) };
      events.push(ev);
      if (!excludeId) currentId = ev.id!;
      save();
      renderEvents();
      finish(ev);
    });
    mask.querySelector<HTMLElement>('[data-role="cancel"]')!.addEventListener('click', () => finish(null));
    mask.addEventListener('click', (e) => { if (e.target === mask) finish(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    (mask.querySelector<HTMLElement>('.pg-pick-btn.is-cur') || mask.querySelector<HTMLElement>('.pg-pick-btn') || mask.querySelector<HTMLElement>('[data-role="new"]'))?.focus();
  });
}


function curEvent() {
  return events.find((e) => e.id === currentId);
}

function programCaption(it:Item) {
  const raw=it.name || fileName(it.path||'') || '未命名';
  if(it.type==='video'||it.type==='audio')return mediaCaption(raw);
  if(it.type==='pdf'||it.type==='ppt'||it.type==='image')
    return raw.replace(/^[a-f0-9]{16,64}_(?=.)/i,'').replace(/\.(pdf|pptx?|png|jpe?g|webp)$/i,'')||raw;
  return raw;
}

/** 若当前没有任何演出，自动新建一场「本场演出」（删空后直接导入文件时无缝衔接） */
function ensureCurrentEvent() {
  let ev = curEvent();
  if (ev) return ev;
  ev = { id: genId(), name: '本场演出', items: [], lobby: defaultLobby('本场演出') };
  events.push(ev);
  currentId = ev.id!;
  save();
  renderEvents();
  return ev;
}

/** 内存为权威；写入失败时绝不回读旧 LS 覆盖节目
 *  opts.soft：UI 只做软刷新（不拆缩略图）
 */
function save(opts: Soft = {}) {
  const ok = persistProgram(events, currentId);
  if (!ok) {
    const kb = Math.round(lsApproxBytes() / 1024);
    toast(`节目单未能写入本地存储（约已用 ${kb}KB，空间可能不足），当前列表仍保留在内存中`, 7000);
  }
  document.dispatchEvent(new CustomEvent('sp:program-changed', {
    detail: { source: 'program', soft: !!opts.soft },
  }));
  return ok;
}

/** 仅在外部（如音频页）改 LS 时合并；禁止用更空的数据盖掉内存里的演出 */
function adoptFromStorage() {
  if (hasPendingProgram()) return;
  const next = normalizeEvents(lsGet(LS_EVENTS, null) as StoredEvent[] | null);
  if (!next.length && events.length) return;
  const memN = countItems(events);
  const lsN = countItems(next);
  if (lsN < memN) {
    // 外模块读到了过期空数据 — 把内存写回
    persistProgram(events, currentId);
    return;
  }
  events = next;
  const cid = lsGet(LS_CURRENT, null) as string | null;
  if (cid) currentId = cid;
  if (!curEvent() && events.length) currentId = events[0].id!;
}

function activeIndex() {
  const ev = curEvent();
  if (!ev || !activeItemId) return -1;
  return ev.items.findIndex((i) => i.id === activeItemId);
}

function programItemBrief(it: Item | null | undefined, index1based: number) {
  if (!it) return null;
  const meta = TYPE_META[it.type!] || {};
  const name = String(it.name || it.title || fileName(it.path || '') || '未命名');
  const note = (it.path ? getMediaNote(it.path) : '') || it.note || '';
  return {
    name,
    type: it.type || '',
    typeLabel: meta.label || it.type || '',
    note: String(note).trim().slice(0, 60),
    index: index1based || 0,
    missing: !!it.path && getMediaMeta(it.path)?.exists === false,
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
  const prev = programStepIndex(ev.items, idx, -1);
  const next = programStepIndex(ev.items, idx, 1);
  return {
    prev: prev < 0 || sermonBoundary(ev, idx, prev) ? null : programItemBrief(ev.items[prev], prev + 1),
    next: next < 0 || sermonBoundary(ev, idx, next) ? null : programItemBrief(ev.items[next], next + 1),
    total: ev.items.length,
  };
}

/** Pad 触控导播台：当前演出完整节目列表与进度 */
export function getProgramRemoteList() {
  const ev = curEvent();
  const aidx = activeIndex();
  const state = programTransition();
  const items = (ev?.items || []).map((it, i) => {
    const meta = TYPE_META[it.type!] || { label: it.type || '?', color: '#9a9aa6' };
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
      missing: !!it.path && getMediaMeta(it.path)?.exists === false,
      active: it.id === activeItemId,
      done: aidx >= 0 && i < aidx,
      played: isReplayGuardOn() && isItemPlayed(it.id),
    };
  });
  return {
    show: ev?.name || '本场演出',
    eventId: currentId,
    events: events.map((e) => ({ id: e.id, name: e.name || '未命名演出', count: (e.items || []).length })),
    activeIndex: aidx,
    transition: state ? { index: state.index, name: state.name, phase: state.phase } : null,
    items,
  };
}

/** Pad 触控导播台：切换当前演出场次 */
export function programSelectEvent(id: string) {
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
export function programActivateById(id: Id, index: number | null = null) {
  const ev = curEvent();
  if (!ev?.items?.length) return false;
  let item = id ? ev.items.find((x) => x.id === id) : null;
  if (!id && Number.isInteger(index) && index! >= 0 && index! < ev.items.length) {
    item = ev.items[index!];
  }
  if (!item) return false;
  activate(item).then(ok => {
    if (ok) emitBus('sp:program-activate', { id: item.id as string, type: item.type!, name: item.name || '' });
  });
  return true;
}

export function getCurrentProgramEvent() {
  return curEvent();
}

export function relinkShowFiles(eventId: string, matches: Match[]) {
  if (!matches.length || curEvent()?.id !== eventId) throw new Error('场次已变动，请重新自检');
  function write(undo: boolean) {
    if (document.body.classList.contains('live-locked')) throw new Error('现场已锁定，无法修改素材');
    const ev = events.find(x => x.id === eventId);
    if (!ev) throw new Error('原场次不存在');
    const changes = resolveShowChanges(ev, matches, undo, getLibrarySongsSnapshot());
    const before = changes.map(c => c.obj[c.field]);
    changes.forEach(c => { c.obj[c.field] = c.value; });
    if (!persistProgram(events, currentId, false)) {
      changes.forEach((c, i) => { c.obj[c.field] = before[i]; });
      throw new Error('未能保存，已恢复原路径，请检查存储空间');
    }
    if (ev === curEvent()) {
      const cue = sharedStandby();
      if (cue.id && changes.some(c => c.obj.id === cue.id)) cancelStandby();
    }
    document.dispatchEvent(new CustomEvent('sp:program-changed', { detail: { source: 'program' } }));
    if (ev === curEvent() && getSplitAvMode()) renderBgAudioDock();
    return changes.length;
  }
  const count = write(false);
  pushUndo('更新本场 ' + count + ' 处素材路径', () => write(true));
  return count;
}

export function appendImportedProgramEvent(ev: Show & {id: string}) {
  if (!ev) return;
  if (!ev.lobby) ev.lobby = defaultLobby(ev.name);
  events.push(ev);
  currentId = ev.id!;
  activeItemId = null;
  save();
  renderEvents();
  renderItems();
  updateNowBar();
  syncAudioBar();
  fillLobbyForm();
}

function bindTransitionNotice() {
  const bar = $('pg-transition');
  const rowFor = (id: Id) => $('pg-items').querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(id as string)}"]`);
  document.addEventListener('sp:program-activated', e => showCardFeedback(rowFor(e.detail.id), 'pg-taken'));
  const retry = bar.querySelector<HTMLElement>('[data-retry]')!;
  const dismiss = bar.querySelector<HTMLElement>('[data-dismiss]')!;
  const paint = () => {
    const state = programTransition();
    $('pg-items').querySelector<HTMLElement>('[aria-busy="true"].pg-item')?.removeAttribute('aria-busy');
    if (state?.phase === 'loading') rowFor(state.id)?.setAttribute('aria-busy','true');
    bar.classList.toggle('hidden', !state);
    if (!state) return;
    const loading = state.phase === 'loading';
    bar.classList.toggle('loading', loading);
    bar.querySelector<HTMLElement>('strong')!.textContent = loading ? '正在准备' : '未切换';
    const text = bar.querySelector<HTMLElement>('span')!;
    text.textContent = '#' + state.index + ' ' + state.name + (loading ? '' : ' · ' + state.message);
    text.title = text.textContent;
    retry.hidden = loading;
    dismiss.hidden = loading && state.type === 'audio';
    dismiss.textContent = loading ? '取消切换' : '关闭';
  };
  document.addEventListener('sp:program-transition', paint);
  document.addEventListener('sp:output-changed', () => {
    // 其它模块已接管输出，移除过期的重试与加载提示。
    if (programTransition()?.phase !== 'loading') clearTransition();
  });
  document.addEventListener('sp:program-changed', () => {
    if (!programTransition()) clearTransition();
    paint();
  });
  bar.querySelector<HTMLElement>('[data-locate]')!.onclick = () => {
    const state = programTransition();
    if (state) revealProgramItem(state.id);
  };
  retry.onclick = () => {
    const state = programTransition();
    if (state?.phase === 'failed') activate(curEvent()!.items.find(it => it.id === state.id));
  };
  dismiss.onclick = clearTransition;
}

export function initProgram() {
  // 拆出的子模块需要回调本模块
  bindTickHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    save,
  });
  bindSeekHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    syncAudioBar,
    syncCardLivePreview,
    $,
    fmtClock,
  });
  bindLivePreviewHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    getViewMode: () => viewMode,
    isSeekingMedia,
    getScrubTargetSec,
  });
  bindAudioDockHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    save,
    renderItems,
    syncAudioBar,
    syncPlayGoBtn,
    updateNowBar,
    activate,
    activeIndex,
    $,
  });
  bindActivateHost({
    curEvent,
    getActiveItemId: () => activeItemId,
    setActiveItemId: (id) => { activeItemId = id; },
    getActivateSeq: () => activateSeq,
    setActivateSeq: (n) => { activateSeq = n; },
    getSplitAvMode,
    getBgAudioItemId,
    setBgAudioItemId,
    playBgAudioItem,
    paintActiveState,
    updateNowBar,
    syncAudioBar,
    syncAudioFloat,
    scrollActiveIntoView,
    paintBgAudioCards,
    $,
  });
  bindBlankHost({ curEvent, renderItems, save, updateNowBar, revealProgramItem });
  bindBibleHost({ activate, curEvent, renderItems, save, updateNowBar });
  bindThumbsHost({ TYPE_META, curEvent, syncCueCountdowns, syncItemRemain, viewMode: () => viewMode });
  initStandby({ curEvent, activate, types: TYPE_META, reveal: revealProgramItem });
  initProgramOutline({
    curEvent, active: () => activeItemId, staged: sharedStandby, selecting: () => selectMode,
    reveal: revealProgramItem, activate, rememberBatch, save, renderItems,
    remove: removeOutlineGroup, transfer: transferOutlineGroup,
  });
  initShowPlan({ curEvent, activeIndex, save });
  bindCueHost({ activate, curEvent, renderItems, save, updateNowBar });
  bindLobbyHost({ curEvent, save });
  bindCountdownHost({curEvent,activate,loading:()=>programTransition()?.phase==='loading'});
  if (!events.length) {
    events.push({ id: genId(), name: '本场演出', items: [] });
    currentId = events[0].id!;
    save();
  }
  if (!curEvent()) {
    currentId = events[0].id!;
    save();
  }
  initServiceFlow({
    events: () => events, current: curEvent, active: programActiveItem, genId, buildMediaItems,
    splitAudio: getSplitAvMode,
    standby: standbyOnClick, staged: sharedStandby,
    loading: () => programTransition()?.phase === 'loading',
    async confirmSwitch() {
      if (!isOutputWindowOpen() || lsGet('sp.pg.skipEventSwitchConfirm', false)) return true;
      return uiConfirm('大屏已打开，切换场次将清空当前走台选中。继续吗？', { title:'切换场次', okText:'切换' });
    },
    select(id) { clearProgramFilter(); cancelStandby(); programSelectEvent(id); },
    jump(item, previewOnly = false) {
      clearProgramFilter();
      if (previewOnly || standbyOnClick()) previewProgram(item.id);
      else activate(item);
    },
    commit(ev) {
      const before = events;
      const editing = events.some(e => e.id === ev.id);
      if (!editing) ev.lobby = { ...defaultLobby(ev.name), date: ev.service.date, autoStart: false };
      events = editing ? events.map(e => e.id === ev.id ? ev : e) : [...events, ev];
      if (!persistProgram(events, currentId, false)) {
        events = before;
        throw new Error('本地空间不足，节目单未保存');
      }
      cancelStandby();
      clearProgramFilter();
      if (!editing) programSelectEvent(ev.id);
      else {
        selectedIds.clear();
        lastSelectAnchorId = null;
        save();
        renderEvents();
        renderItems();
        updateNowBar();
        syncAudioBar();
        syncSelectionUi();
      }
    },
  });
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

  initShowDesk({
    current:curEvent,events:()=>events,active:programActiveItem,
    cue(item) {
      setProgramSelectMode(false);
      revealProgramItem(item.id);
      previewProgram(item.id);
    },
    restore(snapshot) {
      if (snapshot.id!==currentId || programTransition()?.phase==='loading' || document.body.classList.contains('live-locked')) return false;
      const next=events.map(ev=>ev.id===snapshot.id?snapshot:ev);
      if(!persistProgram(next,currentId,false))return false;
      events=next;
      cancelStandby();
      clearProgramFilter();
      activeItemId=null;
      selectedIds.clear();
      lastSelectAnchorId=null;
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'program'}}));
      renderEvents();
      renderItems();
      syncSelectionUi();
      updateNowBar();
      syncAudioBar();
      fillLobbyForm();
      return true;
    },
  });
  bindTransitionNotice();

  // 节目单音频播完：按节目单策略（播完停 / 单曲循环 / 顺播下首音乐 / 顺播下条节目）执行
  document.addEventListener('sp:program-audio-ended', (e) => {
    handleProgramAudioEnded(e.detail);
  });

  // 聚会倒计时归零：顶栏 pill 一键开场 / 第一条
  document.addEventListener('sp:countdown-due-go', () => {
    const ev = curEvent();
    if (!ev) return toast('暂无演出');
    pushLobbyPage(true);
    toast('已推送开场页 · 到点可 Enter 播第一条', 2800);
  });

  // 歌词翻行时刷新末句 / 剩行 chip
  document.addEventListener('sp:lyrics-live-progress', () => {
    if (programActiveType() === 'lyrics') updateNowBar();
  });

  // 歌词库修改了背景 / 字号 / 正文：实时同步到所有场次里关联该 songId 的节目单卡片
  document.addEventListener('sp:lyrics-songs-updated', (e) => {
    const list = e.detail?.songs || [];
    if (!list.length) return;
    const byId = new Map(list.filter((s) => s?.id).map((s) => [s.id, s]));
    if (!byId.size) return;
    let changed = false;
    let touchedCurrent = false;
    const expandedCache = new Map<string, Item[]>();
    const cardsOf = (s: LibrarySong) => {
      if (!expandedCache.has(s.id)) expandedCache.set(s.id, expandLyricSongToProgramItems(s, genId));
      return expandedCache.get(s.id)!;
    };
    for (const ev of events) {
      let evChanged = false;
      for (const it of ev.items || []) {
        if (it.type !== 'lyrics' || !it.songId) continue;
        const s = byId.get(it.songId);
        if (!s) continue;
        if (s.bg) it.bg = { ...programLyricBg(it, s) };
        if (Number(s.fontScale) > 0) it.fontScale = Number(s.fontScale);
        else delete it.fontScale;
        if (Number(s.coverScale) > 0) it.coverScale = Number(s.coverScale);
        else delete it.coverScale;
        if (Number.isInteger(it.sectionIndex)) {
          const cards = cardsOf(s);
          const match = cards[it.sectionIndex!];
          if (match) {
            it.text = match.text;
            it.name = match.name;
            it.sectionLabel = match.sectionLabel;
            it.totalSections = cards.length;
          }
        } else {
          it.name = s.title || it.name;
          it.text = s.text || it.text;
        }
        evChanged = true;
      }
      if (evChanged) {
        changed = true;
        if (ev.id === currentId) touchedCurrent = true;
      }
    }
    if (!changed) return;
    save();
    if (touchedCurrent) {
      cancelThumbs();
      renderItems({ soft: false });
      updateNowBar();
    }
  });

  // 歌词全局字号/样式变动：防抖刷新当前节目单里的歌词卡片缩略图
  let lshowStyleThumbTimer = 0;
  document.addEventListener('sp:lshow-style-change', () => {
    const ev = curEvent();
    if (!ev?.items?.some((it) => it.type === 'lyrics')) return;
    if (lshowStyleThumbTimer) clearTimeout(lshowStyleThumbTimer);
    lshowStyleThumbTimer = setTimeout(() => {
      lshowStyleThumbTimer = 0;
      cancelThumbs();
      renderItems({ soft: false });
    }, 140);
  });

  // 切走节目单时退出多选，避免回来误删
  document.addEventListener('sp:module-change', (e) => {
    if (e.detail !== 'program' && selectMode) setSelectMode(false);
  });

  // 顺播下条倒计时 / 未投屏触发 → 刷新指挥条 chip
  document.addEventListener('sp:next-all-pending', () => updateNowBar());
  document.addEventListener('sp:offline-fire', (e) => {
    offlineFireHint = e.detail?.label || '已触发 · 未投屏 · 按 F';
    updateNowBar();
  });
  document.addEventListener('sp:output-open-change', (e) => {
    if (e.detail?.open) {
      offlineFireHint = '';
      updateNowBar();
    }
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

  // 供音频/歌词等模块改节目（pickEvent=true 且多场次时弹窗选目标节目单；targetCurrent=true 直接写入当前场次）
  onBus('sp:program-song-target', ({songs,label}) => {
    if (document.body.classList.contains('live-locked')) return toast('请先解除现场锁');
    const current = ensureCurrentEvent();
    const sermon = isSermonPart(programActiveItem()?.servicePart) ? afterSermonIndex(current) : -1;
    openSongTarget({events:()=>events,genId,current,sermon,songs,label,caption:programCaption,commit:commitInsertion});
  });
  document.addEventListener('sp:program-mutate', (e) => {
    const detail = e.detail || {};
    const sermonLocked = () => isSermonPart(programActiveItem()?.servicePart);
    const applyTo = (ev: Show) => {
      const insertAt = sermonLocked() && ev.id === currentId ? afterSermonIndex(ev) : -1;
      if (insertAt >= 0) detail.insertedAfterSermon = true;
      if (typeof detail.fn === 'function') detail.fn(ev, insertAt);
      detail.eventName = ev.name || '节目单';
    };
    if (detail.pickEvent && !detail.targetCurrent && events.length > 1) {
      detail.promise = pickTargetProgramEvent({ title: '选择要加入的节目单' }).then((ev) => {
        if (!ev) { detail.ok = false; return false; }
        applyTo(ev);
        // 证道正在用翻页笔翻页时，即使往别的场次加歌也不切走 currentId，避免打断当前证道翻页
        if (!(sermonLocked() && ev.id !== currentId)) currentId = ev.id!;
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
      applyTo(ev);
      save();
      renderEvents();
      renderItems();
      updateNowBar();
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

  document.addEventListener('sp:review-media-doc', ({detail}) => {
    const matches = (it: Item) => it.path === detail.oldPath && (it.type === 'ppt' || it.type === 'pdf');
    const affected = events.filter(ev => ev.items.some(matches));
    const snapshots = affected.map(ev => ev.items.slice());
    detail.review = reviewReplacement(affected, matches, detail).then(async plan => {
      if(!plan || !affected.length)return plan;
      const copy=await archiveDocument(detail.oldPath);
      if (plan && (events.filter(ev => ev.items.some(matches)).length !== affected.length ||
        affected.some((ev, i) => !events.includes(ev) || ev.items.length !== snapshots[i].length ||
          snapshots[i].some((it, j) => it !== ev.items[j])))) {
        toast('节目已变动，请重新替换');
        return null;
      }
      if(!backupBeforeReplacement(affected,show=>programCaption(show.items.find(matches)!),{path:detail.oldPath,copy}))return null;
      return plan;
    }).catch(err=>{toast('未替换文稿：'+String(err),6000);return null;});
  });

  // PPT / PDF 覆盖替换后，原地同步更新所有包含该文件的节目单（保留顺序、备注与倒计时设置）
  document.addEventListener('sp:replace-media-doc', (e) => {
    const d = e.detail || {};
    const { oldPath, newPath, newType, newPages, newName } = d;
    if (!oldPath || !newPath || !newPages) return;
    const restoreDocuments: Array<() => void> = [];
    let updatedEvents = 0;
    let updatedBlocks = 0;
    const fallbackBase = newName || fileName(newPath).replace(/\.(pptx|pdf)$/i, '');

    for (const ev of events) {
      if (!Array.isArray(ev.items) || !ev.items.length) continue;
      if (!ev.items.some((it) => it && it.path === oldPath && (it.type === 'ppt' || it.type === 'pdf'))) continue;
      const result = replaceDocumentPages(ev.items,
        it => it.path === oldPath && (it.type === 'ppt' || it.type === 'pdf'),
        {path: newPath, type: newType, pages: newPages,
          name: p => newPages > 1 ? fallbackBase + ' · P' + (p + 1) + '/' + newPages : fallbackBase},
        genId, d.plan);
      restoreDocuments.push(applyDocumentReplacement(ev, result));
      if (result.shortened) d.shortened = true;
      updatedBlocks += result.groups.length;
      updatedEvents += 1;
    }

    d.updatedEvents = updatedEvents;
    d.updatedBlocks = updatedBlocks;
    if (!updatedEvents) return;
    save();
    renderEvents();
    renderItems({ soft: false });
    updateNowBar();
    syncSelectionUi();
    pushUndo(`覆盖替换「${fallbackBase}」（${updatedEvents} 个节目单）`, () => {
      restoreDocuments.forEach(restore => restore());
      save();
      renderEvents();
      renderItems({ soft: false });
      updateNowBar();
      syncSelectionUi();
    });
  });

  // 左侧目录菜单触发视频 / 音乐 / 图片替换
  document.addEventListener('sp:request-replace-media', (e) => {
    const itemId = e.detail?.itemId;
    const item = itemId ? curEvent()?.items.find((it) => it.id === itemId) : null;
    if (item) void relinkMediaAtItem(item);
  });

  // 左侧目录或卡片菜单触发「在此后插入文稿/素材」
  document.addEventListener('sp:request-insert-after', (e) => {
    const itemId = e.detail?.itemId;
    const item = itemId ? curEvent()?.items.find((it) => it.id === itemId) : null;
    if (item && e.detail.lyrics) insertLyrics(item);
    else if (item) void insertFilesAfterItem(item);
  });

  // 音频库「右键替换音频文件」后，同步更新所有节目单中引用该音频的条目
  document.addEventListener('sp:replace-audio-path', (e) => {
    const d = e.detail || {};
    const { oldPath, newPath, newName } = d;
    if (!oldPath || !newPath) return;
    let updatedEvents = 0;
    for (const ev of events) {
      if (!Array.isArray(ev.items) || !ev.items.length) continue;
      let evChanged = false;
      for (const it of ev.items) {
        if (it && it.type === 'audio' && it.path === oldPath) {
          it.path = newPath;
          if (newName) it.name = newName;
          evChanged = true;
        }
      }
      if (evChanged) updatedEvents += 1;
    }
    d.updatedEvents = updatedEvents;
    if (!updatedEvents) return;
    save();
    renderEvents();
    renderItems({ soft: false });
    if (getSplitAvMode()) renderBgAudioDock();
    updateNowBar();
  });

  function importFolder(target?:Show,paste=false,quick?:QuickFile){
    const blocked=()=>{
      if(document.body.classList.contains('live-locked')||programTransition()?.phase==='loading'||importInProgress()){
        toast('请先退出现场锁定或等待导入、加载完成');return true;
      }
      return false;
    };
    if(!blocked())openFolderCreator({target,paste,quick,events:()=>events,kind:curEvent()?.service?.kind||'',genId,blocked,
      build:buildMediaItems,
      replace:(ev,item,source,progress,undo)=>replaceProgramPages(ev,item,source,progress,undo),
      create(ev){
        if(!quick){clearProgramFilter();cancelStandby();}
        if(ev.lobby==null)ev.lobby={...defaultLobby(ev.name),date:ev.service?.date||'',autoStart:false};
        if(target){
          if(curEvent()!==target)throw Error('当前场次已经切换');
          const next=events.map(e=>e===target?ev:e);
          if(!persistProgram(next,currentId,false))throw Error('节目单保存失败');
          events=next;
          // 已经整场持久化，补入文稿只需刷新音频高亮。
          document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'program',soft:!!quick}}));
          renderEvents();renderItems();updateNowBar();syncAudioBar();
        }else{
          if(!persistProgram([...events,ev],ev.id,false))throw Error('节目单保存失败');
          appendImportedProgramEvent(ev);
        }
      }});
  };
  watchProgramFolder($('pg-folder-sync'),curEvent,(show,file)=>importFolder(show,false,file));
  $('pg-folder-sync').onclick=()=>{const show=curEvent();if(show)importFolder(show);};
  $('pg-order-new').onclick=()=>importFolder(undefined,true);
  $('pg-folder-menu').onclick=$('pg-folder-new').onclick=()=>importFolder();
  $('pg-new').addEventListener('click', () => {
    const ev = { id: genId(), name: `演出 ${events.length + 1}`, items: [], lobby: defaultLobby(`演出 ${events.length + 1}`) };
    events.push(ev);
    currentId = ev.id!;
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
    currentId = ev.id!;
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
  $('pg-insert-lyrics')?.addEventListener('click', () => insertLyrics());
  $('pg-templates').onclick=()=>openTemplates(curEvent,appendImportedProgramEvent);
  $('pg-add-song')?.addEventListener('click', async () => {
    try {
      const { openScoreSearchForProgram } = await import('./lyrics-show.js');
      await openScoreSearchForProgram();
    } catch (err) {
      toast('打开搜诗歌失败：' + ((err as Error)?.message || err), 4500);
    }
  });
  initBlankPanels();
  initBiblePanel();

  $('pg-prev')?.addEventListener('click', () => programStep(-1));
  $('pg-go')?.addEventListener('click', () => programGo());
  $('pg-next')?.addEventListener('click', () => programStep(1));
  // 视频播完后指挥条「已播完 · 下一条」可点（元素由 tick 动态改写）
  $('pg-now')?.addEventListener('click', (e) => {
    const rem = (e.target as Element).closest?.<HTMLElement>('#pg-now-remain.is-ended');
    if (!rem) return;
    e.stopPropagation();
    programStep(1);
  });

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
  const syncReplayGuardBtn = () => syncReplayGuardButton($('pg-replay-guard'));
  $('pg-replay-guard')?.addEventListener('click', () => {
    toggleReplayGuard();
  });
  document.addEventListener('sp:replay-guard-changed', () => {
    syncReplayGuardBtn();
    paintActiveState();
  });
  syncReplayGuardBtn();
  $('pg-sel-done')?.addEventListener('click', () => setSelectMode(false));
  $('pg-select-all')?.addEventListener('click', () => selectVisiblePrograms(true));
  $('pg-move-sel')?.addEventListener('click', () => moveSelectedItems());
  $('pg-del-sel')?.addEventListener('click', () => deleteSelectedItems());
  $('pg-clear-items')?.addEventListener('click', () => clearAllItems());

  const zoom = $('pg-zoom');
  if (zoom) {
    zoom.addEventListener('input', () => setCardZoom(+zoom.value));
  }
  document.querySelectorAll<HTMLElement>('.pg-zoom-preset').forEach((btn) => {
    btn.addEventListener('click', () => setCardZoom(+btn.dataset.zoom!));
  });
  syncViewToggle();
  applyCardZoom();

  initProgramDragDrop();

  $('pg-split-av')?.addEventListener('click', () => {
    toggleSplitAvMode();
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
    const el = (e.target as Element).closest?.<HTMLElement>('input[type="range"], button, select');
    if (!el) return;
    setTimeout(() => {
      if (document.activeElement === el) el.blur();
    }, 0);
  });

  bindMediaSeek($('pg-audio-seek'));
  bindProgramCardSeek($('pg-items'));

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
      toast('复制开场背景图失败：' + ((err as Error)?.message || err), 6000);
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

  $('pg-rename').addEventListener('click', () => {
    if (document.body.classList.contains('live-locked')) {
      toast('已开启现场防误触锁：请先解锁再改演出名');
      return;
    }
    startRename();
  });
  $('pg-rename-ok').addEventListener('click', applyRename);
  $('pg-rename-cancel').addEventListener('click', () => $('pg-rename-row').classList.add('hidden'));
  $('pg-rename-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyRename();
    if (e.key === 'Escape') $('pg-rename-row').classList.add('hidden');
  });

  async function deleteEventById(targetId: string | undefined) {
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
    const evSongIds = (removed.items || [])
      .filter((it) => it.type === 'lyrics' && it.songId)
      .map((it) => String(it.songId));
    const keepSongIds = new Set<string>();
    for (const evItem of events) {
      for (const it of evItem.items || []) {
        if (it.type === 'lyrics' && it.songId) keepSongIds.add(String(it.songId));
      }
    }
    let removedSongs: Awaited<ReturnType<typeof import('./lyrics-show.js').removeSongsForDeletedEvent>> = [];
    const catName = removed.service ? String(removed.name || '').trim() : '';
    if (evSongIds.length || catName) {
      try {
        const lyricsMod = await import('./lyrics-show.js');
        removedSongs = await lyricsMod.removeSongsForDeletedEvent(evSongIds, catName, keepSongIds);
      } catch { /* ignore */ }
    }
    save();
    renderEvents();
    renderItems();
    updateNowBar();
    syncAudioBar();
    syncSelectionUi();
    fillLobbyForm();
    syncLobbyRemain();
    if (removedSongs.length) {
      toast(`已删除演出「${removed.name || '未命名演出'}」，并同步删除 ${removedSongs.length} 首对应歌词`);
    }
    pushUndo(`删除演出「${removed.name || '未命名演出'}」`, () => {
      if (events.some((x) => x.id === removed.id)) return;
      events.splice(Math.min(Math.max(0, at), events.length), 0, removed);
      currentId = removed.id!;
      activeItemId = oldActive;
      if (removedSongs.length) {
        import('./lyrics-show.js').then((m) => m.restoreSongs(removedSongs)).catch(() => {});
      }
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
    handleSelector: '.pg-corner-num, .pg-num',
    disabled: () => selectMode || document.body.classList.contains('live-locked'),
    onReorder(srcId, targetId, where) {
      const ev = curEvent();
      if (!ev) return;
      const from = ev.items.findIndex(i => i.id === srcId);
      const target = ev.items.findIndex(i => i.id === targetId);
      if (from < 0 || target < 0 || from === target) return;
      moveItemToIndex(from, target + (where === 'after' ? 1 : 0) - (from < target ? 1 : 0));
    },
  });

  // 双击左上角序号 → 快速改播放顺序
  $('pg-items').addEventListener('dblclick', (e) => {
    if (selectMode || document.body.classList.contains('live-locked')) return;
    const numEl = (e.target as Element).closest<HTMLElement>('.pg-corner-num, .pg-num');
    if (!numEl) return;
    e.preventDefault();
    e.stopPropagation();
    const row = numEl.closest<HTMLElement>('.pg-item');
    const ev = curEvent();
    const item = ev?.items.find((i) => i.id === row?.dataset.id);
    if (item) editItemOrder(item);
  });

  $('pg-items').addEventListener('click', (e) => {
    // 滑块和卡片共用委托容器，stopPropagation 无法拦截同一节点的其他监听器。
    if ((e.target as Element).closest<HTMLElement>('.pg-seek-row') || pgDrag.consumeClickIfDragged()) return;
    const noteEl = (e.target as Element).closest<HTMLElement>('.pg-note');
    const numEl = (e.target as Element).closest<HTMLElement>('.pg-corner-num, .pg-num');
    const btn = (e.target as Element).closest<HTMLElement>('button[data-op]');
    const row = (e.target as Element).closest<HTMLElement>('.pg-item');
    if (!row) return;
    const ev = curEvent()!;
    const item = ev?.items.find((i) => i.id === row.dataset.id);
    if (!item) return;

    // 仅在已开启多选模式时才拦截为勾选（避免走台误按 Ctrl/Shift 或粘滞键误进多选）
    if (selectMode && !btn) {
      e.stopPropagation();
      e.preventDefault();
      toggleSelectItem(item.id, e.shiftKey);
      return;
    }

    if (e.altKey && !btn) {
      previewProgram(item.id);
      return;
    }
    // 单击序号不播放（留给双击改序）
    if (numEl) {
      e.stopPropagation();
      return;
    }
    // 备注文字仅展示，编辑入口放在更多菜单。
    if (noteEl) {
      e.stopPropagation();
      return;
    }
    if (btn?.dataset.op === 'more') {
      e.stopPropagation();
      const index = ev.items.indexOf(item);
      openCardActions(btn, item, index, ev.items.length, op => {
        if (curEvent() !== ev || ev.items[index] !== item || selectMode) return toast('节目单已变动，请重新选择');
        if (['up','down','position','del','replace','insert-after'].includes(op) && document.body.classList.contains('live-locked')) {
          return toast('请先解除现场锁');
        }
        if (op === 'note') editItemNote(item);
        if (op === 'chapter') editChapters(ev,item,curEvent,save);
        if (op === 'cue') editItemCue(item);
        if (op === 'edit') editItemContent(item);
        if (op === 'position') editItemOrder(item);
        if (op === 'up' || op === 'down') moveItemToIndex(index, index + (op === 'up' ? -1 : 1));
        if (op === 'insert-after') void insertFilesAfterItem(item);
        if (op === 'insert-lyrics') insertLyrics(item);
        if (op === 'replace') {
          if (item.type === 'ppt' || item.type === 'pdf') replaceDocAtItem(item);
          else relinkMediaAtItem(item);
        }
        if (op === 'del') {
          rememberBatch(`从节目单移除「${item.name || TYPE_META[item.type!]?.label || '节目'}」`, ev, [item]);
          ev.items.splice(index, 1);
          if (activeItemId === item.id) activeItemId = null;
          selectedIds.delete(item.id);
          save();
          syncSelectionUi();
        }
      });
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('.pg-cue')) {
      e.stopPropagation();
      editItemCue(item);
      return;
    }
    if (btn?.dataset.op === 'play') {
      if (item.type === 'audio') {
        const snap = getAudioSnapshot();
        if (snap.path === item.path && snap.playing) {
          toggleAudio();
          syncPlayGoBtn();
          return;
        }
      }
      activate(item);
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('.pg-card-tools')) return;
    // 预选模式仅改变卡片单击；明确的播放控件和走台键保留原语义。
    if (standbyOnClick()) previewProgram(item.id);
    else activate(item);
  });

  $('program-events').addEventListener('click', async (e) => {
    const delBtn = (e.target as Element).closest<HTMLElement>('[data-act="del"]');
    if (delBtn) {
      e.stopPropagation();
      const row = delBtn.closest<HTMLElement>('.file-item');
      if (row?.dataset.id) deleteEventById(row.dataset.id);
      return;
    }
    const item = (e.target as Element).closest<HTMLElement>('.file-item');
    if (!item) return;
    const nextId = item.dataset.id;
    if (!nextId || nextId === currentId) return;
    if (document.body.classList.contains('live-locked')) {
      toast('已开启现场防误触锁：请先解锁再切换整场演出');
      return;
    }
    const targetEv = events.find((x) => x.id === nextId);
    const busy = !!activeItemId || selectedIds.size > 0 || isOutputWindowOpen();
    const skipConfirm = !!lsGet('sp.pg.skipEventSwitchConfirm', false);
    if (busy && !skipConfirm) {
      const ok = await uiConfirm(
        `切换到演出「${targetEv?.name || '未命名'}」？\n当前走台选中与多选会被清空（可用撤销栏旁的历史不一定找回选中状态）。`,
        { title: '切换整场演出', okText: '切换', cancelText: '取消' },
      );
      if (!ok) return;
    }
    currentId = nextId;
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

  bindProgramSearch({ curEvent, types: TYPE_META, selecting: () => selectMode, syncSelectionUi, reveal: revealProgramRow });
  $('preview-next')?.addEventListener('click', () => {
    programStep(1);
  });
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

  if (posEl && !isSeekingMedia()) posEl.textContent = fmtClock(pos);
  if (durEl) durEl.textContent = fmtClock(dur);
  if (seek && !isSeekingMedia()) {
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
      loopBtn.dataset.mode = getPgAudioMode();
      loopBtn.classList.toggle('accent', getPgAudioMode() !== 'stop');
      loopBtn.title = '切换节目单音乐播完策略：播完停 / 单曲循环 / 顺播下首音乐 / 顺播下条节目';
    } else if (isVideo) {
      const on = isVideoLoop(item.path);
      loopBtn.textContent = on ? '↻ 循环中' : '↻ 视频循环';
      loopBtn.dataset.mode = on ? 'one' : 'none';
      loopBtn.classList.toggle('accent', on);
      loopBtn.title = on ? '当前视频循环播放中（点击关闭）' : '点击开启当前视频循环播放';
    }
  }
  syncItemSeek();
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
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
  }
  if (changed && gen === expandLegacyGen) save();
}

async function addItems(type: Media) {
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
  if (document.body.classList.contains('live-locked')) {
    toast('已开启现场锁 · 导入请先 Ctrl+L 解锁', 2800);
    return;
  }
  const all = [...AUDIO_EXT, ...VIDEO_EXT, ...IMAGE_EXT, ...PPT_EXT, ...PDF_EXT];
  const files = await pickFiles([{ name: '演出素材', extensions: all }], '混排导入（可多选）');
  if (!files.length) return;
  // 走统一入口：现场锁 / 投屏中确认 / 插入位置
  await addFilesToProgram(files, null, ev);
}

async function appendFiles(ev: Show, files: string[], type: Media) {
  const built = await prepareProgramFiles(files, type, false);
  if (!built) return;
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
async function buildMediaItems(path: string, type: Media): Promise<Item[]> {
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
  const item: Item = {
    id: genId(),
    type,
    path,
    name: fileName(path).replace(/\.[^.]+$/, ''),
    note: libNote,
  };
  // 音频：带上曲库里的本曲设置（起播/渐变/循环/伴奏）
  if (type === 'audio') {
    try {
      const lib = (lsGet('sp.audio.library', []) as Item[] || []).find((i) => i.path === path);
      if (lib) {
        if ((lib.note || '').trim()) item.note = lib.note!.trim();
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

async function pushMedia(ev: Show, path: string, type: Media, insertAt: number | null = null) {
  const items = await buildMediaItems(path, type);
  if (!items.length) return 0;
  const at = insertAt == null ? ev.items.length : insertAt;
  insertItemsAt(ev, items, at);
  return items.length;
}

async function editItemNote(item: Item) {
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
async function editItemContent(item: Item) {
  if (!item) return;
  if (item.blankKind === 'prayer') return toast('请在「调整流程」中替换主祷文');
  const editable = ['ppt', 'pdf', 'bible', 'blank', 'lyrics'];
  if (!editable.includes(item.type!)) {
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
async function editItemOrder(item: Item) {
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
  if (curEvent() !== ev || ev.items[from] !== item || ev.items.length !== total) return toast('节目单已变动，请重新选择');
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > total) {
    toast(`请输入 1–${total} 之间的整数`);
    return;
  }
  moveItemToIndex(from, n - 1);
}

function moveItemToIndex(from: number, to: number) {
  const ev = curEvent();
  if (!ev?.items?.length || selectMode || document.body.classList.contains('live-locked')) return;
  const len = ev.items.length;
  if (from < 0 || from >= len) return;
  to = Math.max(0, Math.min(len - 1, to));
  if (to === from) return;
  rememberBatch(`调整顺序 · 第 ${from + 1} 条 → 第 ${to + 1} 条`, ev, [ev.items[from]], true);
  const [it] = ev.items.splice(from, 1);
  ev.items.splice(to, 0, it);
  save();
  if (getSplitAvMode()) renderBgAudioDock();
  const row = $('pg-items').querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(it.id as string)}"]`);
  row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  showCardFeedback(row,'pg-moved');
}

function setSelectMode(on: boolean) {
  if (on && document.body.classList.contains('live-locked')) {
    toast('请先解除现场锁再多选');
    return;
  }
  const entering = !!on && !selectMode;
  selectMode = !!on;
  if (selectMode) cancelStandby();
  if (!selectMode) {
    selectedIds.clear();
    lastSelectAnchorId = null;
  }
  $('pg-select-mode')?.classList.toggle('is-on', selectMode);
  $('pg-select-mode')?.setAttribute('aria-pressed', String(selectMode));
  $('pg-sel-bar')?.classList.toggle('hidden', !selectMode);
  $('pg-toolbar')?.classList.toggle('is-selecting', selectMode);
  $('pg-items')?.classList.toggle('select-mode', selectMode);
  syncSelectionUi();
  if (entering) toast('已进入多选 · 可 Shift 连选，按 Esc 或点「完成」退出', 2200);
}

/** 供主键盘 Esc 等入口退出多选 */
export function setProgramSelectMode(on: boolean) {
  setSelectMode(!!on);
}

function visibleProgramIds(): Id[] {
  return [...document.querySelectorAll<HTMLElement>('#pg-items > .pg-item:not(.pg-filtered-out)')].map(row => row.dataset.id);
}

export function selectVisiblePrograms(toggle = false) {
  const ids = visibleProgramIds();
  if (!ids.length) return;
  if (!selectMode) setSelectMode(true);
  if (!selectMode) return;
  const clear = toggle && ids.every(id => selectedIds.has(id));
  selectedIds.clear();
  lastSelectAnchorId = null;
  if (!clear) ids.forEach(id => selectedIds.add(id));
  syncSelectionUi();
}

function toggleSelectItem(id: Id, range: boolean) {
  if (range && lastSelectAnchorId) {
    const ids = visibleProgramIds();
    const a = ids.indexOf(lastSelectAnchorId);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) selectedIds.add(ids[i]);
      syncSelectionUi();
      return;
    }
  }
  if (selectedIds.has(id)) selectedIds.delete(id);
  else selectedIds.add(id);
  lastSelectAnchorId = id;
  syncSelectionUi();
}

function syncSelectionUi() {
  const visible = new Set(visibleProgramIds());
  // 搜索、切场和删除后不保留不可见的选择，批量操作只影响屏幕上的结果。
  for (const id of selectedIds) if (!visible.has(id)) selectedIds.delete(id);
  if (!visible.has(lastSelectAnchorId)) lastSelectAnchorId = null;
  const n = selectedIds.size;
  const countEl = $('pg-sel-count');
  if (countEl) countEl.textContent = `已选 ${n}`;
  document.querySelectorAll<HTMLElement>('#pg-items .pg-item').forEach((row) => {
    row.classList.toggle('is-selected', selectedIds.has(row.dataset.id));
  });
  const all = $('pg-select-all');
  if (all) {
    all.disabled = !visible.size;
    all.textContent = n && n === visible.size ? '取消全选' : '全选';
    all.title = `${all.textContent}当前显示的 ${visible.size} 条节目`;
  }
  for (const id of ['pg-move-sel', 'pg-del-sel']) {
    if ($(id)) ($(id) as HTMLButtonElement).disabled = !n;
  }
}

function selectedItemsInOrder() {
  const items = curEvent()?.items || [];
  return items.filter((it) => selectedIds.has(it.id));
}

// 只还原本次操作涉及的位置，保留用户在撤销前新加的节目和对其他条目的编辑。
function rememberBatch(label: string, ev: Show, picked: Item[], moved = false) {
  const eventId = ev.id;
  const ids = new Set<Id>(picked.map(item => item.id));
  const slots: {index: number; item: Item}[] = [];
  ev.items.forEach((item, index) => {
    if (ids.has(item.id)) slots.push({ index, item });
  });
  pushUndo(label, () => {
    const target = events.find(event => event.id === eventId);
    if (!target) throw new Error('原场次不存在');
    const current = new Map(target.items.map(item => [item.id, item]));
    const rest = target.items.filter(item => !ids.has(item.id));
    const restored = [];
    let i = 0;
    for (const { index, item } of slots) {
      while (i < rest.length && restored.length < index) restored.push(rest[i++]);
      if (current.has(item.id)) restored.push(current.get(item.id)!);
      else if (!moved) restored.push(item);
    }
    target.items = restored.concat(rest.slice(i));
    save();
    if (target === curEvent() && getSplitAvMode()) renderBgAudioDock();
    if (target === curEvent() && slots.length === 1) {
      const row = $('pg-items').querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(slots[0].item.id as string)}"]`);
      row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      showCardFeedback(row,'pg-moved');
    }
  });
}

async function moveSelectedItems() {
  const ev = curEvent()!;
  const picked = selectedItemsInOrder();
  if (!picked.length) return;
  const last = ev.items.length - picked.length + 1;
  const value = await uiPrompt(
    `将选中的 ${picked.length} 条连续排列，保留相对顺序。\n移动后，第一条的位置（1–${last}）`,
    '1',
    { title: '批量移动节目' },
  );
  if (value === null || ev !== curEvent() || !selectMode) return;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > last) {
    toast(`请输入 1–${last} 之间的整数`);
    return;
  }
  const ids = new Set<Id>(picked.map(item => item.id));
  const next = ev.items.filter(item => !ids.has(item.id));
  next.splice(n - 1, 0, ...picked);
  if (next.every((item, index) => item === ev.items[index])) {
    toast('节目已在该位置');
    return;
  }
  rememberBatch(`移动 ${picked.length} 条节目`, ev, picked, true);
  ev.items = next;
  save();
  revealProgramRow($('pg-items')?.querySelector<HTMLElement>('.pg-item.is-selected'));
}

async function deleteSelectedItems() {
  const ev = curEvent()!;
  const picked = selectedItemsInOrder();
  if (!picked.length) return;
  const names = picked.slice(0, 3).map(item => item.name || item.title || '未命名').join('、');
  const preview = picked.length > 3 ? names + '…' : names;
  const ok = await uiConfirm(`确定删除所选 ${picked.length} 条节目？\n${preview}\n只从节目单移除，保留原文件。`, {
    title: '批量删除节目', okText: '删除', danger: true,
  });
  if (!ok || ev !== curEvent() || !selectMode) return;
  const ids = new Set<Id>(picked.map(item => item.id));
  rememberBatch(`批量删除 ${picked.length} 条节目`, ev, picked);
  ev.items = ev.items.filter(item => !ids.has(item.id));
  if (ids.has(activeItemId)) activeItemId = null;
  selectedIds.clear();
  save();
}

async function clearAllItems() {
  const ev = curEvent();
  if (!ev?.items?.length) {
    toast('本场没有节目');
    return;
  }
  const n = ev.items.length;
  if (!(await uiConfirm(`清空本场全部 ${n} 条节目？\n清空后可按 Ctrl+Z 撤销。`, { title: '清空本场节目', okText: '清空', danger: true }))) return;
  if (ev !== curEvent() || document.body.classList.contains('live-locked')) return;
  rememberBatch(`清空本场 ${n} 条节目`, ev, ev.items);
  ev.items = [];
  activeItemId = null;
  selectedIds.clear();
  save();
}

function insertLyrics(anchor?: Item) {
  if (document.body.classList.contains('live-locked')) return toast('请先解除现场锁');
  const ev = ensureCurrentEvent();
  const index = anchor ? ev.items.indexOf(anchor) : ev.items.length - 1;
  chooseProgramSong(ev, index, programCaption, curEvent, (items, at) => {
    commitInsertion(ev, items, at, true);
    toast(`已从第 ${at+1} 项插入歌词，共 ${items.length} 页 · 可撤销`, 3200);
  });
}

async function insertFilesAfterItem(anchorItem: Item) {
  const ev = curEvent();
  if (!ev || !anchorItem) return;
  if (document.body.classList.contains('live-locked')) {
    toast('已开启现场锁 · 插入请先 Ctrl+L 解锁', 2800);
    return;
  }
  const anchorIdx = ev.items.findIndex((it) => it.id === anchorItem.id);
  if (anchorIdx < 0) return;
  const all = [...PPT_EXT, ...PDF_EXT, ...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT];
  const files = await pickFiles(
    [{ name: '演出素材', extensions: all }],
    `在第 #${anchorIdx + 1} 项后插入（PPT / PDF / 视频 / 音频 / 图片）`,
  );
  if (!files.length) return;
  await addFilesToProgram(files, null, ev, { afterItemId: anchorItem.id });
}

/** 解析「导入插到哪」：返回 splice 下标；ask 时可能取消返回 null */
async function resolveInsertIndex(ev: Show, addCount: number) {
  const len = ev.items.length;
  if (insertAtMode === 'end' || !len) return len;
  if (insertAtMode === 'after') {
    const idx = activeItemId ? ev.items.findIndex((i) => i.id === activeItemId) : -1;
    return idx >= 0 ? idx + 1 : len;
  }
  // ask
  const activeIdx = activeItemId ? ev.items.findIndex((i) => i.id === activeItemId) : -1;
  const def = activeIdx >= 0
    ? String(Math.min(len + 1, activeIdx + 2))
    : String(len + 1);
  const activeTip = activeIdx >= 0 ? `（当前第 ${activeIdx + 1} 项后 = ${Math.min(len + 1, activeIdx + 2)}）` : '';
  const v = await uiPrompt(
    `本次将加入约 ${addCount || '?'} 条\n插入位置：1=最前，${len + 1}=末尾${activeTip}\n输入要插入的位置序号`,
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

function insertItemsAt(ev: Show, newItems: Item[], at: number) {
  if (!newItems?.length) return;
  const idx = Math.max(0, Math.min(ev.items.length, at ?? ev.items.length));
  ev.items.splice(idx, 0, ...newItems);
}

function applyDocumentReplacement(ev: Show, result: ReturnType<typeof replaceDocumentPages>) {
  const previous = ev.items.slice();
  const current = ev === curEvent();
  const active = activeItemId;
  const anchor = lastSelectAnchorId;
  const selected = current ? [...selectedIds] : [];
  ev.items = result.items;
  if (current) for (const group of result.groups) {
    for (const old of group.removed) {
      selectedIds.delete(old.id);
      if (old.id === lastSelectAnchorId) lastSelectAnchorId = null;
      if (old.id === activeItemId) {
        // 当前页被删时，停在它之前最近的保留页，避免直接跳到文稿末尾。
        const kept = new Set(group.kept.map(it => it.id));
        activeItemId = previous.slice(0, previous.indexOf(old)).reverse().find(it => kept.has(it.id))?.id
          ?? group.kept[0]?.id ?? null;
      }
    }
  }
  const replacementActive = activeItemId;
  const remaining = current ? [...selectedIds] : [];
  return () => {
    const target = events.find(show => show.id === ev.id);
    if (!target) return;
    target.items = previous;
    if (target !== curEvent()) return;
    // 撤销文稿时不回退用户后来主动切换的节目或新选择，也不重新推屏。
    if (current && activeItemId === replacementActive) activeItemId = active;
    else if (!previous.some(it => it.id === activeItemId)) activeItemId = null;
    if (current && remaining.length === selectedIds.size && remaining.every(id => selectedIds.has(id))) {
      selected.forEach(id => selectedIds.add(id));
      lastSelectAnchorId = anchor;
    }
  };
}

/** 只替换当前节目单内同一环节的文稿。 */
async function replaceDocAtItem(item: Item) {
  const ev = curEvent();
  if (!ev || !item || (item.type !== 'ppt' && item.type !== 'pdf')) return;
  const type = item.type;
  const filters = type === 'ppt'
    ? [{ name: 'PowerPoint', extensions: PPT_EXT }]
    : [{ name: 'PDF', extensions: PDF_EXT }];
  const files = await pickFiles(filters, `替换「${fileName(item.path)}」`);
  if (!files.length) return;
  return runImport('正在替换文稿', [files[0]], progress => replaceProgramPages(ev,item,files[0],progress));
}

async function replaceProgramPages(ev: Show, item: Item, source: string, progress: Progress, undoFolder?:()=>void) {
  const type = item.type as 'ppt' | 'pdf';
  // 和导入时一样保留独立副本，下一次选同名文件仍能比对旧版本。
  progress.stage('正在复制到素材库…');
  let path: string;
  try { path = await ensureLocalMedia(source, type); }
  catch (err) { toast('替换失败，原文件已保留：' + err); return; }
  const oldPath = item.path;
  if(undoFolder && path===oldPath)throw Error('新旧文稿指向同一份素材，无法安全对比');
  const matches = (it: Item) => it.path === oldPath && it.type === type && it.servicePart === item.servicePart
    && (!undoFolder || it.folderDocId===item.folderDocId);
  const original = ev.items.filter(matches);
  if (!original.includes(item)) return;
  progress.stage(documentPhase(type));
  const snapshot = ev.items.slice();
  let pages: number;
  let plan;
  let candidate;
  try {
    if (type === 'pdf') candidate = await preparePdfReplacement(path);
    pages = candidate ? candidate.pages : await pptPages(path);
    if (!pages) return toast('新文件没有可显示的页面，已取消替换');
    plan = await reviewReplacement([ev], matches, {
      oldPath, newPath: path, newType: type, newPages: pages, progress, labels: candidate?.labels, preview:candidate?.preview,
    });
    if (!plan) return;
    const copy=await archiveDocument(oldPath);
    if (ev !== curEvent() || ev.items.length !== snapshot.length || snapshot.some((it, i) => it !== ev.items[i])
        || original.some(it => !matches(it))) {
      return toast('节目已变动，请重新替换');
    }
    const pending = programTransition();
    if(undoFolder && original.some(it=>it.id===activeItemId||it.id===sharedStandby().id||pending?.phase==='loading'&&it.id===pending.id)){
      throw Error('请先切离正在播放、预选或加载的文稿');
    }
    if (item.servicePart && original.some(it => it.id === activeItemId || (pending?.phase === 'loading' && it.id === pending.id))) {
      return toast('请先切离正在播放或加载的环节');
    }
    if(!backupBeforeReplacement([ev],programCaption(item),{path:oldPath,copy}))return;
    candidate?.commit();
  } catch (err) {
    if(undoFolder)throw err;
    return toast('替换失败，原节目单已保留：' + ((err as Error)?.message || err), 6000);
  } finally { candidate?.dispose(); }
  const base = fileName(source).replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{12,24}_/i, '') || fileName(source).replace(/\.[^.]+$/, '');
  const result = replaceDocumentPages(ev.items, matches,
    {path, type, pages, name: p => pages > 1 ? `${base} · ${p + 1}/${pages}` : base}, genId, plan);
  if(undoFolder){
    for(const group of result.groups)for(const kept of group.kept)kept.folderDocId=item.folderDocId;
    const next=events.map(e=>e===ev?{...ev,items:result.items}:e);
    if(!persistProgram(next,currentId,false))throw Error('保存空间不足，原节目单已保留');
  }
  const restore = applyDocumentReplacement(ev, result);
  pushUndo('替换文稿「' + base + '」', () => {
    restore();
    undoFolder?.();
    save();
    renderEvents();
    renderItems({soft: false});
    updateNowBar();
    syncSelectionUi();
  });
  save();
  renderEvents();
  renderItems({ soft: false });
  updateNowBar();
  syncSelectionUi();
  const tip = result.shortened ? '，页数减少，请核对穿插位置' : '，已保留穿插顺序';
  toast(`已替换为新${TYPE_META[type]?.label || '文档'}（${pages} 页）${tip}。可在「演出管理 → 历史版本」恢复`, 5000);
  return path;
}

/** 音视频/图片：替换文件，同步更新路径与文件名，保留条目位置、备注与倒计时 */
async function relinkMediaAtItem(item: Item) {
  const ev = curEvent();
  if (!ev || !item?.path) return;
  const type = item.type;
  const filters = type === 'audio'
    ? [{ name: '音频', extensions: AUDIO_EXT }]
    : type === 'video'
      ? [{ name: '视频', extensions: VIDEO_EXT }]
      : type === 'image'
        ? [{ name: '图片', extensions: IMAGE_EXT }]
        : null;
  if (!filters) return;
  const label = type === 'video' ? '视频' : type === 'audio' ? '音乐' : '图片';
  const oldPath = item.path;
  const oldName = item.name || fileName(oldPath);
  const files = await pickFiles(filters, `替换${label}「${oldName}」`);
  if (!files.length) return;
  const source = files[0];
  let path = source;
  if (item.servicePart) {
    try { path = await ensureLocalMedia(source, type as 'audio' | 'video' | 'image'); }
    catch (err) { toast('替换失败，原文件已保留：' + err); return; }
  }
  const oldSnapshot = {
    path: oldPath,
    name: item.name,
    duration: item.duration,
    startAt: item.startAt,
  };
  const cleanName = fileName(source).replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{12,24}_/i, '') || fileName(source).replace(/\.[^.]+$/, '');
  const changedPath = path !== oldPath;
  item.path = path;
  item.name = cleanName || fileName(source);
  if (changedPath && (type === 'audio' || type === 'video')) {
    delete item.duration;
    delete item.startAt;
  }
  try {
    await refreshMediaExists([path]);
  } catch { /* ignore */ }
  save();
  renderItems({ soft: false });
  updateNowBar();
  pushUndo(`替换${label}「${oldName} → ${item.name}」`, () => {
    item.path = oldSnapshot.path;
    item.name = oldSnapshot.name;
    if (oldSnapshot.duration !== undefined) item.duration = oldSnapshot.duration;
    else delete item.duration;
    if (oldSnapshot.startAt !== undefined) item.startAt = oldSnapshot.startAt;
    else delete item.startAt;
    save();
    renderItems({ soft: false });
    updateNowBar();
  });
  toast(`已替换${label}：${item.name}`, 2400);
}

let missingPaintToken = 0;
function paintProgramMissing() {
  const box = $('pg-items');
  if (!box) return;
  const byId = new Map((curEvent()?.items || []).map(item => [item.id, item]));
  box.querySelectorAll<HTMLElement>('.pg-item').forEach((row) => {
    const id = row.dataset.id;
    const it = byId.get(id);
    const path = it?.path;
    const miss = !!(path && getMediaMeta(path)?.exists === false);
    row.classList.toggle('is-missing', miss);
    let badge = row.querySelector<HTMLElement>('.pg-missing-badge');
    if (miss && !badge) {
      badge = document.createElement('span');
      badge.className = 'pg-missing-badge';
      badge.textContent = '文件缺失';
      badge.title = '电脑上找不到这个文件（被移动、改名或 U 盘没插）。点「重选/替换」修复';
      (row.querySelector<HTMLElement>('.pg-caption') || row.querySelector<HTMLElement>('.pg-main') || row).appendChild(badge);
    } else if (!miss && badge) {
      badge.remove();
    }
  });
}

function scheduleProgramMissingCheck() {
  const ev = curEvent();
  const paths = (ev?.items || [])
    .map((it) => String(it?.path || '').trim())
    .filter((p) => p && !/^(https?:|data:|blob:)/i.test(p));
  if (!paths.length) {
    paintProgramMissing();
    return;
  }
  const token = ++missingPaintToken;
  const run = () => {
    refreshMediaExists(paths).then(() => {
      if (token !== missingPaintToken) return;
      paintProgramMissing();
      syncStandby();
      updateNowBar();
    }).catch(() => {});
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1800 });
  else setTimeout(run, 280);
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
  const setActive = (on: boolean) => {
    if (!on) {
      dragDepth = 0;
      document.querySelectorAll<HTMLElement>('.pg-drop-active').forEach((el) => el.classList.remove('pg-drop-active'));
      return;
    }
    const tab = getActiveModule();
    if (!DROP_MODS.has(tab)) return;
    const activePanel = document.querySelector<HTMLElement>('.panel.active') || panel;
    activePanel.classList.add('pg-drop-active');
    if (tab === 'program') box.classList.add('pg-drop-active');
  };
  const clearDropStyle = () => setActive(false);

  /** 节目单接收拖入的文件（只有当前在节目单页时才走这里） */
  const ingestPaths = async (paths: string[]) => {
    const list = (paths || []).filter(Boolean);
    clearDropStyle();
    if (!list.length) return;
    const n = await addFilesToProgram(list);
    if (n) toast(`拖拽导入 ${n} 条节目 · 双击左上角序号可改顺序`);
  };

  /** 按当前所在页分流：节目单收全部；音频/视频/PPT/PDF/歌词各进自己的库 */
  const routeDrop = (paths: string[]) => {
    const list = (paths || []).filter(Boolean);
    clearDropStyle();
    if (!list.length || importInProgress()) return;
    if (dropServiceFiles(list)) return;
    if (document.body.classList.contains('live-locked')) return toast('现场锁已开启，不能拖入节目');
    const tab = getActiveModule();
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
    if (dragDepth === 0 || !panel.contains(e.relatedTarget as Node | null)) clearDropStyle();
  });
  panel.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearDropStyle();
    const files = [...(e.dataTransfer?.files || [])];
    const paths = files.map((f: File & {path?: string}) => f.path || f.name).filter((p) => p && /[\\/]/.test(p));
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
let onAirImportAck = false;

async function prepareProgramFiles(files: string[], forcedType: Media | null, copy: boolean) {
  return runImport('正在导入节目单',files,async progress=>{
    const built = [];
    for (const [index,path] of files.entries()) {
      const type = forcedType || detectMediaType(path);
      if (!type) {
        toast('跳过不支持的格式：'+fileName(path));
        continue;
      }
      progress.file(index,copy ? '正在复制到素材库…' : documentPhase(type));
      let local = path;
      if (copy) {
        try { local = await ensureLocalMedia(path,type); }
        catch (err) {
          toast(`复制失败：${fileName(path)}（${(err as Error)?.message || err}）`,6000);
          continue;
        }
      }
      progress.stage(documentPhase(type));
      built.push(...await buildMediaItems(local,type));
    }
    return built;
  });
}

export async function addFilesToProgram(
  paths: string[],
  forcedType: Media | null = null,
  targetEvent: Show | null = null,
  opts: { afterItemId?: Id } = {},
) {
  const ev = targetEvent || ensureCurrentEvent();
  const list = (paths || []).filter(Boolean);
  if (!list.length) return 0;
  if (document.body.classList.contains('live-locked')) {
    toast('已开启现场锁 · 导入/拖入请先 Ctrl+L 解锁', 2800);
    return 0;
  }
  if (isOutputWindowOpen() && !onAirImportAck) {
    const ok = await uiConfirm(
      '大屏已开：导入会改动节目时间轴（输出画面不会自动断开）。确定继续？',
      { title: '走台中导入', okText: '继续导入', cancelText: '取消' },
    );
    if (!ok) return 0;
    onAirImportAck = true;
  }
  const built = await prepareProgramFiles(list,forcedType,true);
  if (!built?.length) return 0;
  let at: number | null;
  if (opts?.afterItemId) {
    const anchorIdx = ev.items.findIndex((it) => it.id === opts.afterItemId);
    if (anchorIdx < 0) {
      toast('原位置节目已变动，已取消插入，避免顺序错乱', 4500);
      return 0;
    }
    const anchorPart = ev.items[anchorIdx].servicePart;
    if (anchorPart) {
      for (const it of built) {
        if (!it.servicePart) it.servicePart = anchorPart;
      }
    }
    at = anchorIdx + 1;
  } else {
    at = await resolveInsertIndex(ev, built.length);
    if (at == null) return 0;
  }
  const n = commitInsertion(ev, built, at, !!opts.afterItemId);
  if (opts.afterItemId) toast(`已在第 #${at} 项后插入 ${n} 条 · 可点撤销`, 3200);
  else if (isOutputWindowOpen()) toast(`已加入 ${n} 条 · 大屏未断，时间轴已变`, 2600);
  return n;
}

function commitInsertion(ev: Show, built: Item[], at: number, reveal: boolean) {
  insertItemsAt(ev, built, at);
  const n = built.length;
  const insertedIds = new Set(built.map((it) => it.id));
  const eventId = ev.id;
  pushUndo(`插入 ${n} 条节目`, () => {
    const target = events.find((event) => event.id === eventId);
    if (!target) return;
    target.items = target.items.filter((it) => !insertedIds.has(it.id));
    if (activeItemId && insertedIds.has(activeItemId)) activeItemId = null;
    insertedIds.forEach((id) => selectedIds.delete(id));
    save();
    renderEvents();
    if (target.id === currentId) {
      renderItems();
      updateNowBar();
    }
  });
  save();
  renderEvents();
  if (ev.id === currentId) {
    renderItems();
    updateNowBar();
    if (reveal && built[0]?.id) {
      const firstRow = $('pg-items')?.querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(String(built[0].id))}"]`);
      firstRow?.scrollIntoView({ block: 'nearest' });
      if (firstRow) showCardFeedback(firstRow, 'pg-moved');
    }
  }
  return n;
}

/** 只更新高亮，避免整表重绘 + 重刷缩略图（切换卡顿主因） */
function paintActiveState() {
  syncOutline(true);
  const box = $('pg-items');
  if (!box) return;
  const rows = box.querySelectorAll<HTMLElement>('.pg-item');
  if (!rows.length) {
    renderItems();
    return;
  }
  const aidx = activeIndex();
  const guardOn = isReplayGuardOn();
  rows.forEach((el, i) => {
    const on = el.dataset.id === activeItemId;
    const played = guardOn && !on && isItemPlayed(el.dataset.id);
    el.classList.toggle('active', on);
    el.classList.toggle('done', aidx >= 0 && i < aidx);
    el.classList.toggle('is-played', played);
    let badge = el.querySelector('.pg-played-badge');
    if (played) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'pg-played-badge';
        badge.textContent = '✓ 已播';
        (el.querySelector('.pg-thumb') || el).appendChild(badge);
      }
    } else if (badge) {
      badge.remove();
    }
  });
}

/** 播放当前条；若还没选则播第一条。音乐正在播时改为暂停/继续 */
export function programGo() {
  if (routeInterruption(0)) return true;
  return activateProgramGo();
}

// 顶栏、现场操作区、Pad 共用同一入口，临时内容优先消费翻页。
function routeInterruption(delta: number) {
  const request = {delta, handled:false};
  emitBus('sp:program-transport', request);
  return request.handled;
}

/** 上一条 / 下一条并立即播放（演出走台核心；音画分离开启时自动跳过音频条） */
export function programStep(delta: number) {
  if (routeInterruption(delta)) return true;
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
export function programInsertItems(items: Item[], { play = false, focus = true } = {}): InsertResult {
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
  const cached = save();
  renderItems({ soft: false });
  updateNowBar();
  // 从歌词/视频等模块加入时，跳到节目单才能看见
  if (focus) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'program' }));
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.pg-item[data-id="${items[0]?.id}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }
  if (!cached) return { ok: false, reason: 'cache', inMemory: true };
  if (play && items[0]) activate(items[0]);
  else if (items[0]) {
    // 标成当前条（不高亮投屏），方便用户确认已入库
    activeItemId = items[0].id;
    renderItems({ soft: true });
    updateNowBar();
  }
  return { ok: true, items, eventName: ev.name || '本场演出', index: at + 1 };
}

function updatePreviewNext(ev: Show | undefined, nextIdx: number) {
  const wrap = $('preview-next');
  const txt = $('preview-next-text');
  if (!wrap || !txt) return;
  const items = ev?.items || [];
  const next = items[nextIdx];
  if (!next) {
    wrap.classList.add('hidden');
    return;
  }
  const meta = TYPE_META[next.type!]?.label || next.type || '';
  const note = (next.note || '').trim();
  const missing = !!next.path && getMediaMeta(next.path)?.exists === false;
  wrap.classList.toggle('is-missing', missing);
  wrap.querySelector<HTMLElement>('.preview-next-tag')!.textContent = missing ? '缺失' : 'NEXT';
  txt.textContent = `#${nextIdx + 1} [${meta}] ${next.name || '未命名'}${note ? ' · ' + note : ''}`;
  wrap.title = `下一条：${txt.textContent}（点击切到下一条 / Enter）`;
  wrap.classList.remove('hidden');
}

function updateNowBar() {
  paintService();
  const now = $('pg-now');
  const ev = curEvent();
  if (!now) return;
  const stuck = stuckCueSummary(ev);
  const cue = stuck || nextCueSummary(ev);
  const cueHtml = cue
    ? `<button type="button" class="pg-now-cue${stuck ? ' is-stuck' : ''}" id="pg-now-cue" title="${stuck ? '定时到点但未开播 · 点击立即开播' : '点击编辑该条定时开播'}">${esc(cue.label)}</button>`
    : '';
  const lobby = nextLobbySummary(ev);
  const lobbyHtml = lobby
    ? `<button type="button" class="pg-now-lobby${lobby.due ? ' is-due' : ''}" id="pg-now-lobby" title="点击打开开场页设置">${esc(lobby.label)}</button>`
    : '';
  const tallyHtml = '<button type="button" id="pg-now-tally" class="pg-now-tally is-off" title="扩展屏状态（未投屏时可点恢复）">未投屏</button>';
  const walkHtml = '<span id="pg-now-walk" class="pg-now-walk hidden" title="本条走台用时">⏱</span>';
  const remainHtml = '<span id="pg-now-remain" class="pg-now-remain hidden" title="当前音/视频剩余">剩</span>';
  const bindNowChips = () => {
    $('pg-now-lobby')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const panel = $('pg-lobby-panel');
      if (panel?.classList.contains('hidden')) $('pg-lobby-toggle')?.click();
      else panel?.scrollIntoView({ block: 'nearest' });
    });
    $('pg-now-cue')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = cue?.item;
      if (!item) return;
      if (stuck) {
        activate(item);
        return;
      }
      const row = document.querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(item.id as string)}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      editItemCue(item);
    });
    $('pg-now-tally')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const tally = $('pg-now-tally');
      if (!tally) return;
      // 未投屏 / 断屏 → 恢复输出；黑屏 / 冻结 → 一键恢复观众画面
      if (tally.classList.contains('is-off') || tally.classList.contains('is-dropped')) {
        document.dispatchEvent(new CustomEvent('sp:open-output', { detail: { fullscreen: true } }));
        return;
      }
      if (tally.classList.contains('is-black') || tally.classList.contains('is-frozen')) {
        document.dispatchEvent(new CustomEvent('sp:restore-output-view'));
      }
    });
    $('pg-now-mode')?.addEventListener('click', (e) => {
      e.stopPropagation();
      cyclePgAudioMode();
      updateNowBar();
    });
    $('pg-now-notes')?.addEventListener('click', (e) => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent('sp:focus-stage-notes'));
    });
    $('pg-now-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      programStep(1);
    });
    $('pg-now-end')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const first = ev!.items[programStepIndex(ev!.items, -1, 1)];
      if (first) activate(first);
      else toast('节目单为空');
    });
  };
  if (!ev?.items.length) {
    now.innerHTML = `<div class="pg-now-main">
        <span class="pg-now-empty">等待播放</span>
        ${tallyHtml}
      </div>
      <div class="pg-now-sub">${lobbyHtml}${cueHtml}</div>`;
    bindNowChips();
    updatePreviewNext(ev, -1);
    document.dispatchEvent(new CustomEvent('sp:onair-refresh'));
    return;
  }
  const idx = activeIndex();
  const total = ev.items.length;
  const nextIdx = programStepIndex(ev.items, idx, 1);
  const sermonEnd = sermonBoundary(ev, idx, nextIdx);
  const next = ev.items[nextIdx];
  const nextLabel = next?.path && getMediaMeta(next.path)?.exists === false ? '文件缺失' : 'NEXT';
  updatePreviewNext(ev, sermonEnd ? -1 : nextIdx);
  if (idx < 0) {
    const intro = !next ? '音画分离 · 请直接选择背景音乐' : nextLabel === 'NEXT'
      ? '准备就绪 · Enter 开始第 ' + (nextIdx + 1) + ' 条' : '首条文件缺失 · 请先自检';
    now.innerHTML = `<div class="pg-now-main">
        <span class="pg-now-meta">共 ${total} 条</span>
        <span class="pg-now-title">${intro}</span>
        ${tallyHtml}
      </div>
      <div class="pg-now-sub">
        ${walkHtml}${remainHtml}
        ${next ? `<button type="button" class="pg-now-next" id="pg-now-next" title="点击开始播放（Enter）">${nextLabel} · #${nextIdx + 1} ${esc(next.name || '未命名')}</button>` : ''}
        ${lobbyHtml}${cueHtml}
      </div>`;
    bindNowChips();
    document.dispatchEvent(new CustomEvent('sp:onair-refresh'));
    return;
  }
  const it = ev.items[idx];
  const meta = TYPE_META[it.type!] || { label: '?', color: '#888' };
  const pageHint = (it.type === 'ppt' || it.type === 'pdf') && it.pages
    ? ` · ${ (it.page ?? 0) + 1}/${it.pages}`
    : it.type === 'blank'
      ? (it.blankKind === 'prayer' ? ' · 内置主祷文' : it.blankKind === 'lyric' ? ` · 歌词段${it.lyricIndex != null ? it.lyricIndex : ''}` : ' · 歌名片')
      : '';
  const noteText = (it.note || '').trim();
  const pushOff = it.type === 'audio' && !$('audio-auto-push')?.checked;
  const pushHint = pushOff
    ? '<span class="pg-now-push-hint" title="音频页可勾选「允许投屏」推标题卡/歌词；或用歌词模块上大屏">仅后台出声</span>'
    : '';
  const missMeta = it.path ? getMediaMeta(it.path) : null;
  const missHint = missMeta && missMeta.exists === false
    ? '<button type="button" class="pg-now-miss" id="pg-now-miss" title="本条文件在电脑上找不到 · 点击重选本地文件">⚠ 缺失 · 重选</button>'
    : '';
  const pagesLeft = (it.type === 'ppt' || it.type === 'pdf') && Number(it.pages) > 0
    ? Math.max(0, Number(it.pages) - ((it.page ?? 0) + 1))
    : -1;
  const onLastPage = pagesLeft === 0;
  const lastPageHtml = sermonEnd ? '' : onLastPage
    ? '<button type="button" class="pg-now-lastpage" id="pg-now-lastpage" title="已到文稿末页 · 点击切下一条（Enter）">末页 · 下一条</button>'
    : (pagesLeft === 2 || pagesLeft === 3)
      ? `<span class="pg-now-pages-left" title="文稿还剩 ${pagesLeft} 页，可预备下一条">剩 ${pagesLeft} 页</span>`
      : '';
  const loopOn = it.type === 'video' && it.path && isVideoLoop(it.path);
  const loopHtml = loopOn
    ? '<button type="button" class="pg-now-loop" id="pg-now-loop" title="本视频循环中 · 点击关闭循环">↻ 循环中</button>'
    : '';
  let lyricsHtml = '';
  if (it.type === 'lyrics') {
    const lp = getLyricsLiveProgress();
    if (lp?.atEnd) {
      lyricsHtml = '<button type="button" class="pg-now-lastpage" id="pg-now-lyrics-end" title="歌词已到末句 · 点击切下一条（Enter）">末句 · 下一条</button>';
    } else if (lp && (lp.remaining === 2 || lp.remaining === 3)) {
      lyricsHtml = `<span class="pg-now-pages-left" title="歌词还剩 ${lp.remaining} ${lp.mode === 'page' ? '段' : '行'}">剩 ${lp.remaining} ${lp.mode === 'page' ? '段' : '行'}</span>`;
    }
  }
  const startAtSec = it.type === 'audio' ? Math.max(0, Number(it.startAt) || 0) : 0;
  const startAtHtml = startAtSec > 0
    ? `<span class="pg-now-startat" title="本曲从 ${fmtTime(startAtSec)} 起播（非曲头）">起播 ${fmtTime(startAtSec)}</span>`
    : '';
  const pendingNext = getPendingNextAll();
  const nextAllHtml = pendingNext
    ? `<button type="button" class="pg-now-nextall" id="pg-now-nextall-cancel" title="音乐已播完，即将自动切到下一条 · 点击取消">取消切条</button>`
    : '';
  const offlineHtml = offlineFireHint
    ? `<button type="button" class="pg-now-offline" id="pg-now-offline" title="内容已触发但大屏未开 · 点击全屏输出">${esc(offlineFireHint)}</button>`
    : '';
  const mode = getPgAudioMode();
  const modeHtml = mode !== 'stop'
    ? `<button type="button" class="pg-now-mode${mode === 'next-all' ? ' is-warn' : ''}" id="pg-now-mode" title="音乐播完策略（点击切换）">${esc(pgAudioModeLabel())}</button>`
    : '';
  const notesN = getStageNotesCount();
  const notesHtml = (getSplitAvMode() || notesN > 0)
    ? `<button type="button" class="pg-now-notes${notesN > 0 ? ' has-notes' : ''}" id="pg-now-notes" title="演出备忘">${notesN > 0 ? `备忘 ${notesN}` : '备忘'}</button>`
    : '';
  const noteBtnTitle = noteText || '编辑本条备注';
  now.innerHTML = `
    <div class="pg-now-main">
      <span class="pg-now-meta" style="color:${meta.color}">${idx + 1}/${total} · ${meta.label}${pageHint}</span>
      <button type="button" id="pg-now-locate" class="pg-now-title" title="定位当前节目 · ${esc(it.name)}（不重新播放）"><span>${esc(it.name)}</span><small>定位</small></button>
      ${missHint}${pushHint}${tallyHtml}
      <button type="button" class="mini-btn pg-now-note-btn" id="pg-now-note" title="${esc(noteBtnTitle)}">${noteText ? '备' : '备注'}</button>
    </div>
    <div class="pg-now-sub">
      ${walkHtml}${remainHtml}
      ${sermonEnd ? '<span class="pg-now-pages-left">证道末页 · 请在流程栏选择下一环节</span>' : next
        ? `<button type="button" class="pg-now-next" id="pg-now-next" title="点击播放下一条（Enter）">${nextLabel} · #${nextIdx + 1} ${esc(next.name)}</button>`
        : `<button type="button" class="pg-now-next is-end" id="pg-now-end" title="已到末条：点此回第一条 / 右键开场页">末条 · 回第一条</button>`}
      ${startAtHtml}${nextAllHtml}${offlineHtml}${lastPageHtml}${lyricsHtml}${loopHtml}${modeHtml}${notesHtml}
      ${noteText ? `<span class="pg-now-note has-text" title="${esc(noteText)}">${esc(noteText)}</span>` : ''}
      ${lobbyHtml}${cueHtml}
    </div>`;
  $('pg-now-locate').onclick = e => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement).blur();
    revealProgramItem(it.id);
  };
  $('pg-now-note')?.addEventListener('click', (e) => {
    e.stopPropagation();
    editItemNote(it);
  });
  $('pg-now-miss')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (it.type === 'ppt' || it.type === 'pdf') replaceDocAtItem(it);
    else relinkMediaAtItem(it);
  });
  $('pg-now-lastpage')?.addEventListener('click', (e) => {
    e.stopPropagation();
    programStep(1);
  });
  $('pg-now-lyrics-end')?.addEventListener('click', (e) => {
    e.stopPropagation();
    programStep(1);
  });
  $('pg-now-loop')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!it.path) return;
    const on = toggleVideoLoopByPath(it.path);
    toast(on ? '已开启本视频循环' : '已关闭本视频循环', 1800);
    updateNowBar();
  });
  $('pg-now-nextall-cancel')?.addEventListener('click', (e) => {
    e.stopPropagation();
    cancelPendingNextAll();
    updateNowBar();
  });
  $('pg-now-offline')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.dispatchEvent(new CustomEvent('sp:open-output', { detail: { fullscreen: true } }));
  });
  bindNowChips();
  document.dispatchEvent(new CustomEvent('sp:onair-refresh'));
  syncWalkTimes();
  syncItemRemain();
}

function scrollActiveIntoView() {
  const el = document.querySelector<HTMLElement>('.pg-item.active');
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
  $('pg-folder-sync')?.dispatchEvent(new Event('folder-change'));
  paintService();
  const box = $('program-events');
  if (!box) return;
  if (!events.length) {
    box.innerHTML = '<div class="empty-tip">暂无演出<br/><span style="font-size:11.5px;opacity:.75">点「演出管理 → 新建演出」或直接导入节目</span></div>';
    return;
  }
  box.innerHTML = events.filter(e => !!e.service === !!curEvent()?.service).map((e) => {
    const sess = String(e.service?.session || '').trim();
    const shortName = sess && String(e.name || '').endsWith(' · ' + sess)
      ? e.name.slice(0, -(sess.length + 3))
      : e.name;
    return `
    <div class="file-item ${e.id === currentId ? 'active' : ''}" data-id="${esc(e.id)}">
      <svg class="ui-icon" aria-hidden="true"><use href="#ic-calendar"/></svg>
      <span class="fi-name" title="${esc(e.name)}">${esc(shortName)}</span>
      ${sess ? `<span class="fi-session" title="${esc(sess)}">${esc(sess)}</span>` : ''}
      <span class="fi-badge">${(e.items || []).length}项</span>
      <button type="button" class="fi-del" data-act="del" title="删除本场演出">✕</button>
    </div>`;
  }).join('');
}

function setViewMode(mode: string) {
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
  for (const mode of ['list', 'grid']) {
    const button = $('pg-view-' + mode);
    button?.classList.toggle('active', viewMode === mode);
    button?.setAttribute('aria-pressed', String(viewMode === mode));
  }
  const bar = $('pg-zoom-bar');
  if (bar) bar.classList.toggle('hidden', viewMode === 'list');
}

function setCardZoom(v: number) {
  cardZoom = v === 0 ? 0 : Math.min(420, Math.max(140, Number(v) || 260));
  lsSet(LS_ZOOM, cardZoom);
  applyCardZoom();
}

function applyCardZoom() {
  const box = $('pg-items');
  if (!box) return;
  box.classList.toggle('auto-size', !cardZoom);
  box.style.setProperty('--pg-card-w', `${cardZoom || 260}px`);
  const panel = $('panel-program');
  if (panel) {
    if (cardZoom) panel.style.setProperty('--room-card-w', `${cardZoom}px`);
    else panel.style.removeProperty('--room-card-w');
  }
  const zoom = $('pg-zoom');
  if (zoom) {
    zoom.value = String(cardZoom || 260);
    zoom.setAttribute('aria-valuetext', cardZoom ? `${cardZoom} 像素` : '自动');
  }
  const val = $('pg-zoom-val');
  if (val) val.textContent = cardZoom ? String(cardZoom) : '自动';
  document.querySelectorAll<HTMLElement>('.pg-zoom-preset').forEach((btn) => {
    const active = Math.abs(+btn.dataset.zoom! - cardZoom) < 12;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
}

/** 条目顺序未变时只改文案/状态，保留缩略图 DOM */
function trySoftRefreshItems() {
  const ev = curEvent();
  const box = $('pg-items');
  if (!box || !ev) return false;
  const items = Array.isArray(ev.items) ? ev.items : [];
  const rows = [...box.querySelectorAll<HTMLElement>('.pg-item')];
  if (!items.length || rows.length !== items.length) return false;
  if (!rows.every((r, i) => r.dataset.id === items[i].id)) return false;
  const isGrid = viewMode === 'grid';
  // 列表/网格 DOM 结构不同，不能软刷
  if (isGrid !== rows[0].classList.contains('card')) return false;

  const aidx = activeIndex();
  items.forEach((it, i) => {
    const row = rows[i];
    row.classList.toggle('plan-skipped',!!isSkipped(it));
    row.classList.toggle('active', it.id === activeItemId);
    row.classList.toggle('done', aidx >= 0 && i < aidx);
    const meta = TYPE_META[it.type!] || { icon: '▪', label: '', color: '#888' };
    const pageBadge = itemPageBadge(it);
    const partTitle = it.servicePart && partLabel(it.servicePart, ev?.service?.kind, ev?.service?.parts);
    const displayName = (partTitle ? partTitle + ' · ' : '') + programCaption(it);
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
        if (+it.fadeIn! > 0) bits.push(`渐起${+it.fadeIn!}s`);
        if (+it.fadeOut! > 0) bits.push(`渐弱${+it.fadeOut!}s`);
        if (it.vocalCancel) bits.push('仅伴奏');
        if (it.loop === 'one' || it.loop === true) bits.push('单曲循环');
        if (it.loop === 'stop') bits.push('播完即停');
        return bits.join(' · ');
      })()
      : '';
    const subHint = lyricHint || audioHint;
    const noteShow = noteText || subHint || '无备注';

    const numEl = row.querySelector<HTMLElement>('.pg-corner-num, .pg-num');
    if (numEl && numEl.textContent !== String(i + 1)) numEl.textContent = String(i + 1);

    const nameEl = row.querySelector<HTMLElement>('.pg-name');
    if (nameEl) {
      const short = isGrid && displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
      if (nameEl.textContent !== short) nameEl.textContent = short;
      nameEl.title = isGrid
        ? `${displayName}${noteText ? ' · ' + noteText : ''}${subHint ? ' · ' + subHint : ''}`
        : (it.path || displayName);
    }

    const noteEl = row.querySelector<HTMLElement>('.pg-note');
    if (noteEl) {
      noteEl.textContent = noteShow;
      noteEl.title = noteShow;
      noteEl.classList.toggle('has-text', !!(noteText || subHint));
      noteEl.classList.toggle('is-empty', !(noteText || subHint));
    }

    const tag = row.querySelector<HTMLElement>('.pg-corner-tag');
    if (tag) {
      tag.textContent = `${meta.label}${pageBadge ? ' · ' + pageBadge : ''}`;
      tag.style.color = meta.color;
    }
    const pageEl = row.querySelector<HTMLElement>('.pg-page');
    if (pageEl) pageEl.textContent = pageBadge || '';

    const cue = row.querySelector<HTMLElement>('.pg-cue');
    if (cue) cue.classList.toggle('hidden', !it.cueTime);
  });
  syncItemRemain();
  syncCueCountdowns();
  syncPlayGoBtn();
  return true;
}

function itemPageBadge(it: Item) {
  if ((it.type === 'ppt' || it.type === 'pdf') && it.pages != null) {
    return `${(it.page ?? 0) + 1}/${it.pages}`;
  }
  if (it.type === 'blank') {
    return it.blankKind === 'prayer' ? '主祷文' : it.blankKind === 'lyric' ? `歌词${it.lyricIndex != null ? it.lyricIndex : ''}` : '歌名';
  }
  if (it.type === 'lyrics') {
    if (Number.isInteger(it.sectionIndex) && Number(it.totalSections) > 1) {
      const kind = /^经文/.test(String(it.sectionLabel || '')) ? '经文' : '歌词';
      return `${kind} · ${it.sectionIndex! + 1}/${it.totalSections}`;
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
    if ((it.pageTotal as number) > 1) return `${it.pageIndex || 1}/${it.pageTotal}`;
    return it.ref || '经文';
  }
  return fileExt(it.path);
}

/**
 * 单条节目的 HTML。序号/状态（active、done）与剩余时间由 patchRow / syncItemRemain 补，
 * 因此 itemRowHtml(it, 0, '') 可作为「内容签名」：签名不变的行直接复用 DOM（连同缩略图）
 */
function itemRowHtml(it: Item, i: number, state: string, isGrid: boolean) {
  const meta = TYPE_META[it.type!] || { icon: '▪', label: '', color: '#888' };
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
      if (+it.fadeIn! > 0) bits.push(`渐起${+it.fadeIn!}s`);
      if (+it.fadeOut! > 0) bits.push(`渐弱${+it.fadeOut!}s`);
      if (it.vocalCancel) bits.push('仅伴奏');
      if (it.loop === 'one' || it.loop === true) bits.push('单曲循环');
      if (it.loop === 'stop') bits.push('播完即停');
      return bits.join(' · ');
    })()
    : '';
  const subHint = lyricHint || audioHint;
  const noteShow = noteText || subHint || '无备注';
  const noteCls = (noteText || subHint) ? 'pg-note has-text' : 'pg-note is-empty';
  const curEv = curEvent();
  const partTitle = it.servicePart && partLabel(it.servicePart, curEv?.service?.kind, curEv?.service?.parts);
  const displayName = (partTitle ? partTitle + ' · ' : '') + programCaption(it);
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

  if (isGrid) {
    const shortName = displayName.length > 28 ? `${displayName.slice(0, 26)}…` : displayName;
    return `
    <div class="pg-item card ${state}" data-id="${it.id}" title="${esc(displayName)}${noteText ? ' · ' + esc(noteText) : ''}${subHint ? ' · ' + esc(subHint) : ''}">
      <div class="pg-thumb" data-thumb-for="${it.id}">
        <span class="pg-thumb-ph">${meta.icon || '▪'}</span>
        <span class="pg-corner-num" title="拖动序号排序 · 双击指定位置">${i + 1}</span>
        <span class="pg-corner-tag" style="color:${meta.color}">${meta.label}${pageBadge ? ' · ' + esc(pageBadge) : ''}</span>
      </div>
      <div class="pg-caption">
        <div class="pg-caption-row">
          <span class="pg-check" aria-hidden="true"></span>
          <span class="pg-name">${esc(shortName)}</span>
          ${remainSlot}
          ${cueSlot}
          <span class="pg-walk hidden" title="走台用时"></span>
        </div>
        ${seekSlot}
        <div class="pg-card-foot">
          <span class="${noteCls}" title="${esc(noteShow)}">${esc(noteShow)}</span>
          ${cardTools}
        </div>
      </div>
    </div>`;
  }

  return `
  <div class="pg-item ${state}" data-id="${it.id}">
    <span class="pg-check" aria-hidden="true"></span>
    <span class="pg-num" title="拖动序号排序 · 双击指定位置">${i + 1}</span>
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
    ${cardTools}
  </div>`;
}

/** 只改序号与 active/done 状态（复用行在重排后调用） */
function patchRowPosition(row: HTMLElement, it: Item, i: number, aidx: number) {
  row.classList.toggle('plan-skipped',!!isSkipped(it));
  row.classList.toggle('active', it.id === activeItemId);
  row.classList.toggle('done', aidx >= 0 && i < aidx);
  row.classList.toggle('is-selected', selectedIds.has(it.id));
  const numEl = row.querySelector<HTMLElement>('.pg-corner-num, .pg-num');
  if (numEl && numEl.textContent !== String(i + 1)) numEl.textContent = String(i + 1);
}

async function removeOutlineGroup(g: Group, valid: () => boolean) {
  if (!(await uiConfirm(`从节目单移除「${g.title}」共 ${g.count} 项？\n原文件会保留，可按 Ctrl+Z 撤销。`, {
    title: '移除整组节目', okText: '移除整组', danger: true,
  })) || !valid()) return;
  const ev = curEvent()!;
  rememberBatch(`移除「${g.title}」（${g.count} 项）`, ev, ev.items.slice(g.start, g.end));
  ev.items.splice(g.start, g.count);
  if (g.ids.includes(activeItemId)) activeItemId = null;
  save();
}

async function transferOutlineGroup(g: Group, copy: boolean, valid: () => boolean) {
  const srcEv = curEvent()!;
  const verb = copy ? '复制' : '移动';
  const dstEv = await pickTargetProgramEvent({
    title: `${verb}「${g.title}」到哪个节目单？`,
    excludeId: srcEv.id,
    alwaysPrompt: true,
  });
  if (!dstEv || dstEv.id === srcEv.id || !valid() || srcEv !== curEvent() || !events.includes(dstEv)) return;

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

  const srcId = srcEv.id;
  const dstId = dstEv.id;
  const start = g.start;
  pushUndo(`${verb}「${g.title}」到「${dstEv.name || '节目单'}」`, () => {
    const s = events.find((x) => x.id === srcId);
    const d = events.find((x) => x.id === dstId);
    if (!d || (!copy && !s)) throw new Error('原场次不存在');
    const ids = new Set(payload.map(item => item.id));
    const returned = d.items.filter(item => ids.has(item.id));
    d.items = d.items.filter(item => !ids.has(item.id));
    if (!copy) {
      const existing = new Set(s!.items.map(item => item.id));
      s!.items.splice(start, 0, ...returned.filter(item => !existing.has(item.id)));
    }
    save();
  });
  toast(`已将「${g.title}」（共 ${payload.length} 项）${verb}到「${dstEv.name || '节目单'}」`);
}

export function revealProgramItem(id: Id) {
  clearProgramFilter();
  if (document.body.classList.contains('room-live')) {
    emitBus('sp:program-locate', {id} as {id: string});
    return;
  }
  revealProgramRow($('pg-items')?.querySelector<HTMLElement>(`.pg-item[data-id="${CSS.escape(id as string)}"]`));
}

function revealProgramRow(card: HTMLElement | null) {
  if (card) {
    card.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    card.classList.remove('pg-item-jump-flash');
    void card.offsetWidth;
    card.classList.add('pg-item-jump-flash');
    setTimeout(() => card.classList.remove('pg-item-jump-flash'), 900);
  }
}

function renderItems(opts: Soft = {}) {
  paintService();
  syncEventPrefs();
  if (getSplitAvMode()) renderBgAudioDock();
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
    if (!box.querySelector<HTMLElement>('.program-start')) renderProgramStart(box);
    if (selectMode) setSelectMode(false);
    applyProgramFilter();
    syncPlayGoBtn();
    return;
  }
  if (opts.soft !== false && trySoftRefreshItems()) {
    applyProgramFilter();
    paintProgramMissing();
    scheduleProgramMissingCheck();
    return;
  }

  const aidx = activeIndex();
  const isGrid = viewMode === 'grid';
  try {
    // 按 id 复用内容未变的行：增删/排序时不再整表重建，已出的缩略图保留
    const existing = new Map<Id, HTMLElement>();
    box.querySelectorAll<HTMLElement>(':scope > .pg-item').forEach((r) => existing.set(r.dataset.id, r));
    const tpl = document.createElement('template');
    const nodes = items.map((it, i) => {
      const sig = itemRowHtml(it, 0, '', isGrid);
      const old = existing.get(it.id);
      if (old && old.dataset.sig === sig) return old;
      const state = it.id === activeItemId ? 'active' : (aidx >= 0 && i < aidx ? 'done' : '');
      tpl.innerHTML = itemRowHtml(it, i, state, isGrid).trim();
      const node = tpl.content.firstElementChild as HTMLElement;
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
  applyProgramFilter();
  paintProgramMissing();
  scheduleProgramMissingCheck();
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
