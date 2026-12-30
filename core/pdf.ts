import { getActiveModule } from './workspace.js';
import type { Progress } from './import-progress.js';
type Playback = { stay?: boolean; outputSeq?: number; page?: number };
interface Entry {
  name: string; path: string; pdfDoc: pdfjsLib.PdfDocument | null; numPages: number;
  thumbs?: string[] | null; ratios?: number[];
}

// PDF 播放模块：pdf.js 渲染缩略图 + 输出高清页

import * as pdfjsLib from '../lib/pdfjs/pdf.min.mjs';
import { pickFiles, esc, fileName, fileExt, convertFileSrc, invoke, lsGet, lsSet, toast } from './util.js';
import { getCurrentOutput, pushToOutput, clearOutput, currentOutputSeq, isOutputFrozen } from './output-main.js';
import {
  renderDirList, filterByFolder, folderTitle,
  assignPath, assignToSelectedFolder, listFolders, getSelectedFolder, FOLDER_UNCAT,
  getDisplayName, promptRenameMedia, restoreDocuments, getViewSize, bindViewZoom,
  uncatLabelOf, promptAddFolder, promptRenameFolder, promptRemoveFolder, buildMoveFolderMenuItems,
} from './media-library.js';
import { pushUndo } from './undo.js';
import { showCtxMenu } from './ctx-menu.js';
import { requestAddToProgram } from './program-bridge.js';
import { ensureLocalMediaMany } from './media-vault.js';
import { runImport, documentPhase } from './import-progress.js';
import {corrections,prepareCorrections} from './pdf-corrections.js';
import { overrideStamp,normMediaPath,overlayFromOverride, getOverride, mediaPageKey, applyOverlayToContainer } from './page-overrides.js';
import { openPageEditor } from './page-edit.js';
import { extractPdfPageText } from './pdf-text.js';
import { liveOutputSize } from './screen-runtime.js';
import { observeDocumentThumbs } from './document-thumbs.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../lib/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const LS_KEY = 'sp.pdf.paths';

let docs: Entry[] = [];          // [{ name, path, pdfDoc, numPages, thumbs, ratios }]
let currentDoc = -1;
let currentPage = -1;
let stopPdfThumbs: (() => void) | null = null;
let showSeq = 0;
let selectDocToken = 0;
/** path#page → dataUrl，节目单连翻时避免每页重渲 */
const pageCache = new Map<string, string>();
/** path#page → Promise，并发/预热去重，避免重复渲染同一页 */
const pageRendering = new Map<string, Promise<string>>();
/** path → 正在加载的 Promise，避免并发重复解析同一本 PDF（旧实例会泄漏） */
const loading = new Map<string, Promise<number>>();

const $ = (id: string) => document.getElementById(id)!;

function docItems() {
  return docs.map((d, index) => ({ path: d.path, name: d.name, index }));
}

function visibleDocs() {
  return filterByFolder('pdf', docItems());
}

/** 释放单页渲染资源（cleanup 返回布尔值，非 Promise） */
function releasePage(page: pdfjsLib.PdfPage) {
  try { page.cleanup(); } catch { /* ignore */ }
}

/** 销毁 pdf.js 文档并清掉该路径的页缓存 */
function destroyDoc(d: Entry) {
  if (!d) return;
  if (d.pdfDoc) {
    d.pdfDoc.destroy().catch(() => {});
    d.pdfDoc = null;
  }
  const prefix = `${d.path}#`;
  for (const k of [...pageCache.keys()]) {
    if (k.startsWith(prefix)) pageCache.delete(k);
  }
}

function outputTarget() {
  const [width, height] = liveOutputSize();
  const fit = ($('sel-fit') as HTMLSelectElement)?.value || 'contain';
  return {width, height, fit};
}

function pageCacheKey(path: string, pageIndex: number, target = outputTarget()) {
  return `${path}#${pageIndex}#${target.width}x${target.height}:${target.fit}:${overrideStamp(mediaPageKey(path,pageIndex))}`;
}

function rememberPage(key: string, dataUrl: string) {
  pageCache.set(key, dataUrl);
  let size = 0;
  for (const url of pageCache.values()) size += url.length;
  while (pageCache.size > 12 || size > 24 * 1024 * 1024) {
    const oldest = pageCache.keys().next().value!;
    size -= pageCache.get(oldest)!.length;
    pageCache.delete(oldest);
  }
}

// 文字、线条用无损 PNG。照片页避免传递超大的位图，异步编码不阻塞翻页操作。
async function encodeOutput(canvas: HTMLCanvasElement) {
  const encode = (type: string, quality?: number) => new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PDF 页面编码失败')), type, quality));
  let blob = await encode('image/png');
  if (blob.size > 3 * 1024 * 1024) blob = await encode('image/jpeg', 0.97);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function ensureVisibleDocSelected() {
  const vis = visibleDocs();
  if (!vis.length) {
    if (currentDoc >= 0) {
      currentDoc = -1;
      currentPage = -1;
      const grid = $('pdf-grid');
      if (grid) grid.innerHTML = '<div class="empty-tip">此目录暂无文档</div>';
      const info = $('pdf-info');
      if (info) info.textContent = '';
    }
    return;
  }
  const still = currentDoc >= 0 && vis.some((d) => d.path === docs[currentDoc]?.path);
  if (still) return;
  const i = vis[0].index;
  if (i >= 0) selectDoc(i).catch(() => {});
}

function renderDocs() {
  renderDirList($('pdf-dirs'), 'pdf', docItems(), () => {
    renderDocs();
    ensureVisibleDocSelected();
  });
  const title = $('pdf-folder-title');
  if (title) title.textContent = folderTitle('pdf');

  const sel = $('pdf-doc-select');
  const vis = visibleDocs();
  const countEl = $('pdf-docs-count');
  if (countEl) countEl.textContent = String(vis.length);

  if (sel) {
    sel.innerHTML = vis.length
      ? vis.map((d) => {
        const i = d.index;
        const pages = docs[i]?.pdfDoc ? `${docs[i].numPages}页` : '待加载';
        return `<option value="${i}" ${i === currentDoc ? 'selected' : ''}>${esc(d.name)} · ${pages}</option>`;
      }).join('')
      : '<option value="">此目录暂无文档</option>';
  }

  const move = $('pdf-move-folder');
  if (move) {
    move.innerHTML = `<option value="">移入目录…</option>`
      + `<option value="${FOLDER_UNCAT}">${esc(uncatLabelOf('pdf'))}</option>`
      + listFolders('pdf').map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  }

  // 左侧列出当前目录下的文档（数量与角标一致）
  const docList = $('pdf-docs');
  if (docList) {
    docList.innerHTML = vis.length
      ? vis.map((d) => {
        const i = d.index;
        const doc = docs[i];
        const pages = doc?.pdfDoc ? `${doc.numPages}页` : '待加载';
        return `
      <div class="file-item ${i === currentDoc ? 'active' : ''}" data-i="${i}" title="${esc(d.path)}">
        <span class="fi-icon">PDF</span>
        <span class="fi-name">${esc(d.name)}</span>
        <span class="fi-badge">${pages}</span>
        <button type="button" class="fi-del" data-act="del" title="从列表移除（不删除电脑上的文件）">✕</button>
      </div>`;
      }).join('')
      : '<div class="empty-tip">此目录暂无文档</div>';
  }
}

function renderGrid(d: Entry) {
  const grid = $('pdf-grid');
  const info = $('pdf-info');
  if (!grid || !d) return;
  grid.innerHTML = '';
  const total = d.numPages || (d.thumbs || []).length;
  for (let i = 0; i < total; i++) {
    const src = d.thumbs?.[i] || '';
    const cell = document.createElement('div');
    cell.className = 'thumb-cell' + (i === currentPage ? ' active' : '');
    (cell.dataset as {i?: string | number}).i = i;
    cell.title = '单击投屏 · 双击编辑本页文字';
    const img = document.createElement('img');
    if (src) img.src = src;
    else {
      img.alt = '加载中';
      img.style.background = '#1a1a22';
      img.style.minHeight = '80px';
    }
    img.draggable = false;
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'thumb-edit-btn';
    editBtn.textContent = '✎';
    editBtn.title = '编辑本页文字';
    const num = document.createElement('div');
    num.className = 'thumb-num';
    (num as {textContent: string | number | null}).textContent = i + 1;
    cell.appendChild(img);
    if (d.path) applyOverlayToContainer(cell, d.path, i);
    cell.appendChild(editBtn);
    cell.appendChild(num);
    grid.appendChild(cell);
  }
  if (info) {
    info.textContent = currentPage >= 0
      ? `${currentPage + 1} / ${d.numPages}`
      : `共 ${d.numPages} 页`;
  }
}

function thumbTargetWidth() {
  return Math.min(720, Math.ceil(getViewSize('pdf', 180) * Math.min(2, window.devicePixelRatio || 1)));
}

async function selectDoc(i: number) {
  if (i < 0 || i >= docs.length) return;
  const token = ++selectDocToken;
  const targetPath = docs[i].path;
  // 换文档时释放上一份的缩略图 dataURL：每页几百 KB，十几本大 PDF 点开一圈
  // 会累积到数百 MB。缩略图按视口重渲，切回来自动补上
  docs.forEach((d, di) => {
    if (di !== i && d?.thumbs) d.thumbs = null;
  });
  currentDoc = i;
  currentPage = -1;
  renderDocs();
  try {
    await openPdf(targetPath);
  } catch (err) {
    if (token !== selectDocToken || docs[currentDoc]?.path !== targetPath) return;
    toast(`打开失败：${fileName(targetPath)} — ${err}`, 6000);
    $('pdf-grid').innerHTML = '<div class="empty-tip big">无法打开该 PDF</div>';
    return false;
  }
  if (token !== selectDocToken) return;
  const idx = docs.findIndex((x) => x.path === targetPath);
  if (idx < 0) return;
  currentDoc = idx;
  const d = docs[idx];
  renderDocs();
  // 先出空格子，缩略图按需渲染，避免启动/切文档卡死
  if (!d.thumbs) d.thumbs = Array(d.numPages).fill('');
  renderGrid(d);
  watchPdfThumbs(d);
}

async function renderPdfThumb(d: Entry, index: number, signal?: AbortSignal) {
  if (!d?.pdfDoc || !d.thumbs || d.thumbs[index]) {
    const cell = $('pdf-grid')?.querySelector<HTMLImageElement>(`.thumb-cell[data-i="${index}"] img`);
    if (cell && d.thumbs?.[index]) cell.src = d.thumbs[index];
    return;
  }
  d.ratios = d.ratios || [];
  const tw = thumbTargetWidth();
  try {
    const page = await d.pdfDoc.getPage(index + 1);
    if (signal?.aborted) { releasePage(page); return; }
    const base = page.getViewport({ scale: 1 });
    d.ratios[index] = base.width / base.height;
    const vp = page.getViewport({ scale: tw / base.width });
    const canvas = document.createElement('canvas');
    canvas.width = vp.width;
    canvas.height = vp.height;
    let thumbUrl = '';
    try {
      const ctx=canvas.getContext('2d')!;
      const stamp=overrideStamp(mediaPageKey(d.path,index));
      const restore=await prepareCorrections(page,ctx,corrections(d.path,index));
      try{await page.render({canvasContext:ctx,viewport:vp}).promise;}
      finally{restore?.();}
      if(signal?.aborted || stamp!==overrideStamp(mediaPageKey(d.path,index))) return;
      thumbUrl = canvas.toDataURL('image/jpeg', 0.8);
    } finally {
      releasePage(page);
      canvas.width = 0;
      canvas.height = 0;
    }
    if (!d.thumbs || docs[currentDoc] !== d) return;
    d.thumbs[index] = thumbUrl;
    if (getActiveModule() === 'pdf') {
      const cell = $('pdf-grid')?.querySelector<HTMLImageElement>(`.thumb-cell[data-i="${index}"] img`);
      if (cell) cell.src = thumbUrl;
    }
  } catch { /* 单页失败不影响其余 */ }
}

function watchPdfThumbs(d: Entry) {
  stopPdfThumbs?.();
  const grid = $('pdf-grid');
  if (!grid || !d?.pdfDoc) return;
  stopPdfThumbs = observeDocumentThumbs(grid, (_cell, i, signal) => renderPdfThumb(d, i, signal));
}

function refreshPdfThumbsForZoom() {
  if (currentDoc < 0) return;
  const d = docs[currentDoc];
  if (!d?.pdfDoc) return;
  d.thumbs = Array(d.numPages).fill('');
  renderGrid(d);
  watchPdfThumbs(d);
}

function highlightPdfPage(i: number) {
  const grid = $('pdf-grid');
  const info = $('pdf-info');
  if (grid) {
    grid.querySelectorAll<HTMLElement>('.thumb-cell').forEach((c) => {
      c.classList.toggle('active', +c.dataset.i! === i);
    });
  }
  if (info && currentDoc >= 0) {
    const d = docs[currentDoc];
    info.textContent = i >= 0 ? `${i + 1} / ${d.numPages}` : `共 ${d.numPages} 页`;
  }
}

async function renderPageDataUrl(d: Entry, pageIndex: number) {
  const target = outputTarget();
  const key = pageCacheKey(d.path, pageIndex, target);
  const cached = pageCache.get(key);
  if (cached) {
    pageCache.delete(key);
    pageCache.set(key, cached);
    return cached;
  }
  const inflight = pageRendering.get(key);
  if (inflight) return inflight;
  const job = (async () => {
    const canvas = await renderPdfCanvas(d.pdfDoc!, pageIndex, target,undefined,d.path);
    if (!canvas) throw new Error('PDF 页面渲染失败');
    let dataUrl = '';
    try {
      dataUrl = await encodeOutput(canvas);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (d.pdfDoc) rememberPage(key, dataUrl);
    return dataUrl;
  })().finally(() => {
    pageRendering.delete(key);
  });
  pageRendering.set(key, job);
  return job;
}

/** 串行预热相邻页，避免并发渲染和主页面抢资源 */
async function warmAdjacentPages(d: Entry, pages: number[], seq: number, outSeq: number) {
  for (const p of pages) {
    if (docs[currentDoc] !== d || seq !== showSeq || outSeq !== currentOutputSeq()) return;
    if (pageCache.has(pageCacheKey(d.path, p))) continue;
    await renderPageDataUrl(d, p).catch(() => {});
  }
}

let lastFrozenPdfToastAt = 0;
function tipFrozenPdfFlip() {
  if (!isOutputFrozen()) return;
  if (Date.now() - lastFrozenPdfToastAt < 8000) return;
  lastFrozenPdfToastAt = Date.now();
  toast('画面仍冻结 · 翻页只改主控 · 解冻后观众才跟', 3200);
}

/** opts.stay：节目单连翻，不重建 PDF 页缩略图网格 */
async function showPage(i: number, opts: Playback = {}) {
  if (currentDoc < 0) return false;
  const d = docs[currentDoc];
  if (!d?.pdfDoc || i < 0 || i >= d.numPages) return false;
  const seq = ++showSeq;
  // 渲染需要时间：记下当前输出世代，期间手动黑屏则不再推送
  const outSeq = opts.outputSeq ?? currentOutputSeq();
  try {
    const dataUrl = await renderPageDataUrl(d, i);
    if (seq !== showSeq || outSeq !== currentOutputSeq() || docs[currentDoc] !== d) return false;
    currentPage = i;
    if (!opts.stay && getActiveModule() === 'pdf') {
      if (d.thumbs?.length) highlightPdfPage(i);
      else renderGrid(d);
    } else if (getActiveModule() === 'pdf' && d.thumbs?.length) {
      highlightPdfPage(i);
    }
    const overlay = overlayFromOverride(getOverride(mediaPageKey(d.path, i)));
    const ok = pushToOutput({
      kind: 'pdf',
      dataUrl,
      index: i,
      total: d.numPages,
      path: d.path,
      page: i,
      overlay: overlay || undefined,
    }, outSeq);
    if (ok === false) return false;
    tipFrozenPdfFlip();
    // 预热相邻页，连按 Enter 更顺
    const warm = [i + 1, i - 1].filter((p) => p >= 0 && p < d.numPages && !pageCache.has(pageCacheKey(d.path, p)));
    if (warm.length) warmAdjacentPages(d, warm, seq, outSeq).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** 从列表移除一个文档（不删除电脑上的文件） */
function removeDoc(i: number) {
  const d = docs[i];
  if (!d) return;
  destroyDoc(d);
  docs.splice(i, 1);
  for (const k of [...pageCache.keys()]) if (k.startsWith(d.path + '#')) pageCache.delete(k);
  if (i === currentDoc) {
    currentDoc = -1;
    currentPage = -1;
    $('pdf-grid').innerHTML = '<div class="empty-tip big">导入 PDF 文件开始播放</div>';
    $('pdf-info').textContent = '';
  } else if (i < currentDoc) {
    currentDoc -= 1;
  }
  persistPaths();
  renderDocs();
  if (currentDoc < 0) ensureVisibleDocSelected();
  pushUndo(`移除「${d.name}」`, () => {
    if (docs.some((x) => x.path === d.path)) return; // 已重新导入
    // 原文档已释放，放回一个未加载的条目，点开时再加载
    const k = registerStub(d.path, d.name);
    const at = Math.min(i, k);
    docs.splice(at, 0, docs.splice(k, 1)[0]);
    if (currentDoc >= at) currentDoc += 1;
    persistPaths();
    renderDocs();
  });
}

function persistPaths() {
  lsSet(LS_KEY, docs.map((d) => ({ path: d.path, name: d.name })));
}


function defaultDocName(path: string) {
  return getDisplayName(path, fileName(path).replace(/\.pdf$/i, ''));
}

async function renameCurrentDoc() {
  if (currentDoc < 0) return toast('请先选择文档');
  const d = docs[currentDoc];
  const n = await promptRenameMedia(d.path, d.name);
  if (n == null) return;
  if (n === false) return toast('名称不能为空');
  d.name = n;
  persistPaths();
  renderDocs();
  toast('已重命名');
}

async function editCurrentPage(index=currentPage) {
  if (currentDoc < 0) return toast('请先选择文档');
  const d = docs[currentDoc];
  const page = index >= 0 ? index : 0;
  if (!d?.pdfDoc || page < 0 || page >= d.numPages) return toast('请先点选一页');
  await openPageEditor({
    kind: 'pdf',
    path: d.path,
    page,
    loadText: async () => {
      const ov = getOverride(mediaPageKey(d.path, page));
      if (ov?.pageText != null) return String(ov.pageText);
      try {
        return await getPdfPageText(d.path, page);
      } catch {
        return '';
      }
    },
  });
}

function registerStub(path: string, name?: string) {
  const existing = docs.findIndex((d) => d.path === path);
  if (existing >= 0) {
    if (name) docs[existing].name = name;
    return existing;
  }
  docs.push({
    name: name || defaultDocName(path),
    path,
    pdfDoc: null,
    numPages: 0,
  });
  return docs.length - 1;
}

function openPdf(path: string) {
  const existing = docs.findIndex((d) => d.path === path);
  if (existing >= 0 && docs[existing].pdfDoc) return Promise.resolve(existing);
  let p = loading.get(path);
  if (!p) {
    p = loadPdf(path).finally(() => loading.delete(path));
    loading.set(path, p);
  }
  return p;
}

const PDF_FONT_OPTS = {
  cMapUrl: new URL('../lib/pdfjs/cmaps/', import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL('../lib/pdfjs/standard_fonts/', import.meta.url).href,
};

/** 已打开的 PDF 文档，给原位改字复用，避免再读一遍文件。 */
export function peekPdfDoc(path: string) {
  return docs.find((d) => d.path === path)?.pdfDoc || null;
}

export async function readPdf(path: string) {
  let pdfDoc = null;
  const streamUrl = await invoke('media_url', { path }).catch(() => null);
  if (streamUrl) {
    try {
      pdfDoc = await pdfjsLib.getDocument({ url: streamUrl, rangeChunkSize: 65536, ...PDF_FONT_OPTS }).promise;
    } catch {
      pdfDoc = null;
    }
  }
  if (!pdfDoc) {
    const resp = await fetch(convertFileSrc(path));
    if (!resp.ok) throw new Error('无法读取文件');
    const data = new Uint8Array(await resp.arrayBuffer());
    pdfDoc = await pdfjsLib.getDocument({ data, ...PDF_FONT_OPTS }).promise;
  }
  return pdfDoc;
}

// 识别素材只取前两页文字，不登记文稿、不改变当前页。
export async function inspectPdfIntro(path:string) {
  const doc=await readPdf(path);
  const pages:string[][]=[];
  try {
    for(let i=1;i<=Math.min(doc.numPages,2);i++){
      const page=await doc.getPage(i);
      try {
        const {items}=await page.getTextContent({includeMarkedContent:false});
        pages.push([items.map(item=>item.str||'').join('').slice(0,400)]);
      } finally { releasePage(page); }
    }
    return pages;
  } finally { await doc.destroy(); }
}

// 找回素材时仅读页数，不向文稿库登记尚未确认的文件。
export async function inspectPdfPages(path: string) {
  const doc = await readPdf(path);
  try { return doc.numPages; }
  finally { await doc.destroy(); }
}

async function loadPdf(path: string) {
  const pdfDoc = await readPdf(path);
  return registerPdf(path, pdfDoc);
}

function registerPdf(path: string, pdfDoc: pdfjsLib.PdfDocument) {
  const existing = docs.findIndex((d) => d.path === path);
  const keepName = existing >= 0 ? docs[existing].name : defaultDocName(path);
  const entry = {
    name: keepName || defaultDocName(path),
    path,
    pdfDoc,
    numPages: pdfDoc.numPages,
  };
  if (existing >= 0) {
    docs[existing] = { ...docs[existing], ...entry };
    persistPaths();
    return existing;
  }
  docs.push(entry);
  persistPaths();
  return docs.length - 1;
}

export function initPdf() {
  const grid = $('pdf-grid');
  const docList = $('pdf-docs');
  const btnPrev = $('pdf-prev');
  const btnNext = $('pdf-next');

  btnPrev.addEventListener('click', () => navigate(-1));
  btnNext.addEventListener('click', () => navigate(1));

  docList?.addEventListener('click', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.file-item');
    if (item && (e.target as Element).closest<HTMLElement>('[data-act="del"]')) return removeDoc(+item.dataset.i!);
    if (item) selectDoc(+item.dataset.i!);
  });
  docList?.addEventListener('contextmenu', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.file-item');
    if (!item) return;
    const i = +item.dataset.i!;
    const d = docs[i];
    if (!d?.path) return;
    showCtxMenu(e, [
      { label: '加入节目单（按页展开）', action: () => requestAddToProgram([d.path], 'pdf') },
      { sep: true },
      ...buildMoveFolderMenuItems('pdf', d.path, () => renderDocs()),
      { sep: true },
      { label: '从列表移除', danger: true, action: () => removeDoc(i) },
    ]);
  });
  $('pdf-doc-select')?.addEventListener('change', (e) => {
    const i = +(e.target as HTMLSelectElement).value;
    if (Number.isFinite(i) && i >= 0) selectDoc(i).catch(() => {});
  });
  $('pdf-dir-add')?.addEventListener('click', () => {
    promptAddFolder('pdf', { defaultName: '查经讲义', onDone: () => renderDocs() });
  });
  $('pdf-dir-rename')?.addEventListener('click', () => {
    promptRenameFolder('pdf', getSelectedFolder('pdf'), { onDone: () => renderDocs() });
  });
  $('pdf-dir-del')?.addEventListener('click', () => {
    promptRemoveFolder('pdf', getSelectedFolder('pdf'), { onDone: () => renderDocs() });
  });
  $('pdf-move-folder')?.addEventListener('change', (e) => {
    const fid = (e.target as HTMLSelectElement).value;
    if (!fid || currentDoc < 0) { (e.target as HTMLSelectElement).value = ''; return; }
    assignPath('pdf', docs[currentDoc].path, fid === FOLDER_UNCAT ? null : fid);
    (e.target as HTMLSelectElement).value = '';
    renderDocs();
    toast('已移动到目录');
  });
  $('pdf-rename-doc')?.addEventListener('click', () => renameCurrentDoc());
  $('pdf-edit-page')?.addEventListener('click', () => editCurrentPage());
  bindViewZoom('pdf', { def: 180, onChange: () => refreshPdfThumbsForZoom() });

  grid.addEventListener('click', (e) => {
    const editBtn = (e.target as Element).closest<HTMLElement>('.thumb-edit-btn');
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell) return;
    if (editBtn) {
      e.stopPropagation();
      void editCurrentPage(+cell.dataset.i!);
      return;
    }
    showPage(+cell.dataset.i!);
  });
  grid.addEventListener('dblclick', (e) => {
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell) return;
    e.preventDefault();
    void editCurrentPage(+cell.dataset.i!);
  });
  grid.addEventListener('contextmenu', (e) => {
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell || currentDoc < 0) return;
    const i = +cell.dataset.i!;
    showCtxMenu(e, [
      { label: '编辑本页文字', action: () => { void editCurrentPage(i); } },
      { label: '播放本页', action: () => showPage(i) },
    ]);
  });

  document.addEventListener('sp:page-override-changed', (event) => {
    const key=(event as CustomEvent<{key:string}>).detail.key;
    const index=Number(key.slice(key.lastIndexOf('#')+1));
    const doc=docs.find(d=>normMediaPath(d.path)===key.slice(0,key.lastIndexOf('#')));
    if(!doc||!Number.isInteger(index))return;
    if(doc.thumbs)doc.thumbs[index]='';
    if(doc!==docs[currentDoc])return;
    if(getActiveModule()==='pdf'){
      const cell=$('pdf-grid')?.querySelector<HTMLElement>(`.thumb-cell[data-i="${index}"]`);
      if(cell)applyOverlayToContainer(cell,doc.path,index);
      watchPdfThumbs(doc);
    }
    const out=getCurrentOutput();
    if(out.kind!=='pdf'||out.path!==doc.path||out.page!==index)return;
    if(index!==currentPage)return;
    if (getActiveModule() !== 'pdf') return;
    if (currentDoc < 0 || currentPage < 0) return;
    showPage(currentPage, { stay: true }).catch(() => {});
  });

  async function importPdfPaths(paths: string[]) {
    const raw = (paths || []).filter((p) => fileExt(p) === 'pdf');
    const skipped = (paths || []).length - raw.length;
    if (!raw.length) {
      toast(skipped ? '当前是 PDF 页，请拖入 PDF 文件' : '没有可导入的 PDF');
      return 0;
    }
    return runImport('正在导入 PDF',raw,p => importDocuments(raw,skipped,p));
  }

  async function importDocuments(raw: string[], skipped: number, progress: Progress) {
    const files = await ensureLocalMediaMany(raw, 'pdf', {progress});
    if (!files.length) return 0;
    let added = 0;
    for (const f of new Set(files)) {
      assignToSelectedFolder('pdf', f);
      if (docs.some((d) => d.path === f)) continue;
      registerStub(f);
      added++;
    }
    persistPaths();
    renderDocs();
    if (!added) {
      const index = docs.findIndex(d => d.path === files[0]);
      if (index >= 0) {
        if (currentDoc !== index || !docs[index].pdfDoc) {
          progress.stage(documentPhase('pdf'),docs[index].path);
          if (await selectDoc(index) === false) return 0;
        }
        $('pdf-docs')?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
      }
    } else if (currentDoc < 0 || added === 1) {
      progress.stage(documentPhase('pdf'),docs.at(-1)!.path);
      if (await selectDoc(docs.length - 1) === false) return 0;
    } else if (currentDoc < 0 && docs.length) {
      const grid = $('pdf-grid');
      if (grid) grid.innerHTML = '<div class="empty-tip big">点击左侧文档列表打开预览</div>';
    }
    const tip = added ? `已添加 ${added} 个到 PDF 库（已存应用目录）` : '已定位到 PDF 库中的原文件';
    toast(skipped ? `${tip}（跳过 ${skipped} 个非 PDF）` : tip);
    return added;
  }

  document.addEventListener('sp:import-pdf', async () => {
    // PDF 已并入「文稿」：侧栏导入转发到 PPT 模块统一处理
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'ppt' }));
    document.dispatchEvent(new CustomEvent('sp:import-ppt'));
  });

  document.addEventListener('sp:drop-files', (e) => {
    if ((e as CustomEvent<{module: string}>).detail?.module !== 'pdf') return;
    importPdfPaths((e as CustomEvent<{paths: string[]}>).detail.paths || []);
  });

  document.addEventListener('sp:clear-list', () => {
    if (getActiveModule() !== 'pdf') return;
    const snap = docs.map((d) => ({ path: d.path, name: d.name }));
    if (!snap.length) return;
    pushUndo(`清空文档列表（${snap.length} 个）`, () => {
      for (const d of snap) registerStub(d.path, d.name);
      persistPaths();
      renderDocs();
      ensureVisibleDocSelected();
    });
    docs.forEach(destroyDoc);
    docs = [];
    pageCache.clear();
    currentDoc = -1;
    currentPage = -1;
    persistPaths();
    clearOutput();
    renderDocs();
    $('pdf-grid').innerHTML = '<div class="empty-tip big">导入 PDF 文件开始播放</div>';
    $('pdf-info').textContent = '';
  });

  // 启动只恢复路径，点开/节目单需要时再打开（避免全量渲缩略图卡住开场）
  const saved = lsGet(LS_KEY, []);
  if (Array.isArray(saved) && saved.length) {
    // 统一文稿库已同步显示名，旧库只恢复条目，避免覆盖后来改过的名字。
    docs = restoreDocuments(saved).map((d) => ({ ...d, pdfDoc: null, numPages: 0 }));
    persistPaths();
    renderDocs();
    // 启动不自动打开文档（避免启动即渲全页缩略图导致 OOM）；点左侧列表再加载
    if (docs.length) {
      const grid = $('pdf-grid');
      if (grid) {
        grid.innerHTML = '<div class="empty-tip big">点击左侧文档列表打开预览</div>';
      }
    }
  } else {
    renderDocs();
  }
}

function navigate(delta: number) {
  if (currentDoc < 0) return false;
  const start = currentPage < 0 ? (delta > 0 ? -1 : 0) : currentPage;
  showPage(start + delta);
  return true;
}

/** 键盘翻页 */
export function pdfNavigate(delta: number) {
  return navigate(delta);
}

/** Pad 触控导播台：当前 PDF 页数、页码、文档列表与已渲染缩略图 */
export function getPdfRemoteState() {
  const docList = docs.map((d, i) => ({ index: i, name: d.name || '未命名文档' }));
  if (currentDoc < 0 || !docs[currentDoc]) return { docIndex: -1, name: '', page: -1, total: 0, docs: docList, thumbs: [] };
  const d = docs[currentDoc];
  const total = d.numPages || 0;
  const thumbs = [];
  for (let i = 0; i < total; i++) {
    thumbs.push({ index: i, dataUrl: d.thumbs?.[i] || '' });
  }
  return { docIndex: currentDoc, path: d.path || '', name: d.name || '', page: currentPage, total, docs: docList, thumbs };
}

/** 供节目单 Pad 缩略图复用已渲染的 PDF 页缩略图 */
export function getPdfThumbDataUrl(path: string, pageIndex: number = 0) {
  const d = docs.find((x) => x.path === path);
  return d?.thumbs?.[pageIndex || 0] || '';
}

export function pdfSelectDoc(idx: number) {
  const i = Number(idx);
  if (!Number.isInteger(i) || i < 0 || i >= docs.length) return false;
  selectDoc(i);
  return true;
}

export function pdfJumpPage(idx: number) {
  if (currentDoc < 0) return false;
  showPage(Number(idx) || 0);
  return true;
}

/** 返回 PDF 页数（节目单按页展开用） */
export async function getPageCount(path: string) {
  const di = await openPdf(path);
  return docs[di].numPages;
}

export async function prepareShowPage(path: string, page: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (pageCache.has(pageCacheKey(path,page))) return;
  // 预读节目单独有的 PDF 时不调用 registerPdf，避免改变文稿库。
  await loading.get(path);
  const cached=docs.find(d=>d.path===path)?.pdfDoc;
  const pdfDoc=cached||await readPdf(path);
  try {
    signal.throwIfAborted();
    if (page<0 || page>=pdfDoc.numPages) throw new Error('无效页码');
    await renderPageDataUrl({name:fileName(path),path,pdfDoc,numPages:pdfDoc.numPages},page);
  } finally {
    if(!cached) await pdfDoc.destroy().catch(()=>{});
  }
}

// 预读和核对共用同一个解析结果；用户确认后才写入文稿库。
export async function pdfBookmarks(path:string) {
  const cached=docs.find(d=>d.path===path)?.pdfDoc;
  const pdf=cached||await readPdf(path);
  const result=new Map<number,string>();
  try {
    const stack=(await pdf.getOutline()||[]).slice().reverse();
    while(stack.length) {
      const mark=stack.pop()!;
      for(let i=mark.items.length-1;i>=0;i--) stack.push(mark.items[i]);
      const title=mark.title?.trim();
      if(!mark.dest || !title) continue;
      try {
        const dest=typeof mark.dest==='string'?await pdf.getDestination(mark.dest):mark.dest;
        const ref=dest?.[0];
        if(ref==null) continue;
        const page=typeof ref==='number'?ref:await pdf.getPageIndex(ref);
        if(Number.isInteger(page) && page>=0 && page<pdf.numPages && !result.has(page)) result.set(page,title);
      } catch { /* 跳过损坏或指向外部文件的书签 */ }
    }
    return result;
  } finally {
    if(!cached) await pdf.destroy().catch(()=>{});
  }
}

export async function pdfTitleCandidates(path:string) {
  const cached=docs.find(d=>d.path===path)?.pdfDoc;
  const pdf=cached||await readPdf(path);
  const result=new Map<number,string>();
  const counts=new Map<string,number>();
  try {
    for(let i=0;i<pdf.numPages;i++){
      try {
        const page=await pdf.getPage(i+1);
        const {items}=await page.getTextContent({includeMarkedContent:false});
        const lines:{title:string;y:number;size:number}[]=[];
        for(const item of items){
          const t=item.transform,text=item.str?.trim();
          if(!t||!text)continue;
          const size=Math.hypot(t[2],t[3]),last=lines.at(-1);
          if(last && Math.abs(last.y-t[5])<size*.25 && Math.abs(last.size-size)<size*.2)
            last.title+=item.str;
          else lines.push({title:text,y:t[5],size});
        }
        const best=lines.filter(l=>l.title.length<=48 && /[\p{L}]/u.test(l.title))
          .sort((a,b)=>b.size-a.size||b.y-a.y)[0];
        if(!best)continue;
        const title=best.title.trim();
        counts.set(title,(counts.get(title)||0)+1);
        result.set(i,title);
      }catch{/* 个别页面无文字层时继续 */}
    }
    for(const [i,title] of result)if(counts.get(title)!>1)result.delete(i);
    return result;
  } finally {
    if(!cached)await pdf.destroy().catch(()=>{});
  }
}

export async function preparePdfReplacement(path: string) {
  await loading.get(path);
  const cached = docs.find(doc => doc.path === path)?.pdfDoc;
  const pdf = cached || await readPdf(path);
  let owned = !cached;
  return {
    pages: pdf.numPages,
    labels: () => readPageLabels(pdf),
    async preview(box:HTMLElement,index:number,signal:AbortSignal) {
      if(index<0||index>=pdf.numPages||signal.aborted)return false;
      const canvas=await renderPdfCanvas(pdf,index,'thumb',signal);
      if(!canvas||signal.aborted)return false;
      box.replaceChildren(canvas);
      return true;
    },
    commit() {
      if (!owned || docs.some(doc => doc.path === path && doc.pdfDoc)) return;
      registerPdf(path, pdf);
      owned = false;
    },
    dispose() {
      if (owned) pdf.destroy().catch(() => {});
      owned = false;
    },
  };
}

async function readPageLabels(pdf: pdfjsLib.PdfDocument) {
  const labels: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    try {
      const page = await pdf.getPage(i);
      try {
        const content = await page.getTextContent({includeMarkedContent: false});
        labels.push(content.items.map(part => part.str || '').join(' '));
      } finally { releasePage(page); }
    } catch { labels.push(''); } // 单页文字层损坏时，其他页仍可参与对齐。
  }
  return labels;
}

export async function pdfPageLabels(path: string) {
  const candidate = await preparePdfReplacement(path);
  try { return await candidate.labels(); }
  finally { candidate.dispose(); }
}

/** 编辑时复用已打开的 PDF，避免另起 Worker 重新下载、解析整本。 */
export function getPdfPageText(path: string, pageIndex: number) {
  const d = docs.find((doc) => doc.path === path);
  return extractPdfPageText(path, pageIndex, d?.pdfDoc);
}

/** 文稿和节目单共用。取消只影响本次缩略图，不中断同页高清输出。 */
export async function renderPdfThumbnail(path: string, pageIndex: number = 0, signal?: AbortSignal, size: 'thumb' | 'card' = 'thumb') {
  const di = await openPdf(path);
  if (signal?.aborted) return null;
  const d = docs[di];
  if (!d?.pdfDoc || d.path !== path || pageIndex < 0 || pageIndex >= d.numPages) return null;
  return renderPdfCanvas(d.pdfDoc!, pageIndex, size, signal,path);
}

async function renderPdfCanvas(pdfDoc: pdfjsLib.PdfDocument, pageIndex: number, target: 'thumb' | 'card' | ReturnType<typeof outputTarget>, signal?: AbortSignal,path?:string) {
  const page = await pdfDoc.getPage(pageIndex + 1);
  let task: pdfjsLib.RenderTask | undefined;
  let canvas: HTMLCanvasElement | null = null;
  let returned = false;
  const cancel = () => task?.cancel();
  try {
    if (signal?.aborted) return null;
    const base = page.getViewport({ scale: 1 });
    let scale: number;
    if (typeof target === 'string') {
      scale = target === 'card' ? Math.min(640 / base.width, 640 / base.height)
        : Math.min(320 / base.width, 640 / base.height, 2.2);
    } else {
      const fit = target.fit === 'contain' ? Math.min : Math.max;
      // 以实际显示像素渲染，限制超宽、超长页面及 4K 以上设备的画布占用。
      scale = Math.min(fit(target.width / base.width, target.height / base.height),
        8192 / Math.max(base.width, base.height), Math.sqrt(3840 * 2160 / (base.width * base.height)));
    }
    const vp = page.getViewport({ scale });
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx=canvas.getContext('2d')!;
    const restore=path?await prepareCorrections(page,ctx,corrections(path,pageIndex)):undefined;
    try{
      if(signal?.aborted)return null;
      task = page.render({canvasContext:ctx,viewport:vp});
      signal?.addEventListener('abort', cancel, { once: true });
      await task.promise;
    }finally{restore?.();}
    if (signal?.aborted) return null;
    returned = true;
    return canvas;
  } finally {
    signal?.removeEventListener('abort', cancel);
    releasePage(page);
    if (!returned && canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export async function mountPdfPreview(container: HTMLElement, path: string, pageIndex: number = 0, signal?: AbortSignal) {
  if (!container) return false;
  const canvas = await renderPdfThumbnail(path, pageIndex, signal);
  if (!canvas || signal?.aborted) return false;
  const wrap = document.createElement('div');
  wrap.className = 'pg-page-stage';
  canvas.className = 'pg-thumb-canvas';
  wrap.appendChild(canvas);
  if (container.classList.contains('thumb-cell')) {
    // 不移除再插入按钮，避免加载完成时丢失键盘焦点。
    container.querySelector(':scope > .pg-page-stage')?.remove();
    container.prepend(wrap);
  } else {
    const keep = container.querySelectorAll('.pg-corner-num, .pg-corner-tag, .pg-hover-bar, .pg-remain, .pg-cue');
    container.replaceChildren(wrap, ...keep);
  }
  applyOverlayToContainer(wrap, path, pageIndex);
  return true;
}

/** 播放指定页（0-based）；节目单 stay 时不拉全本缩略图、不切 Tab */
export async function playPage(path: string, pageIndex = 0, opts: Playback = {}) {
  if (!opts.stay) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'pdf' }));
  }
  const di = await openPdf(path);
  // 旧文档可能比新文档晚打开，不能让它抢占 showSeq 和当前页。
  if (opts.outputSeq != null && opts.outputSeq !== currentOutputSeq()) {
    throw new Error('输出已被更新的节目取代');
  }
  const total = docs[di]?.numPages || 0;
  if (pageIndex < 0 || pageIndex >= total) throw new Error(`页码越界：${pageIndex + 1}`);
  if (opts.stay) {
    currentDoc = di;
    const ok = await showPage(pageIndex, { stay: true, outputSeq: opts.outputSeq });
    if (!ok) throw new Error(`PDF 第 ${pageIndex + 1} 页投屏失败`);
    return;
  }
  await selectDoc(di);
  const ok = await showPage(pageIndex, { outputSeq: opts.outputSeq });
  if (!ok) throw new Error(`PDF 第 ${pageIndex + 1} 页投屏失败`);
}

/** 节目单/外部调用；opts.stay=true 时不切换 Tab */
export async function playByPath(path: string, opts: Playback = {}) {
  const page = Number.isInteger(opts.page) ? opts.page : 0;
  try {
    await playPage(path, page, opts);
  } catch (err) {
    toast(`打开失败：${fileName(path)} — ${err}`, 6000);
    throw err;
  }
}
