import type {Frame} from './stage.js';
import type {Book} from './bible-data.js';

type Items = Awaited<ReturnType<typeof buildBibleItems>>;
type Accepted = NonNullable<Parameters<typeof pushToOutput>[2]>;
interface Controls {
  'bible-quick-input': HTMLInputElement;
  'bible-quick-ver': HTMLSelectElement;
  'bible-quick-ver2': HTMLSelectElement;
  'reading-size': HTMLInputElement;
  'reading-prev': HTMLButtonElement;
  'reading-next': HTMLButtonElement;
  'reading-minus': HTMLButtonElement;
  'reading-plus': HTMLButtonElement;
  'bible-quick-preview': HTMLElement & {_lshowRO?: ResizeObserver};
}

// 全局圣经快插：顶栏「圣经」/ Ctrl+J
// 支持快捷输入 + 点选书卷/章/节；按投屏字号实测分页

import { toast, esc } from './util.js';
import {
  ensureBible, parseReference, formatRefFull,
  verseCount, chapterCount, getBooks, getBook, getVerses,
  listBibleVersions, setBibleVersion, setSecondBibleVersion,
  getCurrentBibleVersionId, getSecondBibleVersionId, getCurrentBibleVersionInfo,
  importBibleDbFiles,
} from './bible-data.js';
import {
  buildBibleItems, bibleToOutputPayload,
  BIBLE_THEME_LIST, DEFAULT_BIBLE_THEME, renderBibleInto,
} from './bible-page.js';
import { pushToOutput, outputConfirmation, claimOutputSeq, isCurrentOutput, getCurrentOutput } from './output-main.js';
import { programInsertItems } from './program.js';
import { renderLyricShowInto, defaultLshowBg, parseLyricSheet } from './lyrics-show-render.js';
import { readingPageLines } from './lyrics-layout.js';
import { readingStyle, insertBibleLyricPages, getCurrentLyricSong } from './lyrics-show.js';

function getActiveModule() {
  return document.querySelector<HTMLElement>('#nav-rail .tab.active, .tab.active')?.dataset?.module || '';
}

const $ = <K extends string>(id: K) =>
  document.getElementById(id) as K extends keyof Controls ? Controls[K] : HTMLElement;

/** 仅投屏、未入节目单时的临时分页会话（←/→ 翻页） */
let session: Items = [];
let sessionIdx = 0;
let pendingPage: {index: number | null} | null = null;
let returnDoc: Frame | null = null;
let sessionOutput: Frame | null = null;
let lyricMode = false;
let inserting = false;

function lyricRows() {
  const cur = getCurrentLyricSong();
  return readingPageLines(cur) || (cur?.bg?.mode === 'chroma' ? 2 : 4);
}

/** 点选状态 */
let pick = {
  testament: 'all', // all | ot | nt
  sn: 19, // 默认诗篇
  chapter: 30,
  from: 4,
  to: 6,
  pickingEnd: false,
};

/** 按节拆分的页数上限和用户选择 */
let maxPages = 1;
let selectedPages = 1;
let selectedTheme = DEFAULT_BIBLE_THEME;
let lastRange: {sn: number; chapter: number; from: number; to: number; book: Book} | null = null; // { sn, chapter, from, to, book }
let lastRangeKey = '';
let previewTimer = 0;
let inputPending = false;
let pickOpen = false;

function clearSession() {
  session = [];
  sessionIdx = 0;
  pendingPage = null;
  returnDoc = sessionOutput = null;
}

// 连翻按已请求的页码计算，失败后从最后确认的页码继续。
function sendPage(output: Frame, index: number | null, accepted: Accepted) {
  const seq = claimOutputSeq();
  const request = {index};
  pendingPage = request;
  pushToOutput(output, seq, state => {
    if (pendingPage === request) pendingPage = null;
    accepted(state);
  });
  outputConfirmation(seq)?.then(ok => {
    if (!ok && pendingPage === request) pendingPage = null;
  });
}

let previewItems: Items = [];
let previewIndex = 0;
let previewRevision = 0;
let fontPercent = 100;
let manualPages = false;

function setPreview(items: Items | null | '', index = 0) {
  const nav = $('reading-pages');
  if (items !== previewItems) {
    nav.innerHTML = (items || []).map((it, i) =>
      '<button type="button" data-index="' + i + '"><b>' + String(i + 1).padStart(2,'0') +
      '</b>' + esc(it.ref) + '<span>' + esc(it.body.replace(/\s+/g,' ')) + '</span></button>'
    ).join('');
  }
  previewItems = items || [];
  previewIndex = Math.max(0, Math.min(index, previewItems.length - 1));
  nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const current = nav.children[previewIndex];
  current?.setAttribute('aria-current','page');
  if (current && nav.scrollHeight > nav.clientHeight) current.scrollIntoView({ block: 'nearest' });
  const stage = $('bible-quick-preview');
  stage._lshowRO?.disconnect();
  stage.replaceChildren();
  $('reading-position').textContent = previewItems.length ? (previewIndex + 1) + ' / ' + previewItems.length : '—';
  $('reading-prev').disabled = !previewIndex;
  $('reading-next').disabled = previewIndex + 1 >= previewItems.length;
  const item = previewItems[previewIndex];
  if (!item) return;
  if (!lyricMode) {
    renderBibleInto(stage, bibleToOutputPayload(item));
    return;
  }
  const song = getCurrentLyricSong();
  const sheet = parseLyricSheet(itemsToLyricText(previewItems).pagesOnly);
  renderLyricShowInto(stage, {
    ...sheet, title: song?.title || '', active: sheet.sections[previewIndex]?.start || 0,
    view: 'page', style: { ...readingStyle(fontPercent), anim: 'none', showJianpu: false },
    bg: { ...defaultLshowBg(), ...song?.bg },
  }, { videoPoster: true });
}

function setExpanded(on: boolean) {
  $('bible-quick-modal').querySelector('.bible-quick-card')!.classList.toggle('is-expanded', on);
  $('reading-expand').textContent = on ? '缩小查看' : '放大查看';
  $('reading-expand').setAttribute('aria-pressed', String(on));
}

function updateSize(value: number | string) {
  const slider = $('reading-size');
  (slider as {value: string | number}).value = value;
  fontPercent = +slider.value;
  $('reading-reset').textContent = fontPercent + '%';
  $('reading-minus').disabled = fontPercent <= +slider.min;
  $('reading-plus').disabled = fontPercent >= +slider.max;
}

function layoutOptions(asLyrics: boolean) {
  return asLyrics ? { lyricLines: lyricRows(), lyricScale: readingStyle(fontPercent).scale }
    : { readingLayout: $('reading-layout').querySelector<HTMLElement>('.active')!.dataset.layout as 'verse' | 'passage',
      targetPages: manualPages ? selectedPages : undefined, fontPercent };
}

function setStatus(text: string, isErr = false) {
  const el = $('bible-quick-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-err', !!isErr);
}

function bookKindClass(kind: number) {
  const k = +kind || 0;
  if (k <= 1) return 'k-law';
  if (k === 2) return 'k-hist';
  if (k === 3) return 'k-wis';
  if (k === 4 || k === 5) return 'k-proph';
  if (k === 6) return 'k-gospel';
  if (k === 7) return 'k-hist';
  if (k === 8) return 'k-epistle';
  return 'k-other';
}

function syncInputFromPick() {
  const book = getBook(pick.sn);
  if (!book) return;
  const ref = pick.from === pick.to
    ? `${book.name} ${pick.chapter}:${pick.from}`
    : `${book.name} ${pick.chapter}:${pick.from}-${pick.to}`;
  inputPending = false;
  if ($('bible-quick-input')) $('bible-quick-input').value = ref;
  const nameEl = $('bible-pick-book-name');
  if (nameEl) nameEl.textContent = book.short || book.name;
  const rangeEl = $('bible-pick-range-label');
  if (rangeEl) {
    rangeEl.textContent = pick.from === pick.to
      ? `已选 ${pick.chapter}:${pick.from}`
      : `已选 ${pick.chapter}:${pick.from}–${pick.to}`;
  }
}

function paintThemeChips() {
  const box = $('bible-quick-theme-chips');
  if (!box) return;
  if (!BIBLE_THEME_LIST.some((t) => t.id === selectedTheme)) {
    selectedTheme = DEFAULT_BIBLE_THEME;
  }
  box.innerHTML = BIBLE_THEME_LIST.map((t) => {
    const on = t.id === selectedTheme ? ' active' : '';
    return `<button type="button" class="bible-theme-chip${on}" data-theme="${esc(t.id)}" title="${esc(t.label)}">
      <span class="bible-theme-swatch" style="background:${esc(t.bg)};box-shadow:inset 0 0 0 1px ${esc(t.accent)}66"></span>
      ${esc(t.label)}
    </button>`;
  }).join('');
}

function paintPageChips() {
  const box = $('bible-quick-page-chips');
  if (!box) return;
  const showMax = Math.min(maxPages, 8);
  selectedPages = Math.max(1, selectedPages | 0);
  const bits = ['<button type="button" class="bible-page-chip' + (!manualPages ? ' active' : '') + '" data-pages="0">自动</button>'];
  for (let i = 1; i <= showMax; i++) {
    const on = manualPages && i === selectedPages ? ' active' : '';
    const tip = '按节分成 ' + i + ' 页，放不下自动续页';
    bits.push(`<button type="button" class="bible-page-chip${on}" data-pages="${i}" title="${tip}">${i}页</button>`);
  }
  box.innerHTML = bits.join('');
}

function setPickOpen(on: boolean) {
  pickOpen = !!on;
  $('bible-pick-panel')?.classList.toggle('hidden', !pickOpen);
  $('bible-quick-modal')?.querySelector('.bible-quick-card')?.classList.toggle('is-simple', !pickOpen);
  $('bible-quick-modal')?.querySelector('.bible-quick-card')?.classList.toggle('is-pick', pickOpen);
  const btn = $('bible-quick-pick-toggle');
  if (btn) {
    btn.textContent = pickOpen ? '收起书卷' : '选书卷';
    btn.title = pickOpen ? '收起新约/旧约点选' : '展开新约/旧约 · 章 · 节';
  }
  if (pickOpen) paintPicker();
}

function paintBooks() {
  const box = $('bible-pick-books');
  if (!box) return;
  const books = getBooks().filter((b) => {
    if (pick.testament === 'ot') return !b.nt;
    if (pick.testament === 'nt') return !!b.nt;
    return true;
  });
  box.innerHTML = books.map((b) => `
    <button type="button" class="bible-book-btn ${bookKindClass(b.kind)}${b.sn === pick.sn ? ' active' : ''}"
      data-sn="${b.sn}" title="${esc(b.name)}">${esc(b.short || b.name)}</button>`).join('');
}

function paintChapters() {
  const box = $('bible-pick-chapters');
  if (!box) return;
  const n = chapterCount(pick.sn) || 1;
  if (pick.chapter > n) pick.chapter = n;
  box.innerHTML = Array.from({ length: n }, (_, i) => {
    const ch = i + 1;
    return `<button type="button" class="bible-num-btn${ch === pick.chapter ? ' active' : ''}" data-ch="${ch}">${ch}</button>`;
  }).join('');
}

function paintVerses() {
  const box = $('bible-pick-verse-nums');
  if (!box) return;
  const n = verseCount(pick.sn, pick.chapter) || 1;
  pick.from = Math.min(Math.max(1, pick.from), n);
  pick.to = Math.min(Math.max(pick.from, pick.to), n);
  box.innerHTML = Array.from({ length: n }, (_, i) => {
    const vs = i + 1;
    const inRange = vs >= pick.from && vs <= pick.to;
    const edge = vs === pick.from || vs === pick.to;
    return `<button type="button" class="bible-num-btn${inRange ? ' in-range' : ''}${edge ? ' active' : ''}" data-vs="${vs}">${vs}</button>`;
  }).join('');
}

function paintPicker() {
  paintBooks();
  paintChapters();
  paintVerses();
  syncInputFromPick();
}

async function refreshPreview() {
  const revision = ++previewRevision;
  try {
    await ensureBible();
  } catch (err) {
    setStatus('圣经数据加载失败：' + err, true);
    return null;
  }
  if (revision !== previewRevision) return null;
  const book = getBook(pick.sn);
  if (!book) return null;
  lastRange = null;
  const max = verseCount(pick.sn, pick.chapter) || 1;
  const from = Math.min(Math.max(1, pick.from), max);
  const to = Math.min(Math.max(from, pick.to), max);
  const verses = getVerses(pick.sn, pick.chapter, from, to);
  if (!verses.length) {
    setPreview('');
    setStatus('该范围没有经文', true);
    maxPages = 1;
    selectedPages = 1;
    paintPageChips();
    return null;
  }
  maxPages = verses.length;
  const rangeKey = `${pick.sn}:${pick.chapter}:${from}-${to}`;
  // 换经文时回到推荐页数；同经文改芯片时保留
  if (rangeKey !== lastRangeKey || selectedPages < 1) {
    previewIndex = 0;
    manualPages = false;
    selectedPages = 1;
  }
  lastRangeKey = rangeKey;
  paintPageChips();

  lastRange = { sn: pick.sn, chapter: pick.chapter, from, to, book };
  const items = await buildBibleItems({
    sn: pick.sn,
    chapter: pick.chapter,
    from,
    to,
    theme: selectedTheme,
    ...layoutOptions(lyricMode),
  });
  if (revision !== previewRevision || !isBibleQuickOpen()) return null;
  setPreview(items, previewIndex);
  setStatus('共 ' + items.length + ' 页 · ' + (lyricMode ? '沿用歌词样式' : '字号超出自动续页'));
  return items;
}

function schedulePreview() {
  clearTimeout(previewTimer);
  const revision = ++previewRevision;
  previewTimer = setTimeout(async () => {
    try {
      if (!inputPending) return await refreshPreview();
      await ensureBible();
      if (revision !== previewRevision) return;
      const raw = $('bible-quick-input').value.trim();
      if (!await applyInputText(raw)) {
        setPreview(null);
        setStatus('请检查书卷、章和节数，或改用点选', true);
      }
    } catch (err) { setStatus('预览失败：' + err, true); }
  }, inputPending ? 250 : 100);
}

async function applyInputText(raw: string) {
  const hit = parseReference(raw);
  if (!hit || hit.to < hit.from || hit.to > verseCount(hit.book.sn, hit.chapter)) return false;
  pick.sn = hit.book.sn;
  pick.chapter = hit.chapter;
  pick.from = hit.from;
  pick.to = hit.to;
  pick.pickingEnd = false;
  paintPicker();
  return refreshPreview();
}

async function resolveItems(forLyrics = false) {
  clearTimeout(previewTimer);
  const raw = $('bible-quick-input')?.value?.trim() || '';
  await ensureBible();
  const preview = raw && await applyInputText(raw);
  if (!preview) {
    setStatus('请输入有效的经文出处，或点选书卷和节数', true);
    return null;
  }
  const r = lastRange;
  if (!r) return null;
  const items = forLyrics === lyricMode ? preview : await buildBibleItems({ ...r, theme: selectedTheme, ...layoutOptions(forLyrics) });
  if (!items.length) {
    toast('该范围没有经文');
    return null;
  }
  return items;
}

async function projectNow() {
  if (pendingPage) return;
  try {
    const items = await resolveItems();
    if (!items) return;
    const out = getCurrentOutput();
    const doc = ['ppt','pdf'].includes(out?.kind) ? out : isCurrentOutput(sessionOutput!) ? returnDoc : null;
    const output = bibleToOutputPayload(items[0]);
    const revision = previewRevision;
    sendPage(output, 0, state => {
      returnDoc = doc;
      session = items;
      sessionIdx = 0;
      sessionOutput = output;
      document.dispatchEvent(new CustomEvent('sp:temporary-reading'));
      if (revision === previewRevision) closeBibleQuick();
      const hint = returnDoc ? ' · 翻过末页返回原文稿' : '';
      toast((state.pending ? '预监待切出 ' : '已送至直播总线 ') + items[0].ref + ' · 共 ' + items.length + ' 页' + hint);
    });
  } catch (err) {
    toast('投屏失败：' + err, 5000);
    setStatus(String((err as Error)?.message || err), true);
  }
}

function itemsToLyricText(items: Items) {
  const head = items[0];
  const title = lastRange ? formatRefFull(lastRange.book, lastRange.chapter, lastRange.from, lastRange.to) : head.ref;
  // 使用专属 [经文] / [经文1] 段落标记，避免被识别成「V 主歌」
  const pages: string[] = [];
  items.forEach((it, i) => {
    pages.push(items.length > 1 ? `[经文${i + 1}]` : '[经文]');
    if (fontPercent !== 100) pages[pages.length - 1] += ' @' + fontPercent + '%';
    const body = String(it.body || '').trim();
    // 段首加引用，方便辨认章节
    if (lyricRows() === 1) pages.push(it.ref + '  ' + body);
    else pages.push(it.ref, body);
    pages.push('');
  });
  const pagesOnly = pages.join('\n').trim() + '\n';
  const text = [`[封面]`, title, '', pagesOnly].join('\n');
  return { title, text, pagesOnly };
}

/** 加入节目单：任意模块可用；仅在节目单页才强制跳转过去 */
async function addToProgram({ play = false } = {}) {
  try {
    const items = await resolveItems();
    if (!items) return;
    const mod = getActiveModule?.() || '';
    const focus = play || mod === 'program';
    const res: ReturnType<typeof programInsertItems> & {inMemory?: boolean} = programInsertItems(items, { play, focus });
    if (res?.inMemory) {
      closeBibleQuick();
      toast('已加入内存，尚未保存，未自动播放。请释放存储空间后重试保存。', 7000);
      return;
    }
    if (!res?.ok) {
      toast(res?.reason === 'no-event' ? '请先在节目单新建一场演出' : '加入节目单失败');
      return;
    }
    if (play) {
      clearSession();
    }
    closeBibleQuick();
    const where = res.eventName ? `「${res.eventName}」` : '节目单';
    if (play) {
      toast(`已加入${where}并走台：${items[0]?.refFull || items[0]?.ref}（${items.length} 页）`);
    } else if (focus) {
      toast(`已加入${where}第 ${res.index || '?'} 条起，共 ${items.length} 页`);
    } else {
      toast(`已加入${where}（第 ${res.index || '?'} 条起，共 ${items.length} 页）。当前页可继续播，需要时切到节目单查看`);
    }
  } catch (err) {
    toast('加入失败：' + err, 5000);
  }
}

/** 加入歌词：有当前歌就插到当前段后；没有才新建「圣经」歌 */
async function addToLyrics(project = true) {
  if (inserting) return;
  inserting = true;
  try {
    const items = await resolveItems(true);
    if (!items) return;
    const res = insertBibleLyricPages({ ...itemsToLyricText(items), project });
    if (project) clearSession();
    closeBibleQuick();
    if (getActiveModule() !== 'lyrics') {
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'lyrics' }));
    }
    toast('已加入「' + res.song.title + '」· 经文 ' + items.length + ' 页' + (project ? ' · 已投屏' : ' · 未切换画面'));
  } catch (err) {
    setStatus('加入歌词失败 · ' + ((err as Error).message || err), true);
  } finally {
    inserting = false;
  }
}

export function isBibleQuickOpen() {
  return !!$('bible-quick-modal') && !$('bible-quick-modal').classList.contains('hidden');
}

export function closeBibleQuick() {
  clearTimeout(previewTimer);
  previewRevision++;
  setPreview(null);
  $('bible-quick-modal')?.classList.add('hidden');
}

async function fillVersionSelects({ refresh = false } = {}) {
  const list = await listBibleVersions({ refresh });
  const sel1 = $('bible-quick-ver');
  const sel2 = $('bible-quick-ver2');
  const cur1 = getCurrentBibleVersionId();
  const cur2 = getSecondBibleVersionId();
  if (sel1) {
    sel1.innerHTML = list.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
    if (list.some((v) => v.id === cur1)) sel1.value = cur1;
  }
  if (sel2) {
    sel2.innerHTML = '<option value="">无对照</option>'
      + list.map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
    sel2.value = cur2 && list.some((v) => v.id === cur2) ? cur2 : '';
  }
}

export function openBibleQuick(forLyrics = false) {
  const modal = $('bible-quick-modal');
  if (!modal) return;
  clearTimeout(previewTimer);
  inputPending = false;
  const opening = ++previewRevision;
  lyricMode = forLyrics;
  setExpanded(false);
  updateSize(100);
  setPreview(null);
  modal.classList.toggle('for-lyrics', lyricMode);
  selectedTheme = DEFAULT_BIBLE_THEME;
  lastRangeKey = '';
  const cur = getCurrentLyricSong();
  modal.querySelector('.sp-modal-title')!.textContent = lyricMode
    ? cur ? '插入经文 · ' + cur.title + ' · 当前段后' : '经文生成歌词'
    : '插入圣经经文';
  modal.classList.remove('hidden');
  setPickOpen(false);
  paintThemeChips();
  setStatus('加载圣经译本…');
  ensureBible()
    .then(async () => {
      await fillVersionSelects();
      // 首次加载期间可能已输入新出处或关闭弹窗，不能再用默认选区覆盖输入。
      if (opening !== previewRevision) return;
      paintPicker();
      schedulePreview();
      const scheduled = previewRevision;
      requestAnimationFrame(() => {
        if (scheduled !== previewRevision) return;
        const input = $('bible-quick-input');
        input?.focus();
        input?.select();
      });
    })
    .catch((err) => {
      if (opening === previewRevision) setStatus('圣经数据加载失败：' + err, true);
    });
}

/** 临时会话翻页（未入节目单 / 或刚快投时） */
export function bibleQuickNavigate(delta: number) {
  if (!session.length) return false;
  if (!isCurrentOutput(sessionOutput!)) { clearSession(); return false; }
  if (pendingPage?.index === null) return true;
  const next = (pendingPage?.index ?? sessionIdx) + delta;
  if (next < 0 || next >= session.length) {
    if (returnDoc) {
      const doc = returnDoc;
      sendPage(doc, null, () => {
        clearSession();
        toast('已返回原文稿页', 1400);
      });
      return true;
    }
    if (session.length > 1) toast(next < 0 ? '已是第一页' : '已是最后一页', 1000);
    return true;
  }
  const output = bibleToOutputPayload(session[next]);
  sendPage(output, next, () => {
    sessionIdx = next;
    sessionOutput = output;
  });
  return true;
}

export function initBibleQuick() {
  $('reading-layout').onclick = e => {
    const selected = (e.target as Element).closest<HTMLElement>('[data-layout]');
    if (!selected) return;
    for (const btn of $('reading-layout').querySelectorAll('button')) {
      btn.classList.toggle('active', btn === selected);
      btn.setAttribute('aria-pressed', String(btn === selected));
    }
    previewIndex = 0;
    schedulePreview();
  };
  $('reading-pages').onclick = e => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-index]');
    if (btn) setPreview(previewItems, +btn.dataset.index!);
  };
  $('reading-prev').onclick = () => setPreview(previewItems, previewIndex - 1);
  $('reading-next').onclick = () => setPreview(previewItems, previewIndex + 1);
  $('reading-expand').onclick = () => setExpanded($('reading-expand').getAttribute('aria-pressed') !== 'true');
  function resize(value: number | string) {
    updateSize(value);
    schedulePreview();
  }
  $('reading-size').oninput = e => resize((e.target as HTMLInputElement).value);
  $('reading-minus').onclick = () => resize(fontPercent - 5);
  $('reading-plus').onclick = () => resize(fontPercent + 5);
  $('reading-reset').onclick = () => resize(100);
  $('lyric-bible').onclick = () => openBibleQuick(true);
  $('bible-lyrics-only').onclick = () => addToLyrics(false);
  $('bible-lyrics-live').onclick = () => addToLyrics(true);
  for (const mod of ['ppt','pdf']) {
    $(mod + '-bible').onclick = () => openBibleQuick();
    for (const dir of ['prev','next']) {
      $(mod + '-' + dir).addEventListener('click', e => {
        if (bibleQuickNavigate(dir === 'prev' ? -1 : 1)) e.stopImmediatePropagation();
      }, true);
    }
  }
  $('btn-bible-quick')?.addEventListener('click', () => openBibleQuick());
  $('bible-quick-close')?.addEventListener('click', () => closeBibleQuick());
  $('bible-quick-cancel')?.addEventListener('click', () => closeBibleQuick());
  $('bible-quick-project')?.addEventListener('click', () => projectNow());
  $('bible-quick-add')?.addEventListener('click', () => addToProgram({ play: false }));
  $('bible-quick-add-lyrics')?.addEventListener('click', () => addToLyrics());
  $('bible-quick-pick-toggle')?.addEventListener('click', () => setPickOpen(!pickOpen));

  $('bible-quick-ver')?.addEventListener('change', async (e) => {
    const id = (e.target as HTMLSelectElement).value;
    setStatus('切换译本中…');
    try {
      await setBibleVersion(id);
      lastRangeKey = '';
      paintPicker();
      await fillVersionSelects();
      await refreshPreview();
      const info = getCurrentBibleVersionInfo();
      toast(`已切换圣经译本：${info?.name || id}`, 2200);
    } catch (err) {
      setStatus('切换译本失败：' + err, true);
    }
  });

  $('bible-quick-ver2')?.addEventListener('change', async (e) => {
    const id = (e.target as HTMLSelectElement).value;
    try {
      await setSecondBibleVersion(id);
      lastRangeKey = '';
      await refreshPreview();
      toast(id ? '已开启双语对照投屏' : '已关闭对照译本', 2000);
    } catch (err) {
      setStatus('切换对照译本失败：' + err, true);
    }
  });

  $('bible-quick-import-db')?.addEventListener('click', async () => {
    try {
      const n = await importBibleDbFiles();
      if (n > 0) {
        await fillVersionSelects({ refresh: true });
        toast(`已导入 ${n} 个圣经译本 .db`, 3000);
      }
    } catch (err) {
      toast('导入失败：' + ((err as Error)?.message || err), 5000);
    }
  });

  document.addEventListener('sp:bible-version-changed', () => {
    if (isBibleQuickOpen()) {
      fillVersionSelects().then(() => {
        paintPicker();
        schedulePreview();
      }).catch(() => {});
    }
  });

  $('bible-quick-modal')?.addEventListener('click', (e) => {
    if (e.target === $('bible-quick-modal')) closeBibleQuick();
  });

  paintThemeChips();
  $('bible-quick-theme-chips')?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-theme]');
    if (!btn) return;
    selectedTheme = btn.dataset.theme || DEFAULT_BIBLE_THEME;
    paintThemeChips();
    schedulePreview();
  });

  $('bible-quick-page-chips')?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-pages]');
    if (!btn) return;
    manualPages = !!+btn.dataset.pages!;
    selectedPages = +btn.dataset.pages! || 1;
    paintPageChips();
    schedulePreview();
  });

  $('bible-pick-testament')?.addEventListener('click', (e) => {
    const tab = (e.target as Element).closest<HTMLElement>('[data-t]');
    if (!tab) return;
    pick.testament = tab.dataset.t || 'all';
    $('bible-pick-testament')?.querySelectorAll<HTMLElement>('.bible-pick-tab').forEach((el) => {
      el.classList.toggle('active', el.dataset.t === pick.testament);
    });
    paintBooks();
  });

  $('bible-pick-books')?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-sn]');
    if (!btn) return;
    pick.sn = +btn.dataset.sn!;
    pick.chapter = 1;
    pick.from = 1;
    pick.to = 1;
    pick.pickingEnd = false;
    paintPicker();
    schedulePreview();
  });

  $('bible-pick-chapters')?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-ch]');
    if (!btn) return;
    pick.chapter = +btn.dataset.ch!;
    pick.from = 1;
    pick.to = 1;
    pick.pickingEnd = false;
    paintChapters();
    paintVerses();
    syncInputFromPick();
    schedulePreview();
  });

  $('bible-pick-verse-nums')?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-vs]');
    if (!btn) return;
    const vs = +btn.dataset.vs!;
    if (!pick.pickingEnd || vs < pick.from) {
      pick.from = vs;
      pick.to = vs;
      pick.pickingEnd = true;
    } else {
      pick.to = vs;
      pick.pickingEnd = false;
    }
    paintVerses();
    syncInputFromPick();
    schedulePreview();
  });

  $('bible-quick-input')?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeBibleQuick();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (lyricMode) addToLyrics(!e.ctrlKey && !e.metaKey);
      else if (e.ctrlKey || e.metaKey) addToProgram({ play: false });
      else if (e.altKey) addToLyrics();
      else projectNow();
    }
  });

  $('bible-quick-input')?.addEventListener('input', () => {
    inputPending = true;
    schedulePreview();
  });
}
