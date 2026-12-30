import { getActiveModule } from './workspace.js';
import { emitBus } from './sp-bus.js';
import type { Progress } from './import-progress.js';
type Playback = { stay?: boolean; outputSeq?: number; page?: number };
import type { Slide, Presentation } from './render.js';
interface Entry { name: string; path: string; doc: Presentation | null; numPages?: number }

// PPT 播放模块：解析 pptx → 幻灯片网格 → 输出同步

import { pickFiles, esc, fileName, fileExt, invoke, listen, lsGet, lsSet, toast } from './util.js';
import { pushToOutput, clearOutput, isOutputFrozen, claimOutputSeq, currentOutputSeq } from './output-main.js';
import { renderSlide, makeSlideCanvas } from './slide-render.js';
import { liveOutputSize } from './screen-runtime.js';
import {
  renderDirList, filterByFolder, folderTitle,
  assignPath, assignToSelectedFolder, folderOfPath, listFolders, getSelectedFolder, FOLDER_UNCAT,
  getDisplayName, promptRenameMedia, setDisplayName, restoreDocuments, bindViewZoom,
  uncatLabelOf, promptAddFolder, promptRenameFolder, promptRemoveFolder, buildMoveFolderMenuItems,
} from './media-library.js';
import { pushUndo } from './undo.js';
import { showCtxMenu } from './ctx-menu.js';
import { uiConfirm } from './ui-dialog.js';
import { requestAddToProgram } from './program-bridge.js';
import { ensureLocalMedia, ensureLocalMediaMany } from './media-vault.js';
import { runImport, documentPhase } from './import-progress.js';
import { applyOverlayToContainer, applySlideOverride, slideToPageText, mediaPageKey } from './page-overrides.js';
import { observeDocumentThumbs } from './document-thumbs.js';
import { openPageEditor } from './page-edit.js';
import {
  getPageCount as pdfGetPageCount,
  preparePdfReplacement,
  getPdfPageText,
  mountPdfPreview,
  playPage as pdfPlayPage,
} from './pdf.js';

const LS_KEY = 'sp.ppt.paths';
const isPdf = (d: Entry | string) => fileExt(typeof d === 'string' ? d : d?.path) === 'pdf';
const docPageCount = (d: Entry) => (isPdf(d) ? (Number(d?.numPages) || 0) : (d?.doc?.slides?.length || 0));

let docs: Entry[] = [];          // [{ name, path, doc|null }] doc 惰性解析
let currentDoc = -1;
let currentSlide = -1;
let selectDocToken = 0;
let pendingGoto = 0;
/** path → 正在解析的 Promise，节目单并发取缩略图时只解析一次 */
const parsing = new Map<string, Promise<Presentation>>();
const preparing = new WeakMap<Presentation, Promise<void>>();
const pageSignals = new WeakMap<Presentation, EventTarget>();
const rasterWidths = new WeakMap<Presentation, number>();

function displayWidth(doc: Presentation, [width, height]: [number, number]) {
  return Math.max(1920, Math.min(3840, width, Math.round(height * (doc.slide_width / doc.slide_height || 16 / 9))));
}

// 连接更大的投影屏后后台更新原稿图，生成期间继续使用已有画面。
function upgradeRasters(path: string, doc: Presentation) {
  const size = liveOutputSize();
  const width = displayWidth(doc, size);
  if (preparing.has(doc) || width <= (rasterWidths.get(doc) ?? 1920)) return;
  rasterWidths.set(doc, width);
  preparing.set(doc, prepareRasters(path, doc, size));
}

function waitForRaster(doc:Presentation,index:number) {
  const pending=preparing.get(doc);
  const signal=pageSignals.get(doc);
  if (!pending || !signal || !doc.slides[index] || doc.slides[index].raster) return;
  return new Promise<void>(resolve=>{
    signal.addEventListener(String(index),()=>resolve(),{once:true});
    pending.then(resolve,resolve);
  });
}

function updatePageInfo(doc:Presentation,i:number) {
  const info=$('ppt-info');
  if(!info)return;
  const total=doc.slides.length;
  const ready=doc.slides.filter(s=>s.raster).length;
  const prefix=i>=0?`${i+1} / ${total}`:`共 ${total} 页`;
  info.textContent=prefix+(preparing.has(doc)
    ? ` · 原稿 ${ready}/${total} · ${ready?'已生成页可投屏':'可先编排'}`
    : ready<total?' · 含近似还原页':'');
}

const $ = (id: string) => document.getElementById(id)!;

function parseOnce(path: string) {
  let p = parsing.get(path);
  if (!p) {
    const outputSize = liveOutputSize();
    p = invoke('parse_pptx', { path, phase: 'preview', outputSize }).then(doc => {
      // 预热和缩略图也走这里。空结果不能进入缓存，否则重新播放时总是“页码越界”。
      if (!Array.isArray(doc?.slides) || !doc.slides.length) {
        throw new Error('未读取到幻灯片，请检查文稿后重试');
      }
      rasterWidths.set(doc, displayWidth(doc, outputSize));
      if (doc.slides.every(s => s.raster)) parsing.delete(path);
      else preparing.set(doc, prepareRasters(path, doc, outputSize));
      return doc;
    }).catch(err => { parsing.delete(path); throw err; });
    parsing.set(path, p);
  }
  return p;
}

/** 解析结果立即用于编排，原稿导出期间同一路径的请求共享该文稿。 */
async function prepareRasters(path: string, doc: Presentation, outputSize: [number, number]) {
  let ready = false;
  const signal=new EventTarget();
  pageSignals.set(doc,signal);
  let unlisten:(()=>void)|undefined;
  try {
    unlisten=await listen('ppt:page-ready',({payload:[source,index,file]})=>{
      if(source!==path || !doc.slides[index] || !file || !preparing.has(doc))return;
      doc.slides[index].raster=file;
      signal.dispatchEvent(new Event(String(index)));
      if(docs[currentDoc]?.doc!==doc)return;
      updatePageInfo(doc,currentSlide);
      if(gridPath!==path)return;
      const cell=$('ppt-grid')?.children[index];
      cell?.classList.add('ppt-ready');
      const canvas=cell?.querySelector<HTMLElement>(':scope > .slide-canvas');
      if(canvas){
        renderSlide(canvas,applySlideOverride(doc.slides[index],path,index));
      }
    }).catch(()=>undefined);
    const full = await invoke('parse_pptx', { path, phase: 'rasters', outputSize });
    if (full.slides.length === doc.slides.length && full.slides.every(s => s.raster)) {
      doc.slides.forEach((slide, i) => { slide.raster = full.slides[i].raster; });
      ready = true;
    }
  } catch (err) {
    console.warn('原稿导出失败', err);
  } finally {
    unlisten?.();
    pageSignals.delete(doc);
    preparing.delete(doc);
    parsing.delete(path);
  }
  // 仅刷新缩略图，不抢占当前输出，也不切回已移除或替换的文稿。
  if (docs[currentDoc]?.doc === doc) {
    const grid = $('ppt-grid');
    const top = grid.scrollTop;
    renderGrid();
    grid.scrollTop = top;
    if (ready && wantRasterTips()) toast(`已按原稿样式加载全部 ${doc.slides.length} 页`, 4000);
  }
  if (ready) emitBus('sp:ppt-rasters-ready', path);
  else if (doc.slides.every(s => s.raster)) toast('高清导出失败，继续使用已有原稿画面', 5000);
  else toast(`「${fileName(path)}」未能导出原稿画面，当前为近似还原，请在投屏前核对`, 8000);
}

function docItems() {
  return docs.map((d, index) => ({ path: d.path, name: d.name, index }));
}

function visibleDocs() {
  return filterByFolder('ppt', docItems());
}

function ratio() {
  if (currentDoc < 0) return 16 / 9;
  const d = docs[currentDoc].doc;
  if (!d) return 16 / 9;
  return d.slide_width / d.slide_height || 16 / 9;
}

function ensureVisibleDocSelected() {
  const vis = visibleDocs();
  if (!vis.length) {
    if (currentDoc >= 0) {
      currentDoc = -1;
      currentSlide = -1;
      renderGrid();
    }
    return;
  }
  const still = currentDoc >= 0 && vis.some((d) => d.path === docs[currentDoc]?.path);
  if (still) return;
  const i = vis[0].index;
  if (i >= 0) selectDoc(i).catch(() => {});
}

function renderDocs() {
  renderDirList($('ppt-dirs'), 'ppt', docItems(), () => {
    renderDocs();
    ensureVisibleDocSelected();
  });
  const title = $('ppt-folder-title');
  if (title) title.textContent = folderTitle('ppt');

  const sel = $('ppt-doc-select');
  const vis = visibleDocs();
  const countEl = $('ppt-docs-count');
  if (countEl) countEl.textContent = String(vis.length);

  if (sel) {
    sel.innerHTML = vis.length
      ? vis.map((d) => {
        const i = d.index;
        const cnt = docPageCount(docs[i]);
        const pages = cnt ? `${cnt}页` : '待加载';
        const tag = isPdf(docs[i]) ? '[PDF] ' : '';
        return `<option value="${i}" ${i === currentDoc ? 'selected' : ''}>${tag}${esc(d.name)} · ${pages}</option>`;
      }).join('')
      : '<option value="">此目录暂无文稿</option>';
  }

  const move = $('ppt-move-folder');
  if (move) {
    move.innerHTML = `<option value="">移入目录…</option>`
      + `<option value="${FOLDER_UNCAT}">${esc(uncatLabelOf('ppt'))}</option>`
      + listFolders('ppt').map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
  }

  // 左侧列出当前目录下的文稿（数量与角标一致）
  const docList = $('ppt-docs');
  if (docList) {
    docList.innerHTML = vis.length
      ? vis.map((d) => {
        const i = d.index;
        const doc = docs[i];
        const cnt = docPageCount(doc);
        const pages = cnt ? `${cnt}页` : '待加载';
        const pdfDoc = isPdf(doc);
        return `
      <div class="file-item ${i === currentDoc ? 'active' : ''}" data-i="${i}" title="${esc(d.path)}">
        <span class="fi-icon">${pdfDoc ? 'PDF' : 'P'}</span>
        <span class="fi-name">${esc(d.name)}</span>
        <span class="fi-badge">${pages}</span>
        <button type="button" class="fi-del" data-act="del" title="从列表移除（不删除电脑上的文件）">✕</button>
      </div>`;
      }).join('')
      : `<div class="empty-tip">此目录暂无文稿<br/>
          <button type="button" class="mini-btn primary" id="ppt-empty-import-dir" style="margin-top:10px">导入文稿</button>
        </div>`;
    docList.querySelector('#ppt-empty-import-dir')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('sp:import-ppt'));
    });
  }
}

let stopThumbs: (() => void) | null | undefined;
let gridPath: string | undefined;
let activeCell: Element | null;

function renderGrid(error = false) {
  const grid = $('ppt-grid');
  const info = $('ppt-info');
  if (!grid) return;
  stopThumbs?.();
  stopThumbs = null;
  activeCell = null;
  const cur = docs[currentDoc];
  if (gridPath !== cur?.path) grid.scrollTop = 0;
  gridPath = cur?.path;
  grid.replaceChildren();
  if (info) info.textContent = '';
  if (!cur) {
    grid.innerHTML = `<div class="empty-tip library-start">
      <svg class="ui-icon" aria-hidden="true"><use href="#ic-document"/></svg>
      <strong>添加演示文稿</strong><p>拖入 PPTX 或 PDF 文件，点击缩略图即可投屏</p>
      <button type="button" class="mini-btn primary" id="ppt-empty-import">导入文稿</button>
    </div>`;
    grid.querySelector('#ppt-empty-import')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('sp:import-ppt'));
    });
    return;
  }
  const total = docPageCount(cur);
  if (error || !total) {
    grid.innerHTML = error
      ? '<div class="empty-tip big">无法打开文稿，点击左侧文稿可重试</div>'
      : '<div class="empty-tip big">正在加载文稿…</div>';
    return;
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < total; i++) {
    const cell = document.createElement('div');
    cell.className = 'thumb-cell';
    if(cur.doc && preparing.has(cur.doc) && cur.doc.slides[i]?.raster)cell.classList.add('ppt-ready');
    (cell.dataset as {i?: string | number}).i = i;
    cell.title = '单击投屏 · 双击编辑本页文字';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'thumb-edit-btn';
    editBtn.textContent = '✎';
    editBtn.title = '编辑本页文字';
    const num = document.createElement('div');
    num.className = 'thumb-num';
    (num as {textContent: string | number | null}).textContent = i + 1;
    cell.append(editBtn, num);
    fragment.appendChild(cell);
  }
  grid.appendChild(fragment);
  highlightSlide(currentSlide);
  const pdf = isPdf(cur);
  const r = ratio();
  stopThumbs = observeDocumentThumbs(grid, (cell, i, signal) => {
    if (pdf) return mountPdfPreview(cell, cur.path, i, signal);
    const canvas = makeSlideCanvas(r);
    renderSlide(canvas, applySlideOverride(cur.doc!.slides[i], cur.path, i));
    cell.prepend(canvas);
  });
}

/** 文稿加载过程提示：默认关闭（缩略图本身已能看出进度）；失败仍会提示 */
function wantRasterTips() {
  return !!lsGet('sp.ppt.rasterTips', false);
}

async function ensureDocLoaded(i: number, token = selectDocToken) {
  if (i < 0 || i >= docs.length) return -1;
  const path = docs[i].path;
  if (isPdf(docs[i])) {
    if (docs[i].numPages! > 0) return i;
    const numPages = await pdfGetPageCount(path);
    const j = docs.findIndex((d) => d.path === path);
    if (j < 0) return -1;
    docs[j] = { name: docs[j].name || defaultDocName(path), path, doc: null, numPages };
    if (token === selectDocToken && wantRasterTips()) toast(`已加载 PDF 共 ${numPages} 页`, 3000);
    return j;
  }
  if (docs[i].doc) {
    upgradeRasters(path, docs[i].doc!);
    return i;
  }
  const doc = await parseOnce(path);
  const j = docs.findIndex((d) => d.path === path);
  if (j < 0) return -1;
  docs[j] = { name: docs[j].name || defaultDocName(path), path, doc };
  return j;
}

async function selectDoc(i: number) {
  if (i < 0 || i >= docs.length) return;
  const token = ++selectDocToken;
  const targetPath = docs[i].path;
  currentDoc = i;
  currentSlide = -1;
  renderDocs();
  // 解析期间先撤掉上一份的可点击页面，避免误投旧内容。
  if (!docPageCount(docs[i])) renderGrid();
  try {
    await ensureDocLoaded(i, token);
  } catch (err) {
    if (token !== selectDocToken || docs[currentDoc]?.path !== targetPath) return;
    toast(`解析失败：${fileName(targetPath)} — ${err}`, 6000);
    renderGrid(true);
    return false;
  }
  if (token !== selectDocToken) return;
  const idx = docs.findIndex((d) => d.path === targetPath);
  if (idx < 0 || docs[currentDoc]?.path !== targetPath) return;
  currentDoc = idx;
  renderDocs();
  renderGrid(!docPageCount(docs[idx]));
}

/** 只改选中态，不重建整页缩略图网格 */
function highlightSlide(i: number) {
  const grid = $('ppt-grid');
  const info = $('ppt-info');
  if (!grid || gridPath !== docs[currentDoc]?.path) return false;
  const next = i >= 0 ? grid.children[i] : null;
  if (i >= 0 && !next?.classList.contains('thumb-cell')) return false;
  activeCell?.classList.remove('active');
  activeCell = next;
  activeCell?.classList.add('active');
  activeCell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (info && currentDoc >= 0 && docPageCount(docs[currentDoc]) > 0) {
    const total = docPageCount(docs[currentDoc]);
    info.textContent = i >= 0 ? `${i + 1} / ${total}` : `共 ${total} 页`;
    const doc = docs[currentDoc].doc;
    if (doc) updatePageInfo(doc,i);
  }
  return true;
}

let lastFrozenPageToastAt = 0;
function tipFrozenPageFlip() {
  if (!isOutputFrozen()) return;
  if (Date.now() - lastFrozenPageToastAt < 8000) return;
  lastFrozenPageToastAt = Date.now();
  toast('画面仍冻结 · 翻页只改主控 · 解冻后观众才跟', 3200);
}

function goto(i: number, opts: Playback = {}) {
  if (currentDoc < 0 || !Number.isInteger(i)) return false;
  const cur = docs[currentDoc];
  if (isPdf(cur)) {
    const total = Number(cur.numPages) || 0;
    if (i < 0 || i >= total) return false;
    currentSlide = i;
    if (!highlightSlide(i)) renderGrid();
    const outputSeq = opts.outputSeq ?? claimOutputSeq();
    pdfPlayPage(cur.path, i, { stay: true, outputSeq }).catch(() => {
      if (outputSeq === currentOutputSeq() && docs[currentDoc] === cur) {
        toast(`PDF 第 ${i + 1} 页投屏失败，请重试`, 5000);
      }
    });
    return true;
  }
  const doc = cur.doc;
  if (!doc) return false;
  upgradeRasters(cur.path, doc);
  const slides = doc.slides;
  if (i < 0 || i >= slides.length) return false;
  if (preparing.has(doc) && !slides[i].raster) {
    const wait = waitForRaster(doc, i);
    if (!wait) {
      toast('本页原稿生成中，请先选择已就绪的页面', 3000);
      return false;
    }
    // 翻页和点页与节目单一样：本页原稿到了再投，后一次选择覆盖前一次。
    const token = ++pendingGoto;
    const outputSeq = opts.outputSeq ?? claimOutputSeq();
    toast('正在生成原稿画面，完成后播放所选页…', 4000);
    void wait.then(() => {
      if (token !== pendingGoto || docs[currentDoc] !== cur) return;
      goto(i, { ...opts, outputSeq });
    });
    return true;
  }
  pendingGoto += 1;
  currentSlide = i;
  if (!highlightSlide(i)) renderGrid();
  const path = docs[currentDoc]?.path || '';
  const slide = applySlideOverride(slides[i], path, i);
  const ok = pushToOutput(
    { kind: 'ppt', slide, index: i, total: slides.length, path, page: i },
    opts.outputSeq ?? claimOutputSeq(),
  );
  if (ok !== false) tipFrozenPageFlip();
  return ok !== false;
}

/** 从列表移除一个文稿（不删除电脑上的文件） */
function removeDoc(i: number) {
  const d = docs[i];
  if (!d) return;
  docs.splice(i, 1);
  if (i === currentDoc) {
    currentDoc = -1;
    currentSlide = -1;
  } else if (i < currentDoc) {
    currentDoc -= 1;
  }
  persistPaths();
  renderDocs();
  renderGrid();
  if (currentDoc < 0) ensureVisibleDocSelected();
  pushUndo(`移除「${d.name}」`, () => {
    if (docs.some((x) => x.path === d.path)) return; // 已重新导入
    const at = Math.min(i, docs.length);
    docs.splice(at, 0, d);
    if (currentDoc >= at) currentDoc += 1;
    persistPaths();
    renderDocs();
  });
}

function persistPaths() {
  return lsSet(LS_KEY, docs.map((d) => ({ path: d.path, name: d.name })));
}

function defaultDocName(path: string) {
  return getDisplayName(path, fileName(path).replace(/\.(pptx|pdf)$/i, ''));
}

function cleanDocBaseName(pathOrName: string) {
  const base = fileName(String(pathOrName || '')).replace(/\.(pptx|pdf)$/i, '');
  return base.replace(/^[0-9a-f]{12,20}_/i, '').trim().toLowerCase();
}

/** 覆盖替换已有 PPT/PDF 文稿，并同步更新所有引用该文件的节目单 */
async function replaceDocByPath(oldPath: string, pickedSource: string | null = null, { alreadyLocal = false, progress }: {alreadyLocal?: boolean; progress?: Progress} = {}) {
  if (!oldPath) return false;
  let source = pickedSource;
  if (!source) {
    const picked = await pickFiles(
      [{ name: 'PPT / PDF 演示文稿', extensions: ['pptx', 'pdf'] }],
      '选择新 PPT / PDF 覆盖替换旧文件',
    );
    if (!picked?.length) return false;
    source = picked[0];
  }
  const ext = fileExt(source);
  if (ext !== 'pptx' && ext !== 'pdf') {
    toast('仅支持使用 .pptx 或 .pdf 文件覆盖替换');
    return false;
  }
  const newType = ext === 'pdf' ? 'pdf' : 'ppt';
  const replace = (p: Progress) => replaceLocalDoc(oldPath,source,newType,alreadyLocal,p);
  return progress ? replace(progress) : runImport('正在替换文稿',[source],replace);
}

async function replaceLocalDoc(oldPath: string, source: string, newType: 'pdf' | 'ppt', alreadyLocal: boolean, progress: Progress) {
  let newPath = source;
  if (!alreadyLocal) {
    try {
      newPath = await ensureLocalMedia(source, newType);
    } catch (err) {
      toast(`复制新文件失败：${(err as Error)?.message || err}`, 6000);
      return false;
    }
  }

  if (newPath === oldPath) {
    toast('新文件与当前文件内容完全一致，无需替换');
    return false;
  }

  // 核对前不改变文稿库。
  progress.stage(documentPhase(newType), source);
  let parsedDoc:Presentation|null = null;
  let candidate;
  let newPages = 0;
  try {
    if (newType === 'pdf') {
      candidate = await preparePdfReplacement(newPath);
      newPages = candidate.pages;
    } else {
      parsedDoc = await parseOnce(newPath);
      newPages = parsedDoc?.slides?.length || 0;
    }
  } catch (err) {
    toast(`解析新文件失败：${(err as Error)?.message || err}`, 6000);
    return false;
  }
  if (!newPages) {
    candidate?.dispose();
    toast('新文件没有可显示的页面，已取消替换');
    return false;
  }

  let plan;
  try {
    const slides = parsedDoc?.slides;
    const review: import('./program-document-review.js').ReviewRequest = {
      oldPath, newPath, newType, newPages, progress,
      labels: slides ? async () => slides.map(slideToPageText) : candidate?.labels,
      preview: candidate?.preview || ((box,index)=>mountSlidePreview(box,newPath,index,parsedDoc)),
    };
    document.dispatchEvent(new CustomEvent('sp:review-media-doc', {detail: review}));
    plan = await review.review;
    if (plan === null) return false;
    if (!plan) {
      toast('节目单尚未就绪，未替换文稿');
      return false;
    }
    candidate?.commit();
  } finally { candidate?.dispose(); }
  const idx = docs.findIndex((d) => d.path === oldPath);
  let refreshIndex=-1;
  const oldFolder = folderOfPath('ppt', oldPath);
  const nextName = fileName(source).replace(/\.(pptx|pdf)$/i, '').replace(/^[0-9a-f]{12,24}_/i, '')
    || defaultDocName(source)
    || defaultDocName(oldPath);

  if (oldFolder) assignPath('ppt', newPath, oldFolder);
  if (nextName) setDisplayName(newPath, nextName);

  if (idx >= 0) {
    docs[idx] = {
      name: nextName,
      path: newPath,
      doc: newType === 'ppt' ? parsedDoc : null,
      numPages: newType === 'pdf' ? newPages : undefined,
    };
    // 若新路径此前已存在另一条记录，移除重复项避免文稿库出现两份
    for (let k = docs.length - 1; k >= 0; k--) {
      if (k !== idx && docs[k].path === newPath) docs.splice(k, 1);
    }
    persistPaths();
    renderDocs();
    const nextIdx = docs.findIndex((d) => d.path === newPath);
    if (currentDoc === idx && nextIdx >= 0) {
      currentSlide = -1;
      refreshIndex=nextIdx;
    }
  }

  // 通知节目单模块同步原地更新所有场次中的该文件
  const detail = {
    oldPath,
    newPath,
    newType,
    newPages,
    newName: nextName,
    plan,
    updatedEvents: 0,
    updatedBlocks: 0,
    shortened: false,
  };
  document.dispatchEvent(new CustomEvent('sp:replace-media-doc', { detail }));
  if(refreshIndex>=0) await selectDoc(refreshIndex).catch(()=>toast('文稿已替换，请重新打开预览'));
  const evTip = detail.updatedEvents > 0
    ? `，已同步更新 ${detail.updatedEvents} 个节目单，可在「演出管理 → 历史版本」恢复`
    : '';
  const pageTip = detail.shortened ? '，页数减少，请核对穿插位置' : '';
  toast(`已覆盖替换「${nextName}」（共 ${newPages} 页）${evTip}${pageTip}`, 5000);
  return true;
}

async function renameCurrentDoc() {
  if (currentDoc < 0) return toast('请先选择文稿');
  const d = docs[currentDoc];
  const n = await promptRenameMedia(d.path, d.name);
  if (n == null) return;
  if (n === false) return toast('名称不能为空');
  d.name = n;
  persistPaths();
  renderDocs();
  toast('已重命名');
}

async function editCurrentPage() {
  if (currentDoc < 0) return toast('请先选择文稿');
  const path = docs[currentDoc].path;
  const page = currentSlide >= 0 ? currentSlide : 0;
  let idx;
  try { idx = await ensureDocLoaded(currentDoc); } catch (err) {
    return toast(`无法编辑：${err}`, 5000);
  }
  if (idx < 0 || docs[currentDoc]?.path !== path) return;
  const d = docs[idx];
  if (page >= docPageCount(d)) return toast('请先点选一页');
  const pdf = isPdf(d);
  await openPageEditor({
    kind: pdf ? 'pdf' : 'ppt',
    path,
    page,
    loadText: () => pdf ? getPdfPageText(path, page) : slideToPageText(d.doc!.slides[page]),
  });
}


// 节目单的页数、缩略图和走台只借用解析结果，不能把已移除文稿重新写进库。
const programDocs = new Map<string, Presentation>();
async function readPresentation(path: string) {
  const cached = docs.find(d => d.path === path)?.doc || programDocs.get(path);
  if (cached) {
    upgradeRasters(path, cached);
    return cached;
  }
  const doc = await parseOnce(path);
  const entry = docs.find(d => d.path === path);
  if (entry) entry.doc = doc;
  else {
    programDocs.set(path, doc);
    if (programDocs.size > 6) programDocs.delete(programDocs.keys().next().value!);
  }
  return doc;
}

/** 仅登记路径，不立刻解析（启动恢复用） */
function registerStub(path: string, name?: string) {
  const existing = docs.findIndex((d) => d.path === path);
  if (existing >= 0) {
    if (name) docs[existing].name = name;
    return existing;
  }
  docs.push({ name: name || defaultDocName(path), path, doc: null });
  return docs.length - 1;
}

export function initPpt() {
  const grid = $('ppt-grid');
  const docList = $('ppt-docs');
  const btnPrev = $('ppt-prev');
  const btnNext = $('ppt-next');

  btnPrev.addEventListener('click', () => goto(currentSlide < 0 ? 0 : currentSlide - 1));
  btnNext.addEventListener('click', () => goto(currentSlide < 0 ? 0 : currentSlide + 1));

  docList?.addEventListener('click', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.file-item');
    if (item && (e.target as Element).closest<HTMLElement>('[data-act="del"]')) return removeDoc(+item.dataset.i!);
    if (item) selectDoc(+item.dataset.i!).catch(() => {});
  });
  docList?.addEventListener('contextmenu', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.file-item');
    if (!item) return;
    const i = +item.dataset.i!;
    const d = docs[i];
    if (!d?.path) return;
    showCtxMenu(e, [
      { label: '加入节目单（按页展开）', action: () => requestAddToProgram([d.path], isPdf(d) ? 'pdf' : 'ppt') },
      { label: '替换文件（同步更新节目单）…', action: () => replaceDocByPath(d.path) },
      { sep: true },
      ...buildMoveFolderMenuItems('ppt', d.path, () => renderDocs()),
      { sep: true },
      { label: '从列表移除', danger: true, action: () => removeDoc(i) },
    ]);
  });
  $('ppt-doc-select')?.addEventListener('change', (e) => {
    const i = +(e.target as HTMLSelectElement).value;
    if (Number.isFinite(i) && i >= 0) selectDoc(i).catch(() => {});
  });
  $('ppt-dir-add')?.addEventListener('click', () => {
    promptAddFolder('ppt', { defaultName: '敬拜 PPT', onDone: () => renderDocs() });
  });
  $('ppt-dir-rename')?.addEventListener('click', () => {
    promptRenameFolder('ppt', getSelectedFolder('ppt'), { onDone: () => renderDocs() });
  });
  $('ppt-dir-del')?.addEventListener('click', () => {
    promptRemoveFolder('ppt', getSelectedFolder('ppt'), { onDone: () => renderDocs() });
  });
  $('ppt-move-folder')?.addEventListener('change', (e) => {
    const fid = (e.target as HTMLSelectElement).value;
    if (!fid || currentDoc < 0) { (e.target as HTMLSelectElement).value = ''; return; }
    assignPath('ppt', docs[currentDoc].path, fid === FOLDER_UNCAT ? null : fid);
    (e.target as HTMLSelectElement).value = '';
    renderDocs();
    toast('已移动到目录');
  });
  $('ppt-rename-doc')?.addEventListener('click', () => renameCurrentDoc());
  $('ppt-edit-page')?.addEventListener('click', () => editCurrentPage());
  bindViewZoom('ppt', { def: 180 });

  grid.addEventListener('click', (e) => {
    const editBtn = (e.target as Element).closest<HTMLElement>('.thumb-edit-btn');
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell) return;
    if (editBtn) {
      e.stopPropagation();
      const i = +cell.dataset.i!;
      // goto 在原稿未到时会先返回 true，此时 currentSlide 仍是上一页。
      if (goto(i) && currentSlide === i) editCurrentPage();
      return;
    }
    goto(+cell.dataset.i!);
  });
  grid.addEventListener('dblclick', (e) => {
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell) return;
    e.preventDefault();
    const i = +cell.dataset.i!;
    if (goto(i) && currentSlide === i) editCurrentPage();
  });
  grid.addEventListener('contextmenu', (e) => {
    const cell = (e.target as Element).closest<HTMLElement>('.thumb-cell');
    if (!cell || currentDoc < 0) return;
    const i = +cell.dataset.i!;
    showCtxMenu(e, [
      { label: '编辑本页文字', action: () => { if (goto(i) && currentSlide === i) editCurrentPage(); } },
      { label: '播放本页', action: () => goto(i) },
    ]);
  });

  document.addEventListener('sp:page-override-changed', (e) => {
    const d = docs[currentDoc];
    if (!d || gridPath !== d.path) return;
    const key = (e as CustomEvent<{key: string}>).detail?.key;
    const page = Number(key?.split('#').pop());
    if (!Number.isInteger(page) || key !== mediaPageKey(d.path, page)) return;
    // 未挂载的页在滚入时读取最新叠字，无需重建网格或重绘 PDF。
    const stage = grid.children[page]?.querySelector<HTMLElement>('.slide-canvas, .pg-page-stage');
    if (stage) applyOverlayToContainer(stage, d.path, page);
    if (getActiveModule() === 'ppt' && currentSlide === page) goto(page);
  });

  document.addEventListener('sp:module-change', (e) => {
    if (e.detail !== 'ppt' || currentDoc < 0 || currentSlide < 0) return;
    renderDocs();
    if (!highlightSlide(currentSlide)) renderGrid();
  });

  async function importPptPaths(paths: string[]) {
    const raw = (paths || []).filter((p) => {
      const ext = fileExt(p);
      return ext === 'pptx' || ext === 'pdf';
    });
    const skipped = (paths || []).length - raw.length;
    if (!raw.length) {
      toast(skipped ? '当前是 PPT 页，支持拖入 .pptx 或 .pdf（旧版 .ppt 请先另存为 pptx）' : '没有可导入的 PPT / PDF');
      return 0;
    }
    return runImport('正在导入文稿',raw,p => importDocuments(raw,skipped,p));
  }

  async function importDocuments(raw: string[], skipped: number, progress: Progress) {
    const files = await ensureLocalMediaMany(raw, 'ppt', {progress});
    if (!files.length) return 0;
    const openImported = (index: number) => {
      const path = docs[index].path;
      progress.stage(documentPhase(fileExt(path) === 'pdf' ? 'pdf' : 'ppt'),path);
      return selectDoc(index);
    };
    let added = 0;
    let replaced = 0;
    let moved = 0;
    for (const f of new Set(files)) {
      if (docs.some((d) => d.path === f)) {
        if (assignToSelectedFolder('ppt', f)) moved++;
        continue;
      }
      const base = cleanDocBaseName(f);
      const sameNameDoc = base
        ? docs.find((d) => fileExt(d.path) === fileExt(f) &&
            (cleanDocBaseName(d.path) === base || cleanDocBaseName(d.name) === base))
        : null;
      if (sameNameDoc) {
        const ok = await progress.ask(() => uiConfirm(
          `文稿库中已有同名文件「${sameNameDoc.name || fileName(sameNameDoc.path)}」。\n是否直接覆盖替换旧文件，并同步更新所有已加入的节目单？\n（选「保留两份」会单独导入，原节目单不变）`,
          { title: '检测到同名文稿', okText: '覆盖替换', cancelText: '保留两份' },
        ));
        if (ok) {
          const done = await replaceDocByPath(sameNameDoc.path, f, { alreadyLocal: true, progress });
          if (done) { replaced++; continue; }
        }
      }
      programDocs.delete(f);
      registerStub(f);
      assignToSelectedFolder('ppt', f);
      added++;
    }
    persistPaths();
    renderDocs();
    if (!added && !replaced) {
      const index = docs.findIndex(d => d.path === files[0]);
      if (index >= 0) {
        if (currentDoc !== index || !docPageCount(docs[index])) {
          if (await openImported(index) === false) return 0;
        }
        $('ppt-docs')?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
      }
    } else if (added > 0 && (currentDoc < 0 || added === 1)) {
      if (await openImported(docs.length - 1) === false) return 0;
    } else if (currentDoc < 0 && docs.length) {
      const grid = $('ppt-grid');
      if (grid) grid.innerHTML = '<div class="empty-tip big">点击左侧文稿列表打开预览</div>';
    }
    if (added > 0 || !replaced) {
      const tip = added ? `已添加 ${added} 个到 PPT 库（支持 PPT / PDF，已存应用目录）` : (moved ? '已归入当前目录并定位文稿' : '已定位到文稿库中的原文件');
      toast(skipped ? `${tip}（跳过 ${skipped} 个不支持格式）` : tip);
    }
    return added + replaced + moved;
  }

  document.addEventListener('sp:request-replace-doc', (e) => {
    const oldPath = (e as CustomEvent<{oldPath: string}>).detail?.oldPath;
    if (oldPath) replaceDocByPath(oldPath);
  });

  document.addEventListener('sp:import-ppt', async () => {
    const files = await pickFiles([{ name: 'PPT / PDF 演示文稿', extensions: ['pptx', 'pdf'] }], '导入 PPT / PDF');
    if (!files.length) return;
    await importPptPaths(files);
  });

  document.addEventListener('sp:drop-files', (e) => {
    if ((e as CustomEvent<{module: string}>).detail?.module !== 'ppt') return;
    importPptPaths((e as CustomEvent<{paths: string[]}>).detail.paths || []);
  });

  document.addEventListener('sp:clear-list', () => {
    if (getActiveModule() !== 'ppt') return;
    const snap = docs.slice();
    if (!snap.length) return;
    pushUndo(`清空文稿列表（${snap.length} 个）`, () => {
      for (const d of snap) if (!docs.some((x) => x.path === d.path)) docs.push(d);
      persistPaths();
      renderDocs();
      ensureVisibleDocSelected();
    });
    docs = [];
    currentDoc = -1;
    currentSlide = -1;
    persistPaths();
    clearOutput();
    renderDocs();
    renderGrid();
  });

  // 启动恢复 PPT 路径列表，同时无缝并入旧 PDF 库里已导入的文稿（零丢失）
  const saved = lsGet(LS_KEY, []);
  // 旧 PDF 模块读取节目单时仍会写入路径。只在首次升级合并，避免删除后重启又恢复。
  const migrationKey = 'sp.ppt.mergedLegacyPdf';
  const migrated = lsGet(migrationKey, false);
  const legacyPdf = migrated ? [] : lsGet('sp.pdf.paths', []);
  const merged = [...(Array.isArray(saved) ? saved : []), ...(Array.isArray(legacyPdf) ? legacyPdf : [])];
  if (!merged.length && !migrated) lsSet(migrationKey, true);
  if (merged.length) {
    docs = restoreDocuments(merged, { syncLabels: true }).map((d) => ({ ...d, doc: null }));
    if (persistPaths() && !migrated) lsSet(migrationKey, true);
    renderDocs();
    // 启动不自动 parse 第一份（避免启动峰值内存）；点左侧文稿再加载
    if (docs.length) {
      renderGrid();
      const grid = $('ppt-grid');
      if (grid && currentDoc < 0) {
        grid.innerHTML = '<div class="empty-tip big">点击左侧文稿列表打开预览</div>';
      }
      toast(`已恢复 ${docs.length} 份文稿（点左侧打开）`);
    } else {
      renderGrid();
    }
  } else {
    renderDocs();
    renderGrid();
  }
}

/** 键盘翻页（main.js 调用），返回是否消费了按键 */
export function pptNavigate(delta: number) {
  if (currentDoc < 0) return false;
  const start = currentSlide < 0 ? (delta > 0 ? -1 : 0) : currentSlide;
  return goto(start + delta);
}

function slidePreviewText(s: Slide) {
  for (const tb of s?.text_boxes || []) {
    for (const l of tb.lines || []) {
      const t = String(l.text || '').trim();
      if (t) return t.slice(0, 60);
    }
  }
  return '';
}

/** Pad 触控导播台：当前 PPT 页数、页码、文稿列表与每页位图路径 */
export function getPptRemoteState() {
  const docList = docs.map((d, i) => ({ index: i, name: d.name || '未命名文稿' }));
  if (currentDoc < 0 || !docs[currentDoc]) return { docIndex: -1, name: '', page: -1, total: 0, docs: docList, slides: [] };
  const d = docs[currentDoc];
  const slides = isPdf(d) ? Array.from({ length: docPageCount(d) }, (_, index) => ({
    index, raster: '', text: `第 ${index + 1} 页`,
  })) : (d.doc?.slides || []).map((s, i) => ({
    index: i,
    raster: s?.raster || '',
    text: slidePreviewText(s),
  }));
  return { docIndex: currentDoc, name: d.name || '', page: currentSlide, total: slides.length, docs: docList, slides };
}

/** 供节目单 Pad 缩略图复用已解析的 PPT 页位图 */
export function getPptSlideRaster(path: string, pageIndex: number = 0) {
  const d = docs.find((x) => x.path === path);
  const s = d?.doc?.slides?.[pageIndex || 0];
  return s ? { raster: s.raster || '', text: slidePreviewText(s) } : null;
}

/** 本页全部可编辑文字（多行） */
export function getPptSlideText(path: string, pageIndex: number = 0) {
  const d = docs.find((x) => x.path === path);
  const s = d?.doc?.slides?.[pageIndex || 0];
  return s ? slideToPageText(s) : '';
}

export function pptSelectDoc(idx: number) {
  const i = Number(idx);
  if (!Number.isInteger(i) || i < 0 || i >= docs.length) return false;
  selectDoc(i);
  return true;
}

export function pptJumpPage(idx: number) {
  if (currentDoc < 0) return false;
  return goto(Number(idx) || 0);
}

/** 返回幻灯片页数（节目单按页展开用） */
export async function prepareShowSlide(path:string,page:number,signal?:AbortSignal) {
  const doc=await readPresentation(path);
  if (!doc.slides[page]) throw Error('页码越界');
  signal?.throwIfAborted();
  const pending=waitForRaster(doc,page);
  if(pending && signal){
    await new Promise<void>((resolve,reject)=>{
      const stop=()=>reject(signal.reason);
      signal.addEventListener('abort',stop,{once:true});
      pending.then(()=>{signal.removeEventListener('abort',stop);resolve();});
    });
  } else await pending;
  return !!doc.slides[page].raster;
}

export async function getPageCount(path: string) {
  return (await readPresentation(path)).slides.length;
}

export async function pptPageLabels(path: string) {
  return (await readPresentation(path)).slides.map(slideToPageText);
}

/** 把某一页缩略图画进容器（节目单小图/大图）——与输出预览同一套 HTML 幻灯片 */
export async function mountSlidePreview(container: HTMLElement, path: string, pageIndex: number = 0, source?:Presentation|null) {
  if (!container) return false;
  const doc = source || await readPresentation(path);
  const slide = doc.slides[pageIndex];
  if (!slide) return false;
  const r = doc.slide_width / doc.slide_height || 16 / 9;
  // 保留角标/悬停条（节目单缩略图）
  const keep = [...container.querySelectorAll('.pg-corner-num, .pg-corner-tag, .pg-hover-bar, .pg-remain, .pg-cue')];
  container.innerHTML = '';
  const canvas = makeSlideCanvas(r);
  if (container.classList.contains('pg-thumb')) {
    // 节目单缩略图：铺满 16:9 卡片（与右侧预览观感一致）
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.aspectRatio = 'auto';
  } else {
    canvas.style.width = '100%';
    canvas.style.height = 'auto';
  }
  renderSlide(canvas, applySlideOverride(slide, path, pageIndex));
  container.appendChild(canvas);
  for (const node of keep) container.appendChild(node);
  return true;
}

/** 播放指定页（0-based）；opts.stay 时跳过 Tab 切换与整表网格重建 */
export async function playPage(path: string, pageIndex = 0, opts: Playback = {}) {
  const outputSeq = opts.outputSeq ?? claimOutputSeq();
  if (!opts.stay) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'ppt' }));
  }
  const doc = await readPresentation(path);
  const pending = waitForRaster(doc,pageIndex);
  if (pending) {
    toast('正在生成原稿画面，完成后播放所选页…', 4000);
    await pending;
  }
  let di = docs.findIndex(d => d.path === path);
  if (outputSeq !== currentOutputSeq()) {
    throw new Error('输出已被更新的节目取代');
  }
  const slides = doc.slides;
  if (pageIndex < 0 || pageIndex >= slides.length) {
    throw new Error(`页码越界：${pageIndex + 1}`);
  }
  if (opts.stay) {
    if (di >= 0) { currentDoc = di; currentSlide = pageIndex; }
    const pathNow = docs[di]?.path || path;
    const ok = pushToOutput(
      {
        kind: 'ppt',
        slide: applySlideOverride(slides[pageIndex], pathNow, pageIndex),
        index: pageIndex,
        total: slides.length,
        path: pathNow,
        page: pageIndex,
      },
      outputSeq,
    );
    if (ok === false) throw new Error('输出已被更新的节目取代');
    if (di >= 0 && getActiveModule() === 'ppt') {
      renderDocs();
      if (!highlightSlide(pageIndex)) renderGrid();
    }
    return;
  }
  if (di < 0) {
    di = registerStub(path);
    docs[di].doc = doc;
    persistPaths();
    renderDocs();
  }
  await selectDoc(di);
  if (outputSeq !== currentOutputSeq() || !goto(pageIndex, {...opts, outputSeq})) throw new Error(`页码越界或输出未采纳：${pageIndex + 1}`);
}

/** 节目单/外部调用；opts.stay=true 时不切换 Tab */
export async function playByPath(path: string, opts: Playback = {}) {
  const page = Number.isInteger(opts.page) ? opts.page : 0;
  try {
    await playPage(path, page, opts);
  } catch (err) {
    toast(`解析失败：${fileName(path)} — ${err}`, 6000);
    throw err;
  }
}
