import type {Slide} from './render.js';
import type {SongDraft} from './lyrics-show.js';

type SourceSlide = Slide & {textBoxes?: Slide['text_boxes']};
interface Entry { slide?: SourceSlide; lines: string[] }
interface Group {
  kind: 'song' | 'bible'; title: string; singer: string; pages: string[];
  titleSlide: SourceSlide | null; pageSlides: SourceSlide[];
  explicitTitle?: boolean; runningHeader?: boolean;
}
interface ImportedSong extends SongDraft {
  singer: string; category: string; pages: number; fontScale?: number; coverScale?: number;
}
interface GroupOptions {
  fallbackTitle?: string; category?: string; chroma?: boolean;
  onGroup?(song: ImportedSong, title: SourceSlide | null, slides: SourceSlide[], bodies:string[]): void;
}
interface ReadOptions {chroma?: boolean; originalPath?: string; seen?: Set<string>; proof?: boolean}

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

const ARTIST_RE = /^(?:所属歌手|演唱者?|原唱|歌手|Artist)\s*(?:[：:]|$)/i;
const ARTIST_LABEL_ONLY = /^(所属歌手|演唱者?|原唱|歌手|Artist)\s*[：:]?\s*$/i;
const CREDIT_SPLIT = /^(所属歌手|演唱者?|原唱|歌手|Artist|作词|作曲)\s*[：:]\s*(.*)$/i;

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
export function slideLines(slide: SourceSlide) {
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
export function normalizeSlideLines(lines: string[]) {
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

export function extractArtist(lines: string[]) {
  for (const ln of lines || []) {
    const m = String(ln).match(CREDIT_SPLIT);
    if (m && /所属歌手|演唱|原唱|歌手|Artist/i.test(m[1])) {
      const v = String(m[2] || '').trim();
      if (v) return v;
    }
  }
  return '';
}

function isArtistLine(ln: string) {
  const s = String(ln || '').trim();
  if (!s) return true;
  if (s === '：' || s === ':') return true;
  if (ARTIST_LABEL_ONLY.test(s)) return true;
  if (CREDIT_SPLIT.test(s)) return true;
  return false;
}

/** 把拆成多行的歌名粘回去：全能的创造 + 主 → 全能的创造主 */
export function joinTitleLines(lines: string[]) {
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

export function isSongTitleSlide(lines: string[]) {
  return (lines || []).some((l) => ARTIST_RE.test(l));
}

function lyricScore(lines: string[] | null) {
  const ls = (lines || []).filter((l) => l && !isArtistLine(l));
  if (!ls.length) return 0;
  const text = ls.join('');
  const punct = (text.match(/[，。！？；、,…!?;.]/g) || []).length;
  const avg = text.length / ls.length;
  let score = 0;
  if (punct) score += Math.min(6, punct * 2);
  if (avg >= 14) score += 3;
  if (ls.some((l) => l.length >= 16)) score += 3;
  if (ls.length >= 2 && text.length >= 14) score += 2;
  if (ls.length >= 3 && text.length >= 18) score += 2;
  if (text.length > 40) score += 3;
  return score;
}

/** 像长篇经文正文（标点密集、字数多），用于识别「第1页没写出处、第2页才写出处」的跨页经文 */
function looksLikeBibleProse(lines: string[]) {
  const ls = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  if (!ls.length) return false;
  const text = ls.join('');
  const prosePunct = (text.match(/[，。；：！？“”‘’]/g) || []).length;
  return text.length >= 36 && prosePunct >= 4;
}

/** 前瞻 1~2 页：本页是密集散文段落且紧接其后的页含经文出处 → 本页属于该经文的第 1 页 */
function looksLikeBibleLeadIn(list: Entry[], idx: number) {
  const cur = list[idx]?.lines;
  if (!looksLikeBibleProse(cur)) return false;
  // 多行短句常是上一首的结尾，不能仅凭下一页有经文就吞掉这页歌词。
  if (cur.length >= 3 && cur.every(line => line.length < 25)) return false;
  for (let d = 1; d <= 2; d++) {
    const nb = list[idx + d]?.lines;
    if (!nb?.length) break;
    if (looksLikeBibleSlide(nb)) {
      // 出处位于下一页开头时，下一页才是经文起点。
      return bibleTitleFromPages([nb[0]]) === '经文' && bibleTitleFromPages(nb) !== '经文';
    }
    if (!looksLikeBibleProse(nb)) break;
  }
  return false;
}

/**
 * 歌名页：有所属歌手；或短标题且后面紧跟歌词页（兼容无标点传统赞美诗与经文后的歌名页）
 */
export function looksLikeTitleSlide(lines: string[], prevLines: string[] | null, nextLines: string[] | null) {
  if (isSongTitleSlide(lines)) return true;
  if (looksLikeBibleSlide(lines) || looksLikeBibleProse(lines)) return false;
  const body = (lines || []).filter((l) => l && !isArtistLine(l));
  if (!body.length || body.length > 4) return false;
  // 含重复行（如「欢欣 欢欣 / 欢欣 欢欣」）或 3 行以上均为完整句（每行 >= 4 字）：一定是歌词/副歌，不是折行歌名
  if (body.length >= 2 && new Set(body).size < body.length) return false;
  if (body.length >= 3 && body.every((l) => l.length >= 4)) return false;
  const title = joinTitleLines(body);
  if (!title || title.length > 22) return false;
  if (/[，。！？；、,…]/.test(title)) return false;
  if (body.some((l) => l.length >= 16)) return false;
  if (body.filter((l) => l.length >= 8).length >= 2) return false;
  if (lyricScore(lines) >= 5) return false;

  const nextClean = (nextLines || []).filter((l) => l && !isArtistLine(l));
  const nextTextLen = nextClean.join('').length;
  const nextLyric = nextClean.length >= 2 && (lyricScore(nextLines) >= 4 || nextTextLen >= 14);
  if (!nextLyric) return false;

  // 单行短歌名（如「圣诞佳音歌」「祂是耶稣」「再充满我」「近主十架」）+ 下页即多行歌词：直接判定为歌名页
  if (body.length === 1 && title.length >= 2 && title.length <= 18) return true;

  const prevLyric = prevLines && (lyricScore(prevLines) >= 4 || looksLikeBibleSlide(prevLines));
  if (prevLyric || !prevLines?.length) return true;
  return false;
}

export function titleFromSlide(lines: string[]) {
  const title = joinTitleLines(lines);
  return title.replace(/^歌名\s*[：:]\s*/, '').trim() || '未命名';
}

/** 经文页：书卷引用、经文标题、或多数行带节号 */
export function looksLikeBibleSlide(lines: string[]) {
  const ls = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  if (!ls.length) return false;
  if (ls.some((l) => BIBLE_MARK_RE.test(l))) return true;
  if (bibleTitleFromPages(ls) !== '经文') return true;
  // 「16 神爱世人…」这类带节号正文
  const numbered = ls.filter((l) => /^\d{1,3}[\s.、．]+/.test(l));
  if (numbered.length >= 2 && numbered.length >= Math.ceil(ls.length * 0.5)) return true;
  if (numbered.length >= 1 && numbered.length === ls.length) return true;
  return false;
}

/** 已经在经文段里时：后续仍以节号开头的页继续算经文 */
export function looksLikeBibleContinue(lines: string[]) {
  if (looksLikeBibleSlide(lines)) return true;
  const ls = (lines || []).map((l) => String(l || '').trim()).filter(Boolean);
  if (!ls.length) return false;
  if (isSongTitleSlide(lines)) return false;
  return /^\d{1,3}[\s.、．]+/.test(ls[0]);
}

export function bibleTitleFromPages(pages: string[]) {
  for (const body of pages || []) {
    for (const ln of String(body || '').split(/\n/)) {
      const t = ln.trim().replace(/^[-–—~～·•\s]+/, '').trim();
      if (!t) continue;
      if (BIBLE_MARK_RE.test(t)) continue;
      if (BIBLE_HEAD_RE.test(t) || BIBLE_REF_RE.test(` ${t}`)) return t.replace(/\s+/g, ' ');
    }
  }
  return '经文';
}

function normalizeHex(color: string | null | undefined) {
  const s = String(color || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  return '';
}

/** 从一页抽背景：底图 / 大插图 / 底色 */
export function bgFromSlide(slide: SourceSlide | null): ReturnType<typeof defaultLshowBg> {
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

function pickSongBg(titleSlide: SourceSlide | null, pageSlides: SourceSlide[]) {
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

function pagesToLyricText(title: string, singer: string, pages: string[], { bible = false } = {}) {
  // 经文页每页顶部已自带出处（如「马太福音 2:1-2」），不额外插一页纯标题空封面
  const parts = bible ? [] : [buildCoverPage({ title, singer }), ''];
  // 同一首歌内重复出现 >= 2 次的段落自动标 [C] 副歌，其余按顺序标 [V1][V2]...
  const normKey = (s: string) => String(s || '').replace(/[\s　，。！？；、,.!?]+/g, '').trim();
  const freq = new Map<string, number>();
  if (!bible && pages.length > 2) {
    for (const body of pages) {
      const k = normKey(body);
      if (k) freq.set(k, (freq.get(k) || 0) + 1);
    }
  }
  let vNo = 0;
  pages.forEach((body, i) => {
    let tag;
    if (bible) {
      tag = pages.length > 1 ? `[经文${i + 1}]` : '[经文]';
    } else if (!bible && pages.length > 2 && (freq.get(normKey(body)) || 0) >= 2) {
      tag = '[C]';
    } else {
      vNo += 1;
      tag = pages.length > 1 ? `[V${vNo}]` : '[V]';
    }
    parts.push(tag);
    parts.push(String(body || '').trim());
    parts.push('');
  });
  return `${parts.join('\n').trim()}\n`;
}

export function categoryFromPptName(name: string) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/^[a-f0-9]{16}_/i, '')
    .replace(/[（(]\d+[）)]$/, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || '敬拜PPT';
}

const WATERMARK_BRAND_RE = /(?:教会$|堂会$|教堂$|礼拜堂$|church$|copyright|^©|^www\.|^[A-Z]+[·•][A-Z]+$)/i;

/** 歌词基准字号（与 app.css 中 .lshow-sline 的 6.4cqh、.is-cover-title 的 9.8cqh 对齐） */
const BASE_BODY_CQH = 6.4;
const BASE_COVER_CQH = 9.8;

/**
 * 从 PPT 幻灯片文本框提取按字符长度加权的中位字号（单位：占幻灯片高度百分比 cqh）。
 * 自动跳过教会水印/歌手署名行；未含有效字号信息（如旧版 .ppt 纯文本）时返回 null。
 */
function weightedSlideFontCqh(slides: SourceSlide[], { skipArtist = true } = {}) {
  const samples = [];
  let totalWeight = 0;
  for (const slide of slides || []) {
    for (const box of slide?.text_boxes || slide?.textBoxes || []) {
      for (const ln of box?.lines || []) {
        const sz = Number(ln?.size);
        if (!Number.isFinite(sz) || sz < 2.2 || sz > 28) continue;
        const txt = String(ln?.text || '').trim();
        if (!txt) continue;
        if (WATERMARK_BRAND_RE.test(txt)) continue;
        if (skipArtist && isArtistLine(txt)) continue;
        const w = Math.max(1, txt.replace(/\s+/g, '').length);
        samples.push({ sz, w });
        totalWeight += w;
      }
    }
  }
  if (!samples.length || totalWeight <= 0) return null;
  samples.sort((a, b) => a.sz - b.sz);
  let acc = 0;
  const half = totalWeight / 2;
  for (const item of samples) {
    acc += item.w;
    if (acc >= half) return item.sz;
  }
  return samples[samples.length - 1].sz;
}

/** 将 PPT 字号（cqh）映射为歌词渲染倍率（保留两位小数，合理限幅避免极端异常） */
function cqhToScale(cqh: number | null, baseCqh: number) {
  if (!Number.isFinite(cqh) || cqh! <= 0) return null;
  const raw = cqh! / baseCqh;
  const clamped = Math.min(2.2, Math.max(0.75, raw));
  return Math.round(clamped * 100) / 100;
}

/** 过滤每页重复出现的水印/教会名/Logo 文案（出现于 >= 35% 页面且 >= 3 页） */
function stripRepeatedWatermarkLines(entries: Entry[]) {
  const nonEmpty = (entries || []).filter((e) => e?.lines?.length);
  if (nonEmpty.length < 4) return entries;
  const freq = new Map<string, number>();
  for (const e of nonEmpty) {
    const uniq = new Set(e.lines.map((l) => l.trim()).filter(Boolean));
    for (const s of uniq) freq.set(s, (freq.get(s) || 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(nonEmpty.length * 0.35));
  const watermarks = new Set<string>();
  // 长歌的页眉、重复副歌、章节和歌手信息都可能高频出现。
  for (const [s, cnt] of freq.entries()) {
    if (cnt >= threshold && s.length <= 40 && WATERMARK_BRAND_RE.test(s)) {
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
 * 例如连续相邻多页都是 [歌名, 不同歌词行...]（严格排除重复副歌，如「欢欣 欢欣」隔页重复）
 */
function detectRunningHeaderTitle(lines: string[], allEntries: Entry[], idx: number) {
  if (!lines || lines.length < 2) return null;
  const head = lines[0].trim();
  if (!head || head.length > 18 || /[，。！？；、,…]/.test(head)) return null;
  if (looksLikeBibleSlide([head]) || isArtistLine(head)) return null;
  // 若首行与第二行相同（如「欢欣 欢欣 / 欢欣 欢欣」），这是重复唱词而非页眉歌名
  if (lines[1] && lines[1].trim() === head) return null;
  const myBody = lines.slice(1).join('\n').trim();
  // 只看紧邻前后 1 页（不跨页，避免把 V1-C-V2-C 副歌误当页眉），且正文内容必须不同
  let diffBodyMatches = 0;
  for (const d of [-1, 1]) {
    const nb = allEntries[idx + d]?.lines;
    if (!nb || nb.length < 2 || isSongTitleSlide(nb)) continue;
    if (nb[0].trim() !== head) continue;
    const nbBody = nb.slice(1).join('\n').trim();
    if (nbBody && nbBody !== myBody) diffBodyMatches += 1;
  }
  return diffBodyMatches >= 1 ? head : null;
}

/**
 * 把幻灯片编成若干「歌曲 / 经文」条目，全部落在同一个分类下
 * @param {Array<{ lines: string[], slide?: object }>} entries
 * @param {{ fallbackTitle?: string, category?: string, chroma?: boolean }} [opts]
 */
/** 无明确歌名页时，从首句歌词提取干净歌名，绝不把 PPT 文件名直接当歌名 */
function inferTitleFromLines(lines: string[]) {
  for (const raw of lines || []) {
    const t = String(raw || '')
      .replace(/^[\d一二三四五六七八九十]+[\s.、．:：)）]+/, '')
      .replace(/[，。！？；、,.!?…]+.*$/, '')
      .trim();
    if (t && t.length >= 2) return t.slice(0, 14);
  }
  return '未命名诗歌';
}

/** 视觉字宽估算（与 bible-page.js 一致：拉丁/数字按 0.55 汉字宽计） */
function bibleVisualLen(s: string) {
  let w = 0;
  for (const ch of String(s || '')) {
    w += ch.charCodeAt(0) <= 0x7f ? 0.55 : 1;
  }
  return Math.ceil(w);
}

/** 把单段长经文按大屏可读行宽断行，优先在句末/分句标点处断开，避免行首孤标点与行尾孤左引号 */
function wrapBibleProseLine(text: string, width = 18) {
  const rows = [];
  let line = '';
  const tokens = String(text || '').trim().match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|./gu) || [];
  const trailPunct = /^[，。；、：！？…—”’》」』】）,.!?;:]/;
  const openPunct = /[“‘《「『【（]+$/;
  for (const word of tokens) {
    if (line && bibleVisualLen(line + word) > width && !trailPunct.test(word)) {
      const strongCuts = [...line.matchAll(/[。！？；.!?]/gu)];
      const weakCuts = [...line.matchAll(/[，、：,:]/gu)];
      const pickCut = (cuts: RegExpExecArray[], minRatio: number) => {
        for (let k = cuts.length - 1; k >= 0; k--) {
          let idx = cuts[k].index + 1;
          while (idx < line.length && /[”’》」』】）]/.test(line[idx])) idx += 1;
          if (bibleVisualLen(line.slice(0, idx)) >= width * minRatio) return idx;
        }
        return -1;
      };
      let at = pickCut(strongCuts, 0.35);
      if (at < 0) at = pickCut(weakCuts, 0.38);
      if (at < 0) at = line.length;
      let head = line.slice(0, at);
      let tail = line.slice(at);
      const strayOpen = head.match(openPunct);
      if (strayOpen && head.length > strayOpen[0].length) {
        head = head.slice(0, -strayOpen[0].length);
        tail = strayOpen[0] + tail;
      }
      if (head.trim()) rows.push(head.trim());
      line = tail.trimStart();
    }
    line += word;
  }
  if (line.trim()) rows.push(line.trim());
  return rows;
}

/**
 * 敬拜 PPT 中的长经文页自动分行并拆成多页（每页出处 + 最多 3 行正文，均衡分布），
 * 避免整段 80~150 字经文挤在一张大屏上看不清；短经文页原样保留。
 */
function splitLongBiblePages(title: string, rawPages: string[], { maxBodyLines = 3, lineWidth = 18 } = {}) {
  const out = [];
  const prefix = title && title !== '经文' ? title : '';
  const maxVisualSinglePage = lineWidth * maxBodyLines;
  for (const page of rawPages || []) {
    const bodyLines = String(page || '')
      .split('\n')
      .map((l) => l.trim())
      .filter((line) => {
        if (!line) return false;
        if (!prefix) return true;
        return line.replace(/^[-–—~～·•\s]+/, '').replace(/\s+/g, ' ').trim() !== prefix;
      });
    if (!bodyLines.length) {
      if (prefix) out.push(prefix);
      continue;
    }
    const totalVis = bodyLines.reduce((acc, l) => acc + bibleVisualLen(l), 0);
    const maxLineVis = Math.max(...bodyLines.map((l) => bibleVisualLen(l)));
    if (totalVis <= maxVisualSinglePage && bodyLines.length <= maxBodyLines && maxLineVis <= lineWidth + 9) {
      out.push(prefix ? [prefix, ...bodyLines].join('\n') : bodyLines.join('\n'));
      continue;
    }
    const rows = [];
    for (const line of bodyLines) {
      if (bibleVisualLen(line) <= lineWidth + 4) rows.push(line);
      else rows.push(...wrapBibleProseLine(line, lineWidth));
    }
    const pageCount = Math.max(1, Math.ceil(rows.length / maxBodyLines));
    for (let start = 0, rem = pageCount; start < rows.length; rem -= 1) {
      const count = Math.ceil((rows.length - start) / rem);
      const chunk = rows.slice(start, start + count);
      out.push(prefix ? [prefix, ...chunk].join('\n') : chunk.join('\n'));
      start += count;
    }
  }
  return out;
}

export function groupPptSongs(entries: Entry[], opts: GroupOptions | (string & {onGroup?: never}) = {}) {
  const fallbackTitle = typeof opts === 'string' ? opts : (opts.fallbackTitle || '未命名');
  const category = (typeof opts === 'string' ? '' : opts.category) || '敬拜';
  const chroma = !!(typeof opts === 'object' && opts.chroma);
  // 文件名指明现场版时，即使输出为绿幕也要保留原稿首句。
  const subtitleLayout = /字幕|直播|绿幕|綠幕|提词版/.test(fallbackTitle)
    || (chroma && !/现场|現場/.test(fallbackTitle));
  const cleaned = stripRepeatedWatermarkLines(entries || []);
  const list = cleaned.filter((e) => e?.lines?.length);
  const songs: ImportedSong[] = [];
  let cur = null as Group | null; // song | bible
  let pendingTitle: Group | null = null;

  const makeChromaBg = () => ({
    ...defaultLshowBg(),
    mode: 'chroma' as const,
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
    // 章节可能只在末页底部出现，拆分后每页均以出处开头；长段经文自动分页，避免挤在一页看不清。
    if (isBible) {
      cur.pages = splitLongBiblePages(title, cur.pages, {
        maxBodyLines: chroma ? 2 : 3,
      });
    }
    const bodyCqh = weightedSlideFontCqh(cur.pageSlides, { skipArtist: true });
    const coverCqh = !isBible && cur.titleSlide
      ? weightedSlideFontCqh([cur.titleSlide], { skipArtist: true })
      : null;
    const fontScale = cqhToScale(bodyCqh, BASE_BODY_CQH);
    const coverScale = cqhToScale(coverCqh, BASE_COVER_CQH);
    const entry: ImportedSong = {
      title,
      singer: isBible ? '' : (cur.singer || ''),
      text: pagesToLyricText(title, cur.singer, cur.pages, { bible: isBible }),
      // 默认沿用经典渐变主题（观感统一、字迹清晰）；直播绿幕导入仍走纯绿底
      bg: chroma ? makeChromaBg() : defaultLshowBg(),
      category,
      source: isBible ? 'ppt-bible' : (chroma ? 'ppt-live' : 'ppt'),
      pages: cur.pages.length,
    };
    if (fontScale) entry.fontScale = fontScale;
    if (coverScale) entry.coverScale = coverScale;
    if (opts.onGroup) opts.onGroup(entry, cur.titleSlide, cur.pageSlides, cur.pages);
    songs.push(entry);
    cur = null;
  };

  const startSong = (title: string, singer: string, titleSlide?: SourceSlide | null) => {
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

  const startBible = (slide?: SourceSlide) => {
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

  // 统计完全相同的页面出现次数：同一 PPT 里反复出现 >= 2 次且不含「所属歌手」的页面必为副歌，绝不当作歌名页
  const slideSig = (ls: string[]) => (ls || []).join('\n').replace(/[\s　]+/g, '').trim();
  const slideFreq = new Map<string, number>();
  for (const e of list) {
    const k = slideSig(e.lines);
    if (k) slideFreq.set(k, (slideFreq.get(k) || 0) + 1);
  }

  for (let i = 0; i < list.length; i++) {
    const { lines, slide } = list[i];
    const prev = i > 0 ? list[i - 1].lines : null;
    const next = i + 1 < list.length ? list[i + 1].lines : null;

    const bibleDirect = looksLikeBibleSlide(lines);
    const bibleLeadIn = !bibleDirect && looksLikeBibleLeadIn(list, i);
    const bibleHere = cur?.kind === 'bible'
      ? (bibleDirect || bibleLeadIn || looksLikeBibleContinue(lines))
      : (bibleDirect || bibleLeadIn);
    if (bibleHere) {
      // 上一段经文已含完整出处，而当前页是另一处新经文：先结算上一段
      const ref = cur?.kind === 'bible' ? bibleTitleFromPages(cur.pages) : '经文';
      const nextRef = bibleTitleFromPages(lines);
      const same = ref.replace(/\s/g, '') === nextRef.replace(/\s/g, '');
      if (cur?.kind === 'song' && !cur.pages.length) pendingTitle = cur;
      if (cur?.kind !== 'bible' || (ref !== '经文' && (bibleLeadIn || (bibleDirect && !same)))) {
        startBible(slide);
      }
      cur!.pages.push(lines.join('\n'));
      if (slide) cur!.pageSlides.push(slide);
      continue;
    }

    // 标题后先读经、再唱诗。保留歌名给经文之后的歌词。
    if (pendingTitle) {
      flush();
      cur = pendingTitle;
      pendingTitle = null;
    }
    if (isSongTitleSlide(lines)) {
      startSong(titleFromSlide(lines), extractArtist(lines), slide);
      cur!.explicitTitle = true;
      continue;
    }

    // 直播 PPT 形态：每页第一行都是当前歌名（如「万福泉源」+ 2 行歌词）
    const header = lines.length > 1 && cur?.kind === 'song' && lines[0] === cur.title
      && cur.runningHeader ? cur.title : detectRunningHeaderTitle(lines, list, i);
    // 已有独立歌名，连续两页首句相同并不足以将这句当成另一首的标题。
    const knownSong = cur?.kind === 'song' && cur.explicitTitle && !cur.runningHeader;
    // 相邻两页唱同一句不能证明它是页眉。只在字幕稿中从第一张歌词页识别。
    const runningTitle = !subtitleLayout || (knownSong && (cur!.pages.length > 0 || header !== cur!.title))
      ? null : header;
    if (runningTitle) {
      if (cur?.kind !== 'song' || cur.title !== runningTitle) {
        startSong(runningTitle, '', slide);
      }
      cur!.runningHeader = true;
      const bodyLines = lines.slice(1).filter(Boolean);
      if (bodyLines.length) {
        cur!.pages.push(bodyLines.join('\n'));
        if (slide) cur!.pageSlides.push(slide);
      }
      continue;
    }

    // 同名的单句页可能是唱词。只跳过已确认固定页眉的字幕稿收尾页。
    const startsWithTitle = cur?.kind === 'song' && lines[0].trim() === cur.title;
    if (startsWithTitle && lines.length === 1 && cur?.runningHeader
        && (!next || isSongTitleSlide(next) || looksLikeBibleSlide(next))) continue;

    const isRepeatedSlide = (slideFreq.get(slideSig(lines)) || 0) >= 2 && !isSongTitleSlide(lines);
    const beforeReading = lines.length === 1 && next && looksLikeBibleSlide(next)
      && looksLikeTitleSlide(lines, prev, list[i + 2]?.lines);
    const sharedLyric = startsWithTitle || (knownSong && header);
    if (!sharedLyric && !isRepeatedSlide && (beforeReading || looksLikeTitleSlide(lines, prev, next))) {
      startSong(titleFromSlide(lines), extractArtist(lines), slide);
      cur!.explicitTitle = true;
      continue;
    }

    // 普通歌词页（离开经文段）
    if (cur?.kind === 'bible') flush();
    if (!cur) startSong(inferTitleFromLines(lines), '', null);
    cur!.pages.push(lines.join('\n'));
    if (slide) cur!.pageSlides.push(slide);
  }
  flush();
  return songs;
}

/**
 * 歌词模块专用：PPT → 歌曲/经文（不是 PPT 模块按页播）
 * @param {string} path
 * @param {{ chroma?: boolean, originalPath?: string, seen?: Set<string> }} [opts] chroma=true 时为直播绿幕场景生成（纯绿幕下三分之一字幕）
 */
export async function readPptLyrics(path: string, opts: ReadOptions = {}) {
  let doc;
  try {
    doc = await invoke('parse_pptx', { path, lyricsOnly: true });
  } catch (error) {
    if (!/\.ppt$/i.test(path)) throw error;
    const pptxPath = await invoke('ensure_pptx', { path });
    doc = await invoke('parse_pptx', { path: pptxPath, lyricsOnly: true });
  }
  return lyricsFromPresentation(doc,path,opts);
}

// 文件夹核对复用刚刚读取的文本，不向歌词库或节目单写入。
export function lyricsFromPresentation(doc:import('./render.js').Presentation,path:string,opts:ReadOptions={}){
  const base = fileName(opts.originalPath || path).replace(/\.[^.]+$/, '') || '导入的诗歌';
  const category = opts.chroma ? `直播 · ${categoryFromPptName(base)}` : categoryFromPptName(base);
  const entries = (doc?.slides || []).map((slide) => ({
    slide,
    lines: slideLines(slide),
  }));
  const groups: {song: ImportedSong; titlePage: boolean; pages: number[]; bodyByPage:Record<number,string>}[] = [];
  const indexes = new Map(entries.map((e,i)=>[e.slide,i]));
  const songs = groupPptSongs(entries, { fallbackTitle: base, category, chroma: !!opts.chroma,
    onGroup: opts.proof ? (song,title,slides,bodies)=>groups.push({song,titlePage:!!title,
      // 经文可能重新断页，不能依原稿页码逐句比较。
      bodyByPage:song.source==='ppt-bible'?{}:Object.fromEntries(slides.map((slide,i)=>[indexes.get(slide)!,bodies[i]])),
      pages:[...new Set([title,...slides].filter(Boolean).map(s=>indexes.get(s!)!))]}) : undefined });
  if (!songs.length) throw new Error('没有识别到歌词或经文（空白页或纯图片页会被跳过）');
  if (opts.seen) {
    const signature = JSON.stringify(entries.map(e => e.lines));
    if (opts.seen.has(signature)) return null;
    opts.seen.add(signature);
  }
  const songCount = songs.filter((s) => s.source !== 'ppt-bible').length;
  const bibleCount = songs.filter((s) => s.source === 'ppt-bible').length;
  return {
    name: String(doc?.name || base).trim() || base,
    category,
    songs,
    slideCount: entries.length,
    ...(opts.proof && {groups, lines:entries.map(e=>e.lines)}),
    emptyPages: entries.flatMap((entry, i) => entry.lines.length ? [] : [i + 1]),
    songCount,
    bibleCount,
  };
}
