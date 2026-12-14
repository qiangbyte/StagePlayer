import { defaultLshowBg, parseLyricSheet, parseSectionHeader } from './lyrics-show-render.js';
import { splitLongSubtitleLine } from './score-lyrics-format.js';

export function validOrder(song, raw) {
  const order = song?.order;
  if (!Array.isArray(order?.sections) || !Array.isArray(order.sequence) || !order.sequence.length ||
      order.sections.length !== raw.sections.length ||
      !order.sections.every((name,i) => name === raw.sections[i].name) ||
      !order.sequence.every(i => Number.isInteger(i) && raw.sections[i] && raw.sections[i].type !== 'cover')) return null;
  return order.sequence;
}

// 分页只作用于展示数据。sourceLine 用来在隐藏署名、拆长句后找回原稿位置。
export function songSheet(song) {
  const raw = parseLyricSheet(song?.text || '');
  const order = validOrder(song, raw);
  if (!song?.layout && !order) return raw;
  const { pageLines, subtitle } = song.layout || {};
  const sections = order ? [...raw.sections.filter(s => s.type === 'cover'), ...order.map(i => raw.sections[i])] : raw.sections;
  const out = { lines: [], times: [], jianpu: [], sections: [], secOf: [], sourceLine: [] };
  for (const [occurrence, sec] of sections.entries()) {
    const cover = sec.type === 'cover';
    let page = out.sections.at(-1);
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

export function mapSongLine(before, at, after) {
  if (at >= 0 && at < before.lines.length) {
    const source = before.sourceLine?.[at] ?? at;
    if (!after.sourceLine) return Math.min(source, after.lines.length - 1);
    const occurrence = before.sections[before.secOf[at]]?.occurrence;
    const first = occurrence == null ? 0 : after.sections.find(sec => sec.occurrence === occurrence)?.start || 0;
    const index = after.sourceLine.indexOf(source, first);
    if (index >= 0) {
      let offset = 0;
      while (before.sourceLine?.[at - offset - 1] === source && before.sections[before.secOf[at-offset-1]]?.occurrence === occurrence) offset++;
      return after.sourceLine[index + offset] === source ? index + offset : index;
    }
    if (before.sections[before.secOf[at]]?.type === 'cover') return 0;
  }
  return after.sections.find((s) => s.type !== 'cover')?.start ?? 0;
}

export function songPresentation(src, mode, pageLines) {
  const bg = { ...defaultLshowBg(), ...src.bg };
  const normal = bg.mode !== 'chroma' ? bg : (src.origBg || {
    ...defaultLshowBg(), color: bg._prevColor || defaultLshowBg().color,
  });
  const subtitle = mode === 'chroma' || mode === 'black';
  return {
    layout: { pageLines, subtitle },
    origBg: subtitle || (mode === 'keep' && bg.mode === 'chroma') ? { ...normal } : null,
    bg: subtitle
      ? { ...defaultLshowBg(), mode: 'chroma', color: mode === 'black' ? '#000000' : '#00b140',
          _prevColor: normal.color, anim: false, dim: 0 }
      : mode === 'normal' ? { ...normal } : bg,
  };
}

// 展示页可能只是原段落的一部分。按原稿行修改，保留其他页的时间码、简谱与段头。
export function removeSongPage(song, view, sec) {
  const rows = song.text.split(/\r?\n/);
  const positions = [];
  const raw = parseLyricSheet(song.text, positions);
  const start = view.sourceLine?.[sec.start] ?? sec.start;
  const end = sec.type === 'cover' ? raw.sections[raw.secOf[start]].end
    : (view.sourceLine?.[sec.end - 1] ?? sec.end - 1) + 1;
  for (let i = start; i < end; i++) {
    const { rowIndex, noteRow } = positions[i];
    const remaining = [];
    if (view.sourceLine && sec.type !== 'cover') {
      for (let j = view.sourceLine.indexOf(i); j >= 0 && view.sourceLine[j] === i; j++) {
        if (j < sec.start || j >= sec.end) remaining.push(view.lines[j]);
      }
    }
    if (remaining.length) {
      rows[rowIndex] = rows[rowIndex].replace(raw.lines[i], () => remaining.join(''));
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
    while (head >= 0 && rows[head] != null && !rows[head].trim()) head--;
    if (head >= 0 && rows[head] && parseSectionHeader(rows[head])) rows[head] = null;
  }
  return rows.filter((r) => r != null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function insertAfterPage(song, view, at, block) {
  const positions = [];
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
    sequence.splice(Math.max(0, (current?.occurrence ?? 0) + 1 - covers), 0, ...added);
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
    if (!parseSectionHeader(resume)) resume = section.type === 'chorus' ? '[C]' : '[V]';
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
