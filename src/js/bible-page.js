// 圣经投屏页：2048×896，远距大字 + 引用眉题；一页装不下自动分页

import {
  ensureBible, getBook, getVerses, getSecondVerses, formatRef, formatRefFull,
  getCurrentBibleVersionInfo, getSecondBibleVersionInfo,
} from './bible-data.js';
import { esc } from './util.js';

export const BIBLE_W = 1920;
export const BIBLE_H = 1080;
export const BIBLE_RATIO = `${BIBLE_W} / ${BIBLE_H}`;

/** 经文投屏预设主题（礼拜大屏高级质感，保留原有 id 兼容旧节目单） */
export const BIBLE_THEMES = {
  gradient: {
    id: 'gradient', label: '渐变', accent: '#bfdefc', fg: '#fff', muted: '#c1d1e7',
    bg: 'radial-gradient(ellipse at 12% 8%, #235873 0%, transparent 64%), linear-gradient(135deg, #152f50 12%, #172642 58%, #31294c)',
  },
  ink: {
    id: 'ink', label: '墨金',
    accent: '#e2be76', bg: '#090b10', glow: 'rgba(226, 190, 118, 0.14)', fg: '#f8f5ee', muted: '#b9ae98', light: false,
  },
  azure: {
    id: 'azure', label: '圣夜',
    accent: '#92bef0', bg: '#08111e', glow: 'rgba(92, 152, 232, 0.18)', fg: '#f0f5fc', muted: '#8ca9cb', light: false,
  },
  pine: {
    id: 'pine', label: '松影',
    accent: '#9fd1b2', bg: '#0a1410', glow: 'rgba(96, 178, 134, 0.16)', fg: '#eff7f2', muted: '#8bb39a', light: false,
  },
  dusk: {
    id: 'dusk', label: '暮紫',
    accent: '#d1b4e2', bg: '#120d1a', glow: 'rgba(176, 128, 214, 0.16)', fg: '#f6f1fa', muted: '#ac98bc', light: false,
  },
  paper: {
    id: 'paper', label: '素宣',
    accent: '#8c6b3f', bg: '#f4efe4', glow: 'rgba(255, 252, 244, 0.72)', fg: '#231d16', muted: '#756857', light: true,
  },
};

export const BIBLE_THEME_LIST = Object.values(BIBLE_THEMES);
export const DEFAULT_BIBLE_THEME = 'gradient';

export function resolveBibleTheme(themeOrItem) {
  const id = typeof themeOrItem === 'string'
    ? themeOrItem
    : (themeOrItem?.theme || '');
  const th = BIBLE_THEMES[id] || BIBLE_THEMES[DEFAULT_BIBLE_THEME];
  // 条目可单独覆盖 accent（编辑时微调）
  if (themeOrItem && typeof themeOrItem === 'object' && themeOrItem.accent) {
    return { ...th, accent: themeOrItem.accent };
  }
  return th;
}

function applyThemeToWrap(wrap, theme) {
  if (!wrap || !theme) return;
  wrap.dataset.theme = theme.id;
  wrap.classList.toggle('is-light', !!theme.light);
  wrap.style.setProperty('--bible-accent', theme.accent);
  wrap.style.setProperty('--bible-fg', theme.fg);
  wrap.style.setProperty('--bible-muted', theme.muted);
  wrap.style.setProperty('--bible-glow', theme.glow || 'rgba(226, 190, 118, 0.14)');
  wrap.style.background = theme.bg;
  wrap.style.color = theme.fg;
}

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/**
 * 大屏容量估算（与 CSS 大字号/字距匹配）：
 * 宁少勿挤——约 15 字/行 × 3 行，超出自动进下一页，避免 overflow 切字
 */
const CHARS_PER_LINE = 15;
const LINES_PER_PAGE = 3;
const CHARS_PER_PAGE = CHARS_PER_LINE * LINES_PER_PAGE;
/** 单节过长时，优先在这些标点处拆到下一页 */
const BREAK_CHARS = /[，。；、：！？…—,\.!?;:]/;

export function bibleDisplayName(item) {
  return item?.ref || item?.name || '圣经';
}

function preferBreak(text, maxLen) {
  if (text.length <= maxLen) return text.length;
  const slice = text.slice(0, maxLen);
  let best = -1;
  for (let i = slice.length - 1; i >= Math.floor(maxLen * 0.35); i--) {
    if (BREAK_CHARS.test(slice[i])) {
      best = i + 1;
      break;
    }
  }
  return best > 0 ? best : maxLen;
}

/**
 * 将经文列表按视觉容量拆成多页；超长单节也会拆开续页
 * @param {Array<{n:number,text:string}>} verses
 * @param {{ charsPerPage?: number }} [opts]
 * @returns {Array<{ from, to, lines: string[] }>}
 */
function splitVersePagesWithBudget(verses, charsPerPage = CHARS_PER_PAGE) {
  const budget = Math.max(24, charsPerPage | 0);
  const pages = [];
  let buf = [];
  let chars = 0;
  let pageFrom = null;

  const flush = () => {
    if (!buf.length) return;
    pages.push({
      from: pageFrom,
      to: buf[buf.length - 1].n,
      lines: buf.map((v) => (v.cont ? `   ${v.text}` : `${v.n}  ${v.text}`)),
    });
    buf = [];
    chars = 0;
    pageFrom = null;
  };

  for (const v of verses) {
    let rest = String(v.text || '').trim();
    if (!rest) continue;
    let firstChunk = true;

    while (rest.length) {
      // 若本页已有经文且剩余空间太窄，不要把下一节硬切出「5 因为，」这类短头，直接另起新页
      const remainRoom = budget - chars;
      if (buf.length && (remainRoom <= 6 || (firstChunk && remainRoom < 14 && rest.length > remainRoom))) {
        flush();
      }

      const room = Math.max(8, budget - chars);
      const prefixCost = firstChunk ? 3 : 0;
      const takeBudget = Math.max(8, room - prefixCost);
      // 允许本页多容纳几个收尾字，避免下一页仅剩短句尾。
      const take = rest.length <= takeBudget + 4 ? rest.length : preferBreak(rest, takeBudget);
      let chunk = rest.slice(0, take).trim();
      rest = rest.slice(take).trim();
      // 禁行首标点：若下一页开头是分号/逗号/句号/右引号等，吸收回当前页末尾
      const leadPunct = rest.match(/^[，。；、：！？…—”’》」』】）,.!?;:]+/);
      if (leadPunct && chunk) {
        chunk += leadPunct[0];
        rest = rest.slice(leadPunct[0].length).trim();
      }
      if (!chunk) break;

      if (!buf.length) pageFrom = v.n;
      buf.push({ n: v.n, text: chunk, cont: !firstChunk });
      chars += chunk.length + prefixCost;
      firstChunk = false;

      if (rest.length && chars >= budget - 4) flush();
    }
  }
  flush();
  return pages.length ? pages : [{ from: 0, to: 0, lines: [] }];
}

/** 视觉字宽估算：英文/拉丁字母约按半个汉字计，避免 ESV/KJV 切得过碎 */
function visualLen(s) {
  let w = 0;
  for (const ch of String(s || '')) {
    w += ch.charCodeAt(0) <= 0x7f ? 0.55 : 1;
  }
  return Math.ceil(w);
}

function verseCharTotal(verses) {
  return (verses || []).reduce((s, v) => s + visualLen(String(v.text || '').trim()) + 3, 0);
}

/**
 * @param {Array<{n:number,text:string}>} verses
 * @param {{ targetPages?: number }} [opts]
 *   targetPages < 推荐：每页更密；> 推荐：每页更疏（远处大字，页数变多）
 */
export function splitVersePages(verses, { targetPages } = {}) {
  const auto = splitVersePagesWithBudget(verses, CHARS_PER_PAGE);
  const total = Math.max(1, verseCharTotal(verses));
  const rawWant = Math.floor(+targetPages || 0);
  const want = rawWant > 0 ? rawWant : 0;

  // 自动模式且多页时：做均衡重分，避免最后一页只剩几个「孤字尾巴」
  if (!want || want === auto.length) {
    if (auto.length > 1) {
      const balancedBudget = Math.max(24, Math.ceil(total / auto.length) + 4);
      if (balancedBudget < CHARS_PER_PAGE) {
        const balanced = splitVersePagesWithBudget(verses, balancedBudget);
        if (balanced.length === auto.length) return balanced;
      }
    }
    return auto;
  }

  const minCpp = 18; // 再疏也不切得太碎
  const maxPages = Math.max(1, Math.ceil(total / minCpp));
  const target = Math.min(want, maxPages);

  if (target === auto.length) return auto;

  if (target < auto.length) {
    // 更密：加大每页字数
    let cpp = Math.max(CHARS_PER_PAGE, Math.ceil(total / target) + 10);
    let pages = splitVersePagesWithBudget(verses, cpp);
    let guard = 0;
    while (pages.length > target && guard++ < 8) {
      cpp = Math.ceil(cpp * (pages.length / target)) + 6;
      pages = splitVersePagesWithBudget(verses, cpp);
    }
    return pages;
  }

  // 更疏：减小每页字数，尽量凑到 target 页
  let cpp = Math.max(minCpp, Math.floor(total / target));
  let pages = splitVersePagesWithBudget(verses, cpp);
  let guard = 0;
  while (pages.length < target && cpp > minCpp && guard++ < 10) {
    cpp = Math.max(minCpp, Math.floor(cpp * (pages.length / target)) - 2);
    pages = splitVersePagesWithBudget(verses, cpp);
  }
  return pages;
}

/** 推荐页数（默认密度） */
export function recommendBiblePageCount(verses) {
  return splitVersePagesWithBudget(verses, CHARS_PER_PAGE).length;
}

/** 这段经文最多能拆几页（大字上限） */
export function maxBiblePageCount(verses) {
  const total = Math.max(1, verseCharTotal(verses));
  return Math.max(1, Math.ceil(total / 18));
}

// 经文卡按歌词的可读行宽分页，保留整词和句尾标点，每页为出处留一行。
export function lyricVersePages(verses, lineCount = 4, translation = new Map(), scale = 1) {
  const rows = [];
  const capacity = Math.max(1, Math.min(5, lineCount - 1, Math.floor(7 / scale) - 1));
  const width = Math.max(6, Math.floor((lineCount === 1 ? 12 : 17) / scale));
  function wrap(n, text) {
    let line = '';
    const tokens = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|./gu) || [];
    for (const word of tokens) {
      if (line && visualLen(line + word) > width && !/^[，。；、：！？…—”’》」』】）,.!?;:]/.test(word)) {
        // 优先在标点后断行，避免把短尾句拆到下一行。
        const cuts = [...line.matchAll(/[，。；、：！？,.!?;:]/gu)];
        const cut = (cuts.at(-1)?.index ?? -1) + 1;
        const at = visualLen(line.slice(0, cut)) >= width / 2 ? cut : line.length;
        rows.push({ n, text: line.slice(0, at).trim() });
        line = line.slice(at).trimStart();
      }
      line += word;
    }
    if (line.trim()) rows.push({ n, text: line.trim() });
  }
  for (const v of verses) {
    wrap(v.n, String(v.text || '').trim());
    if (translation.get(v.n)) wrap(v.n, translation.get(v.n).trim());
  }
  const pages = [];
  for (let start = 0; start < rows.length;) {
    const left = rows.length - start;
    const count = Math.ceil(left / Math.ceil(left / capacity));
    const page = rows.slice(start, start + count);
    pages.push({ from: page[0].n, to: page.at(-1).n, lines: page.map(r => r.text) });
    start += count;
  }
  return pages;
}

/**
 * 根据书卷/章/节范围生成节目条目（可多页）
 * @param {{ targetPages?: number }} [opts] 用户指定页数（可比推荐更少或更多）
 */
export async function buildBibleItems({
  sn, chapter, from, to, theme = DEFAULT_BIBLE_THEME, accent, targetPages, lyricLines, fontPercent, lyricScale,
} = {}) {
  await ensureBible();
  const book = getBook(sn);
  if (!book) throw new Error('未知书卷');
  const rawVerses = getVerses(sn, chapter, from, to);
  if (!rawVerses.length) throw new Error('该范围没有经文');

  const ver1 = getCurrentBibleVersionInfo();
  const ver2 = getSecondBibleVersionInfo();
  const secList = ver2 ? getSecondVerses(sn, chapter, from, to) : [];
  const secMap = new Map(secList.map((x) => [x.n, x.text]));
  const isBilingual = !!(ver2 && secMap.size);

  const th = resolveBibleTheme(theme);
  const useAccent = accent || th.accent;

  // 双语对照模式：按节配对（每页 1-2 节，上下对照显示主译本 + 副译本）；单语模式走原有字数智能分页
  let pages;
  if (lyricLines) {
    pages = lyricVersePages(rawVerses, lyricLines, secMap, lyricScale);
  } else if (fontPercent && typeof document !== 'undefined') {
    pages = measureBiblePages(rawVerses, secMap, th, fontPercent, targetPages);
  } else if (isBilingual) {
    pages = [];
    let buf = [];
    let w = 0;
    const flushBi = () => {
      if (!buf.length) return;
      const lines = [];
      for (const b of buf) {
        lines.push(`${b.n}  ${b.text}`);
        if (b.text2) lines.push(`   ${b.text2}`);
      }
      pages.push({ from: buf[0].n, to: buf[buf.length - 1].n, lines });
      buf = [];
      w = 0;
    };
    const biBudget = targetPages && targetPages > 0
      ? Math.max(36, Math.ceil(rawVerses.reduce((s, v) => s + visualLen(v.text) + visualLen(secMap.get(v.n) || ''), 0) / targetPages) + 8)
      : 54;
    for (const v of rawVerses) {
      const t2 = secMap.get(v.n) || '';
      const cost = visualLen(v.text) + visualLen(t2) + 4;
      if (buf.length && w + cost > biBudget) flushBi();
      buf.push({ n: v.n, text: v.text, text2: t2 });
      w += cost;
      if (w >= biBudget) flushBi();
    }
    flushBi();
  } else {
    // 英文/拉丁译本每字符更窄，预算自动放宽至 ~76 字符，中文仍保持 45 字
    const isMostlyAscii = rawVerses.every((v) => visualLen(v.text) < String(v.text).length * 0.72);
    const baseVerses = rawVerses;
    if (isMostlyAscii && !targetPages) {
      pages = splitVersePagesWithBudget(baseVerses, 78);
    } else {
      pages = splitVersePages(baseVerses, { targetPages });
    }
  }

  const verTag = isBilingual
    ? `${ver1?.shortLabel || ver1?.id || ''} / ${ver2?.shortLabel || ver2?.id || ''}`
    : (ver1?.shortLabel && ver1.shortLabel !== '和合本' ? ver1.shortLabel : '');
  const fullRef = formatRefFull(book, chapter, from, to);
  const shortRef = formatRef(book, chapter, from, to);

  return pages.map((pg, i) => {
    const pageRef = pages.length > 1
      ? formatRef(book, chapter, pg.from, pg.to)
      : shortRef;
    const baseFull = pages.length > 1
      ? formatRefFull(book, chapter, pg.from, pg.to)
      : fullRef;
    const pageFull = verTag ? `${baseFull} · ${verTag}` : baseFull;
    return {
      id: genId(),
      type: 'bible',
      fontPercent,
      sn: book.sn,
      bookName: book.name,
      bookShort: book.short,
      chapter: +chapter,
      verseFrom: pg.from,
      verseTo: pg.to,
      rangeFrom: +from,
      rangeTo: +to,
      ref: pageRef,
      versionLabel: verTag || '和合本',
      refFull: pageFull,
      body: pg.lines.join('\n'),
      theme: th.id,
      accent: useAccent,
      pageIndex: i + 1,
      pageTotal: pages.length,
      name: pages.length > 1 ? `${pageRef} (${i + 1}/${pages.length})` : pageRef,
      note: pages.length > 1 ? `续页 ${i + 1}/${pages.length}` : '',
      path: '',
      cueTime: '',
      cueDate: '',
    };
  });
}

export function bibleToOutputPayload(item) {
  const th = resolveBibleTheme(item);
  return {
    kind: 'bible',
    fontPercent: item.fontPercent,
    ref: item.ref || '',
    versionLabel: item.versionLabel || '和合本',
    refFull: item.refFull || item.ref || '',
    body: item.body || '',
    theme: th.id,
    accent: th.accent,
    pageIndex: item.pageIndex || 1,
    pageTotal: item.pageTotal || 1,
  };
}

/** 将经文正文渲染为结构化 HTML（独立上标节号 + 清晰正文行） */
function formatBibleBodyHtml(bodyText) {
  const rows = String(bodyText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!rows.length) return '';
  return rows.map((raw) => {
    const m = raw.match(/^\s*(\d{1,3})\s+(.+)$/);
    if (m) {
      return `<div class="out-bible-verse"><sup class="out-bible-vnum">${esc(m[1])}</sup><span class="out-bible-vtext">${esc(m[2])}</span></div>`;
    }
    return `<div class="out-bible-verse is-cont"><span class="out-bible-vtext">${esc(raw.trim())}</span></div>`;
  }).join('');
}

function applyBibleSize(body, percent) {
  body.style.fontSize = +percent ? (Math.max(60, Math.min(180, +percent)) * 0.074) + 'cqh' : '';
}

// 与大屏共用 DOM 和字体，在固定比例的画布中测量。优先保留整节，超长单节才拆句。
function measureBiblePages(verses, translation, theme, fontPercent, targetPages) {
  const stage = document.createElement('div');
  stage.style.cssText = 'position:fixed;left:-2000px;top:0;width:1280px;height:720px;container-type:size;visibility:hidden;pointer-events:none';
  document.body.append(stage);
  try {
    const wrap = renderBibleInto(stage, { theme: theme.id, fontPercent, ref: '诗篇 23:1', pageTotal: 2 });
    const body = wrap.querySelector('.out-bible-body');
    const pages = [];
    let lines = [], from, to;
    function fits(line) {
      body.innerHTML = formatBibleBodyHtml([...lines, line].join('\n'));
      const rect = body.getBoundingClientRect();
      return body.firstElementChild.getBoundingClientRect().top >= rect.top + 4 &&
        body.lastElementChild.getBoundingClientRect().bottom <= rect.bottom - 4 &&
        body.scrollWidth <= body.clientWidth + 1;
    }
    function flush() {
      if (lines.length) pages.push({ from, to, lines });
      lines = [];
    }
    function append(n, line) {
      if (!lines.length) from = n;
      to = n;
      lines.push(line);
    }
    const groups = Math.min(verses.length, targetPages || 1);
    for (const [index, v] of verses.entries()) {
      if (index && Math.floor(index * groups / verses.length) !== Math.floor((index - 1) * groups / verses.length)) flush();
      for (const [i, text] of [v.text, translation.get(v.n)].entries()) {
        let rest = String(text || '').trim();
        let prefix = i ? '   ' : v.n + '  ';
        while (rest) {
          if (fits(prefix + rest)) { append(v.n, prefix + rest); break; }
          if (lines.length) { flush(); continue; }
          let lo = 1, hi = rest.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (fits(prefix + rest.slice(0, mid))) lo = mid;
            else hi = mid - 1;
          }
          let cut = preferBreak(rest, lo);
          if (cut === lo && /[a-z]/i.test(rest[cut] || '') && rest.lastIndexOf(' ', cut) > 0)
            cut = rest.lastIndexOf(' ', cut);
          while (cut > 1 && BREAK_CHARS.test(rest[cut])) cut--;
          append(v.n, prefix + rest.slice(0, cut).trim());
          flush();
          rest = rest.slice(cut).trim();
          prefix = '   ';
        }
      }
    }
    flush();
    return pages;
  } finally { stage.remove(); }
}

function bibleDensityBucket(bodyText) {
  const clean = String(bodyText || '').replace(/\s+/g, '');
  const len = clean.length;
  if (len <= 24) return '1';
  if (len <= 44) return '2';
  if (len <= 72) return '3';
  return '4';
}

export function renderBibleInto(container, payload, opts = {}) {
  if (!container) return null;
  const p = payload || {};
  const th = resolveBibleTheme(p);
  const wrap = document.createElement('div');
  wrap.className = 'out-bible';
  applyThemeToWrap(wrap, th);
  if (p.pageTotal > 1) wrap.classList.add('is-multipage');

  wrap.innerHTML = `
    <div class="out-bible-head">
      <span class="out-bible-kicker"></span>
      <div class="out-bible-rule" aria-hidden="true"><span class="out-bible-diamond"></span></div>
    </div>
    <div class="out-bible-body"></div>
    <div class="out-bible-foot"></div>`;

  const kicker = wrap.querySelector('.out-bible-kicker');
  const body = wrap.querySelector('.out-bible-body');
  const foot = wrap.querySelector('.out-bible-foot');
  kicker.textContent = p.refFull || p.ref || '圣经 · 和合本';
  body.innerHTML = formatBibleBodyHtml(p.body || '');
  body.dataset.lines = bibleDensityBucket(p.body || '');
  applyBibleSize(body, p.fontPercent);
  foot.textContent = p.pageTotal > 1
    ? `${p.versionLabel || '和合本'} · ${p.pageIndex || 1} / ${p.pageTotal}`
    : (p.versionLabel || '和合本');

  if (opts.replace !== false) {
    container.innerHTML = '';
    container.appendChild(wrap);
  }
  return wrap;
}

/** 节目单缩略图 */
export function mountBiblePreview(el, item) {
  if (!el || !item) return false;
  const keep = [...el.querySelectorAll('.pg-corner-num, .pg-corner-tag, .pg-hover-bar, .pg-remain, .pg-cue')];
  el.innerHTML = '';
  const stage = document.createElement('div');
  stage.className = 'pg-bible-thumb';
  renderBibleInto(stage, bibleToOutputPayload(item));
  el.appendChild(stage);
  for (const node of keep) el.appendChild(node);
  return true;
}

/** 就地更新（输出差分） */
export function updateBibleDom(wrap, payload) {
  if (!wrap || !wrap.classList.contains('out-bible')) return false;
  const p = payload || {};
  applyThemeToWrap(wrap, resolveBibleTheme(p));
  wrap.classList.toggle('is-multipage', p.pageTotal > 1);
  const kicker = wrap.querySelector('.out-bible-kicker');
  const body = wrap.querySelector('.out-bible-body');
  const foot = wrap.querySelector('.out-bible-foot');
  if (kicker) kicker.textContent = p.refFull || p.ref || '圣经 · 和合本';
  if (body) {
    body.innerHTML = formatBibleBodyHtml(p.body || '');
    body.dataset.lines = bibleDensityBucket(p.body || '');
    applyBibleSize(body, p.fontPercent);
  }
  if (foot) {
    foot.textContent = p.pageTotal > 1
      ? `${p.versionLabel || '和合本'} · ${p.pageIndex || 1} / ${p.pageTotal}`
      : (p.versionLabel || '和合本');
  }
  return true;
}
