import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'types' | 'selecting'> & {syncSelectionUi(): void; reveal(row: HTMLElement): void};
import { partLabel } from './service-plan.js';
import { previewProgram, syncStandby } from './program-standby.js';

const $ = <K extends string>(id: K) => document.getElementById(id) as
  K extends 'pg-search' ? HTMLInputElement : K extends 'pg-filter-preview' | 'pg-filter-locate' ? HTMLButtonElement : HTMLElement;
let host: Bindings;
const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');

function matches(item: Item | undefined, q: string, ev?: Show) {
  if (!item) return false;
  return [item.name, item.title, item.chapterTitle, item.note, item.type, host.types[item.type!]?.label,
    partLabel(item.servicePart, ev?.service?.kind, ev?.service?.parts), item.responseTitle, item.responseGroup ? '回应诗歌' : '',
    item.sectionLabel, item.type === 'bible' ? '经文' : '', item.ref, item.subtitle,
    item.text, item.body, item.path?.split(/[\\/]/).pop()]
    .some(field => field && normalize(field).includes(q));
}

let filterEventId: string | null | undefined = null;
let lastQuery = '';
let searchResults: HTMLElement[] = [];
let searchCursor = -1;

function currentResult() {
  return searchResults[Math.max(0, searchCursor)];
}

function paintResult() {
  const row = currentResult();
  row?.classList.add('search-current');
  const name = row?.querySelector<HTMLElement>('.pg-name')?.textContent || '';
  $('pg-filter-count').textContent = row
    ? `${Math.max(0, searchCursor) + 1} / ${searchResults.length} · ${name}` : '没有匹配的节目';
  $('pg-filter-preview').disabled = $('pg-filter-locate').disabled = !row;
  $('pg-filter-hint').textContent = row ? '↑↓ 选择 · Enter 定位 · Alt+Enter 预选' : '试试歌词、环节或 #序号';
}

export function bindProgramSearch(options: Bindings) {
  host = options;
  applyProgramFilter();
  const input = $('pg-search');
  function choose(preview: boolean) {
    const row = currentResult();
    if (!row || (preview && host.selecting())) return;
    input.blur();
    clearProgramFilter();
    if (preview) previewProgram(row.dataset.id);
    else host.reveal(row);
  }
  $('pg-filter-preview').addEventListener('click', () => choose(true));
  $('pg-filter-locate').addEventListener('click', () => choose(false));
  input.addEventListener('input', () => {
    applyProgramFilter();
    $('pg-items').scrollTop = 0;
  });
  $('pg-filter-clear').addEventListener('click', () => clearProgramFilter());
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (!['Escape', 'Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') {
      clearProgramFilter();
      input.blur();
      return;
    }
    if (!searchResults.length) return;
    if (e.key === 'Enter') {
      if (!e.repeat && !e.ctrlKey && !e.metaKey) choose(e.altKey);
      return;
    }
    currentResult().classList.remove('search-current');
    const n = searchResults.length;
    searchCursor = e.key === 'ArrowDown' ? (searchCursor + 1) % n
      : (searchCursor <= 0 ? n - 1 : searchCursor - 1);
    paintResult();
    currentResult().scrollIntoView({ block: 'nearest' });
  });
}

export function clearProgramFilter() {
  const input = $('pg-search');
  if (!input?.value) return false;
  input.value = '';
  applyProgramFilter();
  return true;
}

/** 筛选不改动节目顺序、当前播放或缩略图缓存。 */
export function applyProgramFilter() {
  const box = $('pg-items');
  const input = $('pg-search');
  if (!host) return;
  const ev = host.curEvent();
  if (!box || !input) return;
  const items = ev?.items || [];
  if (filterEventId !== ev?.id || !items.length) input.value = '';
  filterEventId = ev?.id;
  const q = normalize(input.value);
  const number = /^#\d+$/.test(q) ? Number(q.slice(1)) : null;
  // 走台状态刷新会重绘列表，保留同一次搜索中已经用方向键选中的条目。
  const selected = q && q === lastQuery && searchResults[searchCursor]?.dataset.id;
  lastQuery = q;
  currentResult()?.classList.remove('search-current');
  searchResults = [];
  box.querySelectorAll<HTMLElement>(':scope > .pg-item').forEach((row, index) => {
    const it = items[index];
    const hit = !q || (number !== null ? index + 1 === number : matches(it, q, ev));
    row.classList.toggle('pg-filtered-out', !hit);
    if (q && hit) searchResults.push(row);
  });
  $('pg-filter-state').classList.toggle('hidden', !q);
  searchCursor = selected ? searchResults.findIndex(row => row.dataset.id === selected) : -1;
  if (q) paintResult();
  if (host.selecting()) host.syncSelectionUi();
  syncStandby();
}
