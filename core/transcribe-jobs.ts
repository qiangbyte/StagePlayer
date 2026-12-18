import type {JobsHost, Transcript} from './transcribe-types.js';
// 转写任务：音频 / PDF / 文稿导入流水线（从 transcribe.js 拆出）

import { toast, invoke, lsSet, fileExt } from './util.js';
import { extractPdfText } from './pdf-text.js';
import { emitBus } from './sp-bus.js';

const LS_LANG = 'sp.transcribe.lang';

let h: JobsHost = {
  $: ((id: string) => document.getElementById(id)!) as import('./transcribe-types.js').Lookup,
  isPdfPath: () => false,
  isDocPath: () => false,
  getRunning: () => false,
  setRunning: () => {},
  getSummarizing: () => false,
  getQueuedPaths: () => [],
  setQueuedPaths: () => {},
  cur: () => null,
  newRecord: () => null,
  hasSummary: () => false,
  readEditorInto: () => {},
  persist: async () => {},
  recordSetText: () => {},
  setSummary: () => {},
  paintTabs: () => {},
  paintList: () => {},
  paintButtons: () => {},
  paintEditor: () => {},
  setProgress: () => {},
  getRecords: () => [],
  baseName: (p: string) => String(p || ''),
  fmtTs: (s: number) => String(s),
  fmtDur: (s: number) => String(s),
  fmtPage: (n: number) => String(n),
  getViewerOpen: () => false,
  refreshViewer: () => {},
  getTextMode: () => 'edit',
  renderReadView: () => {},
};

export function bindJobsHost(host: JobsHost) {
  h = { ...h, ...host };
}

function jobSetProgress(pct: number, text: string, state = '', wait = false) {
  h.setProgress(pct, text, state, wait);
  if (pct > 0 || text || state || wait) {
    emitBus('sp:transcribe-job-progress', { pct, text, state, wait });
  }
}

function jobFinished(detail: {recordId: string; path: string; status: string; batchProgress: string; kind: string}) {
  emitBus('sp:transcribe-job-finished', detail);
}

function cleanPath(p: string) {
  return String(p || '').trim().replace(/^["']+|["']+$/g, '');
}

export async function startTranscribe() {
  if (h.getRunning() || h.getSummarizing()) return;
  const queued = h.getQueuedPaths();
  if (queued.length) {
    const paths = [...queued];
    h.setQueuedPaths([]);
    const failed = [];
    for (let i = 0; i < paths.length; i++) {
      const r = h.newRecord(paths[i])!;
      h.$('tr-path').value = paths[i];
      const result = await transcribeOne(paths[i], r, `${i + 1}/${paths.length}`);
      if (result === 'cancelled') {
        h.setQueuedPaths(paths.slice(i + 1));
        const left = h.getQueuedPaths().length;
        if (left) toast(`已停止，剩余 ${left} 个文件未处理；点击「开始转写」可继续`);
        return;
      }
      if (result === 'failed') failed.push(h.baseName(paths[i]));
    }
    toast(failed.length
      ? `批量转写结束：成功 ${paths.length - failed.length} 个，失败 ${failed.length} 个（${failed.slice(0, 4).join('、')}${failed.length > 4 ? '…' : ''}；失败项已保留记录）`
      : `批量转写完成：${paths.length} 个文件`);
    return;
  }
  const path = cleanPath(h.$('tr-path').value);
  if (!path) return toast('先选择录音 / PDF / 文稿，或粘贴文件路径');
  h.$('tr-path').value = path;

  let r = h.cur();
  if (!r || h.$('tr-text').value.trim() || h.hasSummary(r)) {
    if (r) {
      h.readEditorInto(r);
      await h.persist();
    }
    r = h.newRecord(path)!;
  } else {
    r.path = path;
    if (!r.title || r.title === '新转写') r.title = h.baseName(path);
  }
  await transcribeOne(path, r);
}

export async function transcribeOne(path: string, r: Transcript, batchProgress = '') {
  if (h.isPdfPath(path)) return transcribePdfOne(path, r, batchProgress);
  if (h.isDocPath(path)) return transcribeDocOne(path, r, batchProgress);
  r.path = path;
  r.language = h.$('tr-lang').value || 'auto';
  lsSet(LS_LANG, r.language);
  h.$('tr-text').value = '';
  h.setSummary('');
  h.recordSetText(r, '');
  r.sums = [];
  r.active = 0;
  h.paintTabs();
  await h.persist();
  h.paintList();

  h.setRunning(true);
  h.paintButtons();
  jobSetProgress(0, batchProgress ? `批量转写 ${batchProgress}：准备中…` : '准备中…');
  let jobStatus = 'done';
  try {
    const res = await invoke('transcribe_file', { path, language: r.language });
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, h.$('tr-text').value.trim());
      rec.durationSec = res?.durationSec || 0;
      rec.updatedAt = Date.now();
    }
    await h.persist();
    if (!res?.paragraphs?.length) {
      if (!batchProgress) toast('没有识别到语音内容（可能是静音或语种不对）');
    } else if (!batchProgress) {
      toast(`转写完成：音频 ${h.fmtDur(res.durationSec)}，用时 ${h.fmtDur(res.elapsedSec)}`, 6000);
    }
    return 'done';
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, h.$('tr-text').value.trim());
      await h.persist();
    }
    if (msg !== '已取消') {
      if (!batchProgress) toast('转写失败：' + msg, 8000);
      jobStatus = 'failed';
      return jobStatus;
    }
    jobStatus = 'cancelled';
    return jobStatus;
  } finally {
    h.setRunning(false);
    h.paintButtons();
    h.paintList();
    jobFinished({ recordId: r.id, path, status: jobStatus, batchProgress, kind: 'audio' });
  }
}

async function transcribeDocOne(path: string, r: Transcript, batchProgress = '') {
  r.path = path;
  r.language = h.$('tr-lang').value || 'auto';
  lsSet(LS_LANG, r.language);
  h.$('tr-text').value = '';
  h.setSummary('');
  h.recordSetText(r, '');
  r.sums = [];
  r.active = 0;
  h.paintTabs();
  await h.persist();
  h.paintList();

  h.setRunning(true);
  h.paintButtons();
  const kindLabel = fileExt(path).toUpperCase() || '文稿';
  jobSetProgress(0, batchProgress ? `批量文稿 ${batchProgress}：正在读取…` : `正在读取 ${kindLabel}…`);
  const t0 = Date.now();
  let jobStatus = 'done';
  try {
    const res = await invoke('extract_doc_text', { path });
    const text = String(res?.text || '').trim();
    const title = String(res?.title || '').trim();
    h.$('tr-text').value = text;
    if (h.getViewerOpen()) h.refreshViewer('text');
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, text);
      if (title && (!rec.title || rec.title === '新转写' || rec.title === h.baseName(path))) {
        rec.title = title;
      }
      rec.durationSec = 0;
      rec.updatedAt = Date.now();
    }
    await h.persist();
    h.paintList();
    h.paintEditor();
    jobSetProgress(100, `已导入 ${kindLabel} · ${res?.chars || text.length} 字`, 'done');
    const elapsed = (Date.now() - t0) / 1000;
    if (!text) {
      if (!batchProgress) toast('没有抽出文字');
      jobStatus = 'failed';
      return jobStatus;
    }
    if (!batchProgress) {
      toast(`文稿导入完成：${title || h.baseName(path)}（${res?.chars || text.length} 字，用时 ${h.fmtDur(elapsed)}）`, 6000);
    }
    return 'done';
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, h.$('tr-text').value.trim());
      await h.persist();
    }
    if (!batchProgress) toast('文稿导入失败：' + msg, 8000);
    jobSetProgress(0, msg, 'error');
    jobStatus = 'failed';
    return jobStatus;
  } finally {
    h.setRunning(false);
    h.paintButtons();
    h.paintList();
    jobFinished({ recordId: r.id, path, status: jobStatus, batchProgress, kind: 'doc' });
  }
}

async function transcribePdfOne(path: string, r: Transcript, batchProgress = '') {
  r.path = path;
  r.language = h.$('tr-lang').value || 'auto';
  lsSet(LS_LANG, r.language);
  h.$('tr-text').value = '';
  h.setSummary('');
  h.recordSetText(r, '');
  r.sums = [];
  r.active = 0;
  h.paintTabs();
  await h.persist();
  h.paintList();

  h.setRunning(true);
  h.paintButtons();
  jobSetProgress(0, batchProgress ? `批量 PDF ${batchProgress}：准备中…` : '正在打开 PDF…');
  const t0 = Date.now();
  let jobStatus = 'done';
  try {
    const res = await extractPdfText(path, {
      onProgress: (p) => {
        if (!h.getRunning() || !p) return;
        if (p.phase === 'para' && p.text) {
          const ta = h.$('tr-text');
          ta.value += `[${h.fmtPage(p.start!)}] ${p.text}\n\n`;
          ta.scrollTop = ta.scrollHeight;
          if (h.getViewerOpen()) h.refreshViewer('text');
        }
        if (p.phase === 'para' || p.phase === 'progress' || p.phase === 'prepare' || p.phase === 'done') {
          jobSetProgress(
            p.percent || 0,
            p.message || (batchProgress ? `批量 PDF ${batchProgress}` : 'PDF 转文字中…'),
            p.phase === 'done' ? 'done' : undefined,
          );
        }
      },
    });
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, h.$('tr-text').value.trim());
      rec.durationSec = res?.pages || 0;
      rec.updatedAt = Date.now();
    }
    await h.persist();
    const elapsed = (Date.now() - t0) / 1000;
    if (!res?.paragraphs?.length) {
      if (!batchProgress) toast('没有抽出文字（可能是空页，或系统 OCR 语言包未安装）', 7000);
    } else if (!batchProgress) {
      toast(
        `PDF 完成：${res.pages} 页（文字层 ${res.textPages} / OCR ${res.ocrPages}），用时 ${h.fmtDur(elapsed)}`,
        7000,
      );
    }
    return 'done';
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      h.recordSetText(rec, h.$('tr-text').value.trim());
      await h.persist();
    }
    if (msg === '已取消' || (err as {code?: string})?.code === 'cancelled') {
      jobSetProgress(0, '已取消', 'error');
      jobStatus = 'cancelled';
      return jobStatus;
    }
    if (!batchProgress) toast('PDF 转文字失败：' + msg, 8000);
    jobStatus = 'failed';
    return jobStatus;
  } finally {
    h.setRunning(false);
    h.paintButtons();
    h.paintList();
    jobFinished({ recordId: r.id, path, status: jobStatus, batchProgress, kind: 'pdf' });
  }
}

export function onTranscribeEvent(p: import('./util.js').Incoming['sp-transcribe']) {
  if (!h.getRunning() || !p) return;
  switch (p.phase) {
    case 'para': {
      const ta = h.$('tr-text');
      ta.value += `[${h.fmtTs(p.start)}] ${p.text}\n\n`;
      ta.scrollTop = ta.scrollHeight;
      if (h.getTextMode() === 'read') h.renderReadView();
      if (h.getViewerOpen()) h.refreshViewer('text');
      if (typeof p.percent === 'number') jobSetProgress(p.percent, `转写中… ${Math.round(p.percent)}%`);
      break;
    }
    case 'prepare':
    case 'download':
    case 'progress':
      jobSetProgress(p.percent || 0, p.message || '');
      break;
    case 'done':
      jobSetProgress(100, p.message || '完成', 'done');
      break;
    case 'error':
      jobSetProgress(0, p.message || '失败', 'error');
      break;
    case 'cancelled':
      jobSetProgress(0, '已取消', 'error');
      break;
    default:
      break;
  }
}
