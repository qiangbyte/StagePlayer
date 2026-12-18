interface ScoreSection { tag: string | null; items: {text: string; jp: string | null}[] }

// 搜歌词分页与主副歌整理：支持 1/2/4/5 句/页与「整段不拆」，保留 [V]/[C]/[B] 等主副歌标签，
// 并同时支持「普通投影」与「直播绿幕字幕」两种输出模板。

const COVER_HEAD_RE = /^[[【(（]\s*(封面|首页|题页|title|cover|t)\s*[\]】)）]$/i;
const SECTION_HEAD_RE = /^[[【(（]\s*([^\]】)）]+?)\s*[\]】)）](?:\s*[·.•\-–—]?\s*[0-9]+(?:\s*\/\s*[0-9]+)?)?\s*$/;
const CREDIT_RE = /^(作词|作曲|原唱|演唱|所属|歌手|词|曲)\s*[:：]/;

function isJianpuLike(line: string) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (s.startsWith('@')) return true;
  // 纯简谱音符/节拍符号行（不含汉字）
  if (/[\u4e00-\u9fff]/.test(s)) return false;
  return /^[0-7#b♯♭.\-_/|()（）\s~^·•,:;]+$/.test(s) && /[1-7]/.test(s);
}

function normalizeSectionTag(rawLine: string) {
  const m = String(rawLine || '').trim().match(SECTION_HEAD_RE);
  if (!m) return null;
  const core = m[1].trim();
  if (!core) return null;
  return `[${core}]`;
}

function buildCoverLines({ title = '', lyricist = '', singer = '', composer = '' } = {}, liveChroma = false) {
  const out = ['[封面]', String(title || '').trim() || '未命名'];
  if (!liveChroma) {
    const ly = String(lyricist || '').trim();
    const cp = String(composer || '').trim();
    const sg = String(singer || '').trim();
    if (ly) out.push(`作词：${ly}`);
    if (cp) out.push(`作曲：${cp}`);
    if (sg) out.push(`原唱：${sg}`);
  }
  return out;
}

/**
 * 将任意歌词按「每页句数」与「模板」重排，严格保留主歌 [V] / 副歌 [C] / 桥段 [B] 等段落结构：
 * - pageLines: 1 | 2 | 4 | 5 | 0（0 = 整段不拆）
 * - liveChroma: true 时去掉简谱与署名（仅保留歌名封面 + 干净唱词 + 原主副歌标签）
 * - 自动合并相邻相同标签（如 AI 拆出来的连续 [V]+[V]），再按 pageLines 干净分页，永不跨主副歌混拼
 */
/** 长经文/散文单行按标点拆成易读的字幕短句（约 18~26 字一行） */
export function splitLongSubtitleLine(line: string, maxLen = 26) {
  const s = String(line || '').trim();
  if (!s || s.length <= maxLen + 6) return [s];
  // 含中文句读才拆，避免把本身已排好的长歌词硬断
  if (!/[，。！？；：]/.test(s)) return [s];
  const parts = s.split(/(?<=[。！？；，：])/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return [s];
  const lines = [];
  let buf = '';
  for (const p of parts) {
    if (!buf) {
      buf = p;
    } else if ((buf + p).length <= maxLen) {
      buf += p;
    } else {
      lines.push(buf);
      buf = p;
    }
  }
  if (buf) lines.push(buf);
  return lines.length ? lines : [s];
}

export function reformatScoreLyrics(rawText: string, {
  pageLines = 4,
  liveChroma = false,
  title = '',
  lyricist = '',
  singer = '',
  composer = '',
} = {}) {
  const perPage = [0, 1, 2, 4, 5].includes(Number(pageLines)) ? Number(pageLines) : 4;
  const rows = String(rawText || '').replace(/^\uFEFF/, '').split(/\r?\n/);

  let hasExplicitSection = false;
  const rawSections: ScoreSection[] = []; // { tag: string | null, items: Array<{ text: string, jp: string | null }> }
  let cur = null as ScoreSection | null;
  let inCover = false;
  let pendingJp = null;

  const ensureSection = (tag: string | null) => {
    cur = { tag, items: [] };
    rawSections.push(cur);
  };

  for (const raw of rows) {
    const t = raw.trim();
    if (!t) {
      if (inCover) {
        inCover = false;
        continue;
      }
      if (!hasExplicitSection && cur && cur.items.length) {
        cur = null;
      }
      continue;
    }
    if (COVER_HEAD_RE.test(t)) {
      inCover = true;
      pendingJp = null;
      continue;
    }
    const secTag = normalizeSectionTag(t);
    if (secTag) {
      inCover = false;
      hasExplicitSection = true;
      pendingJp = null;
      ensureSection(secTag);
      continue;
    }
    if (inCover) {
      // 封面段内的歌名/署名交由 buildCoverLines 统一重建
      continue;
    }
    if (CREDIT_RE.test(t)) {
      continue;
    }
    if (isJianpuLike(t)) {
      if (!liveChroma) pendingJp = t;
      continue;
    }
    if (!cur) ensureSection(null);
    if (liveChroma && perPage > 0 && perPage <= 2) {
      for (const seg of splitLongSubtitleLine(t, 26)) {
        cur!.items.push({ text: seg, jp: null });
      }
    } else {
      cur!.items.push({ text: t, jp: liveChroma ? null : pendingJp });
    }
    pendingJp = null;
  }

  const nonEmpty = rawSections.filter((s) => s.items.length > 0);

  // 若原始文本没有任何段落标签，按重复段自动识别 [C] 副歌，其余标 [V1]/[V2]...
  if (!hasExplicitSection && nonEmpty.length) {
    const sigCount = new Map<string, number>();
    const sigOf = (s: ScoreSection) => s.items.map((x) => x.text).join('\n');
    for (const s of nonEmpty) {
      const k = sigOf(s);
      sigCount.set(k, (sigCount.get(k) || 0) + 1);
    }
    let vNo = 0;
    for (const s of nonEmpty) {
      const k = sigOf(s);
      if ((sigCount.get(k) || 0) > 1) {
        s.tag = '[C]';
      } else {
        vNo += 1;
        s.tag = nonEmpty.length === 1 ? '[V]' : `[V${vNo}]`;
      }
    }
  }

  // 合并相邻且标签完全一致的段（例如 AI 预先拆开的连续 [V] + [V]），以便从 2 句/页自由切回 4/5 句/页或整段
  const merged: (ScoreSection & {tag: string})[] = [];
  for (const s of nonEmpty) {
    const tag = s.tag || '[V]';
    const prev = merged[merged.length - 1];
    if (prev && prev.tag === tag) {
      prev.items.push(...s.items);
    } else {
      merged.push({ tag, items: [...s.items] });
    }
  }

  const out = [...buildCoverLines({ title, lyricist, singer, composer }, liveChroma)];
  if (!merged.length) {
    return `${out.join('\n').trim()}\n`;
  }

  for (const sec of merged) {
    const chunkSize = perPage === 0 ? sec.items.length : perPage;
    for (let i = 0; i < sec.items.length; i += chunkSize) {
      const chunk = sec.items.slice(i, i + chunkSize);
      out.push('');
      out.push(sec.tag);
      for (const item of chunk) {
        if (item.jp) out.push(item.jp);
        out.push(item.text);
      }
    }
  }

  return `${out.join('\n').trim()}\n`;
}
