// 搜歌谱 → 选诗本版本 → AI 视觉识词（对照原谱改）→ 入库
// 本地缓存：AI/手改过的歌优先出现在搜索列表，库里删了也能再加入

import { esc, invoke, toast, convertFileSrc, pickFiles, IMAGE_EXT, fileName } from './util.js';
import { searchScoreCache, upsertScoreCache, removeScoreCache } from './score-cache.js';
import { ensureLocalMedia } from './media-vault.js';
import { ensureCoverPage, defaultLshowBg } from './lyrics-show-render.js';
import { normalizeJianpuInText, looksLikeJianpuLine, renderJianpuEditorRow } from './jianpu.js';
import { reformatScoreLyrics } from './score-lyrics-format.js';
import { uiConfirm } from './ui-dialog.js';

const LS_SCORE_TPL = 'sp.score.template';
const LS_SCORE_PAGE_LINES = 'sp.score.pageLines';

/** 展示用：本地 path → asset URL；外网 url 原样 */
function scoreDisplaySrc(scoreOrImg) {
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
function scoreAiSrc(scoreOrImg) {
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
export function openScoreSearchDialog(opts = {}) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    const canUpdate = !!opts.allowUpdate;

    mask.innerHTML = `
      <div class="sp-modal-card score-search-card">
        <div class="score-modal-hd">
          <div class="sp-modal-title">${canUpdate ? '再改歌词 / 搜歌谱' : '搜歌谱生成歌词'}</div>
          <div class="score-steps" id="score-steps" aria-label="生成步骤">
            <span class="score-step active" data-step="1"><i>1</i>搜歌选谱</span>
            <span class="score-step-sep">›</span>
            <span class="score-step" data-step="2"><i>2</i>AI 识谱 / 找词</span>
            <span class="score-step-sep">›</span>
            <span class="score-step" data-step="3"><i>3</i>对照精修入库</span>
          </div>
        </div>
        <div class="score-search-bar">
          <input type="search" class="sp-modal-input score-search-input" id="score-q"
            placeholder="输入歌名，例如：赞美之泉、奇异恩典" value="${esc(opts.defaultKeyword || opts.currentTitle || '')}" />
          <button type="button" class="btn primary" data-role="search">搜索歌谱</button>
          <button type="button" class="btn" data-role="ai-find" title="接口没找到时用 AI 帮找词">AI 找词</button>
        </div>
        <div class="score-status-row">
          <div class="score-search-status" id="score-status">本地已做好的版本会自动置顶；支持缩放原谱对照精修</div>
        </div>
        <div class="score-search-body">
          <div class="score-search-results" id="score-results"></div>
          <div class="score-search-preview is-empty" id="score-preview">
            <div class="score-preview-empty" id="score-preview-empty">
              <div class="score-empty-icon">🎼</div>
              <div class="score-empty-title">在左侧选择一个歌谱版本</div>
              <div class="score-empty-sub">支持 Ctrl+滚轮缩放原谱对照、AI 视觉识谱、简谱对齐预览，或直接点上方「AI 找词」</div>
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
                      <button type="button" class="mini-btn" data-ed-mode="preview" title="预览简谱与歌词一字一音对齐效果">简谱预览</button>
                    </div>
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
          <label class="check" style="margin-right:auto" title="入库后自动加入当前演出节目单"><input type="checkbox" id="score-add-program" />同时加入节目单</label>
          <button type="button" class="btn" data-role="cancel">取消</button>
          ${canUpdate ? '<button type="button" class="btn" data-role="update" disabled>更新当前歌</button>' : ''}
          <button type="button" class="btn primary" data-role="ok" disabled title="快捷键 Ctrl+Enter">加入为新歌 <kbd>Ctrl+↵</kbd></button>
        </div>
      </div>`;

    let done = false;
    let busy = false;
    let pickSeq = 0;
    let selectedHit = null;
    let generated = null;

    const qEl = mask.querySelector('#score-q');
    const statusEl = mask.querySelector('#score-status');
    const resultsEl = mask.querySelector('#score-results');
    const previewWrap = mask.querySelector('#score-preview');
    const previewEmpty = mask.querySelector('#score-preview-empty');
    const previewPane = mask.querySelector('#score-preview-pane');
    const previewMeta = mask.querySelector('#score-preview-meta');
    const previewLink = mask.querySelector('#score-preview-link');
    const previewImg = mask.querySelector('#score-preview-img');
    const previewPh = mask.querySelector('#score-preview-ph');
    const previewText = mask.querySelector('#score-preview-text');
    const livePreview = mask.querySelector('#score-live-preview');
    const imgWrap = mask.querySelector('#score-img-wrap');
    const zoomBar = mask.querySelector('#score-zoom-bar');
    const zoomVal = mask.querySelector('#score-zoom-val');
    const useWordBtn = mask.querySelector('#score-use-word');
    const tplSel = mask.querySelector('#score-template');
    const pageLinesSel = mask.querySelector('#score-page-lines');
    const metaTitle = mask.querySelector('#score-meta-title');

    const currentPageLines = () => {
      const v = Number(pageLinesSel?.value ?? 4);
      return [0, 1, 2, 4, 5].includes(v) ? v : 4;
    };
    const pageLinesLabel = (n) => (n === 0 ? '整段不拆' : `每页 ${n} 句`);

    const applyPaginationFormat = ({ notify = false } = {}) => {
      const raw = String(previewText.value || '').trim();
      if (!raw) return;
      const meta = readMeta();
      const liveChroma = tplSel?.value === 'live-chroma';
      const pageLines = currentPageLines();
      previewText.value = reformatScoreLyrics(raw, {
        pageLines,
        liveChroma,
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
    const applyImgZoom = (pct) => {
      imgZoom = Math.max(60, Math.min(260, Math.round(pct)));
      previewImg.style.width = `${imgZoom}%`;
      if (zoomVal) zoomVal.textContent = `${imgZoom}%`;
    };
    zoomBar?.addEventListener('click', (e) => {
      const act = e.target.closest('[data-zoom]')?.dataset.zoom;
      if (act === 'in') applyImgZoom(imgZoom + 25);
      else if (act === 'out') applyImgZoom(imgZoom - 25);
      else if (act === 'fit') applyImgZoom(100);
    });
    imgWrap?.addEventListener('wheel', (e) => {
      if (!e.ctrlKey || previewImg.classList.contains('hidden')) return;
      e.preventDefault();
      applyImgZoom(imgZoom + (e.deltaY < 0 ? 15 : -15));
    }, { passive: false });

    const setStep = (n) => {
      mask.querySelectorAll('#score-steps .score-step').forEach((el) => {
        const s = Number(el.dataset.step);
        el.classList.toggle('active', s === n);
        el.classList.toggle('done', s < n);
      });
    };

    const renderLivePreview = () => {
      if (!livePreview) return;
      const rows = String(previewText.value || '').split(/\r?\n/);
      const html = [];
      let pendingJp = null;
      let idx = 0;
      for (const raw of rows) {
        const t = raw.trim();
        if (!t) {
          if (pendingJp) {
            html.push(renderJianpuEditorRow('', pendingJp, idx++));
            pendingJp = null;
          }
          html.push('<div class="score-pv-gap"></div>');
          continue;
        }
        if (/^\[.+\]$/.test(t)) {
          if (pendingJp) {
            html.push(renderJianpuEditorRow('', pendingJp, idx++));
            pendingJp = null;
          }
          html.push(`<div class="score-pv-sec">${esc(t)}</div>`);
          continue;
        }
        if (t.startsWith('@') || looksLikeJianpuLine(t)) {
          if (pendingJp) html.push(renderJianpuEditorRow('', pendingJp, idx++));
          pendingJp = t;
          continue;
        }
        html.push(renderJianpuEditorRow(t, pendingJp, idx++));
        pendingJp = null;
      }
      if (pendingJp) html.push(renderJianpuEditorRow('', pendingJp, idx++));
      livePreview.innerHTML = html.length
        ? html.join('')
        : '<div class="empty-tip" style="margin:auto">暂无歌词内容可预览</div>';
    };

    mask.querySelectorAll('[data-ed-mode]').forEach((b) => {
      b.addEventListener('click', () => {
        const isPrev = b.dataset.edMode === 'preview';
        mask.querySelectorAll('[data-ed-mode]').forEach((x) => x.classList.toggle('accent', x === b));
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
    const metaLyricist = mask.querySelector('#score-meta-lyricist');
    const metaSinger = mask.querySelector('#score-meta-singer');
    const okBtn = mask.querySelector('[data-role="ok"]');
    const updateBtn = mask.querySelector('[data-role="update"]');
    const searchBtn = mask.querySelector('[data-role="search"]');
    const aiFindBtn = mask.querySelector('[data-role="ai-find"]');
    const aiBtn = mask.querySelector('[data-role="ai-run"]');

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
    const parseCoverMetaFromText = (text) => {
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
        if (!s) { i += 1; continue; }
        if (/^[[【(（].*[\]】)）]$/.test(s)) break;
        if (/^(作词|词)[:：]/.test(s)) lyricist = s.replace(/^(作词|词)[:：]\s*/, '');
        else if (/^(原唱|演唱)[:：]/.test(s)) singer = s.replace(/^(原唱|演唱)[:：]\s*/, '');
        else if (/^作曲[:：]/.test(s)) composer = s.replace(/^作曲[:：]\s*/, '');
        else if (!title) title = s;
        i += 1;
      }
      return { title, lyricist, singer, composer };
    };

    const polishText = (raw, meta = {}, { refreshCover = false } = {}) => {
      let text = String(raw || '').trim();
      if (refreshCover || meta.title) {
        text = ensureCoverPage(text, { ...meta, refresh: refreshCover || undefined });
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

    const syncActionBtns = () => {
      const hasText = !!(generated || String(previewText.value || '').trim());
      const hasScore = !!currentScoreSrc();
      okBtn.disabled = busy || !hasText;
      if (updateBtn) updateBtn.disabled = busy || !hasText;
      aiFindBtn.disabled = busy;
      searchBtn.disabled = busy;
      qEl.disabled = busy;
      aiBtn.disabled = busy || !hasScore;
    };

    const finish = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };

    const setStatus = (msg, isErr = false) => {
      statusEl.textContent = msg || '';
      statusEl.classList.toggle('is-err', !!isErr);
    };

    const setBusy = (v) => {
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
    };

    const paintScoreImage = (src, openHref = '') => {
      const display = scoreDisplaySrc(src);
      if (!display) {
        clearScoreImage();
        return false;
      }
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
        previewLink.href = href;
      } else {
        previewLink.classList.add('hidden');
      }
      return true;
    };

    const showTextOnly = (meta, text) => {
      previewWrap.classList.remove('is-empty');
      previewEmpty.classList.add('hidden');
      previewPane.classList.remove('hidden');
      previewMeta.textContent = meta;
      clearScoreImage();
      previewText.value = text || '';
    };

    const showScore = (hit, dataUrl) => {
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

    const applyPickedScoreFile = async (filePath) => {
      const local = await ensureLocalMedia(filePath, 'image');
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

    const insertAtCursor = (tag) => {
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

    mask.querySelectorAll('[data-insert]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tag = btn.getAttribute('data-insert');
        if (tag === '[封面]') {
          applyCoverToText();
          setStatus('已写入 / 刷新封面首页（歌名 · 作词 · 原唱）');
          return;
        }
        insertAtCursor(tag);
      });
    });
    mask.querySelector('[data-role="sync-cover"]')?.addEventListener('click', () => {
      applyCoverToText();
      setStatus('封面首页已按歌名 / 作词 / 原唱更新');
      toast('首页已更新');
    });

    const renderHits = (hits) => {
      if (!hits.length) {
        resultsEl.innerHTML = `<div class="empty-tip">没有找到带歌谱的结果</div>`;
        return;
      }
      resultsEl.innerHTML = hits.map((h, i) => {
        const thumbSrc = h.img ? scoreDisplaySrc(h.img) : '';
        return `
        <button type="button" class="score-hit ${h.local ? 'is-local' : ''}" data-i="${i}">
          ${thumbSrc
            ? `<img class="score-hit-thumb" src="${esc(thumbSrc)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
            : `<span class="score-hit-thumb score-hit-thumb-local">本地</span>`}
          <span class="score-hit-body">
            <span class="score-hit-title">${esc(h.title || '未命名')}${h.local ? ' <em class="score-local-tag">已做好</em>' : ''}</span>
            <span class="score-hit-hymnal">${esc(h.local ? (h.hymnal ? `${h.hymnal} · 本地缓存` : '本地缓存') : (h.hymnal || '未知诗本'))}</span>
          </span>
        </button>`;
      }).join('');
      resultsEl.querySelectorAll('.score-hit').forEach((btn) => {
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

    const pickHit = (hit, btn) => {
      pickSeq += 1;
      resultsEl.querySelectorAll('.score-hit').forEach((el) => el.classList.toggle('active', el === btn));
      selectedHit = hit;
      generated = null;
      showScore(hit, hit.imageDataUrl || '');
      if (hit.local && hit.text) {
        // 本地已做好：直接载入可改，可再加入库
        const fromCover = parseCoverMetaFromText(hit.text) || {};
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
        const fromCover = parseCoverMetaFromText(res.text) || {};
        const lyricist = String(res.lyricist || fromCover.lyricist || '').trim();
        const singer = String(res.singer || fromCover.singer || '').trim();
        const polished = polishText(String(res.text || '').trim(), {
          title: nextHit.title,
          lyricist,
          singer,
        }, { refreshCover: true });
        const formattedText = reformatScoreLyrics(polished.text, {
          pageLines: currentPageLines(),
          liveChroma: tplSel?.value === 'live-chroma',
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
        setStatus(String(err?.message || err || '识谱失败'), true);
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

    const doSearch = async () => {
      const key = String(qEl.value || '').trim();
      if (!key) {
        setStatus('请输入歌名', true);
        qEl.focus();
        return;
      }
      pickSeq += 1;
      selectedHit = null;
      generated = null;
      okBtn.disabled = true;
      aiBtn.disabled = true;
      aiBtn.textContent = 'AI 识别';
      previewWrap.classList.add('is-empty');
      previewEmpty.classList.remove('hidden');
      previewPane.classList.add('hidden');
      previewText.value = '';
      previewImg.removeAttribute('src');
      resultsEl.innerHTML = '';
      setBusy(true);
      setStatus('搜索中…');
      try {
        const local = searchScoreCache(key).map((c) => ({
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
        }));
        let remote = [];
        try {
          remote = await invoke('search_song_scores', { keyword: key }) || [];
        } catch (err) {
          if (!local.length) throw err;
          setStatus(`在线搜索失败（${err?.message || err}），仅显示本地已做好的`, true);
        }
        // 本地优先；同 img 的在线结果仍保留（可重新识别），但排在本地后
        const localImgs = new Set(local.map((x) => x.img).filter(Boolean));
        const merged = [
          ...local,
          ...remote.filter((r) => !r.img || !localImgs.has(r.img)),
        ];
        const locN = local.length;
        const remN = merged.length - locN;
        setStatus(
          merged.length
            ? `本地 ${locN} · 在线 ${remN}：点左侧选版本`
            : '接口没有找到歌谱，可点「AI 找词」让 GPT 帮整理歌词',
        );
        renderHits(merged);
        if (!merged.length) {
          resultsEl.innerHTML = `<div class="empty-tip">没有带谱结果。<button type="button" class="mini-btn accent" data-role="ai-find-inline">AI 找词</button></div>`;
          resultsEl.querySelector('[data-role="ai-find-inline"]')?.addEventListener('click', runAiFind);
        }
      } catch (err) {
        setStatus(String(err?.message || err || '搜索失败'), true);
        resultsEl.innerHTML = `<div class="empty-tip">搜索失败。<button type="button" class="mini-btn accent" data-role="ai-find-inline">改用 AI 找词</button></div>`;
        resultsEl.querySelector('[data-role="ai-find-inline"]')?.addEventListener('click', runAiFind);
      } finally {
        setBusy(false);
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
      setBusy(true);
      setStatus('AI 正在按歌名找词 / 整理投影版式…');
      try {
        const res = await invoke('ai_recall_lyrics', { title: key });
        const fromCover = parseCoverMetaFromText(res.text) || {};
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
          liveChroma: tplSel?.value === 'live-chroma',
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
        resultsEl.querySelectorAll('.score-hit').forEach((el) => el.classList.remove('active'));
        setStatus(polished.warnings.length
          ? `AI 找词完成；简谱提醒：${polished.warnings[0]}`
          : 'AI 已给出歌词草稿（含封面首页），请核对后入库');
      } catch (err) {
        setStatus(String(err?.message || err || 'AI 找词失败'), true);
      } finally {
        setBusy(false);
      }
    };

    const commit = (mode) => {
      let text = String(previewText.value || '').trim();
      if (!text) {
        setStatus('歌词为空，请 AI 识别 / AI 找词或对照原谱填写', true);
        previewText.focus();
        return;
      }
      const meta = readMeta();
      const isLiveChroma = tplSel?.value === 'live-chroma';
      const pageLines = currentPageLines();
      if (isLiveChroma) {
        text = reformatScoreLyrics(text, {
          pageLines,
          liveChroma: true,
          title: meta.title || selectedHit?.title || '',
        });
        previewText.value = text;
      } else {
        const polished = polishText(text, meta, { refreshCover: true });
        text = reformatScoreLyrics(polished.text, {
          pageLines,
          liveChroma: false,
          title: meta.title || selectedHit?.title || '',
          lyricist: meta.lyricist || '',
          singer: meta.singer || '',
        });
        previewText.value = text;
        if (polished.warnings.length) {
          setStatus(`简谱可能对不齐：${polished.warnings[0]}（仍可入库，建议对照原谱改）`, true);
        }
      }
      const base = generated || {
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
      const payload = {
        title: meta.title || base.title,
        lyricist: meta.lyricist,
        singer: meta.singer,
        text,
        hymnal: base.hymnal,
        img: base.img || score?.url || score?.path || '',
        score,
        cues: base.cues || [],
        source: base.source,
        category: base.category || '',
        bg: isLiveChroma
          ? { ...defaultLshowBg(), mode: 'chroma', color: '#00b140', anim: false, dim: 0 }
          : null,
        mode,
        addToProgram: !!mask.querySelector('#score-add-program')?.checked,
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
        setStatus(String(err?.message || err || '更换原谱失败'), true);
      }
    };
    mask.querySelector('[data-role="replace-score"]')?.addEventListener('click', onPickScore);
    mask.querySelector('[data-role="pick-score"]')?.addEventListener('click', onPickScore);

    mask.querySelector('[data-role="cancel"]').addEventListener('click', () => {
      if (busy) return;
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
    updateBtn?.addEventListener('click', () => commit('update'));
    searchBtn.addEventListener('click', doSearch);
    qEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSearch();
      }
    });
    mask.addEventListener('click', (e) => {
      if (e.target === mask && !busy) finish(null);
    });

    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) {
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
        const fromCover = parseCoverMetaFromText(rawText) || {};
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
      if (opts.defaultKeyword && !opts.allowUpdate) doSearch();
    });
  });
}

/**
 * 快捷入口：打开对话框并写入歌词库
 * @param {(title: string, text: string, extra?: object) => any} addSong
 * @param {{ updateSong?: (payload: object) => any, current?: { title?: string, text?: string, score?: object, hymnal?: string } }} [hooks]
 */
export async function runScoreSearchToSong(addSong, hooks = {}) {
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
  });
  if (res.addToProgram && typeof hooks.addToProgram === 'function') hooks.addToProgram(song);
  toast(res.hymnal ? `已从「${res.hymnal}」生成「${res.title}」` : `已加入「${res.title}」`);
  return song;
}
