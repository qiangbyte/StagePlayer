import { getActiveModule } from './workspace.js';
import { emitBus } from './sp-bus.js';
declare global {
  interface DocumentEventMap {
    'sp:drop-files': CustomEvent<{module: string; paths: string[]}>;
    'sp:lyrics-clear-text': CustomEvent<{fromShortcut?: boolean}>;
    'sp:output-changed': CustomEvent<Frame>;
  }
}
import type { ProgramItem, StoredItem, SongBackground } from './program-store.js';
export interface SongDraft {
  title: string;
  text: string;
  bg?: SongBackground | null;
  source?: string;
}
export interface LibrarySong extends SongDraft {
  id: string;
  lyricist?: string; singer?: string; category?: string; hymnal?: string; updatedAt?: number;
  layout?: {pageLines: number; subtitle: boolean} | null;
  score?: {kind: string; path?: string | null; url?: string} | null;
  cues?: unknown[];

  fontScale?: number | null;
  coverScale?: number | null;
  order?: {sections: string[]; sequence: number[]} | null;
  origBg?: SongBackground | null;
  copyOf?: string;
}

import type { Frame } from './stage.js';
import type { LyricSheet } from './lyrics-show-render.js';
type BibleInsert = {title?: string; text?: string; pagesOnly?: string; project?: boolean};
export type Draft = SongDraft & Partial<LibrarySong> & {img?: string};
// 歌词投屏模块：歌词库 + 逐行控制 + 段落快速跳转（副歌 / 主歌 / 桥段 …）
// 敬拜现场领唱随时可能转副歌：一个键就能切过去，大屏平滑滚动

import {
  pickFiles, esc, fileName, lsGet, lsSet, toast, convertFileSrc, invoke, listen, IMAGE_EXT, VIDEO_EXT,
} from './util.js';
import { pushToOutput, claimOutputSeq, getCurrentOutput } from './output-main.js';
import { renderOutput } from './output-core.js';
import { on } from './sp-bus.js';
import { pushUndo } from './undo.js';
import { readPect } from './pect-import.js';
import { readPptLyrics } from './ppt-lyrics-import.js';
import { inspectLyrics,openProof } from './service-batch.js';
import { showCtxMenu } from './ctx-menu.js';
import { ensureLocalMedia } from './media-vault.js';
import { runImport } from './import-progress.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';
import { runScoreSearchToSong } from './score-search-ui.js';
import { editSongOrder } from './song-order.js';
import { songSheet, validOrder, mapSongLine, songPresentation, removeSongPage, insertAfterPage } from './lyrics-layout.js';
import {themedBackground} from './lyrics-show-render.js';
import { programLyricBg } from './program-relink.js';
import { upsertScoreCache } from './score-cache.js';
import { bindCardDrag } from './list-drag.js';
import { openMediaBgPicker } from './media-bg-picker.js';
import { openLyricsExportDialog, importLyricsPackFile } from './lyrics-io.js';
import { openExportPptxDialog, openSongDbModal } from './song-db-ui.js';
import {
  parseLyricSheet, parseSectionHeader, paletteFromColor, hslToHex, LSHOW_SWATCHES, defaultLshowBg, buildCoverPage,
} from './lyrics-show-render.js';

const LS_SONGS = 'sp.lyrics.songs';
const LS_STYLE = 'sp.lyrics.style';
const LS_CUR = 'sp.lyrics.current';
const LS_AUTO = 'sp.lyrics.autoPlay';
const LS_MIC = 'sp.lyrics.micDevice';
const LS_MIC_NAME = 'sp.lyrics.micDeviceName';
const LS_MIC_CH = 'sp.lyrics.micChannel';
const LS_MIC_REF = 'sp.lyrics.refChannel';
const LS_CAT_COLLAPSE = 'sp.lyrics.catCollapsed';
const LS_CATS = 'sp.lyrics.cats';
const DEFAULT_CAT = '未分类';
/** 记录当前所在分类，新建/导入/搜歌谱默认归入当前分类而非落到未分类 */
let currentActiveCat = '';
function activeCategory(cats = allCategories()) {
  if (currentActiveCat && cats.includes(currentActiveCat)) return currentActiveCat;
  if (song) {
    const c = songCategory(song);
    if (cats.includes(c)) return c;
  }
  return cats[0] || '';
}
function resolveDefaultImportCat() {
  if (currentActiveCat && currentActiveCat !== DEFAULT_CAT && allCategories().includes(currentActiveCat)) {
    return currentActiveCat;
  }
  if (song) {
    const c = songCategory(song);
    if (c && c !== DEFAULT_CAT) return c;
  }
  return DEFAULT_CAT;
}

const $ = (id: string) => document.getElementById(id)!;
const genId = () => 'ly' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** scroll 一句一句滚动 / stanza 整段显示逐句高亮 / page 一段一页，按段翻 */
const lyricMode=()=>playingLyricItem?.lyricTheme?.mode;
const lyricStep=()=>lyricMode()?(lyricMode()==='line2'?2:1):style.step;
const lyricView=()=>lyricMode()?(lyricMode()==='page'?'page':'scroll'):style.view;
const isPage = (at = active) => lyricView() === 'page' || sheet.sections[sheet.secOf[at]]?.type === 'bible';

// 编曲标签快捷键：V 主歌 / C 副歌 / E 尾奏；I 前奏 / N 间奏 / L 衔接；Q 桥段
const SEC_KEYS: Record<string, string> = {
  cover: 'T', verse: 'V', chorus: 'C', ending: 'E', intro: 'I', inter: 'N', link: 'L', bridge: 'Q', pre: 'P',
};

let songs = (lsGet(LS_SONGS, []) as LibrarySong[] || []).filter((s) => s && s.id);
let style = {
  view: 'scroll' as 'scroll' | 'page' | 'stanza', step: 1 as 1 | 2, scale: 1, font: 'fzchs', anim: 'fade',
  showLabel: true, showTitle: false, showJianpu: false,
  letterSpacing: 0, lineHeight: 1.35,
  textColor: '#ffffff', chromaBox: false,
  ...(lsGet(LS_STYLE, {}) || {}) as {chromaBottom: number; textFx: 'depth' | 'stroke' | 'band' | 'glow'; valign: 'top' | 'upper' | 'center'},
};
if (style.letterSpacing == null || Number.isNaN(+style.letterSpacing)) style.letterSpacing = 0;
if (style.lineHeight == null || Number.isNaN(+style.lineHeight)) style.lineHeight = 1.35;
// 简谱投屏暂不开放：识谱还不够稳，错一个音现场会唱错
style.showJianpu = false;
// 旧的「整段显示，逐句高亮」并入「一段一段」：整段显示就整段全亮、按段切换
if (style.view === 'stanza') style = { ...style, view: 'page', step: 1 };
let curId = lsGet(LS_CUR, null) as string | null;
/** 正在控制的歌（可能来自节目单快照，不在歌词库里） */
let song: LibrarySong | null = null;
let sheet: Omit<LyricSheet, 'jianpu'> & {jianpu?: LyricSheet['jianpu']} = { lines: [], times: [], secOf: [], sections: [] };
let active = 0;
const LS_CUE = 'sp.lyrics.standbyOnClick';
let clickToCue = lsGet(LS_CUE, false) === true;
let cue = -1;
let textCleared = false;
let clearedRestorePayload: Frame | null = null;
let filter = '';
let selectedIds = new Set<string>();
let batchMode = false;
let collapsedCats = new Set((lsGet(LS_CAT_COLLAPSE, []) as string[] || []).filter(Boolean));
let customCats = new Set(
  (lsGet(LS_CATS, []) as string[] || [])
    .map((c) => String(c || '').trim())
    .filter((c) => c && c !== DEFAULT_CAT),
);

/** 自动播放：优先语音跟词（FunASR-Nano 歌词模型）；失败则回退字数/时间轴 */
let autoPlay = !!lsGet(LS_AUTO, false);
let autoArmed = false;
let autoLineStartedAt = 0;
let autoDwellMs = 4000;
let autoRaf = 0;
let autoManualHoldUntil = 0;
let autoAsrMode = false; // true = 正在用麦克风 ASR 跟词
let autoAsrText = '';
let autoFollowUnlisten: (() => void) | null = null;
/** 会话中断自动续接的机会：每次用户开启跟词时重置，续接一次后不再自动重试 */
let autoResumeTried = false;
/** off | open | wait | live | hear */
let autoMicState = 'off';
let autoMicName = '';
let autoRmsDb: number | null = null;
let autoMicPct = 0;

function saveSongs() { return lsSet(LS_SONGS, songs); }
function saveStyle() { lsSet(LS_STYLE, style); }
function libSong(id: string | undefined | null) { return songs.find((s) => s.id === id) || null; }
function lastBg() {
  const s = [...songs].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  return { ...defaultLshowBg(), ...(s?.bg || {}) };
}

// ---------- 载入 / 导航 ----------

// 保留原歌曲对象供编辑，只有从节目单播放时才使用本场找回的背景。
let playingLyricItem: StoredItem | null = null;
function playbackBg() {
  const bg = programLyricBg(playingLyricItem, song);
  if (!bg?.relinkedFrom) return bg;
  const { relinkedFrom, ...display } = bg;
  return display;
}

function loadSong(s: LibrarySong | null, at = -1, item: StoredItem | null = null) {
  const prevSongId = song?.id || null;
  const switchingSong = prevSongId !== (s?.id || null);
  if (switchingSong) {
    flushPendingTextEdit();
    // 切歌时若焦点还在标题/正文框，主动同步内容并失焦，避免旧歌输入误覆盖新歌
    const t = $('lshow-title') as HTMLInputElement;
    const ta = $('lshow-text') as HTMLTextAreaElement;
    if (t && document.activeElement === t) t.blur();
    if (ta && document.activeElement === ta) ta.blur();
  }
  playingLyricItem = item;
  song = s;
  sheet = songSheet(s);
  if (!sheet.lines.length) {
    active = -1;
  } else if (at >= 0) {
    active = Math.min(at, sheet.lines.length - 1);
  } else {
    // 若切回「大屏正在投的这首歌」，还原大屏当前行高亮；否则保持未选中（-1），避免误以为第一段已上大屏
    const out = getCurrentOutput();
    if (out?.kind === 'lyricshow' && s && out.songId === s.id) {
      active = Math.min(Math.max(0, out.active! | 0), sheet.lines.length - 1);
    } else {
      active = -1;
    }
  }
  if (s && libSong(s.id)) {
    curId = s.id;
    lsSet(LS_CUR, curId);
    currentActiveCat = songCategory(s);
  }
  renderList();
  renderEditor();
  renderLines();
  renderMini();
  resetAutoClock();
  paintAutoUi();
}

function isLive() {
  const out = getCurrentOutput();
  return out?.kind === 'lyricshow' && !!song && out.songId === song.id;
}

function previewIndex(at = active) {
  if (!sheet.lines.length) return -1;
  if (isPage(at)) {
    const ns = sheet.sections[(sheet.secOf[at] | 0) + 1];
    return ns ? ns.start : -1;
  }
  if (lyricStep() === 2) {
    const sec = secAt(at);
    const n = at + 2;
    if (sec && n < sec.end) return n;
    const ns = sheet.sections[(sheet.secOf[at] | 0) + 1];
    if (ns) return ns.start;
    return sheet.lines.length ? 0 : -1;
  }
  if (at + 1 < sheet.lines.length) return at + 1;
  return sheet.lines.length ? 0 : -1;
}

export function isLyricsTextCleared() {
  return !!textCleared;
}

function paintClearTextBtn() {
  const btn = $('lshow-clear-text') as HTMLButtonElement;
  if (btn) {
    btn.classList.toggle('accent', textCleared);
    btn.textContent = textCleared ? '恢复字幕' : '🧹 清除字幕';
    btn.title = textCleared
      ? '大屏字幕已清除（保留当前背景）· 点击恢复，或点任意段落/翻页自动恢复（Alt+K）'
      : '一键清空大屏字幕文字，保留背景/纯绿幕不闪黑（点段落或翻页自动恢复 · 快捷键 Alt+K）';
  }
  document.dispatchEvent(new CustomEvent('sp:lyrics-clear-state', { detail: { cleared: textCleared } }));
}

function emptyLyricsPayload(bgSource: SongBackground | undefined): import('./stage.js').Picture<'lyricshow'> {
  const bg = { ...defaultLshowBg(), ...(bgSource || {}) };
  return {
    kind: 'lyricshow' as const,
    cleared: true,
    songId: song?.id || '__clear__',
    title: '',
    lines: [],
    jianpu: [],
    secOf: [],
    sections: [],
    active: -1,
    preview: -1,
    autoPlay: false,
    step: 1,
    view: 'page',
    bg,
    style: {
      scale: style.scale,
      font: style.font,
      anim: 'none',
      showLabel: false,
      showTitle: false,
      showJianpu: false,
      letterSpacing: style.letterSpacing,
      lineHeight: style.lineHeight,
      textColor: style.textColor || '#ffffff',
      chromaBox: false,
      chromaBottom: Number.isFinite(+style.chromaBottom) ? +style.chromaBottom : 4.5,
      valign: 'center',
      textFx: style.textFx || 'depth',
    },
  };
}

function toggleClearLyricsText({ fromShortcut = false } = {}) {
  const curOut = getCurrentOutput();
  const onLyricsTab = getActiveModule() === 'lyrics';
  if (!textCleared) {
    // 快捷键 Alt+K 保护：若当前大屏在放 PPT / 视频且不在歌词页，绝不误覆盖正在播放的 PPT / 视频
    if (fromShortcut && !onLyricsTab && curOut?.kind !== 'lyricshow') {
      toast('当前大屏不是字幕画面（如需黑屏请按 B）', 2200);
      return false;
    }
    const bg = (curOut?.kind === 'lyricshow' && curOut?.bg)
      ? curOut.bg
      : (playbackBg() || lastBg());
    clearedRestorePayload = curOut?.kind === 'lyricshow' ? { ...curOut } : null;
    textCleared = true;
    pushToOutput(emptyLyricsPayload(bg), claimOutputSeq());
    paintClearTextBtn();
    paintLines();
    renderMini();
    const isGreen = bg?.mode === 'chroma' && String(bg?.color || '').toLowerCase() !== '#000000';
    toast(isGreen ? '已清除字幕（保持纯绿幕 · 翻页自动恢复）' : '已清除字幕（保留当前背景 · 翻页自动恢复）', 2600);
    return true;
  }
  const restore = clearedRestorePayload;
  clearedRestorePayload = null;
  textCleared = false;
  paintClearTextBtn();
  if (restore && restore.kind === 'lyricshow' && Array.isArray(restore.lines) && restore.lines.length) {
    // 优先精准恢复清字前的大屏字幕（兼容从节目单投出的歌词卡）
    pushToOutput(restore, claimOutputSeq());
    paintLines();
    renderMini();
    toast('已恢复字幕显示', 1800);
  } else if (song && sheet.lines.length) {
    push();
    paintLines();
    renderMini();
    toast('已恢复字幕显示', 1800);
  }
  return false;
}

function songBaseScale(s = song) {
  const own = Number(s?.fontScale);
  if (Number.isFinite(own) && own > 0) return own;
  return Number(style.scale) || 1;
}

export function readingStyle(percent = 100) {
  const base = songBaseScale(song);
  return { ...style, scale: Math.min(2.4, Math.max(.7, base * (percent || 100) / 100)) };
}

function payload(at = active, previewOnly = false): import('./stage.js').Picture<'lyricshow'> {
  if (textCleared && !previewOnly) {
    return emptyLyricsPayload(playbackBg() || lastBg());
  }
  const preview = previewIndex(at);
  const safeActive = Math.max(0, at);
  const coverScale = Number(song?.coverScale);
  return {
    kind: 'lyricshow' as const,
    songId: song!.id,
    title: song!.title || '',
    lines: sheet.lines,
    jianpu: sheet.jianpu || [],
    secOf: sheet.secOf,
    sections: sheet.sections,
    active: safeActive,
    preview,
    autoPlay: autoPlay && autoArmed,
    step: lyricStep() === 2 ? 2 : 1,
    view: isPage(at) ? 'page' : lyricView() === 'stanza' ? 'stanza' : 'scroll',
    bg: themedBackground(playbackBg()||undefined,playingLyricItem?.lyricTheme),
    style: {
      scale: readingStyle(sheet.sections[sheet.secOf[safeActive]]?.fontPercent).scale,
      coverScale: Number.isFinite(coverScale) && coverScale > 0 ? coverScale : null,
      font: style.font,
      anim: style.anim,
      showLabel: style.showLabel,
      showTitle: style.showTitle,
      showJianpu: false,
      letterSpacing: style.letterSpacing,
      lineHeight: style.lineHeight,
      textColor: style.textColor || '#ffffff',
      chromaBox: !!style.chromaBox,
      chromaBottom: Number.isFinite(+style.chromaBottom) ? +style.chromaBottom : 4.5,
      valign: ['top', 'upper', 'center'].includes(style.valign) ? style.valign : 'center',
      textFx: ['depth', 'stroke', 'band', 'glow'].includes(style.textFx) ? style.textFx : 'depth',
      ...playingLyricItem?.lyricTheme?.style,
    },
  };
}

/** 当前句停留时长：有 LRC 用时间差；否则按字数估算，并略早挂起「预计下一句」 */
function dwellForActive() {
  const times = sheet.times || [];
  const t0 = times[active];
  const next = previewIndex();
  if (t0 != null && next >= 0 && times[next] != null && times[next] > t0) {
    return Math.min(12000, Math.max(1800, (times[next] - t0) * 1000));
  }
  // 一段一页：按整段字数
  if (isPage()) {
    const sec = secAt(active);
    const text = sec ? sheet.lines.slice(sec.start, sec.end).join('') : (sheet.lines[active] || '');
    const chars = [...text].length;
    return Math.min(14000, Math.max(3500, 2800 + chars * 220));
  }
  const line = sheet.lines[active] || '';
  const chars = [...line].length;
  return Math.min(9000, Math.max(2200, 1800 + chars * 360));
}

function resetAutoClock() {
  autoArmed = false;
  autoLineStartedAt = performance.now();
  autoDwellMs = dwellForActive();
}

function stopAutoLoop() {
  if (autoRaf) {
    cancelAnimationFrame(autoRaf);
    autoRaf = 0;
  }
}

function micChLabel() {
  const ch = selectedMicChannel();
  return `Ch${ch + 1}`;
}

function micStateLabel() {
  if (!autoPlay) return '未听干声';
  if (!autoAsrMode) return '时间轴模式（未听干声）';
  const ch = micChLabel();
  if (autoMicState === 'open') {
    return autoMicName ? `已开输入 · ${autoMicName} · ${ch}` : `正在打开输入… · ${ch}`;
  }
  if (autoMicState === 'wait') {
    return autoMicName ? `已接 · 等待干声（${autoMicName} · ${ch}）` : `已接 · 等待干声 · ${ch}`;
  }
  if (autoMicState === 'live') return `干声有电平 · ${ch} · 等待识别`;
  if (autoMicState === 'hear') return `正在听唱 · ${ch} · ${autoAsrText || '…'}`;
  return '语音跟词中';
}

function paintMicUi() {
  const dot = $('lshow-auto-mic-dot');
  const state = $('lshow-auto-mic-state');
  const fill = $('lshow-auto-mic-fill');
  const dbEl = $('lshow-auto-mic-db');
  const row = $('lshow-auto-mic');
  if (state) state.textContent = micStateLabel();
  if (dot) dot.dataset.state = autoAsrMode ? autoMicState : 'off';
  if (fill) fill.style.width = autoAsrMode ? `${Math.max(2, autoMicPct).toFixed(0)}%` : '0%';
  if (dbEl) {
    dbEl.textContent = autoAsrMode && autoRmsDb != null
      ? `${autoRmsDb.toFixed(0)} dB`
      : '—';
  }
  row?.classList.toggle('is-live', autoMicState === 'live' || autoMicState === 'hear');
  row?.classList.toggle('is-wait', autoMicState === 'wait' || autoMicState === 'open');
}

function fillMicChannels(maxCh: string | number) {
  const chSel = $('lshow-auto-mic-ch') as HTMLSelectElement;
  const refSel = $('lshow-auto-mic-ref') as HTMLSelectElement;
  const n = Math.max(1, Math.min(64, parseInt(maxCh as string, 10) || 1));
  if (chSel) {
    const saved = lsGet(LS_MIC_CH, 0) as number;
    const cur = chSel.value !== '' ? parseInt(chSel.value, 10) : NaN;
    chSel.innerHTML = Array.from({ length: n }, (_, i) =>
      `<option value="${i}">${i + 1}</option>`
    ).join('');
    const prefer = Number.isFinite(cur) ? cur : (Number.isFinite(+saved) ? +saved : 0);
    chSel.value = String(Math.max(0, Math.min(n - 1, prefer)));
  }
  if (refSel) {
    const savedRef = lsGet(LS_MIC_REF, null);
    const curRef = refSel.value !== '' ? parseInt(refSel.value, 10) : NaN;
    refSel.innerHTML = '<option value="">无</option>' + Array.from({ length: n }, (_, i) =>
      `<option value="${i}">${i + 1}</option>`
    ).join('');
    if (Number.isFinite(curRef) && curRef >= 0 && curRef < n) {
      refSel.value = String(curRef);
    } else if (savedRef != null && savedRef !== '' && Number.isFinite(+savedRef)) {
      const v = Math.max(0, Math.min(n - 1, +savedRef));
      refSel.value = String(v);
    } else {
      refSel.value = '';
    }
  }
}

async function refreshMicDevices() {
  const sel = $('lshow-auto-mic-dev') as HTMLSelectElement;
  if (!sel) return;
  try {
    const list = await invoke('spl_list_inputs');
    const saved = lsGet(LS_MIC, null);
    const savedName = lsGet(LS_MIC_NAME, null);
    const curVal = sel.value;
    const curName = sel.selectedOptions?.[0]?.dataset?.name || '';
    sel.innerHTML = '<option value="" data-ch="1" data-name="">系统默认输入</option>' + (list || []).map((d) => {
      const ch = d.maxChannels || d.max_channels || 1;
      return `<option value="${d.index}" data-ch="${ch}" data-name="${esc(d.name)}">${esc(d.name)}${d.isDefault ? '（默认）' : ''} · ${ch}ch</option>`;
    }).join('');
    const wantName = curName || savedName;
    const byName = wantName ? (list || []).find((d) => d.name === wantName) : null;
    if (byName) {
      sel.value = String(byName.index);
    } else {
      const prefer = curVal !== '' ? curVal : (saved != null ? String(saved) : '');
      if (prefer !== '' && [...sel.options].some((o) => o.value === prefer)) sel.value = prefer;
      else sel.value = '';
    }
    fillMicChannels(sel.selectedOptions[0]?.dataset?.ch || 1);
  } catch {
    sel.innerHTML = '<option value="" data-ch="1" data-name="">系统默认输入</option>';
    fillMicChannels(1);
  }
}

function selectedMicIndex() {
  const v = ($('lshow-auto-mic-dev') as HTMLSelectElement)?.value;
  if (v === '' || v == null) return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function selectedMicChannel() {
  const n = parseInt(($('lshow-auto-mic-ch') as HTMLSelectElement)?.value, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** @returns {number|null} 参考声道；无则 null */
function selectedRefChannel() {
  const v = ($('lshow-auto-mic-ref') as HTMLSelectElement)?.value;
  if (v === '' || v == null) return null;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) return null;
  // 与干声相同则视为关闭
  if (n === selectedMicChannel()) return null;
  return n;
}

async function restartAsrMic(msg: string) {
  if (!(autoPlay && autoAsrMode)) return;
  try {
    await startAsrFollow();
    if (msg) toast(msg);
  } catch (err) {
    toast('切换输入失败：' + ((err as Error)?.message || err));
  }
}

function paintAutoUi() {
  const btn = $('lshow-auto') as HTMLButtonElement;
  const bar = $('lshow-auto-bar');
  btn?.classList.toggle('is-on', autoPlay);
  btn && (btn.textContent = autoPlay ? (autoAsrMode ? '语音跟词中' : '自动中') : '自动播放');
  if (!bar) return;
  bar.classList.toggle('hidden', !autoPlay || !song || !sheet.lines.length);
  bar.classList.toggle('is-armed', autoArmed);
  bar.classList.toggle('is-asr', autoAsrMode);
  const cur = $('lshow-auto-cur');
  const nxt = $('lshow-auto-next');
  const timer = $('lshow-auto-timer');
  const fill = $('lshow-auto-fill');
  if (cur) {
    cur.textContent = autoAsrText
      ? `${sheet.lines[active] || '—'}  · 听：${autoAsrText}`
      : (sheet.lines[active] || '—');
  }
  const pi = previewIndex();
  if (nxt) {
    if (pi >= 0) {
      nxt.textContent = autoArmed ? sheet.lines[pi] : `（将预告）${sheet.lines[pi]}`;
    } else if (autoPlay && sheet.lines.length) {
      nxt.textContent = `（再唱 → ${sheet.lines[0] || '开头'}）`;
    } else {
      nxt.textContent = '（已到末句）';
    }
  }
  paintMicUi();
  if (autoAsrMode) {
    if (timer) {
      if (autoMicState === 'wait' || autoMicState === 'open') timer.textContent = '等干声';
      else if (autoArmed) timer.textContent = '换气抢跑中';
      else if (autoMicState === 'hear') timer.textContent = '听唱匹配中';
      else timer.textContent = '干声已接入';
    }
    if (fill) {
      fill.style.width = autoArmed ? '85%'
        : autoMicState === 'hear' ? '55%'
          : autoMicState === 'live' ? '40%'
            : '18%';
    }
    return;
  }
  const elapsed = performance.now() - autoLineStartedAt;
  const pct = Math.max(0, Math.min(100, (elapsed / Math.max(1, autoDwellMs)) * 100));
  const left = Math.max(0, autoDwellMs - elapsed);
  if (timer) {
    timer.textContent = autoPlay
      ? (autoArmed ? `预告中 · ${(left / 1000).toFixed(1)}s` : `${(left / 1000).toFixed(1)}s`)
      : '—';
  }
  if (fill) fill.style.width = pct.toFixed(1) + '%';
}

function autoTick() {
  autoRaf = 0;
  // 语音跟词模式下不走时间轴推进
  if (!autoPlay || !song || !sheet.lines.length || autoAsrMode) {
    paintAutoUi();
    return;
  }
  if (performance.now() < autoManualHoldUntil) {
    paintAutoUi();
    autoRaf = requestAnimationFrame(autoTick);
    return;
  }
  const elapsed = performance.now() - autoLineStartedAt;
  const armAt = autoDwellMs * 0.72;
  if (!autoArmed && previewIndex() >= 0 && elapsed >= armAt) {
    autoArmed = true;
    paintLines();
    if (isLive()) push();
  }
  if (elapsed >= autoDwellMs) {
    const before = active;
    const wrapping =
      (isPage()
        ? (sheet.secOf[active] | 0) >= sheet.sections.length - 1
        : active + (lyricStep() === 2 ? 2 : 1) >= sheet.lines.length);
    next({ fromAuto: true });
    if (active === before) {
      setAutoPlay(false);
      toast('自动播放已到末句');
    } else if (wrapping && active < before) {
      toast('再唱一遍：回到开头');
    }
  }
  paintAutoUi();
  if (autoPlay && !autoAsrMode) autoRaf = requestAnimationFrame(autoTick);
}

async function stopAsrFollow() {
  autoAsrMode = false;
  autoAsrText = '';
  autoMicState = 'off';
  autoMicName = '';
  autoRmsDb = null;
  autoMicPct = 0;
  try { await invoke('lyric_follow_stop'); } catch { /* ignore */ }
  if (autoFollowUnlisten) {
    try { autoFollowUnlisten(); } catch { /* ignore */ }
    autoFollowUnlisten = null;
  }
}

async function startAsrFollow() {
  await stopAsrFollow();
  await refreshMicDevices();
  let st = await invoke('lyric_asr_status');
  if (!st?.ready) {
    toast('首次使用需下载跟词模型（约 1GB+，混合实时+歌词纠偏）…');
    st = await invoke('lyric_asr_ensure_model');
  }
  if (!st?.ready) throw new Error(st?.message || '模型未就绪');

  const lines = sheet.lines.map((text, i) => {
    const sec = sheet.sections[sheet.secOf[i] | 0];
    return {
      text,
      songId: 1,
      isTitle: false,
      sectionType: sec?.type || '',
    };
  });
  autoMicState = 'open';
  autoFollowUnlisten = await listen('sp-lyric-follow', (e) => {
    const p = e?.payload || e;
    if (!p || !autoPlay) return;
    if (p.kind === 'input') {
      autoMicName = p.text || '';
      autoMicState = 'wait';
      paintAutoUi();
    }
    if (p.kind === 'level') {
      if (p.rmsDb != null) autoRmsDb = Number(p.rmsDb);
      if (p.percent != null) autoMicPct = Number(p.percent);
      if (autoAsrText) autoMicState = 'hear';
      else if (autoRmsDb != null && autoRmsDb > -48) autoMicState = 'live';
      else autoMicState = 'wait';
      paintMicUi();
      const timer = $('lshow-auto-timer');
      if (timer && autoAsrMode && !autoArmed) {
        timer.textContent = autoMicState === 'wait' ? '等干声'
          : autoMicState === 'live' ? '干声已接入'
            : '听唱匹配中';
      }
    }
    if (p.kind === 'partial' && p.text) {
      autoAsrText = p.text;
      autoMicState = 'hear';
      paintAutoUi();
    }
    if (p.kind === 'start') {
      if (autoMicState === 'open') autoMicState = 'wait';
      paintAutoUi();
    }
    if (p.kind === 'download' && p.message) {
      const timer = $('lshow-auto-timer');
      if (timer) timer.textContent = p.message;
      if (p.percent != null && $('lshow-auto-fill')) {
        $('lshow-auto-fill').style.width = Math.min(100, Number(p.percent)) + '%';
      }
    }
    if (p.kind === 'armed') {
      autoArmed = true;
      paintLines();
      paintAutoUi();
      if (isLive()) push();
    }
    if (p.kind === 'jump' && p.index != null) {
      const prev = active;
      autoArmed = false;
      go(p.index | 0, { fromAuto: true });
      // 末句循环回开头时给个轻提示
      if ((p.index | 0) < prev && /循环回开头|再唱一遍|回到/.test(p.message || '')) {
        toast(p.message || '再唱一遍：回到开头');
      }
      paintAutoUi();
    }
    if (p.kind === 'error') {
      if (/尝试续接/.test(p.message || '')) {
        // 会话中断，即将自动续接：只更新状态条，不急着退回时间轴
        const timer = $('lshow-auto-timer');
        if (timer) timer.textContent = '续接跟词…';
        return;
      }
      toast('语音跟词：' + (p.message || '失败') + '，已改用时间轴');
      autoAsrMode = false;
      autoMicState = 'off';
      resetAutoClock();
      paintAutoUi();
      autoRaf = requestAnimationFrame(autoTick);
    }
    if (p.kind === 'stop') {
      // sidecar 意外死亡等会话中断：自动续接一次（与讲话记录听写的 unexpected 约定一致）
      if (p.message === 'unexpected' && autoPlay && !autoResumeTried) {
        autoResumeTried = true;
        startAsrFollow()
          .then(() => paintAutoUi())
          .catch((err) => {
            toast('语音跟词中断：' + ((err as Error)?.message || err) + '，已改用时间轴');
            autoAsrMode = false;
            autoMicState = 'off';
            autoRmsDb = null;
            paintAutoUi();
            autoRaf = requestAnimationFrame(autoTick);
          });
        return;
      }
      autoAsrMode = false;
      autoMicState = 'off';
      paintAutoUi();
    }
  });

  const deviceIndex = selectedMicIndex();
  const channel = selectedMicChannel();
  const refChannel = selectedRefChannel();
  lsSet(LS_MIC, deviceIndex);
  lsSet(LS_MIC_CH, channel);
  lsSet(LS_MIC_REF, refChannel);
  await invoke('lyric_follow_start', {
    lines,
    startIndex: active,
    deviceIndex,
    channel,
    refChannel,
  });
  autoAsrMode = true;
  autoArmed = false;
  paintAutoUi();
}

async function setAutoPlay(on: boolean, { toastOn = true } = {}) {
  autoPlay = !!on;
  lsSet(LS_AUTO, autoPlay);
  stopAutoLoop();
  await stopAsrFollow();
  if (autoPlay) {
    if (!song || !sheet.lines.length) {
      autoPlay = false;
      lsSet(LS_AUTO, false);
      toast('请先选一首有歌词的歌');
      paintAutoUi();
      return;
    }
    resetAutoClock();
    autoResumeTried = false; // 用户重新开启：恢复一次自动续接的机会
    if (!isLive()) push();
    try {
      await startAsrFollow();
      if (toastOn) toast('已开启语音跟词：看下方电平，有跳动才算干声接入');
    } catch (err) {
      // 注册过的跟词事件监听要拆掉，否则迟到的 jump/armed 事件还会驱动翻页
      await stopAsrFollow();
      autoAsrMode = false;
      autoMicState = 'off';
      autoRaf = requestAnimationFrame(autoTick);
      if (toastOn) toast('语音跟词暂不可用，已用时间轴：' + ((err as Error)?.message || err));
    }
  } else if (toastOn) {
    toast('已关闭自动播放');
  }
  paintAutoUi();
  paintLines();
  if (isLive()) push();
}

function push(seq?: number) {
  if (!song || !sheet.lines.length) {
    toast('这首歌还没有歌词');
    return false;
  }
  if (textCleared) {
    textCleared = false;
    clearedRestorePayload = null;
    paintClearTextBtn();
  }
  if (active < 0) {
    active = 0;
    paintLines(true);
  }
  return pushToOutput(payload(), seq ?? claimOutputSeq()) !== false;
}

function go(i: number, { send = true, fromAuto = false } = {}) {
  if (!sheet.lines.length) return false;
  if (cue >= 0 && !fromAuto) setCue(-1);
  if (textCleared) {
    textCleared = false;
    clearedRestorePayload = null;
    paintClearTextBtn();
  }
  active = Math.min(Math.max(0, i), sheet.lines.length - 1);
  if (!fromAuto) {
    autoManualHoldUntil = performance.now() + 1800;
    if (autoAsrMode) invoke('lyric_follow_sync', { index: active }).catch(() => {});
  }
  resetAutoClock();
  paintLines();
  paintAutoUi();
  renderMini();
  if (send) push();
  if (isLive()) document.dispatchEvent(new CustomEvent('sp:lyrics-live-progress'));
  return true;
}

/** 节目单指挥条：歌词剩行 / 末句（page 模式按段计） */
export function getLyricsLiveProgress(): {remaining: number; atEnd: boolean; mode: 'line' | 'page'} | null {
  if (!isLive() || !sheet.lines.length || active < 0) return null;
  if (isPage()) {
    const si = sheet.secOf[active] | 0;
    const total = sheet.sections.length || 1;
    const remaining = Math.max(0, total - si - 1);
    return { remaining, atEnd: remaining === 0, mode: 'page' };
  }
  const step = lyricStep() === 2 ? 2 : 1;
  const remaining = Math.max(0, Math.ceil((sheet.lines.length - active - 1) / step));
  return { remaining, atEnd: remaining === 0, mode: 'line' };
}

function secAt(i: number) { return sheet.sections[sheet.secOf[i] | 0]; }

function next({ fromAuto = false } = {}) {
  if (!sheet.lines.length) return false;
  const opt = { fromAuto };
  if (active < 0) return go(0, opt);
  const wrapToStart = () => {
    if (!fromAuto) return go(active, opt);
    // 自动播放到末句：循环回开头，方便整首再唱一遍
    if (isPage() && sheet.sections.length) return go(sheet.sections[0].start, opt);
    return go(0, opt);
  };
  if (isPage()) {
    const ns = sheet.sections[(sheet.secOf[active] | 0) + 1];
    return ns ? go(ns.start, opt) : wrapToStart();
  }
  if (lyricStep() === 2) {
    const sec = secAt(active);
    const n = active + 2;
    if (sec && n < sec.end) return go(n, opt);
    const ns = sheet.sections[(sheet.secOf[active] | 0) + 1];
    return ns ? go(ns.start, opt) : wrapToStart();
  }
  if (active + 1 < sheet.lines.length) return go(active + 1, opt);
  return wrapToStart();
}

function prev() {
  if (!sheet.lines.length) return false;
  if (active < 0) return go(0);
  if (isPage()) {
    const ps = sheet.sections[(sheet.secOf[active] | 0) - 1];
    if (!ps) return go(secAt(active)?.start ?? 0);
    return go(isPage(ps.start) ? ps.start : ps.start + Math.floor((ps.end - ps.start - 1) / lyricStep()) * lyricStep());
  }
  if (lyricStep() === 2) {
    const sec = secAt(active);
    if (sec && active - 2 >= sec.start) return go(active - 2);
    const ps = sheet.sections[(sheet.secOf[active] | 0) - 1];
    if (!ps) return go(sec ? sec.start : 0);
    return go(ps.start + Math.floor((ps.end - ps.start - 1) / 2) * 2);
  }
  return go(active - 1);
}

/** 跳到下一个该类型的段落（连按依次轮换），没有则提示 */
function jumpType(type: string) {
  const idx = sheet.sections.map((s, i) => (s.type === type ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) {
    const label = {
      chorus: 'C 副歌', verse: 'V 主歌', bridge: 'B 桥段', pre: 'PC 预副歌',
      ending: 'E 尾奏', intro: 'Intro 前奏', inter: 'Inter 间奏', link: 'L 衔接',
    }[type] || type;
    toast(`这首歌没有标记「${label}」段落`);
    return false;
  }
  const cur = sheet.secOf[active] | 0;
  const target = idx.find((i) => i > cur) ?? idx[0];
  return go(sheet.sections[target].start);
}

function jumpSection(n: number) {
  const s = sheet.sections[n];
  return s ? go(s.start) : false;
}

// ---------- 快捷键 ----------

function letterJump(e: KeyboardEvent) {
  const k = e.key.length === 1 ? e.key.toUpperCase() : '';
  const type = Object.keys(SEC_KEYS).find((t) => SEC_KEYS[t] === k);
  if (type) return jumpType(type), true;
  if (/^[1-9]$/.test(e.key)) return jumpSection(+e.key - 1), true;
  return false;
}

/** 歌词模块里的按键；处理了返回 true */
export function lyricsHandleKey(e: KeyboardEvent) {
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  if (e.key === 'Enter' && (e.target as HTMLElement)?.closest?.('#lyric-cue-bar button')) return false;
  switch (e.key) {
    case 'ArrowDown': case 'ArrowRight': case 'PageDown': case ' ':
      next(); return true;
    case 'ArrowUp': case 'ArrowLeft': case 'PageUp':
      prev(); return true;
    case 'Home':
      go(0); return true;
    case 'Enter':
      if (!e.repeat) takeLine(); return true;
    default:
      return letterJump(e);
  }
}

/** 节目单里当前条是歌词时：↑/↓/空格/翻页笔换行，字母键跳段落（←/→/Enter 仍是走台） */
export function lyricsProgramKey(e: KeyboardEvent) {
  if (e.ctrlKey || e.altKey || e.metaKey || !isLive()) return false;
  if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ') return next(), true;
  if (e.key === 'ArrowUp' || e.key === 'PageUp') return prev(), true;
  return letterJump(e);
}

// 画面回退时一并恢复跟词位置，下一次翻页仍从刚才那句继续。
export function captureLyricPosition(out: Frame | null) {
  if (out?.kind !== 'lyricshow' || !song || out.songId !== song.id || !out.lines?.length) return null;
  const original = song;
  const item = playingLyricItem;
  return () => {
    loadSong(original, out.active, item);
    setCue(-1);
    resetAutoClock();
  };
}

export function checkProgramLyric(item: ProgramItem) {
  const lib = libSong(item.songId);
  const sh = songSheet(lib || item);
  if (!sh.lines.length) throw new Error('歌词为空');
  const sec = lib && Number.isInteger(item.sectionIndex) ? sh.sections[item.sectionIndex!] : null;
  if (lib && Number.isInteger(item.sectionIndex) && !sec) throw new Error('歌词段落已改变，请重新加入');
  const lines = sec ? sh.lines.slice(sec.start,sec.end) : sh.lines;
  if (lines.some(l=>Array.from(l).length>24)) return '含长行，请核对大屏和字幕换行';
}

/** 节目单播放歌词条目：若在节目单内直接编辑过正文则优先用条目正文，否则用歌词库里的最新版本 */
export function playLyricsItem(item: StoredItem, seq: number) {
  const lib = libSong(item.songId);
  const useEdited = !!item.customText && !!String(item.text || '').trim();
  const s = useEdited
    ? {
        ...(lib || {}),
        id: lib?.id || item.songId || item.id as string,
        title: item.name || lib?.title || '',
        text: item.text || '',
        bg: item.bg || lib?.bg,
        fontScale: item.fontScale ?? lib?.fontScale,
        coverScale: item.coverScale ?? lib?.coverScale,
      }
    : (lib || {
        id: item.songId || item.id as string, title: item.name || '', text: item.text || '', bg: item.bg,
        fontScale: item.fontScale, coverScale: item.coverScale,
      });
  let startLine = 0;
  if (!useEdited && Number.isInteger(item.sectionIndex) && lib) {
    const sh = songSheet(lib);
    const sec = sh.sections?.[item.sectionIndex!];
    if (!sec) throw new Error('歌词页已不存在，请重新加入歌曲');
    startLine = sec.start | 0;
  }
  if (!songSheet(s).lines.length) throw new Error('歌词为空，请补充正文');
  loadSong(s, startLine, item);
  return push(seq);
}

/** Pad 触控导播台：当前歌曲段落列表、逐行歌词与全部歌词曲目 */
export function getLyricsRemoteState() {
  const songList = songs.map((s) => ({ id: s.id, title: s.title || '未命名' }));
  if (!song || !sheet) return { songId: '', title: '', active: -1, songs: songList, sections: [], lines: [] };
  return {
    songId: song!.id || '',
    title: song!.title || '',
    bg: typeof song.bg === 'string' ? song.bg : (song.bg?.color || ''),
    active,
    songs: songList,
    sections: (sheet.sections || []).map((s, i) => ({
      index: i,
      label: s.name || (s as {label?: string}).label || `段落 ${i + 1}`,
      type: s.type || '',
      start: s.start,
    })),
    lines: (sheet.lines || []).map((l, i) => ({
      index: i,
      text: typeof l === 'string' ? l : ((l as {text?: string})?.text || ''),
      secLabel: (typeof l === 'object' && (l as {secLabel?: string})?.secLabel)
        || sheet.sections?.[sheet.secOf?.[i] | 0]?.name
        || '',
      active: i === active,
    })),
  };
}

export function lyricsSelectSong(id: string) {
  const hit = songs.find((s) => s.id === id);
  if (!hit) return false;
  loadSong(hit, 0);
  return true;
}

export function lyricsJumpLine(idx: number) {
  return go(Number(idx) || 0);
}

export function lyricsJumpSection(idx: number) {
  return jumpSection(Number(idx) || 0);
}

export function lyricsStep(delta: number) {
  return delta < 0 ? prev() : next();
}

// ---------- 渲染 ----------

/** 「显示模式」下拉 ⇄ 样式里的 view / step */
const MODES: Record<string, Partial<typeof style>> = {
  line: { view: 'scroll', step: 1 },
  line2: { view: 'scroll', step: 2 },
  page: { view: 'page', step: 1 },
};
function modeOf(st: typeof style) {
  if (st.view === 'page') return 'page';
  return st.step === 2 ? 'line2' : 'line';
}

/** 字体是否装在本机：与等宽兜底字体比字宽，宽度不同即说明命中了该字体 */
const fontCache: Record<string, boolean> = {};
let fontProbeCtx: CanvasRenderingContext2D | null = null;
function fontInstalled(name: string) {
  if (name in fontCache) return fontCache[name];
  if (!fontProbeCtx) {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    fontProbeCtx = c.getContext('2d')!;
  }
  const g = fontProbeCtx;
  const probe = '敬拜赞美永远歌唱主恩 Aa1';
  return (fontCache[name] = ['monospace', 'serif'].some((base) => {
    g.font = `40px ${base}`;
    const w0 = g.measureText(probe).width;
    g.font = `40px "${name}", ${base}`;
    return g.measureText(probe).width !== w0;
  }));
}

function songCategory(s: Partial<LibrarySong>) {
  return String(s?.category || '').trim() || DEFAULT_CAT;
}

function saveCollapsedCats() {
  lsSet(LS_CAT_COLLAPSE, [...collapsedCats]);
}

function saveCustomCats() {
  lsSet(LS_CATS, [...customCats]);
}

function isCatOpen(cat: string) {
  // 搜索时强制展开，方便看匹配结果
  if (filter.trim()) return true;
  return !collapsedCats.has(cat);
}

function toggleCatOpen(cat: string) {
  if (collapsedCats.has(cat)) collapsedCats.delete(cat);
  else collapsedCats.add(cat);
  saveCollapsedCats();
  renderList();
}

function expandAllCats() {
  collapsedCats.clear();
  saveCollapsedCats();
  renderList();
}

function collapseAllCats() {
  for (const c of allCategories()) collapsedCats.add(c);
  saveCollapsedCats();
  renderList();
}

function allCategories() {
  const set = new Set<string>();
  for (const c of customCats) {
    const name = String(c || '').trim();
    if (name && name !== DEFAULT_CAT) set.add(name);
  }
  for (const s of songs) set.add(songCategory(s));
  return [...set].sort((a, b) => {
    if (a === DEFAULT_CAT) return 1;
    if (b === DEFAULT_CAT) return -1;
    return a.localeCompare(b, 'zh');
  });
}

function songMatchesFilter(s: LibrarySong, q: string, category = songCategory(s)) {
  if (!q) return true;
  return [s.title,category,s.hymnal,s.singer,s.lyricist,s.text]
    .some(value => value && String(value).toLowerCase().includes(q));
}

function paintBatchBar() {
  const bar = $('lyrics-batch-bar');
  const n = selectedIds.size;
  if (!bar) return;
  bar.classList.toggle('hidden', !batchMode);
  const tip = $('lyrics-batch-count');
  if (tip) tip.textContent = n ? `已选 ${n}` : '点选左侧勾选';
  const del = $('lyrics-batch-del') as HTMLButtonElement;
  if (del) del.disabled = !n;
  const ex = $('lyrics-batch-export') as HTMLButtonElement;
  if (ex) ex.disabled = !n;
}

function exportSongsList(list: LibrarySong[], label = '歌词库') {
  if (!list?.length) return toast('没有可导出的歌');
  return invoke('pick_save_path', {
    defaultName: `${String(label || '歌词库').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || '歌词库'}.json`,
    extensions: ['json'],
  }).then(async (path) => {
    if (!path) return;
    const doc = {
      format: 'stageplayer-lyrics',
      version: 1,
      exportedAt: new Date().toISOString(),
      songs: list.map((s) => ({
        title: s.title || '未命名',
        text: s.text || '',
        category: songCategory(s),
        bg: s.bg || null,
        origBg: s.origBg || null,
        layout: s.layout || null,
        order: s.order || null,
        hymnal: s.hymnal || '',
        lyricist: s.lyricist || '',
        singer: s.singer || '',
        source: s.source || '',
        score: s.score || null,
        cues: Array.isArray(s.cues) ? s.cues : [],
        updatedAt: s.updatedAt || Date.now(),
      })),
    };
    await invoke('write_text_file', { path, text: JSON.stringify(doc, null, 2) });
    toast(`已导出 ${doc.songs.length} 首`);
  }).catch((err) => toast('导出失败：' + ((err as Error)?.message || err), 6000));
}

function songRowHtml({song: s, ord}: {song: LibrarySong; ord: number}) {
  const title = s.title || '未命名';
  return `
    <div class="file-item ${song && s.id === song.id ? 'active' : ''} ${selectedIds.has(s.id) ? 'is-checked' : ''}" data-id="${s.id}" title="拖拽排序 · 双击改名">
      ${batchMode ? `<input type="checkbox" class="fi-check" data-id="${s.id}" ${selectedIds.has(s.id) ? 'checked' : ''} />` : ''}
      <span class="fi-ord mono">${ord}</span>
      <span class="fi-icon">词</span>
      <span class="fi-name">${esc(title)}</span>
    </div>`;
}

function paintCatFoot(act: string, hasAny: boolean) {
  const ren = $('lyrics-cat-rename') as HTMLButtonElement;
  const del = $('lyrics-cat-del') as HTMLButtonElement;
  if (ren) {
    ren.disabled = !hasAny;
    ren.title = act ? `重命名分类「${act}」（也可右键 / 双击分类）` : '重命名当前分类';
  }
  if (del) {
    del.disabled = !hasAny;
    del.title = act ? `删除整个分类「${act}」及类内歌曲（可撤销，也可右键分类）` : '删除整个当前分类';
  }
}

function renderList() {
  const box = $('lyrics-songs');
  if (!box) return;
  paintBatchBar();
  const q = filter.trim().toLowerCase();
  const allCats = allCategories();
  const actCat = activeCategory(allCats);
  paintCatFoot(actCat, allCats.length > 0);
  // 保留原曲序号，避免每一行和每个分类都重新扫描整个歌词库。
  const groups = new Map<string, {song: LibrarySong; ord: number}[]>();
  songs.forEach((s, index) => {
    const cat = songCategory(s);
    if (!songMatchesFilter(s, q, cat)) return;
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat)!.push({song:s, ord:index+1});
  });
  const cats = q
    ? allCats.filter((c) => groups.has(c) || c.toLowerCase().includes(q))
    : allCats;
  if (!cats.length) {
    if (songs.length || customCats.size) {
      box.innerHTML = `<div class="empty-tip">没有匹配的歌或分类</div>`;
    } else {
      box.innerHTML = `<div class="empty-tip">歌词库还是空的<br/>
        <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:10px">
          <button type="button" class="mini-btn primary" id="lyrics-empty-import">导入 PPT…</button>
          <button type="button" class="mini-btn" id="lyrics-empty-new">＋ 新歌</button>
          <button type="button" class="mini-btn" id="lyrics-empty-cat">＋ 新建分类</button>
        </div>
        <div style="font-size:12px;opacity:.7;margin-top:8px">敬拜拆歌请用「导入 PPT」· 按页播请去文稿模块</div>
      </div>`;
      box.querySelector<HTMLElement>('#lyrics-empty-import')?.addEventListener('click', () => {
        $('lyrics-import-chooser')?.click();
      });
      box.querySelector<HTMLElement>('#lyrics-empty-new')?.addEventListener('click', () => {
        $('lyrics-new')?.click();
      });
      box.querySelector<HTMLElement>('#lyrics-empty-cat')?.addEventListener('click', () => {
        createCategory();
      });
    }
    return;
  }
  box.innerHTML = cats.map((cat) => {
    const kids = groups.get(cat) || [];
    const open = isCatOpen(cat);
    const isAct = cat === actCat;
    const bodyHtml = !open ? '' : kids.length
      ? kids.map(songRowHtml).join('')
      : `<button type="button" class="lyrics-cat-empty" data-cat-new-song="${esc(cat)}" title="点击在此分类新建歌曲，或直接将其他歌曲拖到此处">暂无歌曲 · 点此新建或拖歌到此</button>`;
    return `
      <div class="lyrics-cat-node ${open ? 'is-open' : 'is-closed'}" data-cat="${esc(cat)}">
        <button type="button" class="lyrics-cat-head ${isAct ? 'is-active' : ''}" data-cat-toggle="${esc(cat)}" title="展开 / 收起 · 双击改名 · 右键管理分类">
          <span class="lyrics-cat-caret" aria-hidden="true">${open ? '▼' : '▶'}</span>
          <span class="lyrics-cat-name">${esc(cat)}</span>
          <span class="lyrics-cat-count mono">${kids.length}</span>
        </button>
        <div class="lyrics-cat-body" ${open ? '' : 'hidden'}>
          ${bodyHtml}
        </div>
      </div>`;
  }).join('');
}

function renderEditor() {
  const has = !!song;
  $('lshow-editor')?.classList.toggle('is-empty', !has);
  const t = $('lshow-title') as HTMLInputElement;
  if (t && document.activeElement !== t) t.value = song?.title || '';
  const ta = $('lshow-text') as HTMLTextAreaElement;
  if (ta && document.activeElement !== ta) ta.value = song?.text || '';
  const bg = { ...defaultLshowBg(), ...(playbackBg() || {}) };
  ($('lshow-bg-mode') as HTMLSelectElement).value = bg.mode;
  ($('lshow-bg-color') as HTMLInputElement).value = bg.color;
  const chromaBtn = $('lshow-chroma-toggle') as HTMLButtonElement;
  if (chromaBtn) {
    const on = bg.mode === 'chroma';
    chromaBtn.classList.toggle('accent', on);
    chromaBtn.textContent = on ? '🟢 绿幕中' : '🟢 直播绿幕';
  }
  ($('lshow-bg-anim') as HTMLInputElement).checked = bg.anim !== false;
  ($('lshow-bg-speed') as HTMLInputElement).value = String(bg.speed);
  ($('lshow-bg-dim') as HTMLInputElement).value = String(bg.dim);
  $('lshow-media-controls').hidden = !['image','video'].includes(bg.mode);
  for (const key of ['brightness','blur'] as const) {
    const input=$('lshow-'+key) as HTMLInputElement;
    input.value=String(bg[key]);
    $('lshow-'+key+'-value').textContent=input.value+(key==='brightness'?'%':'');
  }
  $('lshow-bg-file').textContent = bg.mode === 'image' ? (bg.image ? fileName(bg.image) : '未选择图片')
    : bg.mode === 'video' ? (bg.video ? fileName(bg.video) : '未选择视频') : '';
  document.querySelectorAll<HTMLElement>('#lshow-swatches .lshow-swatch').forEach((el) => {
    el.classList.toggle('active', bg.mode === 'gradient' && el.dataset.color === bg.color);
  });
  ($('lshow-mode') as HTMLSelectElement).value = modeOf(style);
  const effScale = songBaseScale(song);
  const clampedScale = Math.min(2.2, Math.max(0.75, effScale));
  ($('lshow-scale') as HTMLInputElement).value = String(clampedScale);
  if ($('lshow-scale-val')) {
    const isPptScale = Number(song?.fontScale) > 0;
    $('lshow-scale-val').textContent = isPptScale ? `${clampedScale.toFixed(2)}x · PPT` : `${clampedScale.toFixed(2)}x`;
    $('lshow-scale-val').title = isPptScale ? '已按原版 PPT 字号导入，拖动滑块可覆盖调整' : '大屏歌词字号倍率';
  }
  const curValign = ['top', 'upper', 'center'].includes(style.valign) ? style.valign : 'center';
  const curTextFx = ['depth', 'stroke', 'band', 'glow'].includes(style.textFx) ? style.textFx : 'depth';
  if ($('lshow-valign')) ($('lshow-valign') as HTMLSelectElement).value = curValign;
  if ($('sel-lyrics-valign')) ($('sel-lyrics-valign') as HTMLSelectElement).value = curValign;
  if ($('lshow-text-fx')) ($('lshow-text-fx') as HTMLSelectElement).value = curTextFx;
  if ($('sel-lyrics-fx')) ($('sel-lyrics-fx') as HTMLSelectElement).value = curTextFx;
  if ($('lshow-letter')) ($('lshow-letter') as HTMLInputElement).value = String(style.letterSpacing ?? 0);
  if ($('lshow-line')) ($('lshow-line') as HTMLInputElement).value = String(style.lineHeight ?? 1.35);
  if ($('lshow-letter-val')) $('lshow-letter-val').textContent = `${Number(style.letterSpacing || 0).toFixed(2)}em`;
  if ($('lshow-line-val')) $('lshow-line-val').textContent = Number(style.lineHeight || 1.35).toFixed(2);
  ($('lshow-font') as HTMLSelectElement).value = style.font || 'fzchs';
  ($('lshow-anim') as HTMLSelectElement).value = style.anim || 'fade';
  $('lshow-font-tip')?.classList.toggle('hidden', (style.font || 'fzchs') !== 'fzchs' || fontInstalled('方正粗黑宋简体'));
  ($('lshow-show-label') as HTMLInputElement).checked = style.showLabel !== false;
  ($('lshow-show-title') as HTMLInputElement).checked = !!style.showTitle;
  const tc = (style.textColor || '#ffffff').toLowerCase();
  const tcInp = $('lshow-text-color') as HTMLInputElement;
  if (tcInp) tcInp.value = /^#[0-9a-f]{6}$/.test(tc) ? tc : '#ffffff';
  document.querySelectorAll<HTMLElement>('#lshow-text-presets [data-tcolor]').forEach((b) => {
    b.classList.toggle('accent', b.dataset.tcolor!.toLowerCase() === tc);
  });
  const cbInp = $('lshow-chroma-box') as HTMLInputElement;
  if (cbInp) cbInp.checked = !!style.chromaBox;
}

// 预选独立于当前播放行，不触碰大屏、跟词时钟或已清空的字幕。
function setCue(index: number) {
  cue = index >= 0 && index < sheet.lines.length ? index : -1;
  const pending = cue >= 0;
  const section = pending ? sheet.secOf[cue] : -1;
  const sec = sheet.sections[section];
  const bar = $('lyric-cue-bar');
  bar.classList.toggle('pending', pending);
  $('lyric-cue-mode').setAttribute('aria-checked', String(clickToCue));
  $('lyric-cue-take').classList.toggle('hidden', !pending);
  $('lyric-cue-cancel').classList.toggle('hidden', !pending);
  const label = $('lyric-cue-label');
  label.textContent = pending
    ? `预选 · ${section + 1} / ${sheet.sections.length}  ${sec.name} · ${sheet.lines[cue]}`
    : clickToCue ? '单击只预览，Enter 投屏 · 翻页键仍直投' : '单击直接投屏 · Alt + 单击临时预选';
  label.title = pending && isPage() ? sheet.lines.slice(sec.start, sec.end).join(' / ') : label.textContent;
  const box = $('lshow-lines');
  box.querySelectorAll<HTMLElement>('.is-cued').forEach(el => el.classList.remove('is-cued'));
  if (pending) {
    const sel = isPage() ? `[data-sec-card="${section}"]` : `.lshow-row[data-i="${cue}"]`;
    box.querySelector(sel)?.classList.add('is-cued');
  }
}

function chooseLine(index: number, event: MouseEvent) {
  if (!clickToCue && !event.altKey) return go(index);
  setCue(index);
  renderMini();
}

function takeLine() {
  if (cue >= 0) return go(cue);
  return push();
}

function bindCardZoom() {
  const box = $('lshow-lines');
  const bar = $('lyric-zoom');
  const slider = bar.querySelector('input')!;
  const reset = $('lyric-zoom-reset') as HTMLButtonElement;
  const key = 'sp.lyrics.cardZoom';
  function apply(value: unknown, save = true) {
    slider.value = String(value);
    const percent = +slider.value;
    box.style.setProperty('--card-zoom', String(percent / 100));
    reset.textContent = percent + '%';
    slider.setAttribute('aria-valuetext', reset.textContent);
    for (const btn of bar.querySelectorAll<HTMLButtonElement>('[data-delta]')) {
      btn.disabled = +btn.dataset.delta! < 0 ? percent <= +slider.min : percent >= +slider.max;
    }
    if (save) {
      lsSet(key, percent);
      box.querySelector<HTMLElement>('.is-cued, .is-active')?.scrollIntoView({ block: 'nearest' });
    }
  }
  apply(lsGet(key, 100), false);
  slider.oninput = () => apply(slider.value);
  slider.onpointerup = () => slider.blur();
  slider.onkeydown = e => { if (e.key.startsWith('Arrow') || ['Home','End'].includes(e.key)) e.stopPropagation(); };
  reset.onclick = () => apply(100);
  for (const btn of bar.querySelectorAll<HTMLButtonElement>('[data-delta]')) btn.onclick = () => apply(+slider.value + +btn.dataset.delta!);
}

// 歌词列表重建时同步换索引，翻页只更新上一次和本次高亮的节点。
let lineRows: HTMLElement[] = [];
let highlighted: Element[] = [];
function renderLines() {
  lineRows = [];
  highlighted = [];
  setCue(-1);
  const order = song?.order && validOrder(song, parseLyricSheet(song.text));
  $('lyric-order').textContent = order ? '编排 · ' + order.length + ' 段' : song?.order ? '编排待核对' : '演唱编排';
  const secBar = $('lshow-secs');
  const box = $('lshow-lines');
  if (!secBar || !box) return;
  if (!song) {
    secBar.innerHTML = '';
    box.innerHTML = `<div class="empty-tip library-start">
      <svg class="ui-icon" aria-hidden="true"><use href="#ic-notes"/></svg>
      <strong>选择一首歌</strong><p>从左侧歌词库选择，或粘贴歌词创建新歌</p>
      <button type="button" class="mini-btn primary" id="lshow-create">新建歌词</button>
    </div>`;
    $('lshow-create')?.addEventListener('click', () => $('lyrics-new')?.click());
    return;
  }
  secBar.innerHTML = sheet.sections.map((s, i) => {
    const key = i < 9 ? i + 1 : '';
    return `<button type="button" class="lshow-secbtn t-${s.type}" data-sec="${i}" title="快捷键 ${key}${SEC_KEYS[s.type] ? ' / ' + SEC_KEYS[s.type] : ''}">
      <span class="k mono">${key}</span>${esc(s.name)}</button>`;
  }).join('');
  if (!sheet.lines.length) {
    box.innerHTML = '<div class="empty-tip">在右侧「歌词」里输入或粘贴歌词</div>';
    return;
  }
  box.classList.toggle('is-page', isPage());
  box.classList.remove('show-jianpu');
  box.innerHTML = sheet.sections.map((s, si) => `
    <div class="lshow-sec t-${s.type}" data-sec-card="${si}">
      <div class="lshow-sechead" data-sec="${si}">${esc(s.name)}</div>
      ${sheet.lines.slice(s.start, s.end).map((t, k) => {
        const i = s.start + k;
        return `<div class="lshow-row" data-i="${i}">${esc(t)}</div>`;
      }).join('')}
    </div>`).join('');
  for (const row of box.querySelectorAll<HTMLElement>('.lshow-row')) lineRows[+row.dataset.i!] = row;
  paintLines(true);
}

function paintLines(instant = false) {
  const box = $('lshow-lines');
  if (!box) return;
  box.classList.toggle('is-page', isPage());
  const hasActive = active >= 0 && active < sheet.lines.length;
  const lit = new Set(hasActive ? [active] : []);
  if (hasActive) {
    if (isPage()) {
      const sec = secAt(active);
      if (sec) for (let i = sec.start; i < sec.end; i++) lit.add(i);
    } else if (lyricStep() === 2 && sheet.secOf[active + 1] === sheet.secOf[active] && active + 1 < sheet.lines.length) lit.add(active + 1);
  }
  const pi = previewIndex();
  const showNext = hasActive && autoPlay && autoArmed && pi >= 0 && !lit.has(pi);
  for (const el of highlighted) el.classList.remove('active', 'is-next', 'is-active');
  highlighted = [];
  const mark = (el: Element, cls: string) => {
    if (!el) return;
    el.classList.add(cls);
    highlighted.push(el);
  };
  for (const i of lit) mark(lineRows[i], 'active');
  if (showNext) mark(lineRows[pi], 'is-next');
  const si = hasActive ? (sheet.secOf[active] | 0) : -1;
  const card = box.children[si];
  mark(card, 'is-active');
  mark($('lshow-secs')?.children[si], 'active');
  $('lshow-live')?.classList.toggle('on', isLive());
  if (!hasActive) {
    box.scrollTop = 0;
    return;
  }
  // 多列卡片：滚到整块段落，避免只把单行顶到正中挤跑别的块
  if (card) {
    const behavior = instant ? 'auto' : 'smooth';
    try {
      card.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior });
    } catch {
      card.scrollIntoView(false);
    }
  }
}

/** 设置区的小预览（不论是否已投屏都能看到效果） */
let contrastTimer=0;
function checkContrast(stage:HTMLElement) {
  const label=$('lshow-contrast');
  const bg=song?.bg;
  if (!label || bg?.mode==='chroma') return;
  const media=stage.querySelector<HTMLImageElement|HTMLVideoElement>('img.lshow-media,video.lshow-media');
  const source=media||stage.querySelector<HTMLCanvasElement>('canvas.lshow-canvas');
  if (!source || (!media && (bg?.mode==='image'||bg?.mode==='video'))) return;
  if (media instanceof HTMLImageElement && !media.complete) {
    media.addEventListener('load',()=>{if(stage.contains(media)) checkContrast(stage);},{once:true});
    return;
  }
  const sample=document.createElement('canvas');
  sample.width=16;sample.height=9;
  const ctx=sample.getContext('2d')!;
  function lum(r:number,g:number,b:number) {
    const linear=(n:number)=>{const v=Math.min(n/255,1);return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;};
    return .2126*linear(r)+.7152*linear(g)+.0722*linear(b);
  }
  try {
    ctx.drawImage(source,0,0,16,9);
    const data=ctx.getImageData(3,2,10,5).data;
    const c=parseInt((style.textColor||'#ffffff').slice(1),16);
    const fg=lum(c>>16,(c>>8)&255,c&255);
    const light=media?(bg?.brightness??100)/100*(1-(bg?.dim??.45)*.7):1;
    const ratios=[];
    for(let i=0;i<data.length;i+=4) {
      const l=lum(data[i]*light,data[i+1]*light,data[i+2]*light);
      ratios.push((Math.max(l,fg)+.05)/(Math.min(l,fg)+.05));
    }
    const ratio=ratios.sort((a,b)=>a-b)[4];
    label.classList.toggle('is-low',ratio<3);
    label.textContent='中央区域对比度约 '+ratio.toFixed(1)+'∶1'+(ratio<3?' · 建议调整文字颜色或背景亮度':'');
  } catch { label.textContent='请在预览中核对文字对比度'; }
}

function renderMini() {
  clearTimeout(contrastTimer);
  $('lshow-contrast').textContent='';
  const el = $('lshow-mini');
  if (!el) return;
  if (!song || !sheet.lines.length) {
    el.innerHTML = '<div class="empty-tip">预览</div>';
    el.dataset.outKind = '';
    return;
  }
  renderOutput(el, cue >= 0 ? payload(cue, true) : payload(), { muted: true, videoPoster: true });
  contrastTimer=window.setTimeout(()=>checkContrast(el),250);
}

// ---------- 编辑 ----------

function syncSongToScoreCache(s: LibrarySong) {
  if (!s?.text) return;
  // 有原谱 / AI / 诗本来源的，编辑后写回本地搜歌谱缓存
  if (!(s.score || s.hymnal || s.source === 'ai' || s.source === 'cache')) return;
  upsertScoreCache({
    title: s.title,
    text: s.text,
    hymnal: s.hymnal || '',
    lyricist: s.lyricist || '',
    singer: s.singer || '',
    img: s.score?.url || s.score?.path || '',
    score: s.score,
    cues: s.cues,
    source: s.source || 'ai',
    category: s.category || '',
  });
}

let programSyncTimer = 0;
const programSyncQueue = new Map<string, LibrarySong>();

/** 通知节目单同步更新关联该 songId 的卡片（背景、字号、分段文案） */
function notifyProgramSongsUpdated(list: LibrarySong[], { immediate = false } = {}) {
  for (const s of list || []) {
    if (s?.id) programSyncQueue.set(s.id, s);
  }
  if (!programSyncQueue.size) return;
  const flush = () => {
    programSyncTimer = 0;
    const batch = [...programSyncQueue.values()];
    programSyncQueue.clear();
    if (!batch.length) return;
    document.dispatchEvent(new CustomEvent('sp:lyrics-songs-updated', { detail: { songs: batch } }));
  };
  if (immediate) {
    if (programSyncTimer) { clearTimeout(programSyncTimer); programSyncTimer = 0; }
    flush();
  } else if (!programSyncTimer) {
    programSyncTimer = setTimeout(flush, 140);
  }
}

function touchSong(mut: (song: LibrarySong) => void) {
  const s = song && libSong(song.id);
  if (!s) return;
  mut(s);
  s.updatedAt = Date.now();
  saveSongs();
  syncSongToScoreCache(s);
  notifyProgramSongsUpdated([s]);
}

let textTimer = 0;
let pendingTextSongId: string | null = null;
function flushPendingTextEdit() {
  if (!textTimer) return;
  clearTimeout(textTimer);
  textTimer = 0;
  const targetId = pendingTextSongId;
  pendingTextSongId = null;
  const ta = $('lshow-text') as HTMLTextAreaElement;
  if (!targetId || !ta) return;
  const hit = libSong(targetId);
  if (!hit) return;
  hit.text = ta.value;
  hit.updatedAt = Date.now();
  saveSongs();
  syncSongToScoreCache(hit);
}
function onTextInput() {
  const editId = song?.id || null;
  if (!editId) return;
  clearTimeout(textTimer);
  pendingTextSongId = editId;
  textTimer = setTimeout(() => {
    textTimer = 0;
    const targetId = pendingTextSongId;
    pendingTextSongId = null;
    if (!targetId || !song || song.id !== targetId) return;
    const wasLive = isLive();
    touchSong((s) => { s.text = ($('lshow-text') as HTMLTextAreaElement).value; });
    song = libSong(song.id) || song;
    const keep = active;
    sheet = songSheet(song);
    active = Math.min(keep, Math.max(0, sheet.lines.length - 1));
    renderLines();
    renderMini();
    if (wasLive && sheet.lines.length) push();
  }, 300);
}

function setBg(patch: SongBackground) {
  if (!song) return;
  const wasLive = isLive();
  const bg = { ...defaultLshowBg(), ...(song.bg || {}), ...patch };
  if (libSong(song.id)) touchSong((s) => {
    const entering = bg.mode === 'chroma' && s.bg?.mode !== 'chroma';
    const leaving = bg.mode !== 'chroma' && s.bg?.mode === 'chroma';
    if (entering) s.origBg = { ...defaultLshowBg(), ...s.bg };
    s.bg = bg;
    if (entering || leaving) {
      const before = sheet;
      if (leaving && s.layout?.subtitle) s.layout = { pageLines: 4, subtitle: false };
      sheet = songSheet(s);
      if (active >= 0) active = mapSongLine(before, active, sheet);
      const mappedCue = cue >= 0 ? mapSongLine(before, cue, sheet) : -1;
      renderLines();
      if (mappedCue >= 0) setCue(mappedCue);
    }
  });
  song = libSong(song.id) || { ...song, bg };
  renderEditor();
  renderMini();
  if (wasLive) {
    if (textCleared) pushToOutput(payload(), claimOutputSeq());
    else push();
  }
}

function paintTextColorUi() {
  const tc = (style.textColor || '#ffffff').toLowerCase();
  const tcInp = $('lshow-text-color') as HTMLInputElement;
  if (tcInp && tcInp.value.toLowerCase() !== tc && /^#[0-9a-f]{6}$/.test(tc)) {
    tcInp.value = tc;
  }
  document.querySelectorAll<HTMLElement>('#lshow-text-presets [data-tcolor]').forEach((b) => {
    b.classList.toggle('accent', b.dataset.tcolor!.toLowerCase() === tc);
  });
}

function setStyle(patch: Partial<typeof style>, broadcast = true) {
  if (cue >= 0 && 'view' in patch) setCue(-1);
  const wasLive = broadcast && isLive();
  style = { ...style, ...patch, showJianpu: false };
  saveStyle();
  if ('textColor' in patch) paintTextColorUi();
  paintLines();
  renderMini();
  if (wasLive) {
    if (textCleared) pushToOutput(payload(), claimOutputSeq());
    else push();
  }
  if (broadcast) document.dispatchEvent(new CustomEvent('sp:lshow-style-change', { detail: style }));
}

function newSong(title = '新歌', text = '', extra: Partial<LibrarySong> = {}): LibrarySong {
  const chosenCat = String(extra.category || '').trim() || resolveDefaultImportCat();
  const s = {
    id: genId(),
    title,
    text,
    bg: extra.bg || lastBg(),
    layout: extra.layout || null,
    updatedAt: Date.now(),
    // 搜歌谱：原谱缓存与预留 cues（谱随 PPT/歌词切换）
    score: extra.score || null,
    cues: Array.isArray(extra.cues) ? extra.cues : [],
    hymnal: extra.hymnal || '',
    lyricist: extra.lyricist || '',
    singer: extra.singer || '',
    source: extra.source || '',
    category: chosenCat,
  };
  if (chosenCat !== DEFAULT_CAT) {
    customCats.add(chosenCat);
    saveCustomCats();
  }
  if (collapsedCats.delete(chosenCat)) saveCollapsedCats();
  currentActiveCat = chosenCat;
  if (filter && !songMatchesFilter(s, filter.trim().toLowerCase())) {
    filter = '';
    const search = $('lyrics-search') as HTMLInputElement;
    if (search) search.value = '';
  }
  songs.unshift(s);
  saveSongs();
  syncSongToScoreCache(s);
  if (extra.bg?.mode === 'chroma' && style.view !== 'page') {
    setStyle(MODES.page, false);
    const modeEl = $('lshow-mode') as HTMLSelectElement;
    if (modeEl) modeEl.value = 'page';
  }
  loadSong(s);
  return s;
}

async function setSongCategory(s: LibrarySong, cat: string) {
  const name = String(cat || '').trim() || DEFAULT_CAT;
  const hit = libSong(s.id);
  if (!hit) return;
  hit.category = name;
  hit.updatedAt = Date.now();
  if (name !== DEFAULT_CAT) {
    customCats.add(name);
    saveCustomCats();
  }
  if (collapsedCats.has(name)) {
    collapsedCats.delete(name);
    saveCollapsedCats();
  }
  currentActiveCat = name;
  saveSongs();
  syncSongToScoreCache(hit);
  if (song?.id === hit.id) song = hit;
  renderList();
}

async function renameSong(s: LibrarySong) {
  if (!s) return;
  const v = await uiPrompt('歌名', s.title || '', { title: '修改歌名', okText: '保存' });
  if (v == null) return;
  const hit = libSong(s.id);
  if (!hit) return;
  hit.title = String(v).trim() || '未命名';
  hit.updatedAt = Date.now();
  saveSongs();
  syncSongToScoreCache(hit);
  if (song?.id === hit.id) {
    song = hit;
    renderEditor();
  }
  renderList();
}

function reorderSongs(srcId: string, targetId: string, where: string) {
  const i = songs.findIndex((x) => x.id === srcId);
  if (i < 0) return;
  const target = libSong(targetId);
  const [it] = songs.splice(i, 1);
  // 拖到另一分类下的歌旁边：跟过去
  if (target && songCategory(it) !== songCategory(target)) {
    it.category = songCategory(target);
    it.updatedAt = Date.now();
    syncSongToScoreCache(it);
  }
  let j = songs.findIndex((x) => x.id === targetId);
  if (j < 0) {
    songs.push(it);
  } else {
    if (where === 'after') j += 1;
    songs.splice(j, 0, it);
  }
  saveSongs();
  renderList();
}

async function createCategory() {
  const v = await uiPrompt('新分类名称（如：主日敬拜 / 赞美诗 / 圣诞节）', '', {
    title: '新建分类',
    placeholder: '输入分类名称',
    okText: '新建',
  });
  if (v == null) return null;
  const name = String(v).trim();
  if (!name) {
    toast('分类名称不能为空');
    return null;
  }
  if (name === DEFAULT_CAT) {
    toast(`「${DEFAULT_CAT}」是默认分类，请换一个名称`);
    return null;
  }
  const existed = allCategories().includes(name);
  customCats.add(name);
  saveCustomCats();
  collapsedCats.delete(name);
  saveCollapsedCats();
  currentActiveCat = name;
  renderList();
  const node = [...($('lyrics-songs')?.querySelectorAll<HTMLElement>('.lyrics-cat-node') || [])]
    .find((el) => el.dataset.cat === name);
  node?.scrollIntoView({ block: 'nearest' });
  toast(existed
    ? `分类「${name}」已存在，已为你选中`
    : `已新建分类「${name}」，可点「＋新歌」或把歌拖进来`);
  return name;
}

async function renameCategory(oldName: string) {
  const from = String(oldName || '').trim() || activeCategory();
  if (!from) return toast('当前没有可重命名的分类');
  const v = await uiPrompt('分类名称', from === DEFAULT_CAT ? '' : from, {
    title: '重命名分类',
    placeholder: DEFAULT_CAT,
    okText: '保存',
  });
  if (v == null) return;
  const to = String(v).trim() || DEFAULT_CAT;
  if (to === from) return;
  let n = 0;
  for (const s of songs) {
    if (songCategory(s) === from) {
      s.category = to;
      s.updatedAt = Date.now();
      syncSongToScoreCache(s);
      n += 1;
    }
  }
  const hadCustom = customCats.delete(from);
  if (to !== DEFAULT_CAT && (hadCustom || n > 0)) customCats.add(to);
  saveCustomCats();
  if (collapsedCats.has(from)) {
    collapsedCats.delete(from);
    collapsedCats.add(to);
    saveCollapsedCats();
  }
  if (currentActiveCat === from) currentActiveCat = to;
  saveSongs();
  if (song && songCategory(song) === to) song = libSong(song.id) || song;
  renderList();
  toast(n ? `已将「${from}」的 ${n} 首歌归到「${to}」` : `已重命名为「${to}」`);
}

async function deleteCategory(rawCat: string) {
  const cat = String(rawCat || '').trim() || activeCategory();
  if (!cat) return toast('当前没有可删除的分类');
  const isDefault = cat === DEFAULT_CAT;
  const removedWithIndex: {s: LibrarySong; idx: number}[] = [];
  songs.forEach((s, idx) => {
    if (songCategory(s) === cat) removedWithIndex.push({ s, idx });
  });
  const list = removedWithIndex.map((x) => x.s);
  const isEmpty = list.length === 0;

  if (isEmpty && isDefault) {
    return toast(`「${DEFAULT_CAT}」中没有歌曲`);
  }
  const msg = isEmpty
    ? `删除空分类「${cat}」？`
    : isDefault
      ? `清空「${DEFAULT_CAT}」中的全部 ${list.length} 首歌曲？\n（删除后可撤销，AI 已做好的仍可在搜歌谱里找回）`
      : `删除整个分类「${cat}」及其中全部 ${list.length} 首歌曲？\n（删除后可撤销，AI 已做好的仍可在搜歌谱里找回）`;
  const ok = await uiConfirm(msg, {
    title: isEmpty ? '删除空分类' : (isDefault ? '清空未分类' : '删除整个分类'),
    okText: isEmpty ? '删除' : `删除全部 ${list.length} 首`,
    danger: true,
  });
  if (!ok) return;

  const hadCustom = customCats.has(cat);
  const wasCollapsed = collapsedCats.has(cat);
  const prevActiveCat = currentActiveCat;
  const prevCurSongId = song?.id || null;

  list.forEach(syncSongToScoreCache);
  customCats.delete(cat);
  saveCustomCats();
  if (collapsedCats.delete(cat)) saveCollapsedCats();
  if (currentActiveCat === cat) currentActiveCat = '';

  if (list.length) {
    await deleteSongsByIds(list.map((s) => s.id));
  } else {
    renderList();
  }

  toast(isEmpty
    ? `已删除空分类「${cat}」`
    : isDefault
      ? `已清空「${DEFAULT_CAT}」全部 ${list.length} 首歌`
      : `已删除分类「${cat}」（共 ${list.length} 首歌）`);

  pushUndo(
    isEmpty ? `删除分类「${cat}」` : `删除分类「${cat}」（${list.length} 首）`,
    () => {
      if (hadCustom) {
        customCats.add(cat);
        saveCustomCats();
      }
      if (wasCollapsed) {
        collapsedCats.add(cat);
        saveCollapsedCats();
      }
      for (const { s, idx } of removedWithIndex) {
        if (!libSong(s.id)) {
          songs.splice(Math.min(idx, songs.length), 0, s);
        }
      }
      saveSongs();
      currentActiveCat = prevActiveCat || cat;
      const restoredCur = prevCurSongId ? libSong(prevCurSongId) : null;
      if (restoredCur) loadSong(restoredCur);
      else renderList();
    },
  );
}

function applyScorePayloadToSong(s: LibrarySong, payload: Draft) {
  const hit = libSong(s.id);
  if (!hit || !payload) return null;
  hit.title = payload.title || hit.title;
  hit.text = payload.text || hit.text;
  // 有新谱就换；没有则保留原来的地址，避免再改丢图
  if (payload.score) hit.score = payload.score;
  else if (payload.img && !hit.score) {
    hit.score = { kind: 'image', path: null, url: payload.img };
  }
  if (payload.hymnal != null) hit.hymnal = payload.hymnal;
  if (payload.lyricist != null) hit.lyricist = payload.lyricist;
  if (payload.singer != null) hit.singer = payload.singer;
  if (payload.source) hit.source = payload.source;
  if (Array.isArray(payload.cues)) hit.cues = payload.cues;
  if (payload.category) hit.category = payload.category;
  if (payload.layout) {
    const mode = payload.layout.subtitle ? 'chroma' : 'normal';
    Object.assign(hit, songPresentation(hit, mode, payload.layout.pageLines));
  } else if (payload.bg) hit.bg = payload.bg;
  hit.updatedAt = Date.now();
  saveSongs();
  syncSongToScoreCache(hit);
  if (payload.bg?.mode === 'chroma' && style.view !== 'page') {
    setStyle(MODES.page, false);
    const modeEl = $('lshow-mode') as HTMLSelectElement;
    if (modeEl) modeEl.value = 'page';
  }
  loadSong(hit);
  return hit;
}

const LS_SUB_STYLE = 'sp.lyrics.subStyle';
const LS_SUB_LINES = 'sp.lyrics.subLines';

// 切换前记录原稿行号。只有明确要求投屏时才切换现场输出。
function applyPresentation(list: LibrarySong[], mode: Parameters<typeof songPresentation>[1], pageLines: number, copy: boolean, pushNow: boolean) {
  flushPendingTextEdit();
  const previous: (Partial<LibrarySong> & {dest: LibrarySong})[] = [];
  const created = [];
  const results: LibrarySong[] = [];
  const first = list[0];
  const before = song?.id === first.id ? sheet : songSheet(first);
  const at = song?.id === first.id ? active : -1;
  const oldMode = modeOf(style);
  const oldCue = song?.id === first.id ? cue : -1;
  for (const src of list) {
    const category = songCategory(src);
    const prefix = mode === 'normal' ? '主屏 · ' : '字幕 · ';
    const target = prefix + category.replace(/^(字幕|主屏) · /, '');
    const presentation = songPresentation(src, mode, pageLines);
    let dest: LibrarySong | undefined = src;
    if (copy) {
      // 仅复用同一来源、仍未改词的副本，旧库同名歌一律保留。
      dest = songs.find((s) => s.copyOf === src.id && s.id !== src.id &&
        songCategory(s) === target && s.title === src.title && s.text === src.text &&
        JSON.stringify(s.order || null) === JSON.stringify(src.order || null));
      if (!dest) {
        dest = { ...src, id: genId(), category: target, copyOf: src.id };
        created.push(dest);
      }
    }
    previous.push({ dest, bg: dest.bg, origBg: dest.origBg, layout: dest.layout, updatedAt: dest.updatedAt });
    Object.assign(dest, presentation, { updatedAt: Date.now() });
    results.push(dest);
  }
  songs.unshift(...created);
  const newCopies = new Map(created.map((s) => [s, { title: s.title, text: s.text }]));
  const rollback = () => {
    songs = songs.filter((s) => {
      const initial = newCopies.get(s);
      return !initial || initial.title !== s.title || initial.text !== s.text;
    });
    for (const { dest, ...props } of previous) {
      if (!newCopies.has(dest)) Object.assign(dest, props);
    }
  };
  if (!saveSongs()) {
    rollback();
    return toast('歌词库保存失败，请检查剩余空间。已取消切换。');
  }
  const result = results[0];
  if (collapsedCats.delete(songCategory(result))) saveCollapsedCats();
  if (style.view !== 'page') {
    setStyle(MODES.page, false);
    if ($('lshow-mode')) ($('lshow-mode') as HTMLSelectElement).value = 'page';
  }
  const nextSheet = songSheet(result);
  const item = first === song ? playingLyricItem : null;
  loadSong(result, mapSongLine(before, at, nextSheet), result === song ? item : null);
  if (!pushNow && oldCue >= 0) {
    setCue(mapSongLine(before, oldCue, nextSheet));
    renderMini();
  }
  const sent = pushNow && push();
  pushUndo(`切换歌词分页（${results.length} 首）`, () => {
    flushPendingTextEdit();
    const current = song!;
    const oldSheet = sheet;
    const oldAt = active;
    const live = sent && isLive() && current === result;
    rollback();
    saveSongs();
    if (!results.includes(current)) return renderList();
    const back = libSong(current.id) || libSong(current.copyOf);
    if (oldMode !== 'page') {
      setStyle(MODES[oldMode], false);
      if ($('lshow-mode')) ($('lshow-mode') as HTMLSelectElement).value = oldMode;
    }
    loadSong(back, mapSongLine(oldSheet, oldAt, songSheet(back)), back === first ? item : null);
    if (live && back) push();
  });
  const label = pageLines ? pageLines + ' 句/页' : '原分段';
  toast(`已${copy ? '另存' : '切换'} ${results.length} 首（${label}）${sent ? '并已投屏' : '，未更新大屏'}，可 Ctrl+Z 撤销`, 3500);
}

/** 根据一首或一整类诗歌，一键生成字幕版或切回正常 4 句/段 */
function openSubtitleGenDialog(targetSongs: LibrarySong[], scopeLabel = '') {
  const list = (targetSongs || []).filter((s) => s && s.id);
  if (!list.length) return toast('请先选择一首诗歌');
  const isSingle = list.length === 1;
  const firstSong = list[0];
  const savedStyle = lsGet(LS_SUB_STYLE, 'chroma') as string || 'chroma';
  const savedLines = String(lsGet(LS_SUB_LINES, 2) ?? 2);

  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  const titleTxt = isSingle
    ? `「${firstSong.title || '当前诗歌'}」字幕 / 分段切换`
    : `整类字幕 / 分段切换（${scopeLabel || `共 ${list.length} 首`}）`;

  mask.innerHTML = `
    <div class="sp-modal-card" style="width:min(480px,92vw)">
      <div class="sp-modal-title">🎬 ${esc(titleTxt)}</div>
      <div class="sp-modal-msg">可在「直播字幕（1/2 句）」与「正常现场主屏（4 句/段）」之间随时来回切换，保留主歌/副歌结构。经文会随句数重新分页，保留出处。</div>
      <div class="pop-row" style="margin-top:8px">
        <label for="subgen-style" style="min-width:72px">显示样式</label>
        <select id="subgen-style" style="flex:1">
          <option value="chroma">🟢 直播绿幕底部字幕（OBS / 导播台抠像）</option>
          <option value="black">⬛ 纯黑底底部字幕（黑底叠加 / 副屏）</option>
          <option value="normal">🌅 正常现场主屏（恢复普通背景 + 居中大字）</option>
          <option value="keep">🎨 保留当前背景（仅按句数重排分页）</option>
        </select>
      </div>
      <div class="pop-row" style="margin-top:8px">
        <label for="subgen-lines" style="min-width:72px">每页句数</label>
        <select id="subgen-lines" style="flex:1">
          <option value="2">2 句 / 页（直播字幕推荐）</option>
          <option value="1">1 句 / 页（单行大字幕）</option>
          <option value="4">4 句 / 页（正常现场主屏标准）</option>
          <option value="0">保持原分段不拆页</option>
        </select>
      </div>
      <div class="pop-row" style="margin-top:8px">
        <label for="subgen-mode" style="min-width:72px">保存方式</label>
        <select id="subgen-mode" style="flex:1">
          <option value="copy">另存副本（归入「字幕」或「主屏」分类，保留原歌）</option>
          ${isSingle ? '<option value="inplace">直接应用到当前诗歌（可随时切回）</option>' : ''}
        </select>
      </div>
      <div class="pop-row" style="margin-top:10px">
        <label class="check"><input type="checkbox" id="subgen-push" /> 应用后立即投屏</label>
      </div>
      <div class="sp-modal-actions" style="margin-top:14px;flex-wrap:wrap">
        ${isSingle ? '<button type="button" class="btn" data-role="restore4" style="margin-right:auto" title="合并为 4 句一段并恢复普通背景">↩ 切回正常 4句/段</button>' : ''}
        <button type="button" class="btn" data-role="cancel">取消</button>
        <button type="button" class="btn primary" data-role="ok">应用</button>
      </div>
    </div>`;

  const selStyle = mask.querySelector<HTMLSelectElement>('#subgen-style');
  const selLines = mask.querySelector<HTMLSelectElement>('#subgen-lines');
  const selMode = mask.querySelector<HTMLSelectElement>('#subgen-mode');
  const chkPush = mask.querySelector<HTMLInputElement>('#subgen-push');
  if (selStyle) selStyle.value = ['chroma', 'black', 'normal', 'keep'].includes(savedStyle) ? savedStyle : 'chroma';
  if (selLines) selLines.value = ['0', '1', '2', '4'].includes(savedLines) ? savedLines : '2';

  selStyle?.addEventListener('change', () => {
    if (selStyle.value === 'normal') {
      if (selLines) selLines.value = '4';
    } else if (['chroma', 'black'].includes(selStyle.value) && selLines?.value === '4') {
      selLines.value = '2';
    }
  });

  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
  };

  mask.querySelector<HTMLElement>('[data-role="cancel"]')?.addEventListener('click', close);
  mask.querySelector<HTMLElement>('[data-role="restore4"]')?.addEventListener('click', () => {
    const pushNow = !!chkPush?.checked;
    close();
    applyPresentation([firstSong], 'normal', 4, false, pushNow);
  });
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  mask.querySelector<HTMLElement>('[data-role="ok"]')?.addEventListener('click', () => {
    const subStyle = selStyle?.value || 'chroma';
    const pageLines = Number(selLines?.value ?? 2);
    const saveMode = selMode?.value || 'copy';
    const pushNow = !!chkPush?.checked;
    lsSet(LS_SUB_STYLE, subStyle);
    lsSet(LS_SUB_LINES, pageLines);

    close();
    applyPresentation(list, subStyle as Parameters<typeof songPresentation>[1], pageLines, saveMode === 'copy', pushNow);
  });

  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(mask);
}

async function openScoreEditor(forUpdate = false) {
  const current = forUpdate && song && libSong(song.id)
    ? {
      title: song!.title,
      text: song.text,
      score: song.score || null,
      hymnal: song.hymnal || '',
      lyricist: song.lyricist || '',
      singer: song.singer || '',
    }
    : null;
  await runScoreSearchToSong(
    (title, text, extra) => newSong(title, text, extra || {}),
    {
      current,
      categories: allCategories(),
      defaultCategory: current ? songCategory(song!) : resolveDefaultImportCat(),
      onCreateCategory: (name) => {
        if (!name || name === DEFAULT_CAT) return;
        customCats.add(name);
        saveCustomCats();
        collapsedCats.delete(name);
        saveCollapsedCats();
        currentActiveCat = name;
        renderList();
      },
      updateSong: current
        ? (payload) => applyScorePayloadToSong(song!, payload)
        : undefined,
      addToProgram: () => addToProgram(),
    },
  );
  ($('lshow-title') as HTMLInputElement)?.select();
}

/** 供节目单「添加 ▾ → 搜诗歌 / 加歌词」直接调用：默认勾选「同时加入节目单」，证道翻页笔不受影响 */
export async function openScoreSearchForProgram() {
  await runScoreSearchToSong(
    (title, text, extra) => newSong(title, text, extra || {}),
    {
      categories: allCategories(),
      defaultCategory: resolveDefaultImportCat(),
      defaultAddToProgram: true,
      onCreateCategory: (name) => {
        if (!name || name === DEFAULT_CAT) return;
        customCats.add(name);
        saveCustomCats();
        collapsedCats.delete(name);
        saveCollapsedCats();
        currentActiveCat = name;
        renderList();
      },
      addToProgram: (added) => addSongsToProgram([added || song!], `「${(added || song)?.title || '歌词'}」`, { targetCurrent: true }),
    },
  );
}

async function deleteSongsByIds(ids: string[]) {
  const set = new Set(ids);
  if (!set.size) return 0;
  const removed = songs.filter((s) => set.has(s.id));
  songs = songs.filter((s) => !set.has(s.id));
  saveSongs();
  selectedIds.clear();
  if (song && set.has(song.id)) {
    const next = songs[0] || null;
    if (next) loadSong(next);
    else {
      song = null;
      curId = null;
      lsSet(LS_CUR, null);
      sheet = parseLyricSheet('');
      active = 0;
      renderList();
      renderEditor();
      renderLines();
      renderMini();
    }
  } else renderList();
  // 注意：不删 score-cache，搜歌谱仍可找回
  return removed.length;
}

/** 整体删除聚会/演出时，同步移除仅属于该场次的歌词（保留其他场次仍在引用的歌曲） */
export async function removeSongsForDeletedEvent(
  songIds: string[],
  categoryName: string,
  keepSongIds: Set<string>,
): Promise<LibrarySong[]> {
  const idSet = new Set(songIds.filter(Boolean));
  const cat = String(categoryName || '').trim();
  if (!idSet.size && !cat) return [];
  const targets = songs.filter((s) => {
    if (keepSongIds.has(s.id)) return false;
    return idSet.has(s.id) || (!!cat && songCategory(s) === cat);
  });
  if (!targets.length) return [];
  await deleteSongsByIds(targets.map((s) => s.id));
  return targets;
}

/** 撤销删除聚会时，恢复此前一并移除的歌词 */
export function restoreSongs(list: LibrarySong[]) {
  if (!Array.isArray(list) || !list.length) return;
  let changed = false;
  for (const s of [...list].reverse()) {
    if (!s?.id || libSong(s.id)) continue;
    songs.unshift(s);
    changed = true;
  }
  if (changed) {
    saveSongs();
    renderList();
  }
}

/** 文本文件解码：UTF-8 优先，失败按 GBK（国内常见的 .txt / .lrc） */
async function readTextFile(path: string) {
  const buf = await (await fetch(convertFileSrc(path))).arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('gbk').decode(buf);
  }
}

/** 当前正在编辑的歌词曲目（已入库） */
export function getCurrentLyricSong() {
  return song && libSong(song.id) ? libSong(song.id) : null;
}

/**
 * 圣经快插写入歌词：
 * - 有当前歌：把经文段插到当前段后面（不新建歌）
 * - 无当前歌：新建一首到「圣经」分类
 * @returns {{ song, mode: 'insert'|'new', fromLine: number }}
 */
export function insertBibleLyricPages({ title, text, pagesOnly, project = true }: BibleInsert = {}): {song: LibrarySong; mode: 'insert' | 'new'; fromLine: number} {
  flushPendingTextEdit();
  const name = String(title || '').trim() || '圣经经文';
  const full = String(text || '').trim();
  const block = String(pagesOnly || full).trim();
  if (!block) throw new Error('经文内容为空');

  const cur = getCurrentLyricSong();
  if (!cur) {
    const s = newSong(name, full || block, { category: '圣经', source: 'bible' });
    const fromLine = sheet.sections.find(sec => sec.type === 'bible')?.start ?? 0;
    go(fromLine, { send: project });
    return { song: s, mode: 'new', fromLine };
  }

  const previous = active;
  const { text: nextText, after: afterLine, order } = insertAfterPage(cur, songSheet(cur), active, block);
  touchSong((s) => { s.text = nextText; if (order) s.order = order; });
  song = libSong(cur.id) || cur;
  sheet = songSheet(song);
  active = sheet.sourceLine ? sheet.sourceLine.indexOf(afterLine) : afterLine;
  if (active < 0 && sheet.sourceLine) active = sheet.sourceLine.indexOf(afterLine + 1);
  if (sheet.lines.length && sheet.secOf[active] != null) {
    const sec = sheet.sections[sheet.secOf[active]];
    if (sec) active = sec.start;
  }
  const fromLine = active;
  if (!project) active = previous;
  renderList();
  renderEditor();
  renderLines();
  renderMini();
  if (project) go(fromLine);
  return { song, mode: 'insert', fromLine };
}

/** 兼容旧调用名 */
export function addBibleLyricSong(opts: BibleInsert) {
  return insertBibleLyricPages(opts)?.song;
}

/** 删除当前段（短页可作废后重新插入） */
export function deleteCurrentLyricSection() {
  if (!song || !libSong(song.id)) return { ok: false, reason: 'no-song' };
  const curSheet = songSheet(song);
  if (!curSheet.sections.length) return { ok: false, reason: 'empty' };
  const si = curSheet.secOf[active] | 0;
  const sec = curSheet.sections[si];
  if (!sec) return { ok: false, reason: 'no-sec' };
  const nextText = removeSongPage(song, curSheet, sec);
  const wasLive = isLive();
  const snapshot = song.text;
  touchSong((s) => { s.text = nextText; });
  song = libSong(song.id) || song;
  sheet = songSheet(song);
  active = Math.min(sec.start, Math.max(0, sheet.lines.length - 1));
  renderEditor();
  renderLines();
  renderMini();
  if (wasLive) {
    if (sheet.lines.length) push();
    else pushToOutput({ kind: 'black' }, claimOutputSeq());
  }
  const targetSongId = song.id;
  pushUndo(`删除段落「${sec.name || ''}」`, () => {
    const hit = libSong(targetSongId);
    if (!hit) return;
    hit.text = snapshot;
    hit.updatedAt = Date.now();
    saveSongs();
    if (song?.id === hit.id) {
      song = hit;
      sheet = songSheet(hit);
      active = Math.min(sec.start, Math.max(0, sheet.lines.length - 1));
      renderEditor();
      renderLines();
      renderMini();
    }
  });
  return { ok: true, name: sec.name };
}

/**
 * 批量加入歌词库（.pect 导入用），按原顺序排在最前；同名同词的歌复用已有的（更新背景）。
 * 返回对应的歌曲对象（顺序与传入一致）
 */
// 聚会筹备不切换歌词编辑器。先写入新增歌曲，节目单写入失败时撤回。
export function saveServiceSongs(list: Draft[], commit: (songs: LibrarySong[]) => void, storageError = '歌词库空间不足，聚会未保存') {
  const {out, fresh, patches} = prepareLyricSongs(list, true);
  const prevPatches = patches.map((p) => ({ song: p.song, fontScale: p.song.fontScale, coverScale: p.song.coverScale }));
  for (const p of patches) {
    if (p.fontScale) p.song.fontScale = p.fontScale;
    if (p.coverScale) p.song.coverScale = p.coverScale;
  }
  if ((fresh.length || patches.length) && !lsSet(LS_SONGS, [...fresh, ...songs])) {
    for (const prev of prevPatches) {
      prev.song.fontScale = prev.fontScale;
      prev.song.coverScale = prev.coverScale;
    }
    throw new Error(storageError);
  }
  try { commit(out); }
  catch (err) {
    for (const prev of prevPatches) {
      prev.song.fontScale = prev.fontScale;
      prev.song.coverScale = prev.coverScale;
    }
    if (fresh.length || patches.length) saveSongs();
    throw err;
  }
  songs.unshift(...fresh);
  renderList();
}

function prepareLyricSongs(list: Draft[], reuseOnly = false) {
  const out = [];
  const fresh: LibrarySong[] = [];
  const patches = [];
  for (const rawIt of list) {
    const it = { ...rawIt };
    // 导入的歌曲/PPT 若尚无单独歌名页，自动在开头补一页 [封面] 大字歌名页，方便翻页展示（纯经文页已有出处眉题，不补空封面）
    if (!it.order && it.source !== 'ppt-bible' && it.source !== 'bible' && it.title && it.text
      && !parseLyricSheet(it.text).sections.some((sec) => sec.type === 'cover')) {
      const cover = buildCoverPage({ title: it.title, lyricist: it.lyricist || '', singer: it.singer || '' });
      it.text = `${cover}\n\n${String(it.text).trim()}\n`;
    }
    const wantCat = String(it.category || '').trim() || resolveDefaultImportCat();
    const matches = (x: LibrarySong) => x.title === it.title && x.text === it.text && songCategory(x) === wantCat &&
      JSON.stringify(x.order || null) === JSON.stringify(it.order || null);
    let s = songs.find(matches) || (reuseOnly && fresh.find(matches));
    if (s && reuseOnly) {
      // 旧版导入的同曲若尚未记录原版 PPT 字号，重导时无损补齐，保留用户改过的背景与版式
      const needFont = Number(it.fontScale) > 0 && !(Number(s.fontScale) > 0);
      const needCover = Number(it.coverScale) > 0 && !(Number(s.coverScale) > 0);
      if (needFont || needCover) {
        patches.push({
          song: s,
          fontScale: needFont ? Number(it.fontScale) : null,
          coverScale: needCover ? Number(it.coverScale) : null,
        });
      }
      out.push(s);
      continue;
    }
    if (s) {
      s.bg = it.bg || s.bg;
      if (it.layout) s.layout = it.layout;
      if (it.order) s.order = it.order;
      if (it.origBg) s.origBg = it.origBg;
      if (Number(it.fontScale) > 0) s.fontScale = Number(it.fontScale);
      if (Number(it.coverScale) > 0) s.coverScale = Number(it.coverScale);
      if (it.category) s.category = wantCat;
      if (it.hymnal != null) s.hymnal = it.hymnal;
      if (it.lyricist != null) s.lyricist = it.lyricist;
      if (it.singer != null) s.singer = it.singer;
      if (it.score) s.score = it.score;
      if (it.source) s.source = it.source;
      if (Array.isArray(it.cues)) s.cues = it.cues;
      s.updatedAt = Date.now();
    } else {
      s = {
        id: genId(),
        title: it.title,
        text: it.text,
        bg: it.bg,
        origBg: it.origBg || null,
        layout: it.layout || null,
        order: it.order || null,
        fontScale: Number(it.fontScale) > 0 ? Number(it.fontScale) : null,
        coverScale: Number(it.coverScale) > 0 ? Number(it.coverScale) : null,
        category: it.category || resolveDefaultImportCat(),
        hymnal: it.hymnal || '',
        lyricist: it.lyricist || '',
        singer: it.singer || '',
        source: it.source || '',
        score: it.score || null,
        cues: Array.isArray(it.cues) ? it.cues : [],
        updatedAt: Date.now(),
      };
      fresh.push(s);
    }
    out.push(s);
  }
  return {out, fresh, patches};
}

// 同一份 PPT 重新导入时保留已编辑的背景和版式，写入失败时不修改内存。
function addPptSongs(list: Draft[]) {
  const {out, fresh, patches} = prepareLyricSongs(list, true);
  if (!fresh.length && !patches.length) return 0;
  const prevPatches = patches.map((p) => ({ song: p.song, fontScale: p.song.fontScale, coverScale: p.song.coverScale }));
  for (const p of patches) {
    if (p.fontScale) p.song.fontScale = p.fontScale;
    if (p.coverScale) p.song.coverScale = p.coverScale;
  }
  if (!lsSet(LS_SONGS, [...fresh, ...songs])) {
    for (const prev of prevPatches) {
      prev.song.fontScale = prev.fontScale;
      prev.song.coverScale = prev.coverScale;
    }
    throw new Error('本地空间不足，歌词未保存');
  }
  songs.unshift(...fresh);
  renderList();
  if (!isLive()) loadSong(out[0]);
  return fresh.length || patches.length;
}

export function getLibrarySongsSnapshot() {
  return songs.slice();
}

export function addLyricSongs(list: Draft[]) {
  const {out, fresh} = prepareLyricSongs(list);
  songs.unshift(...fresh);
  saveSongs();
  renderList();
  // 大屏正在投别的歌时不切换当前歌（否则下一次 ↑↓ 会把刚导入的歌推上大屏）
  if (out[0] && !isLive()) loadSong(out[0]);
  return out;
}

async function importLyricPaths(paths: string[], { chroma = false } = {}) {
  const files = (paths || []).filter((p) => /\.(txt|lrc|pect|pptx?)$/i.test(p));
  const skipped = (paths || []).length - files.length;
  if (!files.length) {
    toast(skipped ? '当前是歌词页，请拖入 txt / lrc / pect / ppt / pptx' : '没有可导入的歌词文件');
    return 0;
  }
  return runImport(chroma ? '正在导入直播字幕' : '正在导入歌词',files,p => readLyricFiles(files,chroma,skipped,p));
}

async function readLyricFiles(files: string[], chroma: boolean, skipped: number, progress: import('./import-progress.js').Progress) {
  let n = 0;
  const seenPpt = new Set<string>();
  const proof: ReturnType<typeof inspectLyrics> = [];
  const failed = [];
  let duplicatePpt = 0;
  let emptySlides = 0;
  let addedPpt = 0;
  let pptSongs = 0;
  let pptBibles = 0;
  let pptSlides = 0;
  let pptCategory = '';
  for (const [index,raw] of files.entries()) {
    progress.file(index,'正在复制到素材库…');
    let p = raw;
    try {
      p = await ensureLocalMedia(raw, 'lyrics');
      progress.stage('正在提取歌词…');
    } catch (err) {
      failed.push(fileName(raw));
      toast(`复制失败：${fileName(raw)}（${(err as Error)?.message || err}）`, 6000);
      continue;
    }
    try {
      if (/\.pect$/i.test(p)) {
        const { songs: list } = await readPect(p);
        n += addLyricSongs(list).length;
        continue;
      }
      if (/\.pptx?$/i.test(p)) {
        progress.stage(chroma ? '正在识别直播 PPT 并生成绿幕字幕…' : '正在识别诗歌与经文…');
        const deck = await readPptLyrics(p, { chroma, originalPath: raw, seen: seenPpt, proof:true });
        if (!deck) { duplicatePpt++; continue; }
        const { songs: list, songCount, bibleCount, slideCount, category } = deck;
        const added = addPptSongs(list);
        proof.push(...inspectLyrics(p,deck as Required<typeof deck>,deck.groups!));
        n += list.length;
        addedPpt += added;
        emptySlides += deck.emptyPages.length;
        pptSongs += songCount || list.filter((s) => s.source !== 'ppt-bible').length;
        pptBibles += bibleCount || list.filter((s) => s.source === 'ppt-bible').length;
        pptSlides += slideCount || 0;
        pptCategory = category || pptCategory;
        // 展开该 PPT 分类，方便立刻看到拆出的歌
        if (category && collapsedCats.has(category)) {
          collapsedCats.delete(category);
          saveCollapsedCats();
          renderList();
        }
        // 歌词里按段翻页；PPT 模块仍是按页播文稿，互不影响
        if (added && !isLive() && style.view !== 'page') {
          setStyle(MODES.page, false);
          const modeEl = $('lshow-mode') as HTMLSelectElement;
          if (modeEl) modeEl.value = 'page';
        }
        continue;
      }
      const text = await readTextFile(p);
      newSong(fileName(p).replace(/\.[^.]+$/, ''), text);
      n += 1;
    } catch (err) {
      failed.push(fileName(raw));
      toast(`读取失败：${fileName(p)}（${(err as Error)?.message || err}）`, 7000);
    }
  }
  if (n) {
    if (pptSongs || pptBibles) {
      const bits = [];
      if (pptSongs) bits.push(pptSongs + ' 首歌');
      if (pptBibles) bits.push(pptBibles + ' 段经文');
      const details = ['新增 ' + addedPpt + ' 项'];
      const reused = pptSongs + pptBibles - addedPpt;
      if (reused) details.push('沿用 ' + reused + ' 项');
      if (duplicatePpt) details.push('跳过 ' + duplicatePpt + ' 份重复文稿');
      if (emptySlides) details.push(emptySlides + ' 页无文字，请检查图片页');
      const cat = seenPpt.size === 1 && pptCategory ? '「' + pptCategory + '」' : '';
      const review = $('lyrics-last-proof') as HTMLButtonElement;
      if (review && proof.length) {
        review.classList.remove('hidden');
        review.textContent = '校对 '+proof.length+' 页 · '+proof.filter(p=>p.reason).length+' 提醒';
        review.onclick = () => openProof(proof);
      }
      toast((chroma ? '直播字幕' : '敬拜歌词') + cat + '共 ' + pptSlides + ' 页，识别 ' +
        bits.join('、') + '。' + details.join('，'), 6500);
    } else {
      toast(skipped ? `已导入 ${n} 首歌词（跳过 ${skipped} 个其他文件）` : `已导入 ${n} 首歌词`);
    }
  } else if (skipped) toast(`跳过 ${skipped} 个不支持的文件`);
  if (failed.length && files.length > 1) {
    const names = failed.slice(0, 3).join('、') + (failed.length > 3 ? '…' : '');
    toast(failed.length + ' 份文件未导入，请核对 ' + names, 8000);
  }
  return n;
}

async function importFiles() {
  const files = await pickFiles(
    [{ name: '歌词 / 诗歌演示 / PPT', extensions: ['txt', 'lrc', 'pect', 'ppt', 'pptx'] }],
    '导入歌词'
  );
  if (!files.length) return;
  await importLyricPaths(files);
}

/** 歌词库专用：PPT → 歌曲/经文（不是 PPT 模块按页播） */
async function importPptLyricsFiles() {
  const files = await pickFiles(
    [{ name: '敬拜 PPT（拆成歌词）', extensions: ['ppt', 'pptx'] }],
    '导入 PPT 为歌词（按歌/经文拆分）'
  );
  if (!files.length) return;
  await importLyricPaths(files);
}

/** 直播绿幕专用：导入直播 PPT，自动过滤水印并生成纯绿幕底部字幕 */
async function importLivePptLyricsFiles() {
  const files = await pickFiles(
    [{ name: '直播字幕 PPT（绿幕输出）', extensions: ['ppt', 'pptx'] }],
    '导入直播 PPT（自动生成绿幕歌词）'
  );
  if (!files.length) return;
  await importLyricPaths(files, { chroma: true });
}

/** 从背景图取主色（经 Rust 生成的缩略图，避免跨域画布受限） */
async function colorFromImage(path: string) {
  const url = await invoke('make_image_thumb', { path }).catch(() => null);
  if (!url) return null;
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = c.height = 48;
  let px: Uint8ClampedArray;
  try {
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0, 48, 48);
    px = ctx.getImageData(0, 0, 48, 48).data;
  } finally {
    c.width = 0;
    c.height = 0;
  }
  // 按色相分 24 桶，以饱和度×亮度适中加权，取最显著的色相
  const bins = new Array(24).fill(0);
  const sat = new Array(24).fill(0);
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d < 0.08) continue;
    let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    const l = (max + min) / 2;
    const s = d / (1 - Math.abs(2 * l - 1) || 1);
    const w = s * (1 - Math.abs(l - 0.5) * 1.6);
    const k = Math.floor(h / 15) % 24;
    bins[k] += w;
    sat[k] += s;
  }
  let best = 0;
  for (let k = 1; k < 24; k++) if (bins[k] > bins[best]) best = k;
  if (!bins[best]) return null;
  return hslToHex(best * 15 + 7, Math.min(80, (sat[best] / Math.max(1, bins[best])) * 60 + 30), 50);
}

/** 把单首歌曲/经文按段落展开为节目单卡片列表（多段逐页建卡，供歌词库与聚会筹备共用） */
export function expandLyricSongToProgramItems(s: LibrarySong, idGen = genId, extra: Partial<ProgramItem> = {}): ProgramItem[] {
  if (!s) return [];
  const scaleMeta: Partial<LibrarySong> = {};
  if (Number(s.fontScale) > 0) scaleMeta.fontScale = Number(s.fontScale);
  if (Number(s.coverScale) > 0) scaleMeta.coverScale = Number(s.coverScale);
  const sh = songSheet(s);
  const secs = (sh.sections || []).filter((sec) => sec && sec.end > sec.start);
  if (secs.length > 1) {
    return secs.map((sec, idx) => {
      const secLines = sh.lines.slice(sec.start, sec.end);
      const secLabel = sec.type === 'cover' ? '歌名' : (sec.name || `第${idx + 1}段`);
      const headerTag = sec.type === 'cover'
        ? '[封面]'
        : sec.type === 'bible'
          ? `[${sec.name || `经文${idx + 1}`}]`
          : (sec.name ? `[${sec.name.split(/\s+/)[0]}]` : '');
      const validHeader = headerTag && parseSectionHeader(headerTag);
      const secText = validHeader
        ? `${headerTag}\n${secLines.join('\n')}`
        : secLines.join('\n');
      return {
        ...extra,
        ...scaleMeta,
        id: idGen(),
        type: 'lyrics',
        songId: s.id,
        sectionIndex: idx,
        sectionLabel: secLabel,
        totalSections: secs.length,
        name: `${s.title || '歌词'} · ${secLabel}`,
        text: secText,
        bg: s.bg!,
        path: '',
        note: '',
      };
    });
  }
  return [{
    ...extra,
    ...scaleMeta,
    id: idGen(),
    type: 'lyrics',
    songId: s.id,
    name: s.title || '歌词',
    text: s.text || '',
    bg: s.bg!,
    path: '',
    note: '',
  }];
}

async function addSongsToProgram(list: LibrarySong[], label: string, { targetCurrent = false } = {}) {
  const valid = (list || []).filter((s) => s && s.id);
  if (!valid.length) return toast('没有可加入节目单的歌曲');
  if (!targetCurrent) {
    emitBus('sp:program-song-target', {songs:valid,label});
    return;
  }
  let addedCards = 0;
  const detail: DocumentEventMap['sp:program-mutate']['detail'] = {
    pickEvent: !targetCurrent,
    targetCurrent: !!targetCurrent,
    fn: (ev, insertAt = -1) => {
      const allCards = [];
      for (const s of valid) {
        const response = insertAt >= 0 ? {responseGroup:genId(),responseTitle:s.title} : {};
        const cards = expandLyricSongToProgramItems(s, genId, response);
        allCards.push(...cards);
      }
      if (Number.isInteger(insertAt) && insertAt >= 0 && insertAt <= ev.items.length) {
        ev.items.splice(insertAt, 0, ...allCards);
      } else {
        ev.items.push(...allCards);
      }
      addedCards += allCards.length;
    },
  };
  document.dispatchEvent(new CustomEvent('sp:program-mutate', { detail }));
  const targetName = detail.eventName ? `「${detail.eventName}」` : '节目单';
  const countTip = addedCards > valid.length ? `（已按段展开 ${addedCards} 页）` : '';
  const whereTip = detail.insertedAfterSermon ? '插到「证道」之后（不影响翻页笔）' : `加入${targetName}`;
  if (detail.promise) {
    const ok = await detail.promise;
    if (ok) toast(`已把${label}${countTip}${whereTip}`);
  } else if (detail.ok) {
    toast(`已把${label}${countTip}${whereTip}`);
  }
}

async function addToProgram() {
  if (!song) return toast('请先选择一首歌');
  return addSongsToProgram([song], `「${song.title || '歌词'}」`);
}

async function addCategoryToProgram(cat: string) {
  const list = songs.filter((s) => songCategory(s) === cat);
  if (!list.length) return toast(`分类「${cat}」下没有歌曲`);
  return addSongsToProgram(list, `分类「${cat}」全部 ${list.length} 首歌`);
}

// ---------- 初始化 ----------

export function initLyricsShow() {
  // 两个面板共享同一份样式。只同步内存和控件，不能从这里再推屏覆盖从机画面。
  on('sp:lan-chroma-style', (patch) => {
    style = { ...style, ...patch };
    if (patch.scale != null && !(Number(song?.fontScale) > 0)) {
      const slider = $('lshow-scale') as HTMLInputElement;
      slider.value = String(patch.scale);
      $('lshow-scale-val').textContent = Number(slider.value).toFixed(2) + 'x';
    }
    if (patch.textColor) paintTextColorUi();
  });
  bindCardZoom();
  $('lshow-swatches').innerHTML = LSHOW_SWATCHES.map((w) => {
    const [c1, c2, c3] = paletteFromColor(w.color).colors;
    return `<button type="button" class="lshow-swatch" data-color="${w.color}" title="${w.name}"
      style="background:linear-gradient(135deg, ${c1}, ${c2}, ${c3})"><span>${w.name}</span></button>`;
  }).join('');

  async function promptCategory(s: LibrarySong | null) {
    if (!s) {
      toast('请先选一首歌');
      return;
    }
    const cur = songCategory(s);
    const cats = allCategories();
    const picked = await new Promise<string | null>((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'sp-modal-mask';
      mask.setAttribute('role', 'dialog');
      mask.setAttribute('aria-modal', 'true');
      mask.innerHTML = `
        <div class="sp-modal-card" style="width:min(420px,92vw)">
          <div class="sp-modal-title">设置分类</div>
          <div class="sp-modal-msg">输入新分类名称，或直接点下方已有分类：</div>
          <input type="text" class="sp-modal-input" id="ly-cat-input" value="${esc(cur === DEFAULT_CAT ? '' : cur)}" placeholder="${esc(DEFAULT_CAT)}" />
          ${cats.length ? `<div class="lyrics-cat-pills">${cats.map((c) => `<button type="button" class="lyrics-cat-pill ${c === cur ? 'active' : ''}" data-pick-cat="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : ''}
          <div class="sp-modal-actions" style="margin-top:14px">
            <button type="button" class="btn" data-role="cancel">取消</button>
            <button type="button" class="btn primary" data-role="ok">保存</button>
          </div>
        </div>`;
      const inp = mask.querySelector<HTMLInputElement>('#ly-cat-input')!;
      let done = false;
      const finish = (val: string | null) => {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKey, true);
        mask.remove();
        resolve(val);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); finish(null); }
        else if (ev.key === 'Enter' && document.activeElement === inp) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          finish(inp.value);
        }
      };
      mask.querySelector<HTMLElement>('[data-role="cancel"]')?.addEventListener('click', () => finish(null));
      mask.querySelector<HTMLElement>('[data-role="ok"]')?.addEventListener('click', () => finish(inp?.value ?? ''));
      mask.querySelectorAll<HTMLElement>('[data-pick-cat]').forEach((btn) => {
        btn.addEventListener('click', () => finish(btn.dataset.pickCat || DEFAULT_CAT));
      });
      mask.addEventListener('click', (ev) => { if (ev.target === mask) finish(null); });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(mask);
      requestAnimationFrame(() => {
        inp?.focus();
        inp?.select();
      });
    });
    if (picked == null) return;
    await setSongCategory(s, picked);
    toast(`已设为「${songCategory(libSong(s.id) || s)}」`);
  }

  async function removeSongWithUndo(removed: LibrarySong) {
    syncSongToScoreCache(removed);
    const at = songs.findIndex((x) => x.id === removed.id);
    await deleteSongsByIds([removed.id]);
    toast(`已删除「${removed.title || '未命名'}」`);
    pushUndo(`删除歌词「${removed.title}」`, () => {
      if (libSong(removed.id)) return;
      songs.splice(Math.min(at < 0 ? songs.length : at, songs.length), 0, removed);
      saveSongs();
      loadSong(removed);
    });
  }

  const lyricsDragCtl = bindCardDrag($('lyrics-songs'), {
    cardSelector: '.file-item',
    dataKey: 'id',
    onReorder: (src, target, where) => reorderSongs(src, target, where),
    dropSelector: '.lyrics-cat-node',
    onDrop: (srcId, catNode) => {
      const targetCat = catNode?.dataset?.cat;
      const srcSong = libSong(srcId);
      if (!targetCat || !srcSong || songCategory(srcSong) === targetCat) return;
      setSongCategory(srcSong, targetCat);
      toast(`已将「${srcSong.title || '未命名'}」移入「${targetCat}」`);
    },
  });

  $('lyrics-songs')?.addEventListener('click', (e) => {
    if (lyricsDragCtl.consumeClickIfDragged()) return;
    const emptyBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-cat-new-song]');
    if (emptyBtn) {
      e.preventDefault();
      const cat = emptyBtn.getAttribute('data-cat-new-song') || DEFAULT_CAT;
      currentActiveCat = cat;
      newSong('新歌', '', { category: cat });
      ($('lshow-title') as HTMLInputElement)?.select();
      return;
    }
    const head = (e.target as HTMLElement).closest<HTMLElement>('[data-cat-toggle]');
    if (head) {
      e.preventDefault();
      const cat = head.getAttribute('data-cat-toggle') || '';
      currentActiveCat = cat;
      toggleCatOpen(cat);
      return;
    }
    const check = (e.target as HTMLElement).closest<HTMLInputElement>('.fi-check');
    if (check) {
      e.stopPropagation();
      const id = check.dataset.id!;
      if (check.checked) selectedIds.add(id);
      else selectedIds.delete(id);
      const row = check.closest<HTMLElement>('.file-item');
      row?.classList.toggle('is-checked', check.checked);
      paintBatchBar();
      return;
    }
    const it = (e.target as HTMLElement).closest<HTMLElement>('.file-item');
    const s = it && libSong(it.dataset.id);
    if (s) loadSong(s);
  });
  $('lyrics-songs')?.addEventListener('dblclick', (e) => {
    const head = (e.target as HTMLElement).closest<HTMLElement>('.lyrics-cat-head');
    if (head) {
      renameCategory(head.getAttribute('data-cat-toggle') || '');
      return;
    }
    const it = (e.target as HTMLElement).closest<HTMLElement>('.file-item');
    const s = it && libSong(it.dataset.id);
    if (s) renameSong(s);
  });
  $('lyrics-songs')?.addEventListener('contextmenu', (e) => {
    const head = (e.target as HTMLElement).closest<HTMLElement>('.lyrics-cat-head');
    if (head) {
      const cat = head.getAttribute('data-cat-toggle') || DEFAULT_CAT;
      currentActiveCat = cat;
      renderList();
      const catSongs = songs.filter((s) => songCategory(s) === cat);
      const catCount = catSongs.length;
      const isDefault = cat === DEFAULT_CAT;
      const menu: Parameters<typeof showCtxMenu>[1] = [
        {
          label: '在此分类新建歌曲',
          action: () => {
            currentActiveCat = cat;
            newSong('新歌', '', { category: cat });
            ($('lshow-title') as HTMLInputElement)?.select();
          },
        },
        {
          label: '新建分类…',
          action: () => createCategory(),
        },
      ];
      if (catCount > 0) {
        menu.push(
          {
            label: `整类加入节目单（共 ${catCount} 首）`,
            action: () => addCategoryToProgram(cat),
          },
          {
            label: `整类生成字幕投屏（共 ${catCount} 首）…`,
            action: () => openSubtitleGenDialog(catSongs, cat),
          },
          {
            label: `整类生成 PPT (.pptx)（共 ${catCount} 首）…`,
            action: () => openExportPptxDialog(catSongs, cat),
          },
        );
      }
      menu.push(
        {
          label: isCatOpen(cat) ? '收起此类' : '展开此类',
          action: () => toggleCatOpen(cat),
        },
        {
          label: '重命名分类…',
          action: () => renameCategory(cat),
        },
        {
          label: '全部展开',
          action: () => expandAllCats(),
        },
        {
          label: '全部收起',
          action: () => collapseAllCats(),
        },
      );
      if (!(isDefault && catCount === 0)) {
        menu.push({
          label: catCount === 0
            ? '删除空分类'
            : isDefault
              ? `清空未分类（共 ${catCount} 首）…`
              : `删除整个分类（共 ${catCount} 首）…`,
          danger: true,
          action: () => deleteCategory(cat),
        });
      }
      showCtxMenu(e, menu);
      return;
    }
    const it = (e.target as HTMLElement).closest<HTMLElement>('.file-item');
    const s = it && libSong(it.dataset.id);
    if (!s) {
      const emptyBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-cat-new-song]');
      const emptyCat = emptyBtn?.getAttribute('data-cat-new-song') || '';
      const blankMenu: Parameters<typeof showCtxMenu>[1] = [{ label: '新建分类…', action: () => createCategory() }];
      if (emptyCat) {
        blankMenu.unshift({
          label: `在「${emptyCat}」新建歌曲`,
          action: () => {
            currentActiveCat = emptyCat;
            newSong('新歌', '', { category: emptyCat });
            ($('lshow-title') as HTMLInputElement)?.select();
          },
        });
        blankMenu.push({
          label: `删除空分类「${emptyCat}」`,
          danger: true,
          action: () => deleteCategory(emptyCat),
        });
      }
      showCtxMenu(e, blankMenu);
      return;
    }
    showCtxMenu(e, [
      {
        label: '加入节目单',
        action: () => addSongsToProgram([s], `「${s.title || '歌词'}」`),
      },
      {
        label: '根据诗歌生成字幕投屏…',
        action: () => {
          loadSong(s);
          openSubtitleGenDialog([s]);
        },
      },
      {
        label: '直接生成 PPT (.pptx)…',
        action: () => {
          loadSong(s);
          openExportPptxDialog([s], s.title || '敬拜诗歌');
        },
      },
      {
        label: '改名…',
        action: () => renameSong(s),
      },
      {
        label: '设置分类…',
        action: () => promptCategory(s),
      },
      {
        label: '再改这首（搜谱 / AI）…',
        action: () => {
          loadSong(s);
          openScoreEditor(true);
        },
      },
      {
        label: '删除这首',
        danger: true,
        action: async () => {
          if (!(await uiConfirm(`删除「${s.title || '未命名'}」？\n（AI 已做好的仍可在搜歌谱里找回）`, { title: '删除歌词', okText: '删除', danger: true }))) return;
          await removeSongWithUndo(s);
        },
      },
    ]);
  });
  const applySongFilter = (e: Event) => {
    if ((e as InputEvent).isComposing || filter === (e.target as HTMLInputElement).value) return;
    filter = (e.target as HTMLInputElement).value;
    renderList();
  };
  $('lyrics-search')?.addEventListener('input', applySongFilter);
  $('lyrics-search')?.addEventListener('compositionend', applySongFilter);
  $('lyrics-search')?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (filter) {
        filter = '';
        (e.target as HTMLInputElement).value = '';
        renderList();
      }
      (e.target as HTMLElement).blur();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = $('lyrics-songs')?.querySelector<HTMLElement>('.file-item[data-id]');
      const hit = first ? libSong(first.dataset.id) : null;
      if (!hit) return;
      loadSong(hit);
      (e.target as HTMLElement).blur();
      if (e.ctrlKey || e.metaKey) push();
    }
  });
  $('lyrics-expand-all')?.addEventListener('click', () => expandAllCats());
  $('lyrics-collapse-all')?.addEventListener('click', () => collapseAllCats());
  $('lyrics-batch-done')?.addEventListener('click', () => {
    if (!batchMode) return;
    $('lyrics-batch')?.click();
  });
  $('lyrics-batch')?.addEventListener('click', () => {
    batchMode = !batchMode;
    if (!batchMode) selectedIds.clear();
    $('lyrics-batch')?.classList.toggle('accent', batchMode);
    renderList();
  });
  $('lyrics-batch-all')?.addEventListener('click', () => {
    const box = $('lyrics-songs');
    if (!box) return;
    const ids = [...box.querySelectorAll<HTMLElement>('.file-item')].map((el) => el.dataset.id!).filter(Boolean);
    const allOn = ids.length && ids.every((id) => selectedIds.has(id));
    if (allOn) ids.forEach((id) => selectedIds.delete(id));
    else ids.forEach((id) => selectedIds.add(id));
    renderList();
  });
  $('lyrics-batch-del')?.addEventListener('click', async () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (!(await uiConfirm(`批量删除 ${ids.length} 首？\n（AI 已做好的仍可在搜歌谱里找回）`, { title: '批量删除', okText: '删除', danger: true }))) return;
    const snapshot = songs.filter((s) => ids.includes(s.id));
    snapshot.forEach(syncSongToScoreCache);
    await deleteSongsByIds(ids);
    batchMode = false;
    $('lyrics-batch')?.classList.remove('accent');
    renderList();
    toast(`已删除 ${snapshot.length} 首`);
    pushUndo(`批量删除 ${snapshot.length} 首歌词`, () => {
      for (const s of snapshot) {
        if (!libSong(s.id)) songs.unshift(s);
      }
      saveSongs();
      renderList();
      if (snapshot[0]) loadSong(snapshot[0]);
    });
  });
  $('lyrics-batch-export')?.addEventListener('click', () => {
    const list = songs.filter((s) => selectedIds.has(s.id));
    exportSongsList(list, `歌词库选中${list.length}首`);
  });
  $('lyrics-export')?.addEventListener('click', () => {
    openLyricsExportDialog({
      songs,
      selectedIds,
      allCategories,
      songCategory,
      batchMode,
    });
  });
  $('lyrics-import')?.addEventListener('click', async () => {
    const list = await importLyricsPackFile();
    if (!list?.length) return;
    const added = addLyricSongs(list);
    toast(`已导入 ${added.length} 首到歌词库`);
  });
  $('lyrics-import-ppt')?.addEventListener('click', () => { importPptLyricsFiles(); });
  $('lyrics-import-live-ppt')?.addEventListener('click', () => { importLivePptLyricsFiles(); });
  $('lyrics-import-chooser')?.addEventListener('click', () => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.innerHTML = `
      <div class="sp-modal-card" style="width:min(440px,92vw)">
        <div class="sp-modal-title">导入 PPT 用哪种？</div>
        <div class="lyrics-import-choices">
          <button type="button" class="lyrics-import-choice" data-role="worship">
            <strong>敬拜拆歌</strong>
            <span>把敬拜 PPT 拆成歌曲 + 经文进歌词库（一份 PPT 一个分类）</span>
          </button>
          <button type="button" class="lyrics-import-choice" data-role="live">
            <strong>直播绿幕字幕</strong>
            <span>识别直播 PPT 每页歌词，去重后做纯绿幕底部字幕</span>
          </button>
          <button type="button" class="lyrics-import-choice" data-role="pages">
            <strong>按页播原文稿</strong>
            <span>去「文稿」模块按页输出原 PPT/PDF（不是拆成歌词）</span>
          </button>
        </div>
        <div class="sp-modal-actions"><button type="button" class="btn" data-role="cancel">取消</button></div>
      </div>`;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        close();
      }
    };
    const close = () => {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
    };
    document.addEventListener('keydown', onKey, true);
    mask.querySelector<HTMLElement>('[data-role="cancel"]')?.addEventListener('click', close);
    mask.querySelector<HTMLElement>('[data-role="worship"]')?.addEventListener('click', () => { close(); importPptLyricsFiles(); });
    mask.querySelector<HTMLElement>('[data-role="live"]')?.addEventListener('click', () => { close(); importLivePptLyricsFiles(); });
    mask.querySelector<HTMLElement>('[data-role="pages"]')?.addEventListener('click', () => {
      close();
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'ppt' }));
      toast('已切到「文稿」模块 · 用导入添加 PPT/PDF 后按页播放', 3600);
    });
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
    document.body.appendChild(mask);
  });
  $('lshow-chroma-toggle')?.addEventListener('click', () => {
    if (!song) return toast('请先选一首歌');
    const curBg = { ...defaultLshowBg(), ...(song.bg || {}) };
    if (curBg.mode === 'chroma') {
      setBg(songPresentation(song, 'normal', 4).bg);
      toast('已退出直播绿幕，恢复普通背景');
    } else {
      setBg({ mode: 'chroma', _prevColor: curBg.color, color: '#00b140', anim: false, dim: 0 });
      if (style.view !== 'page') {
        setStyle(MODES.page);
        const modeEl = $('lshow-mode') as HTMLSelectElement;
        if (modeEl) modeEl.value = 'page';
      }
      toast('已开启直播绿幕（纯绿 #00b140 + 底部字幕，供 OBS/导播台抠像）');
    }
    $('lshow-chroma-toggle')?.blur();
  });
  $('lshow-gen-sub')?.addEventListener('click', () => {
    if (!song || !libSong(song.id)) return toast('请先选择一首诗歌');
    openSubtitleGenDialog([song]);
  });
  $('lshow-restore-normal')?.addEventListener('click', () => {
    if (!song || !libSong(song.id)) return toast('请先选择一首诗歌');
    // 仅在当前读经页正投出时同步恢复，预选或其他节目仍保持原画面。
    const out = getCurrentOutput() as import('./stage.js').Picture<'lyricshow'>;
    const syncReading = isLive() && !textCleared && cue < 0 && active >= 0 &&
      secAt(active)?.type === 'bible' && out.active === active &&
      out.sections?.[out.secOf?.[active]!]?.type === 'bible' &&
      out.lines?.[active] === sheet.lines[active];
    applyPresentation([song], 'normal', 4, false, syncReading);
    $('lshow-restore-normal')?.blur();
  });
  $('lyrics-cat-edit')?.addEventListener('click', () => promptCategory(song || null));
  $('lyrics-cat-add')?.addEventListener('click', () => createCategory());
  $('lyrics-cat-rename')?.addEventListener('click', () => renameCategory(activeCategory()));
  $('lyrics-cat-del')?.addEventListener('click', () => deleteCategory(activeCategory()));
  $('lyrics-new')?.addEventListener('click', () => {
    newSong();
    ($('lshow-title') as HTMLInputElement)?.select();
  });
  $('lyrics-songdb')?.addEventListener('click', () => openSongDbModal({
    defaultCategory: resolveDefaultImportCat(),
    onImportSongs: addLyricSongs,
  }));
  $('lyrics-songlist')?.addEventListener('click', async () => {
    const { openSongListBuilder } = await import('./service-songlist.js');
    const defCat = resolveDefaultImportCat();
    const picked = await openSongListBuilder({
      title: '粘贴歌单 · 批量加入歌词库',
      category: defCat === DEFAULT_CAT ? '敬拜歌单' : defCat,
      confirmLabel: '批量加入歌词库',
      libSongs: songs,
    });
    if (!picked?.length) return;
    const added = addLyricSongs(picked);
    toast(`已加入歌词库 ${added.length} 项`);
  });
  $('lyrics-score')?.addEventListener('click', () => openScoreEditor(false));
  $('lshow-reedit')?.addEventListener('click', () => {
    if (!song || !libSong(song.id)) return toast('请先选一首已入库的歌');
    openScoreEditor(true);
  });
  document.addEventListener('sp:import-lyrics', importFiles);
  document.addEventListener('sp:drop-files', (e) => {
    if (e.detail?.module !== 'lyrics') return;
    importLyricPaths(e.detail.paths || []);
  });

  $('lshow-title')?.addEventListener('input', (e) => {
    touchSong((s) => { s.title = (e.target as HTMLInputElement).value.trim() || '未命名'; });
    if (song) song = libSong(song.id) || song;
    renderList();
  });
  $('lshow-text')?.addEventListener('input', onTextInput);
  // 编辑框里按 Esc 退出编辑，回到键盘控制
  for (const id of ['lshow-text', 'lshow-title']) {
    $(id)?.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); (e.target as HTMLElement).blur(); } });
  }
  $('lshow-cat')?.addEventListener('click', () => promptCategory(song || null));
  $('lshow-del')?.addEventListener('click', async () => {
    if (!song || !libSong(song.id)) return;
    if (!(await uiConfirm(`删除「${song.title || '未命名'}」？\n（AI 已做好的仍可在搜歌谱里找回）`, { title: '删除歌词', okText: '删除', danger: true }))) return;
    await removeSongWithUndo(song);
  });
  $('lyric-order').onclick = () => {
    flushPendingTextEdit();
    const target = getCurrentLyricSong();
    if (!target) return toast('请先选择歌词库里的歌曲');
    const prev = target.order;
    editSongOrder(target, order => {
      if (libSong(target.id) !== target) return false;
      target.order = order;
      if (!saveSongs()) {
        target.order = prev;
        toast('编排保存失败，请检查可用空间');
        return false;
      }
      if (song === target) loadSong(target, mapSongLine(sheet, active, songSheet(target)), playingLyricItem);
      pushUndo('演唱编排', () => {
        target.order = prev;
        saveSongs();
        if (song === target) loadSong(target, mapSongLine(sheet, active, songSheet(target)), playingLyricItem);
      });
      toast('已保存演唱顺序，未推送到大屏');
      return true;
    });
  };
  $('lshow-push')?.addEventListener('click', takeLine);
  $('lyric-cue-mode').addEventListener('click', e => {
    clickToCue = !clickToCue;
    lsSet(LS_CUE, clickToCue);
    setCue(-1);
    renderMini();
    (e.currentTarget as HTMLElement).blur();
  });
  $('lyric-cue-take').addEventListener('click', takeLine);
  $('lyric-cue-cancel').addEventListener('click', () => {
    setCue(-1);
    renderMini();
  });
  $('lshow-clear-text')?.addEventListener('click', () => {
    toggleClearLyricsText();
    $('lshow-clear-text')?.blur();
  });
  document.addEventListener('sp:lyrics-clear-text', (e) => {
    toggleClearLyricsText({ fromShortcut: !!e?.detail?.fromShortcut });
  });
  // 大屏被其他模块（PPT/视频/节目单等）接管时，自动复位清字按钮状态
  document.addEventListener('sp:output-changed', (e) => {
    const p = e?.detail;
    $('lshow-live')?.classList.toggle('on', isLive());
    if (!textCleared) return;
    if (!p || p.kind !== 'lyricshow' || (Array.isArray(p.lines) && p.lines.length > 0)) {
      textCleared = false;
      clearedRestorePayload = null;
      paintClearTextBtn();
    }
  });
  $('lshow-auto')?.addEventListener('click', () => { setAutoPlay(!autoPlay); });
  $('lshow-auto-mic-dev')?.addEventListener('change', async () => {
    const sel = $('lshow-auto-mic-dev') as HTMLSelectElement;
    const v = sel?.value;
    const name = sel?.selectedOptions?.[0]?.dataset?.name || null;
    lsSet(LS_MIC, v === '' ? null : parseInt(v, 10));
    lsSet(LS_MIC_NAME, name || null);
    fillMicChannels(sel?.selectedOptions?.[0]?.dataset?.ch || 1);
    await restartAsrMic(`已切换干声设备 · ${micChLabel()}`);
  });
  $('lshow-auto-mic-ch')?.addEventListener('change', async () => {
    const ch = selectedMicChannel();
    lsSet(LS_MIC_CH, ch);
    await restartAsrMic(`已切换干声声道 · Ch${ch + 1}`);
  });
  $('lshow-auto-mic-ref')?.addEventListener('change', async () => {
    const ref = selectedRefChannel();
    lsSet(LS_MIC_REF, ref);
    await restartAsrMic(ref == null ? '已关闭参考声道' : `已切换参考声道 · Ch${ref + 1}`);
  });
  refreshMicDevices();
  $('lshow-to-program')?.addEventListener('click', addToProgram);

  $('lshow-secs')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-sec]');
    if (b) chooseLine(sheet.sections[+b.dataset.sec!].start, e);
  });
  $('lshow-lines')?.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.lshow-row');
    if (row) return chooseLine(+row.dataset.i!, e);
    const head = (e.target as HTMLElement).closest<HTMLElement>('.lshow-sechead');
    if (head) return chooseLine(sheet.sections[+head.dataset.sec!].start, e);
    // 卡片空白处（封面右侧常有空位）也要能点中整段
    const card = (e.target as HTMLElement).closest<HTMLElement>('.lshow-sec[data-sec-card]');
    if (card) chooseLine(sheet.sections[+card.dataset.secCard!].start, e);
  });
  // 右键段落：删除这一段（短页可作废后重新用圣经插入生成）
  $('lshow-lines')?.addEventListener('contextmenu', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.lshow-sec[data-sec-card]');
    if (!card || !song) return;
    if (song.order && validOrder(song, parseLyricSheet(song.text))) return $('lyric-order').click();
    const si = +card.dataset.secCard!;
    const sec = sheet.sections[si];
    if (!sec) return;
    const targetId = song.id;
    showCtxMenu(e, [
      {
        label: `删除「${sec.name || '此段'}」`,
        danger: true,
        action: async () => {
          if (!(await uiConfirm(`删除段落「${sec.name || ''}」？\n删后可用顶栏「圣经」重新插入生成`, {
            title: '删除段落', okText: '删除', danger: true,
          }))) return;
          if (song?.id !== targetId || sheet.sections[si] !== sec) return;
          active = sec.start;
          const res = deleteCurrentLyricSection();
          if (res?.ok) toast(`已删除「${res.name || '段落'}」`);
          else toast('删除失败');
        },
      },
    ]);
  });

  // 背景
  $('lshow-bg-mode')?.addEventListener('change', (e) => {
    const mode = (e.target as HTMLSelectElement).value as SongBackground['mode'];
    if (mode === 'chroma') {
      setBg({ mode: 'chroma', color: '#00b140', anim: false, dim: 0 });
    } else if (mode === 'gradient') {
      const wasChroma = song?.bg?.mode === 'chroma' && String(song?.bg?.color || '').toLowerCase() === '#00b140';
      setBg({ mode: 'gradient', anim: true, ...(wasChroma ? { color: defaultLshowBg().color } : {}) });
    } else {
      setBg({ mode });
    }
  });
  $('lshow-bg-color')?.addEventListener('input', (e) => setBg({ mode: 'gradient', color: (e.target as HTMLInputElement).value }));
  $('lshow-swatches')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('.lshow-swatch');
    if (b) setBg({ mode: 'gradient', color: b.dataset.color });
  });
  $('lshow-bg-random')?.addEventListener('click', () => {
    setBg({ mode: 'gradient', color: hslToHex(Math.random() * 360, 55 + Math.random() * 25, 48) });
  });
  $('lshow-bg-anim')?.addEventListener('change', (e) => setBg({ anim: (e.target as HTMLInputElement).checked }));
  $('lshow-bg-speed')?.addEventListener('input', (e) => setBg({ speed: +(e.target as HTMLInputElement).value }));
  $('lshow-bg-speed')?.addEventListener('change', (e) => setBg({ speed: +(e.target as HTMLInputElement).value }));
  $('lshow-bg-dim')?.addEventListener('input', (e) => setBg({ dim: +(e.target as HTMLInputElement).value }));
  $('lshow-bg-dim')?.addEventListener('change', (e) => setBg({ dim: +(e.target as HTMLInputElement).value }));
  for (const key of ['brightness','blur'] as const) {
    const input=$('lshow-'+key) as HTMLInputElement;
    input.addEventListener('input',()=>setBg({[key]:Number(input.value)}));
  }
  $('lshow-media-reset').onclick=()=>setBg({brightness:100,blur:0});
  $('lshow-bg-pick')?.addEventListener('click', async () => {
    if (!song) return toast('请先选一首歌');
    const prefer = ($('lshow-bg-mode') as HTMLSelectElement).value === 'video' ? 'video' : 'image';
    const pick = await openMediaBgPicker({
      kind: prefer,
      currentBg: song.bg || null,
      previewPayload: sheet.lines.length ? payload() : null,
    });
    if (!pick?.path) return;
    try {
      const local = await ensureLocalMedia(pick.path, pick.kind);
      setBg({ mode: pick.kind, [pick.kind]: local });
      toast('已应用背景，右侧小预览可再确认');
    } catch (err) {
      toast('应用背景失败：' + ((err as Error)?.message || err), 6000);
    }
  });
  $('lshow-bg-from-img')?.addEventListener('click', async () => {
    const img = song?.bg?.image;
    if (!img) return toast('请先选择一张背景图片');
    const c = await colorFromImage(img).catch(() => null);
    if (c) { setBg({ mode: 'gradient', color: c, anim: true }); toast('已按图片主色生成渐变'); } else toast('这张图片取不到明显的主色');
  });
  $('lshow-bg-apply-cat')?.addEventListener('click', () => {
    if (!song) return toast('请先选择一首歌');
    const cat = songCategory(song);
    const list = songs.filter((s) => songCategory(s) === cat);
    if (!list.length) return toast('当前分类下没有歌曲');
    const bg = { ...defaultLshowBg(), ...(song.bg || {}) };
    const now = Date.now();
    for (const s of list) {
      s.bg = { ...bg };
      s.updatedAt = now;
    }
    saveSongs();
    renderList();
    renderMini();
    notifyProgramSongsUpdated(list, { immediate: true });
    if (isLive()) push();
    toast(`已将当前背景同步到「${cat}」全部 ${list.length} 项及节目单`);
  });
  $('lshow-scale-apply-cat')?.addEventListener('click', () => {
    if (!song) return toast('请先选择一首歌');
    const cat = songCategory(song);
    const list = songs.filter((s) => songCategory(s) === cat);
    if (!list.length) return toast('当前分类下没有歌曲');
    const target = Math.min(2.2, Math.max(0.75, +(($('lshow-scale') as HTMLInputElement)?.value || songBaseScale(song)) || 1));
    const now = Date.now();
    for (const s of list) {
      const prev = Number(s.fontScale) > 0 ? Number(s.fontScale) : (Number(style.scale) || 1);
      s.fontScale = target;
      if (Number(s.coverScale) > 0 && prev > 0) {
        s.coverScale = Math.round(Math.min(2.4, Math.max(0.75, s.coverScale! * (target / prev))) * 100) / 100;
      }
      s.updatedAt = now;
    }
    saveSongs();
    setStyle({ scale: target });
    renderEditor();
    notifyProgramSongsUpdated(list, { immediate: true });
    toast(`已将字号 ${target.toFixed(2)}x 同步到「${cat}」全部 ${list.length} 项及节目单`);
  });

  // 显示
  $('lshow-mode')?.addEventListener('change', (e) => {
    setStyle(MODES[(e.target as HTMLInputElement).value] || MODES.line);
    const sec = secAt(active);
    if (!sec) return;
    // 一段一页：回到段首；两句两句：对齐到「段首 + 偶数行」
    if (isPage()) go(sec.start, { send: isLive() });
    else if (lyricStep() === 2) go(sec.start + Math.floor((active - sec.start) / 2) * 2, { send: isLive() });
  });
  const onScale = (e: Event) => {
    const v = +(e.target as HTMLInputElement).value;
    if ($('lshow-scale-val')) $('lshow-scale-val').textContent = `${v.toFixed(2)}x`;
    // 若当前歌带原版 PPT 字号，手动拖动字号滑块时同步更新本歌字号，确保拖动即时生效
    if (song && Number(song.fontScale) > 0) {
      const prev = Number(song.fontScale) || 1;
      touchSong((s) => {
        s.fontScale = v;
        if (Number(s.coverScale) > 0 && prev > 0) {
          s.coverScale = Math.round(Math.min(2.4, Math.max(0.75, s.coverScale! * (v / prev))) * 100) / 100;
        }
      });
    }
    setStyle({ scale: v });
  };
  $('lshow-scale')?.addEventListener('input', onScale);
  $('lshow-scale')?.addEventListener('change', onScale);
  const onValignChange = (v: string) => {
    const val = ['top', 'upper', 'center'].includes(v) ? v : 'center';
    if ($('lshow-valign')) ($('lshow-valign') as HTMLSelectElement).value = val;
    if ($('sel-lyrics-valign')) ($('sel-lyrics-valign') as HTMLSelectElement).value = val;
    setStyle({ valign: val as typeof style.valign });
  };
  const onTextFxChange = (v: string) => {
    const val = ['depth', 'stroke', 'band', 'glow'].includes(v) ? v : 'depth';
    if ($('lshow-text-fx')) ($('lshow-text-fx') as HTMLSelectElement).value = val;
    if ($('sel-lyrics-fx')) ($('sel-lyrics-fx') as HTMLSelectElement).value = val;
    setStyle({ textFx: val as typeof style.textFx });
  };
  $('lshow-valign')?.addEventListener('change', (e) => onValignChange((e.target as HTMLInputElement).value));
  $('sel-lyrics-valign')?.addEventListener('change', (e) => onValignChange((e.target as HTMLInputElement).value));
  $('lshow-text-fx')?.addEventListener('change', (e) => onTextFxChange((e.target as HTMLInputElement).value));
  $('sel-lyrics-fx')?.addEventListener('change', (e) => onTextFxChange((e.target as HTMLInputElement).value));
  const onLetter = (e: Event) => {
    const v = +(e.target as HTMLInputElement).value;
    if ($('lshow-letter-val')) $('lshow-letter-val').textContent = `${v.toFixed(2)}em`;
    setStyle({ letterSpacing: v });
  };
  const onLine = (e: Event) => {
    const v = +(e.target as HTMLInputElement).value;
    if ($('lshow-line-val')) $('lshow-line-val').textContent = v.toFixed(2);
    setStyle({ lineHeight: v });
  };
  $('lshow-letter')?.addEventListener('input', onLetter);
  $('lshow-letter')?.addEventListener('change', onLetter);
  $('lshow-line')?.addEventListener('input', onLine);
  $('lshow-line')?.addEventListener('change', onLine);
  $('lshow-anim')?.addEventListener('change', (e) => setStyle({ anim: (e.target as HTMLInputElement).value }));
  $('lshow-font')?.addEventListener('change', (e) => { setStyle({ font: (e.target as HTMLInputElement).value }); renderEditor(); });
  $('lshow-show-label')?.addEventListener('change', (e) => setStyle({ showLabel: (e.target as HTMLInputElement).checked }));
  $('lshow-show-title')?.addEventListener('change', (e) => setStyle({ showTitle: (e.target as HTMLInputElement).checked }));
  $('lshow-chroma-box')?.addEventListener('change', (e) => setStyle({ chromaBox: (e.target as HTMLInputElement).checked }));
  const onChromaBottom = (e: Event) => {
    const v = +(e.target as HTMLInputElement).value;
    if ($('lshow-chroma-bottom-val')) $('lshow-chroma-bottom-val').textContent = `${v.toFixed(1)}%`;
    setStyle({ chromaBottom: v });
  };
  if ($('lshow-chroma-bottom')) {
    const initB = Number.isFinite(+style.chromaBottom) ? +style.chromaBottom : 4.5;
    ($('lshow-chroma-bottom') as HTMLInputElement).value = String(initB);
    if ($('lshow-chroma-bottom-val')) $('lshow-chroma-bottom-val').textContent = `${initB.toFixed(1)}%`;
    $('lshow-chroma-bottom').addEventListener('input', onChromaBottom);
    $('lshow-chroma-bottom').addEventListener('change', onChromaBottom);
  }
  // 右侧歌词编辑/背景设置面板折叠（默认收起成 34px 竖条，点竖条或顶部按钮即可展开/收起）
  {
    const layout = document.querySelector<HTMLElement>('#panel-lyrics .lshow-layout');
    const toggleBtn = $('lshow-side-toggle') as HTMLButtonElement;
    const railToggleBtn = $('lshow-side-rail-toggle') as HTMLButtonElement;
    const sideEl = $('lshow-editor');
    const applyLshowSide = (collapsed: boolean) => {
      if (!layout) return;
      layout.classList.toggle('side-collapsed', !!collapsed);
      if (toggleBtn) {
        toggleBtn.textContent = collapsed ? '展开设置' : '收起设置';
        toggleBtn.classList.toggle('active', !!collapsed);
      }
      if (railToggleBtn) {
        railToggleBtn.textContent = collapsed ? '◂' : '▸';
        railToggleBtn.title = collapsed ? '展开歌词设置栏' : '收起歌词设置栏';
      }
    };
    const toggleLshowSide = () => {
      const next = !layout?.classList.contains('side-collapsed');
      applyLshowSide(next);
      lsSet('sp.ui.lshowSideCollapsed', next);
    };
    applyLshowSide(!!lsGet('sp.ui.lshowSideCollapsed', true));
    toggleBtn?.addEventListener('click', toggleLshowSide);
    railToggleBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleLshowSide();
    });
    sideEl?.addEventListener('click', () => {
      if (layout?.classList.contains('side-collapsed')) toggleLshowSide();
    });
  }
  $('lshow-text-color')?.addEventListener('input', (e) => setStyle({ textColor: (e.target as HTMLInputElement).value }));
  $('lshow-text-presets')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-tcolor]');
    if (!btn) return;
    setStyle({ textColor: btn.dataset.tcolor });
    btn.blur();
  });
  // 改完设置立即交还焦点，键盘上下继续控制歌词
  $('lshow-editor')?.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).matches('select, input[type=range], input[type=checkbox], input[type=color]')) (e.target as HTMLElement).blur();
  });

  // 输出被别的内容替换后刷新「投屏中」状态
  document.addEventListener('sp:module-change', (e) => {
    if (e.detail !== 'lyrics' && cue >= 0) setCue(-1);
    if (e.detail === 'lyrics') {
      paintLines(true);
      renderMini();
      paintAutoUi();
    }
  });

  loadSong(libSong(curId) || songs[0] || null);
  // 冷启动不要自动抢麦 / 下 ASR 模型，否则顶栏按钮会像「按不动」
  if (autoPlay && song && sheet.lines.length) {
    autoAsrMode = false;
    resetAutoClock();
    autoRaf = requestAnimationFrame(autoTick);
  }
  paintAutoUi();
}
