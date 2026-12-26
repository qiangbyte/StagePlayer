import { getActiveModule } from './workspace.js';
import type { Track, Cue, PackSettings, WaveCache, Hover, SystemVolume } from './audio-types.js';
import type { Library } from './media-library.js';

type Source = 'library' | 'program';
interface AudioEvent {id: string; items: Track[]}
interface Previous {
  currentPath: string | null; playPath: string | null; playSource: Source;
  currentName: string; selectedSongPath: string | null;
}
interface LoadOptions {
  source?: Source; stay?: boolean; skipList?: boolean; pushOutput?: boolean;
  quietError?: boolean; outputSeq?: number; selectTrack?: boolean; stepTrack?: boolean;
}
interface AudioElements {
  'btn-duck-pill': HTMLButtonElement;
  'btn-app-vol-pill': HTMLButtonElement;
  'btn-sys-mute-pill': HTMLButtonElement;
  'btn-device-fallback-pill': HTMLButtonElement;
  'btn-fs-output': HTMLButtonElement;
  'btn-settings': HTMLButtonElement;
  'sel-audio-device': HTMLSelectElement & {_fallbackClearBound?: boolean};
  'btn-refresh-devices': HTMLButtonElement;
  'audio-dir-add': HTMLButtonElement;
  'audio-dir-rename': HTMLButtonElement;
  'audio-dir-del': HTMLButtonElement;
  'audio-pack-export': HTMLButtonElement;
  'audio-pack-import': HTMLButtonElement;
  'audio-meta': HTMLAudioElement;
  'audio-search': HTMLInputElement;
  'audio-move-folder': HTMLSelectElement;
  'audio-extra-toggle': HTMLButtonElement;
  'audio-monitor-toggle': HTMLButtonElement;
  'audio-note-toggle': HTMLButtonElement;
  'audio-note': HTMLInputElement;
  'audio-note-save': HTMLButtonElement;
  'audio-start-min': HTMLInputElement;
  'audio-start-sec': HTMLInputElement;
  'audio-fade-in': HTMLInputElement;
  'audio-fade-out': HTMLInputElement;
  'audio-item-vol': HTMLInputElement;
  'audio-vol-from-fader': HTMLButtonElement;
  'audio-vol-reset': HTMLButtonElement;
  'audio-cue-apply': HTMLButtonElement;
  'audio-wave': HTMLCanvasElement;
  'audio-spec': HTMLCanvasElement;
  'audio-prev': HTMLButtonElement;
  'audio-play': HTMLButtonElement;
  'audio-next': HTMLButtonElement;
  'audio-fade-pause': HTMLButtonElement;
  'audio-duck': HTMLButtonElement;
  'audio-volume': HTMLInputElement;
  'audio-vol-unity': HTMLButtonElement;
  'sys-volume': HTMLInputElement;
  'audio-loop': HTMLButtonElement;
  'audio-replay-guard': HTMLButtonElement;
  'audio-push-card': HTMLButtonElement;
  'audio-bg-only': HTMLButtonElement;
  'audio-auto-push': HTMLInputElement;
  'pg-audio-loop': HTMLButtonElement;
  'bg-audio-duck': HTMLButtonElement;
  'audio-float-duck': HTMLButtonElement;
}
import { mixer } from './stage-bus.js';
import {
  audioCommand, acceptAudioEnd, takeDeferredEnd, audioSource,
  trackAudioLoad, pendingAudioLoad, invalidateAudioLoad,
} from './audio-dispatch.js';
// 音频模块：波形 / 频谱 / LED 计时 + 活动目录绑定

import { pickFiles, esc, fileName, fileExt, lsGet, lsGetCached, lsSet, invoke, listen, toast, AUDIO_EXT } from './util.js';
import {
  guardReplayClick, isReplayGuardOn, isReplayPlayed, markReplayPlayed,
  resetReplayBucket, toggleReplayGuardState, syncReplayGuardButton,
} from './replay-guard.js';
import { renderAudioList } from './audio-list-ui.js';
import { paintAudioSongActive, bindAudioListInteractions } from './audio-list-actions.js';
import {balancedVolume,enabledGain} from './show-records.js';
import { emitBus, on as onBus } from './sp-bus.js';
import { requestAddToProgram } from './program-bridge.js';
import { ensureLocalMediaMany } from './media-vault.js';
import { runImport } from './import-progress.js';
import {
  bindMetersHost, analyze, drawSpectrum, drawVU, resetMeters, resetClip, meterReadings,
} from './audio-meters.js';
import { decodeWave } from './audio-wave.js';
import {
  bindTransportHost, getEngineVol, setEngineVolState, cancelFade, setEngineVol, fadeTo, isFading, getFadeGen,
} from './audio-transport.js';
import { bindWaveUiHost, drawWave } from './audio-wave-ui.js';
import { pushUndo } from './undo.js';
import {
  initStemProgressUi, showStemProgressPanel, hideStemProgressPanel,
} from './audio-stem-ui.js';
import { pushToOutput, clearOutput, getCurrentOutput, currentOutputSeq } from './output-main.js';
import { loadLyricsFor, activeLyricIndex } from './lyrics.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';
import {
  renderDirList, filterByFolder, folderTitle,
  assignPath, assignToSelectedFolder, revealImportedMedia, listFolders, getSelectedFolder, getLib, folderOfPath, saveLib, FOLDER_ALL, FOLDER_UNCAT,
  getDisplayName, setDisplayName, promptRenameMedia, bindViewZoom, getViewSize, setViewSize,
  getMediaNote, setMediaNote, uncatLabelOf,
  promptAddFolder, promptRenameFolder, promptRemoveFolder, buildMoveFolderMenuItems,
} from './media-library.js';

let pendingOutputSeq: number | null = null;
let audioSearch = '';
let selectedSongPath: string | null = null;

const LS_DEVICE = 'sp.audio.device';
const LS_DEVICE_NAME = 'sp.audio.deviceName';

let currentPath: string | null = null;
/** 引擎实际在播的文件（仅伴奏时为 AI 缓存伴奏 wav） */
let playPath: string | null = null;
/** 源路径 → AI 伴奏缓存路径 */
const instrumentalBySource: Record<string, string> = Object.create(null);
let playing = false;
/** 播放态 IPC 抖动计数：连续报停才采纳，避免单曲播放时卡片闪一下 */
let playFalseStreak = 0;
let loadGen = 0;
/** 声卡按名称选（旧设置只有序号时兼容传序号）；找不到时后端回落系统默认 */
function deviceArgs() {
  const name = lsGet(LS_DEVICE_NAME, null) as string | null;
  if (name) return { deviceName: name, deviceIndex: null };
  const idx = lsGet(LS_DEVICE, null) as number | null;
  return { deviceName: null, deviceIndex: idx == null ? null : +idx };
}
const LS_LOOP = 'sp.audio.loopMode';
const LS_LOOP_DEFAULT_MIGRATED = 'sp.audio.loopDefaultNoneV1';
const LS_AUDIO_BG_ONLY = 'sp.audio.bgOnly';
// 默认「顺序播放」（播到最后一首即停，不再从头放第一首）；老版本默认保存过 'all'，一次性迁移为 'none'
if (!lsGet(LS_LOOP_DEFAULT_MIGRATED, false)) {
  lsSet(LS_LOOP, 'none');
  lsSet(LS_LOOP_DEFAULT_MIGRATED, true);
}
const savedLoop = lsGet(LS_LOOP, 'none') as string;
let loopMode = ['all', 'one', 'none'].includes(savedLoop) ? savedLoop : 'none';
let audioBgOnly = !!lsGet(LS_AUDIO_BG_ONLY, false);

export function isAudioBgOnly() {
  return audioBgOnly;
}

/** 节目单音画分离联动：开启时同步音频库「只放背景乐」 */
export function setAudioBgOnly(on: boolean, { silent = false } = {}) {
  const next = !!on;
  if (audioBgOnly === next) {
    paintAudioBgOnlyBtn();
    return audioBgOnly;
  }
  audioBgOnly = next;
  lsSet(LS_AUDIO_BG_ONLY, audioBgOnly);
  paintAudioBgOnlyBtn();
  document.dispatchEvent(new CustomEvent('sp:audio-bg-only-changed', { detail: { enabled: audioBgOnly } }));
  if (!silent) {
    toast(audioBgOnly
      ? '已开启音频库「音画分离」：只放背景音乐不盖大屏'
      : '已关闭音频库「音画分离」');
  }
  return audioBgOnly;
}

function paintAudioBgOnlyBtn() {
  const btn = $('audio-bg-only');
  if (!btn) return;
  btn.classList.toggle('accent', audioBgOnly);
  btn.textContent = audioBgOnly ? '🎵 音画分离：开' : '🎵 音画分离';
}
/** 文件已不在磁盘上的歌（卡片标红；自动续播时跳过） */
const missingPaths = new Set<string>();
/** 当前曲的频谱用单声道数据：长期缓存不存它，单独留一份，重播 / 单曲循环时电平表不至于不动 */
let specSlot: {path: string; mono: Float32Array; monoSr: number} | null = null; // WebAudio 兜底格式的频谱 mono（当前曲专用）

/** 引擎当前音量状态在 audio-transport.js（getEngineVol / setEngineVol） */
let fadeOutStarted = false;

let peaks: Float32Array | null = null;
let waveDur = 0;
/** 波形悬停预览：{ xCss, t } */
let waveHover: Hover | null = null;
/** 跳转后短暂锁住进度轮询，避免红线被旧 position 拉回去 */
let seekGuardUntil = 0;
let sampleRate = 0;
let pos = 0;
let currentName = '';
/** path → 波形缓存，避免每次点播放都整曲 decode */
const waveCache = new Map<string, WaveCache>();
/** path → 秒，卡片底栏时长 */
const durCache = new Map<string, number>();
let waveBuildToken = 0;
let durProbeToken = 0;

let mono: Float32Array | null = null;
let monoSr = 0;
let bands: Uint8Array | null = null;      // band 表（Rust 预计算，当前曲）
let bandsSr = 0;
let bandsN = 0;

type AudioElement<K extends string> = K extends keyof AudioElements ? AudioElements[K] : HTMLElement;
const $ = <K extends string>(id: K) => document.getElementById(id) as AudioElement<K> | null;
const convertSrc = (p: string) => window.__TAURI__!.core.convertFileSrc(p);
const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function fmtHms(sec: number) {
  if (!isFinite(sec) || sec <= 0) return '--:--:--';
  const t = Math.floor(sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function cardLabel(it: Track) {
  const base = it.name || getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, ''));
  if (/\.[a-z0-9]+$/i.test(base)) return base;
  const ext = (it.path.match(/\.[^.]+$/) || [''])[0];
  return base + ext;
}

function durationOf(path: string) {
  if (!path) return 0;
  if (durCache.has(path)) return durCache.get(path)!;
  const hit = waveCache.get(path);
  if (hit?.waveDur! > 0) {
    durCache.set(path, hit!.waveDur);
    return hit!.waveDur;
  }
  return 0;
}

function paintCardDuration(path: string, sec: number) {
  const list = $('audio-song-list');
  if (!list || !path) return;
  list.querySelectorAll<HTMLElement>('.audio-card').forEach((card) => {
    if (card.dataset.path !== path) return;
    const el = card.querySelector<HTMLElement>('.audio-card-dur');
    if (el) el.textContent = fmtHms(sec);
  });
}

/** 空闲时探测时长，不挡起播 */
function scheduleDurProbe(paths: string[]) {
  const token = ++durProbeToken;
  const need = (paths || []).filter((p) => p && !durationOf(p));
  if (!need.length) return;
  let i = 0;
  const next = () => {
    if (token !== durProbeToken) return;
    if (i >= need.length) return;
    const path = need[i++];
    const a = new Audio();
    a.preload = 'metadata';
    let settled = false;
    let timer: number | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        const d = a.duration;
        if (Number.isFinite(d) && d > 0) {
          durCache.set(path, d);
          paintCardDuration(path, d);
        }
      } catch { /* ignore */ }
      a.removeAttribute('src');
      a.load?.();
      const ric = window.requestIdleCallback || ((cb) => setTimeout(cb, 16));
      ric(() => next());
    };
    timer = setTimeout(finish, 5000);
    a.addEventListener('loadedmetadata', finish, { once: true });
    a.addEventListener('error', finish, { once: true });
    try { a.src = convertSrc(path); } catch { finish(); }
  };
  setTimeout(next, 0);
}

function fmtCs(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function currentEvent() {
  const evs = lsGetCached('sp.program.events', []) as AudioEvent[];
  const cid = lsGetCached('sp.program.current', null);
  return evs.find((e) => e.id === cid) || evs[0] || null;
}

/**
 * 音乐页自己的曲库，与节目单分开：音乐页导入只进曲库，节目单导入只进节目单。
 * 单曲设置（起播点 / 渐变 / 循环 / 伴奏 / 备注）各存各的
 */
const LS_LIB = 'sp.audio.library';
/** 全局默认推子（未设本曲音量的歌都用它；本曲预设绝不能写回这里） */
const LS_VOL = 'sp.audio.volume';
/** 当前这首由谁起播：节目单起播时，单曲设置与播完续播都按节目单 */
let playSource: Source = 'library';

function withName(items: Track[]) {
  return items.map((it) => ({
    ...it,
    name: it.name || getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')),
  }));
}

function programAudioItems() {
  const ev = currentEvent();
  return ev ? ev.items.filter((i) => i.type === 'audio') : [];
}

function libraryRaw(): Track[] {
  const v = lsGetCached(LS_LIB, []);
  return Array.isArray(v) ? v : [];
}

/** 音乐页显示的歌曲 */
function eventAudioItems() {
  return withName(libraryRaw());
}

/** 这首歌的设置存在哪：节目单正在播的那首 → 节目单；否则曲库优先 */
function itemOwner(path: string) {
  const inProgram = programAudioItems().some((i) => i.path === path);
  if (playSource === 'program' && path === currentPath && inProgram) return 'program';
  if (libraryRaw().some((i) => i.path === path)) return 'library';
  return inProgram ? 'program' : 'library';
}

/** 排序助手：把 path 挪到 targetPath 之前（曲库全量数组换位，
 *  文件夹 / 搜索过滤下的相对顺序一致）；落盘由 updateLibrary 内置 */
function audioMoveBefore(path: string, targetPath: string) {
  if (!path || !targetPath || path === targetPath) return;
  updateLibrary((items) => {
    const i = items.findIndex((x) => x.path === path);
    if (i < 0) return;
    const [it] = items.splice(i, 1);
    let j = items.findIndex((x) => x.path === targetPath);
    if (j < 0) {
      items.push(it);
      return;
    }
    items.splice(j, 0, it);
  });
  renderList();
}

/** dir=-1 上移 / dir=1 下移（按当前可见列表的相邻项换位） */
function audioMoveBy(path: string, dir: number) {
  const vis = visibleAudioItems().map((i) => i.path);
  const pos = vis.indexOf(path);
  if (pos < 0) return;
  if (dir < 0 && pos === 0) {
    toast('已经在最前面了');
    return;
  }
  if (dir > 0 && pos === vis.length - 1) {
    toast('已经在最后面了');
    return;
  }
  const other = vis[pos + dir];
  audioMoveBefore(dir < 0 ? path : other, dir < 0 ? other : path);
}

function audioMoveTop(path: string) {
  const vis = visibleAudioItems().map((i) => i.path);
  if (vis[0] === path) {
    toast('已经在最前面了');
    return;
  }
  audioMoveBefore(path, vis[0]);
}

function libraryItemByPath(path: string) {
  return libraryRaw().find((i) => i.path === path) || null;
}

/** renderList 构建期间的 path→设置缓存：每卡要查 5-6 项单曲设置，
 *  不缓存时 500 首曲库一次渲染要做数百万次线性比较；渲染完即弃 */
let itemCache: Map<string, Track | null> | null = null;

function findItem(path: string) {
  if (itemCache) {
    let hit = itemCache.get(path);
    if (hit === undefined) {
      hit = findItemUncached(path);
      itemCache.set(path, hit);
    }
    return hit;
  }
  return findItemUncached(path);
}

function findItemUncached(path: string) {
  const owner = itemOwner(path);
  const primary = (owner === 'program' ? programAudioItems() : libraryRaw()).find((i) => i.path === path);
  if (owner !== 'program') return primary || null;
  // 节目单条目缺起播/渐变/循环/伴奏时，回落到曲库同路径设置
  const lib = libraryItemByPath(path);
  if (!primary) return lib;
  if (!lib) return primary;
  return {
    ...lib,
    ...primary,
    note: (primary.note || '').trim() || lib.note || '',
    startAt: primary.startAt != null ? primary.startAt : lib.startAt,
    fadeIn: primary.fadeIn != null ? primary.fadeIn : lib.fadeIn,
    fadeOut: primary.fadeOut != null ? primary.fadeOut : lib.fadeOut,
    volume: primary.volume != null ? primary.volume : lib.volume,
    loop: primary.loop || lib.loop,
    vocalCancel: primary.vocalCancel != null ? primary.vocalCancel : lib.vocalCancel,
  };
}

/** 改单曲设置：写回它所在的曲库或节目单 */
function updateItem(path: string, fn: (item: Track) => void) {
  if (itemOwner(path) === 'program') {
    return updateEvent((ev) => {
      for (const item of ev.items) if (item.type === 'audio' && item.path === path) fn(item);
    });
  }
  return updateLibrary((items) => {
    for (const item of items) if (item.path === path) fn(item);
  });
}

function updateLibrary(fn: (items: Track[]) => void) {
  const items = libraryRaw().map((i) => ({ ...i }));
  fn(items);
  return lsSet(LS_LIB, items);
}

/** 旧版音乐页直接显示节目单里的歌：首次升级时把它们复制进曲库，列表不至于变空 */
function migrateLibrary() {
  if (lsGet(LS_LIB, null) != null) return;
  const seen = new Set<string>();
  const items = [];
  for (const ev of lsGet('sp.program.events', []) as AudioEvent[]) {
    for (const it of ev.items || []) {
      if (it.type !== 'audio' || !it.path || seen.has(it.path)) continue;
      seen.add(it.path);
      items.push({ ...it, id: genId() });
    }
  }
  lsSet(LS_LIB, items);
}

function resolveItemName(path: string) {
  const it = findItem(path);
  return it?.name || getDisplayName(path, fileName(path).replace(/\.[^.]+$/, ''));
}

async function renameAudioItem(path: string) {
  if (!path) return;
  const n = await promptRenameMedia(path, resolveItemName(path));
  if (n == null) return;
  if (n === false) return toast('名称不能为空');
  updateItem(path, (item) => {
    item.name = n;
  });
  if (currentPath === path) {
    currentName = n;
    const titleEl = $('audio-title');
    if (titleEl) titleEl.textContent = n;
  }
  renderList();
  toast('已重命名');
}

/** 从音乐库移除一首（节目单里的同一首不受影响，电脑上的文件也不删） */
function removeAudioItem(path: string) {
  if (!path) return;
  const name = resolveItemName(path);
  const snap = libraryRaw().map((i) => ({ ...i }));
  updateLibrary((items) => {
    for (let i = items.length - 1; i >= 0; i--) if (items[i].path === path) items.splice(i, 1);
  });
  if (selectedSongPath === path) selectedSongPath = null;
  // 正在放的就是这首（音乐页起播的）：停下
  if (path === currentPath && playSource === 'library') {
    stopAudio();
    currentPath = null;
    playPath = null;
    $('audio-title')!.textContent = '未选择音频';
    fillCueBar(null);
  }
  renderList();
  pushUndo(`移除「${name}」`, () => restoreLibrary(snap));
}

/**
 * 撤销移除：只把快照里、当前曲库没有的歌放回原位置附近；
 * 删除之后新导入或改过的歌保持不动（不整表回滚）
 */
function restoreLibrary(snap: Track[]) {
  updateLibrary((items) => {
    snap.forEach((it, k) => {
      if (items.some((i) => i.path === it.path)) return;
      const prev = k > 0 ? items.findIndex((i) => i.path === snap[k - 1].path) : -1;
      items.splice(prev + 1, 0, { ...it });
    });
  });
  renderList();
}

/** 收集音频打包所需设置（换机导入后恢复） */
function collectAudioPackSettings() {
  const paths = new Set(libraryRaw().map((i) => i.path).filter(Boolean));
  const allLabels = lsGet('sp.media.labels', {}) as Record<string, string> || {};
  const allNotes = lsGet('sp.media.notes', {}) as Record<string, string> || {};
  const labels: Record<string, string> = {};
  const notes: Record<string, string> = {};
  for (const p of paths) {
    if (allLabels[p] != null) labels[p] = allLabels[p];
    if (allNotes[p] != null) notes[p] = allNotes[p];
  }
  return {
    volume: Number(lsGet(LS_VOL, 0.9)) || 0.9,
    loopMode,
    deviceName: lsGet(LS_DEVICE_NAME, null) as string | null,
    dockExtra: !!lsGet('sp.audio.dock.extra', false),
    dockMonitor: lsGet('sp.audio.dock.monitor', true) !== false,
    uiAudioSize: getViewSize('audio', 176),
    lib: getLib('audio'),
    labels,
    notes,
  };
}

async function exportAudioPack() {
  const items = libraryRaw();
  if (!items.length) return toast('曲库是空的，先导入几首歌');
  if (!(await uiConfirm(`打包导出当前音乐库（${items.length} 首）及设置？\n换电脑后可用「打包导入」恢复。`, { title: '打包导出音乐库', okText: '继续' }))) return;
  const withStems = await uiConfirm('是否一并打包已缓存的「仅伴奏」音轨？\n（体积更大，换机可免再分离）', { title: '包含伴奏缓存', okText: '包含伴奏', cancelText: '仅原曲' });

  const dest = await invoke('pick_save_path', {
    defaultName: `演出音频库_${new Date().toISOString().slice(0, 10)}.spaudio`,
    extensions: ['spaudio'],
  });
  if (!dest) return;

  const library = items.map((it) => ({
    ...it,
    folderId: folderOfPath('audio', it.path) || null,
    note: (it.note || getMediaNote(it.path) || '').trim() || undefined,
    name: it.name || getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')),
  }));

  toast('正在打包，请稍候…');
  try {
    const msg = await invoke('audio_pack_export', {
      req: {
        dest,
        library,
        settings: collectAudioPackSettings(),
        includeStems: withStems,
      },
    });
    toast(msg || '打包完成');
  } catch (err) {
    toast('打包失败：' + ((err as Error)?.message || err));
  } finally {
    restorePackTitle();
  }
}

async function importAudioPack() {
  const files = await pickFiles(
    [{ name: '音频打包', extensions: ['spaudio', 'zip'] }],
    '导入音频打包'
  );
  if (!files?.length) return;
  const src = files[0];
  if (!(await uiConfirm('导入音频打包？\n将恢复曲库、目录、备注、起播/渐变等设置。', { title: '导入音频打包', okText: '继续' }))) return;
  const replace = await uiConfirm(
    '是否清空当前音乐库再导入？\n\n「清空并替换」= 用包内曲库替换当前曲库\n「合并导入」= 保留现有曲库并合并',
    { title: '选择导入方式', okText: '清空并替换', cancelText: '合并导入', danger: true },
  );

  return runImport('正在导入音频包',[src],() => restoreAudioPack(src,replace));
}

async function restoreAudioPack(src: string, replace: boolean) {
  try {
    const res = await invoke('audio_pack_import', { path: src });
    const incoming = Array.isArray(res?.library) ? res.library : [];
    if (!incoming.length) return toast(res?.message || '包里没有可用音频');

    const snap = libraryRaw().map((i) => ({ ...i }));
    const snapLib: Library = JSON.parse(JSON.stringify(getLib('audio')));
    updateLibrary((items) => {
      if (replace) items.length = 0;
      for (const it of incoming) {
        const row = { ...it, id: it.id || genId(), type: 'audio' };
        const idx = items.findIndex((x) => x.path === row.path);
        if (idx >= 0) items[idx] = { ...items[idx], ...row };
        else items.push(row);
      }
    });
    pushUndo(replace ? '替换音乐库（打包导入）' : '合并音乐库（打包导入）', () => {
      updateLibrary((items) => {
        items.length = 0;
        for (const it of snap) items.push(it);
      });
      saveLib('audio', snapLib);
      renderList();
    });

    applyAudioPackSettings(res.settings || {}, incoming, { replace });
    renderList();
    toast(res.message || `已导入 ${res.imported || incoming.length} 首`);
    if (!currentPath && incoming[0]?.path) {
      loadFile(incoming[0].path, false).catch(() => {});
    }
  } catch (err) {
    toast('导入失败：' + ((err as Error)?.message || err));
  } finally {
    restorePackTitle();
  }
}

function restorePackTitle() {
  const tip = $('list-title');
  if (tip?.dataset?.packMsg) {
    tip.textContent = tip.dataset.packMsg;
    delete tip.dataset.packMsg;
  }
}

/** 导入后恢复设置；目录按 folderId 挂回 */
function applyAudioPackSettings(settings: PackSettings, items: Track[], opts: {replace?: boolean} = {}) {
  if (!settings || typeof settings !== 'object') return;
  const replace = !!opts.replace;
  const pathMap = settings.pathMap || {};

  if (settings.volume != null) {
    const v = Math.max(0, Math.min(1, Number(settings.volume) || 0.9));
    lsSet(LS_VOL, v);
    const vol = $('audio-volume');
    if (vol) vol.value = String(v);
    if (!playing) setEngineVol(v);
  }
  if (['all', 'one', 'none'].includes(settings.loopMode!)) {
    loopMode = settings.loopMode!;
    lsSet(LS_LOOP, loopMode);
    paintLoopMode();
  }
  if (settings.deviceName) {
    lsSet(LS_DEVICE_NAME, settings.deviceName);
  }
  if (settings.dockExtra != null) lsSet('sp.audio.dock.extra', !!settings.dockExtra);
  if (settings.dockMonitor != null) lsSet('sp.audio.dock.monitor', !!settings.dockMonitor);
  if (settings.uiAudioSize != null) setViewSize('audio', settings.uiAudioSize, 176);
  // 刷新底栏折叠状态
  const extra = $('audio-extra');
  const monitor = $('audio-monitor');
  const btnExtra = $('audio-extra-toggle');
  const btnMon = $('audio-monitor-toggle');
  const showExtra = !!lsGet('sp.audio.dock.extra', false);
  const showMon = lsGet('sp.audio.dock.monitor', true) !== false;
  extra?.classList.toggle('hidden', !showExtra);
  monitor?.classList.toggle('is-collapsed', !showMon);
  btnExtra?.classList.toggle('is-on', showExtra);
  btnMon?.classList.toggle('is-on', showMon);

  // 目录结构：替换时整库覆盖；合并时补文件夹并按 folderId 挂回
  const libIn = settings.lib;
  if (libIn && Array.isArray(libIn.folders)) {
    const cur: Library = replace ? { folders: [], assign: {}, selected: FOLDER_ALL } : getLib('audio');
    const folders = (cur.folders || []).map((f) => ({ ...f }));
    for (const f of libIn.folders) {
      if (!f?.id) continue;
      if (!folders.some((x) => x.id === f.id)) folders.push({ ...f });
    }
    const assign = { ...(cur.assign || {}) };
    if (replace) {
      for (const k of Object.keys(assign)) delete assign[k];
    }
    for (const it of items) {
      const fid = it.folderId;
      if (fid && folders.some((f) => f.id === fid)) assign[it.path] = fid;
    }
    const uncatLabel = replace
      ? (libIn.uncatLabel || undefined)
      : (libIn.uncatLabel || cur.uncatLabel || undefined);
    saveLib('audio', {
      folders,
      assign,
      selected: replace ? (libIn.selected || FOLDER_ALL) : (cur.selected || FOLDER_ALL),
      ...(uncatLabel ? { uncatLabel } : {}),
    });
  } else {
    for (const it of items) {
      if (it.folderId) assignPath('audio', it.path, it.folderId);
    }
  }

  // 显示名 / 备注：按 pathMap 从原路径映射到新路径
  const labels = settings.labels || {};
  const notes = settings.notes || {};
  for (const [oldKey, newPath] of Object.entries(pathMap)) {
    const np = typeof newPath === 'string' ? newPath : '';
    if (!np) continue;
    if (labels[oldKey] != null) setDisplayName(np, labels[oldKey]);
    if (notes[oldKey] != null) setMediaNote(np, notes[oldKey]);
  }
  for (const it of items) {
    if (it.name) setDisplayName(it.path, it.name);
    if (it.note) setMediaNote(it.path, it.note);
  }

  // 声卡按名称匹配（换机序号会变）
  if (settings.deviceName) {
    invoke('list_audio_output_devices')
      .then((list) => {
        const hit = (list || []).find((d) => d?.name === settings.deviceName);
        if (hit && hit.index != null) lsSet(LS_DEVICE, hit.index);
      })
      .catch(() => {});
  }
}

/** 卡片上的本曲播完行为：只读本曲字段，不跟底部全局（避免一点全变）
 *  next=播完下一首 · stop=播完即停（当最后一首）· one=仅本曲循环 */
function getItemLoopMode(path: string) {
  const it = findItem(path);
  if (it?.loop === 'one') return 'one';
  if (it?.loop === 'stop' || it?.loop === 'end' || it?.loop === 'none') return 'stop';
  return 'next';
}

/** 播完时是否重播本曲：本曲 one 优先；stop/next 明确时不看全局；未设才看底部「单曲循环」 */
function shouldRepeatCurrent(path: string) {
  const it = findItem(path);
  if (it?.loop === 'one') return true;
  if (it?.loop === 'next' || it?.loop === 'stop' || it?.loop === 'end' || it?.loop === 'none') return false;
  return loopMode === 'one';
}

/** 本曲设为「最后一首」：播完停住，不自动往下切 */
function shouldStopAtEnd(path: string) {
  return getItemLoopMode(path) === 'stop';
}

function loopBtnMeta(mode: string) {
  if (mode === 'one') {
    return { icon: '🔂', title: '仅本曲循环中 · 再点改为播完下一首', cls: 'is-one' };
  }
  if (mode === 'stop') {
    return { icon: '⏹', title: '播完即停（当最后一首）· 再点改为仅本曲循环', cls: 'is-stop' };
  }
  return { icon: '⏭', title: '本曲播完下一首 · 再点改为播完即停', cls: 'is-next' };
}

/** 本曲是否开启仅伴奏（AI 伴奏轨） */
function getItemVocalCancel(path: string) {
  const it = findItem(path);
  return !!it?.vocalCancel;
}

function vocalBtnMeta(on: boolean) {
  if (on) {
    return { icon: '🎹', title: '仅伴奏中（AI）· 再点恢复原唱', cls: 'is-on' };
  }
  return { icon: '🎤', title: '原唱 · 再点仅播伴奏（AI 分离，首次较慢）', cls: '' };
}

function isEnginePath(enginePath: string | null) {
  if (!enginePath) return false;
  return enginePath === currentPath || enginePath === playPath;
}

/** 实际送去引擎的路径：仅伴奏且已有缓存 → 伴奏 wav */
function effectivePlayPath(srcPath: string): string;
function effectivePlayPath(srcPath?: string | null): string | null;
function effectivePlayPath(srcPath = currentPath) {
  if (!srcPath) return null;
  if (getItemVocalCancel(srcPath) && instrumentalBySource[srcPath]) {
    return instrumentalBySource[srcPath];
  }
  return srcPath;
}

function paintVocalButtons(path: string) {
  const on = getItemVocalCancel(path);
  const list = $('audio-song-list');
  list?.querySelectorAll<HTMLElement>('.audio-card').forEach((card) => {
    if (card.dataset.path !== path) return;
    const btn = card.querySelector<HTMLElement>('[data-act="vocal"]');
    if (!btn) return;
    const m = vocalBtnMeta(on);
    btn.textContent = m.icon;
    btn.title = m.title;
    btn.classList.toggle('is-on', on);
    card.classList.toggle('vocal-on', on);
  });
}

/** 在相同进度切换原唱/伴奏文件 */
async function switchPlaybackFile(filePath: string, at: number, wasPlaying: boolean) {
  playPath = filePath;
  seekGuardUntil = Date.now() + 800;
  setEngineVolState(volume());
  // 暂停中切换：直接以暂停状态打开，不漏出一小段声音
  await audioCommand('audio_play', { playSource,
    path: filePath,
    repeatAt: nativeRepeatAt(currentPath),
    ...deviceArgs(),
    startAt: at > 0.05 ? at : null,
    vocalCancel: false,
    volume: getEngineVol(),
    paused: !wasPlaying,
  });
  syncVolReadout();
  pos = at;
  playing = !!wasPlaying;
  updatePlayBtn();
  paintSongActive();
}

async function toggleItemVocalCancel(path: string) {
  if (!path) return;
  const next = !getItemVocalCancel(path);

  if (next) {
    // 若已有任务：只打开进度面板，不再弹失败 toast
    try {
      const st = await invoke('stem_job_status');
      if (st?.busy) {
        showStemProgressPanel({
          phase: 'busy',
          percent: Number(st.percent) || 0,
          message: '已有分离任务在进行，请稍候…',
          path: st.path || path,
        });
        return;
      }
    } catch { /* ignore */ }

    showStemProgressPanel({
      phase: 'start',
      percent: 1,
      message: '首次约需下载 200MB 模型，之后会显示下载/分离进度',
      path,
    });

    let info;
    try {
      info = await invoke('stem_ensure_instrumental', { path });
    } catch (err) {
      const msg = String((err as Error)?.message || err || '');
      if (msg.includes('BUSY') || msg === 'BUSY') {
        showStemProgressPanel({
          phase: 'busy',
          percent: 0,
          message: '已有分离任务在进行，请看右下角进度',
          path,
        });
        return;
      }
      showStemProgressPanel({
        phase: 'error',
        percent: 0,
        message: msg,
        path,
      });
      return;
    }
    if (!info?.instrumentalPath) {
      showStemProgressPanel({
        phase: 'error',
        percent: 0,
        message: '未得到伴奏文件',
        path,
      });
      return;
    }
    instrumentalBySource[path] = info.instrumentalPath;
  }

  const ok = updateItem(path, (item) => {
    item.vocalCancel = next;
  });
  if (!ok) return toast('无法保存伴奏设置');
  paintVocalButtons(path);

  if (path === currentPath) {
    const wasPlaying = playing;
    const at = pos;
    try {
      const file = effectivePlayPath(path);
      await switchPlaybackFile(file!, at, wasPlaying);
    } catch (err) {
      toast('切换播放失败：' + ((err as Error)?.message || err));
      return;
    }
  }
  if (next) {
    showStemProgressPanel({
      phase: 'done',
      percent: 100,
      message: '已切换到 AI 伴奏',
      path,
    });
    hideStemProgressPanel(2200);
  } else {
    hideStemProgressPanel(0);
    toast('已恢复原唱');
  }
}

// 渐起渐弱曲目依赖原有包络，保留结束回调重新起播。
function nativeRepeatAt(path: string | null) {
  if (!path || !shouldRepeatCurrent(path)) return null;
  const cue = getItemCue(path);
  return cue.fadeIn > 0 || cue.fadeOut > 0 ? null : cue.startAt || 0;
}

function syncRepeat(path: string | null) {
  if (path && path === currentPath && playPath && window.__TAURI_INTERNALS__) {
    audioCommand('audio_repeat', {repeatAt:nativeRepeatAt(path)}).catch(() => {});
  }
}

function toggleItemLoopMode(path: string) {
  if (!path) return;
  const cur = getItemLoopMode(path);
  // ⏭下一首 → ⏹播完即停 → 🔂单曲循环 → ⏭…
  const next = cur === 'next' ? 'stop' : cur === 'stop' ? 'one' : 'next';
  const ok = updateItem(path, (item) => {
    item.loop = next;
  });
  if (!ok) return toast('无法保存本曲循环');
  syncRepeat(path);
  // 只改这一首，不动底部「列表循环 / 单曲循环 / 顺序播放」
  paintSongActive();
  const list = $('audio-song-list');
  list?.querySelectorAll<HTMLElement>('.audio-card').forEach((card) => {
    if (card.dataset.path !== path) return;
    const btn = card.querySelector<HTMLElement>('[data-act="loop"]');
    if (!btn) return;
    const m = loopBtnMeta(next);
    btn.textContent = m.icon;
    btn.title = m.title;
    btn.classList.toggle('is-one', next === 'one');
    btn.classList.toggle('is-stop', next === 'stop');
    btn.classList.toggle('is-next', next === 'next');
    card.classList.toggle('loop-one', next === 'one');
    card.classList.toggle('loop-stop', next === 'stop');
  });
  const name = cardLabel(findItem(path) || { path }) || '本曲';
  const tip = next === 'one'
    ? `「${name}」仅本曲循环`
    : next === 'stop'
      ? `「${name}」播完即停（当最后一首）`
      : `「${name}」播完下一首`;
  toast(tip);
}

/** 通过节目单模块改数据，避免直接写旧 LS 把内存里的整场演出冲掉 */
function updateEvent(fn: (ev: AudioEvent) => void) {
  const detail = { fn, ok: false };
  document.dispatchEvent(new CustomEvent('sp:program-mutate', { detail }));
  return !!detail.ok;
}

function volume() {
  return +($('audio-volume')?.value || 0.9);
}

function volToDb(v: number) {
  const x = Math.max(1e-6, Math.min(1, v));
  return 20 * Math.log10(x);
}

function fmtDb(db: number) {
  if (!Number.isFinite(db) || db <= -90) return '-∞';
  const n = Math.round(db * 10) / 10;
  return (n > 0 ? '+' : '') + n.toFixed(1);
}

function syncVolReadout() {
  const v = volume();
  const pct = Math.round(v * 100);
  const dbTxt = fmtDb(volToDb(v)) + ' dB';
  const pctEl = $('audio-vol-pct');
  const label = $('audio-vol-label');
  const dbEl = $('audio-vol-db');
  if (pctEl) pctEl.textContent = pct + '%';
  if (label) label.textContent = pct + '%';
  if (dbEl) dbEl.textContent = dbTxt;
  paintAppVolPill();
}

/** 应用推子≈0：与系统静音区分，播放中推子归零时一眼可见 */
let lastAppVolMute = false;
function paintAppVolPill() {
  const silent = playing && !ducked && volume() <= 0.01;
  let pill = $('btn-app-vol-pill');
  if (!pill) {
    const host = document.querySelector<HTMLElement>('.output-controls');
    const before = $('btn-fs-output');
    if (!host) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'btn-app-vol-pill';
    pill.className = 'btn btn-ghost-top app-vol-pill hidden';
    pill.addEventListener('click', () => {
      const vol = $('audio-volume');
      const target = 0.35;
      if (vol) vol.value = String(target);
      try { fadeTo(target, 0.12); } catch { /* ignore */ }
      paintAppVolPill();
      syncVolReadout();
      toast(`已恢复推子 ${Math.round(target * 100)}%`, 2200);
    });
    if (before) host.insertBefore(pill, before);
    else host.appendChild(pill);
  }
  pill.classList.toggle('hidden', !silent);
  pill.classList.toggle('is-on', silent);
  pill.textContent = '⚠ 推子≈0';
  pill.title = '应用内音量推子过低 · 现场可能无声 · 点击恢复到 35%';
  if (silent && !lastAppVolMute) {
    toast('推子≈0 · 现场可能无声 · 点顶栏「推子≈0」恢复', 3500);
  }
  lastAppVolMute = silent;
}

function syncMeterReadout() {
  const rmsEl = $('audio-rms-db');
  const peakEl = $('audio-peak-db');
  const clipEl = $('audio-clip');
  const m = meterReadings();
  if (rmsEl) rmsEl.textContent = fmtDb(m.rmsDb) + ' dB';
  if (peakEl) peakEl.textContent = fmtDb(m.peakHoldDb) + ' dB';
  if (clipEl) clipEl.classList.toggle('hidden', !m.clip);
  syncVolReadout();
}

/** @returns {{ startAt:number, fadeIn:number, fadeOut:number, volume:number|null }} */
function getItemCue(path: string) {
  const it: Partial<Track> = findItem(path) || {};
  const startAt = Math.max(0, Number(it.startAt) || 0);
  const fadeIn = Math.max(0, Math.min(60, Number(it.fadeIn) || 0));
  const fadeOut = Math.max(0, Math.min(60, Number(it.fadeOut) || 0));
  return { startAt, fadeIn, fadeOut, volume: getItemVolume(path) };
}

/** 本曲预设音量 0–1；未设置返回 null（用全局默认推子） */
function getItemVolume(path: string) {
  if (!path) return null;
  const it = findItem(path);
  if (!it || it.volume == null || it.volume === '') return null;
  const v = Number(it.volume);
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(1, v));
}

function globalDefaultVolume() {
  const n = Number(lsGet(LS_VOL, 0.9));
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.9;
}

function setGlobalDefaultVolume(v: number) {
  lsSet(LS_VOL, Math.max(0, Math.min(1, Number(v) || 0)));
}

/**
 * 按歌曲切换推子显示/引擎音量：
 * - 有本曲预设 → 只用预设（不写全局）
 * - 无预设 → 恢复全局默认
 */
function applySongVolumeToFader(path: string, { writeEngine = true } = {}) {
  const vol = $('audio-volume');
  if (!vol) return false;
  const preset = path ? getItemVolume(path) : null;
  const target = preset != null ? preset : balancedVolume(path, globalDefaultVolume());
  vol.value = String(target);
  if (writeEngine) {
    cancelFade();
    setEngineVol(target);
  }
  syncVolReadout();
  return true;
}

/** 清除本曲音量预设，推子回到全局默认 */
function resetItemVolume(path: string | null) {
  if (!path) return toast('请先选中一首歌');
  const ok = updateItem(path, (item) => {
    delete item.volume;
  });
  if (!ok) return toast('重置失败');
  fillCueBar(path);
  applySongVolumeToFader(path);
  renderList();
  toast(`已清除本曲音量 · 开播音量 ${Math.round(balancedVolume(path,globalDefaultVolume()) * 100)}%`);
}

/** 卡片角标：有预设显示百分比；无预设固定显示「默认」，绝不跟当前推子跑 */
function cardVolLabel(path: string) {
  const preset = getItemVolume(path);
  if (preset != null) {
    const pct = Math.round(preset * 100);
    return {
      text: `🔊 ${pct}%`,
      title: `本曲预设 ${pct}%`,
      preset: true,
    };
  }
  const gain=enabledGain(path);
  if(gain!==null){
    const pct=Math.round(balancedVolume(path,globalDefaultVolume())*100);
    return {text:`均衡 ${pct}%`, title:`下次开播 ${pct}% · 响度调整 ${gain>0?'+':''}${gain} dB`,preset:false};
  }
  const defPct = Math.round(globalDefaultVolume() * 100);
  return {
    text: '🔊 默认',
    title: `未设本曲音量 · 开播用全局默认 ${defPct}%`,
    preset: false,
  };
}

function cueBadgeText(cue: Cue) {
  const bits = [];
  if (cue.startAt > 0) {
    const m = Math.floor(cue.startAt / 60);
    const s = Math.floor(cue.startAt % 60);
    bits.push(`${m}:${String(s).padStart(2, '0')}起`);
  }
  if (cue.fadeIn > 0) bits.push(`渐起${cue.fadeIn}s`);
  if (cue.fadeOut > 0) bits.push(`渐弱${cue.fadeOut}s`);
  if (cue.volume != null) bits.push(`音量${Math.round(cue.volume * 100)}%`);
  return bits.join(' · ');
}

function resolveItemNote(path: string) {
  if (!path) return '';
  const it = findItem(path);
  const fromItem = (it?.note || '').trim();
  if (fromItem) return fromItem;
  return getMediaNote(path).trim();
}

function fillCueBar(path: string | null) {
  const cue = path ? getItemCue(path) : { startAt: 0, fadeIn: 0, fadeOut: 0, volume: null };
  const minEl = $('audio-start-min');
  const secEl = $('audio-start-sec');
  const inEl = $('audio-fade-in');
  const outEl = $('audio-fade-out');
  const volEl = $('audio-item-vol');
  if (minEl) minEl.value = String(Math.floor(cue.startAt / 60));
  if (secEl) secEl.value = String(Math.floor(cue.startAt % 60));
  if (inEl) inEl.value = String(cue.fadeIn || 0);
  if (outEl) outEl.value = String(cue.fadeOut || 0);
  if (volEl) volEl.value = cue.volume != null ? String(Math.round(cue.volume * 100)) : '';
  const tip = $('audio-cue-tip');
  if (tip) tip.textContent = path ? (cueBadgeText(cue) || '未设置起播/渐变/音量') : '先选一首歌';
  const noteEl = $('audio-note');
  if (noteEl) noteEl.value = path ? resolveItemNote(path) : '';
}

function saveAudioNote() {
  const path = selectedSongPath || currentPath;
  if (!path) return toast('请先选中一首歌');
  const note = ($('audio-note')?.value || '').trim();
  setMediaNote(path, note);
  const ok = updateItem(path, (item) => {
    item.note = note;
  });
  // 同步到节目单里同路径音频条目，便于现场播控直接看到
  emitBus('sp:media-note-changed', { path, note, type: 'audio' });
  if (!ok) return toast('备注未能写入曲库，已存本地');
  renderList();
  toast(note ? '备注已保存' : '已清除备注');
}

function saveCueFromBar() {
  const path = selectedSongPath || currentPath;
  if (!path) return toast('请先选中一首歌');
  const min = Math.max(0, Math.floor(Number($('audio-start-min')?.value) || 0));
  const sec = Math.max(0, Math.min(59, Math.floor(Number($('audio-start-sec')?.value) || 0)));
  const fadeIn = Math.max(0, Math.min(60, Number($('audio-fade-in')?.value) || 0));
  const fadeOut = Math.max(0, Math.min(60, Number($('audio-fade-out')?.value) || 0));
  const startAt = min * 60 + sec;
  const volRaw = ($('audio-item-vol')?.value ?? '').toString().trim();
  let volume = null;
  if (volRaw !== '') {
    const pct = Number(volRaw);
    if (Number.isFinite(pct)) volume = Math.max(0, Math.min(1, pct / 100));
  }
  const ok = updateItem(path, (item) => {
    item.startAt = startAt;
    item.fadeIn = fadeIn;
    item.fadeOut = fadeOut;
    if (volume == null) delete item.volume;
    else item.volume = volume;
  });
  if (!ok) return toast('保存失败');
  fillCueBar(path);
  // 正在看/播这首 → 立刻切到本曲预设或全局默认（不污染其它歌）
  if (path === currentPath || path === selectedSongPath) {
    applySongVolumeToFader(path);
  }
  renderList();
  const parts = [];
  if (startAt > 0) parts.push(`从 ${min}:${String(sec).padStart(2, '0')} 起播`);
  if (fadeIn > 0) parts.push(`渐起 ${fadeIn}s`);
  if (fadeOut > 0) parts.push(`渐弱 ${fadeOut}s`);
  if (volume != null) parts.push(`本曲音量 ${Math.round(volume * 100)}%`);
  else parts.push('音量用全局默认');
  toast(parts.length ? `已保存：${parts.join(' · ')}` : '已清除本曲设置');
}

type StartPlaybackOpts = {
  gen?: number; forceAt?: boolean; noFade?: boolean; paused?: boolean;
  skipList?: boolean; selectTrack?: boolean; stepTrack?: boolean;
};

function startPlayback(startAt = 0, opts: StartPlaybackOpts = {}) {
  return trackAudioLoad(() => openTrack(startAt, opts));
}

async function openTrack(startAt: number, opts: StartPlaybackOpts) {
  const targetPath = currentPath;
  if (!targetPath) return;
  const gen = opts.gen ?? loadGen;
  const cue = getItemCue(targetPath);
  // forceAt：按传入秒数起播（含 0）；否则 >0 用传入值，否则用本曲起播点
  const at = opts.forceAt
    ? (Number.isFinite(startAt) ? Math.max(0, startAt) : 0)
    : (Number.isFinite(startAt) && startAt > 0 ? startAt : (cue.startAt || 0));
  fadeOutStarted = false;
  cancelFade();
  const fade = getFadeGen();
  applySongVolumeToFader(targetPath, { writeEngine: false });
  // 起播期间引擎里还是旧歌：先不认它，旧歌此时报的「播完」一律忽略
  playPath = null;

  // 仅伴奏：若已缓存则播 AI 伴奏；未缓存则先原曲（可再点按钮触发分离）
  if (getItemVocalCancel(targetPath) && !instrumentalBySource[targetPath]) {
    try {
      const info = await invoke('stem_get_instrumental', { path: targetPath });
      if (gen !== loadGen || currentPath !== targetPath) return;
      if (info?.ready && info.instrumentalPath) {
        instrumentalBySource[targetPath] = info.instrumentalPath;
      }
    } catch { /* ignore */ }
  }
  if (gen !== loadGen || currentPath !== targetPath) return;
  playPath = effectivePlayPath(targetPath);
  if (
    getItemVocalCancel(targetPath)
    && playPath === targetPath
    && !instrumentalBySource[targetPath]
  ) {
    const tip = $('audio-cue-tip');
    if (tip) tip.textContent = '仅伴奏未就绪 · 先播原唱，可点卡片「仅伴奏」生成';
  }

  // audio_play 本身会换曲，无需先 stop（少一次 IPC）；起播音量随命令一起给，
  // 渐起时从 0 开始，不会先按旧音量响一下
  // 有本曲预设用预设；否则用全局默认（切歌时恢复，避免上一首预设粘住）
  const target = volume();
  const withFade = cue.fadeIn > 0 && !opts.noFade && fade === getFadeGen();
  const audio = await audioCommand('audio_play', { playSource, selectTrack:opts.selectTrack, stepTrack:opts.stepTrack,
    path: playPath!,
    repeatAt: nativeRepeatAt(targetPath),
    ...deviceArgs(),
    startAt: at > 0 ? at : null,
    vocalCancel: false,
    volume: withFade ? 0 : target,
    paused: !!opts.paused,
  });
  if (gen !== loadGen || currentPath !== targetPath) return;
  missingPaths.delete(targetPath);
  pos = at;
  if (fade !== getFadeGen()) {
    // 加载中操作了推子或取消了渐起，不能再覆盖操作员的目标音量。
    if (withFade && !isFading()) setEngineVol(volume());
  } else if (withFade) {
    setEngineVolState(0);
    syncVolReadout();
    fadeTo(target, cue.fadeIn);
  } else {
    setEngineVolState(target);
    syncVolReadout();
  }
  playing = !opts.paused;
  // 预选后首次播放、手动重播和直接点卡片都在引擎确认起播后登记。
  if (playing) markReplayPlayed('audio', targetPath);
  updatePlayBtn();
  fillCueBar(targetPath);
  // 起播路径默认不整表重渲，只刷高亮
  if (opts.skipList === false && getActiveModule() === 'audio') renderList();
  else paintSongActive();
  return audio;
}

let ctlGen = 0;

async function play() {
  if (!currentPath) return;
  const myCtl = ++ctlGen;
  try {
    const st = await invoke('audio_state');
    if (myCtl !== ctlGen) return;
    // 仅当后端当前曲目就是本曲且已加载时才 resume，否则重新播放
    if (st.exists && isEnginePath(st.path) && st.paused) {
      await audioCommand('audio_resume');
      if (myCtl !== ctlGen) return;
      playing = true;
      // 续播不重做渐起，但保证音量回到目标
      if (!isFading()) setEngineVol(volume());
    } else if (st.exists && isEnginePath(st.path) && st.playing) {
      playing = true;
    } else {
      // 停止或播完后仍保留选曲，只有真正续播才免确认。
      if (guardAudioManualReplay(currentPath)) return false;
      await startPlayback(0, { skipList: true });
      return;
    }
    markReplayPlayed('audio', currentPath);
    updatePlayBtn();
    paintSongActive();
  } catch (err) {
    toast('播放失败：' + err);
  }
}

export async function toggleAudio() {
  if (!currentPath) {
    const first = eventAudioItems()[0];
    if (first) return loadFile(first.path, true, { skipList: true }).catch(() => {});
    toast('请先导入音频');
    return;
  }
  const myCtl = ++ctlGen;
  try {
    if (playing) {
      cancelFade();
      const ready = pendingAudioLoad();
      if (ready && (!await ready || myCtl !== ctlGen)) return;
      await audioCommand('audio_pause');
      if (myCtl !== ctlGen) return;
      playing = false;
      playFalseStreak = 0;
    } else {
      await play();
      return;
    }
    updatePlayBtn();
    paintSongActive();
  } catch (err) {
    toast('操作失败：' + err);
  }
}

/** 从头（或本曲起播点）重新播放；G 连按两次用（强制打断进行中的暂停/切换，确保 100% 重头） */
export async function restartAudio() {
  if (!currentPath) {
    const first = eventAudioItems()[0];
    if (first) return loadFile(first.path, true, { skipList: true }).catch(() => {});
    toast('请先导入音频');
    return;
  }
  const myCtl = ++ctlGen;
  const gen = ++loadGen;
  const cue = getItemCue(currentPath);
  const at = cue.startAt || 0;
  try {
    cancelFade();
    await audioCommand('audio_stop').catch(() => {});
    if (myCtl !== ctlGen || gen !== loadGen) return;
    await startPlayback(at, { skipList: true, forceAt: true, noFade: true, gen });
    toast(at > 0 ? `已从 ${Math.floor(at / 60)}:${String(Math.floor(at % 60)).padStart(2, '0')} 重新播放` : '已从头重新播放');
  } catch (err) {
    toast('重新播放失败：' + ((err as Error)?.message || err));
  }
}

function updatePlayBtn() {
  const btn = $('audio-play');
  const next = playing ? '⏸' : '▶';
  if (btn && btn.textContent !== next) btn.textContent = next;
  paintAppVolPill();
  document.dispatchEvent(new CustomEvent('sp:audio-state', {
    detail: { playing, path: currentPath, pos, duration: waveDur },
  }));
}

/**
 * @param {string} path
 * @param {boolean} autoplay
 * @param {{ stay?: boolean, skipList?: boolean, pushOutput?: boolean }} [opts]
 */
function loadFile(path: string, autoplay = true, opts: LoadOptions = {}) {
  ++ctlGen;
  invalidateAudioLoad();
  seekGuardUntil = 0;
  const myGen = ++loadGen;
  const stay = !!opts.stay;
  const skipList = opts.skipList ?? stay;
  // stay（节目单叠播）或音频库开启「音画分离」时，默认只出背景声、绝不推标题卡盖掉大屏画面
  const pushOutput = opts.pushOutput ?? (!stay && !audioBgOnly && !!$('audio-auto-push')?.checked);
  // 按下播放那一刻的输出世代：出声要等 IPC，期间按了黑屏/切走则标题卡不再推送。
  // 用完立即清零：残留的旧世代会让之后手动点歌的推送全部被世代校验静默丢弃
  // （症状：放了歌、大屏没有标题卡也没有歌词滚动）
  const outSeq = pendingOutputSeq ?? currentOutputSeq();
  pendingOutputSeq = null;
  // 新歌打不开时用来回到原来那首（后端会让它继续放）
  const prev = { currentPath, playPath, playSource, currentName, selectedSongPath };

  playSource = opts.source || (stay ? 'program' : 'library');
  currentPath = path;
  pos = 0;
  resetMeters();
  currentName = resolveItemName(path);
  selectedSongPath = path;
  const titleEl = $('audio-title');
  if (titleEl) titleEl.textContent = currentName;

  fillCueBar(path);

  if (autoplay) {
    // ① 最先发 IPC 出声（含起播点 / 渐起），UI/波形全部让路
    playing = true;
    const playP = startPlayback(0, { skipList: true, gen: myGen, selectTrack:true, stepTrack:opts.stepTrack });
    updatePlayBtn();
    paintSongActive();
    // ② 出声后再刷波形缓存与 meta（避免抢主线程）
    queueMicrotask(() => {
      if (myGen === loadGen && currentPath === path) applyWaveCache(path);
    });
    setTimeout(() => {
      if (myGen === loadGen && currentPath === path) bindAudioMeta(path);
    }, 160);
    scheduleBuildWave(path);
    // 把播放结果返回给节目单 activate，避免 cue 误标「已开播」
    return playP
      .then(() => {
        if (myGen !== loadGen) return;
        if (pushOutput) pushCard(outSeq).catch(() => {});
        paintSongActive();
      })
      .catch(async (err) => {
        const msg = errText(err);
        if (/文件不存在/.test(msg)) {
          missingPaths.add(path);
          paintMissing();
        }
        if (myGen !== loadGen) throw err;
        const restored = await restoreAfterFailedLoad(path, prev);
        if (!restored && currentPath === path) {
          playing = false;
          updatePlayBtn();
          paintSongActive();
        }
        if (!opts.quietError) {
          toast(`无法播放：${msg}${restored ? '（原来的歌继续播放）' : ''}`, 6000);
        }
        throw err;
      });
  }
  cancelFade();
  audioCommand('audio_stop').catch(() => {});
  playing = false;
  applyWaveCache(path);
  updatePlayBtn();
  paintSongActive();
  bindAudioMeta(path);
  if (!skipList) requestAnimationFrame(() => renderList());
  scheduleBuildWave(path);
  return Promise.resolve();
}

function errText(err: unknown) {
  return String((err as Error)?.message || err || '未知错误');
}

/**
 * 新歌没打开（文件丢失 / 格式不支持）：后端没动原来那首。
 * 若它还在引擎里，界面回到那首，别显示成「停了」
 */
async function restoreAfterFailedLoad(failedPath: string, prev: Previous) {
  if (!prev?.playPath || currentPath !== failedPath) return false;
  let st = null;
  try { st = await invoke('audio_state'); } catch { return false; }
  if (!st?.exists || st.path !== prev.playPath || currentPath !== failedPath) return false;
  currentPath = prev.currentPath;
  playPath = prev.playPath;
  playSource = prev.playSource;
  currentName = prev.currentName;
  selectedSongPath = prev.selectedSongPath;
  const titleEl = $('audio-title');
  if (titleEl) titleEl.textContent = currentName;
  fillCueBar(currentPath);
  applyWaveCache(currentPath!);
  scheduleBuildWave(currentPath!);
  bindAudioMeta(currentPath!);
  playing = !!st.playing;
  pos = st.position;
  seekGuardUntil = 0;
  updatePlayBtn();
  paintSongActive();
  return true;
}

/** 卡片上标出「文件丢失」 */
function paintMissing() {
  const list = $('audio-song-list');
  list?.querySelectorAll<HTMLElement>('.audio-card').forEach((card) => {
    const miss = missingPaths.has(card.dataset.path!);
    card.classList.toggle('is-missing', miss);
    let badge = card.querySelector<HTMLElement>('.audio-card-missing');
    if (miss && !badge) {
      badge = document.createElement('div');
      badge.className = 'audio-card-missing';
      badge.textContent = '文件丢失';
      badge.title = '电脑上找不到这个文件（被移动、改名或 U 盘没插）';
      card.querySelector<HTMLElement>('.audio-card-body')?.appendChild(badge);
    } else if (!miss && badge) {
      badge.remove();
    }
  });
}

let missingCheckToken = 0;
/** 列表渲染后检查文件是否还在（空闲时做，不挡交互） */
function checkMissing(paths: string[]) {
  const token = ++missingCheckToken;
  if (!paths.length) return;
  invoke('existing_files', { paths }).then((have) => {
    if (token !== missingCheckToken || !Array.isArray(have)) return;
    const ok = new Set(have);
    for (const p of paths) {
      if (ok.has(p)) missingPaths.delete(p);
      else missingPaths.add(p);
    }
    paintMissing();
  }).catch(() => {});
}

function bindAudioMeta(path: string) {
  const meta = $('audio-meta')!;
  if (!meta || currentPath !== path) return;
  if (meta.dataset.path === path) return;
  meta.dataset.path = path;
  meta.src = convertSrc(path);
}

function applyWaveCache(path: string) {
  const hit = waveCache.get(path);
  if (!hit) {
    peaks = null;
    waveDur = 0;
    sampleRate = 0;
    mono = null;
    monoSr = 0;
    bands = null;
    bandsSr = 0;
    bandsN = 0;
    return false;
  }
  peaks = hit.peaks;
  waveDur = hit!.waveDur;
  sampleRate = hit.sampleRate;
  // band 表进长期缓存（每窗 30 字节）；WebAudio 兜底格式的 mono 只留给当前曲
  bands = hit.bands || null;
  bandsSr = hit.bandsSr || 0;
  bandsN = hit.bandsN || 0;
  const slot = specSlot?.path === path ? specSlot : null;
  mono = hit.bands ? null : (slot?.mono || null);
  monoSr = hit.bands ? 0 : (slot?.monoSr || 0);
  updateTech();
  draw();
  return true;
}

/** 波形已缓存且频谱数据也在手（band 表或兜底 mono）→ 不必再解码 */
function waveReady(path: string) {
  return waveCache.has(path) && (waveCache.get(path)!.bands || specSlot?.path === path);
}

function scheduleBuildWave(path: string) {
  if (waveReady(path)) return;
  const token = ++waveBuildToken;
  // 等播放 IPC 先走完，再在空闲时解码
  setTimeout(() => {
    if (token !== waveBuildToken || currentPath !== path) return;
    const ric = window.requestIdleCallback
      || ((cb) => setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 0 }), 48));
    ric(() => {
      if (token !== waveBuildToken || currentPath !== path) return;
      buildWave(path, token);
    }, { timeout: 400 });
  }, 0);
}

function audioCardSelector(path: string) {
  return `.audio-card[data-path="${CSS.escape(path)}"]`;
}

function guardAudioManualReplay(path: string) {
  if (!isReplayGuardOn()) return false;
  return guardReplayClick({
    scope: 'audio',
    key: path,
    label: cardLabel(findItem(path) || { path }),
    selectors: [audioCardSelector(path)],
  });
}

function step(d: number) {
  const items = visibleAudioItems();
  if (!items.length) {
    toast(!eventAudioItems().length ? '请先导入音频' : audioSearch.trim() ? '没有匹配的音频' : '当前目录没有音频', 1800);
    return false;
  }
  const idx = items.findIndex((i) => i.path === currentPath);
  const raw = (idx < 0 ? (d > 0 ? -1 : 0) : idx) + d;
  if (loopMode === 'none' && (raw < 0 || raw >= items.length)) {
    toast(d > 0 ? '已到最后一首（顺序播放）' : '已到第一首', 1800);
    return false;
  }
  const next = items[((raw % items.length) + items.length) % items.length];
  if (guardAudioManualReplay(next.path)) return false;
  loadFile(next.path, true, { stepTrack: true }).catch(() => {});
  return true;
}

/** 键盘 ←/→ 直接切歌播放。 */
export function audioStep(delta: number) {
  return step(delta);
}

/** A / D 只移动选中项；Enter 再确认播放。 */
export function audioSelectStep(delta: number) {
  const items = visibleAudioItems();
  if (!items.length) return false;
  let idx = items.findIndex((item) => item.path === selectedSongPath);
  if (idx < 0) idx = items.findIndex((item) => item.path === currentPath);
  if (idx < 0) idx = delta > 0 ? -1 : 0;
  const next = items[(idx + delta + items.length) % items.length];
  selectedSongPath = next.path;
  paintSongActive();
  const list = $('audio-song-list') || $('audio-list');
  const row = Array.from(list?.querySelectorAll<HTMLElement>('[data-path]') ?? [])
    .find((el) => el.dataset.path === next.path);
  row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  toast(`预选：${cardLabel(next)}（Enter 播放）`, 1400);
  return true;
}

/** Enter：播放当前选中歌曲。 */
export async function playSelectedAudio() {
  const items = visibleAudioItems();
  if (!items.length) return false;
  const path = items.some((item) => item.path === selectedSongPath)
    ? selectedSongPath
    : (items.some((item) => item.path === currentPath) ? currentPath : items[0].path);
  selectedSongPath = path;
  paintSongActive();
  if (path === currentPath) {
    if (!playing && await play() === false) return false;
  } else {
    if (guardAudioManualReplay(path!)) return false;
    await loadFile(path!, true, { skipList: true });
  }
  return true;
}

function songTitleParts() {
  const parts = currentName.split(/\s*[-–—]\s*/);
  return {
    title: parts.length > 1 ? parts.slice(1).join(' - ') : currentName,
    sub: parts.length > 1 ? parts[0] : '',
  };
}

/** 推送扩展屏：有同名 .lrc/.txt 则滚歌词，否则标题卡 */
async function pushCard(seqAtPlay?: number) {
  if (!currentPath) return;
  const { title, sub } = songTitleParts();
  // 找歌词要等文件读取：先记下当前世代，期间若手动黑屏/切走则不再推送
  const seq = seqAtPlay ?? pendingOutputSeq ?? currentOutputSeq();
  try {
    const pack = await loadLyricsFor(currentPath, convertSrc);
    if (pack?.lines?.length) {
      const dur = waveDur || +($('audio-meta')?.duration!) || 0;
      const active = activeLyricIndex(pack.lines, pos, pack.timed, dur);
      pushToOutput({
        kind: 'audio',
        mode: 'lyrics',
        title: pack.title || title,
        sub: pack.artist || sub,
        lines: pack.lines,
        timed: !!pack.timed,
        active,
        path: currentPath,
      }, seq);
      return;
    }
  } catch {
    /* 无歌词文件则标题卡 */
  }
  pushToOutput({
    kind: 'audio',
    title,
    sub,
    path: currentPath,
  }, seq);
}

function syncLyricsOutput() {
  const cur = getCurrentOutput();
  if (cur?.kind !== 'audio' || cur.mode !== 'lyrics') return;
  if (!currentPath || cur.path !== currentPath) return;
  if (!Array.isArray(cur.lines) || !cur.lines.length) return;
  const dur = waveDur || +($('audio-meta')?.duration!) || 0;
  const active = activeLyricIndex(cur.lines as Parameters<typeof activeLyricIndex>[0], pos, cur.timed !== false, dur);
  if (active === (cur.active! | 0)) return;
  pushToOutput({ ...cur, active }, pendingOutputSeq ?? currentOutputSeq());
}

async function buildWave(path: string, token = waveBuildToken) {
  if (waveReady(path)) {
    if (currentPath === path) applyWaveCache(path);
    return;
  }
  if (currentPath === path) {
    // 保留已有缓存展示；无缓存时先清空波形区但不阻塞
    if (!peaks) updateTech();
  }
  try {
    // 优先 Rust 原生解码（不占 WebView 内存）；不支持的格式回退到 WebAudio
    const w = await decodeWave(path, () => token !== waveBuildToken);
    if (!w || token !== waveBuildToken) return;
    const arr = w.peaks;
    const dur = w.duration;
    const sr = w.sampleRate;
    const isCur = token === waveBuildToken && currentPath === path;
    // band 表小（3 小时 ≈3.5MB），进长期缓存；WebAudio 兜底的 mono 只留给当前曲
    if (isCur && w.mono) specSlot = { path, mono: w.mono, monoSr: w.monoSr };
    const pack = {
      peaks: arr,
      waveDur: dur,
      sampleRate: sr,
      bands: w.bands || null,
      bandsSr: w.bands ? w.monoSr : 0,
      bandsN: w.bands ? w.nWindows : 0,
    };
    waveCache.set(path, pack);
    if (pack.waveDur > 0) {
      durCache.set(path, pack.waveDur);
      paintCardDuration(path, pack.waveDur);
    }
    while (waveCache.size > 6) {
      waveCache.delete(waveCache.keys().next().value!);
    }
    if (token === waveBuildToken && currentPath === path) {
      peaks = pack.peaks;
      waveDur = pack.waveDur;
      sampleRate = pack.sampleRate;
      bands = pack.bands;
      bandsSr = pack.bandsSr;
      bandsN = pack.bandsN;
      mono = pack.bands || !w.mono ? null : w.mono;
      monoSr = mono ? w.monoSr : 0;
      updateTech();
      draw();
      document.dispatchEvent(new CustomEvent('sp:audio-state', {
        detail: { playing, path: currentPath, pos, duration: waveDur },
      }));
    }
  } catch {
    if (token === waveBuildToken && currentPath === path && !waveCache.has(path)) {
      peaks = null;
      mono = null;
      bands = null;
      updateTech();
      draw();
    }
  }
}

function updateTech() {
  const meta = $('audio-meta')!;
  const dur = waveDur || (meta?.duration || 0);
  const el = $('audio-tech');
  if (el) {
    el.textContent =
      `总时长 ${fmtCs(dur)} · 采样率 ${sampleRate ? (sampleRate / 1000).toFixed(1) + ' kHz' : '--'}`;
  }
}

function draw() {
  drawWave();
}

function visibleAudioItems() {
  let items = eventAudioItems();
  items = filterByFolder('audio', items);
  const q = audioSearch.trim().toLowerCase();
  if (q) items = items.filter((it) => (it.name || '').toLowerCase().includes(q) || (it.path || '').toLowerCase().includes(q));
  return items;
}

function refreshAudioDirs() {
  renderDirList($('audio-dirs'), 'audio', eventAudioItems(), () => {
    renderList();
  });
  const title = $('audio-folder-title');
  if (title) title.textContent = folderTitle('audio');
  fillAudioMoveSelect();
}

function fillAudioMoveSelect() {
  const sel = $('audio-move-folder');
  if (!sel) return;
  const folders = listFolders('audio');
  const cur = sel.value;
  sel.innerHTML = `<option value="">移入目录…</option>`
    + `<option value="${FOLDER_UNCAT}">${esc(uncatLabelOf('audio'))}</option>`
    + folders.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

function paintSongActive() {
  paintAudioSongActive({
    $, currentPath, selectedSongPath, playing, cardVolLabel, getItemLoopMode, loopBtnMeta,
    stopped: !playing && !playPath,
    getItemVocalCancel, vocalBtnMeta, folderTitle: () => folderTitle('audio'), visibleAudioItems,
    isPlayed: (path) => isReplayPlayed('audio', path),
  });
}

function renderList() {
  renderAudioList({
    $, refreshAudioDirs, visibleAudioItems, currentPath, selectedSongPath, playing,
    setItemCache: (v) => { itemCache = v; }, esc, durationOf, fmtHms, cardLabel,
    getItemLoopMode, loopBtnMeta, getItemVocalCancel, vocalBtnMeta, getItemCue,
    cueBadgeText, resolveItemNote, cardVolLabel, paintMissing, scheduleDurProbe, checkMissing,
  });
  if (isReplayGuardOn()) paintSongActive();
}



export function initAudio() {
  document.addEventListener('show-gain-change',paintSongActive);
  migrateLibrary();
  bindTransportHost({ syncVolReadout });
  bindWaveUiHost({
    getState: () => ({ peaks, waveDur, pos, currentPath, waveHover, fmtCs }),
  });
  bindMetersHost({
    meterState: () => ({ bands, bandsSr, nWindows: bandsN, mono, monoSr, pos, playing, engineVol: getEngineVol() }),
    syncMeterReadout,
  });
  const meta = $('audio-meta')!;
  const list = $('audio-song-list') || $('audio-list');
  const cv = $('audio-wave')!;
  const vol = $('audio-volume');
  const btnLoop = $('audio-loop')!;
  const btnPush = $('audio-push-card')!;
  const chkAutoPush = $('audio-auto-push');
  const LS_AUTO_PUSH = 'sp.audio.autoPush';
  const applyAutoPushUi = (on: boolean) => {
    if (chkAutoPush) chkAutoPush.checked = !!on;
    btnPush?.classList.toggle('hidden', !on);
  };
  applyAutoPushUi(!!lsGet(LS_AUTO_PUSH, false));
  chkAutoPush?.addEventListener('change', () => {
    const on = !!chkAutoPush.checked;
    lsSet(LS_AUTO_PUSH, on);
    applyAutoPushUi(on);
    toast(on ? '已开启音频模块投屏' : '已关闭音频模块投屏（播放音乐不覆盖大屏）');
  });

  bindViewZoom('audio', { def: 176 });
  renderList();
  draw();

  // 底栏：本曲设置 / 监视器 / 备注 可折叠，小屏腾出更多歌曲卡片空间
  const LS_EXTRA = 'sp.audio.dock.extra';
  const LS_MONITOR = 'sp.audio.dock.monitor';
  const LS_NOTE = 'sp.audio.dock.note';
  const extra = $('audio-extra');
  const monitor = $('audio-monitor');
  const noteBar = $('audio-note-bar');
  const btnExtra = $('audio-extra-toggle');
  const btnMon = $('audio-monitor-toggle');
  const btnNote = $('audio-note-toggle');
  function applyDockToggles() {
    const showExtra = !!lsGet(LS_EXTRA, false);
    const showMon = lsGet(LS_MONITOR, true) !== false;
    const showNote = !!lsGet(LS_NOTE, false);
    extra?.classList.toggle('hidden', !showExtra);
    monitor?.classList.toggle('is-collapsed', !showMon);
    noteBar?.classList.toggle('hidden', !showNote);
    btnExtra?.classList.toggle('is-on', showExtra);
    btnMon?.classList.toggle('is-on', showMon);
    btnNote?.classList.toggle('is-on', showNote);
    btnExtra && (btnExtra.textContent = showExtra ? '收起设置' : '本曲设置');
    btnMon && (btnMon.textContent = showMon ? '监视器' : '显示监视器');
    // 折叠变化后重绘波形尺寸
    requestAnimationFrame(() => draw());
  }
  btnExtra?.addEventListener('click', () => {
    lsSet(LS_EXTRA, !lsGet(LS_EXTRA, false));
    applyDockToggles();
  });
  btnMon?.addEventListener('click', () => {
    const cur = lsGet(LS_MONITOR, true) !== false;
    lsSet(LS_MONITOR, !cur);
    applyDockToggles();
  });
  btnNote?.addEventListener('click', () => {
    lsSet(LS_NOTE, !lsGet(LS_NOTE, false));
    applyDockToggles();
  });
  document.addEventListener('sp:low-spec-change', (e) => {
    if ((e as CustomEvent<boolean>).detail) {
      lsSet(LS_MONITOR, false);
      applyDockToggles();
    }
  });
  applyDockToggles();

  initStemProgressUi();

  listen('sp-audio-device-fallback', (e) => {
    const name = e?.payload || '';
    toast(`找不到声卡「${name}」，已改用系统默认输出。请检查连线或到设置里重选声卡`, 8000);
    paintDeviceFallbackPill(name || '原声卡');
  });

  onBus('sp:audio-preview-closed', st => {
    invalidateAudioLoad();
    cancelFade();
    ++loadGen;
    ++ctlGen;
    playing = !!st?.playing;
    pos = st?.position || 0;
    const ended = takeDeferredEnd();
    playPath = st?.path || ended?.path || null;
    playSource = audioSource(st?.session!, playSource);
    currentPath = Object.keys(instrumentalBySource).find(path => instrumentalBySource[path] === playPath) || playPath;
    selectedSongPath = currentPath;
    currentName = currentPath ? resolveItemName(currentPath) : '';
    if ($('audio-title')) $('audio-title')!.textContent = currentName;
    if (currentPath) {
      fillCueBar(currentPath);
      applyWaveCache(currentPath!);
      bindAudioMeta(currentPath!);
      scheduleBuildWave(currentPath!);
    }
    if (st) {
      if ($('audio-volume')) ($('audio-volume')! as {value: string | number}).value = st.volume;
      setEngineVolState(st.volume);
      syncVolReadout();
    }
    seekGuardUntil = 0;
    updatePlayBtn();
    paintSongActive();
    if (ended) handleAudioEnd();
  });
  listen('sp-audio-error', e => {
    playing = false;
    updatePlayBtn();
    toast(e.payload);
  });
  listen('sp-audio-ended', (e) => {
    // 迟到的结束事件：手动换了歌之后旧歌才报结束 → 不能再把新歌跳走
    const endedPath = e?.payload?.path;
    if (!mixer.audio_preview && endedPath && endedPath !== playPath) return;
    if (!acceptAudioEnd(e.payload)) return;
    handleAudioEnd();
  });
  function handleAudioEnd() {
    playing = false;
    playPath = null;
    playFalseStreak = 0;
    updatePlayBtn();
    const fromProgram = playSource === 'program';
    // 节目单：交给走台（更新高亮 / 不跳过中间非音频 / 默认不推屏）
    if (fromProgram) {
      if (currentPath && shouldRepeatCurrent(currentPath)) {
        loadFile(currentPath, true, {
          source: 'program',
          stay: true,
          pushOutput: false,
          skipList: true,
        }).catch(() => {});
        return;
      }
      // 本曲「播完即停」：节目单也不自动走下一条
      if (currentPath && shouldStopAtEnd(currentPath)) {
        paintSongActive();
        toast(`「${cardLabel(findItem(currentPath) || { path: currentPath })}」已播完（设为最后一首）`, 2500);
        return;
      }
      document.dispatchEvent(new CustomEvent('sp:program-audio-ended', {
        detail: { path: currentPath },
      }));
      paintSongActive();
      return;
    }
    // 音乐页：在当前目录曲库内续播
    const items = visibleAudioItems();
    if (!items.length) return;
    const idx = items.findIndex((i) => i.path === currentPath);
    if (currentPath && shouldRepeatCurrent(currentPath) && idx >= 0) {
      loadFile(items[idx].path, true, { source: 'library', skipList: true }).catch(() => {});
      return;
    }
    // 本曲标成「最后一首」：停住，不自动往下切
    if (currentPath && shouldStopAtEnd(currentPath)) {
      paintSongActive();
      toast(`「${cardLabel(findItem(currentPath) || { path: currentPath })}」已播完（设为最后一首）`, 2500);
      return;
    }
    if (loopMode === 'none' && idx < 0) {
      paintSongActive();
      return;
    }
    autoAdvance(items, idx, 0);
  }

  /** 播完续下一首；下一首丢失 / 打不开就提示并跳过，全都不行才停 */
  function autoAdvance(items: Track[], idx: number, tries: number) {
    const ni = Math.max(0, idx) + 1;
    if (tries >= items.length || (loopMode === 'none' && ni >= items.length)) {
      paintSongActive();
      return;
    }
    const next = items[ni % items.length];
    const p = loadFile(next.path, true, { source: 'library', skipList: true, quietError: true });
    const advGen = loadGen;
    p.catch((err) => {
      if (loadGen !== advGen) return; // 期间已手动换歌
      toast(`「${cardLabel(next)}」无法播放（${errText(err)}），已跳过`, 6000);
      autoAdvance(items, ni % items.length, tries + 1);
    });
  }

  onBus('sp:audio-list-invalidate', ({ soft }: {soft?: boolean} = {}) => {
    if (soft) paintSongActive();
    else renderList();
  });

  document.addEventListener('sp:program-changed', (e) => {
    // soft 变更（备注 / 定时等小改动）只刷新高亮：整表重建 500 卡要几百 ms
    if ((e as CustomEvent<{soft?: boolean}>)?.detail?.soft) emitBus('sp:audio-list-invalidate', { soft: true });
    else renderList();
  });

  let searchTimer = 0;
  $('audio-search')?.addEventListener('input', (e) => {
    audioSearch = (e.target as HTMLInputElement).value || '';
    // 连续输入只在停顿后重绘一次（曲库大时整表重建较重）
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderList, 120);
  });
  $('audio-dir-add')?.addEventListener('click', () => {
    promptAddFolder('audio', { defaultName: '敬拜诗歌', onDone: () => renderList() });
  });
  $('audio-dir-rename')?.addEventListener('click', () => {
    promptRenameFolder('audio', getSelectedFolder('audio'), { onDone: () => renderList() });
  });
  $('audio-dir-del')?.addEventListener('click', () => {
    promptRemoveFolder('audio', getSelectedFolder('audio'), { onDone: () => renderList() });
  });
  $('audio-move-folder')?.addEventListener('change', (e) => {
    const fid = (e.target as HTMLInputElement).value;
    if (!fid) return;
    const path = selectedSongPath || currentPath;
    if (!path) {
      toast('请先选中一首歌');
      (e.target as HTMLInputElement).value = '';
      return;
    }
    assignPath('audio', path, fid === FOLDER_UNCAT ? null : fid);
    (e.target as HTMLInputElement).value = '';
    renderList();
    toast('已移动到目录');
  });

  // 切换声卡：与正常起播同一路径（含已生成的伴奏 wav）
  document.addEventListener('sp:audio-device-changed', async () => {
    const devLabel = lsGet(LS_DEVICE_NAME, null) as string | null || '系统默认';
    if (!currentPath) {
      toast(`已切换音频输出到「${devLabel}」（无需重启，播放即生效）`);
      return;
    }
    try {
      const st = await invoke('audio_state');
      const loaded = st.exists && isEnginePath(st.path);
      // 当前没在引擎里（已停 / 播完）：只记设置，下次起播用新声卡
      if (!loaded) {
        toast('已切换音频输出设备（下次播放生效）');
        return;
      }
      const wasPlaying = st.playing;
      const at = st.position;
      cancelFade();
      fadeOutStarted = false;
      const file = effectivePlayPath(currentPath) || currentPath;
      playPath = file;
      setEngineVolState(volume());
      await audioCommand('audio_play', { playSource,
        path: file,
        repeatAt: nativeRepeatAt(currentPath),
        ...deviceArgs(),
        startAt: at > 0.05 ? at : null,
        vocalCancel: false,
        volume: getEngineVol(),
        paused: !wasPlaying,
      });
      syncVolReadout();
      playing = !!wasPlaying;
      pos = at;
      seekGuardUntil = Date.now() + 500;
      updatePlayBtn();
      paintSongActive();
      toast('已切换音频输出设备');
    } catch (err) {
      toast('切换声卡失败：' + err);
    }
  });

  // 暂停后画面约 1 秒即收敛为静止：之后状态不变就不再每帧重算重绘
  let idleKey = '';
  let idleFrames = 0;
  let animFrameNo = 0;
  function animLoop() {
    animFrameNo++;
    const panel = document.getElementById('panel-audio');
    if (panel && panel.classList.contains('active')) {
      const mon = $('audio-monitor');
      if (!mon?.classList.contains('is-collapsed')) {
        // 每两帧算一次（≈30fps）：28 路 Goertzel×1024 是纯主线程开销，60fps 无视觉收益
        const box = $('audio-spec')?.parentElement;
        const key = playing ? '' : `${pos}|${getEngineVol()}|${!!mono}|${box?.clientWidth}x${box?.clientHeight}`;
        if (playing || key !== idleKey) {
          idleKey = key;
          idleFrames = 0;
        }
        if (idleFrames < 90 && animFrameNo % 2 === 0) {
          idleFrames++;
          analyze();
          drawSpectrum();
          drawVU();
        }
      }
    }
    requestAnimationFrame(animLoop);
  }
  requestAnimationFrame(animLoop);

  let lastReportedPlaying: boolean | null = null;
  let pollTick = 0;
  let statePolling = false;
  setInterval(async () => {
    pollTick++;
    // 没加载任何歌且音频页不可见时这拍没有可更新的内容（节目单浮条也只跟音频活动走）
    if (!currentPath && getActiveModule() !== 'audio') return;
    // 暂停时进度不走：每 500ms 同步一次即可，减少 IPC；同时避免上一轮 IPC 未回重叠并发
    if (currentPath && !statePolling && !pendingAudioLoad() && (playing || pollTick % 5 === 0)) {
      statePolling = true;
      const pollGen = loadGen;
      const pollCtl = ctlGen;
      const pollPath = currentPath;
      try {
        const st = await invoke('audio_state');
        if (pollGen === loadGen && pollCtl === ctlGen && currentPath === pollPath) {
          if (st.exists && isEnginePath(st.path)) {
            if (st.playing) {
              playFalseStreak = 0;
              playing = true;
            } else if (!playing) {
              playFalseStreak = 0;
            } else {
              // 本地认为还在播：要连续 3 拍（约 300ms）都报停才采纳，过滤抖动
              playFalseStreak += 1;
              if (playFalseStreak >= 3) playing = false;
            }
            if (Date.now() >= seekGuardUntil) pos = st.position;
          } else if (!st.exists && playing) {
            // 后端已结束，等 ended 事件；不在这里把 playing 打成 false（防闪）
          }
        }
      } catch { /* ignore */ } finally {
        statePolling = false;
      }
    }
    const dur = waveDur || (meta.duration || 0);
    const el = $('audio-elapsed');
    const rem = $('audio-remain');
    if (el) el.textContent = fmtCs(pos);
    if (rem) rem.textContent = fmtCs(Math.max(0, dur - pos));
    syncTopSeekBar(pos, dur);
    // 扩展屏滚动歌词跟播放进度
    if (playing && currentPath) syncLyricsOutput();
    // 渐弱：剩余时间进入 fadeOut 窗口时自动压音量
    if (playing && currentPath && !pendingAudioLoad() && !fadeOutStarted) {
      const cue = getItemCue(currentPath);
      const dur = waveDur || (meta.duration || 0);
      if (cue.fadeOut > 0 && dur > 0) {
        const remain = dur - pos;
        if (remain <= cue.fadeOut + 0.05 && remain > 0.05) {
          fadeOutStarted = true;
          fadeTo(0, Math.min(cue.fadeOut, remain));
        }
      }
    }
    // 仅在播放态变化时刷按钮/浮条，避免每 100ms 派发事件造成卡顿
    if (playing !== lastReportedPlaying) {
      lastReportedPlaying = playing;
      updatePlayBtn();
      paintSongActive();
    }
    // 波形进度：仅音频页可见时重绘
    const panel = document.getElementById('panel-audio');
    if (panel?.classList.contains('active')) draw();
  }, 100);

  bindAudioListInteractions(list, {
    onContextMenuItems: (path) => [
      { label: '加入节目单', action: () => requestAddToProgram([path], 'audio') },
      { label: '替换音频文件…', action: () => replaceAudioItem(path) },
      { sep: true },
      ...buildMoveFolderMenuItems('audio', path, () => renderList()),
      { sep: true },
      { label: '上移', action: () => audioMoveBy(path, -1) },
      { label: '下移', action: () => audioMoveBy(path, 1) },
      { label: '移到最前', action: () => audioMoveTop(path) },
      { sep: true },
      { label: '从音乐库移除', danger: true, action: () => removeAudioItem(path) },
    ],
    onReorder: (src, target, where) => {
      updateLibrary((items) => {
        const i = items.findIndex((x) => x.path === src);
        if (i < 0) return;
        const [it] = items.splice(i, 1);
        let j = items.findIndex((x) => x.path === target);
        if (j < 0) {
          items.push(it);
          return;
        }
        if (where === 'after') j += 1;
        items.splice(j, 0, it);
      });
      renderList();
    },
    onRename: renameAudioItem,
    onNote: (path) => {
      selectedSongPath = path;
      fillCueBar(path);
      const cur = resolveItemNote(path);
      uiPrompt('歌曲备注（开播提示）', cur, { title: '编辑歌曲备注' }).then((v) => {
        if (v === null) return;
        const noteEl = $('audio-note');
        if (noteEl) noteEl.value = v.trim();
        saveAudioNote();
      });
    },
    onDelete: removeAudioItem,
    onLoop: toggleItemLoopMode,
    onVocal: toggleItemVocalCancel,
    onCardActivate: (path) => {
      if (path !== currentPath && guardAudioManualReplay(path!)) return;
      selectedSongPath = path;
      fillCueBar(path);
      if (path === currentPath) {
        toggleAudio();
        return;
      }
      loadFile(path!, true, { skipList: true }).catch(() => {});
    },
  });

  $('audio-play')!.addEventListener('click', () => toggleAudio());
  $('audio-fade-pause')?.addEventListener('click', () => fadeOutPauseAudio(2.5));
  $('audio-duck')?.addEventListener('click', () => toggleAudioDuck());
  $('bg-audio-duck')?.addEventListener('click', () => toggleAudioDuck());
  $('audio-float-duck')?.addEventListener('click', () => toggleAudioDuck());
  $('audio-bg-only')?.addEventListener('click', () => {
    setAudioBgOnly(!audioBgOnly);
    $('audio-bg-only')?.blur();
  });
  paintAudioBgOnlyBtn();
  $('audio-prev')!.addEventListener('click', () => step(-1));
  $('audio-next')!.addEventListener('click', () => step(1));

  // 波形：悬停显示秒数；左键点/拖快速跳进度（绑在 wrap 上，避免浮层挡点击）
  const waveWrap = $('audio-wave-wrap') || cv.parentElement;
  let waveDragging = false;
  let waveSeekTimer: ReturnType<typeof setTimeout> | null = null;
  let waveSeekPending: number | null = null;
  let dragLoad = 0;

  function wavePosFromEvent(e: MouseEvent) {
    const dur = waveDur || (meta.duration || 0);
    if (!dur || !currentPath) return null;
    const el = waveWrap || cv;
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, e.clientX - r.left));
    return { xCss: x, t: (x / Math.max(1, r.width)) * dur, dur };
  }

  function setWaveHover(info: Hover | null) {
    waveHover = info ? { xCss: info.xCss, t: info.t } : null;
    draw();
  }

  // 网易云风格顶部通栏拖拽进度条（监视器收起时也能随时拖进度）
  const topSeek = $('audio-top-seek');
  const topSeekFill = $('audio-top-seek-fill');
  const topSeekThumb = $('audio-top-seek-thumb');
  const topSeekTip = $('audio-top-seek-tip');
  const miniTimeEl = $('audio-mini-time');
  let topSeekDragging = false;

  function fmtShortMmSs(sec: number) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function syncTopSeekBar(p: number, d: number) {
    const dur = Math.max(0, Number(d) || 0);
    const cur = Math.max(0, Math.min(dur || p || 0, Number(p) || 0));
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    if (!topSeekDragging) {
      if (topSeekFill) topSeekFill.style.width = `${pct.toFixed(3)}%`;
      if (topSeekThumb) topSeekThumb.style.left = `${pct.toFixed(3)}%`;
    }
    if (miniTimeEl) {
      miniTimeEl.textContent = dur > 0 ? `${fmtShortMmSs(cur)} / ${fmtShortMmSs(dur)}` : '00:00 / 00:00';
    }
  }

  if (topSeek) {
    const infoFromEvt = (e: MouseEvent) => {
      const dur = waveDur || (meta.duration || 0);
      if (!currentPath || !dur) return null;
      const rect = topSeek.getBoundingClientRect();
      if (!(rect.width > 0)) return null;
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      return { ratio, t: ratio * dur, dur, width: rect.width };
    };
    const showTopSeekTip = (info: NonNullable<ReturnType<typeof infoFromEvt>>) => {
      if (!topSeekTip) return;
      topSeekTip.textContent = `${fmtShortMmSs(info.t)} / ${fmtShortMmSs(info.dur)}`;
      const pad = 48;
      const x = Math.max(pad, Math.min(Math.max(pad, info.width - pad), info.ratio * info.width));
      topSeekTip.style.left = `${x.toFixed(1)}px`;
      topSeekTip.classList.remove('hidden');
    };
    const paintDrag = (info: NonNullable<ReturnType<typeof infoFromEvt>>) => {
      const pct = (info.ratio * 100).toFixed(3);
      if (topSeekFill) topSeekFill.style.width = `${pct}%`;
      if (topSeekThumb) topSeekThumb.style.left = `${pct}%`;
      showTopSeekTip(info);
    };
    topSeek.addEventListener('pointermove', (e) => {
      const info = infoFromEvt(e);
      if (!info) return;
      if (topSeekDragging) {
        paintDrag(info);
        scheduleWaveSeek(info.t);
      } else {
        showTopSeekTip(info);
      }
    });
    topSeek.addEventListener('pointerleave', () => {
      if (!topSeekDragging && topSeekTip) topSeekTip.classList.add('hidden');
    });
    topSeek.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const info = infoFromEvt(e);
      if (!info) return;
      e.preventDefault();
      topSeekDragging = true;
      dragLoad = loadGen;
      topSeek.classList.add('is-dragging');
      lastWaveSeekT = null;
      topSeek.setPointerCapture?.(e.pointerId);
      paintDrag(info);
      scheduleWaveSeek(info.t);
    });
    const endTopDrag = (e: PointerEvent) => {
      if (!topSeekDragging) return;
      topSeekDragging = false;
      topSeek.classList.remove('is-dragging');
      if (topSeekTip) topSeekTip.classList.add('hidden');
      try { topSeek.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
      if (waveSeekTimer) {
        clearTimeout(waveSeekTimer);
        waveSeekTimer = null;
      }
      const info = infoFromEvt(e);
      const finalT = info ? info.t : waveSeekPending;
      waveSeekPending = null;
      if (finalT != null && dragLoad === loadGen) applyWaveSeek(finalT);
    };
    topSeek.addEventListener('pointerup', endTopDrag);
    topSeek.addEventListener('pointercancel', endTopDrag);
  }

  let lastWaveSeekT: number | null = null;
  async function applyWaveSeek(t: number) {
    if (t == null || !currentPath || dragLoad !== loadGen) return;
    // 同一次点击/拖动里重复同点不二次 IPC
    if (lastWaveSeekT != null && Math.abs(lastWaveSeekT - t) < 0.04) return;
    lastWaveSeekT = t;
    draw();
    await seekAudio(t);
    draw();
  }

  function scheduleWaveSeek(t: number) {
    if (dragLoad !== loadGen) return;
    waveSeekPending = t;
    pos = t;
    seekGuardUntil = Date.now() + 400;
    draw();
    if (waveSeekTimer) return;
    waveSeekTimer = setTimeout(async () => {
      waveSeekTimer = null;
      const next = waveSeekPending;
      waveSeekPending = null;
      if (next != null) await applyWaveSeek(next);
    }, 60);
  }

  const onWaveMove = (e: PointerEvent) => {
    const info = wavePosFromEvent(e);
    if (!info) {
      if (waveHover) setWaveHover(null);
      return;
    }
    setWaveHover(info);
    if (waveDragging) scheduleWaveSeek(info.t);
  };
  const onWaveLeave = () => {
    if (!waveDragging) setWaveHover(null);
  };
  const onWaveDown = async (e: PointerEvent) => {
    if (e.button != null && e.button !== 0) return;
    const info = wavePosFromEvent(e);
    if (!info) return;
    e.preventDefault();
    e.stopPropagation();
    waveDragging = true;
    dragLoad = loadGen;
    lastWaveSeekT = null;
    setWaveHover(info);
    try { (waveWrap || cv).setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    if (waveSeekTimer) {
      clearTimeout(waveSeekTimer);
      waveSeekTimer = null;
    }
    waveSeekPending = null;
    await applyWaveSeek(info.t);
  };
  const endWaveDrag = async (e: PointerEvent) => {
    if (!waveDragging) return;
    waveDragging = false;
    try { (waveWrap || cv).releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
    if (waveSeekTimer) {
      clearTimeout(waveSeekTimer);
      waveSeekTimer = null;
    }
    const info = wavePosFromEvent(e);
    const t = info?.t ?? waveSeekPending;
    waveSeekPending = null;
    // 仅在拖动过程中有待跳位置、或终点与上次差较大时再跳，避免单击抬起二次 seek
    if (t != null && (lastWaveSeekT == null || Math.abs(lastWaveSeekT - t) >= 0.04)) {
      await applyWaveSeek(t);
    }
    lastWaveSeekT = null;
    if (info) setWaveHover(info);
    else setWaveHover(null);
  };

  const waveTarget = waveWrap || cv;
  waveTarget.addEventListener('pointermove', onWaveMove);
  waveTarget.addEventListener('pointerleave', onWaveLeave);
  waveTarget.addEventListener('pointerdown', onWaveDown);
  waveTarget.addEventListener('pointerup', endWaveDrag);
  waveTarget.addEventListener('pointercancel', endWaveDrag);

  meta.addEventListener('loadedmetadata', () => updateTech());
  // 推子：百分比 + dB 同步；全局默认与本曲预设分开
  if (vol) vol.value = String(globalDefaultVolume());
  setEngineVolState(volume());
  syncVolReadout();
  // 若当前已加载带预设的歌，推子显示本曲值（不改全局默认）
  if (currentPath) applySongVolumeToFader(currentPath, { writeEngine: false });
  vol?.addEventListener('input', () => {
    const v = +vol.value;
    // 点在滑条轨道上会一下跳很多：大跳变用 0.15 秒滑过去，拖动时的小步照常即时跟手
    if (Math.abs(v - getEngineVol()) > 0.1) fadeTo(v, 0.15);
    else {
      cancelFade();
      setEngineVol(v);
    }
    // 仅当「当前曲没有本曲预设」时，才把推子记成全局默认；有预设时只临时改这一次出声
    const path = currentPath || selectedSongPath;
    if (!path || getItemVolume(path) == null) {
      setGlobalDefaultVolume(v);
    }
    paintSongActive();
  });
  // 鼠标点完滑条 / 勾选 / 循环等按钮后清掉焦点：否则空格会点到「循环」而不是暂停
  $('panel-audio')?.addEventListener('pointerup', (e) => {
    const el = (e.target as Element).closest?.<HTMLElement>(
      'input[type="range"], input[type="checkbox"], button, select'
    );
    if (!el) return;
    setTimeout(() => {
      if (document.activeElement === el) el.blur();
    }, 0);
  });
  initSystemVolume();
  $('audio-vol-unity')?.addEventListener('click', () => {
    if (!vol) return;
    cancelFade();
    vol.value = '1';
    setEngineVol(1);
    const path = currentPath || selectedSongPath;
    if (!path || getItemVolume(path) == null) {
      setGlobalDefaultVolume(1);
      toast('默认音量 100%（0 dB）');
    } else {
      toast('已临时调到 100%（本曲仍有预设，可用「重置音量」清除）');
    }
    paintSongActive();
  });
  $('audio-clip')?.addEventListener('click', () => {
    resetClip();
    syncMeterReadout();
  });

  $('audio-cue-apply')?.addEventListener('click', () => saveCueFromBar());
  $('audio-vol-from-fader')?.addEventListener('click', () => {
    const volEl = $('audio-item-vol');
    if (!volEl) return;
    volEl.value = String(Math.round(volume() * 100));
    toast(`已填入推子 ${volEl.value}% · 再点保存写入本曲`);
  });
  $('audio-vol-reset')?.addEventListener('click', () => {
    resetItemVolume(selectedSongPath || currentPath);
  });
  $('audio-note-save')?.addEventListener('click', () => saveAudioNote());
  $('audio-note')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveAudioNote();
    }
  });
  ['audio-start-min', 'audio-start-sec', 'audio-fade-in', 'audio-fade-out', 'audio-item-vol'].forEach((id) => {
    $(id)?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveCueFromBar();
    });
  });
  fillCueBar(currentPath);

  btnLoop.addEventListener('click', () => {
    cycleLoopMode();
    btnLoop.blur();
  });
  // 记住上次的循环方式（默认顺序播放：放到最后一首即停）
  paintLoopMode();

  const btnGuard = $('audio-replay-guard');
  btnGuard?.addEventListener('click', () => {
    toggleReplayGuardState();
    btnGuard.blur();
  });
  syncReplayGuardButton(btnGuard);
  document.addEventListener('sp:replay-guard-changed', (e) => {
    if ((e as CustomEvent<{on?: boolean}>)?.detail?.on) {
      resetReplayBucket('audio', 'lib', playing && currentPath ? currentPath : null);
    }
    syncReplayGuardButton(btnGuard);
    paintSongActive();
  });
  document.addEventListener('sp:video-audible-started', () => {
    if (playing && !fadingOut) {
      void fadeOutPauseAudio(1.2);
      toast('已自动淡出背景音乐，避免与视频声音冲突', 2800);
    }
  });

  btnPush.addEventListener('click', () => {
    if (currentPath) pushCard().catch(() => {});
    else toast('请先选择音频');
  });

  /** 把音频路径写入音乐库（按钮导入 / 拖放共用）；非音频会被跳过；会先复制进应用库 */
  async function replaceAudioItem(oldPath: string) {
    if (!oldPath) return;
    if (document.body.classList.contains('live-locked')) {
      toast('已开启现场防误触锁：请先解锁再替换音频');
      return;
    }
    const picked = await pickFiles([{ name: '音频', extensions: AUDIO_EXT }], '选择新的音频文件替换');
    if (!picked.length) return;
    const files = await ensureLocalMediaMany([picked[0]], 'audio');
    const newPath = files[0];
    if (!newPath) return;
    if (newPath === oldPath) {
      toast('所选音频与当前文件相同');
      return;
    }
    const oldFolder = folderOfPath('audio', oldPath);
    const oldNote = getMediaNote(oldPath);
    const oldDisp = getDisplayName(oldPath, '');
    const newBase = fileName(newPath).replace(/\.[^.]+$/, '');
    const oldBase = fileName(oldPath).replace(/\.[^.]+$/, '');
    const keepCustomName = oldDisp && oldDisp !== oldBase;

    const ok = updateLibrary((items) => {
      const idx = items.findIndex((i) => i.path === oldPath);
      if (idx < 0) return;
      // 若新文件已在库中，先移除重复项再原地替换，保留原顺序
      const dupIdx = items.findIndex((i, k) => k !== idx && i.path === newPath);
      if (dupIdx >= 0) items.splice(dupIdx, 1);
      const targetIdx = items.findIndex((i) => i.path === oldPath);
      if (targetIdx >= 0) {
        items[targetIdx] = {
          ...items[targetIdx],
          path: newPath,
          name: keepCustomName ? oldDisp : newBase,
        };
      }
    });
    if (!ok) {
      toast('替换失败：无法保存曲库');
      return;
    }
    if (oldFolder) assignPath('audio', newPath, oldFolder);
    if (oldNote && !getMediaNote(newPath)) setMediaNote(newPath, oldNote);
    if (keepCustomName) setDisplayName(newPath, oldDisp);

    if (selectedSongPath === oldPath) selectedSongPath = newPath;
    if (currentPath === oldPath) {
      const wasPlaying = playing;
      await loadFile(newPath, wasPlaying);
    }

    const detail = { oldPath, newPath, newName: keepCustomName ? oldDisp : newBase, updatedEvents: 0 };
    document.dispatchEvent(new CustomEvent('sp:replace-audio-path', { detail }));
    renderList();
    toast(
      detail.updatedEvents
        ? `已替换为「${newBase}」，并同步更新 ${detail.updatedEvents} 个节目单`
        : `已替换为「${newBase}」`,
      3600,
    );
  }

  async function importAudioPaths(paths: string[]) {
    const raw = (paths || []).filter((p) => AUDIO_EXT.includes(fileExt(p)));
    const skipped = (paths || []).length - raw.length;
    if (!raw.length) {
      toast(skipped ? '当前是音频页，请拖入音频文件' : '没有可导入的音频');
      return 0;
    }
    const files = await ensureLocalMediaMany(raw, 'audio');
    if (!files.length) return 0;
    let added = 0;
    let movedToDir = 0;
    const ok = updateLibrary((items) => {
      for (const f of new Set(files)) {
        if (items.some((i) => i.path === f)) {
          if (assignToSelectedFolder('audio', f)) movedToDir++;
          continue;
        }
        items.push({ id: genId(), type: 'audio', path: f, name: fileName(f).replace(/\.[^.]+$/, '') });
        assignToSelectedFolder('audio', f);
        added++;
      }
    });
    if (!ok) {
      toast('保存曲库失败');
      return 0;
    }
    for (const path of files) missingPaths.delete(path);
    if (audioSearch && !visibleAudioItems().some(it => it.path === files[0])) {
      audioSearch = '';
      if ($('audio-search')) $('audio-search')!.value = '';
    }
    renderList();
    revealImportedMedia('audio', files[0]);
    const tip = added
      ? `已添加 ${added} 首到音乐库（已存应用目录）`
      : (movedToDir ? `已归入当前目录（${movedToDir} 首）` : '已定位到音乐库中的原曲，保留播放设置');
    toast(skipped ? `${tip}（跳过 ${skipped} 个非音频）` : tip);
    if (!currentPath) {
      const first = eventAudioItems()[0];
      if (first) loadFile(first.path, false);
    }
    return added;
  }

  document.addEventListener('sp:import-audio', async () => {
    const files = await pickFiles([{ name: '音频', extensions: AUDIO_EXT }], '导入音频');
    if (!files.length) return;
    await importAudioPaths(files);
  });

  document.addEventListener('sp:drop-files', (e) => {
    if ((e as CustomEvent<{module: string}>).detail?.module !== 'audio') return;
    importAudioPaths((e as CustomEvent<{paths: string[]}>).detail.paths || []);
  });

  $('audio-pack-export')?.addEventListener('click', () => exportAudioPack());
  $('audio-pack-import')?.addEventListener('click', () => importAudioPack());
  listen('sp-audio-pack', (e) => {
    const p = e?.payload || e;
    if (!p?.message) return;
    const tip = $('list-title');
    if (tip && getActiveModule() === 'audio') {
      if (!tip.dataset.packMsg) tip.dataset.packMsg = tip.textContent;
      tip.textContent = p.message;
    }
  });

  document.addEventListener('sp:clear-list', () => {
    if (getActiveModule() !== 'audio') return;
    // 只清音乐库，节目单里的歌不动
    const snap = libraryRaw().map((i) => ({ ...i }));
    if (!snap.length) return;
    updateLibrary((items) => { items.length = 0; });
    pushUndo(`清空音乐库（${snap.length} 首）`, () => restoreLibrary(snap));
    audioCommand('audio_stop').catch(() => {});
    currentPath = null;
    playPath = null;
    playing = false;
    pos = 0;
    peaks = null;
    waveDur = 0;
    $('audio-title')!.textContent = '未选择音频';
    updatePlayBtn();
    renderList();
    clearOutput();
  });

  window.addEventListener('resize', () => { draw(); drawSpectrum(); drawVU(); });
}

/** 软件当前选用的输出声卡；空则后端按本进程实际出声设备或系统默认设备处理 */
function sysVolDeviceName() {
  return (lsGet(LS_DEVICE_NAME, null) as string | null) || null;
}

/**
 * 「系统」音量条：跟软件当前出声的那块设备，而不是只跟 Windows 默认播放设备。
 * 音乐页可见时每 0.4 秒读一次；系统音量键若改的是默认设备，后端会把变化同步到软件输出。
 */
function initSystemVolume() {
  const wrap = $('sys-vol-wrap');
  const slider = $('sys-volume');
  const label = $('sys-vol-label');
  if (!wrap || !slider) return;
  let dragging = false;
  let setBusy = false;
  let setPending: number | null = null;
  let failCount = 0;

  const paint = (st: SystemVolume) => {
    wrap.classList.remove('is-unavailable');
    wrap.classList.toggle('is-muted', !!st.muted);
    if (!dragging) slider.value = String(st.volume);
    const pct = Math.round(st.volume * 100);
    if (label) label.textContent = st.muted ? '静音' : `${pct}%`;
    const dev = st.device ? `当前输出：${st.device}。` : '';
    wrap.title = `${dev}拖动这里会改变软件正在使用的声卡音量。实际出声 = 系统 × VOL`;
    paintSysMutePill(st);
  };
  const unavailable = () => {
    wrap.classList.add('is-unavailable');
    if (label) label.textContent = '--';
  };

  async function refresh() {
    if (dragging || setBusy) return;
    try {
      paint(await invoke('system_volume_get', { deviceName: sysVolDeviceName() }));
      failCount = 0;
    } catch {
      // 偶发失败（切换默认设备的瞬间）不立刻变灰
      if (++failCount >= 3) unavailable();
    }
  }

  // 拖动时只保留最新值，前一次设置完成再发下一次，不堆积
  async function pushSet() {
    if (setBusy || setPending == null) return;
    setBusy = true;
    const v = setPending;
    setPending = null;
    try {
      paint(await invoke('system_volume_set', { v, deviceName: sysVolDeviceName() }));
    } catch (err) {
      toast('无法设置系统音量：' + err);
    } finally {
      setBusy = false;
      if (setPending != null) pushSet();
    }
  }

  slider.addEventListener('pointerdown', () => { dragging = true; });
  const endDrag = () => { dragging = false; };
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('pointercancel', endDrag);
  slider.addEventListener('input', () => {
    setPending = +slider.value;
    if (label && !wrap.classList.contains('is-muted')) label.textContent = `${Math.round(setPending * 100)}%`;
    pushSet();
  });

  refresh();
  let muteTick = 0;
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    // 音频页：高频跟滑条；其它页：约 1.2s 一拍只为顶栏「系统静音」告警
    if (getActiveModule() === 'audio') {
      refresh();
      return;
    }
    muteTick += 1;
    if (muteTick % 3 === 0) refreshMuteWatch();
  }, 400);
  // 切回音乐页时立刻刷新，不等下一拍（顺带覆盖 visibilitychange 的场景）
  document.addEventListener('visibilitychange', () => {
    if (getActiveModule() === 'audio') refresh();
    else refreshMuteWatch();
  });
  document.addEventListener('sp:module-change', (e) => {
    if (e.detail === 'audio') refresh();
  });
  document.addEventListener('sp:audio-device-changed', () => { refresh(); });
  // 启动后立刻拉一拍，不必先进音频页才看得到系统静音告警
  refreshMuteWatch();
}

/** 顶栏系统静音告警：Fn 静音后 UI 仍在播、现场无声时一眼可见 */
let lastSysMute = false;
async function refreshMuteWatch() {
  try {
    const st = await invoke('system_volume_get', { deviceName: sysVolDeviceName() });
    paintSysMutePill(st);
  } catch { /* 非 Windows / 偶发失败忽略 */ }
}

function paintSysMutePill(st: SystemVolume) {
  const silent = !!st?.muted || (typeof st?.volume === 'number' && st.volume <= 0.01);
  let pill = $('btn-sys-mute-pill');
  if (!pill) {
    const host = document.querySelector<HTMLElement>('.output-controls');
    const before = $('btn-fs-output');
    if (!host) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'btn-sys-mute-pill';
    pill.className = 'btn btn-ghost-top sys-mute-pill hidden';
    pill.addEventListener('click', async () => {
      try {
        const cur = await invoke('system_volume_get', { deviceName: sysVolDeviceName() });
        const target = Math.max(0.35, Number(cur?.volume) || 0.35);
        const next = await invoke('system_volume_set', { v: target, deviceName: sysVolDeviceName() });
        paintSysMutePill(next);
        toast(`已恢复系统音量 ${Math.round((next?.volume || target) * 100)}%`, 2200);
      } catch (err) {
        toast('无法恢复系统音量：' + ((err as Error)?.message || err));
      }
    });
    if (before) host.insertBefore(pill, before);
    else host.appendChild(pill);
  }
  pill.classList.toggle('hidden', !silent);
  pill.classList.toggle('is-on', silent);
  pill.textContent = st?.muted ? '⚠ 系统静音' : '⚠ 系统音量≈0';
  pill.title = 'Windows 系统静音或音量过低 · 点击恢复到安全音量（并取消静音）';
  if (silent && !lastSysMute) {
    toast('系统静音中 · 现场可能无声 · 点顶栏「系统静音」恢复', 4000);
  }
  lastSysMute = silent;
}

/** 节目单/外部调用；opts.stay=true 时不切换 Tab，并优先出声 */
export async function playByPath(path: string, opts: LoadOptions = {}) {
  if (!opts.stay) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'audio' }));
  }
  pendingOutputSeq = opts.outputSeq != null ? opts.outputSeq : null;
  await loadFile(path, true, {
    stay: !!opts.stay,
    skipList: !!opts.stay,
    pushOutput: opts.pushOutput,
    stepTrack: opts.stepTrack,
  });
}

/** 完全停止后台音乐（漂浮条「关闭」） */
export async function stopAudio() {
  const gen = ++loadGen;
  ++ctlGen;
  invalidateAudioLoad();
  cancelFade();
  fadeOutStarted = false;
  try {
    await audioCommand('audio_stop', {userStop:true});
  } catch (err) {
    if (gen === loadGen) toast('未确认音乐已停止，请检查播放状态');
    return false;
  }
  if (gen !== loadGen) return false;
  ++ctlGen;
  playPath = null;
  seekGuardUntil = 0;
  playing = false;
  pos = 0;
  updatePlayBtn();
  if (getActiveModule() === 'audio') renderList();
  return true;
}

/**
 * 键盘 ↑/↓ 调推子（main.js：音乐页，或节目单当前条是音乐时）。
 * 滑条、百分比、dB 一起变；用很短的渐变过去，按住连发也不爆音。
 * @returns {number|null} 调整后的音量 0~1
 */
export function nudgeAudioVolume(step: number) {
  const vol = $('audio-volume');
  if (!vol) return null;
  const v = Math.round(Math.max(0, Math.min(1, volume() + step)) * 100) / 100;
  vol.value = String(v);
  fadeTo(v, 0.08);
  const path = currentPath || selectedSongPath;
  if (!path || getItemVolume(path) == null) {
    setGlobalDefaultVolume(v);
  }
  paintSongActive();
  return v;
}

/** 节目单进度条用 */
export function getAudioSnapshot() {
  const meta = $('audio-meta')!;
  const duration = waveDur || +(meta?.duration!) || 0;
  return {
    path: currentPath,
    name: currentName,
    playing,
    pos,
    duration,
    loopMode,
    source: playSource,
  };
}

/** 手机遥控：刚才 / 当前 / 下一条（按可见列表） */
export function getAudioNeighbors() {
  const items = visibleAudioItems();
  if (!items.length) return { prev: null, now: null, next: null };
  let idx = items.findIndex((i) => i.path === currentPath);
  if (idx < 0) idx = items.findIndex((i) => i.path === selectedSongPath);
  const brief = (it: Track | undefined, i: number) => (it ? {
    name: cardLabel(it),
    type: 'audio',
    typeLabel: '音乐',
    note: (getMediaNote(it.path) || '').trim().slice(0, 60),
    index: i + 1,
  } : null);
  if (idx < 0) {
    return { prev: null, now: null, next: brief(items[0], 0) };
  }
  return {
    prev: idx > 0 ? brief(items[idx - 1], idx - 1) : null,
    now: brief(items[idx], idx),
    next: idx < items.length - 1 ? brief(items[idx + 1], idx + 1) : null,
  };
}

/** Pad 触控导播台：可见音频曲目列表 + 当前音量 */
export function getAudioRemoteList() {
  const items = visibleAudioItems().map((it, i) => ({
    index: i + 1,
    path: it.path,
    name: cardLabel(it),
    note: (getMediaNote(it.path) || '').trim().slice(0, 60),
    active: it.path === currentPath,
    playing: it.path === currentPath && playing,
  }));
  return { items, volume: volume() };
}

/** Pad 触控导播台：直接设置音量（0~1） */
export function setAudioVolume(v: number) {
  const clamped = Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100) / 100;
  const vol = $('audio-volume');
  if (vol) vol.value = String(clamped);
  fadeTo(clamped, 0.08);
  const path = currentPath || selectedSongPath;
  if (!path || getItemVolume(path) == null) setGlobalDefaultVolume(clamped);
  paintSongActive();
  return clamped;
}

let seekSeq = 0;
let seeking: Promise<void> = Promise.resolve();
export function seekAudio(t: number) {
  if (!currentPath || !Number.isFinite(t)) return;
  const seq = ++seekSeq;
  const load = loadGen;
  const ready = pendingAudioLoad();
  const current = () => seq === seekSeq && load === loadGen;
  const dur = waveDur || +($('audio-meta')?.duration!) || 0;
  const target = Math.max(0, dur ? Math.min(t, dur) : t);
  pos = target;
  seekGuardUntil = Date.now() + 10000;
  fadeOutStarted = false;
  if (isFading()) {
    cancelFade();
    setEngineVol(volume());
  }
  // 最多一个定位在途。拖动中间点可跳过，松手位置必须执行。
  seeking = seeking.then(async () => {
    if (!current()) return;
    if (ready && (!await ready || !current())) {
      if (current()) seekGuardUntil = 0;
      return;
    }
    const st = await invoke('audio_state');
    if (!current()) return;
    if (st?.exists && isEnginePath(st.path)) {
      await audioCommand('audio_seek', { t: target });
    } else if (!st?.exists && !playing && !ready) {
      await startPlayback(target, { noFade:true, skipList:true, forceAt:true, paused:true });
    } else {
      throw Error('当前曲目已变化');
    }
    if (!current()) return;
    pos = target;
    seekGuardUntil = Date.now() + 350;
  }).catch(err => {
    if (!current()) return;
    seekGuardUntil = 0;
    toast('跳转未成功，请检查当前曲目');
    console.warn('seekAudio', err);
  });
  return seeking;
}

export function cycleLoopMode() {
  loopMode = loopMode === 'all' ? 'one' : loopMode === 'one' ? 'none' : 'all';
  lsSet(LS_LOOP, loopMode);
  syncRepeat(currentPath);
  paintLoopMode();
  return loopMode;
}

/** 底部循环按钮 + 节目单音乐条上的同款按钮 */
function paintLoopMode() {
  const label = getLoopModeLabel();
  const btnLoop = $('audio-loop')!;
  if (btnLoop) btnLoop.textContent = label;
  const pgLoop = $('pg-audio-loop');
  if (pgLoop && !['stop', 'next-audio', 'next-all'].includes(pgLoop.dataset.mode || '')) {
    pgLoop.textContent = label;
    pgLoop.dataset.mode = loopMode;
  }
}

export function getLoopModeLabel() {
  return { all: '列表循环', one: '单曲循环', none: '顺序播放' }[loopMode] || '顺序播放';
}

/** 现场一键平滑淡出并暂停（归零后恢复原目标音量，下次起播不静音） */
let ducked = false;
let duckSavedVol: number | null = null;
let duckSince = 0;
let duckTick = 0;
let duckLongToastAt = 0;

function fmtDuckClock(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

function duckElapsedSec() {
  if (!ducked || !duckSince) return 0;
  return Math.max(0, Math.floor((Date.now() - duckSince) / 1000));
}

function ensureDuckTick() {
  if (duckTick) return;
  duckTick = setInterval(() => {
    if (!ducked) {
      clearInterval(duckTick);
      duckTick = 0;
      return;
    }
    paintDuckBtns();
    const sec = duckElapsedSec();
    if (sec >= 180 && Date.now() - duckLongToastAt > 90000) {
      duckLongToastAt = Date.now();
      toast(`🎙 仍在压低（已 ${fmtDuckClock(sec)}）· 点顶栏或 Alt+D 恢复`, 3500);
    }
  }, 1000);
}

function paintDuckBtns() {
  for (const id of ['audio-duck', 'bg-audio-duck', 'audio-float-duck']) {
    const b = $(id);
    if (!b) continue;
    b.classList.toggle('active', ducked);
    b.classList.toggle('is-on', ducked);
    b.textContent = ducked ? '🔊 恢复' : '🎙 压低';
    b.title = ducked ? '恢复压低前的音量（Alt+D）' : '司仪/牧师讲话时平滑压低背景音乐到 22%（Alt+D）';
  }
  let pill = $('btn-duck-pill');
  if (!pill) {
    const host = document.querySelector<HTMLElement>('.output-controls');
    const before = $('btn-fs-output');
    if (host) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.id = 'btn-duck-pill';
      pill.className = 'btn btn-ghost-top duck-pill hidden';
      pill.addEventListener('click', () => { toggleAudioDuck(); });
      if (before) host.insertBefore(pill, before);
      else host.appendChild(pill);
    }
  }
  if (pill) {
    const sec = duckElapsedSec();
    pill.classList.toggle('hidden', !ducked);
    pill.classList.toggle('is-on', ducked);
    pill.textContent = ducked
      ? (sec >= 10 ? `🎙 已压低 · ${fmtDuckClock(sec)}` : '🎙 已压低')
      : '🎙 压低';
    pill.title = ducked
      ? `背景音乐已压低 ${fmtDuckClock(sec)} · 点击或 Alt+D 恢复`
      : 'Alt+D 压低背景音乐';
  }
}

export function isAudioDucked() {
  return !!ducked;
}

/** 一键说话压低（Duck）：0.7s 平滑压低至 22%，再按一次 0.8s 平滑恢复原音量 */
export async function toggleAudioDuck() {
  if (!ducked) {
    const base = volume();
    duckSavedVol = base;
    ducked = true;
    duckSince = Date.now();
    duckLongToastAt = 0;
    paintDuckBtns();
    ensureDuckTick();
    const target = Math.min(base, Math.max(0.08, +(base * 0.22).toFixed(2)));
    toast('🎙 已压低背景音乐（再按 Alt+D 平滑恢复）', 2200);
    await fadeTo(target, 0.7);
  } else {
    const restore = duckSavedVol != null ? duckSavedVol : volume();
    ducked = false;
    duckSavedVol = null;
    duckSince = 0;
    paintDuckBtns();
    toast('🔊 正在平滑恢复音量…', 1800);
    await fadeTo(restore, 0.8);
  }
  return ducked;
}

let fadingOut = false;

function paintFadeBtns() {
  for (const id of ['audio-fade-pause', 'bg-audio-fade', 'audio-float-fade'] as const) {
    const b = $(id) as HTMLButtonElement | null;
    if (!b) continue;
    b.classList.toggle('is-on', fadingOut);
    b.classList.toggle('active', fadingOut);
    b.textContent = fadingOut ? '淡出中…' : (id === 'audio-fade-pause' ? (b.dataset.label || '淡出停') : '淡出停');
    b.title = fadingOut
      ? '正在平滑淡出并暂停…'
      : '2.5 秒柔和淡出并暂停（Shift+Space）';
    b.disabled = !!fadingOut;
  }
}

export function isAudioFadingOut() {
  return !!fadingOut;
}

export async function fadeOutPauseAudio(durationSec = 2.5) {
  if (!currentPath || !playing || fadingOut) return false;
  const savedVol = volume();
  const genBefore = getFadeGen() + 1;
  fadingOut = true;
  paintFadeBtns();
  toast(`正在淡出暂停（${durationSec}s）…`, 1800);
  try {
    await fadeTo(0, durationSec);
    if (getFadeGen() !== genBefore || !playing) return false;
    const ready = pendingAudioLoad();
    if (ready && (!await ready || getFadeGen() !== genBefore || !playing)) return false;
    const control = ++ctlGen;
    const load = loadGen;
    await audioCommand('audio_pause');
    if (control !== ctlGen || load !== loadGen) return false;
    playing = false;
    if (getFadeGen() === genBefore) setEngineVol(savedVol);
    updatePlayBtn();
    paintSongActive();
    return true;
  } catch (err) {
    if (getFadeGen() === genBefore) setEngineVol(savedVol);
    toast('淡出暂停失败：' + err);
    return false;
  } finally {
    fadingOut = false;
    paintFadeBtns();
  }
}

/** 声卡掉线 / 回落默认设备：顶栏可点 pill，对齐系统静音告警 */
function paintDeviceFallbackPill(deviceName: string) {
  let pill = $('btn-device-fallback-pill');
  if (!pill) {
    const host = document.querySelector<HTMLElement>('.output-controls');
    const before = $('btn-fs-output');
    if (!host) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'btn-device-fallback-pill';
    pill.className = 'btn btn-ghost-top device-fallback-pill is-on';
    pill.addEventListener('click', () => {
      $('btn-settings')?.click();
      setTimeout(() => {
        document.querySelector<HTMLElement>('[data-pop-tab="audio"]')?.click();
        $('btn-refresh-devices')?.click();
        $('sel-audio-device')?.focus();
      }, 40);
      toast('请重选声卡或点「刷新设备」', 2800);
    });
    if (before) host.insertBefore(pill, before);
    else host.appendChild(pill);
  }
  pill.classList.remove('hidden');
  pill.classList.add('is-on');
  pill.textContent = '⚠ 声卡已回落';
  pill.title = deviceName
    ? `找不到声卡「${deviceName}」，已改用系统默认 · 点击打开设置重选`
    : '声卡已回落到系统默认 · 点击打开设置重选';
  // 用户重选设备后清掉
  const sel = $('sel-audio-device');
  if (sel && !sel._fallbackClearBound) {
    sel._fallbackClearBound = true;
    sel.addEventListener('change', () => {
      $('btn-device-fallback-pill')?.classList.add('hidden');
    });
  }
}
