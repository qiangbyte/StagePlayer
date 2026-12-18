import type {Draft, LibrarySong} from './lyrics-show.js';
type Song = Draft & {pages: number};
type Candidate = {key: string; label: string} & (
  {source: 'lib'; libSong: LibrarySong; exact: number} |
  {source: 'db'; dbItem: import('./util.js').SongHit; exact?: never}
);
interface Row {id: string; query: string; kind: 'song' | 'bible' | 'none'; bibleDraft: Song | null; candidates: Candidate[]; selectedKey: string}
// 粘贴微信歌单 → 一键批量匹配 8.5 万首本地诗歌库 + 圣经经文，生成本周敬拜诗歌或导出 16:9 PPTX

import { esc, invoke, toast } from './util.js';
import { ensureBible, parseReference, getBook, getVerses, formatRefFull } from './bible-data.js';
import { lyricVersePages } from './bible-page.js';
import { defaultLshowBg } from './lyrics-show-render.js';
import { songSheet } from './lyrics-layout.js';
import { normalizeDbSongText, openExportPptxDialog } from './song-db-ui.js';

const META_LINE_RE = /^(?:直播时间|音乐敬拜|领唱|伴奏|主持人|证道分享|证道|主题|接待|设备|时间|日期|司琴|音控|主领|司会)\s*[：:]/;

function normKey(s: string) {
  return String(s || '')
    .toLowerCase()
    .replace(/祢/g, '你')
    .replace(/[祂牠]/g, '他')
    .replace(/惟/g, '唯')
    .replace(/[\s　·•.,，。！？!?:：;；、\-—_()（）\[\]【】《》]+/g, '');
}

/**
 * 解析粘贴的敬拜歌单文本：
 * 支持《歌名1》《歌名2》、每行一首（带序号）、串烧拆分（& / + / 丨），
 * 自动过滤微信通知里的领唱/伴奏/时间等无关行。
 * @param {string} raw
 * @returns {string[]}
 */
export function parseSongListInput(raw: string) {
  const cleaned = String(raw || '')
    .replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  const tokens: string[] = [];
  const pushToken = (val: string) => {
    const t = String(val || '')
      .replace(/^(?:\d{1,2}|[一二三四五六七八九十]{1,2})[.、．:：)）]\s*/, '')
      .replace(/^(?:诗歌名称|诗歌|赞美诗|回应诗|经文|宣召|读经)\s*[：:]\s*/, '')
      .trim();
    if (!t || t.length < 2) return;
    // 若像经文出处（含冒号节号），不按斜杠拆；否则拆串烧
    const looksRef = /\d+\s*[:：]\s*\d+/.test(t);
    const parts = looksRef
      ? [t]
      : t.split(/[&+丨|]/).map((p) => p.trim()).filter(Boolean);
    for (const p of parts) {
      if (p.length >= 2) tokens.push(p);
    }
  };

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || META_LINE_RE.test(line)) continue;
    const bracketed = [...line.matchAll(/《([^《》]+)》/g)].map((m) => m[1].trim()).filter(Boolean);
    if (bracketed.length) {
      for (const b of bracketed) pushToken(b);
      continue;
    }
    // 支持用顿号/逗号隔开的一行多首，如「阿拉法俄梅戛、恩典之路」
    if (!/\d+\s*[:：]\s*\d+/.test(line) && /[、，,；;]/.test(line)) {
      const segs = line.split(/[、，,；;]+/).map((s) => s.trim()).filter(Boolean);
      if (segs.length >= 2 && segs.every((s) => s.length <= 22)) {
        for (const s of segs) pushToken(s);
        continue;
      }
    }
    pushToken(line);
  }
  return tokens;
}

function buildBibleDraft(refObj: NonNullable<ReturnType<typeof parseReference>>) {
  const book = refObj?.book || getBook((refObj as {sn?: number})?.sn!);
  if (!book) return null;
  const verses = getVerses(book.sn, refObj.chapter, refObj.from, refObj.to);
  if (!verses.length) return null;
  const title = formatRefFull(book, refObj.chapter, refObj.from, refObj.to);
  const pages = lyricVersePages(verses, 4);
  const blocks = pages.map((p, idx) => {
    const tag = pages.length > 1 ? `[经文${idx + 1}]` : '[经文]';
    const ref = formatRefFull(book, refObj.chapter, p.from, p.to);
    return `${tag}\n${ref}\n${p.lines.join('\n')}`;
  });
  return {
    title,
    singer: '',
    text: `${blocks.join('\n\n')}\n`,
    bg: defaultLshowBg(),
    source: 'ppt-bible',
    pages: pages.length,
  };
}

async function resolveOneToken(query: string, libSongs: LibrarySong[]) {
  const q = String(query || '').trim();
  const row: Row = {
    id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    query: q,
    kind: 'none', // bible | song | none
    bibleDraft: null,
    candidates: [],
    selectedKey: '',
  };
  if (!q) return row;

  // 1) 优先尝试识别圣经经文出处（如「马太福音 2:1-2」「太2:1-2」「马太福音 2:1-2 和合本」）
  try {
    await ensureBible();
    const refCandidate = q
      .replace(/^【([^】]+)】.*$/, '$1')
      .replace(/\s+(?:新标点和合本|和合本修订版|和合本|和修本|新译本|吕振中|当代译本|NIV|ESV|KJV|NKJV|CUVS?|CUVT)\s*$/i, '')
      .trim();
    const ref = parseReference(refCandidate);
    if (ref) {
      const bDraft = buildBibleDraft(ref);
      if (bDraft) {
        row.kind = 'bible';
        row.bibleDraft = bDraft;
        row.selectedKey = 'bible';
        return row;
      }
    }
  } catch { /* ignore */ }

  // 2) 优先匹配已有歌词库 + 本地 8.5 万首 songs.db
  const qn = normKey(q);
  const qNoGe = qn.replace(/歌$/, '');
  const cands: Candidate[] = [];
  for (const s of libSongs || []) {
    const sn = normKey(s.title);
    if (!sn) continue;
    if (sn === qn || (qNoGe.length >= 2 && sn === qNoGe) || sn.includes(qn)) {
      cands.push({
        key: `lib:${s.id}`,
        source: 'lib',
        label: `【歌词库】${s.title}`,
        libSong: s,
        exact: sn === qn ? 0 : 1,
      });
    }
  }
  cands.sort((a, b) => a.exact! - b.exact!);

  try {
    const hits = await invoke('songdb_search', { query: q, lang: 0, searchLyrics: false, titleOnly: true, limit: 8 });
    for (const h of hits || []) {
      cands.push({
        key: `db:${h.id}`,
        source: 'db',
        label: h.authorName ? `${h.name} · ${h.authorName}` : h.name,
        dbItem: h,
      });
    }
  } catch { /* ignore */ }

  if (cands.length) {
    row.kind = 'song';
    row.candidates = cands.slice(0, 10);
    row.selectedKey = row.candidates[0].key;
  }
  return row;
}

async function materializeRows(rows: Row[], category: string | undefined) {
  const out: Song[] = [];
  for (const row of rows) {
    if (row.kind === 'bible' && row.bibleDraft) {
      out.push({ ...row.bibleDraft, category: category || row.bibleDraft.category || '敬拜' });
      continue;
    }
    const cand = row.candidates.find((c) => c.key === row.selectedKey);
    if (!cand) continue;
    if (cand.source === 'lib' && cand.libSong) {
      const s = cand.libSong;
      const sh = songSheet(s);
      const bodyPages = sh.sections.filter((sec) => sec.type !== 'cover').length;
      out.push({
        title: s.title,
        singer: s.singer || '',
        lyricist: s.lyricist || '',
        text: s.text || '',
        bg: s.bg || defaultLshowBg(),
        category: category || s.category || '敬拜',
        source: s.source || 'songdb',
        order: s.order,
        layout: s.layout,
        score: s.score,
        cues: s.cues,
        fontScale: s.fontScale,
        coverScale: s.coverScale,
        pages: Math.max(1, bodyPages),
      });
    } else if (cand.source === 'db' && cand.dbItem) {
      const detail = await invoke('songdb_get', { songId: cand.dbItem.id });
      const norm = normalizeDbSongText(detail);
      const sh = songSheet({ title: norm.title || cand.dbItem.name, text: norm.text });
      const bodyPages = sh.sections.filter((sec) => sec.type !== 'cover').length;
      out.push({
        title: norm.title || cand.dbItem.name,
        singer: norm.singer || detail.authorName || cand.dbItem.authorName || '',
        lyricist: norm.lyricist || detail.lyricist || '',
        text: norm.text,
        bg: defaultLshowBg(),
        category: category || '敬拜',
        source: 'songdb',
        pages: Math.max(1, bodyPages),
      });
    }
  }
  return out;
}

/**
 * 打开「粘贴歌单一键生成敬拜诗歌」弹窗
 * @param {{
 *   title?: string,
 *   category?: string,
 *   confirmLabel?: string,
 *   libSongs?: Array<object>,
 * }} [opts]
 * @returns {Promise<Array<object> | null>}
 */
export function openSongListBuilder(opts: {title?: string; category?: string; confirmLabel?: string; libSongs?: LibrarySong[]} = {}) {
  return new Promise<Song[] | null>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.id = 'svc-songlist-modal';
    mask.innerHTML = `<div class="sp-modal-card svc-songlist-card" role="dialog" aria-modal="true" aria-label="粘贴歌单批量生成">
      <header>
        <strong>${esc(opts.title || '粘贴歌单 · 批量生成敬拜诗歌与经文')}</strong>
        <span>直接粘贴微信歌单，自动匹配 8.5 万首本地歌库 + 圣经经文</span>
        <button type="button" class="mini-btn" data-act="close">取消</button>
      </header>
      <div class="svc-sl-body">
        <div class="svc-sl-input-row">
          <textarea id="svc-sl-text" rows="3" placeholder="直接粘贴歌单，例如：&#10;《阿拉法俄梅戛》《马太福音 2:1-2》《这一生最美的祝福》《恩典之路》&#10;或每行一首歌名 / 经文出处"></textarea>
          <button type="button" class="btn primary" id="svc-sl-parse">识别并匹配</button>
        </div>
        <div class="svc-sl-status muted" id="svc-sl-status">粘贴歌单后点「识别并匹配」，每首歌都可以下拉切换版本</div>
        <div class="svc-sl-list" id="svc-sl-list"></div>
      </div>
      <footer class="svc-sl-foot">
        <button type="button" class="btn" id="svc-sl-pptx" disabled title="把已匹配的诗歌与经文顺手生成 16:9 .pptx">顺手导出 PPTX…</button>
        <div class="svc-sl-foot-right">
          <button type="button" class="btn" data-act="close">取消</button>
          <button type="button" class="btn primary" id="svc-sl-ok" disabled>${esc(opts.confirmLabel || '导入敬拜环节')}</button>
        </div>
      </footer>
    </div>`;

    let rows: Row[] = [];
    let busy = false;
    let closed = false;
    const textEl = mask.querySelector<HTMLTextAreaElement>('#svc-sl-text')!;
    const parseBtn = mask.querySelector<HTMLButtonElement>('#svc-sl-parse')!;
    const statusEl = mask.querySelector<HTMLElement>('#svc-sl-status')!;
    const listEl = mask.querySelector<HTMLElement>('#svc-sl-list')!;
    const pptxBtn = mask.querySelector<HTMLButtonElement>('#svc-sl-pptx')!;
    const okBtn = mask.querySelector<HTMLButtonElement>('#svc-sl-ok')!;

    const close = (val: Song[] | null) => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const masks = document.querySelectorAll<HTMLElement>('.sp-modal-mask:not(.hidden)');
      if (masks[masks.length - 1] !== mask) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') && mask.contains(activeEl)) {
        (activeEl as HTMLElement).blur();
        return;
      }
      if (!busy) close(null);
    };

    const paint = () => {
      if (closed) return;
      const matched = rows.filter((r) => r.kind !== 'none').length;
      const missed = rows.length - matched;
      statusEl.textContent = rows.length
        ? `共识别 ${rows.length} 项：已匹配 ${matched} 项${missed ? ` · 未匹配 ${missed} 项（可改关键字回车重搜）` : ' · 全部命中'}`
        : '粘贴歌单后点「识别并匹配」，支持带《》、编号、串烧 &/+ 与经文出处';
      okBtn.disabled = busy || !matched;
      pptxBtn.disabled = busy || !matched;
      parseBtn.disabled = busy;

      const dis = busy ? 'disabled' : '';
      listEl.innerHTML = rows.map((r, idx) => {
        const rid = esc(r.id);
        if (r.kind === 'bible') {
          return `<div class="svc-sl-row is-ok" data-rid="${rid}">
            <b>${String(idx + 1).padStart(2, '0')}</b>
            <span class="svc-sl-badge is-bible">圣经 · ${r.bibleDraft!.pages}页</span>
            <strong class="svc-sl-name">${esc(r.bibleDraft!.title)}</strong>
            <span class="svc-sl-meta muted">已自动按大屏分页</span>
            <button type="button" class="mini-btn" data-del="${rid}" ${dis} title="移除">✕</button>
          </div>`;
        }
        if (r.kind === 'song') {
          return `<div class="svc-sl-row is-ok" data-rid="${rid}">
            <b>${String(idx + 1).padStart(2, '0')}</b>
            <span class="svc-sl-badge">诗歌</span>
            <input type="text" class="svc-sl-q" data-requery="${rid}" value="${esc(r.query)}" ${dis} title="修改关键词按回车重搜" />
            <select class="svc-sl-ver" data-ver="${rid}" ${dis}>
              ${r.candidates.map((c) => `<option value="${esc(c.key)}" ${c.key === r.selectedKey ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}
            </select>
            <button type="button" class="mini-btn" data-del="${rid}" ${dis} title="移除">✕</button>
          </div>`;
        }
        return `<div class="svc-sl-row is-miss" data-rid="${rid}">
          <b>${String(idx + 1).padStart(2, '0')}</b>
          <span class="svc-sl-badge is-miss">未找到</span>
          <input type="text" class="svc-sl-q" data-requery="${rid}" value="${esc(r.query)}" ${dis} placeholder="改写关键词按回车重搜" />
          <button type="button" class="mini-btn" data-retry="${rid}" ${dis}>重搜</button>
          <button type="button" class="mini-btn" data-del="${rid}" ${dis} title="移除">✕</button>
        </div>`;
      }).join('');
    };

    const runMatch = async () => {
      if (busy || closed) return;
      const tokens = parseSongListInput(textEl.value);
      if (!tokens.length) return toast('请先粘贴歌名或经文列表');
      busy = true;
      statusEl.textContent = `正在匹配 ${tokens.length} 项…`;
      paint();
      try {
        const libSongs = Array.isArray(opts.libSongs) ? opts.libSongs : [];
        const matched = await Promise.all(tokens.map((t) => resolveOneToken(t, libSongs)));
        if (closed) return;
        rows = matched;
      } finally {
        busy = false;
        paint();
      }
    };

    const requeryRow = async (rid: string, nextQ: string) => {
      if (busy || closed) return;
      const q = String(nextQ || '').trim();
      const target = rows.find((r) => r.id === rid);
      if (!q || !target) return;
      busy = true;
      paint();
      try {
        const nextRow = await resolveOneToken(q, opts.libSongs || []);
        if (closed) return;
        const at = rows.findIndex((r) => r.id === rid);
        if (at >= 0) rows[at] = nextRow;
      } finally {
        busy = false;
        paint();
      }
    };

    parseBtn.onclick = runMatch;
    mask.addEventListener('input', (e) => {
      const inp = (e.target as HTMLElement).closest<HTMLInputElement>('[data-requery]');
      if (inp) {
        const row = rows.find((r) => r.id === inp.dataset.requery);
        if (row) row.query = inp.value;
      }
    });
    mask.addEventListener('change', (e) => {
      const sel = (e.target as HTMLElement).closest<HTMLSelectElement>('[data-ver]');
      if (sel) {
        const row = rows.find((r) => r.id === sel.dataset.ver);
        if (row) row.selectedKey = sel.value;
      }
    });
    mask.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && (e.target as HTMLElement).matches('[data-requery]')) {
        e.preventDefault();
        requeryRow((e.target as HTMLElement).dataset.requery!, (e.target as HTMLInputElement).value);
      }
    });
    mask.addEventListener('click', async (e) => {
      if (e.target === mask || (e.target as HTMLElement).closest<HTMLElement>('[data-act="close"]')) {
        if (!busy) close(null);
        return;
      }
      if (busy) return;
      const del = (e.target as HTMLElement).closest<HTMLElement>('[data-del]');
      if (del) {
        const at = rows.findIndex((r) => r.id === del.dataset.del);
        if (at >= 0) rows.splice(at, 1);
        paint();
        return;
      }
      const retry = (e.target as HTMLElement).closest<HTMLElement>('[data-retry]');
      if (retry) {
        const rid = retry.dataset.retry;
        const row = rows.find((r) => r.id === rid);
        requeryRow(rid!, row?.query || '');
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLElement>('#svc-sl-pptx')) {
        busy = true;
        paint();
        try {
          const songs = await materializeRows(rows, opts.category);
          if (closed) return;
          if (!songs.length) return toast('没有可导出的诗歌');
          openExportPptxDialog(songs, opts.category || '敬拜诗歌');
        } catch (err) {
          toast('准备 PPTX 失败：' + ((err as Error)?.message || err), 5000);
        } finally {
          busy = false;
          paint();
        }
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLElement>('#svc-sl-ok')) {
        busy = true;
        statusEl.textContent = '正在读取完整歌词…';
        paint();
        try {
          const songs = await materializeRows(rows, opts.category);
          if (closed) return;
          if (!songs.length) {
            toast('没有已匹配的诗歌或经文');
            return;
          }
          close(songs);
        } catch (err) {
          toast('生成失败：' + ((err as Error)?.message || err), 5000);
        } finally {
          busy = false;
          paint();
        }
      }
    });

    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    paint();
    textEl.focus();
  });
}
