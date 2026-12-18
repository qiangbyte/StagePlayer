import type {Draft} from './lyrics-show.js';
import type {SongHit, SongDetail} from './util.js';
export interface Author {id: number; name: string; orderBy: string; songCount: number}
export interface Slide {kind: 'cover' | 'scripture' | 'lyric'; title: string; subtitle: string; lines: string[]; footer: string}
// 离线诗歌库（songs.db）检索 + 一键导入歌词库 / 直接生成 16:9 PPT (.pptx)

import { invoke, esc, toast, pickFiles, lsGet, lsSet } from './util.js';
import { buildCoverPage } from './lyrics-show-render.js';
import { runImport } from './import-progress.js';
import { songSheet } from './lyrics-layout.js';

const LS_PPTX_THEME = 'sp.pptx.theme';
const LS_PPTX_LINES = 'sp.pptx.pageLines';
const LS_SONGDB_LANG = 'sp.songdb.lang';

const PPTX_THEMES = [
  { id: 'dark', label: '深蓝夜空（现场推荐）' },
  { id: 'warm', label: '暖金圣殿' },
  { id: 'forest', label: '苍翠松影' },
  { id: 'chroma', label: '🟢 直播绿幕底部字幕' },
  { id: 'light', label: '素宣白底' },
];

/** 把原始 songs.db 的歌词文本转为干净歌词（剥离顶部词曲/译词/编曲/演唱署名行与残留 HTML，并补上 [封面]） */
export function normalizeDbSongText(detail: SongDetail) {
  const raw = String(detail?.content || '')
    .replace(/<br\s*\/?>|<\/p>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  const title = String(detail?.name || '未命名').trim();
  const author = String(detail?.authorName || '').trim();
  let lyricist = String(detail?.lyricist || '').trim();
  let composer = String(detail?.composer || '').trim();
  let singer = author;

  // 去掉开头的词曲/译词/编曲/演唱等署名行（放进封面副标，绝不混入 [V1] 唱词）
  const CREDIT_LINE_RE = /^(?:词\s*[、/／&]\s*曲|詞\s*[、/／&]\s*曲|词曲|詞曲|作词|作詞|作曲|中译词|中譯詞|译词|譯詞|翻译|翻譯|编曲|編曲|混音|制作|製作|专辑|專輯|演唱|原唱|主唱|翻唱|诗本|詩本|出处|出處|词|詞|曲|lyrics?(?:\s*[&/]\s*music)?|words?(?:\s*[&/]\s*music)?|music)\s*(?:[:：]|\s+)/i;
  const lines = raw.split('\n');
  const creditLines = [];
  let startIdx = 0;
  while (startIdx < lines.length && startIdx < 12) {
    const t = lines[startIdx].trim();
    if (!t) { startIdx += 1; continue; }
    if (CREDIT_LINE_RE.test(t)) {
      creditLines.push(t);
      const val = t.replace(CREDIT_LINE_RE, '').trim();
      if (/^(词\s*[、/／&]\s*曲|詞\s*[、/／&]\s*曲|词曲|詞曲|作词|作詞|中译词|译词|词|詞|lyrics?|words?)/i.test(t) && val && !lyricist) {
        lyricist = val;
      } else if (/^(作曲|曲|music)/i.test(t) && val && !composer) {
        composer = val;
      } else if (/^(演唱|原唱|主唱)/i.test(t) && val && !singer) {
        singer = val;
      }
      startIdx += 1;
      continue;
    }
    break;
  }
  const body = lines.slice(startIdx).join('\n').trim();
  const credit = lyricist && composer && lyricist !== composer
    ? `词：${lyricist} · 曲：${composer}`
    : (lyricist || composer || '');
  const cover = buildCoverPage({
    title,
    lyricist: credit,
    singer,
  });
  return {
    title,
    text: body ? `${cover}\n\n${body}\n` : `${cover}\n`,
    body,
    lyricist: credit,
    singer,
    rawCredits: creditLines.join(' '),
  };
}

/** 把一首或多首歌曲（统一 { title, text, lyricist?, singer? }）转为 Rust write_pptx_file 所需的 PptxSlideInput[] */
export function buildPptxSlidesFromSongs(songList: Draft[], { pageLines = 0, includeCover = true } = {}) {
  const slides: Slide[] = [];
  for (const s of songList || []) {
    const title = String(s?.title || (s as {name?: string})?.name || '未命名').trim();
    const rawText = String(s?.text || '').trim();
    const sheet = songSheet({ text: rawText, order: s.order, layout: { pageLines, subtitle: false } });
    const hasCover = sheet.sections.some((sec) => sec.type === 'cover');
    const subParts = [s?.singer, s?.lyricist].filter(Boolean);
    if (includeCover && !hasCover) {
      slides.push({
        kind: 'cover',
        title,
        subtitle: subParts.join(' · '),
        lines: [],
        footer: '',
      });
    }
    for (const sec of sheet.sections || []) {
      const secLines = sheet.lines.slice(sec.start, sec.end).filter((l) => String(l).trim());
      if (!secLines.length) continue;
      if (sec.type === 'cover') {
        if (!includeCover) continue;
        slides.push({
          kind: 'cover',
          title: secLines[0] || title,
          subtitle: secLines.slice(1).join(' · ') || subParts.join(' · '),
          lines: [],
          footer: '',
        });
      } else if (/经文|聖經|圣经/.test(sec.name || '')) {
        slides.push({
          kind: 'scripture',
          title: secLines[0] || title,
          subtitle: '',
          lines: secLines.length > 1 ? secLines.slice(1) : secLines,
          footer: title,
        });
      } else {
        slides.push({
          kind: 'lyric',
          title,
          subtitle: '',
          lines: secLines,
          footer: sec.name ? `${title} · ${sec.name}` : title,
        });
      }
    }
  }
  return slides;
}

/** 从歌词库直接导出单首或整类歌曲为 .pptx 的轻量弹窗 */
export function openExportPptxDialog(songList: Draft[], defaultTitle = '敬拜诗歌') {
  const list = (songList || []).filter((s) => s && (s.text || s.title));
  if (!list.length) return toast('没有可生成 PPT 的歌曲');
  const savedTheme = lsGet(LS_PPTX_THEME, 'dark') as string || 'dark';
  const savedLines = String(lsGet(LS_PPTX_LINES, 0) ?? 0);

  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.innerHTML = `
    <div class="sp-modal-card" style="width:min(460px,92vw)">
      <div class="sp-modal-title">📽️ 生成敬拜 PPT（${list.length} 首）</div>
      <div class="sp-modal-msg">直接生成标准 16:9 高清 .pptx，可在 PowerPoint / WPS 或本软件「文稿」模块直接播放。</div>
      <div class="pop-row" style="margin-top:8px">
        <label for="pptx-exp-theme" style="min-width:74px">背景风格</label>
        <select id="pptx-exp-theme" style="flex:1">
          ${PPTX_THEMES.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join('')}
        </select>
      </div>
      <div class="pop-row" style="margin-top:8px">
        <label for="pptx-exp-lines" style="min-width:74px">每页句数</label>
        <select id="pptx-exp-lines" style="flex:1">
          <option value="0">按原段落分页（推荐）</option>
          <option value="2">2 句 / 页（直播字幕）</option>
          <option value="4">4 句 / 页（标准主屏）</option>
        </select>
      </div>
      <div class="sp-modal-actions" style="margin-top:16px;flex-wrap:wrap">
        <button type="button" class="btn" data-role="cancel">取消</button>
        <button type="button" class="btn" data-role="save-file">另存为 .pptx…</button>
        <button type="button" class="btn primary" data-role="to-ppt">生成并导入文稿播放</button>
      </div>
    </div>`;

  const selTheme = mask.querySelector<HTMLSelectElement>('#pptx-exp-theme')!;
  const selLines = mask.querySelector<HTMLSelectElement>('#pptx-exp-lines')!;
  if (selTheme) selTheme.value = PPTX_THEMES.some((t) => t.id === savedTheme) ? savedTheme : 'dark';
  if (selLines) selLines.value = ['0', '2', '4'].includes(savedLines) ? savedLines : '0';

  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      close();
    }
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  document.addEventListener('keydown', onKey, true);
  mask.querySelector<HTMLElement>('[data-role="cancel"]')?.addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  const buildNow = () => {
    const theme = selTheme?.value || 'dark';
    const pageLines = Number(selLines?.value ?? 0);
    lsSet(LS_PPTX_THEME, theme);
    lsSet(LS_PPTX_LINES, pageLines);
    const slides = buildPptxSlidesFromSongs(list, { pageLines, includeCover: true });
    return { theme, slides };
  };

  mask.querySelector<HTMLElement>('[data-role="save-file"]')?.addEventListener('click', async () => {
    const { theme, slides } = buildNow();
    if (!slides.length) return toast('歌曲内容为空，无法生成 PPT');
    const safeName = String(defaultTitle || '敬拜诗歌').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || '敬拜诗歌';
    try {
      const path = await invoke('pick_save_path', { defaultName: `${safeName}.pptx`, extensions: ['pptx'] });
      if (!path) return;
      await invoke('export_lyrics_pptx', { path, slides, theme });
      close();
      toast(`已生成 PPT（${slides.length} 页）→ ${path}`, 4200);
    } catch (err) {
      toast('生成 PPT 失败：' + ((err as Error)?.message || err), 6000);
    }
  });

  mask.querySelector<HTMLElement>('[data-role="to-ppt"]')?.addEventListener('click', async () => {
    const { theme, slides } = buildNow();
    if (!slides.length) return toast('歌曲内容为空，无法生成 PPT');
    try {
      const outPath = await invoke('generate_lyrics_pptx_local', {
        fileName: defaultTitle || '敬拜诗歌',
        slides,
        theme,
      });
      close();
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'ppt' }));
      document.dispatchEvent(new CustomEvent('sp:drop-files', { detail: { module: 'ppt', paths: [outPath] } }));
      toast(`已生成 ${slides.length} 页 PPT 并导入「文稿」模块`, 3800);
    } catch (err) {
      toast('生成 PPT 失败：' + ((err as Error)?.message || err), 6000);
    }
  });

  document.body.appendChild(mask);
}

/**
 * 打开离线诗歌库检索弹窗（查询 song_author_info → song_info → song_content）
 * @param {{ onImportSongs: (songs: Array<{title, text, lyricist, singer, category, source}>) => void, defaultCategory?: string }} opts
 */
export function openSongDbModal({ onImportSongs, defaultCategory = '' }: {defaultCategory?: string; onImportSongs?(songs: Draft[]): void} = {}) {
  let lang = Number(lsGet(LS_SONGDB_LANG, 2));
  if (![0, 1, 2].includes(lang)) lang = 2;
  let authors: Author[] = [];
  let selectedAuthorId: number | null = null;
  let results: SongHit[] = [];
  let activeSongId: number | null = null;
  let activeDetail: SongDetail | null = null;
  let searchSeq = 0;
  let loadSeq = 0;
  let previewSeq = 0;
  const checkedMap = new Map<number,SongHit>(); // songId -> SongSearchItem
  let searchTimer = 0;

  const savedTheme = lsGet(LS_PPTX_THEME, 'dark') as string || 'dark';
  const savedLines = String(lsGet(LS_PPTX_LINES, 0) ?? 0);

  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.innerHTML = `
    <div class="sp-modal-card songdb-modal">
      <div class="songdb-head">
        <div class="songdb-title-wrap">
          <div class="sp-modal-title" style="margin:0">📚 离线诗歌库</div>
          <span class="songdb-stat muted" id="songdb-stat">正在检测 songs.db…</span>
        </div>
        <div class="songdb-head-right">
          <div class="songdb-lang-tabs" id="songdb-lang-tabs">
            <button type="button" class="mini-btn ${lang === 2 ? 'accent' : ''}" data-lang="2">简体</button>
            <button type="button" class="mini-btn ${lang === 1 ? 'accent' : ''}" data-lang="1">繁体</button>
            <button type="button" class="mini-btn ${lang === 0 ? 'accent' : ''}" data-lang="0">全部</button>
          </div>
          <button type="button" class="mini-btn" id="songdb-pick-file" title="选择或导入本地 songs.db 文件">选择 songs.db…</button>
          <button type="button" class="bible-quick-x" data-role="close" aria-label="关闭">×</button>
        </div>
      </div>

      <div class="songdb-search-bar">
        <input type="search" class="sp-modal-input" id="songdb-q" placeholder="搜索歌名、作者/诗本或歌词关键字（回车立即查）…" autocomplete="off" />
        <label class="check" style="white-space:nowrap;font-size:12.5px">
          <input type="checkbox" id="songdb-in-lyrics" /> 搜歌词正文
        </label>
      </div>

      <div class="songdb-body">
        <div class="songdb-col songdb-authors-col">
          <input type="search" class="rename-input" id="songdb-author-filter" placeholder="筛选作者 / 诗本…" />
          <div class="songdb-list" id="songdb-authors"></div>
        </div>

        <div class="songdb-col songdb-songs-col">
          <div class="songdb-col-head">
            <span id="songdb-res-count">歌曲列表</span>
            <span class="songdb-picked-wrap">
              <span id="songdb-checked-tip" class="muted"></span>
              <button type="button" class="mini-btn hidden" id="songdb-clear-checked">清空勾选</button>
            </span>
          </div>
          <div class="songdb-list" id="songdb-results"></div>
        </div>

        <div class="songdb-col songdb-preview-col">
          <div class="songdb-preview-head">
            <div class="songdb-preview-title" id="songdb-pv-title">选择一首诗歌预览歌词</div>
            <div class="songdb-preview-sub muted" id="songdb-pv-sub">支持左侧按作者/诗本浏览，或勾选多首批量生成一份敬拜 PPT</div>
          </div>
          <pre class="songdb-preview-body" id="songdb-pv-body"></pre>
        </div>
      </div>

      <div class="songdb-foot">
        <div class="songdb-pptx-opts">
          <label class="muted" style="font-size:12px">PPT风格</label>
          <select id="songdb-pptx-theme" class="bible-ver-select">
            ${PPTX_THEMES.map((t) => `<option value="${t.id}">${esc(t.label)}</option>`).join('')}
          </select>
          <select id="songdb-pptx-lines" class="bible-ver-select">
            <option value="0">按原段落</option>
            <option value="2">2句/页</option>
            <option value="4">4句/页</option>
          </select>
        </div>
        <div class="songdb-actions">
          <button type="button" class="btn" id="songdb-act-import">导入歌词库</button>
          <button type="button" class="btn" id="songdb-act-save-pptx">导出 .pptx…</button>
          <button type="button" class="btn primary" id="songdb-act-gen-ppt">直接生成 PPT 并导入文稿</button>
        </div>
      </div>
    </div>`;

  const $m = (sel: string) => mask.querySelector<HTMLElement>(sel)!;
  const selTheme = ($m('#songdb-pptx-theme') as HTMLSelectElement);
  const selLines = ($m('#songdb-pptx-lines') as HTMLSelectElement);
  if (selTheme) selTheme.value = PPTX_THEMES.some((t) => t.id === savedTheme) ? savedTheme : 'dark';
  if (selLines) selLines.value = ['0', '2', '4'].includes(savedLines) ? savedLines : '0';

  const onKey = (ev: KeyboardEvent) => {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      close();
    }
  };
  const close = () => {
    clearTimeout(searchTimer);
    loadSeq++;
    searchSeq++;
    previewSeq++;
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  document.addEventListener('keydown', onKey, true);
  $m('[data-role="close"]')?.addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

  const paintCheckedTip = () => {
    const n = checkedMap.size;
    const tip = $m('#songdb-checked-tip');
    const clr = $m('#songdb-clear-checked');
    if (tip) tip.textContent = n ? `已勾 ${n} 首` : '';
    if (clr) clr.classList.toggle('hidden', !n);
    const labelSuffix = n ? `（${n} 首）` : '';
    if ($m('#songdb-act-import')) $m('#songdb-act-import').textContent = `导入歌词库${labelSuffix}`;
    if ($m('#songdb-act-save-pptx')) $m('#songdb-act-save-pptx').textContent = `导出 .pptx${labelSuffix}…`;
    if ($m('#songdb-act-gen-ppt')) $m('#songdb-act-gen-ppt').textContent = `直接生成 PPT 并导入文稿${labelSuffix}`;
  };

  const renderAuthors = () => {
    const box = $m('#songdb-authors');
    if (!box) return;
    const q = (($m('#songdb-author-filter') as HTMLInputElement)?.value || '').trim().toLowerCase();
    const list = q ? authors.filter((a) => a.name.toLowerCase().includes(q)) : authors;
    const allBtn = `<button type="button" class="songdb-row ${selectedAuthorId == null ? 'active' : ''}" data-aid="">
      <span class="songdb-row-name">全部作者 / 诗本</span>
      <span class="songdb-row-cnt mono">${authors.length}</span>
    </button>`;
    const rows = list.map((a) => `
      <button type="button" class="songdb-row ${selectedAuthorId === a.id ? 'active' : ''}" data-aid="${a.id}" title="${esc(a.name)}">
        <span class="songdb-row-name">${esc(a.name)}</span>
        <span class="songdb-row-cnt mono">${a.songCount}</span>
      </button>`).join('');
    box.innerHTML = allBtn + rows;
  };

  const renderResults = () => {
    const box = $m('#songdb-results');
    const cnt = $m('#songdb-res-count');
    if (cnt) cnt.textContent = `找到 ${results.length} 首${results.length >= 100 ? '+' : ''}`;
    if (!box) return;
    if (!results.length) {
      box.innerHTML = '<div class="empty-tip">没有匹配的诗歌，换个关键字或切换简/繁体试试</div>';
      return;
    }
    box.innerHTML = results.map((r) => `
      <div class="songdb-song-row ${r.id === activeSongId ? 'active' : ''} ${checkedMap.has(r.id) ? 'is-checked' : ''}" data-sid="${r.id}">
        <input type="checkbox" class="songdb-chk" data-chk-sid="${r.id}" ${checkedMap.has(r.id) ? 'checked' : ''} />
        <div class="songdb-song-main">
          <div class="songdb-song-top">
            <span class="songdb-song-name">${esc(r.name)}</span>
            ${r.authorName ? `<span class="songdb-song-author">${esc(r.authorName)}</span>` : ''}
          </div>
          ${r.preview ? `<div class="songdb-song-pv">${esc(r.preview)}</div>` : ''}
        </div>
      </div>`).join('');
  };

  const loadPreview = async (songId: number) => {
    const seq = ++previewSeq;
    activeDetail = null;
    activeSongId = songId;
    $m('#songdb-pv-body').textContent = '';
    $m('#songdb-pv-sub').textContent = '';
    $m('#songdb-results')?.querySelectorAll<HTMLElement>('.songdb-song-row').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.sid) === songId);
    });
    if ($m('#songdb-pv-title')) $m('#songdb-pv-title').textContent = '正在加载歌词…';
    try {
      const detail = await invoke('songdb_get', { songId });
      if (seq !== previewSeq) return;
      activeDetail = detail;
      if ($m('#songdb-pv-title')) $m('#songdb-pv-title').textContent = detail.name || '未命名';
      const meta = [
        detail.authorName ? `作者/诗本：${detail.authorName}` : '',
        detail.lyricist ? `词：${detail.lyricist}` : '',
        detail.composer && detail.composer !== detail.lyricist ? `曲：${detail.composer}` : '',
      ].filter(Boolean).join(' · ');
      if ($m('#songdb-pv-sub')) $m('#songdb-pv-sub').textContent = meta || '离线诗歌库';
      if ($m('#songdb-pv-body')) $m('#songdb-pv-body').textContent = detail.content || '（无歌词内容）';
    } catch (err) {
      if (seq !== previewSeq) return;
      $m('#songdb-pv-title').textContent = '读取失败';
      if ($m('#songdb-pv-body')) $m('#songdb-pv-body').textContent = String((err as Error)?.message || err);
    }
  };

  const runSearch = async () => {
    clearTimeout(searchTimer);
    const seq = ++searchSeq;
    $m('#songdb-res-count').textContent = '搜索中…';
    const query = (($m('#songdb-q') as HTMLInputElement)?.value || '').trim();
    const searchLyrics = !!($m('#songdb-in-lyrics') as HTMLInputElement)?.checked;
    try {
      const found = await invoke('songdb_search', {
        query: query || null,
        authorId: selectedAuthorId,
        lang,
        searchLyrics,
        limit: 100,
      });
      if (seq !== searchSeq) return;
      results = found;
      renderResults();
      if (!results.length) {
        previewSeq++;
        activeSongId = null;
        activeDetail = null;
        $m('#songdb-pv-title').textContent = '没有匹配的诗歌';
        $m('#songdb-pv-sub').textContent = '';
        $m('#songdb-pv-body').textContent = '';
      }
      if (results.length && !results.some((r) => r.id === activeSongId)) {
        loadPreview(results[0].id);
      }
    } catch (err) {
      if (seq !== searchSeq) return;
      $m('#songdb-res-count').textContent = '搜索失败';
      toast('搜索诗歌库失败：' + ((err as Error)?.message || err), 5000);
    }
  };

  const loadAll = async () => {
    const seq = ++loadSeq;
    searchSeq++;
    previewSeq++;
    activeDetail = null;
    activeSongId = null;
    checkedMap.clear();
    paintCheckedTip();
    results = [];
    authors = [];
    for (const id of ['authors', 'results', 'pv-title', 'pv-sub', 'pv-body', 'res-count']) {
      $m('#songdb-' + id).textContent = '';
    }
    try {
      const st = await invoke('songdb_status');
      if (seq !== loadSeq) return;
      const statEl = $m('#songdb-stat');
      if (!st?.available) {
        if (statEl) statEl.textContent = '未检测到 songs.db，请点右上角「选择 songs.db…」导入';
        if ($m('#songdb-authors')) $m('#songdb-authors').innerHTML = '<div class="empty-tip">未加载诗歌库</div>';
        if ($m('#songdb-results')) $m('#songdb-results').innerHTML = '<div class="empty-tip">请点右上角「选择 songs.db…」指定本地诗歌库文件</div>';
        return;
      }
      if (statEl) statEl.textContent = `${st.songCount.toLocaleString()} 首诗歌 · ${st.authorCount} 位作者/诗本`;
      const items = await invoke('songdb_authors', { lang });
      if (seq !== loadSeq) return;
      authors = items;
      if (selectedAuthorId != null && !authors.some((a) => a.id === selectedAuthorId)) {
        selectedAuthorId = null;
      }
      renderAuthors();
      await runSearch();
    } catch (err) {
      toast('加载诗歌库失败：' + ((err as Error)?.message || err), 5000);
    }
  };

  /** 获取当前要操作的目标歌曲详情列表（优先已勾选的多首，否则当前预览的 1 首） */
  const collectTargetDetails = async () => {
    const ids = checkedMap.size ? [...checkedMap.keys()] : (activeDetail ? [activeDetail.id] : []);
    if (!ids.length) {
      toast('请先选择或勾选至少一首诗歌');
      return [];
    }
    const details = [];
    for (const id of ids) {
      if (activeDetail && activeDetail.id === id) {
        details.push(activeDetail);
      } else {
        try {
          details.push(await invoke('songdb_get', { songId: id }));
        } catch { /* skip broken */ }
      }
    }
    return details;
  };

  // 事件绑定
  $m('#songdb-lang-tabs')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-lang]');
    if (!btn) return;
    lang = Number(btn.dataset.lang);
    lsSet(LS_SONGDB_LANG, lang);
    $m('#songdb-lang-tabs')?.querySelectorAll<HTMLElement>('[data-lang]').forEach((b) => {
      b.classList.toggle('accent', Number(b.dataset.lang) === lang);
    });
    selectedAuthorId = null;
    loadAll();
  });

  $m('#songdb-pick-file')?.addEventListener('click', async () => {
    const files = await pickFiles([{ name: '诗歌数据库 (songs.db)', extensions: ['db'] }], '选择 songs.db 文件');
    if (!files?.length) return;
    try {
      const st = await runImport('正在导入离线诗歌库',[files[0]],() =>
        invoke('songdb_set_file', { srcPath: files[0], copyLocal: true }));
      if (!st) return;
      toast(`已导入诗歌库（${st.songCount} 首），已复制到本软件数据目录`, 3600);
      loadAll();
    } catch (err) {
      toast('加载 songs.db 失败：' + ((err as Error)?.message || err), 6000);
    }
  });

  ($m('#songdb-author-filter') as HTMLInputElement)?.addEventListener('input', renderAuthors);
  $m('#songdb-authors')?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-aid]');
    if (!btn) return;
    const raw = btn.dataset.aid;
    selectedAuthorId = raw === '' ? null : Number(raw);
    renderAuthors();
    runSearch();
  });

  ($m('#songdb-q') as HTMLInputElement)?.addEventListener('input', e => {
    ++searchSeq;
    clearTimeout(searchTimer);
    if (!e.isComposing) searchTimer = setTimeout(runSearch, 240);
  });
  ($m('#songdb-q') as HTMLInputElement)?.addEventListener('compositionend', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 240);
  });
  ($m('#songdb-q') as HTMLInputElement)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.repeat) {
      e.preventDefault();
      clearTimeout(searchTimer);
      runSearch();
    }
  });
  ($m('#songdb-in-lyrics') as HTMLInputElement)?.addEventListener('change', runSearch);

  $m('#songdb-clear-checked')?.addEventListener('click', () => {
    checkedMap.clear();
    paintCheckedTip();
    renderResults();
  });

  $m('#songdb-results')?.addEventListener('click', (e) => {
    const chk = (e.target as HTMLElement).closest<HTMLInputElement>('.songdb-chk');
    if (chk) {
      e.stopPropagation();
      const sid = Number(chk.dataset.chkSid);
      const item = results.find((r) => r.id === sid);
      if (chk.checked && item) checkedMap.set(sid, item);
      else checkedMap.delete(sid);
      chk.closest<HTMLElement>('.songdb-song-row')?.classList.toggle('is-checked', chk.checked);
      paintCheckedTip();
      return;
    }
    const row = (e.target as HTMLElement).closest<HTMLElement>('.songdb-song-row');
    if (!row) return;
    const sid = Number(row.dataset.sid);
    if (sid) loadPreview(sid);
  });

  // 动作 1：导入歌词库
  $m('#songdb-act-import')?.addEventListener('click', async () => {
    const details = await collectTargetDetails();
    if (!details.length) return;
    const converted = details.map((d) => {
      const norm = normalizeDbSongText(d);
      return {
        title: norm.title,
        text: norm.text,
        lyricist: norm.lyricist,
        singer: norm.singer,
        category: defaultCategory || d.authorName || '诗歌库',
        source: 'songdb',
      };
    });
    if (typeof onImportSongs === 'function') {
      onImportSongs(converted);
    }
    close();
    toast(converted.length === 1
      ? `已导入「${converted[0].title}」到歌词库`
      : `已批量导入 ${converted.length} 首诗歌到歌词库`, 3600);
  });

  // 动作 2：另存为 .pptx
  $m('#songdb-act-save-pptx')?.addEventListener('click', async () => {
    const details = await collectTargetDetails();
    if (!details.length) return;
    const theme = selTheme?.value || 'dark';
    const pageLines = Number(selLines?.value ?? 0);
    lsSet(LS_PPTX_THEME, theme);
    lsSet(LS_PPTX_LINES, pageLines);
    const normalized = details.map(normalizeDbSongText);
    const slides = buildPptxSlidesFromSongs(normalized, { pageLines, includeCover: true });
    const defName = normalized.length === 1
      ? normalized[0].title
      : `${normalized[0].title}等${normalized.length}首敬拜诗歌`;
    const safeName = defName.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || '敬拜诗歌';
    try {
      const path = await invoke('pick_save_path', { defaultName: `${safeName}.pptx`, extensions: ['pptx'] });
      if (!path) return;
      await invoke('export_lyrics_pptx', { path, slides, theme });
      toast(`已生成 PPT（${normalized.length} 首 / ${slides.length} 页）→ ${path}`, 4500);
    } catch (err) {
      toast('生成 PPT 失败：' + ((err as Error)?.message || err), 6000);
    }
  });

  // 动作 3：一键生成 .pptx 并导入「文稿」模块直接播放
  $m('#songdb-act-gen-ppt')?.addEventListener('click', async () => {
    const details = await collectTargetDetails();
    if (!details.length) return;
    const theme = selTheme?.value || 'dark';
    const pageLines = Number(selLines?.value ?? 0);
    lsSet(LS_PPTX_THEME, theme);
    lsSet(LS_PPTX_LINES, pageLines);
    const normalized = details.map(normalizeDbSongText);
    const slides = buildPptxSlidesFromSongs(normalized, { pageLines, includeCover: true });
    const defName = normalized.length === 1
      ? normalized[0].title
      : `${normalized[0].title}等${normalized.length}首敬拜诗歌`;
    try {
      const outPath = await invoke('generate_lyrics_pptx_local', {
        fileName: defName,
        slides,
        theme,
      });
      close();
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'ppt' }));
      document.dispatchEvent(new CustomEvent('sp:drop-files', { detail: { module: 'ppt', paths: [outPath] } }));
      toast(`已直接生成 ${slides.length} 页敬拜 PPT 并导入「文稿」模块`, 4200);
    } catch (err) {
      toast('生成 PPT 失败：' + ((err as Error)?.message || err), 6000);
    }
  });

  document.body.appendChild(mask);
  paintCheckedTip();
  loadAll();
  requestAnimationFrame(() => ($m('#songdb-q') as HTMLInputElement)?.focus());
}
