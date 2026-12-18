import type {Draft, LibrarySong} from './lyrics-show.js';
type ImageSource = string | {path?: string | null; url?: string; img?: string} | null | undefined;
export interface Hit extends Partial<Draft> {
  title: string; aiRecall?: boolean; isSongDb?: boolean; preview?: string; imageDataUrl?: string; word?: string; songId?: number; cacheId?: string; local?: boolean; scorePath?: string | null;
}
type Generated = Hit & {text: string};
type Choice = Draft & {mode: 'update' | 'add'; addToProgram: boolean};
interface Hooks {
  current?: Draft | null; categories?: string[]; defaultCategory?: string; defaultAddToProgram?: boolean;
  onCreateCategory?(name: string): void; updateSong?(data: Draft): LibrarySong | null;
  addToProgram?(song: LibrarySong | null): void;
}
interface Options extends Hooks {
  defaultKeyword?: string; currentTitle?: string; currentText?: string; currentScore?: LibrarySong['score'];
  currentHymnal?: string; currentLyricist?: string; currentSinger?: string; allowUpdate?: boolean;
}
// 搜歌谱 → 选诗本版本 → AI 视觉识词（对照原谱改）→ 入库
// 本地缓存：AI/手改过的歌优先出现在搜索列表，库里删了也能再加入

import { esc, invoke, toast, convertFileSrc, pickFiles, IMAGE_EXT, fileName } from './util.js';
import { searchScoreCache, upsertScoreCache, removeScoreCache } from './score-cache.js';
import { ensureLocalMedia } from './media-vault.js';
import { ensureCoverPage, defaultLshowBg } from './lyrics-show-render.js';
import { normalizeJianpuInText, looksLikeJianpuLine, renderJianpuEditorRow } from './jianpu.js';
import { reformatScoreLyrics } from './score-lyrics-format.js';
import { normalizeDbSongText, openExportPptxDialog } from './song-db-ui.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';

const LS_SCORE_TPL = 'sp.score.template';
const LS_SCORE_PAGE_LINES = 'sp.score.pageLines';
const LS_SONGDB_LANG = 'sp.songdb.lang';
const LS_SCORE_CAT = 'sp.score.lastCategory';

async function withSearchTimeout<T>(request: Promise<T>) {
  let timer: number | undefined;
  try {
    const timeout = new Promise<never>((_,reject) => {
      timer = setTimeout(() => reject(new Error('查询超时，请重试')), 12000);
    });
    return await Promise.race([request,timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 展示用：本地 path → asset URL；外网 url 原样 */
function scoreDisplaySrc(scoreOrImg: ImageSource): string {
  if (!scoreOrImg) return '';
  if (typeof scoreOrImg === 'string') {
    const s = scoreOrImg.trim();
    if (!s) return '';
    if (s.startsWith('http') || s.startsWith('data:') || s.startsWith('asset:') || s.startsWith('blob:')) return s;
    try { return convertFileSrc(s); } catch { return s; }
  }
  const path = String(scoreOrImg.path || '').trim();
  const url = String(scoreOrImg.url || scoreOrImg.img || '').trim();
  if (path && !path.startsWith('http') && !path.startsWith('data:')) {
    try { return convertFileSrc(path); } catch { /* fallthrough */ }
  }
  if (url) return scoreDisplaySrc(url);
  if (path) return scoreDisplaySrc(path);
  return '';
}

/** 给 AI / 下载用：优先外网 url，否则本地绝对路径 */
function scoreAiSrc(scoreOrImg: ImageSource) {
  if (!scoreOrImg) return '';
  if (typeof scoreOrImg === 'string') return scoreOrImg.trim();
  const url = String(scoreOrImg.url || '').trim();
  const path = String(scoreOrImg.path || '').trim();
  if (url.startsWith('http') || url.startsWith('data:')) return url;
  if (path) return path;
  return url;
}

/**
 * @param {{ defaultKeyword?: string, currentTitle?: string, currentText?: string, currentScore?: object|null, currentHymnal?: string, allowUpdate?: boolean }} [opts]
 * @returns {Promise<{ title: string, text: string, hymnal: string, img: string, score?: object, cues?: array, mode?: 'add'|'update' } | null>}
 */
export function openScoreSearchDialog(opts: Options = {}) {
  return new Promise<Choice | null>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    const canUpdate = !!opts.allowUpdate;

    mask.innerHTML = `
      <div class="sp-modal-card score-search-card">
        <div class="score-modal-hd">
          <div class="sp-modal-title">${canUpdate ? '再改歌词 / 搜诗歌' : '搜诗歌 / 歌谱'}</div>
          <div class="score-steps" id="score-steps" aria-label="生成步骤">
            <span class="score-step active" data-step="1"><i>1</i>搜歌选词</span>
            <span class="score-step-sep">›</span>
            <span class="score-step" data-step="2"><i>2</i>排版 / 识谱</span>
            <span class="score-step-sep">›</span>
            <span class="score-step" data-step="3"><i>3</i>入库 / 生成PPT</span>
          </div>
        </div>
        <div class="score-search-bar">
          <input type="search" class="sp-modal-input score-search-input" id="score-q"
            placeholder="输入歌名、作者/诗本或歌词，例如：赞美之泉、奇异恩典" value="${esc(opts.defaultKeyword || opts.currentTitle || '')}" />
          <select id="score-db-lang" class="score-tpl-sel" title="本地诗歌库语言">
            <option value="2">简体</option>
            <option value="1">繁体</option>
            <option value="0">简繁</option>
          </select>
          <button type="button" class="btn primary" data-role="search">搜索</button>
          <button type="button" class="btn" data-role="ai-find" title="没找到时用 AI 帮找词">AI 找词</button>
        </div>
        <div class="score-status-row">
          <div class="score-search-status" id="score-status" role="status">输入歌名、作者或歌词搜索</div>
        </div>
        <div class="score-search-body">
          <div class="score-search-results" id="score-results"></div>
          <div class="score-search-preview is-empty" id="score-preview">
            <div class="score-preview-empty" id="score-preview-empty">
              <div class="score-empty-icon">🎼</div>
              <div class="score-empty-title">在左侧选择一首诗歌或歌谱版本</div>
              <div class="score-empty-sub">本地诗歌库点选即可直接入库（默认 4 句一段）；在线歌谱支持对照原谱 AI 识词精修</div>
            </div>
            <div class="score-preview-pane hidden" id="score-preview-pane">
              <div class="score-preview-hd">
                <span id="score-preview-meta"></span>
                <div class="score-preview-hd-actions">
                  <button type="button" class="mini-btn hidden" id="score-use-word" title="套用接口自带的参考歌词">套用参考词</button>
                  <button type="button" class="mini-btn" data-role="replace-score" title="选择本地图片替换左侧原谱">换原谱</button>
                  <a class="score-preview-link hidden" id="score-preview-link" href="#" target="_blank" rel="noreferrer">新窗口打开</a>
                </div>
              </div>
              <div class="score-preview-split">
                <div class="score-preview-img-wrap" id="score-img-wrap">
                  <div class="score-zoom-bar hidden" id="score-zoom-bar">
                    <button type="button" class="mini-btn" data-zoom="out" title="缩小">−</button>
                    <span id="score-zoom-val" class="mono">100%</span>
                    <button type="button" class="mini-btn" data-zoom="in" title="放大">+</button>
                    <button type="button" class="mini-btn" data-zoom="fit" title="适应宽度">适应</button>
                    <span class="score-ver-nav hidden" id="score-ver-nav">
                      <button type="button" class="mini-btn" data-score-ver="-1" title="上一版简谱">◂</button>
                      <span id="score-ver-label" class="mono">1/1</span>
                      <button type="button" class="mini-btn" data-score-ver="1" title="下一版简谱">▸</button>
                    </span>
                    <button type="button" class="mini-btn accent" data-role="copy-score-img" title="复制当前简谱图片到剪贴板（微信/Word/PPT 直接 Ctrl+V 粘贴）">📋 复制简谱</button>
                    <button type="button" class="mini-btn" data-role="save-score-img" title="将当前简谱图片保存到本地">💾 保存</button>
                  </div>
                  <img id="score-preview-img" class="score-preview-img hidden" alt="原谱" referrerpolicy="no-referrer" />
                  <div class="score-preview-ph" id="score-preview-ph">
                    <div>暂无原谱可对照</div>
                    <button type="button" class="mini-btn accent" data-role="pick-score">选择原谱图片</button>
                  </div>
                </div>
                <div class="score-preview-edit">
                  <div class="score-meta-fields">
                    <label class="score-meta-field">歌名
                      <input type="text" id="score-meta-title" class="sp-modal-input score-meta-input" placeholder="歌名" />
                    </label>
                    <label class="score-meta-field">作词
                      <input type="text" id="score-meta-lyricist" class="sp-modal-input score-meta-input" placeholder="作词" />
                    </label>
                    <label class="score-meta-field">原唱
                      <input type="text" id="score-meta-singer" class="sp-modal-input score-meta-input" placeholder="原唱" />
                    </label>
                    <button type="button" class="mini-btn accent" data-role="sync-cover" title="用上面三项重写首页 [封面]">写首页</button>
                  </div>
                  <div class="score-preview-tools">
                    <button type="button" class="mini-btn accent" data-role="ai-run" disabled>✨ AI 识别</button>
                    <div class="score-edit-tabs" role="tablist">
                      <button type="button" class="mini-btn accent" data-ed-mode="edit">编辑</button>
                      <button type="button" class="mini-btn" data-ed-mode="preview" title="展示对应的简谱图片（支持一键复制/保存）与歌词预览">简谱预览</button>
                    </div>
                    <button type="button" class="mini-btn" data-role="copy-lyrics" title="复制当前整理好的歌词文本">📋 复制歌词</button>
                    <span class="score-tools-sep"></span>
                    <button type="button" class="mini-btn" data-insert="[封面]" title="封面首页">[封面]</button>
                    <button type="button" class="mini-btn" data-insert="[V]" title="主歌">[V]</button>
                    <button type="button" class="mini-btn" data-insert="[C]" title="副歌">[C]</button>
                    <button type="button" class="mini-btn" data-insert="[Intro]" title="前奏">前奏</button>
                    <button type="button" class="mini-btn" data-insert="[Inter]" title="间奏">间奏</button>
                    <button type="button" class="mini-btn" data-insert="[E]" title="尾奏">尾奏</button>
                  </div>
                  <textarea id="score-preview-text" class="score-preview-text" spellcheck="false"
                    placeholder="点「AI 识别」或「AI 找词」后结果会出现在这里；默认第一页是封面（歌名/作词/原唱）"></textarea>
                  <div id="score-live-preview" class="score-live-preview hidden"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="sp-modal-actions">
          <label class="score-tpl-wrap" title="选择入库分类（也可直接在下拉中新建分类）">
            <span>分类</span>
            <select id="score-category" class="score-tpl-sel" style="max-width:140px"></select>
          </label>
          <label class="score-tpl-wrap" title="普通投影：保留完整主歌/副歌分段与封面署名；直播绿幕字幕：纯绿幕底部字幕并保留主副歌分段">
            <span>模板</span>
            <select id="score-template" class="score-tpl-sel">
              <option value="standard">普通投影</option>
              <option value="live-chroma">🟢 直播绿幕字幕</option>
            </select>
          </label>
          <label class="score-tpl-wrap" title="按所选句数在各主歌/副歌段落内分页（绝不跨段混拼）">
            <span>分页</span>
            <select id="score-page-lines" class="score-tpl-sel">
              <option value="4">4 句/页</option>
              <option value="2">2 句/页</option>
              <option value="1">1 句/页</option>
              <option value="5">5 句/页</option>
              <option value="0">整段不拆</option>
            </select>
          </label>
          <label class="check" style="margin-right:auto" title="入库后自动加入当前演出节目单"><input type="checkbox" id="score-add-program" ${opts.defaultAddToProgram ? 'checked' : ''} />同时加入节目单</label>
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn" data-role="gen-pptx" disabled title="把当前歌词直接生成 16:9 .pptx">生成 PPT…</button>
          ${canUpdate ? '<button type="button" class="btn" data-role="update" disabled>更新当前歌</button>' : ''}
          <button type="button" class="btn primary" data-role="ok" disabled title="快捷键 Ctrl+Enter">加入为新歌 <kbd>Ctrl+↵</kbd></button>
        </div>
      </div>`;

    let done = false;
    let busy = false;
    let pickSeq = 0;
    let selectedHit: Hit | null = null;
    let generated: Generated | null = null;
    /** 当前歌自动匹配到的在线简谱列表（支持多版本切换 & 一键复制简谱图片） */
    let matchedScores: Hit[] = [];
    let matchedScoreIdx = 0;
    let matchingScore = false;
    const scoreMatchCache = new Map<string,Promise<Hit[]>>();
    // 按歌名搜索和选中后配谱会同时请求相同的歌谱。共享请求，失败后允许重试。
    const fetchScores = (keyword: string, force = false) => {
      if (!force && scoreMatchCache.has(keyword)) return scoreMatchCache.get(keyword)!;
      const request = withSearchTimeout(invoke('search_song_scores', {keyword})).catch(err => {
        if (scoreMatchCache.get(keyword) === request) scoreMatchCache.delete(keyword);
        throw err;
      });
      scoreMatchCache.set(keyword, request);
      return request;
    };

    const qEl = mask.querySelector<HTMLInputElement>('#score-q')!;
    const statusEl = mask.querySelector<HTMLElement>('#score-status')!;
    const resultsEl = mask.querySelector<HTMLElement>('#score-results')!;
    const previewWrap = mask.querySelector<HTMLElement>('#score-preview')!;
    const previewEmpty = mask.querySelector<HTMLElement>('#score-preview-empty')!;
    const previewPane = mask.querySelector<HTMLElement>('#score-preview-pane')!;
    const previewMeta = mask.querySelector<HTMLElement>('#score-preview-meta')!;
    const previewLink = mask.querySelector<HTMLAnchorElement>('#score-preview-link')!;
    const previewImg = mask.querySelector<HTMLImageElement>('#score-preview-img')!;
    const previewPh = mask.querySelector<HTMLElement>('#score-preview-ph')!;
    const previewText = mask.querySelector<HTMLTextAreaElement>('#score-preview-text')!;
    const livePreview = mask.querySelector<HTMLElement>('#score-live-preview')!;
    const imgWrap = mask.querySelector<HTMLElement>('#score-img-wrap')!;
    const zoomBar = mask.querySelector<HTMLElement>('#score-zoom-bar')!;
    const zoomVal = mask.querySelector<HTMLElement>('#score-zoom-val')!;
    const useWordBtn = mask.querySelector<HTMLButtonElement>('#score-use-word')!;
    const catSel = mask.querySelector<HTMLSelectElement>('#score-category')!;
    const tplSel = mask.querySelector<HTMLSelectElement>('#score-template')!;
    const pageLinesSel = mask.querySelector<HTMLSelectElement>('#score-page-lines')!;
    const dbLangSel = mask.querySelector<HTMLSelectElement>('#score-db-lang')!;
    const genPptxBtn = mask.querySelector<HTMLButtonElement>('[data-role="gen-pptx"]')!;
    const previewSplit = mask.querySelector<HTMLElement>('.score-preview-split')!;
    const metaTitle = mask.querySelector<HTMLInputElement>('#score-meta-title')!;

    // 入库分类选择（支持所有已有分类 + 下拉内直接新建分类）
    const catList: string[] = [];
    const pushCatOpt = (c: string) => {
      const name = String(c || '').trim();
      if (name && !catList.includes(name)) catList.push(name);
    };
    for (const c of (opts.categories || [])) pushCatOpt(c);
    if (opts.defaultCategory) pushCatOpt(opts.defaultCategory);
    pushCatOpt('未分类');
    let lastChosenCat = '';
    const renderCatOptions = (selectName = '') => {
      if (!catSel) return;
      catSel.innerHTML = catList
        .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
        .join('') + '<option value="__new__">＋ 新建分类…</option>';
      const savedLast = String(localStorage.getItem(LS_SCORE_CAT) || '').trim();
      const target = (selectName && catList.includes(selectName))
        ? selectName
        : (opts.defaultCategory && opts.defaultCategory !== '未分类' && catList.includes(opts.defaultCategory))
          ? opts.defaultCategory
          : (savedLast && catList.includes(savedLast))
            ? savedLast
            : (catList[0] || '未分类');
      catSel.value = target;
      lastChosenCat = target;
    };
    renderCatOptions(opts.defaultCategory || '');
    catSel?.addEventListener('change', async () => {
      if (catSel.value !== '__new__') {
        lastChosenCat = catSel.value;
        localStorage.setItem(LS_SCORE_CAT, lastChosenCat);
        return;
      }
      const raw = await uiPrompt('新分类名称（如：主日敬拜 / 赞美诗 / 圣诞节）', '', {
        title: '新建歌词分类',
        placeholder: '输入分类名称',
        okText: '新建',
      });
      const name = String(raw || '').trim();
      if (!name || name === '未分类') {
        catSel.value = lastChosenCat || '未分类';
        return;
      }
      pushCatOpt(name);
      if (typeof opts.onCreateCategory === 'function') opts.onCreateCategory(name);
      renderCatOptions(name);
      localStorage.setItem(LS_SCORE_CAT, name);
      toast(`已新建并选中分类「${name}」`);
    });

    if (dbLangSel) {
      const savedLang = String(localStorage.getItem(LS_SONGDB_LANG) ?? '2');
      dbLangSel.value = ['0', '1', '2'].includes(savedLang) ? savedLang : '2';
      dbLangSel.addEventListener('change', () => {
        localStorage.setItem(LS_SONGDB_LANG, dbLangSel.value);
        doSearch({ allowEmpty: true });
      });
    }

    const currentPageLines = () => {
      const v = Number(pageLinesSel?.value ?? 4);
      return [0, 1, 2, 4, 5].includes(v) ? v : 4;
    };
    const pageLinesLabel = (n: number) => (n === 0 ? '整段不拆' : `每页 ${n} 句`);

    const applyPaginationFormat = ({ notify = false } = {}) => {
      const raw = String(previewText.value || '').trim();
      if (!raw) return;
      const meta = readMeta();
      const liveChroma = tplSel?.value === 'live-chroma';
      const pageLines = currentPageLines();
      previewText.value = reformatScoreLyrics(raw, {
        pageLines,
        liveChroma: false,
        composer: parseCoverMetaFromText(raw)?.composer,
        title: meta.title || selectedHit?.title || '',
        lyricist: meta.lyricist || '',
        singer: meta.singer || '',
      });
      previewText.dispatchEvent(new Event('input'));
      if (livePreview && !livePreview.classList.contains('hidden')) renderLivePreview();
      if (notify) {
        setStatus(
          liveChroma
            ? `已按「直播绿幕字幕 · ${pageLinesLabel(pageLines)}」整理（保留主歌/副歌，入库自动启用纯绿幕）`
            : `已按「普通投影 · ${pageLinesLabel(pageLines)}」重排（保留主歌/副歌分段）`,
        );
      }
    };

    if (tplSel) {
      const savedTpl = localStorage.getItem(LS_SCORE_TPL) || 'standard';
      tplSel.value = savedTpl === 'live-chroma' ? 'live-chroma' : 'standard';
      tplSel.addEventListener('change', () => {
        localStorage.setItem(LS_SCORE_TPL, tplSel.value);
        applyPaginationFormat({ notify: true });
      });
    }
    if (pageLinesSel) {
      const savedN = Number(localStorage.getItem(LS_SCORE_PAGE_LINES));
      pageLinesSel.value = [0, 1, 2, 4, 5].includes(savedN) ? String(savedN) : '4';
      pageLinesSel.addEventListener('change', () => {
        localStorage.setItem(LS_SCORE_PAGE_LINES, pageLinesSel.value);
        applyPaginationFormat({ notify: true });
      });
    }

    let imgZoom = 100;
    const applyImgZoom = (pct: number) => {
      imgZoom = Math.max(60, Math.min(260, Math.round(pct)));
      previewImg.style.width = `${imgZoom}%`;
      if (zoomVal) zoomVal.textContent = `${imgZoom}%`;
    };
    zoomBar?.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-zoom]')?.dataset.zoom;
      if (act === 'in') applyImgZoom(imgZoom + 25);
      else if (act === 'out') applyImgZoom(imgZoom - 25);
      else if (act === 'fit') applyImgZoom(100);
    });
    imgWrap?.addEventListener('wheel', (e) => {
      if (!e.ctrlKey || previewImg.classList.contains('hidden')) return;
      e.preventDefault();
      applyImgZoom(imgZoom + (e.deltaY < 0 ? 15 : -15));
    }, { passive: false });

    const setStep = (n: number) => {
      mask.querySelectorAll<HTMLElement>('#score-steps .score-step').forEach((el) => {
        const s = Number(el.dataset.step);
        el.classList.toggle('active', s === n);
        el.classList.toggle('done', s < n);
      });
    };

    const renderLivePreview = () => {
      if (!livePreview) return;
      const rows = String(previewText.value || '').split(/\r?\n/);
      const hasInlineJp = rows.some((r) => {
        const t = r.trim();
        return t && (t.startsWith('@') || looksLikeJianpuLine(t));
      });
      const imgRaw = currentScoreSrc();
      const imgDisp = imgRaw ? scoreDisplaySrc(imgRaw) : '';
      const curScore = matchedScores[matchedScoreIdx] || null;
      const verNavHtml = matchedScores.length > 1
        ? `<span class="score-ver-nav">
            <button type="button" class="mini-btn" data-pv-ver="-1" title="上一版简谱">◂</button>
            <span class="mono">${matchedScoreIdx + 1}/${matchedScores.length}</span>
            <button type="button" class="mini-btn" data-pv-ver="1" title="下一版简谱">▸</button>
          </span>`
        : '';

      const barHtml = `<div class="score-pv-bar">
        <span class="score-pv-bar-title">${esc(
          curScore
            ? `对应简谱：${curScore.title || ''}${curScore.hymnal ? ` · ${curScore.hymnal}` : ''}`
            : (imgDisp ? '对应简谱原图' : (matchingScore ? '正在自动匹配对应简谱…' : '暂无在线简谱图')),
        )}</span>
        <div class="score-pv-bar-acts">
          ${verNavHtml}
          ${imgDisp ? '<button type="button" class="mini-btn primary" data-pv-act="copy-img">📋 复制简谱图</button>' : ''}
          ${imgDisp ? '<button type="button" class="mini-btn" data-pv-act="save-img">💾 保存简谱图</button>' : ''}
          <button type="button" class="mini-btn" data-pv-act="copy-text">📋 复制歌词</button>
          ${!imgDisp && !matchingScore ? '<button type="button" class="mini-btn accent" data-pv-act="retry-match">🔍 重新匹配简谱</button>' : ''}
        </div>
      </div>`;

      const scoreImgHtml = imgDisp
        ? `<div class="score-pv-sheet"><img src="${esc(imgDisp)}" alt="对应简谱" referrerpolicy="no-referrer" /></div>`
        : (matchingScore
          ? '<div class="score-pv-hint muted">正在从歌谱库自动匹配该首诗歌对应的简谱图片…</div>'
          : (!hasInlineJp ? '<div class="score-pv-hint muted">暂未搜到该歌在线简谱，可点上方「重新匹配简谱」或右上角「换原谱」导入本地简谱图</div>' : ''));

      const textHtml = [];
      if (hasInlineJp) {
        let pendingJp = null;
        let idx = 0;
        for (const raw of rows) {
          const t = raw.trim();
          if (!t) {
            if (pendingJp) {
              textHtml.push(renderJianpuEditorRow('', pendingJp, idx++));
              pendingJp = null;
            }
            textHtml.push('<div class="score-pv-gap"></div>');
            continue;
          }
          if (/^\[.+\]$/.test(t)) {
            if (pendingJp) {
              textHtml.push(renderJianpuEditorRow('', pendingJp, idx++));
              pendingJp = null;
            }
            textHtml.push(`<div class="score-pv-sec">${esc(t)}</div>`);
            continue;
          }
          if (t.startsWith('@') || looksLikeJianpuLine(t)) {
            if (pendingJp) textHtml.push(renderJianpuEditorRow('', pendingJp, idx++));
            pendingJp = t;
            continue;
          }
          textHtml.push(renderJianpuEditorRow(t, pendingJp!, idx++));
          pendingJp = null;
        }
        if (pendingJp) textHtml.push(renderJianpuEditorRow('', pendingJp, idx++));
      }

      livePreview.innerHTML = barHtml + scoreImgHtml + textHtml.join('');
      livePreview.querySelector<HTMLElement>('[data-pv-act="copy-img"]')?.addEventListener('click', () => copyCurrentScoreImage());
      livePreview.querySelector<HTMLElement>('[data-pv-act="save-img"]')?.addEventListener('click', () => saveCurrentScoreImage());
      livePreview.querySelector<HTMLElement>('[data-pv-act="copy-text"]')?.addEventListener('click', () => copyCurrentLyrics());
      livePreview.querySelector<HTMLElement>('[data-pv-act="retry-match"]')?.addEventListener('click', () => {
        const meta = readMeta();
        if (meta.title) {
          matchScoreSheetsForSong(meta.title, meta.singer || selectedHit?.hymnal || '', previewText.value || '', meta.lyricist || '', pickSeq, { force: true });
        }
      });
      livePreview.querySelectorAll<HTMLElement>('[data-pv-ver]').forEach((b) => {
        b.addEventListener('click', () => stepMatchedScore(Number(b.dataset.pvVer || 0)));
      });
    };

    mask.querySelectorAll<HTMLElement>('[data-ed-mode]').forEach((b) => {
      b.addEventListener('click', () => {
        const isPrev = b.dataset.edMode === 'preview';
        mask.querySelectorAll<HTMLElement>('[data-ed-mode]').forEach((x) => x.classList.toggle('accent', x === b));
        previewText.classList.toggle('hidden', isPrev);
        livePreview?.classList.toggle('hidden', !isPrev);
        if (isPrev) renderLivePreview();
      });
    });

    useWordBtn?.addEventListener('click', () => {
      const w = String(selectedHit?.word || '').trim();
      if (!w) return;
      const meta = readMeta();
      const polished = polishText(w, { title: meta.title || selectedHit?.title || '', lyricist: meta.lyricist, singer: meta.singer }, { refreshCover: true });
      previewText.value = polished.text;
      previewText.dispatchEvent(new Event('input'));
      setStep(3);
      setStatus('已套用接口参考歌词，可对照原谱微调或再点 AI 识别补简谱');
    });
    const metaLyricist = mask.querySelector<HTMLInputElement>('#score-meta-lyricist')!;
    const metaSinger = mask.querySelector<HTMLInputElement>('#score-meta-singer')!;
    const okBtn = mask.querySelector<HTMLButtonElement>('[data-role="ok"]')!;
    const updateBtn = mask.querySelector<HTMLButtonElement>('[data-role="update"]')!;
    const searchBtn = mask.querySelector<HTMLButtonElement>('[data-role="search"]')!;
    const aiFindBtn = mask.querySelector<HTMLButtonElement>('[data-role="ai-find"]')!;
    const aiBtn = mask.querySelector<HTMLButtonElement>('[data-role="ai-run"]')!;

    const readMeta = () => ({
      title: String(metaTitle.value || '').trim() || '未命名',
      lyricist: String(metaLyricist.value || '').trim(),
      singer: String(metaSinger.value || '').trim(),
    });

    const fillMeta = ({ title = '', lyricist = '', singer = '' } = {}) => {
      if (title != null) metaTitle.value = String(title || '');
      if (lyricist != null) metaLyricist.value = String(lyricist || '');
      if (singer != null) metaSinger.value = String(singer || '');
    };

    /** 从正文 [封面] 段回填作词/原唱；有字段则覆盖 */
    const parseCoverMetaFromText = (text: string) => {
      const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
      let i = 0;
      while (i < lines.length && !lines[i].trim()) i += 1;
      const head = (lines[i] || '').trim();
      if (!/^[[【(（]\s*(封面|首页|题页|title|cover|t)\s*[\]】)）]$/i.test(head)) {
        return null;
      }
      i += 1;
      let title = '';
      let lyricist = '';
      let singer = '';
      let composer = '';
      while (i < lines.length) {
        const s = lines[i].trim();
        if (!s) break;
        if (/^[[【(（].*[\]】)）]$/.test(s)) break;
        if (/^(作词|词)[:：]/.test(s)) lyricist = s.replace(/^(作词|词)[:：]\s*/, '');
        else if (/^(原唱|演唱)[:：]/.test(s)) singer = s.replace(/^(原唱|演唱)[:：]\s*/, '');
        else if (/^作曲[:：]/.test(s)) composer = s.replace(/^作曲[:：]\s*/, '');
        else if (!title) title = s;
        i += 1;
      }
      return { title, lyricist, singer, composer };
    };

    const polishText = (raw: string, meta: Partial<Draft> & {composer?: string} = {}, { refreshCover = false } = {}) => {
      let text = String(raw || '').trim();
      if (refreshCover || meta.title) {
        text = ensureCoverPage(text, { composer: parseCoverMetaFromText(text)?.composer, ...meta, refresh: refreshCover || undefined });
      }
      const jp = normalizeJianpuInText(text);
      return { text: jp.text, warnings: jp.warnings || [] };
    };

    const applyCoverToText = () => {
      const meta = readMeta();
      const { text: next, warnings } = polishText(previewText.value, meta, { refreshCover: true });
      previewText.value = next;
      if (generated) {
        generated.title = meta.title;
        generated.lyricist = meta.lyricist;
        generated.singer = meta.singer;
        generated.text = next;
      }
      if (warnings.length) setStatus(`首页已更新；简谱提醒：${warnings[0]}`, true);
      syncActionBtns();
    };

    const currentScoreSrc = () => scoreAiSrc(selectedHit?.score || selectedHit?.img || generated?.score || generated?.img || '');

    const paintScoreVerNav = () => {
      const nav = mask.querySelector<HTMLElement>('#score-ver-nav')!;
      const lbl = mask.querySelector<HTMLElement>('#score-ver-label')!;
      if (!nav || !lbl) return;
      const show = matchedScores.length > 1;
      nav.classList.toggle('hidden', !show);
      if (show) lbl.textContent = `${matchedScoreIdx + 1}/${matchedScores.length}`;
    };

    const applyMatchedScoreAt = (idx: number) => {
      if (!matchedScores.length) return;
      matchedScoreIdx = ((idx % matchedScores.length) + matchedScores.length) % matchedScores.length;
      const sc = matchedScores[matchedScoreIdx];
      if (!sc?.img) return;
      const scoreObj = { kind: 'image', path: null, url: sc.img };
      if (selectedHit) {
        selectedHit.img = sc.img;
        selectedHit.score = scoreObj;
      }
      if (generated) {
        generated.img = sc.img;
        generated.score = scoreObj;
      }
      paintScoreImage(sc.img, sc.img);
      paintScoreVerNav();
      syncActionBtns();
      if (livePreview && !livePreview.classList.contains('hidden')) renderLivePreview();
    };

    const stepMatchedScore = (delta: number) => {
      if (matchedScores.length < 2) return;
      applyMatchedScoreAt(matchedScoreIdx + delta);
      const sc = matchedScores[matchedScoreIdx];
      if (sc) setStatus(`已切换简谱（${matchedScoreIdx + 1}/${matchedScores.length}）：${sc.title || ''}${sc.hymnal ? ` · ${sc.hymnal}` : ''}`);
    };

    const copyCurrentLyrics = async () => {
      const text = String(previewText.value || '').trim();
      if (!text) return toast('当前没有可复制的歌词');
      try {
        await navigator.clipboard.writeText(text);
        toast('已复制歌词到剪贴板，可直接 Ctrl+V 粘贴');
      } catch (err) {
        toast('复制歌词失败：' + ((err as Error)?.message || err), 4000);
      }
    };

    const copyCurrentScoreImage = async () => {
      const src = currentScoreSrc();
      if (!src) return toast('当前还没有对应的简谱图片');
      toast('正在准备简谱图片并写入剪贴板…', 1500);
      try {
        const b64 = await invoke('score_fetch_png_base64', { img: src });
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'image/png' });
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        toast('✅ 简谱图片已复制！去微信 / Word / PPT 按 Ctrl+V 即可粘贴', 3800);
      } catch (err) {
        toast('复制简谱图片失败：' + ((err as Error)?.message || err), 5000);
      }
    };

    const saveCurrentScoreImage = async () => {
      const src = currentScoreSrc();
      if (!src) return toast('当前还没有对应的简谱图片');
      const meta = readMeta();
      const safe = String(meta.title || selectedHit?.title || '简谱').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || '简谱';
      try {
        const destPath = await invoke('pick_save_path', { defaultName: `${safe}_简谱.png`, extensions: ['png', 'jpg'] });
        if (!destPath) return;
        await invoke('score_save_image', { img: src, destPath });
        toast(`已保存简谱图片 → ${destPath}`, 4000);
      } catch (err) {
        toast('保存简谱图片失败：' + ((err as Error)?.message || err), 5000);
      }
    };

    /** 计算两段歌词的字词重合度（统一 祢/你、祂/他，用于同名多首歌精准锁定对应简谱） */
    const normalizeForMatch = (s?: string) => String(s || '')
      .replace(/[祢妳]/g, '你')
      .replace(/[祂牠]/g, '他')
      .replace(/[\s《》「」『』()（）【】[\]·•\-—_,.，。!?！？:：;；"'’”“/\\]/g, '')
      .toLowerCase();

    const lyricOverlapScore = (songBody: string, hitWord?: string) => {
      const a = normalizeForMatch(songBody);
      const b = normalizeForMatch(hitWord);
      if (a.length < 6 || b.length < 6) return 0;
      const grams = new Set<string>();
      for (let i = 0; i + 3 <= a.length; i += 1) {
        grams.add(a.slice(i, i + 3));
        if (grams.size >= 160) break;
      }
      if (!grams.size) return 0;
      let hits = 0;
      for (const g of grams) {
        if (b.includes(g)) hits += 1;
      }
      const ratio = hits / Math.min(grams.size, 40);
      return Math.min(600, Math.round(ratio * 600));
    };

    /** 给本地 songs.db 选中的歌曲自动匹配对应的在线简谱图片（歌词内容指纹 + 歌名 + 作者/编号精准排序） */
    const matchScoreSheetsForSong = async (title: string, authorName: string, lyricBody: string, extraCredits: string, seq: number, { force = false } = {}) => {
      const key = String(title || '').trim();
      if (!key) return;
      matchingScore = true;
      matchedScores = [];
      matchedScoreIdx = 0;
      paintScoreVerNav();
      if (livePreview && !livePreview.classList.contains('hidden')) renderLivePreview();
      try {
        const hits = await fetchScores(key,force) || [];
        if (seq !== pickSeq) return;
        const wantT = normalizeForMatch(key);
        const wantA = normalizeForMatch(authorName);
        const creditTokens = String(`${authorName || ''} ${extraCredits || ''}`)
          .split(/[\s,，、/／·&()（）:：]+/)
          .map((t) => normalizeForMatch(t))
          .filter((t) => t.length >= 2);
        // 抽取诗歌编号（如「359 苏醒」里的 359），同名传统赞美诗最准
        const numMatch = String(`${title || ''} ${lyricBody || ''}`).slice(0, 40).match(/\b(\d{2,4})\b/);
        const wantNum = numMatch ? numMatch[1] : '';

        const scored = hits
          .filter((h) => h && h.img)
          .map((h) => {
            const ht = normalizeForMatch(h.title);
            const ha = normalizeForMatch(h.hymnal);
            const hw = normalizeForMatch(h.word);
            let sc = 0;
            if (ht === wantT) sc += 180;
            else if (ht.startsWith(wantT) || wantT.startsWith(ht)) sc += 95;
            else if (ht.includes(wantT) || wantT.includes(ht)) sc += 45;

            // 1) 歌词 3-gram 精准比对（最关键：区分「苏醒·约书亚乐团」和「359 苏醒」）
            const lyricSc = lyricOverlapScore(lyricBody, h.word);
            sc += lyricSc;

            // 2) 作者/词曲/诗本匹配
            if (wantA && (ha.includes(wantA) || wantA.includes(ha) || hw.includes(wantA))) {
              sc += 140;
            }
            for (const tk of creditTokens) {
              if (tk === wantA) continue;
              if (ha.includes(tk) || ht.includes(tk) || hw.includes(tk)) {
                sc += 65;
                break;
              }
            }
            // 3) 诗本编号匹配（如 359）
            if (wantNum && (String(h.title || '').includes(wantNum) || String(h.hymnal || '').includes(wantNum) || String(h.word || '').includes(wantNum))) {
              sc += 150;
            }
            return { h, sc, lyricSc };
          })
          .filter((x) => x.sc >= 45)
          .sort((a, b) => b.sc - a.sc);

        matchedScores = scored.map((x) => x.h);
        matchedScoreIdx = 0;
        matchingScore = false;
        if (matchedScores.length) {
          applyMatchedScoreAt(0);
          const best = scored[0];
          const exactTag = best.lyricSc >= 120 ? '（歌词精准吻合）' : '（如非同一首可点 ◂ ▸ 切版）';
          setStatus(`已载入「${key}」精准歌词 + 自动匹配 ${matchedScores.length} 份简谱${exactTag}`);
        } else {
          setStatus('歌词已就绪，可直接加入。未找到匹配的简谱');
          paintScoreVerNav();
          if (livePreview && !livePreview.classList.contains('hidden')) renderLivePreview();
        }
      } catch {
        if (seq !== pickSeq) return;
        matchingScore = false;
        setStatus('歌词已就绪，可直接加入。简谱暂不可用');
        paintScoreVerNav();
        if (livePreview && !livePreview.classList.contains('hidden')) renderLivePreview();
      }
    };

    mask.querySelector<HTMLElement>('[data-role="copy-score-img"]')?.addEventListener('click', copyCurrentScoreImage);
    mask.querySelector<HTMLElement>('[data-role="save-score-img"]')?.addEventListener('click', saveCurrentScoreImage);
    mask.querySelector<HTMLElement>('[data-role="copy-lyrics"]')?.addEventListener('click', copyCurrentLyrics);
    mask.querySelectorAll<HTMLElement>('[data-score-ver]').forEach((b) => {
      b.addEventListener('click', () => stepMatchedScore(Number(b.dataset.scoreVer || 0)));
    });

    const syncActionBtns = () => {
      const hasText = !!(generated || String(previewText.value || '').trim());
      const hasScore = !!currentScoreSrc();
      okBtn.disabled = busy || !hasText;
      if (genPptxBtn) genPptxBtn.disabled = busy || !hasText;
      if (updateBtn) updateBtn.disabled = busy || !hasText;
      aiFindBtn.disabled = busy;
      searchBtn.disabled = busy;
      qEl.disabled = busy;
      aiBtn.disabled = busy || !hasScore;
    };

    const finish = (val: Choice | null) => {
      if (done) return;
      done = true;
      ++pickSeq;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };

    const setStatus = (msg: string, isErr = false) => {
      statusEl.textContent = msg || '';
      statusEl.classList.toggle('is-err', !!isErr);
    };

    const setBusy = (v: boolean) => {
      busy = v;
      aiBtn.textContent = generated && selectedHit && !selectedHit.aiRecall ? '重新识别' : 'AI 识别';
      syncActionBtns();
    };

    const clearScoreImage = () => {
      previewImg.removeAttribute('src');
      previewImg.classList.add('hidden');
      previewLink.classList.add('hidden');
      previewLink.removeAttribute('href');
      previewPh?.classList.remove('hidden');
      zoomBar?.classList.add('hidden');
      previewSplit?.classList.add('is-no-img');
    };

    const paintScoreImage = (src: ImageSource, openHref = '') => {
      const display = scoreDisplaySrc(src);
      if (!display) {
        clearScoreImage();
        return false;
      }
      previewSplit?.classList.remove('is-no-img');
      previewPh?.classList.add('hidden');
      previewImg.classList.remove('hidden');
      zoomBar?.classList.remove('hidden');
      applyImgZoom(100);
      previewImg.onerror = () => {
        clearScoreImage();
        setStatus('原谱图片打不开，请点「换原谱」重新选择', true);
      };
      previewImg.onload = () => setStatus('');
      previewImg.src = display;
      previewImg.alt = '原谱';
      const href = openHref || (String(src).startsWith('http') ? src : display);
      if (href) {
        previewLink.classList.remove('hidden');
        previewLink.href = href as string;
      } else {
        previewLink.classList.add('hidden');
      }
      return true;
    };

    const showTextOnly = (meta: string, text: string) => {
      previewWrap.classList.remove('is-empty');
      previewEmpty.classList.add('hidden');
      previewPane.classList.remove('hidden');
      previewMeta.textContent = meta;
      clearScoreImage();
      previewText.value = text || '';
    };

    const showScore = (hit: Hit, dataUrl: string) => {
      previewWrap.classList.remove('is-empty');
      previewEmpty.classList.add('hidden');
      previewPane.classList.remove('hidden');
      previewMeta.textContent = `${hit.title || '未命名'} · ${hit.hymnal || '歌谱'}`;
      const raw = dataUrl
        || hit.imageDataUrl
        || scoreAiSrc(hit.score || hit.img)
        || '';
      if (!paintScoreImage(raw, hit.img?.startsWith?.('http') ? hit.img : '')) {
        // 无图时占位，仍可改词 / 换原谱
        clearScoreImage();
      }
      useWordBtn?.classList.toggle('hidden', !(hit?.word && String(hit.word).trim().length >= 8));
      setStep(String(previewText.value || '').trim() ? 3 : 2);
    };

    const applyPickedScoreFile = async (filePath: string) => {
      const seq = ++pickSeq;
      const local = await ensureLocalMedia(filePath, 'image');
      if (seq !== pickSeq) return;
      matchingScore = false;
      matchedScores = [];
      paintScoreVerNav();
      const title = (selectedHit?.title || generated?.title || qEl.value || '未命名').trim() || '未命名';
      const hymnal = selectedHit?.hymnal || generated?.hymnal || opts.currentHymnal || '';
      const score = { kind: 'image', path: local, url: local };
      selectedHit = {
        ...(selectedHit || {}),
        title,
        hymnal: hymnal || '本地原谱',
        img: local,
        score,
        local: true,
        source: selectedHit?.source || 'edit',
      };
      if (!generated) {
        generated = {
          title,
          text: String(previewText.value || '').trim(),
          hymnal: hymnal || '',
          img: local,
          scorePath: local,
          score,
          source: 'edit',
          cues: [],
        };
      } else {
        generated.img = local;
        generated.scorePath = local;
        generated.score = score;
      }
      previewWrap.classList.remove('is-empty');
      previewEmpty.classList.add('hidden');
      previewPane.classList.remove('hidden');
      previewMeta.textContent = `${title} · 已换原谱（${fileName(local)}）`;
      paintScoreImage(local);
      syncActionBtns();
      setStatus('原谱已更新，可点「AI 识别」或继续改词');
      toast('原谱已更换');
    };

    const insertAtCursor = (tag: string) => {
      const el = previewText;
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? start;
      const before = el.value.slice(0, start);
      const after = el.value.slice(end);
      const needNlBefore = before.length && !before.endsWith('\n');
      const block = `${needNlBefore ? '\n' : ''}${tag}\n`;
      el.value = before + block + after;
      const pos = before.length + block.length;
      el.focus();
      el.setSelectionRange(pos, pos);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    mask.querySelectorAll<HTMLElement>('[data-insert]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.getAttribute('data-insert');
        if (tag === '[封面]') {
          applyCoverToText();
          setStatus('已写入 / 刷新封面首页（歌名 · 作词 · 原唱）');
          return;
        }
        insertAtCursor(tag!);
      });
    });
    mask.querySelector<HTMLElement>('[data-role="sync-cover"]')?.addEventListener('click', () => {
      applyCoverToText();
      setStatus('封面首页已按歌名 / 作词 / 原唱更新');
      toast('首页已更新');
    });

    const renderHits = (hits: Hit[]) => {
      if (!hits.length) {
        resultsEl.innerHTML = `<div class="empty-tip">没有找到匹配的诗歌或歌谱</div>`;
        return;
      }
      resultsEl.innerHTML = hits.map((h, i) => {
        const thumbSrc = h.img ? scoreDisplaySrc(h.img) : '';
        const badge = h.isSongDb
          ? ' <em class="score-db-tag">诗歌库</em>'
          : (h.local ? ' <em class="score-local-tag">已做好</em>' : '');
        const subText = h.isSongDb
          ? [h.hymnal || '离线诗歌库', h.preview].filter(Boolean).join(' · ')
          : (h.local ? (h.hymnal ? `${h.hymnal} · 本地缓存` : '本地缓存') : (h.hymnal || '未知诗本'));
        const thumbHtml = thumbSrc
          ? `<img class="score-hit-thumb" src="${esc(thumbSrc)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
          : (h.isSongDb
            ? `<span class="score-hit-thumb score-hit-thumb-db">词库</span>`
            : `<span class="score-hit-thumb score-hit-thumb-local">本地</span>`);
        return `
        <button type="button" class="score-hit ${h.local ? 'is-local' : ''} ${h.isSongDb ? 'is-songdb' : ''}" data-i="${i}">
          ${thumbHtml}
          <span class="score-hit-body">
            <span class="score-hit-title">${esc(h.title || '未命名')}${badge}</span>
            <span class="score-hit-hymnal">${esc(subText)}</span>
          </span>
        </button>`;
      }).join('');
      resultsEl.querySelectorAll<HTMLElement>('.score-hit').forEach((btn) => {
        btn.addEventListener('click', () => {
          const hit = hits[Number(btn.dataset.i)];
          if (hit) pickHit(hit, btn);
        });
        btn.addEventListener('contextmenu', async (e) => {
          const hit = hits[Number(btn.dataset.i)];
          if (!hit?.local || !hit.cacheId) return;
          e.preventDefault();
          if (busy) return;
          const ok = await uiConfirm(`从本地缓存删除「${hit.title || '未命名'}」？\n（不影响歌词库里已加入的歌）`, {
            title: '删除本地缓存',
            okText: '删除',
            danger: true,
          });
          if (ok) {
            removeScoreCache(hit.cacheId);
            doSearch();
          }
        });
      });
    };

    const pickHit = async (hit: Hit, btn: HTMLElement) => {
      const seq = ++pickSeq;
      if (busy) setBusy(false);
      matchedScores = [];
      matchedScoreIdx = 0;
      matchingScore = false;
      paintScoreVerNav();
      resultsEl.querySelectorAll<HTMLElement>('.score-hit').forEach((el) => el.classList.toggle('active', el === btn));
      selectedHit = hit;
      generated = null;
      if (hit.isSongDb && hit.songId) {
        useWordBtn?.classList.add('hidden');
        fillMeta({title:hit.title, lyricist:'', singer:''});
        showTextOnly(`${hit.title || '未命名'} · 正在读取歌词…`, '');
        setStatus('正在从本地诗歌库读取歌词…');
        syncActionBtns();
        try {
          const detail = await withSearchTimeout(invoke('songdb_get', { songId: hit.songId }));
          if (seq !== pickSeq) return;
          const norm = normalizeDbSongText(detail);
          const pageLines = currentPageLines();
          const formatted = reformatScoreLyrics(norm.text, {
            pageLines,
            liveChroma: false,
            title: norm.title,
            lyricist: norm.lyricist,
            singer: norm.singer,
          });
          fillMeta({ title: norm.title, lyricist: norm.lyricist, singer: norm.singer });
          generated = {
            title: norm.title,
            lyricist: norm.lyricist,
            singer: norm.singer,
            text: formatted,
            hymnal: detail.authorName || hit.hymnal || '诗歌库',
            img: '',
            scorePath: null,
            score: null,
            source: 'songdb',
            cues: [],
          };
          showTextOnly(`${norm.title} · ${detail.authorName || '诗歌库'}（已按 ${pageLinesLabel(pageLines)} 排好，可直接加入）`, formatted);
          setStep(3);
          setStatus(`已载入「${norm.title}」（${pageLinesLabel(pageLines)}），正在后台匹配对应简谱…`);
          syncActionBtns();
          // 后台自动匹配在线简谱图：结合歌词正文指纹 + 歌名 + 作者/译词精准锁定同一首歌
          matchScoreSheetsForSong(norm.title, detail.authorName || '', norm.body || formatted, norm.rawCredits || '', seq);
        } catch (err) {
          if (seq !== pickSeq) return;
          setStatus(`读取歌词失败：${(err as Error)?.message || err}`, true);
          syncActionBtns();
        }
        return;
      }
      showScore(hit, hit.imageDataUrl || '');
      if (hit.local && hit.text) {
        // 本地已做好：直接载入可改，可再加入库
        const fromCover: Partial<Draft> =  parseCoverMetaFromText(hit.text) || {};
        const title = (hit.title || fromCover.title || '').trim() || '未命名';
        const lyricist = hit.lyricist || fromCover.lyricist || '';
        const singer = hit.singer || fromCover.singer || '';
        const { text } = polishText(hit.text, { title, lyricist, singer }, { refreshCover: true });
        previewText.value = text;
        fillMeta({ title, lyricist, singer });
        generated = {
          title,
          lyricist,
          singer,
          text,
          hymnal: hit.hymnal || '',
          img: hit.img || scoreAiSrc(hit.score) || '',
          scorePath: hit.score?.path || null,
          score: hit.score || null,
          source: hit.source || 'cache',
          cues: hit.cues || [],
          category: hit.category || '',
          cacheId: hit.cacheId,
        };
        previewMeta.textContent = `${generated.title} · 本地已做好（可改后加入）`;
        aiBtn.textContent = '重新识别';
        setStatus('这是本地已编辑过的版本，改完可直接加入歌词库；也可重新 AI 识别');
        syncActionBtns();
        return;
      }
      previewText.value = '';
      fillMeta({ title: hit.title || '', lyricist: hit.lyricist || '', singer: hit.singer || '' });
      previewMeta.textContent = `${hit.title || '未命名'} · ${hit.hymnal || '歌谱'}（已选，点 AI 识别）`;
      aiBtn.textContent = 'AI 识别';
      setStatus('已显示原谱，确认版本后点「AI 识别」；也可直接对照原谱手打');
      syncActionBtns();
    };

    const runAi = async () => {
      const hit = selectedHit;
      const imgSrc = scoreAiSrc(hit?.score || hit?.img || generated?.score || generated?.img || '');
      if (!imgSrc || busy) {
        if (!imgSrc) setStatus('请先搜索选谱，或点「换原谱」选一张图', true);
        return;
      }
      const seq = ++pickSeq;
      setBusy(true);
      previewMeta.textContent = `${hit?.title || generated?.title || '未命名'} · ${hit?.hymnal || '歌谱'}（AI 读谱中…）`;
      setStatus('正在识谱抽歌词（已跳过简谱抄写，更快）…');
      try {
        const res = await invoke('score_image_to_lyrics_ai', {
          img: imgSrc,
          title: hit?.title || generated?.title || '',
          hymnal: hit?.hymnal || generated?.hymnal || '',
        });
        if (seq !== pickSeq) return;
        const nextHit = {
          ...(hit || {}),
          title: (res.title || hit?.title || generated?.title || '').trim() || '未命名',
          hymnal: res.hymnal || hit?.hymnal || '',
          img: res.scorePath || res.img || imgSrc,
          score: res.scorePath
            ? { kind: 'image', path: res.scorePath, url: hit?.img?.startsWith?.('http') ? hit.img : (res.img || imgSrc) }
            : (hit?.score || { kind: 'image', path: null, url: res.img || imgSrc }),
        };
        selectedHit = nextHit;
        if (res.imageDataUrl) showScore(nextHit, res.imageDataUrl);
        else showScore(nextHit, '');
        const fromCover: Partial<Draft> =  parseCoverMetaFromText(res.text) || {};
        const lyricist = String(res.lyricist || fromCover.lyricist || '').trim();
        const singer = String(res.singer || fromCover.singer || '').trim();
        const polished = polishText(String(res.text || '').trim(), {
          title: nextHit.title,
          lyricist,
          singer,
        }, { refreshCover: true });
        const formattedText = reformatScoreLyrics(polished.text, {
          pageLines: currentPageLines(),
          liveChroma: false,
          title: nextHit.title,
          lyricist,
          singer,
        });
        fillMeta({ title: nextHit.title, lyricist, singer });
        generated = {
          title: nextHit.title,
          lyricist,
          singer,
          text: formattedText,
          hymnal: nextHit.hymnal || '',
          img: nextHit.img,
          scorePath: res.scorePath || hit?.score?.path || null,
          score: nextHit.score,
          source: res.source || 'ai',
          cues: Array.isArray(res.cues) ? res.cues : [],
        };
        previewText.value = generated.text;
        const via = generated.source === 'ai' ? 'AI' : '本地 OCR 草稿';
        previewMeta.textContent = `${generated.title} · ${generated.hymnal || '歌谱'}（${via}，可改）`;
        aiBtn.textContent = '重新识别';
        if (res.warning) {
          setStatus(String(res.warning), true);
        } else if (polished.warnings.length) {
          setStatus(`AI 完成，但简谱可能对不齐：${polished.warnings[0]}。请对照左侧原谱改 @ 行后点「重新识别」`, true);
        } else if (generated.source === 'ai') {
          setStatus(generated.text
            ? 'AI 完成。请对照左侧原谱看 @简谱 是否一字一音；不对就改 @ 行或重新识别'
            : '几乎没读出歌词，请对照原谱手打');
        } else {
          setStatus('已降级本地 OCR，请仔细对照原谱修改', true);
        }
        okBtn.disabled = !generated.text;
      } catch (err) {
        if (seq !== pickSeq) return;
        setStatus(String((err as Error)?.message || err || '识谱失败'), true);
        const hTitle = (hit?.title || '').trim();
        const hHymnal = hit?.hymnal || '';
        previewMeta.textContent = `${hTitle} · ${hHymnal}（失败，可手打或重试）`;
        generated = {
          title: hTitle || '未命名',
          text: String(previewText.value || '').trim(),
          hymnal: hHymnal,
          img: hit?.img || '',
          scorePath: null,
          source: 'manual',
          cues: [],
        };
        aiBtn.textContent = '重新识别';
        okBtn.disabled = !generated.text;
      } finally {
        if (seq === pickSeq) setBusy(false);
      }
    };

    const doSearch = async ({ allowEmpty = false } = {}) => {
      if (busy || done) return;
      const key = String(qEl.value || '').trim();
      if (!key && !allowEmpty) {
        setStatus('请输入歌名、作者或歌词关键字', true);
        qEl.focus();
        return;
      }
      const seq = ++pickSeq;
      selectedHit = null;
      generated = null;
      matchingScore = false;
      matchedScores = [];
      paintScoreVerNav();
      okBtn.disabled = true;
      if (genPptxBtn) genPptxBtn.disabled = true;
      aiBtn.disabled = true;
      aiBtn.textContent = 'AI 识别';
      previewWrap.classList.add('is-empty');
      previewEmpty.classList.remove('hidden');
      previewPane.classList.add('hidden');
      previewText.value = '';
      previewImg.removeAttribute('src');
      resultsEl.innerHTML = '';
      syncActionBtns();
      setStatus(key ? '正在搜索本地诗歌库与在线歌谱…' : '正在加载本地诗歌库…');
      const dbLang = Number(dbLangSel?.value ?? 2);
      try {
        const local = key
          ? searchScoreCache(key).map((c) => ({
            title: c.title,
            hymnal: c.hymnal || '',
            img: c.img || '',
            text: c.text,
            score: c.score,
            cues: c.cues,
            source: c.source,
            category: c.category,
            local: true,
            cacheId: c.id,
          }))
          : [];

        // 两路各自刷新，不让慢磁盘或断网挡住另一边的结果。
        let dbHits: Hit[] = [], remote: Hit[] = [];
        let dbStatus = '正在搜索诗歌库…', scoreStatus = key ? '正在查找歌谱…' : '';
        let pending = key ? 2 : 1;
        const paint = () => {
          if (seq !== pickSeq || !mask.isConnected) return;
          const localImgs = new Set(local.map(x => x.img).filter(Boolean));
          const merged = [...local,...dbHits,...remote.filter(r => !r.img || !localImgs.has(r.img))];
          setStatus([local.length ? '已做好 '+local.length : '', dbStatus, scoreStatus].filter(Boolean).join(' · '));
          if (pending && !merged.length) {
            resultsEl.innerHTML = '<div class="empty-tip">搜索中… 可继续输入或按 Esc 关闭</div>';
            return;
          }
          renderHits(merged);
          if (!pending && !merged.length && key) {
            resultsEl.innerHTML = '<div class="empty-tip">没有匹配结果。<button type="button" class="mini-btn accent" data-role="ai-find-inline">AI 找词</button></div>';
            resultsEl.querySelector('button')!.addEventListener('click',runAiFind);
          }
        };
        const querySource = async <T>(request: Promise<T[]>, accept: (rows: T[]) => void, fail: (reason: string) => void) => {
          try {
            const rows = await request;
            if (seq === pickSeq) accept(rows || []);
          } catch (err) {
            if (seq === pickSeq) fail((err as Error)?.message || String(err));
          } finally {
            pending--;
            paint();
          }
        };
        paint();
        const dbRequest = invoke('songdb_search', {
          query:key || null, authorId:null, lang:dbLang, searchLyrics:!!key, limit:key ? 60 : 40,
        }).then(async rows => {
          if (!rows?.length && !key && seq === pickSeq) {
            const st = await invoke('songdb_status');
            if (!st?.available) throw new Error('未找到离线库，请在「离线诗歌库」选择 songs.db');
          }
          return rows;
        });
        const db = querySource(withSearchTimeout(dbRequest), rows => {
          dbHits = rows.map(r => ({
            title:r.name || '未命名', hymnal:r.authorName || '诗歌库', preview:r.preview || '',
            songId:r.id, img:'', isSongDb:true, source:'songdb',
          }));
          dbStatus = key ? '诗歌库 '+dbHits.length : '本地推荐 '+dbHits.length+' 首 · 可搜索歌名、作者或歌词';
        }, reason => { dbStatus = '诗歌库 · '+reason; });
        const scores = key && querySource<Hit>(fetchScores(key), rows => {
          remote = rows;
          scoreStatus = '歌谱 '+rows.length;
        }, () => { scoreStatus = '歌谱暂不可用'; });
        await Promise.all([db,scores]);
      } catch (err) {
        if (seq === pickSeq) setStatus(String((err as Error)?.message || err || '搜索失败'), true);
      }
    };

    const runAiFind = async () => {
      const key = String(qEl.value || '').trim() || String(opts.currentTitle || '').trim();
      if (!key) {
        setStatus('请先输入歌名', true);
        qEl.focus();
        return;
      }
      if (busy) return;
      const seq = ++pickSeq;
      matchingScore = false;
      setBusy(true);
      setStatus('AI 正在按歌名找词 / 整理投影版式…');
      try {
        const res = await invoke('ai_recall_lyrics', { title: key });
        if (seq !== pickSeq) return;
        const fromCover: Partial<Draft> =  parseCoverMetaFromText(res.text) || {};
        const title = (res.title || fromCover.title || key).trim() || key;
        const lyricist = String(res.lyricist || fromCover.lyricist || '').trim();
        const singer = String(res.singer || fromCover.singer || '').trim();
        const polished = polishText(String(res.text || '').trim(), {
          title, lyricist, singer,
        }, { refreshCover: true });
        selectedHit = {
          title,
          hymnal: 'AI 找词',
          img: '',
          local: true,
          aiRecall: true,
          source: 'ai-recall',
        };
        const formattedText = reformatScoreLyrics(polished.text, {
          pageLines: currentPageLines(),
          liveChroma: false,
          title,
          lyricist,
          singer,
        });
        fillMeta({ title, lyricist, singer });
        generated = {
          title,
          lyricist,
          singer,
          text: formattedText,
          hymnal: 'AI 找词',
          img: '',
          scorePath: null,
          source: 'ai-recall',
          cues: [],
        };
        showTextOnly(`${title} · AI 找词（可改后再入库）`, formattedText);
        aiBtn.disabled = true;
        resultsEl.querySelectorAll<HTMLElement>('.score-hit').forEach((el) => el.classList.remove('active'));
        setStatus(polished.warnings.length
          ? `AI 找词完成；简谱提醒：${polished.warnings[0]}`
          : 'AI 已给出歌词草稿（含封面首页），请核对后入库');
      } catch (err) {
        if (seq !== pickSeq) return;
        setStatus(String((err as Error)?.message || err || 'AI 找词失败'), true);
      } finally {
        if (seq === pickSeq) setBusy(false);
      }
    };

    const commit = (mode: Choice['mode']) => {
      let text = String(previewText.value || '').trim();
      if (!text) {
        setStatus('歌词为空，请 AI 识别 / AI 找词或对照原谱填写', true);
        previewText.focus();
        return;
      }
      const meta = readMeta();
      const isLiveChroma = tplSel?.value === 'live-chroma';
      const pageLines = currentPageLines();
      // 入库始终保留署名和简谱。绿幕内容由展示层生成。
      const polished = polishText(text, meta, { refreshCover: true });
      text = polished.text;
      if (polished.warnings.length) {
        setStatus(`简谱可能对不齐：${polished.warnings[0]}（仍可入库，建议对照原谱改）`, true);
      }
      const base: Hit = generated || {
        title: meta.title,
        lyricist: meta.lyricist,
        singer: meta.singer,
        hymnal: selectedHit?.hymnal || '',
        img: selectedHit?.img || '',
        scorePath: selectedHit?.score?.path || null,
        score: selectedHit?.score || null,
        source: 'manual',
        cues: [],
      };
      const score = base.scorePath
        ? { kind: 'image', path: base.scorePath, url: base.img || base.score?.url || '' }
        : (base.score || (base.img ? { kind: 'image', path: null, url: base.img } : null));
      const chosenCat = (catSel && catSel.value && catSel.value !== '__new__')
        ? catSel.value
        : (base.category || '');
      if (chosenCat) localStorage.setItem(LS_SCORE_CAT, chosenCat);
      const payload: Choice = {
        title: meta.title || base.title,
        lyricist: meta.lyricist,
        singer: meta.singer,
        text,
        hymnal: base.hymnal,
        img: base.img || score?.url || score?.path || '',
        score,
        cues: base.cues || [],
        source: base.source,
        category: chosenCat,
        layout: { pageLines, subtitle: isLiveChroma },
        bg: isLiveChroma
          ? { ...defaultLshowBg(), mode: 'chroma', color: '#00b140', anim: false, dim: 0 }
          : null,
        mode,
        addToProgram: !!mask.querySelector<HTMLInputElement>('#score-add-program')?.checked,
      };
      upsertScoreCache(payload);
      finish(payload);
    };

    const onPickScore = async () => {
      if (busy) return;
      const files = await pickFiles(
        [{ name: '原谱图片', extensions: IMAGE_EXT }],
        '选择原谱图片',
      );
      if (!files?.[0]) return;
      try {
        await applyPickedScoreFile(files[0]);
      } catch (err) {
        setStatus(String((err as Error)?.message || err || '更换原谱失败'), true);
      }
    };
    mask.querySelector<HTMLElement>('[data-role="replace-score"]')?.addEventListener('click', onPickScore);
    mask.querySelector<HTMLElement>('[data-role="pick-score"]')?.addEventListener('click', onPickScore);

    mask.querySelector<HTMLElement>('[data-role="cancel"]')!.addEventListener('click', () => {
      finish(null);
    });
    aiBtn.addEventListener('click', runAi);
    aiFindBtn.addEventListener('click', runAiFind);
    previewText.addEventListener('input', () => {
      const text = String(previewText.value || '').trim();
      const meta = readMeta();
      if (!generated) {
        generated = {
          title: meta.title || (selectedHit?.title || qEl.value || '').trim() || '未命名',
          lyricist: meta.lyricist,
          singer: meta.singer,
          text,
          hymnal: selectedHit?.hymnal || '',
          img: selectedHit?.img || '',
          scorePath: null,
          source: selectedHit?.source || 'manual',
          cues: [],
        };
      } else {
        generated.text = text;
        generated.title = meta.title || generated.title;
        generated.lyricist = meta.lyricist;
        generated.singer = meta.singer;
      }
      syncActionBtns();
    });
    [metaTitle, metaLyricist, metaSinger].forEach((el) => {
      el.addEventListener('change', () => {
        if (generated) {
          const meta = readMeta();
          generated.title = meta.title;
          generated.lyricist = meta.lyricist;
          generated.singer = meta.singer;
        }
      });
    });
    okBtn.addEventListener('click', () => commit('add'));
    genPptxBtn?.addEventListener('click', () => {
      const text = String(previewText.value || '').trim();
      if (!text) return toast('请先选一首诗歌');
      const meta = readMeta();
      openExportPptxDialog([{
        title: meta.title || selectedHit?.title || '敬拜诗歌',
        lyricist: meta.lyricist || '',
        singer: meta.singer || '',
        text,
      }], meta.title || selectedHit?.title || '敬拜诗歌');
    });
    updateBtn?.addEventListener('click', () => commit('update'));
    searchBtn.addEventListener('click', () => doSearch());
    qEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && !e.repeat) {
        e.preventDefault();
        doSearch();
      }
    });
    mask.addEventListener('click', (e) => {
      if (e.target === mask && !busy) finish(null);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(null);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (canUpdate && updateBtn && !updateBtn.disabled) commit('update');
        else if (!okBtn.disabled) commit('add');
      }
    };
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(mask);
    requestAnimationFrame(() => {
      // 二次编辑：带入当前歌词 + 已保存原谱地址
      if (opts.allowUpdate && String(opts.currentText || '').trim()) {
        const rawText = String(opts.currentText || '').trim();
        const fromCover: Partial<Draft> =  parseCoverMetaFromText(rawText) || {};
        const title = (opts.currentTitle || fromCover.title || opts.defaultKeyword || '未命名').trim();
        const lyricist = opts.currentLyricist || fromCover.lyricist || '';
        const singer = opts.currentSinger || fromCover.singer || '';
        const { text } = polishText(rawText, { title, lyricist, singer }, {
          refreshCover: !!lyricist || !!singer || !parseCoverMetaFromText(rawText),
        });
        const score = opts.currentScore || null;
        const img = scoreAiSrc(score) || '';
        const hymnal = opts.currentHymnal || '';
        selectedHit = {
          title,
          hymnal: hymnal || '当前歌词',
          img,
          score,
          local: true,
          source: 'edit',
        };
        fillMeta({ title, lyricist, singer });
        generated = {
          title,
          lyricist,
          singer,
          text,
          hymnal,
          img,
          scorePath: score?.path || null,
          score,
          source: 'edit',
          cues: [],
        };
        previewWrap.classList.remove('is-empty');
        previewEmpty.classList.add('hidden');
        previewPane.classList.remove('hidden');
        previewMeta.textContent = img
          ? `${title} · 当前歌词（已带出原谱，可换）`
          : `${title} · 当前歌词（暂无原谱，可搜索或换原谱）`;
        previewText.value = generated.text;
        if (img) paintScoreImage(score || img, score?.url?.startsWith?.('http') ? score.url : '');
        else clearScoreImage();
        setStatus(img
          ? '已载入保存的原谱；第一页是封面，可改歌名/作词/原唱后点「写首页」'
          : '这首还没有保存原谱：可搜索选谱，或点「换原谱」导入');
        syncActionBtns();
      } else if (opts.currentTitle || opts.defaultKeyword) {
        fillMeta({ title: opts.currentTitle || opts.defaultKeyword || '' });
      }
      qEl.focus();
      qEl.select();
      if (!opts.allowUpdate) doSearch({ allowEmpty: true });
    });
  });
}

/**
 * 快捷入口：打开对话框并写入歌词库
 */
export async function runScoreSearchToSong(addSong: (title: string, text: string, extra: Partial<LibrarySong>) => LibrarySong, hooks: Hooks = {}) {
  const current = hooks.current || null;
  const res = await openScoreSearchDialog({
    defaultKeyword: current?.title || '',
    currentTitle: current?.title || '',
    currentText: current?.text || '',
    currentScore: current?.score || null,
    currentHymnal: current?.hymnal || '',
    currentLyricist: current?.lyricist || '',
    currentSinger: current?.singer || '',
    allowUpdate: typeof hooks.updateSong === 'function' && !!current,
    categories: hooks.categories || [],
    defaultCategory: hooks.defaultCategory || '',
    defaultAddToProgram: !!hooks.defaultAddToProgram,
    onCreateCategory: hooks.onCreateCategory,
  });
  if (!res) return null;
  if (res.mode === 'update' && typeof hooks.updateSong === 'function') {
    const song = hooks.updateSong(res);
    if (res.addToProgram && typeof hooks.addToProgram === 'function') hooks.addToProgram(song);
    toast(`已更新「${res.title}」`);
    return song;
  }
  const song = addSong(res.title, res.text, {
    score: res.score || null,
    cues: res.cues || [],
    hymnal: res.hymnal || '',
    lyricist: res.lyricist || '',
    singer: res.singer || '',
    source: res.source || 'ai',
    category: res.category || '',
    bg: res.bg || null,
    layout: res.layout || null,
  });
  if (res.addToProgram && typeof hooks.addToProgram === 'function') hooks.addToProgram(song);
  const catTip = res.category ? `到「${res.category}」` : '';
  toast(res.hymnal ? `已从「${res.hymnal}」加入「${res.title}」${catTip}` : `已加入「${res.title}」${catTip}`);
  return song;
}
