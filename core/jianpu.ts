interface Note {
  type: 'note' | 'rest'; n: string; acc: string; under: number; dots: number; oct: number;
  kind?: 'hold';
}
type Hold = {type: 'hold'};
type Token = Note | Hold | {type: 'bar'};
type Cell = {kind: 'bar'} | {kind: 'hold'; note: Hold} | {kind: 'rest' | 'note'; note: Note; ch: string}
  | {kind: 'lyric'; ch: string} | {kind: 'punct'; ch: string};

// 简谱：解析 / 与歌词字对齐 / 投屏与主控渲染
// 记号约定（AI 与手改共用）：
//   1-7 音高 · 0 休止 · - 延音 · | 小节
//   5_ 八分（下加一横）· 5__ 十六分
//   5. 附点 · 5' 高八度 · 5, 低八度 · #5 / b5 升降

const JP_TOKEN_RE = /(#|b)?([0-7])(\.{0,2})(_{0,2})('{0,2}|,{0,2})|[-–—]|[|｜]/g;

/** 一行是否像简谱（没写 @ 时的兜底） */
export function looksLikeJianpuLine(line: string) {
  const s = String(line || '').trim().replace(/^@\s*/, '');
  if (!s || s.length > 80) return false;
  if (/[\u4e00-\u9fff]/.test(s)) return false;
  const core = s.replace(/\s+/g, '');
  if (!core) return false;
  const ok = core.replace(/[#b0-7.\-_,'|｜–—]/g, '');
  if (ok.length) return false;
  // 排除单独段号（如 "1"、"1."、"2."），至少需包含 2 个音符或带简谱节奏/修饰记号
  if (/^[0-7]\.?$/.test(core)) return false;
  return /[0-7]/.test(core);
}

export function stripJianpuPrefix(line: string) {
  return String(line || '').trim().replace(/^@\s*/, '');
}

function tokenToString(tok: Token) {
  if (!tok) return '';
  if (tok.type === 'bar') return '|';
  if (tok.type === 'hold') return '-';
  let s = `${tok.acc || ''}${tok.n || ''}`;
  if (tok.dots) s += '.'.repeat(tok.dots);
  if (tok.under) s += '_'.repeat(tok.under);
  if (tok.oct > 0) s += "'".repeat(tok.oct);
  if (tok.oct < 0) s += ','.repeat(-tok.oct);
  return s;
}

/** 把简谱行拆成 token 列表 */
export function parseJianpuTokens(raw: string) {
  let s = stripJianpuPrefix(raw);
  if (!s) return [];
  // AI 常把附点写成「1 .」：贴回数字；孤立的「 . 」丢掉
  s = s.replace(/([0-7])\s+\./g, '$1.').replace(/(^|\s)\.(?=\s|$)/g, '$1');
  const out: Token[] = [];
  JP_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = JP_TOKEN_RE.exec(s))) {
    if (m[0] === '|' || m[0] === '｜') {
      out.push({ type: 'bar' });
      continue;
    }
    if (m[0] === '-' || m[0] === '–' || m[0] === '—') {
      out.push({ type: 'hold' });
      continue;
    }
    const acc = m[1] || '';
    const n = m[2];
    const dots = (m[3] || '').length;
    const under = (m[4] || '').length;
    const octMark = m[5] || '';
    let oct = 0;
    if (octMark.includes("'")) oct = octMark.length;
    else if (octMark.includes(',')) oct = -octMark.length;
    out.push({
      type: n === '0' ? 'rest' : 'note',
      n,
      acc, // # | b | ''
      under, // 0/1/2
      dots, // 0/1/2 附点
      oct,
    });
  }
  return out;
}

/** 规范化：补空格、统一 | -，便于阅读与对齐 */
export function formatJianpuLine(raw: string, { withAt = true } = {}) {
  const tokens = parseJianpuTokens(raw);
  if (!tokens.length) return withAt ? '@' : '';
  const body = tokens.map(tokenToString).join(' ');
  return withAt ? `@${body}` : body;
}

/** 唱音数量（不含休止 0、小节线 |、延音 -） */
export function countSoundTokens(raw: string) {
  return parseJianpuTokens(raw).filter((t): t is Note & {type: 'note'} => t.type === 'note').length;
}

const PUNCT_RE = /[，。！？、；：,.!?;:""''「」『』（）()\[\]…—～~]/;

function lyricChars(text: string) {
  return [...String(text || '')].filter((ch) => ch.trim() && !PUNCT_RE.test(ch));
}

function trailingPunct(text: string) {
  const chars = [...String(text || '')];
  const punct = [];
  while (chars.length && PUNCT_RE.test(chars[chars.length - 1])) {
    punct.unshift(chars.pop());
  }
  return punct.join('');
}

/**
 * 简谱 token + 歌词 → 列对齐
 * - 小节线、延音、休止符 0 均不消耗歌词字（避免休止符导致后面整行错位）
 * - 音多字少：优先合并连续八分/十六分连音（under > 0），剩余再平滑归并到字上
 * - 音少字多：后面的字留空谱
 */
export function alignJianpuToLyric(jpRaw: string, lyric: string) {
  const tokens = typeof jpRaw === 'string' ? parseJianpuTokens(jpRaw) : (jpRaw || []);
  const chars = lyricChars(lyric);
  const punct = trailingPunct(lyric);
  const noteTokens = tokens.filter((t): t is Note & {type: 'note'} => t.type === 'note');
  const noteN = noteTokens.length;
  const charN = chars.length;

  // 每个「唱音」对应到第几个字（melisma：多个音可指向同一字）
  const noteToChar = [];
  if (charN <= 0) {
    for (let i = 0; i < noteN; i++) noteToChar.push(-1);
  } else if (noteN <= charN) {
    for (let i = 0; i < noteN; i++) noteToChar.push(i);
  } else {
    // 先把连续下划线连音（如 5_ 3_）标记为候选合并位，减少多余音符
    let excess = noteN - charN;
    const mergedWithPrev = new Array<boolean>(noteN).fill(false);
    for (let i = 1; i < noteN && excess > 0; i++) {
      if ((noteTokens[i].under || 0) > 0 && (noteTokens[i - 1].under || 0) > 0 && !mergedWithPrev[i - 1]) {
        mergedWithPrev[i] = true;
        excess -= 1;
      }
    }
    if (excess === 0) {
      let c = -1;
      for (let i = 0; i < noteN; i++) {
        if (!mergedWithPrev[i]) c = Math.min(charN - 1, c + 1);
        noteToChar.push(Math.max(0, c));
      }
    } else {
      // 仍有剩余多余音：先保留已合并的连音，其余按比例平滑映射到 charN
      const groups: number[][] = [];
      for (let i = 0; i < noteN; i++) {
        if (i === 0 || !mergedWithPrev[i]) groups.push([i]);
        else groups[groups.length - 1].push(i);
      }
      const gN = groups.length;
      for (let gi = 0; gi < gN; gi++) {
        const c = Math.min(charN - 1, Math.floor((gi * charN) / gN));
        for (const ni of groups[gi]) noteToChar[ni] = c;
      }
    }
  }

  const cols: Cell[] = [];
  let ni = 0;
  let lastCharIdx = -1;
  for (const tok of tokens) {
    if (tok.type === 'bar') {
      cols.push({ kind: 'bar' });
      continue;
    }
    if (tok.type === 'hold') {
      cols.push({ kind: 'hold', note: tok });
      continue;
    }
    if (tok.type === 'rest') {
      // 休止符 0 独立占位，不消耗歌词字
      cols.push({ kind: 'rest', note: tok, ch: '' });
      continue;
    }
    const cidx = noteToChar[ni] ?? -1;
    ni += 1;
    let ch = '';
    if (cidx >= 0 && cidx !== lastCharIdx) {
      ch = chars[cidx] || '';
      lastCharIdx = cidx;
    }
    cols.push({ kind: 'note', note: tok, ch });
  }
  // 还没轮到的字
  for (let i = lastCharIdx + 1; i < charN; i++) {
    cols.push({ kind: 'lyric', ch: chars[i] });
  }
  if (punct) cols.push({ kind: 'punct', ch: punct });
  return cols;
}

/** 整理整篇歌词里的 @简谱行：补空格；返回 { text, warnings } */
export function normalizeJianpuInText(text: string) {
  const rows = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  const warnings: string[] = [];
  let pendingJp = null;
  let pendingFmt = null;

  const flushPair = (jp: string, lyric: string) => {
    if (jp != null) {
      const fmt = formatJianpuLine(jp, { withAt: true });
      out.push(fmt);
      const sounds = countSoundTokens(fmt);
      const chars = lyricChars(lyric).length;
      if (chars > 0 && sounds > 0 && Math.abs(sounds - chars) > Math.max(2, Math.ceil(chars * 0.35))) {
        warnings.push(`「${lyricChars(lyric).slice(0, 6).join('')}…」简谱 ${sounds} 音 / 歌词 ${chars} 字，可能对不齐`);
      }
    }
    out.push(lyric);
  };

  for (const raw of rows) {
    const row = raw.trimEnd();
    const t = row.trim();
    if (!t) {
      if (pendingJp != null) {
        out.push(formatJianpuLine(pendingJp, { withAt: true }));
        pendingJp = null;
        pendingFmt = null;
      }
      out.push('');
      continue;
    }
    if (t.startsWith('@') || looksLikeJianpuLine(t)) {
      if (pendingJp != null) {
        out.push(formatJianpuLine(pendingJp, { withAt: true }));
      }
      pendingJp = stripJianpuPrefix(t);
      pendingFmt = formatJianpuLine(pendingJp, { withAt: true });
      continue;
    }
    // 段落标记 / 普通歌词
    if (pendingJp != null) {
      // 段标题前的悬空简谱先落下
      if (/^[[【(（].*[\]】)）]$/.test(t) || /^(标题|歌名|作词|原唱|所属|调号|拍号)\s*[:：]/.test(t)) {
        out.push(pendingFmt || formatJianpuLine(pendingJp, { withAt: true }));
        pendingJp = null;
        pendingFmt = null;
        out.push(t);
      } else {
        flushPair(pendingJp, t);
        pendingJp = null;
        pendingFmt = null;
      }
      continue;
    }
    out.push(t);
  }
  if (pendingJp != null) out.push(formatJianpuLine(pendingJp, { withAt: true }));

  // 压掉尾部多余空行
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return { text: out.join('\n'), warnings };
}

function noteLabel(note: Note | Hold) {
  if (!note) return '';
  if (note.type === 'hold') return '';
  const acc = note.acc === 'b' ? '♭' : note.acc === '#' ? '♯' : '';
  return `${acc}${note.n || ''}`;
}

/** 画一个音：八度点 / 数字 / 附点 / 下划线（全用 HTML+CSS，不靠凑字符） */
function noteHtml(note: Note | Hold) {
  if (!note) return '';
  if (note.type === 'hold' || note.kind === 'hold') {
    return `<span class="jp-hold" aria-hidden="true"></span>`;
  }
  const under = Math.min(2, note.under || 0);
  const dots = Math.min(2, note.dots || 0);
  const oct = note.oct || 0;
  const octUp = Math.min(2, Math.max(0, oct));
  const octDn = Math.min(2, Math.max(0, -oct));
  const octUpHtml = octUp
    ? `<span class="jp-octs jp-octs-up">${'<i class="jp-oct-dot"></i>'.repeat(octUp)}</span>`
    : '<span class="jp-octs jp-octs-up jp-octs-ph"></span>';
  const octDnHtml = octDn
    ? `<span class="jp-octs jp-octs-dn">${'<i class="jp-oct-dot"></i>'.repeat(octDn)}</span>`
    : '';
  const durDot = dots
    ? `<span class="jp-dots">${'<i class="jp-dur-dot"></i>'.repeat(dots)}</span>`
    : '';
  return `<span class="jp-note u${under}">${octUpHtml}<span class="jp-n">${esc(noteLabel(note))}</span>${durDot}${octDnHtml}</span>`;
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function renderOneCell(c: Cell) {
  if (c.kind === 'bar') {
    return `<span class="jp-cell jp-cell-bar"><span class="jp-top"><span class="jp-bar" aria-hidden="true"></span></span><span class="jp-ch">&nbsp;</span></span>`;
  }
  if (c.kind === 'hold') {
    return `<span class="jp-cell jp-cell-hold"><span class="jp-top">${noteHtml({ type: 'hold' })}</span><span class="jp-ch"></span></span>`;
  }
  if (c.kind === 'punct' || c.kind === 'lyric') {
    return `<span class="jp-cell jp-cell-lyric"><span class="jp-top jp-empty"></span><span class="jp-ch">${esc(c.ch || '')}</span></span>`;
  }
  return `<span class="jp-cell"><span class="jp-top">${noteHtml(c.note)}</span><span class="jp-ch">${esc(c.ch || '')}</span></span>`;
}

/**
 * 一列 = 上谱下字；按「小节」打包，换行只发生在小节线处，避免半句飘到下一行
 */
function renderJpCells(cols: Cell[]) {
  const chunks: string[] = [];
  let buf: Cell[] = [];
  const flush = () => {
    if (!buf.length) return;
    chunks.push(`<span class="jp-measure">${buf.map(renderOneCell).join('')}</span>`);
    buf = [];
  };
  for (const c of cols) {
    if (c.kind === 'bar') {
      flush();
      chunks.push(renderOneCell(c));
      continue;
    }
    buf.push(c);
  }
  flush();
  return chunks.join('');
}

/** 投屏/预览：一行「谱+词」块（单元格竖排，保证字在音正下方） */
export function renderJianpuLyricLine(lyric: string, jpRaw: string | null, {
  active = false, index = 0, k = 0, className = 'lshow-sline',
} = {}) {
  const cls = className || 'lshow-sline';
  const hasJp = !!(jpRaw && String(jpRaw).trim());
  if (!hasJp) {
    return `<div class="${cls}${active ? ' is-active' : ''}" data-i="${index}" data-t="${esc(lyric)}" style="--k:${k}">${esc(lyric)}</div>`;
  }
  const cols = alignJianpuToLyric(jpRaw, lyric);
  return `<div class="${cls} lshow-jp-line${active ? ' is-active' : ''}" data-i="${index}" data-t="${esc(lyric)}" style="--k:${k}">
    <div class="jp-score">${renderJpCells(cols)}</div>
  </div>`;
}

/** 主控列表卡片里的紧凑一行 */
export function renderJianpuEditorRow(lyric: string, jpRaw: string, index: number) {
  const hasJp = !!(jpRaw && String(jpRaw).trim());
  if (!hasJp) {
    return `<div class="lshow-row" data-i="${index}">${esc(lyric)}</div>`;
  }
  const cols = alignJianpuToLyric(jpRaw, lyric);
  return `<div class="lshow-row lshow-row-jp" data-i="${index}">
    <div class="jp-score">${renderJpCells(cols)}</div>
  </div>`;
}

/** 从整篇歌词文本抽出纯唱词（去掉 @ 简谱行），用于展示/检索 */
export function lyricTextWithoutJianpu(text: string) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.startsWith('@')) return false;
      if (looksLikeJianpuLine(t)) return false;
      return true;
    })
    .join('\n');
}
