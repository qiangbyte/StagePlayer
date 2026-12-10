// 歌词库 · 现场敬拜 PPT 解析
// 注意：这是「歌词模块」路径 —— 拆成可改的歌曲 / 经文条目，不是 PPT 模块的按页播放。
// PPT 模块导入文稿仍然走 ppt.js，一页一页投屏，互不影响。
//
// 歌词导入约定：
//   · 一份 PPT → 一个分类（用文件名）
//   · 歌名页后每一页 = 一段翻页（[V1][V2]…）
//   · 经文页（书卷引用 / 带节号）单独收成「经文」条目，同样按页可翻
//   · 背景可改

import { invoke, fileName } from './util.js';
import { buildCoverPage, defaultLshowBg } from './lyrics-show-render.js';

const ARTIST_RE = /所属歌手|演唱者?|原唱|歌手\s*[：:]|^Artist\s*[：:]/i;
const ARTIST_LABEL_ONLY = /^(所属歌手|演唱者?|原唱|歌手)\s*[：:]?\s*$/i;
const CREDIT_SPLIT = /^(所属歌手|演唱者?|原唱|歌手|作词|作曲)\s*[：:]\s*(.*)$/i;

/** 常见书卷名/简称（不依赖异步加载圣经 JSON） */
const BIBLE_BOOKS = [
  '创世记', '出埃及记', '利未记', '民数记', '申命记', '约书亚记', '士师记', '路得记',
  '撒母耳记上', '撒母耳记下', '列王纪上', '列王纪下', '历代志上', '历代志下',
  '以斯拉记', '尼希米记', '以斯帖记', '约伯记', '诗篇', '箴言', '传道书', '雅歌',
  '以赛亚书', '耶利米书', '耶利米哀歌', '以西结书', '但以理书',
  '何西阿书', '约珥书', '阿摩司书', '俄巴底亚书', '约拿书', '弥迦书', '那鸿书',
  '哈巴谷书', '西番雅书', '哈该书', '撒迦利亚书', '玛拉基书',
  '马太福音', '马可福音', '路加福音', '约翰福音', '使徒行传', '罗马书',
  '哥林多前书', '哥林多后书', '加拉太书', '以弗所书', '腓立比书', '歌罗西书',
  '帖撒罗尼迦前书', '帖撒罗尼迦后书', '提摩太前书', '提摩太后书', '提多书', '腓利门书',
  '希伯来书', '雅各书', '彼得前书', '彼得后书', '约翰一书', '约翰壹书', '约翰二书', '约翰贰书',
  '约翰三书', '约翰叁书', '犹大书', '启示录',
  '创', '出', '利', '民', '申', '书', '士', '得', '撒上', '撒下', '王上', '王下',
  '代上', '代下', '拉', '尼', '斯', '伯', '诗', '箴', '传', '歌', '赛', '耶', '哀', '结', '但',
  '何', '珥', '摩', '俄', '拿', '弥', '鸿', '哈', '番', '该', '亚', '玛',
  '太', '可', '路', '约', '徒', '罗', '林前', '林后', '加', '弗', '腓', '西',
  '帖前', '帖后', '提前', '提后', '多', '门', '来', '雅', '彼前', '彼后',
  '约一', '约壹', '约二', '约贰', '约三', '约叁', '犹', '启',
];
const BIBLE_BOOK_ALT = BIBLE_BOOKS.slice().sort((a, b) => b.length - a.length).join('|');
const BIBLE_REF_RE = new RegExp(`(?:^|[\\s　])(?:${BIBLE_BOOK_ALT})\\s*\\d+\\s*[:：]\\s*\\d+`, 'i');
const BIBLE_HEAD_RE = new RegExp(`^(?:${BIBLE_BOOK_ALT})\\s*\\d+(?:\\s*[:：]\\s*\\d+(?:\\s*[-–—~～]\\s*\\d+)?)?\\s*$`);
const BIBLE_MARK_RE = /^(经文|圣经|金句|和合本|经文分享|读经)\s*[:：]?$/i;

/** 一页上的文字：按文本框位置从上到下、从左到右拼行 */
export function slideLines(slide) {
  const boxes = [...(slide?.text_boxes || slide?.textBoxes || [])].sort((a, b) => (a.y - b.y) || (a.x - b.x));
  const lines = [];
  for (const box of boxes) {
    for (const ln of box.lines || []) {
      const raw = String(ln?.text || '').replace(/\u000b/g, '\n');
      for (const part of raw.split(/\r?\n/)) {
        const t = part.replace(/^[\s　]+|[\s　]+$/g, '');
        if (t) lines.push(t);
      }
    }
  }
  return normalizeSlideLines(lines);
}

/** 合并被拆开的「所属歌手」+「：」+「赞美之泉」之类 */
export function normalizeSlideLines(lines) {
  const src = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < src.length; i++) {
    let t = src[i];
    const next = src[i + 1];
    const next2 = src[i + 2];
    if (ARTIST_LABEL_ONLY.test(t) && (next === '：' || next === ':') && next2) {
      t = `${t.replace(/[：:]\s*$/, '')}：${next2}`;
      i += 2;
    } else if (ARTIST_LABEL_ONLY.test(t) && next && next !== '：' && next !== ':') {
      t = `${t.replace(/[：:]\s*$/, '')}：${next}`;
      i += 1;
    } else if (/^(所属歌手|演唱者?|原唱|歌手)$/i.test(t) && (next === '：' || next === ':')) {
      t = next2 ? `${t}：${next2}` : `${t}：`;
      i += next2 ? 2 : 1;
    }
    out.push(t);
  }
  return out;
}

export function extractArtist(lines) {
  for (const ln of lines || []) {
    const m = String(ln).match(CREDIT_SPLIT);
    if (m && /所属歌手|演唱|原唱|歌手/i.test(m[1])) {
      const v = String(m[2] || '').trim();
      if (v) return v;
    }
  }
  return '';
}

function isArtistLine(ln) {
  const s = String(ln || '').trim();
  if (!s) return true;
  if (s === '：' || s === ':') return true;
  if (ARTIST_LABEL_ONLY.test(s)) return true;
  if (CREDIT_SPLIT.test(s)) return true;
  return false;
}

/** 把拆成多行的歌名粘回去：全能的创造 + 主 → 全能的创造主 */
export function joinTitleLines(lines) {
  let s = '';
  for (const raw of lines || []) {
    const t = String(raw || '').trim();
    if (!t || isArtistLine(t)) continue;
    if (!s) {
      s = t;
      continue;
    }
    if (t === '&' || s.endsWith('&') || t.startsWith('&')) {
      s = `${s} ${t}`.replace(/\s+/g, ' ').trim();
      continue;
    }
    const cjkEnd = /[\u4e00-\u9fff]$/.test(s);
    const cjkStart = /^[\u4e00-\u9fff]/.test(t);
    if (cjkEnd && cjkStart && t.length <= 4) {
      s += t;
      continue;
    }
    if (t.length <= 2 && cjkEnd) {
      s += t;
      continue;
    }
    s += (/[A-Za-z0-9]$/.test(s) && /^[A-Za-z0-9]/.test(t)) ? ` ${t}` : t;
  }
  return s.replace(/\s+/g, ' ').trim();
}

export function isSongTitleSlide(lines) {
  return (lines || []).some((l) => ARTIST_RE.test(l));
}

function lyricScore(lines) {
  const ls = (lines || []).filter((l) => l && !isArtistLine(l));
  if (!ls.length) return 0;
  const text = ls.join('');
  const punct = (text.match(/[，。！？；、,…!?;.]/g) || []).length;
  const avg = text.length / ls.length;
  let score = 0;
  if (punct) score += Math.min(6, punct * 2);
  if (avg >= 14) score += 3;
  if (ls.some((l) => l.length >= 16)) score += 3;
  if (ls.length >= 3) score += 2;
  if (text.length > 40) score += 3;
  return score;
}

/**
 * 歌名页：有所属歌手；或短标题且夹在歌词之间
 */
export function looksLikeTitleSlide(lines, prevLines, nextLines) {
  if (isSongTitleSlide(lines)) return true;
  if (looksLikeBibleSlide(lines)) return false;
  const body = (lines || []).filter((l) => l && !isArtistLine(l));
  if (!body.length || body.length > 4) return false;
  const title = joinTitleLines(body);
  if (!title || title.length > 22) return false;
  if (/[，。！？；、,…]/.test(title)) return false;
  if (body.some((l) => l.length >= 16)) return false;
  if (body.filter((l) => l.length >= 8).length >= 2) return false;
  if (lyricScore(lines) >= 5) return false;

  const nextLyric = nextLines && lyricScore(nextLines) >= 4;
  const prevLyric = prevLines && lyricScore(prevLines) >= 4;
  if (nextLyric && (prevLyric || !prevLines?.length)) return true;
  if (!prevLines?.length && nextLyric && title.length <= 20) return true;
  return false;
}

export function titleFromSlide(lines) {
  const title = joinTitleLines(lines);
  return title.replace(/^歌名\s*[：:]\s*/, '').trim() || '未命名';
}

/** 经文页：书卷引用、经文标题、或多数行带节号 */
export function looksLikeBibleSlide(lines) {
  const ls = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  if (!ls.length) return false;
  if (ls.some((l) => BIBLE_MARK_RE.test(l))) return true;
  if (ls.some((l) => BIBLE_HEAD_RE.test(l) || BIBLE_REF_RE.test(` ${l}`))) return true;
  // 「16 神爱世人…」这类带节号正文
  const numbered = ls.filter((l) => /^\d{1,3}[\s.、．]+/.test(l));
  if (numbered.length >= 2 && numbered.length >= Math.ceil(ls.length * 0.5)) return true;
  if (numbered.length >= 1 && numbered.length === ls.length) return true;
  return false;
}

/** 已经在经文段里时：后续仍以节号开头的页继续算经文 */
export function looksLikeBibleContinue(lines) {
  if (looksLikeBibleSlide(lines)) return true;
  const ls = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  if (!ls.length) return false;
  if (isSongTitleSlide(lines)) return false;
  return /^\d{1,3}[\s.、．]+/.test(ls[0]);
}

export function bibleTitleFromPages(pages) {
  for (const body of pages || []) {
    for (const ln of String(body || '').split(/\n/)) {
      const t = ln.trim();
      if (!t) continue;
      if (BIBLE_MARK_RE.test(t)) continue;
      if (BIBLE_HEAD_RE.test(t) || BIBLE_REF_RE.test(` ${t}`)) return t.replace(/\s+/g, ' ');
    }
  }
  return '经文';
}

function normalizeHex(color) {
  const s = String(color || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  return '';
}

/** 从一页抽背景：底图 / 大插图 / 底色 */
export function bgFromSlide(slide) {
  const base = defaultLshowBg();
  if (slide?.background) {
    return { ...base, mode: 'image', image: slide.background, anim: false, dim: 0.55 };
  }
  const pics = slide?.pictures || [];
  const big = pics.find((p) => (+p.w || 0) >= 70 && (+p.h || 0) >= 70)
    || pics.find((p) => (+p.w || 0) * (+p.h || 0) >= 4000);
  if (big?.src) {
    return { ...base, mode: 'image', image: big.src, anim: false, dim: 0.55 };
  }
  const hex = normalizeHex(slide?.bg_color);
  if (hex && hex !== '#ffffff' && hex !== '#000000') {
    return { ...base, mode: 'gradient', color: hex, anim: true };
  }
  return { ...base, mode: 'gradient', color: '#2f5fb3', anim: true, dim: 0.5 };
}

function pickSongBg(titleSlide, pageSlides) {
  const candidates = [titleSlide, ...(pageSlides || [])].filter(Boolean);
  for (const s of candidates) {
    if (s?.background) return bgFromSlide(s);
  }
  for (const s of candidates) {
    const pics = s?.pictures || [];
    if (pics.some((p) => (+p.w || 0) >= 70 && (+p.h || 0) >= 70)) return bgFromSlide(s);
  }
  for (const s of candidates) {
    const hex = normalizeHex(s?.bg_color);
    if (hex && hex !== '#ffffff') return bgFromSlide(s);
  }
  return bgFromSlide(titleSlide || pageSlides?.[0]);
}

function pagesToLyricText(title, singer, pages, { bible = false } = {}) {
  const cover = bible
    ? buildCoverPage({ title })
    : buildCoverPage({ title, singer });
  const parts = [cover, ''];
  pages.forEach((body, i) => {
    const tag = bible
      ? (pages.length > 1 ? `[经文${i + 1}]` : '[经文]')
      : (pages.length > 1 ? `[V${i + 1}]` : '[V]');
    parts.push(tag);
    parts.push(String(body || '').trim());
    parts.push('');
  });
  return `${parts.join('\n').trim()}\n`;
}

export function categoryFromPptName(name) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || '敬拜PPT';
}

/** 过滤每页重复出现的水印/教会名/Logo 文案（出现于 >= 40% 页面且 >= 3 页） */
function stripRepeatedWatermarkLines(entries) {
  const nonEmpty = (entries || []).filter((e) => e?.lines?.length);
  if (nonEmpty.length < 4) return entries;
  const freq = new Map();
  for (const e of nonEmpty) {
    const uniq = new Set(e.lines.map((l) => l.trim()).filter(Boolean));
    for (const s of uniq) freq.set(s, (freq.get(s) || 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(nonEmpty.length * 0.4));
  const watermarks = new Set();
  for (const [s, cnt] of freq.entries()) {
    if (cnt >= threshold && s.length <= 40 && !/[，。！？；]/.test(s)) {
      watermarks.add(s);
    }
  }
  if (!watermarks.size) return entries;
  return entries.map((e) => ({
    ...e,
    lines: (e.lines || []).filter((l) => !watermarks.has(l.trim())),
  }));
}

/**
 * 检测「每页第一行重复带歌名」的直播字幕 PPT 形态：
 * 例如连续多页都是 [歌名, 歌词行1, 歌词行2]（末尾可能有一页仅 [歌名]）
 */
function detectRunningHeaderTitle(lines, allEntries, idx) {
  if (!lines || lines.length < 2) return null;
  const head = lines[0].trim();
  if (!head || head.length > 18 || /[，。！？；、,…]/.test(head)) return null;
  if (looksLikeBibleSlide([head]) || isArtistLine(head)) return null;
  // 看前后相邻 1~2 页是否也以同一个短标题开头
  let matches = 0;
  for (let d = -2; d <= 2; d++) {
    if (d === 0) continue;
    const nb = allEntries[idx + d]?.lines;
    if (nb?.length && nb[0].trim() === head) matches += 1;
  }
  return matches >= 1 ? head : null;
}

/**
 * 把幻灯片编成若干「歌曲 / 经文」条目，全部落在同一个分类下
 * @param {Array<{ lines: string[], slide?: object }>} entries
 * @param {{ fallbackTitle?: string, category?: string, chroma?: boolean }} [opts]
 */
/** 无明确歌名页时，从首句歌词提取干净歌名，绝不把 PPT 文件名直接当歌名 */
function inferTitleFromLines(lines) {
  for (const raw of lines || []) {
    const t = String(raw || '')
      .replace(/^[\d一二三四五六七八九十]+[\s.、．:：)）]+/, '')
      .replace(/[，。！？；、,.!?…]+.*$/, '')
      .trim();
    if (t && t.length >= 2) return t.slice(0, 14);
  }
  return '未命名诗歌';
}

export function groupPptSongs(entries, opts = {}) {
  const fallbackTitle = typeof opts === 'string' ? opts : (opts.fallbackTitle || '未命名');
  const category = (typeof opts === 'string' ? '' : opts.category) || '敬拜';
  const chroma = !!(typeof opts === 'object' && opts.chroma);
  const cleaned = stripRepeatedWatermarkLines(entries || []);
  const list = cleaned.filter((e) => e?.lines?.length);
  const songs = [];
  let cur = null; // song | bible

  const makeChromaBg = () => ({
    ...defaultLshowBg(),
    mode: 'chroma',
    color: '#00b140',
    anim: false,
    dim: 0,
  });

  const flush = () => {
    if (!cur?.pages?.length) {
      cur = null;
      return;
    }
    const isBible = cur.kind === 'bible';
    const title = isBible ? bibleTitleFromPages(cur.pages) : cur.title;
    songs.push({
      title,
      singer: isBible ? '' : (cur.singer || ''),
      text: pagesToLyricText(title, cur.singer, cur.pages, { bible: isBible }),
      // 默认沿用经典渐变主题（观感统一、字迹清晰）；直播绿幕导入仍走纯绿底
      bg: chroma ? makeChromaBg() : defaultLshowBg(),
      category,
      source: isBible ? 'ppt-bible' : (chroma ? 'ppt-live' : 'ppt'),
      pages: cur.pages.length,
    });
    cur = null;
  };

  const startSong = (title, singer, titleSlide) => {
    flush();
    cur = {
      kind: 'song',
      title: title || fallbackTitle,
      singer: singer || '',
      pages: [],
      titleSlide: titleSlide || null,
      pageSlides: [],
    };
  };

  const startBible = (slide) => {
    flush();
    cur = {
      kind: 'bible',
      title: '经文',
      singer: '',
      pages: [],
      titleSlide: slide || null,
      pageSlides: [],
    };
  };

  for (let i = 0; i < list.length; i++) {
    const { lines, slide } = list[i];
    const prev = i > 0 ? list[i - 1].lines : null;
    const next = i + 1 < list.length ? list[i + 1].lines : null;

    const bibleHere = cur?.kind === 'bible'
      ? looksLikeBibleContinue(lines)
      : looksLikeBibleSlide(lines);
    if (bibleHere) {
      if (cur?.kind !== 'bible') startBible(slide);
      cur.pages.push(lines.join('\n'));
      if (slide) cur.pageSlides.push(slide);
      continue;
    }

    // 直播 PPT 形态：每页第一行都是当前歌名（如「万福泉源」+ 2 行歌词）
    const runningTitle = detectRunningHeaderTitle(lines, list, i);
    if (runningTitle) {
      if (cur?.kind !== 'song' || cur.title !== runningTitle) {
        startSong(runningTitle, '', slide);
      }
      const bodyLines = lines.slice(1).filter(Boolean);
      if (bodyLines.length) {
        cur.pages.push(bodyLines.join('\n'));
        if (slide) cur.pageSlides.push(slide);
      }
      continue;
    }

    // 直播 PPT 末尾常有一页「仅显示当前歌名、无歌词」的收尾页：直接忽略，不新建空歌
    if (cur?.kind === 'song' && lines.length === 1 && lines[0].trim() === cur.title) {
      continue;
    }

    if (looksLikeTitleSlide(lines, prev, next)) {
      startSong(titleFromSlide(lines), extractArtist(lines), slide);
      continue;
    }

    // 普通歌词页（离开经文段）
    if (cur?.kind === 'bible') flush();
    if (!cur) startSong(inferTitleFromLines(lines), '', null);
    cur.pages.push(lines.join('\n'));
    if (slide) cur.pageSlides.push(slide);
  }
  flush();
  return songs;
}

/**
 * 歌词模块专用：PPT → 歌曲/经文（不是 PPT 模块按页播）
 * @param {string} path
 * @param {{ chroma?: boolean }} [opts] chroma=true 时为直播绿幕场景生成（纯绿幕下三分之一字幕）
 */
export async function readPptLyrics(path, opts = {}) {
  const pptxPath = await invoke('ensure_pptx', { path });
  const doc = await invoke('parse_pptx', { path: pptxPath });
  const base = fileName(path).replace(/\.[^.]+$/, '') || '导入的诗歌';
  const category = opts.chroma ? `直播 · ${categoryFromPptName(base)}` : categoryFromPptName(base);
  const entries = (doc?.slides || []).map((slide) => ({
    slide,
    lines: slideLines(slide),
  }));
  const songs = groupPptSongs(entries, { fallbackTitle: base, category, chroma: !!opts.chroma });
  if (!songs.length) throw new Error('没有识别到歌词或经文（空白页或纯图片页会被跳过）');
  const songCount = songs.filter((s) => s.source !== 'ppt-bible').length;
  const bibleCount = songs.filter((s) => s.source === 'ppt-bible').length;
  return {
    name: String(doc?.name || base).trim() || base,
    category,
    songs,
    slideCount: entries.length,
    songCount,
    bibleCount,
  };
}
