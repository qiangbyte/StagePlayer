// 全局圣经快插：顶栏「圣经」/ Ctrl+J
// 支持快捷输入 + 点选书卷/章/节；推荐页数可改成更少页

import { toast, esc } from './util.js';
import {
  ensureBible, parseReference, formatRefFull,
  verseCount, chapterCount, getBooks, getBook, getVerses,
} from './bible-data.js';
import {
  buildBibleItems, bibleToOutputPayload, recommendBiblePageCount, maxBiblePageCount,
  BIBLE_THEME_LIST, DEFAULT_BIBLE_THEME, resolveBibleTheme,
} from './bible-page.js';
import { pushToOutput, claimOutputSeq, getCurrentOutput } from './output-main.js';
import { programInsertItems } from './program.js';
import { insertBibleLyricPages, getCurrentLyricSong } from './lyrics-show.js';

function getActiveModule() {
  return document.querySelector('#nav-rail .tab.active, .tab.active')?.dataset?.module || '';
}

const $ = (id) => document.getElementById(id);

/** 仅投屏、未入节目单时的临时分页会话（←/→ 翻页） */
let session = [];
let sessionIdx = 0;

/** 点选状态 */
let pick = {
  testament: 'all', // all | ot | nt
  sn: 19, // 默认诗篇
  chapter: 30,
  from: 4,
  to: 6,
  pickingEnd: false,
};

/** 推荐页数 / 最多可拆 / 用户选择 */
let recommendedPages = 1;
let maxPages = 1;
let selectedPages = 1;
let selectedTheme = DEFAULT_BIBLE_THEME;
let lastRange = null; // { sn, chapter, from, to, book }
let lastRangeKey = '';
let previewTimer = 0;
let syncingInput = false;
let pickOpen = false;

function clearSession() {
  session = [];
  sessionIdx = 0;
}

function projectItem(item) {
  if (!item) return false;
  return pushToOutput(bibleToOutputPayload(item), claimOutputSeq()) !== false;
}

function setPreview(text) {
  const el = $('bible-quick-preview');
  if (el) el.textContent = text || '';
}

function setStatus(text, isErr = false) {
  const el = $('bible-quick-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('is-err', !!isErr);
}

function bookKindClass(kind) {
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
  syncingInput = true;
  if ($('bible-quick-input')) $('bible-quick-input').value = ref;
  syncingInput = false;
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
  const rec = Math.max(1, recommendedPages | 0);
  const hi = Math.max(rec, maxPages | 0, 1);
  // 至少给出推荐附近可选：更少（更密）或更多（大字）
  const showMax = Math.min(Math.max(hi, rec + 2, 3), 8);
  selectedPages = Math.min(Math.max(1, selectedPages | 0), showMax);
  const bits = [];
  for (let i = 1; i <= showMax; i++) {
    const isRec = i === rec;
    const on = i === selectedPages ? ' active' : '';
    const tip = isRec ? '推荐' : (i < rec ? `更密 · ${i} 页` : `更大字 · ${i} 页`);
    bits.push(`<button type="button" class="bible-page-chip${on}${isRec ? ' rec' : ''}" data-pages="${i}" title="${tip}">${i}页${isRec ? '<i>荐</i>' : ''}</button>`);
  }
  box.innerHTML = bits.join('');
}

function setPickOpen(on) {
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
  try {
    await ensureBible();
  } catch (err) {
    setStatus('圣经数据加载失败：' + err, true);
    return null;
  }
  const book = getBook(pick.sn);
  if (!book) return null;
  const max = verseCount(pick.sn, pick.chapter) || 1;
  const from = Math.min(Math.max(1, pick.from), max);
  const to = Math.min(Math.max(from, pick.to), max);
  const verses = getVerses(pick.sn, pick.chapter, from, to);
  if (!verses.length) {
    setPreview('');
    setStatus('该范围没有经文', true);
    recommendedPages = 1;
    maxPages = 1;
    selectedPages = 1;
    paintPageChips();
    return null;
  }
  recommendedPages = recommendBiblePageCount(verses);
  maxPages = maxBiblePageCount(verses);
  const rangeKey = `${pick.sn}:${pick.chapter}:${from}-${to}`;
  // 换经文时回到推荐页数；同经文改芯片时保留
  if (rangeKey !== lastRangeKey || selectedPages < 1) {
    selectedPages = recommendedPages;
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
    targetPages: selectedPages,
  });
  const th = resolveBibleTheme(selectedTheme);
  const head = formatRefFull(book, pick.chapter, from, to);
  const preview = items.map((it, i) => {
    const tag = items.length > 1 ? `【${i + 1}/${items.length}】` : '';
    return `${tag}${it.body}`;
  }).join('\n\n——\n\n');
  setPreview(`${head}\n\n${preview}`);
  const prevEl = $('bible-quick-preview');
  if (prevEl) {
    prevEl.style.background = th.bg || (th.light ? '#f6f2e8' : '#101014');
    prevEl.style.color = th.fg || (th.light ? '#241e16' : '#e2e4ec');
  }
  const tip = selectedPages === recommendedPages
    ? `推荐 ${recommendedPages} 页 · 当前 ${items.length} 页`
    : selectedPages > recommendedPages
      ? `更大字 · 当前 ${items.length} 页（推荐 ${recommendedPages}）`
      : `更密 · 当前 ${items.length} 页（推荐 ${recommendedPages}）`;
  setStatus(tip);
  return items;
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => { refreshPreview().catch(() => {}); }, 120);
}

async function applyInputText(raw) {
  const hit = parseReference(raw);
  if (!hit) return false;
  pick.sn = hit.book.sn;
  pick.chapter = hit.chapter;
  pick.from = hit.from;
  pick.to = hit.to;
  pick.pickingEnd = false;
  paintPicker();
  await refreshPreview();
  return true;
}

async function resolveItems() {
  clearTimeout(previewTimer);
  const raw = $('bible-quick-input')?.value?.trim() || '';
  if (raw) {
    try {
      await ensureBible();
      await applyInputText(raw);
    } catch { /* ignore */ }
  }
  if (!lastRange) {
    const items = await refreshPreview();
    if (!items?.length) {
      toast('请先选择或输入经文');
      return null;
    }
  }
  const r = lastRange;
  if (!r) return null;
  const items = await buildBibleItems({
    sn: r.sn,
    chapter: r.chapter,
    from: r.from,
    to: r.to,
    theme: selectedTheme,
    targetPages: selectedPages,
  });
  if (!items.length) {
    toast('该范围没有经文');
    return null;
  }
  return items;
}

async function projectNow() {
  try {
    const items = await resolveItems();
    if (!items) return;
    session = items;
    sessionIdx = 0;
    projectItem(items[0]);
    closeBibleQuick();
    toast(items.length > 1
      ? `已投屏 ${items[0].ref}（共 ${items.length} 页，←/→ 翻页）`
      : `已投屏 ${items[0].ref}`);
  } catch (err) {
    toast('投屏失败：' + err, 5000);
    setStatus(String(err?.message || err), true);
  }
}

function itemsToLyricText(items) {
  const head = items[0];
  const title = head?.refFull || head?.ref || '圣经经文';
  // 使用专属 [经文] / [经文1] 段落标记，避免被识别成「V 主歌」
  const pages = [];
  items.forEach((it, i) => {
    pages.push(items.length > 1 ? `[经文${i + 1}]` : '[经文]');
    const body = String(it.body || '').trim();
    // 段首加引用，方便辨认章节
    if (it.ref) pages.push(String(it.ref));
    pages.push(body);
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
    const res = programInsertItems(items, { play, focus });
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
async function addToLyrics() {
  try {
    const items = await resolveItems();
    if (!items) return;
    const { title, text, pagesOnly } = itemsToLyricText(items);
    const hadSong = !!getCurrentLyricSong();
    const res = insertBibleLyricPages({ title, text, pagesOnly });
    session = items;
    sessionIdx = 0;
    projectItem(items[0]);
    closeBibleQuick();
    const mod = getActiveModule();
    if (mod !== 'lyrics') {
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'lyrics' }));
    }
    if (res?.mode === 'insert' || hadSong) {
      toast(`已插入当前歌「${res?.song?.title || ''}」当前段后（${items.length} 页）。不要的段可右键删除再重新插入`);
    } else {
      toast(`已新建歌词「${res?.song?.title || title}」（${items.length} 页）`);
    }
  } catch (err) {
    toast('加入歌词失败：' + err, 5000);
  }
}

export function isBibleQuickOpen() {
  return !!$('bible-quick-modal') && !$('bible-quick-modal').classList.contains('hidden');
}

export function closeBibleQuick() {
  $('bible-quick-modal')?.classList.add('hidden');
}

export function openBibleQuick() {
  const modal = $('bible-quick-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  setPickOpen(false);
  paintThemeChips();
  setStatus('加载和合本…');
  ensureBible()
    .then(() => {
      schedulePreview();
      requestAnimationFrame(() => {
        const input = $('bible-quick-input');
        input?.focus();
        input?.select();
      });
    })
    .catch((err) => setStatus('圣经数据加载失败：' + err, true));
}

/** 临时会话翻页（未入节目单 / 或刚快投时） */
export function bibleQuickNavigate(delta) {
  if (!session.length) return false;
  if (getCurrentOutput()?.kind !== 'bible') return false;
  const next = sessionIdx + delta;
  if (next < 0 || next >= session.length) {
    if (session.length > 1) toast(next < 0 ? '已是第一页' : '已是最后一页', 1000);
    return true;
  }
  sessionIdx = next;
  projectItem(session[sessionIdx]);
  return true;
}

export function initBibleQuick() {
  $('btn-bible-quick')?.addEventListener('click', () => openBibleQuick());
  $('bible-quick-close')?.addEventListener('click', () => closeBibleQuick());
  $('bible-quick-cancel')?.addEventListener('click', () => closeBibleQuick());
  $('bible-quick-project')?.addEventListener('click', () => projectNow());
  $('bible-quick-add')?.addEventListener('click', () => addToProgram({ play: false }));
  $('bible-quick-add-lyrics')?.addEventListener('click', () => addToLyrics());
  $('bible-quick-pick-toggle')?.addEventListener('click', () => setPickOpen(!pickOpen));

  $('bible-quick-modal')?.addEventListener('click', (e) => {
    if (e.target === $('bible-quick-modal')) closeBibleQuick();
  });

  paintThemeChips();
  $('bible-quick-theme-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme]');
    if (!btn) return;
    selectedTheme = btn.dataset.theme || DEFAULT_BIBLE_THEME;
    paintThemeChips();
    schedulePreview();
  });

  $('bible-quick-page-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pages]');
    if (!btn) return;
    selectedPages = +btn.dataset.pages || recommendedPages;
    paintPageChips();
    schedulePreview();
  });

  $('bible-pick-testament')?.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-t]');
    if (!tab) return;
    pick.testament = tab.dataset.t || 'all';
    $('bible-pick-testament')?.querySelectorAll('.bible-pick-tab').forEach((el) => {
      el.classList.toggle('active', el.dataset.t === pick.testament);
    });
    paintBooks();
  });

  $('bible-pick-books')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sn]');
    if (!btn) return;
    pick.sn = +btn.dataset.sn;
    pick.chapter = 1;
    pick.from = 1;
    pick.to = 1;
    pick.pickingEnd = false;
    paintPicker();
    schedulePreview();
  });

  $('bible-pick-chapters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ch]');
    if (!btn) return;
    pick.chapter = +btn.dataset.ch;
    pick.from = 1;
    pick.to = 1;
    pick.pickingEnd = false;
    paintChapters();
    paintVerses();
    syncInputFromPick();
    schedulePreview();
  });

  $('bible-pick-verse-nums')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-vs]');
    if (!btn) return;
    const vs = +btn.dataset.vs;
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
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeBibleQuick();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) addToProgram({ play: false });
      else if (e.altKey) addToLyrics();
      else projectNow();
    }
  });

  $('bible-quick-input')?.addEventListener('input', () => {
    if (syncingInput) return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const raw = $('bible-quick-input')?.value?.trim() || '';
      if (!raw) {
        setPreview('');
        setStatus('点选书卷，或输入引用');
        return;
      }
      try {
        await ensureBible();
        const ok = await applyInputText(raw);
        if (!ok) setStatus('尚未识别，可继续输入或改点选…');
      } catch { /* ignore */ }
    }, 280);
  });
}
