type Section = NonNullable<import('./render.js').LyricShow['sections']>[number];
export type LyricSection = Section & {name: string; occurrence?: number} & (
  {reading: true; bodyStart: number; lastOccurrence: number} |
  {reading?: false; bodyStart?: never; lastOccurrence?: never}
);
export interface SourceRow {rowIndex: number; noteRow: number | null}
export interface LyricSheet {
  lines: string[]; sections: LyricSection[]; times: (number | null)[];
  secOf: number[]; jianpu: (string | null)[]; sourceLine?: number[];
}
import type {RenderOptions} from './render.js';
import type {ProgramItem, SongBackground} from './program-store.js';

type Frame = Omit<import('./render.js').LyricShow, 'kind'> & {kind?: 'lyricshow'; active?: number; title?: string};
type Style = NonNullable<Frame['style']>;
interface ScrollState { raf: number; from?: number; target?: number; t0?: number }
interface Track extends HTMLElement { _y?: number; _scroll?: ScrollState }
interface Wrapper extends HTMLElement { _lshow?: Frame }
interface Stage extends HTMLElement { _lshowRO?: ResizeObserver | null }
interface BackgroundCanvas extends HTMLCanvasElement { _t?: number; _drawn?: number }
interface Credits {title?: string; lyricist?: string; singer?: string; composer?: string}

// 歌词投屏：歌词解析（段落标记）+ 扩展屏渲染（主控预览与输出窗口共用）
// 渲染两种视图：scroll（当前行居中、上下渐隐滚动）/ stanza（整段显示、当前行高亮）

import { convertFileSrc } from './util.js';
import {
  looksLikeJianpuLine,
  stripJianpuPrefix,
  renderJianpuLyricLine,
} from './jianpu.js';

// ---------- 解析 ----------

// 编曲专业标签：封面首页 + Intro=前奏 V=主歌 C=副歌 Inter=间奏 E=尾奏 L=link
const SEC_TYPES = [
  { type: 'cover', label: 'T', title: '歌名页', re: /^(t|title|cover|封面|首页|题页|歌名|歌名页)$/i },
  { type: 'bible', label: '经文', title: '', re: /^(s|scripture|bible|经文|圣经|读经|经)$/i },
  { type: 'intro', label: 'Intro', title: '前奏', re: /^(intro|前奏)$/i },
  { type: 'verse', label: 'V', title: '主歌', re: /^(v|verse|主歌)$/i },
  { type: 'chorus', label: 'C', title: '副歌', re: /^(c|chorus|副歌)$/i },
  { type: 'inter', label: 'Inter', title: '间奏', re: /^(inter|interlude|间奏)$/i },
  { type: 'ending', label: 'E', title: '尾奏', re: /^(e|ending|outro|尾奏|尾声|结尾|tag)$/i },
  { type: 'link', label: 'L', title: '衔接', re: /^(l|link|衔接)$/i },
  { type: 'bridge', label: 'B', title: '桥段', re: /^(b|bridge|桥段)$/i },
  { type: 'pre', label: 'PC', title: '预副歌', re: /^(预副歌|导歌|pre[- ]?chorus|pc|p)$/i },
];

const CREDIT_LINE_RE = /^(作词|作曲|原唱|演唱|所属|歌手|词|曲)\s*[:：]/;
const EMPTY_CREDIT_RE = /^(作词|作曲|原唱|演唱|词|曲)\s*[:：]\s*$/;
const EMPTY_CREDITS_COMBO_RE = /^作词\s*[:：]\s*(作曲\s*[:：]\s*)?原唱\s*[:：]\s*$/;

export function isCoverCreditLine(line: string) {
  return CREDIT_LINE_RE.test(String(line || '').trim());
}

/** 署名行是否有实际内容（「作词：」后面有字） */
export function creditLineHasValue(line: string) {
  const s = String(line || '').trim();
  if (!CREDIT_LINE_RE.test(s)) return false;
  const val = s.replace(CREDIT_LINE_RE, '').trim();
  return !!val;
}

/** 清掉空署名行；没内容就不要占位 */
export function scrubEmptyCredits(text: string) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const s = line.trim();
      if (!s) return true;
      if (EMPTY_CREDIT_RE.test(s) || EMPTY_CREDITS_COMBO_RE.test(s)) return false;
      if (CREDIT_LINE_RE.test(s) && !creditLineHasValue(s)) return false;
      // 「作词：  原唱：」挤在一行且都没值
      if (/^(作词|作曲|原唱|演唱|词|曲)\s*[:：]/.test(s)) {
        const parts = s.split(/(?=作词|作曲|原唱|演唱)/).map((p) => p.trim()).filter(Boolean);
        if (parts.length > 1 && parts.every((p) => CREDIT_LINE_RE.test(p) && !creditLineHasValue(p))) {
          return false;
        }
      }
      return true;
    })
    .join('\n');
}

/** 封面段只保留歌名 + 有值的署名 */
export function normalizeCoverSectionText(text: string) {
  const raw = scrubEmptyCredits(text);
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  const head = (lines[i] || '').trim();
  if (!/^[[【(（]\s*(封面|首页|题页|title|cover|t)\s*[\]】)）]$/i.test(head)) {
    return raw.trim();
  }
  const out = [head];
  i += 1;
  let title = '';
  const credits = [];
  while (i < lines.length) {
    const s = lines[i].trim();
    i += 1;
    if (!s && title) break;
    if (!s) continue;
    if (/^[[【(（].*[\]】)）]$/.test(s)) {
      i -= 1;
      break;
    }
    if (isCoverCreditLine(s)) {
      if (creditLineHasValue(s)) credits.push(s);
      continue;
    }
    if (!title) title = s;
  }
  out.push(title || '未命名');
  out.push(...credits);
  const rest = lines.slice(i).join('\n').trim();
  const cover = out.join('\n');
  return rest ? `${cover}\n\n${rest}` : cover;
}

/** 生成投屏首页：歌名大字 + 作词/作曲/原唱（一段一页时作为第一页） */
export function buildCoverPage({ title = '', lyricist = '', singer = '', composer = '' } = {}) {
  const lines = ['[封面]'];
  const name = String(title || '').trim() || '未命名';
  lines.push(name);
  const ly = String(lyricist || '').trim();
  const sg = String(singer || '').trim();
  const cp = String(composer || '').trim();
  if (ly) lines.push(`作词：${ly}`);
  if (cp) lines.push(`作曲：${cp}`);
  if (sg) lines.push(`原唱：${sg}`);
  return lines.join('\n');
}

/** 去掉文首 [封面] 段，保留唱词正文 */
export function stripCoverPage(text: string) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  const head = (lines[i] || '').trim();
  if (!/^[[【(（]\s*(封面|首页|题页|title|cover|t)\s*[\]】)）]$/i.test(head)) {
    return raw.trim();
  }
  i += 1;
  while (i < lines.length) {
    const s = lines[i].trim();
    if (!s) break;
    if (/^[[【(（].*[\]】)）]$/.test(s)) break;
    i += 1;
  }
  return lines.slice(i).join('\n').trim();
}

/**
 * 保证文首有封面首页。
 * - 默认：已有封面则保留
 * - meta.refresh === true：用 meta 重写封面（搜歌谱入库 / 写首页）
 */
export function ensureCoverPage(text: string, meta: Credits & {refresh?: boolean} = {}) {
  const refresh = !!meta.refresh;
  let body = refresh ? stripCoverPage(text) : String(text || '').replace(/^\uFEFF/, '').trim();
  body = scrubEmptyCredits(body).replace(/\n{3,}/g, '\n\n').trim();
  if (!refresh && /^\s*[[【(（]\s*(封面|首页|题页|title|cover|t)\s*[\]】)）]/im.test(body)) {
    return normalizeCoverSectionText(body);
  }
  const cover = buildCoverPage(meta);
  return body ? `${cover}\n\n${body}` : cover;
}
const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 段落标记行：[C] 【V2】 [Intro] Chorus: … 返回 { type, name } 或 null */
export function parseSectionHeader(line: string) {
  const size = line.trim().match(/^\[经文\d*\]\s*@(\d{2,3})%$/);
  const s = size ? line.split('@')[0].trim() : line.trim();
  if (!s || s.length > 40) return null;
  // 支持 `[V1]` / `[V] · 1/2` / `主歌：` —— 括号内为标签，后面页码注释可忽略
  const wrapped = s.match(/^[[【(（]\s*([^\]】)）]+?)\s*[\]】)）](?:\s*[·.•\-–—]?\s*[0-9]+(?:\s*\/\s*[0-9]+)?)?\s*$/);
  const colon = /[:：]$/.test(s);
  const bracketed = !!wrapped || /^[[【(（].*[\]】)）]$/.test(s);
  const core = wrapped
    ? wrapped[1].trim()
    : s.replace(/^[[【(（]\s*|\s*[\]】)）]$/g, '').replace(/\s*[:：]$/, '').trim();
  const m = core.match(/^(.*?)\s*([0-9]+|[一二三四五六七八九])?$/);
  if (!m) return null;
  const word = m[1].trim();
  const num = m[2] ? (CN_NUM[m[2]] || +m[2]) : 0;
  const def = SEC_TYPES.find((t) => t.re.test(word));
  if (!def) return null;
  // 单字母（C / V1）必须带括号、冒号或数字，避免误判歌词
  if (word.length === 1 && !bracketed && !colon && !num) return null;
  // 编辑页显示：V 主歌 / C2 副歌 / 经文 / 经文 1
  const name = def.title
    ? `${def.label}${num ? num : ''} ${def.title}`.trim()
    : `${def.label}${num ? ` ${num}` : ''}`.trim();
  return size ? { type: def.type, name, fontPercent: +size[1] } : { type: def.type, name };
}

const LRC_TAG = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_META = /^\[(ti|ar|al|by|offset|re|ve|length):.*\]$/i;

function parseLrcTimeSec(raw: string) {
  let best = null;
  LRC_TAG.lastIndex = 0;
  let m;
  while ((m = LRC_TAG.exec(raw))) {
    const min = +m[1];
    const sec = +m[2];
    const frac = m[3] || '0';
    const ms = frac.length <= 2 ? +frac * (frac.length === 1 ? 100 : 10) : +frac;
    const t = min * 60 + sec + ms / 1000;
    if (best == null || t < best) best = t;
  }
  return best;
}

/**
 * 歌词文本 → { lines, times, secOf, sections, jianpu }
 * jianpu[i]：与 lines[i] 对齐的简谱行（无则 null）
 * 简谱写法：上一行以 @ 开头，或纯简谱记号行
 */
export function parseLyricSheet(text: string, sourceRows: SourceRow[] | null = null): LyricSheet {
  const rows = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const hasHeaders = rows.some((r) => {
    const t = r.trim();
    if (t.startsWith('@') || looksLikeJianpuLine(t)) return false;
    const head = parseSectionHeader(t);
    return head && head.type !== 'cover';
  });
  const sections: LyricSection[] = [];
  const lines: string[] = [];
  const times = [];
  const jianpu = [];
  let cur = null as LyricSection | null;
  let pendingJp = null;
  const open = (name: string, type: string) => {
    cur = { name, type, start: lines.length, end: lines.length, auto: !name };
    sections.push(cur);
  };
  let noteRow = null;
  for (const [rowIndex, raw] of rows.entries()) {
    if (LRC_META.test(raw.trim())) continue;
    const tSec = parseLrcTimeSec(raw);
    LRC_TAG.lastIndex = 0;
    const row = raw.replace(LRC_TAG, '').trim();
    if (!row) {
      if (cur && cur.end > cur.start && (!hasHeaders || cur.type === 'cover')) cur = null;
      continue;
    }
    // 简谱行：挂到下一句歌词
    if (row.startsWith('@') || looksLikeJianpuLine(row)) {
      noteRow = rowIndex;
      pendingJp = stripJianpuPrefix(row);
      continue;
    }
    const head = parseSectionHeader(row);
    if (head) {
      pendingJp = null;
      noteRow = null;
      open(head.name, head.type);
      if (head.fontPercent) cur!.fontPercent = head.fontPercent;
      continue;
    }
    if (!cur) open(hasHeaders ? '开头' : '', 'verse');
    sourceRows?.push({ rowIndex, noteRow });
    noteRow = null;
    lines.push(row);
    times.push(tSec);
    jianpu.push(pendingJp);
    pendingJp = null;
    cur!.end = lines.length;
  }
  const secs = sections.filter((s) => s.end > s.start);

  if (!hasHeaders) {
    const body = secs.filter((s) => s.type !== 'cover');
    const sig = (s: LyricSection) => lines.slice(s.start, s.end).join('\n');
    const count = new Map<string, number>();
    for (const s of body) count.set(sig(s), (count.get(sig(s)) || 0) + 1);
    const chorusNo = new Map<string, number>();
    let n = 0;
    for (const s of body) {
      const k = sig(s);
      if (count.get(k)! > 1) {
        if (!chorusNo.has(k)) chorusNo.set(k, chorusNo.size + 1);
        const c = chorusNo.get(k)!;
        s.type = 'chorus';
        s.name = c > 1 ? `副歌${c}` : '副歌';
      } else { n += 1; s.name = `第${n}段`; }
    }
  }
  const secOf = new Array<number>(lines.length).fill(0);
  secs.forEach((s, i) => { for (let k = s.start; k < s.end; k++) secOf[k] = i; });
  return {
    lines,
    times,
    jianpu,
    secOf,
    sections: secs.map(({ auto, ...section }) => section),
  };
}

export function sheetHasJianpu(sheet: LyricSheet) {
  return !!(sheet?.jianpu || []).some((x) => x && String(x).trim());
}

// ---------- 配色 ----------

function hexToHsl(hex: string | undefined) {
  const m = String(hex || '').replace('#', '').match(/^([0-9a-f]{6})$/i);
  const n = m ? parseInt(m[1], 16) : 0xc8902e;
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return { h, s: s * 100, l: l * 100 };
}

export function hslToHex(h: number, s: number, l: number) {
  h = ((h % 360) + 360) % 360; s /= 100; l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
}

/** 由一个主色生成三色深色渐变 + 高亮色（保证白字清晰） */
export function paletteFromColor(hex: string | undefined) {
  const { h, s } = hexToHsl(hex);
  const sat = Math.max(35, Math.min(80, s));
  return {
    colors: [hslToHex(h, sat, 24), hslToHex(h + 32, sat * 0.9, 16), hslToHex(h - 38, sat * 0.85, 9)],
    glow: hslToHex(h, 90, 72),
  };
}

export const LSHOW_SWATCHES = [
  { name: '暖金', color: '#c8902e' },
  { name: '深蓝', color: '#2f5fb3' },
  { name: '夜紫', color: '#7a3fc4' },
  { name: '晨光', color: '#e07a4f' },
  { name: '青绿', color: '#2aa58f' },
  { name: '酒红', color: '#a8324a' },
  { name: '松石', color: '#297888' },
  { name: '暮霞', color: '#ba5278' },
  { name: '靛青', color: '#4856b5' },
];

export function themedBackground(base:ProgramItem['bg'],theme:ProgramItem['lyricTheme']){
  const bg={...defaultLshowBg(),...base};
  if(!theme||bg.mode==='chroma')return bg;
  if(theme.gradient)Object.assign(bg,{mode:'gradient',color:theme.gradient,image:'',video:''});
  if(theme.dim!=null)bg.dim=theme.dim;
  return bg;
}

export function defaultLshowBg(): Required<NonNullable<Frame['bg']>> {
  return { mode: 'gradient', color: '#c8902e', anim: true, speed: 24, dim: 0.45, image: '', video: '', brightness:100, blur:0 };
}

// ---------- 渲染 ----------

/** 轻量内容哈希（FNV-1a 32-bit）：防止同字数不同文本被 layoutSig 误判为未变化 */
function fastTextHash(str: string) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** 影响整体结构的签名：变了才全量重建（换行与字号/颜色/字体/字距/行距/灰底框/动画/压暗均走就地无闪更新） */
function layoutSig(p: Frame) {
  const bg: SongBackground = p.bg || {};
  const st = p.style || {};
  const joined = (p.lines || []).join('\n');
  const jp = (p.jianpu || []).map((x) => x || '').join('~');
  return [
    p.songId, p.lines?.length, joined.length, fastTextHash(joined), p.view,
    bg.mode, bg.color, bg.anim, bg.speed, bg.image, bg.video,
    st.showLabel, st.showTitle, p.title,
    st.showJianpu ? 1 : 0, jp.length, jp ? fastTextHash(jp) : '',
  ].join('|');
}

function chromaKeyColor(bg: SongBackground) {
  return /^#[0-9a-fA-F]{6}$/.test(String(bg?.color || '')) ? bg.color! : '#00b140';
}

function bgHtml(bg: SongBackground, opts: RenderOptions) {
  // 直播绿幕（Chroma Key）：纯色直接打在 .lshow-bg 上（勿再套一层空 div）
  // 外屏 WebView 上「黑底容器 + 子级绿块」曾出现只剩黑底、文字仍按绿幕排版的情况
  if (bg.mode === 'chroma') {
    const keyColor = chromaKeyColor(bg);
    return `<div class="lshow-chroma-fill" style="background:${keyColor}"></div>`;
  }
  const pal = paletteFromColor(bg.color);
  const [c1, c2, c3] = pal.colors;
  const speed = Math.max(6, +bg.speed! || 24);
  const lowSpec = document.documentElement.hasAttribute('data-low-spec');
  const flow = !lowSpec && bg.anim !== false && !(bg.mode === 'image' && bg.image) && !(bg.mode === 'video' && bg.video && !opts.videoPoster) ? ' is-anim' : '';
  // 媒体底下的占位渐变和小预览限制画布大小。
  const lite = opts.videoPoster || (bg.mode === 'image' && bg.image) || (bg.mode === 'video' && bg.video) ? ' is-lite' : '';
  const grad = `<canvas class="lshow-canvas${flow}${lite}" style="position:absolute;inset:0;width:100%;height:100%;display:block" data-c1="${c1}" data-c2="${c2}" data-c3="${c3}" data-glow="${pal.glow}" data-spd="${speed}"></canvas>`;
  const dim = `<div class="lshow-dim" style="--dim:${Math.min(0.9, Math.max(0, +bg.dim! || 0))}"></div>`;
  if (bg.mode === 'image' && bg.image) {
    return `${grad}<img class="lshow-media" src="${esc(convertFileSrc(bg.image))}" draggable="false" alt="">${dim}`;
  }
  if (bg.mode === 'video' && bg.video) {
    // 仅在开启「低配模式」时跳过预览区视频解码；正常模式下监看预览与大屏保持 100% 所见即所得
    if (opts.videoPoster && lowSpec) return `${grad}${dim}<span class="lshow-badge">视频背景</span>`;
    return `${grad}<video class="lshow-media" src="${esc(convertFileSrc(bg.video))}" autoplay loop muted playsinline></video>${dim}`;
  }
  return grad;
}

const esc = (s: string | undefined) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** 当前高亮的行（每次两行时为两行，不跨段） */
export function litLines(p: Frame) {
  const a = p.active! | 0;
  if (p.view === 'page') {
    const sec = p.sections![p.secOf![a] | 0];
    if (sec) return Array.from({ length: sec.end - sec.start }, (_, k) => sec.start + k);
  }
  const out = [a];
  if (p.step === 2 && a + 1 < p.lines!.length && p.secOf![a + 1] === p.secOf![a]) out.push(a + 1);
  return out;
}

/** 歌词字体（扩展屏必须装了对应字体；没装时 CSS 回退微软雅黑） */
const LSHOW_FONTS: Record<string, string> = {
  fzchs: '"方正粗黑宋简体", "FZCuHeiSongS-B-GB"',
  yahei: '"Microsoft YaHei"',
  hei: '"SimHei", "Microsoft YaHei"',
  song: '"SimSun", "NSimSun"',
};

/** stanza / page 都是整段排版，只有 scroll 走滚动轨道 */
const isStanzaView = (p: Frame) => p.view === 'stanza' || p.view === 'page';

function buildTrack(wrap: Wrapper, p: Frame) {
  const track = wrap.querySelector<Track>('.lshow-track')!;
  if (isStanzaView(p)) {
    track.innerHTML = '';
    return;
  }
  const showJp = !!(p.style?.showJianpu);
  track.classList.toggle('is-jianpu', showJp);
  track.innerHTML = p.lines!.map((t, i) => {
    const gap = i > 0 && p.secOf![i] !== p.secOf![i - 1] ? ' sec-start' : '';
    if (showJp && (p.jianpu || [])[i]) {
      return renderJianpuLyricLine(t, p.jianpu![i], {
        index: i,
        className: `lshow-line${gap}`,
      });
    }
    return `<div class="lshow-line${gap}" data-i="${i}" data-t="${esc(t)}">${esc(t)}</div>`;
  }).join('');
}

function paintScroll(wrap: Wrapper, p: Frame, instant = false) {
  const lit = litLines(p);
  const view = wrap.querySelector<HTMLElement>('.lshow-viewport');
  const track = wrap.querySelector<Track>('.lshow-track')!;
  const rows = track.children as HTMLCollectionOf<HTMLElement>;
  const lo = lit[0], hi = lit[lit.length - 1];
  const preview = p.preview! | 0;
  const showPreview = p.autoPlay && preview > hi && preview < p.lines!.length;
  for (let i = 0; i < rows.length; i++) {
    const d = i < lo ? lo - i : i > hi ? i - hi : 0;
    (rows[i].style as {setProperty(name: '--d', value: number | string): void}).setProperty('--d', Math.min(d, 5));
    rows[i].classList.toggle('is-active', d === 0);
    rows[i].classList.toggle('is-next', showPreview && i === preview);
  }
  const a = rows[lo], b = rows[hi];
  if (!a || !view) return;
  const mid = (a.offsetTop + b.offsetTop + b.offsetHeight) / 2;
  // 宽屏（如 2048×896）高度紧张：当前行放正中；16:9 略偏上更符合视线
  const center = wrap.classList.contains('is-wide') ? 0.5 : 0.46;
  scrollTrackTo(track, view.clientHeight * center - mid, instant);
}

/**
 * 歌词滚动：JS 逐帧驱动，每帧都对齐到屏幕物理像素。
 * 不用 CSS transform 过渡——过渡中途是小数像素，GPU 插值把文字层摆到小数位置会发虚，
 * 每帧虚实不同 = 字在闪（Windows 125%/150% 缩放下尤其明显）
 */
const SCROLL_MS = 500;
const easeOut = (k: number) => 1 - Math.pow(1 - k, 3);
function snapPx(v: number) {
  const dpr = Number(document.getElementById('scene')?.dataset.pixelRatio) || window.devicePixelRatio || 1;
  return Math.round(v * dpr) / dpr;
}
function setTrackY(track: Track, y: number) {
  track._y = y;
  track.style.transform = `translate3d(0, ${snapPx(y)}px, 0)`;
}
function scrollTrackTo(track: Track, target: number, instant = false) {
  target = snapPx(target);
  const st: ScrollState = track._scroll || (track._scroll = { raf: 0 });
  if (st.target === target && (st.raf || track._y === target)) return;
  st.target = target;
  if (instant || track._y == null || track.dataset.instant === '1' || track.closest('#scene.reduced')) {
    cancelAnimationFrame(st.raf); st.raf = 0;
    setTrackY(track, target);
    return;
  }
  st.from = track._y;
  st.t0 = performance.now();
  if (st.raf) return;
  const step = (now: number) => {
    const k = Math.min(1, (now - st.t0!) / SCROLL_MS);
    setTrackY(track, st.from! + (st.target! - st.from!) * easeOut(k));
    if (k < 1 && track.isConnected) st.raf = requestAnimationFrame(step);
    else { st.raf = 0; if (track.isConnected) setTrackY(track, st.target!); }
  };
  st.raf = requestAnimationFrame(step);
}

function paintStanza(wrap: Wrapper, p: Frame, force: boolean) {
  const box = wrap.querySelector<HTMLElement>('.lshow-stanza')!;
  const si = p.secOf![p.active! | 0] | 0;
  const sec = p.sections![si];
  if (!sec) { box.innerHTML = ''; return; }
  const n = sec.end - sec.start;
  const showJp = !!(p.style?.showJianpu) && sec.type !== 'cover';
  // 从机已将四句分成两组。用实际字体测量，尽量让每组各占一排。
  box.classList.toggle('fit-pair-rows', p.style?.chromaLayout === 'pair' &&
    n === 2 && sec.type !== 'bible' && sec.type !== 'cover' && !showJp);
  // 宽屏且段落较长：两栏排布；简谱模式不拆栏，谱词对齐更稳
  const cols = wrap.classList.contains('is-wide') && n > 4 && !showJp;
  const layoutKey = `${p.songId || ''}|${si}|${cols}|${sec.type || ''}|jp${showJp ? 1 : 0}`;
  if (force || box.dataset.sec !== layoutKey) {
    box.dataset.sec = layoutKey;
    box.classList.toggle('cols-2', cols && sec.type !== 'cover');
    box.classList.toggle('is-cover', sec.type === 'cover');
    box.classList.toggle('is-jianpu', showJp);
    box.style.setProperty('--rows', String(Math.ceil(n / 2)));
    if (sec.type === 'cover') {
      const chunk = p.lines!.slice(sec.start, sec.end);
      let titleDone = false;
      let gapAdded = false;
      const parts: string[] = [];
      chunk.forEach((t, k) => {
        const credit = isCoverCreditLine(t);
        if (credit && !creditLineHasValue(t)) return;
        const role = credit || titleDone ? 'is-cover-meta' : 'is-cover-title';
        if (!credit) titleDone = true;
        if (credit && !gapAdded) {
          parts.push('<div class="lshow-cover-gap" aria-hidden="true"></div>');
          gapAdded = true;
        }
        parts.push(`<div class="lshow-sline ${role}" data-i="${sec.start + k}" data-t="${esc(t)}" style="--k:${k}">${esc(t)}</div>`);
      });
      box.innerHTML = parts.join('');
      fitStanza(box, 0.72);
    } else if (showJp) {
      box.innerHTML = p.lines!.slice(sec.start, sec.end)
        .map((t, k) => renderJianpuLyricLine(t, (p.jianpu || [])[sec.start + k], {
          index: sec.start + k,
          k,
        })).join('');
      fitStanza(box, 0.42);
    } else {
      box.innerHTML = p.lines!.slice(sec.start, sec.end)
        .map((t, k) => `<div class="lshow-sline" data-i="${sec.start + k}" data-t="${esc(t)}" style="--k:${k}">${esc(t)}</div>`).join('');
      fitStanza(box);
    }
    box.classList.remove('is-in');
    void box.offsetWidth;
    box.classList.add('is-in');
  }
  const lit = new Set(litLines(p));
  const preview = p.preview! | 0;
  const showPreview = p.autoPlay && preview >= 0 && !lit.has(preview);
  for (const el of box.children as HTMLCollectionOf<HTMLElement>) {
    const i = +el.dataset.i!;
    el.classList.toggle('is-active', lit.has(i));
    el.classList.toggle('is-next', showPreview && i === preview);
  }
}

/**
 * 段落超框时用二分查找求出「恰好能完整放进画面」的最大缩放系数：
 * 保证拖动字号滑条增大时严格单调递增（拉到最大时顶格停在最大可读字号，绝不会突然变小）。
 */
function fitStanza(box: HTMLElement, minFit = 0.45) {
  box.style.setProperty('--sfit', '1');
  const kids = ([...box.children] as HTMLElement[]).filter((el) => !el.classList.contains('lshow-cover-gap'));
  if (!kids.length || !(box.clientHeight > 0)) return;
  const wrap = box.closest('.out-lshow');
  const checkWidth = !!wrap?.classList.contains('is-chroma-pair');
  const effectiveMin = checkWidth ? Math.min(minFit, 0.32) : minFit;
  let availW = box.clientWidth;
  if (checkWidth && availW > 0) {
    try {
      const cs = getComputedStyle(box);
      const padH = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      if (padH > 0 && padH < availW) availW -= padH;
    } catch { /* ignore */ }
  }
  const fits = (keepRows: boolean) => {
    let top = Infinity, bottom = -Infinity, maxW = 0;
    for (const el of kids) {
      // 字形可能略超出行框，scrollHeight 会把单行误判为折行，导致短句也被缩小。
      if (keepRows && el.offsetHeight > parseFloat(getComputedStyle(el).lineHeight) + 1) return false;
      top = Math.min(top, el.offsetTop);
      bottom = Math.max(bottom, el.offsetTop + el.offsetHeight);
      if (checkWidth) maxW = Math.max(maxW, el.scrollWidth || el.offsetWidth || 0);
    }
    const hOk = (bottom - top) <= box.clientHeight + 2;
    const wOk = !checkWidth || !(availW > 0) || maxW <= availW + 2;
    return hOk && wOk;
  };
  let keepRows = checkWidth && box.classList.contains('fit-pair-rows');
  if (fits(keepRows)) return;
  let lo = effectiveMin, hi = 1;
  if (keepRows) {
    // 低于画面高度的 3.5% 时优先折行，避免为了两排把字缩得过小。
    const font = parseFloat(getComputedStyle(kids[0]).fontSize);
    const floor = Math.min(1, Math.max(lo, wrap!.clientHeight * 0.035 / font));
    box.style.setProperty('--sfit', String(floor));
    if (fits(true)) lo = floor;
    else {
      keepRows = false;
      box.style.setProperty('--sfit', '1');
      if (fits(false)) return;
    }
  }
  for (let step = 0; step < 8; step++) {
    const mid = (lo + hi) / 2;
    box.style.setProperty('--sfit', String(mid));
    if (fits(keepRows)) lo = mid;
    else hi = mid;
  }
  box.style.setProperty('--sfit', String(lo));
}

function refitStanza(wrap: Wrapper) {
  const box = wrap.querySelector<HTMLElement>('.lshow-stanza')!;
  if (box && wrap.classList.contains('view-stanza')) {
    fitStanza(box, box.classList.contains('is-cover') ? 0.55 : 0.45);
  }
}

function paintLabel(wrap: Wrapper, p: Frame) {
  const el = wrap.querySelector<HTMLElement>('.lshow-label');
  if (!el) return;
  const sec = p.sections![p.secOf![p.active! | 0] | 0];
  // 封面页不显示「T 封面」角标，避免压住大歌名
  const name = sec?.type === 'cover' ? '' : (sec?.name || '');
  if (el.textContent === name) return;
  el.textContent = name;
  el.classList.remove('is-in');
  void el.offsetWidth;
  if (name) el.classList.add('is-in');
}

/** 宽高比 ≥ 1.9（如 2048×896 的长条屏）走宽屏排版 */
const WIDE_RATIO = 1.9;

function mediaFilter(bg:SongBackground) {
  const light=Math.min(150,Math.max(40,Number(bg.brightness)||100));
  const blur=Math.min(30,Math.max(0,Number(bg.blur)||0));
  return {filter:[light===100?'':'brightness('+light+'%)',blur?'blur('+blur/10+'cqh)':''].filter(Boolean).join(' '),
    scale:blur?String(1+blur*0.006):''};
}

function paint(wrap: Wrapper, p: Frame, force: boolean = false, instantScroll = false) {
  const media=wrap.querySelector<HTMLElement>('.lshow-media');
  if (media) Object.assign(media.style,mediaFilter(p.bg||{}));
  const w = wrap.clientWidth, h = wrap.clientHeight;
  if (h > 0) wrap.classList.toggle('is-wide', w / h >= WIDE_RATIO);
  if (isStanzaView(p)) paintStanza(wrap, p, force);
  else paintScroll(wrap, p, instantScroll);
  paintLabel(wrap, p);
  wrap._lshow = p;
}

// ---------- 背景绘制（canvas） ----------

function hexRgb(hex: string | undefined) {
  const n = parseInt(String(hex).replace('#', ''), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgba = (c: number[], a: number) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const mix = (a: number[], b: number[], k: number) => a.map((v, i) => Math.round(v * k + b[i] * (1 - k)));
/** 0→1→0 的往返缓动，等同 CSS ease-in-out alternate */
const swing = (t: number, period: number) => (1 - Math.cos((Math.PI * t) / period)) / 2;

function sizeBgCanvas(cv: BackgroundCanvas) {
  // 外屏有独立的场景缩放，按最终物理像素绘制，避免把渐变的抖色点放大成网格。
  const { width: w, height: h } = cv.getBoundingClientRect();
  if (!(w > 0 && h > 0)) return false;
  const limit = cv.classList.contains('is-lite') ? 960 :
    document.documentElement.hasAttribute('data-low-spec') ? 1920 : 3840;
  const scale = Math.min(window.devicePixelRatio || 1, limit / Math.max(w, h),
    Math.sqrt((limit * limit * 9 / 16) / (w * h)));
  const W = Math.max(2, Math.round(w * scale)), H = Math.max(2, Math.round(h * scale));
  if (cv.width !== W) cv.width = W;
  if (cv.height !== H) cv.height = H;
  return true;
}

function drawBg(cv: BackgroundCanvas, t: number) {
  const g = cv.getContext('2d', { alpha: false })!;
  const W = cv.width, H = cv.height;
  const c1 = hexRgb(cv.dataset.c1), c2 = hexRgb(cv.dataset.c2), c3 = hexRgb(cv.dataset.c3);
  const glow = hexRgb(cv.dataset.glow);
  const P = Math.max(6, +cv.dataset.spd! || 24);

  // 底色：125° 渐变铺在 3 倍大的虚拟面上缓慢平移（与原 CSS 效果一致）
  const u = swing(t, P);
  const vx = -2 * W * u, vy = -2 * H * (0.4 + 0.2 * u), vw = 3 * W, vh = 3 * H;
  const rad = (125 * Math.PI) / 180;
  const dx = Math.sin(rad), dy = -Math.cos(rad);
  const len = Math.abs(vw * dx) + Math.abs(vh * dy);
  const cx = vx + vw / 2, cy = vy + vh / 2;
  const lg = g.createLinearGradient(cx - (dx * len) / 2, cy - (dy * len) / 2, cx + (dx * len) / 2, cy + (dy * len) / 2);
  lg.addColorStop(0, rgba(c1, 1)); lg.addColorStop(0.35, rgba(c2, 1));
  lg.addColorStop(0.65, rgba(c3, 1)); lg.addColorStop(1, rgba(c1, 1));
  g.globalCompositeOperation = 'source-over';
  g.fillStyle = lg;
  g.fillRect(0, 0, W, H);

  // 两团柔光
  const blob = (x: number, y: number, r: number, col: number[], a: number) => {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, rgba(col, a));
    rg.addColorStop(0.15, rgba(col, a * 0.93));
    rg.addColorStop(0.35, rgba(col, a * 0.69));
    rg.addColorStop(0.58, rgba(col, a * 0.34));
    rg.addColorStop(0.8, rgba(col, a * 0.09));
    rg.addColorStop(1, rgba(col, 0));
    g.fillStyle = rg;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  };
  const u1 = swing(t, P * 1.3), u2 = swing(t, P * 1.7);
  blob(W * (0.2 + 0.3 * u1), W * 0.05 + H * 0.18 * u1, W * 0.45, c2, 0.55);
  blob(W * (0.9 - 0.26 * u2), H * (0.82 - 0.2 * u2), W * 0.48, mix(glow, c1, 0.45), 0.46);
}

/** 所有动态背景共用一个 rAF 循环；画布离开页面自动移除。
 * 每块画布自己累计时间，单帧最多前进 50ms：偶尔掉帧时背景只是慢一拍，不会突然跳一截 */
const bgSet = new Set<BackgroundCanvas>();
let bgRaf = 0;
let bgLast = 0;
/** 仅降低慢速背景的重绘频率，歌词动画和时间累积仍跟随 rAF。 */
function bgLoop(now: number) {
  bgRaf = 0;
  const dt = bgLast ? Math.min(50, Math.max(0, now - bgLast)) : 16;
  bgLast = now;
  for (const cv of bgSet) {
    if (!cv.isConnected) { bgSet.delete(cv); continue; }
    if (cv.closest('#scene.reduced')) continue;
    cv._t = (cv._t || 0) + dt / 1000;
    const interval = cv.classList.contains('is-lite') || cv.width * cv.height > 2560 * 1440 ? 66 : 33;
    if (cv._drawn != null && now - cv._drawn < interval) continue;
    cv._drawn = now;
    if (sizeBgCanvas(cv)) drawBg(cv, cv._t);
  }
  if (bgSet.size) bgRaf = requestAnimationFrame(bgLoop);
  else bgLast = 0;
}

/** 背景整页重建（换歌 / 改样式）时沿用上一块画布的进度，动画不会从头跳 */
let bgCarryT = 0;
const observedScenes = new WeakSet<Element>();

function startBg(wrap: Wrapper) {
  const cv = wrap.querySelector<BackgroundCanvas>('.lshow-canvas');
  if (!cv) return;
  // 固定输出规格下，切全屏可能只改变场景 transform，ResizeObserver 不会触发。
  const scene = cv.closest('#scene');
  if (scene && !observedScenes.has(scene)) {
    observedScenes.add(scene);
    scene.addEventListener('layout', () => redrawStaticBg(scene));
  }
  if (cv.classList.contains('is-anim')) {
    if (!cv.classList.contains('is-lite')) {
      // 接上旧画布的进度
      for (const old of bgSet) if (!old.classList.contains('is-lite') && old._t) bgCarryT = Math.max(bgCarryT, old._t);
      cv._t = bgCarryT;
    }
    bgSet.add(cv);
    if (!bgRaf) bgRaf = requestAnimationFrame(bgLoop);
  }
  // 静态（或首帧）立即画一张，避免出现一帧空白
  if (sizeBgCanvas(cv)) drawBg(cv, cv._t || 0);
}

function redrawStaticBg(wrap: Element) {
  const cv = wrap.querySelector<BackgroundCanvas>('.lshow-canvas');
  if (cv && !cv.classList.contains('is-anim') && sizeBgCanvas(cv)) drawBg(cv, 0);
}

const ANIM_CLASSES = ['anim-fade', 'anim-rise', 'anim-zoom', 'anim-blur', 'anim-stagger', 'anim-none'];
const FX_CLASSES = ['fx-depth', 'fx-stroke', 'fx-band', 'fx-glow'];

function lyricScale(style: Style, isChroma: boolean) {
  return String(Math.min(2.4, Math.max(isChroma ? 0.6 : 0.7, +style.scale! || 1)));
}

/** 原地更新纯样式 CSS 变量与类名（颜色/字号/字体/字距/行距/绿幕灰底框/动画/压暗），不拆 DOM、不重播入场动画，彻底消除闪动 */
function applyLiveStyle(wrap: Wrapper, p: Frame) {
  const st = p.style || {};
  const isChroma = (p.bg?.mode || '') === 'chroma';
  const nextScale = lyricScale(st, isChroma);
  const rawCoverScale = Number(st.coverScale);
  const nextCoverScale = Number.isFinite(rawCoverScale) && rawCoverScale > 0
    ? String(Math.min(2.4, Math.max(0.7, rawCoverScale)))
    : '';
  const nextColor = /^#[0-9a-fA-F]{6}$/.test(String(st.textColor || '')) ? st.textColor! : '#ffffff';
  const nextFont = LSHOW_FONTS[st.font!] || LSHOW_FONTS.fzchs;
  const nextLetter = `${Math.min(0.4, Math.max(0, +st.letterSpacing! || 0))}em`;
  const nextLine = String(Math.min(2.4, Math.max(1, +st.lineHeight! || 1.35)));
  const nextBottom = `${Math.min(30, Math.max(0, Number.isFinite(+st.chromaBottom!) ? +st.chromaBottom! : 4.5))}cqh`;
  const anim = ['fade', 'rise', 'zoom', 'blur', 'stagger', 'none'].includes(st.anim!) ? st.anim : 'fade';

  const metricsChanged =
    wrap._lshow?.style?.chromaLayout !== st.chromaLayout ||
    wrap.classList.contains('has-chroma-box') !== (isChroma && !!st.chromaBox) ||
    wrap.style.getPropertyValue('--lscale') !== nextScale ||
    wrap.style.getPropertyValue('--lcover-scale') !== nextCoverScale ||
    wrap.style.getPropertyValue('--lfont') !== nextFont ||
    wrap.style.getPropertyValue('--lletter') !== nextLetter ||
    wrap.style.getPropertyValue('--lline') !== nextLine;

  wrap.style.setProperty('--lscale', nextScale);
  if (nextCoverScale) wrap.style.setProperty('--lcover-scale', nextCoverScale);
  else wrap.style.removeProperty('--lcover-scale');
  wrap.style.setProperty('--lcolor', nextColor);
  wrap.style.setProperty('--lfont', nextFont);
  wrap.style.setProperty('--lletter', nextLetter);
  wrap.style.setProperty('--lline', nextLine);
  wrap.style.setProperty('--lbottom', nextBottom);
  wrap.classList.toggle('has-chroma-box', isChroma && !!st.chromaBox);
  wrap.classList.toggle('is-chroma-pair', isChroma && (st.chromaLayout === 'pair' || st.chromaLayout === 'single'));
  wrap.classList.toggle('valign-top', !isChroma && st.valign === 'top');
  wrap.classList.toggle('valign-upper', !isChroma && st.valign === 'upper');
  const fx = ['depth', 'stroke', 'band', 'glow'].includes(st.textFx!) ? st.textFx : 'depth';
  const fxCls = `fx-${fx}`;
  if (!wrap.classList.contains(fxCls)) {
    wrap.classList.remove(...FX_CLASSES);
    wrap.classList.add(fxCls);
  }

  const animCls = `anim-${anim}`;
  if (!wrap.classList.contains(animCls)) {
    wrap.classList.remove(...ANIM_CLASSES);
    wrap.classList.add(animCls);
  }

  const dimEl = wrap.querySelector<HTMLElement>('.lshow-dim');
  if (dimEl && p.bg) {
    dimEl.style.setProperty('--dim', String(Math.min(0.9, Math.max(0, +p.bg.dim! || 0))));
  }
  return metricsChanged;
}

/** 同一首歌时原地更新高亮行与字号/颜色/字体/样式（不重建 DOM、不打断背景动画、不闪动）。成功返回 true */
export function updateLyricShowInPlace(stage: Stage, p: Frame) {
  const wrap = stage.querySelector<Wrapper>('.out-lshow');
  if (!wrap || wrap.dataset.sig !== layoutSig(p)) return false;
  const metricsChanged = applyLiveStyle(wrap, p);
  paint(wrap, p, false, metricsChanged);
  if (metricsChanged && isStanzaView(p)) {
    refitStanza(wrap);
  }
  return true;
}

/**
 * 绿幕换歌软切换：保留 .lshow-bg 绿底不拆 DOM，只换歌词内容。
 * 避免「清空舞台 → 黑底/淡入」导致导播台抠像闪一下。
 */
export function rebuildLyricShowKeepChroma(stage: Stage, p: Frame) {
  const wrap = stage.querySelector<Wrapper>('.out-lshow');
  if (!wrap?.classList.contains('is-chroma')) return false;
  const bg = p.bg || defaultLshowBg();
  if (bg.mode !== 'chroma') return false;

  const st = p.style || {};
  const chromaCol = chromaKeyColor(bg);
  const anim = ['fade', 'rise', 'zoom', 'blur', 'stagger', 'none'].includes(st.anim!) ? st.anim : 'fade';
  const fx = ['depth', 'stroke', 'band', 'glow'].includes(st.textFx!) ? st.textFx : 'depth';
  const hasChromaBox = !!st.chromaBox;
  const isChromaPair = st.chromaLayout === 'pair' || st.chromaLayout === 'single';

  wrap.className = `out-lshow view-${isStanzaView(p) ? 'stanza' : 'scroll'}${p.view === 'page' ? ' is-page' : ''} is-chroma${hasChromaBox ? ' has-chroma-box' : ''}${isChromaPair ? ' is-chroma-pair' : ''} fx-${fx} anim-${anim}`;
  wrap.dataset.sig = layoutSig(p);
  wrap.style.setProperty('--lscale', lyricScale(st, true));
  const initCoverScale = Number(st.coverScale);
  if (Number.isFinite(initCoverScale) && initCoverScale > 0) {
    wrap.style.setProperty('--lcover-scale', String(Math.min(2.4, Math.max(0.7, initCoverScale))));
  }
  wrap.style.setProperty('--lcolor', /^#[0-9a-fA-F]{6}$/.test(String(st.textColor || '')) ? st.textColor! : '#ffffff');
  wrap.style.setProperty('--chroma', chromaCol);
  wrap.style.setProperty('--glow', 'none');
  wrap.style.background = chromaCol;
  wrap.style.setProperty('--lfont', LSHOW_FONTS[st.font!] || LSHOW_FONTS.fzchs);
  wrap.style.setProperty('--lletter', `${Math.min(0.4, Math.max(0, +st.letterSpacing! || 0))}em`);
  wrap.style.setProperty('--lline', String(Math.min(2.4, Math.max(1, +st.lineHeight! || 1.35))));
  wrap.style.setProperty('--lbottom', `${Math.min(30, Math.max(0, Number.isFinite(+st.chromaBottom!) ? +st.chromaBottom! : 4.5))}cqh`);

  // 背景层不动；标题/标签在绿幕模式不显示
  wrap.querySelector<HTMLElement>('.lshow-title')?.remove();
  wrap.querySelector<HTMLElement>('.lshow-label')?.remove();
  const bgEl = wrap.querySelector<HTMLElement>('.lshow-bg');
  if (bgEl) {
    bgEl.style.background = chromaCol;
    const fill = bgEl.querySelector<HTMLElement>('.lshow-chroma-fill');
    if (fill) fill.style.background = chromaCol;
  }

  let viewport = wrap.querySelector<HTMLElement>('.lshow-viewport');
  if (!viewport) {
    viewport = document.createElement('div');
    viewport.className = 'lshow-viewport';
    viewport.innerHTML = '<div class="lshow-track"></div>';
    wrap.appendChild(viewport);
  }
  let stanza = wrap.querySelector<HTMLElement>('.lshow-stanza');
  if (!stanza) {
    stanza = document.createElement('div');
    stanza.className = 'lshow-stanza';
    wrap.appendChild(stanza);
  }

  buildTrack(wrap, p);
  const track = wrap.querySelector<Track>('.lshow-track')!;
  if (track) track.dataset.instant = '1';
  // 换歌时段落入场动画会让字淡入，绿底保持；强制重画段落
  if (stanza) delete stanza.dataset.sec;
  paint(wrap, p, true);
  requestAnimationFrame(() => {
    paint(wrap, wrap._lshow!, false);
    refitStanza(wrap);
    if (track) requestAnimationFrame(() => { delete track.dataset.instant; });
  });
  return true;
}

/** 按舞台容器分别挂载 ResizeObserver，避免小预览/背景选择器把主预览的观察器断开 */

export function renderLyricShowInto(stage: Stage, p: Frame, opts: RenderOptions = {}) {
  const bg = p.bg || defaultLshowBg();
  const st = p.style || {};
  const wrap: Wrapper = document.createElement('div');
  const anim = ['fade', 'rise', 'zoom', 'blur', 'stagger', 'none'].includes(st.anim!) ? st.anim : 'fade';
  const isChroma = bg.mode === 'chroma';
  const hasChromaBox = isChroma && !!st.chromaBox;
  const isChromaPair = isChroma && (st.chromaLayout === 'pair' || st.chromaLayout === 'single');
  const valignCls = !isChroma && (st.valign === 'top' || st.valign === 'upper') ? ` valign-${st.valign}` : '';
  const fx = ['depth', 'stroke', 'band', 'glow'].includes(st.textFx!) ? st.textFx : 'depth';
  const chromaCol = isChroma ? chromaKeyColor(bg) : '';
  wrap.className = `out-lshow view-${isStanzaView(p) ? 'stanza' : 'scroll'}${p.view === 'page' ? ' is-page' : ''}${isChroma ? ' is-chroma' : ''}${hasChromaBox ? ' has-chroma-box' : ''}${isChromaPair ? ' is-chroma-pair' : ''}${valignCls} fx-${fx} anim-${anim}`;
  wrap.dataset.sig = layoutSig(p);
  wrap.style.setProperty('--lscale', lyricScale(st, isChroma));
  const initCoverScale = Number(st.coverScale);
  if (Number.isFinite(initCoverScale) && initCoverScale > 0) {
    wrap.style.setProperty('--lcover-scale', String(Math.min(2.4, Math.max(0.7, initCoverScale))));
  }
  wrap.style.setProperty('--lcolor', /^#[0-9a-fA-F]{6}$/.test(String(st.textColor || '')) ? st.textColor! : '#ffffff');
  wrap.style.setProperty('--chroma', chromaCol || '#00b140');
  wrap.style.setProperty('--glow', isChroma ? 'none' : paletteFromColor(bg.color).glow);
  if (isChroma) {
    wrap.style.background = chromaCol;
  }
  wrap.style.setProperty('--lfont', LSHOW_FONTS[st.font!] || LSHOW_FONTS.fzchs);
  const letter = Math.min(0.4, Math.max(0, +st.letterSpacing! || 0));
  const lineH = Math.min(2.4, Math.max(1, +st.lineHeight! || 1.35));
  wrap.style.setProperty('--lletter', `${letter}em`);
  wrap.style.setProperty('--lline', String(lineH));
  wrap.style.setProperty('--lbottom', `${Math.min(30, Math.max(0, Number.isFinite(+st.chromaBottom!) ? +st.chromaBottom! : 4.5))}cqh`);
  wrap.innerHTML = `
    <div class="lshow-bg">${bgHtml(bg, opts)}</div>
    ${st.showTitle && !isChroma ? `<div class="lshow-title">${esc(p.title)}</div>` : ''}
    ${st.showLabel !== false && !isChroma ? '<div class="lshow-label"></div>' : ''}
    <div class="lshow-viewport"><div class="lshow-track"></div></div>
    <div class="lshow-stanza"></div>`;
  stage.appendChild(wrap);
  buildTrack(wrap, p);
  startBg(wrap);
  // 首帧不做滚动动画，直接定位
  const track = wrap.querySelector<Track>('.lshow-track')!;
  track.dataset.instant = '1';
  paint(wrap, p, true);
  requestAnimationFrame(() => {
    paint(wrap, wrap._lshow!, false);
    requestAnimationFrame(() => { delete track.dataset.instant; });
  });
  // 窗口尺寸变化（拖到投影 / 全屏）后重新居中。
  // 全量重建会把旧 wrap 移出 DOM：按 stage 容器单独持有 RO，重建前断开旧的防止泄漏，且不互相踩踏。
  if (stage._lshowRO) {
    try { stage._lshowRO.disconnect(); } catch { /* ignore */ }
  }
  const ro = new ResizeObserver(() => {
    if (!wrap.isConnected) {
      ro.disconnect();
      if (stage._lshowRO === ro) stage._lshowRO = null;
      return;
    }
    paint(wrap, wrap._lshow!);
    refitStanza(wrap);
    redrawStaticBg(wrap);
  });
  ro.observe(wrap);
  stage._lshowRO = ro;
  // 字体加载完字宽会变，整段排版重新量一次
  document.fonts?.ready.then(() => { if (wrap.isConnected) refitStanza(wrap); });
}

/** 节目单缩略：抽第一段可见歌词（跳过空封面署名） */
export function lyricPreviewSnippet(text: string, { maxLines = 3, maxChars = 72 } = {}) {
  const sheet = parseLyricSheet(text || '');
  if (!sheet.lines.length) return '';
  let sec = sheet.sections.find((s) => s.type !== 'cover' && s.end > s.start)
    || sheet.sections[0]
    || null;
  const lines = sec
    ? sheet.lines.slice(sec.start, sec.end)
    : sheet.lines;
  const picked = [];
  for (const ln of lines) {
    const t = String(ln || '').trim();
    if (!t) continue;
    if (isCoverCreditLine(t) && !creditLineHasValue(t)) continue;
    picked.push(t);
    if (picked.length >= maxLines) break;
  }
  let out = picked.join('　');
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1)}…`;
  return out;
}

/**
 * 节目单网格：16:9 歌词预览（同现场大屏风格，缩略静态）
 * item: { name/title, text, bg }
 */
export function mountLyricsPreview(el: HTMLElement, item: ProgramItem) {
  if (!el || !item) return false;
  const keep = [...el.querySelectorAll('.pg-corner-num, .pg-corner-tag, .pg-hover-bar, .pg-remain, .pg-cue')];
  el.innerHTML = '';
  const stage = document.createElement('div');
  stage.className = 'pg-lyrics-thumb';

  const title = String(item.name || item.title || '歌词').trim() || '歌词';
  const sheet = parseLyricSheet(item.text || '');
  const bg = themedBackground(item.bg,item.lyricTheme);
  const custom=item.lyricTheme?.style;
  const pal = paletteFromColor(bg.color || '#c8902e');
  const [c1, c2, c3] = pal.colors;

  // 优先展示第一段唱词；没有则展示封面歌名
  let sec = sheet.sections.find((s) => s.type !== 'cover' && s.end > s.start) || null;
  let bodyLines = [];
  let isCover = false;
  if (sec) {
    bodyLines = sheet.lines.slice(sec.start, sec.end)
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 4);
  } else {
    const cover = sheet.sections.find((s) => s.type === 'cover');
    if (cover) {
      isCover = true;
      bodyLines = sheet.lines.slice(cover.start, cover.end)
        .map((t) => String(t || '').trim())
        .filter((t) => t && !(isCoverCreditLine(t) && !creditLineHasValue(t)))
        .slice(0, 3);
    } else {
      bodyLines = sheet.lines.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 4);
    }
  }
  if (!bodyLines.length) bodyLines = [title];

  const secLabel = isCover
    ? ''
    : (sec?.name || (sheet.sections.length > 1 ? `共 ${sheet.sections.length} 段` : ''));

  // 缩略图字号按容器比例（cqh）跟随原版 PPT 字号或用户全局歌词字号，与旁边 PPT 卡片视觉一致
  let globalScale = 1;
  try {
    const saved = JSON.parse(localStorage.getItem('sp.lyrics.style') || 'null');
    if (saved && Number(saved.scale) > 0) globalScale = Number(saved.scale);
  } catch { /* ignore */ }
  const rawScale = custom?.scale??(Number(item.fontScale) > 0 ? Number(item.fontScale) : globalScale);
  const thumbScale = Math.min(1.55, Math.max(0.75, rawScale));
  const rawCover = Number(item.coverScale) > 0 ? Number(item.coverScale) : Math.min(1.35, thumbScale);
  const thumbCoverScale = Math.min(1.55, Math.max(0.85, rawCover));
  stage.style.setProperty('--tscale', String(thumbScale));
  stage.style.setProperty('--tcover-scale', String(thumbCoverScale));

  const isChroma = bg.mode === 'chroma';
  const chromaCol = /^#[0-9a-fA-F]{6}$/.test(String(bg.color || '')) ? bg.color! : '#00b140';
  let bgLayer = isChroma
    ? `<div class="pg-lyrics-thumb-grad" style="background:${chromaCol}"></div>`
    : `<div class="pg-lyrics-thumb-grad" style="background:linear-gradient(135deg,${c1},${c2},${c3})"></div>`;
  if (!isChroma && bg.mode === 'image' && bg.image) {
    bgLayer += `<img class="pg-lyrics-thumb-media" src="${esc(convertFileSrc(bg.image))}" alt="" draggable="false">`;
  }
  const dim = isChroma ? 0 : Math.min(0.85, Math.max(0, Number(bg.dim ?? 0.45)));

  // 封面页只展示干净歌名 + 署名，不重复显示两遍歌名；展开后的单段页底部已有标题，缩略图留给大字歌词
  const coverTitle = isCover ? (bodyLines[0] || title) : title;
  const renderBodyLines = isCover ? bodyLines.slice(1) : bodyLines;
  const showTitleRow = isCover || !Number.isInteger(item.sectionIndex);

  stage.innerHTML = `
    ${bgLayer}
    ${dim > 0 ? `<div class="pg-lyrics-thumb-dim" style="--dim:${dim}"></div>` : ''}
    <div class="pg-lyrics-thumb-frame${isCover ? ' is-cover' : ''}${isChroma ? ' is-chroma' : ''}">
      ${isChroma ? '<div class="pg-lyrics-thumb-label">🟢 直播绿幕</div>' : (secLabel ? `<div class="pg-lyrics-thumb-label">${esc(secLabel)}</div>` : '')}
      ${showTitleRow ? `<div class="pg-lyrics-thumb-title">${esc(coverTitle)}</div>` : ''}
      ${renderBodyLines.length ? `<div class="pg-lyrics-thumb-body">${renderBodyLines.map((t) => `<div>${esc(t)}</div>`).join('')}</div>` : ''}
    </div>`;

  if(custom){
    const frame=stage.querySelector<HTMLElement>('.pg-lyrics-thumb-frame')!;
    const body=frame.querySelector<HTMLElement>('.pg-lyrics-thumb-body');
    if(custom.textColor)frame.style.color=custom.textColor;
    if(custom.font)frame.style.fontFamily=LSHOW_FONTS[custom.font]||'';
    if(custom.showLabel===false&&!isChroma)frame.querySelector('.pg-lyrics-thumb-label')?.remove();
    if(custom.valign==='upper'||custom.valign==='top')frame.style.transform='translateY('+(custom.valign==='top'?-14:-7)+'%)';
    if(body&&custom.lineHeight)body.style.lineHeight=String(custom.lineHeight);
    if(body&&custom.letterSpacing!=null)body.style.letterSpacing=custom.letterSpacing+'em';
  }
  const photo=stage.querySelector<HTMLElement>(".pg-lyrics-thumb-media");
  if(photo) Object.assign(photo.style,mediaFilter(bg));
  el.appendChild(stage);
  for (const node of keep) el.appendChild(node);
  return true;
}
