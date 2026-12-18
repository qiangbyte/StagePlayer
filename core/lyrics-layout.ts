import type {LyricSheet, LyricSection, SourceRow} from './lyrics-show-render.js';
import type {LibrarySong} from './lyrics-show.js';

type Song = Partial<Pick<LibrarySong, 'title' | 'text' | 'bg' | 'origBg' | 'layout' | 'order'>>;
type LayoutSheet = LyricSheet & {sourceLine: number[]};

import { defaultLshowBg, parseLyricSheet, parseSectionHeader } from './lyrics-show-render.js';
import { splitLongSubtitleLine } from './score-lyrics-format.js';

export function validOrder(song: Song | null, raw: LyricSheet) {
  const order = song?.order;
  if (!Array.isArray(order?.sections) || !Array.isArray(order.sequence) || !order.sequence.length ||
      order.sections.length !== raw.sections.length ||
      !order.sections.every((name,i) => name === raw.sections[i].name) ||
      !order.sequence.every(i => Number.isInteger(i) && raw.sections[i] && raw.sections[i].type !== 'cover')) return null;
  return order.sequence;
}

// 快插经文的旧稿既有「出处 + 多行正文」，也有每条字幕重复出处的分段。
// 只识别有明确章节的格式，手写段落、单独插入的下一组经文不跨组拼接。
function readingBlock(raw: LyricSheet, sec: LyricSection, occurrence: number) {
  if (sec?.type !== 'bible') return null;
  const match = raw.lines[sec.start].match(/^(.+?\d+[:：])(\d+)(?:[-–](\d+))?(?:\s{2,}(.+))?$/);
  if (!match || (!match[4] && sec.end === sec.start + 1)) return null;
  const start = sec.start + (match[4] ? 0 : 1);
  const rows = [];
  for (let i = start; i < sec.end; i++) {
    rows.push({ text: i === sec.start ? match[4] : raw.lines[i], source: i, occurrence,
      from: +match[2], to: +(match[3] || match[2]) });
  }
  return { sec, prefix: match[1], number: Number(sec.name.match(/\d+$/)?.[0]), rows };
}

function appendReading(out: LayoutSheet, raw: LyricSheet, sections: LyricSection[], first: number, pageLines: number) {
  const block = readingBlock(raw, sections[first], first);
  if (!block) return first;
  const { sec, prefix, rows } = block;
  let next = first + 1;
  let last = block;
  while (last.number && next < sections.length) {
    const part = readingBlock(raw, sections[next], next);
    if (!part || part.number !== last.number + 1 || part.prefix !== prefix ||
        part.sec.fontPercent !== sec.fontPercent || part.sec.start !== last.sec.end ||
        part.rows[0].from < last.rows[0].from) break;
    rows.push(...part.rows);
    last = part;
    next++;
  }
  // 每页保留出处，单行模式与正文同行。只重排展示数据，全程保留原行定位。
  const scale = (sec.fontPercent || 100) / 100;
  const capacity = Math.max(1, Math.min(pageLines - 1, Math.floor(7 / scale) - 1));
  const total = Math.ceil(rows.length / capacity);
  function put(text: string, source: number) {
    out.lines.push(text);
    out.times.push(raw.times[source]);
    out.jianpu.push(null);
    out.sourceLine.push(source);
    out.secOf.push(out.sections.length - 1);
  }
  let offset = 0;
  for (let i = 0; i < total; i++) {
    const count = Math.ceil((rows.length - offset) / (total - i));
    const chunk = rows.slice(offset, offset + count);
    const head = chunk[0], tail = chunk.at(-1)!;
    const ref = prefix + head.from + (tail.to > head.from ? '-' + tail.to : '');
    const start = out.lines.length;
    const page = { ...sec, occurrence: head.occurrence, lastOccurrence: tail.occurrence,
      name: total === 1 ? '经文' : '经文 ' + (i + 1), start, reading: true as const,
      bodyStart: start + (pageLines === 1 ? 0 : 1) };
    out.sections.push(page);
    if (pageLines === 1) put(ref + '  ' + head.text, head.source);
    else {
      put(ref, sections[head.occurrence].start);
      for (const row of chunk) put(row.text, row.source);
    }
    page.end = out.lines.length;
    offset += count;
  }
  return next;
}

export function readingPageLines(song: Song | null) {
  const lines = song?.layout?.pageLines;
  if (song?.bg?.mode === 'chroma' && !song?.layout?.subtitle) return 2;
  return lines ?? 4;
}

// 分页只作用于展示数据。sourceLine 用来在隐藏署名、拆长句后找回原稿位置。
export function songSheet(song: Song | null): LyricSheet {
  const raw = parseLyricSheet(song?.text || '');
  const order = validOrder(song, raw);
  const hasReading = raw.sections.some(sec => sec.type === 'bible');
  if (!song?.layout && !order && !hasReading) return raw;
  const { pageLines, subtitle } = song?.layout || {};
  const readingLines = readingPageLines(song);
  const sections = order ? [...raw.sections.filter(s => s.type === 'cover'), ...order.map(i => raw.sections[i])] : raw.sections;
  const out: LayoutSheet = { lines: [], times: [], jianpu: [], sections: [], secOf: [], sourceLine: [] };
  for (let occurrence = 0; occurrence < sections.length; occurrence++) {
    const sec = sections[occurrence];
    if (readingLines && sec.type === 'bible') {
      const next = appendReading(out, raw, sections, occurrence, readingLines);
      if (next > occurrence) { occurrence = next - 1; continue; }
    }
    const cover = sec.type === 'cover';
    let page: LyricSection | null | undefined = out.sections.at(-1);
    if (order || !pageLines || cover || page?.type !== sec.type || page?.name !== sec.name || sec.type === 'bible') {
      page = null;
    }
    for (let i = sec.start; i < sec.end; i++) {
      if (subtitle && cover && i > sec.start) continue;
      const parts = subtitle && !cover && sec.type !== 'bible' && pageLines && pageLines <= 2
        ? splitLongSubtitleLine(raw.lines[i]) : [raw.lines[i]];
      for (const [part, line] of parts.entries()) {
        if (!page || (!cover && pageLines && page.end - page.start >= pageLines)) {
          page = { ...sec, occurrence, start: out.lines.length, end: out.lines.length };
          out.sections.push(page);
        }
        out.lines.push(line);
        out.times.push(part ? null : raw.times[i]);
        out.jianpu.push(subtitle ? null : raw.jianpu[i]);
        out.sourceLine.push(i);
        out.secOf.push(out.sections.length - 1);
        page.end++;
      }
    }
  }
  return out;
}

export function mapSongLine(before: Omit<LyricSheet, 'jianpu'>, at: number, after: Omit<LyricSheet, 'jianpu'>) {
  if (at >= 0 && at < before.lines.length) {
    const current = before.sections[before.secOf[at]];
    // 章号是生成的重复行，用所在页正文定位，避免每次切换都回到第一条。
    if (current?.reading && at === current.start) at = current.bodyStart;
    else if (current?.type === 'bible' && at === current.start && current.end > at + 1 &&
      /\d+[:：]\d+/.test(before.lines[at])) at++;
    const source = before.sourceLine?.[at] ?? at;
    if (!after.sourceLine) return Math.min(source, after.lines.length - 1);
    const occurrence = before.sections[before.secOf[at]]?.occurrence;
    const first = occurrence == null ? 0 : after.sections.find(sec => sec.occurrence === occurrence)?.start || 0;
    if (current?.type === 'bible') {
      const located = after.sections.find(s => s.reading && s.lastOccurrence >= (occurrence ?? 0) &&
        source >= after.sourceLine![s.bodyStart] && source <= after.sourceLine![s.end - 1]);
      if (located) {
        const body = after.sourceLine.indexOf(source, located.bodyStart);
        return body >= 0 && body < located.end ? body : located.start;
      }
    }
    const index = after.sourceLine.indexOf(source, first);
    if (index >= 0) {
      let offset = 0;
      while (before.sourceLine?.[at - offset - 1] === source && before.sections[before.secOf[at-offset-1]]?.occurrence === occurrence) offset++;
      return after.sourceLine![index + offset] === source ? index + offset : index;
    }
    if (before.sections[before.secOf[at]]?.type === 'cover') return 0;
  }
  return after.sections.find((s) => s.type !== 'cover')?.start ?? 0;
}

export function songPresentation(src: Song, mode: 'keep' | 'normal' | 'chroma' | 'black', pageLines: number) {
  const bg = { ...defaultLshowBg(), ...src.bg };
  const normal = bg.mode !== 'chroma' ? bg : (src.origBg || {
    ...defaultLshowBg(), color: bg._prevColor || defaultLshowBg().color,
  });
  const subtitle = mode === 'chroma' || mode === 'black';
  return {
    layout: { pageLines, subtitle },
    origBg: subtitle || (mode === 'keep' && bg.mode === 'chroma') ? { ...normal } : null,
    bg: subtitle
      ? { ...defaultLshowBg(), mode: 'chroma' as const, color: mode === 'black' ? '#000000' : '#00b140',
          _prevColor: normal.color, anim: false, dim: 0 }
      : mode === 'normal' ? { ...normal } : bg,
  };
}

// 展示页可能只是原段落的一部分。按原稿行修改，保留其他页的时间码、简谱与段头。
export function removeSongPage(song: LibrarySong, view: LyricSheet, sec: LyricSection) {
  const rows: (string | null)[] = song.text.split(/\r?\n/);
  const positions: SourceRow[] = [];
  const raw = parseLyricSheet(song.text, positions);
  if (sec.reading) {
    const removed = new Set(view.sourceLine!.slice(sec.bodyStart, sec.end));
    for (const i of removed) rows[positions[i].rowIndex] = null;
    for (const part of raw.sections) {
      if (part.type !== 'bible') continue;
      const info = readingBlock(raw, part, 0);
      if (!info || !info.rows.every(r => removed.has(r.source))) continue;
      const first = positions[part.start].rowIndex;
      rows[first] = null;
      let header = first - 1;
      while (header >= 0 && rows[header]?.trim() === '') header--;
      if (header >= 0 && parseSectionHeader(rows[header] || '')?.type === 'bible') rows[header] = null;
    }
    return rows.filter(r => r != null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  const start = view.sourceLine?.[sec.start] ?? sec.start;
  const end = sec.type === 'cover' ? raw.sections[raw.secOf[start]].end
    : (view.sourceLine?.[sec.end - 1] ?? sec.end - 1) + 1;
  for (let i = start; i < end; i++) {
    const { rowIndex, noteRow } = positions[i];
    const remaining: string[] = [];
    if (view.sourceLine && sec.type !== 'cover') {
      for (let j = view.sourceLine.indexOf(i); j >= 0 && view.sourceLine[j] === i; j++) {
        if (j < sec.start || j >= sec.end) remaining.push(view.lines[j]);
      }
    }
    if (remaining.length) {
      rows[rowIndex] = rows[rowIndex]!.replace(raw.lines[i], () => remaining.join(''));
    } else {
      rows[rowIndex] = null;
      if (noteRow != null) rows[noteRow] = null;
    }
  }
  for (const section of raw.sections) {
    if (section.start < start || section.end > end) continue;
    const first = positions[section.start];
    if (positions.slice(section.start, section.end).some((pos) => rows[pos.rowIndex] != null)) continue;
    let head = (first.noteRow ?? first.rowIndex) - 1;
    while (head >= 0 && rows[head] != null && !rows[head]!.trim()) head--;
    if (head >= 0 && rows[head] && parseSectionHeader(rows[head]!)) rows[head] = null;
  }
  return rows.filter((r) => r != null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function insertAfterPage(song: LibrarySong, view: LyricSheet, at: number, block: string) {
  const positions: SourceRow[] = [];
  const raw = parseLyricSheet(song.text, positions);
  const current = view.sections[view.secOf[at] ?? 0];
  const arranged = validOrder(song, raw);
  if (arranged) {
    // 只在当前演唱位置插入一次，不影响相同副歌的其他轮次。
    const text = song.text.trimEnd() + '\n\n' + block + '\n';
    const sections = parseLyricSheet(text).sections;
    const added = sections.map((_,i) => i).slice(raw.sections.length);
    const sequence = [...arranged];
    const covers = raw.sections.filter(s => s.type === 'cover').length;
    sequence.splice(Math.max(0, (current?.lastOccurrence ?? current?.occurrence ?? 0) + 1 - covers), 0, ...added);
    if (added.length && raw.sections.every((s,i) => s.name === sections[i]?.name)) {
      return { text, after: raw.lines.length, order: { sections: sections.map(s => s.name), sequence } };
    }
  }
  const end = current?.end ?? 0;
  const last = view.sourceLine?.[end - 1] ?? end - 1;
  const section = raw.sections[raw.secOf[last]];
  const after = section?.type === 'cover' ? section.end : last + 1;
  const rows = song.text.split(/\r?\n/);
  const cut = after ? positions[after - 1].rowIndex + 1 : 0;
  // 在主歌/副歌中间插入时，后半段需要自己的段头，否则会被当作经文。
  let resume = '';
  if (section && after < section.end) {
    const pos = positions[section.start];
    resume = rows.slice(0, pos.noteRow ?? pos.rowIndex).reverse().find((r) => r.trim()) || '';
    if (current?.reading && section.type === 'bible') resume += '\n' + raw.lines[section.start];
    else if (!parseSectionHeader(resume)) resume = section.type === 'chorus' ? '[C]' : '[V]';
  }
  // 原稿只用空行分段时，新增显式标记会改变解析规则。为后续段落保留段头。
  const implicit = !rows.some(row => {
    const head = parseSectionHeader(row);
    return head && head.type !== 'cover';
  });
  if (implicit) {
    for (const sec of raw.sections.slice().reverse()) {
      if (sec.type === 'cover') continue;
      const pos = positions[sec.start];
      const index = pos.noteRow ?? pos.rowIndex;
      rows[index] = (sec.type === 'chorus' ? '[C]' : '[V]') + '\n' + rows[index];
    }
  }
  const text = [rows.slice(0, cut).join('\n').trim(), block, resume, rows.slice(cut).join('\n').trim()]
    .filter(Boolean).join('\n\n') + '\n';
  return { text, after };
}
