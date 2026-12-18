interface Transcript {
  id: string; title: string; path: string; preview?: string; updatedAt: number;
  durationSec?: number; sums: {text: string}[];
}
interface ListHost {
  $(id: 'tr-search'): HTMLInputElement | null;
  $(id: 'tr-list'): HTMLElement | null;
  records: Transcript[];
  curId: string | null;
  searchHits?: Set<string> | null;
  esc: typeof import('./util.js').esc;
  dateStr(time: number): string;
  fmtDur(seconds: number): string;
  hasSummary(record: Transcript): boolean;
}
interface SummaryHost {
  $(id: 'tr-summary'): HTMLTextAreaElement;
  $(id: string): HTMLElement;
  renderMarkdown(text: string): string;
  summarizing(): boolean;
  getViewerOpen(): boolean;
  refreshViewer(key: string): void;
  getActiveSumKey(): string;
}
// 转写页列表与总结视图：DOM 渲染独立于记录存储和 AI 流程。
export function paintTranscribeList(host: ListHost) {
  const { $, records, curId, searchHits, esc, dateStr, fmtDur, hasSummary } = host;

  const box = $('tr-list');
  if (!box) return;
  const q = ($('tr-search')?.value || '').trim().toLowerCase();
  const list = records.filter((r) => {
    if (!q) return true;
    // 标题/路径/预览即时命中；全文命中来自后端扫描（searchHits 异步补齐）
    if (`${r.title} ${r.path} ${r.preview}`.toLowerCase().includes(q)) return true;
    if (r.sums.some((s) => s.text.toLowerCase().includes(q))) return true;
    return searchHits?.has(r.id) || false;
  });
  if (!list.length) {
    box.innerHTML = '<div class="empty-tip">还没有转写记录<br/><span style="font-size:12px;opacity:.75">选一个录音文件，点「开始转写」</span></div>';
    return;
  }
  box.innerHTML = list
    .map((r) => {
      const sub = [dateStr(r.updatedAt), r.durationSec ? fmtDur(r.durationSec) : '', hasSummary(r) ? (r.sums.length > 1 ? `${r.sums.length} 份总结` : '已总结') : '']
        .filter(Boolean)
        .join(' · ');
      return `<div class="file-item talk-item ${r.id === curId ? 'active' : ''}" data-id="${esc(r.id)}">
        <div class="talk-item-title">${esc(r.title || '（未命名）')}</div>
        <div class="talk-item-sub">${esc(sub)}</div>
        ${r.preview ? `<div class="talk-item-preview">${esc(r.preview)}</div>` : ''}
      </div>`;
    })
    .join('');
}

export function createTranscribeSummaryUi(host: SummaryHost) {
  let sumRaf = 0;
  const { $, renderMarkdown, summarizing, getViewerOpen, refreshViewer, getActiveSumKey } = host;
  const setSummary = (v: string) => {
    $('tr-summary').value = v || '';
    renderSummary();
  };
  const appendSummary = (s: string) => {
    const ta = $('tr-summary');
    ta.value += s;
    ta.scrollTop = ta.scrollHeight;
    scheduleRenderSummary();
  };
  const scheduleRenderSummary = () => {
    if (sumRaf) return;
    sumRaf = requestAnimationFrame(() => { sumRaf = 0; renderSummary(); });
  };
  const renderSummary = () => {
    const src = $('tr-summary').value;
    const view = $('tr-summary-view');
    const stick = view.scrollHeight - view.scrollTop - view.clientHeight < 80;
    view.innerHTML = src.trim() ? renderMarkdown(src) : '<div class="tr-md-empty">转写完成后点「AI 总结」，结果会按格式逐步显示在这里。</div>';
    if (summarizing() && stick) view.scrollTop = view.scrollHeight;
    if (getViewerOpen()) refreshViewer(getActiveSumKey());
  };
  const applySummaryMode = (summaryMode: 'source' | 'view') => {
    const source = summaryMode === 'source';
    $('tr-summary').classList.toggle('hidden', !source);
    $('tr-summary-view').classList.toggle('hidden', source);
    $('tr-sum-mode').textContent = source ? '预览格式' : '编辑源码';
    if (!source) renderSummary();
  };
  return { setSummary, appendSummary, scheduleRenderSummary, renderSummary, applySummaryMode };
}
