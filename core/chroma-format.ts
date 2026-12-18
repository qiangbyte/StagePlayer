// 直播绿幕字幕（4 行变 2 行 / 单行 / 竖排）纯格式化逻辑：
// 独立成无 DOM 依赖模块，便于单元测试全覆盖，确保演出现场绝对稳定。

const SEP = '\u3000\u3000';
const NO_PAIR_RE = /^(——|--|作词|作曲|原唱|演唱|词|曲|出处|经文)[:：\s]?/;

/** 计算文本视觉宽度（中文/全角按 1，英文/数字/空格按 0.55） */
export function visualTextLen(s: string) {
  let n = 0;
  for (const ch of String(s || '')) {
    n += ch.charCodeAt(0) > 127 ? 1 : 0.55;
  }
  return n;
}

/**
 * 直播绿幕字幕横排压缩：
 * - 'pair'（默认）：3 句及以上按对偶（2 句一组）并一行横排（4句→2+2两行，3句→2+1两行），
 *   即使某组超长（>38 视觉字宽）也不跨组偷下一句，绝不打乱上下句语意。
 * - 'single'：短词全部并一行（总宽 ≤ 38 视觉字宽），超出则自动回落到 'pair'。
 * - 'stack'：保持与主屏一致的竖排。
 */
export function compactChromaLines(rawLines: string[], mode = 'pair') {
  const list = (Array.isArray(rawLines) ? rawLines : [])
    .map((x) => String(x || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (list.length <= 1 || mode === 'stack') return list;

  if (mode === 'single') {
    const canSingle = list.length <= 4
      && list.every((l) => !NO_PAIR_RE.test(l))
      && list.reduce((acc, l) => acc + visualTextLen(l), 0) + (list.length - 1) * 2 <= 38;
    if (canSingle) return [list.join(SEP)];
    // 超长则自动回落为两句一行
  }

  // 仅 2 句时，在 pair 模式下本来就只有 2 行，直接保持 2 行（高度已很低、阅读更舒展）
  if (list.length === 2) return list;

  const out = [];
  let i = 0;
  while (i < list.length) {
    const a = list[i];
    // 署名/出处行永不与前后句拼行
    if (NO_PAIR_RE.test(a)) {
      out.push(a);
      i += 1;
      continue;
    }
    const b = i + 1 < list.length ? list[i + 1] : null;
    if (!b || NO_PAIR_RE.test(b)) {
      out.push(a);
      i += 1;
      continue;
    }
    // 成对处理 (a, b)，无论是否超宽都整组前进 i += 2，避免把 b 错配给下一组的 c
    if (visualTextLen(a) + visualTextLen(b) <= 38) {
      out.push(`${a}${SEP}${b}`);
    } else {
      out.push(a, b);
    }
    i += 2;
  }
  return out;
}

/**
 * 从歌词载荷里为直播绿幕切出当前要显示的稳定窗口：
 * - 整页模式完整保留当前段，以下固定窗口仅用于逐句模式。
 * - pair 模式：按段内 4 句固定页对齐（0..3 → 第 1 页，4..7 → 第 2 页），
 *   主控在同 4 句内逐句推进时从机保持稳定 2 行不跳动、不错位重配。
 * - single 模式：按段内 2 句固定页对齐（每页最多 2 句并成 1 行）。
 * 返回 { lines, blockIndex, from, to }，无有效歌词返回 null。
 */
export function sliceLyricChromaWindow(p: import('./render.js').LyricShow & {active?: number}, chromaLayout = 'pair') {
  const srcLines = Array.isArray(p?.lines) ? p.lines : [];
  if (!srcLines.length) return null;

  const activeIdx = Math.max(0, Math.min(srcLines.length - 1, p.active! | 0));
  const si = Array.isArray(p.secOf) ? (p.secOf[activeIdx] | 0) : 0;
  const sec = Array.isArray(p.sections) ? p.sections[si] : null;
  const secStart = sec && Number.isFinite(+sec.start)
    ? Math.max(0, Math.min(srcLines.length - 1, sec.start | 0))
    : 0;
  const secEnd = sec && Number.isFinite(+sec.end) && (sec.end | 0) > secStart
    ? Math.min(srcLines.length, sec.end | 0)
    : srcLines.length;

  // 主屏整段翻页时只会发送段首，后续没有逐句事件。必须在同一帧容纳整段。
  const wholePage = !!sec && (p.view === 'page' || sec.type === 'bible');
  const pageSize = wholePage ? secEnd - secStart : chromaLayout === 'single' ? 2 : 4;
  const clampedActive = Math.max(secStart, Math.min(activeIdx, secEnd - 1));
  const blockIndex = Math.floor((clampedActive - secStart) / pageSize);
  const from = secStart + blockIndex * pageSize;
  const to = Math.min(secEnd, from + pageSize);

  const slice = srcLines.slice(from, to).filter((t) => String(t || '').trim());
  const content = slice.length ? slice : [srcLines[clampedActive]];
  const lines = sec?.type === 'bible' && content.length > 1
    ? [content[0], ...compactChromaLines(content.slice(1), chromaLayout)]
    : compactChromaLines(content, chromaLayout);
  if (!lines.length) return null;
  return { lines, si, sec, blockIndex, from, to };
}

// 节目单/经文快插传 body，兼容旧版主机传来的 verses 数组。
export function bibleChromaLines(page: import('./program-store.js').StoredItem, mode = 'pair') {
  const ref = String(page.refFull || page.ref || page.title || '').split(' · ')[0].trim();
  const body = String(page.body || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!body.length && Array.isArray(page.verses)) {
    for (const verse of page.verses) {
      const text = typeof verse === 'string' ? verse : [verse?.num, verse?.text].filter(Boolean).join(' ');
      if (text.trim()) body.push(text.trim());
    }
  }
  const lines = compactChromaLines(body, mode);
  if (ref && lines[0] !== ref) lines.unshift(ref);
  return lines;
}
