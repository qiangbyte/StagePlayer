import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'renderItems' | 'save' | 'updateNowBar' | 'revealProgramItem'>;
interface Controls {
  'pg-add-blank': HTMLButtonElement;
  'pg-add-songset': HTMLButtonElement;
  'pg-lobby-toggle': HTMLButtonElement;
  'pg-blank-kind': HTMLSelectElement;
  'pg-blank-accent': HTMLInputElement;
  'pg-blank-title': HTMLInputElement;
  'pg-blank-sub': HTMLInputElement;
  'pg-blank-body': HTMLTextAreaElement;
  'pg-blank-preset': HTMLSelectElement;
  'pg-blank-bgimg': HTMLInputElement;
  'pg-blank-bgimg-pick': HTMLButtonElement;
  'pg-blank-bgimg-clear': HTMLButtonElement;
  'pg-blank-cancel': HTMLButtonElement;
  'pg-blank-add': HTMLButtonElement;
  'pg-songset-title': HTMLInputElement;
  'pg-songset-sub': HTMLInputElement;
  'pg-songset-lyrics': HTMLTextAreaElement;
  'pg-songset-accent': HTMLInputElement;
  'pg-songset-preset': HTMLSelectElement;
  'pg-songset-bgimg': HTMLInputElement;
  'pg-songset-bgimg-pick': HTMLButtonElement;
  'pg-songset-bgimg-clear': HTMLButtonElement;
  'pg-songset-cancel': HTMLButtonElement;
  'pg-songset-add': HTMLButtonElement;
}
// 节目单 · 空白歌曲页 / 整首歌词组 添加面板

import { pickFiles, fileName, toast, IMAGE_EXT } from './util.js';
import { createBlankItem, buildSongBlankSet } from './blank-page.js';

const $ = <K extends string>(id: K) => document.getElementById(id) as
  K extends keyof Controls ? Controls[K] : HTMLElement;

// 由 program.js 注入的宿主回调（避免与 program.js 循环引用）
let curEvent: Bindings['curEvent'],
  renderItems: Bindings['renderItems'],
  save: Bindings['save'],
  updateNowBar: Bindings['updateNowBar'],
  revealProgramItem: Bindings['revealProgramItem'];

export function bindBlankHost(h: Bindings) {
  ({ curEvent, renderItems, save, updateNowBar, revealProgramItem } = h);
}

export function hideBlankPanels() {
  $('pg-blank-panel')?.classList.add('hidden');
  $('pg-songset-panel')?.classList.add('hidden');
  $('pg-bible-panel')?.classList.add('hidden');
  $('pg-add-blank')?.classList.remove('active');
  $('pg-add-songset')?.classList.remove('active');
  $('pg-add-bible')?.classList.remove('active');
}

export function hideLobbyPanel() {
  $('pg-lobby-panel')?.classList.add('hidden');
  $('pg-lobby-toggle')?.classList.remove('active');
}

function syncBlankKindFields() {
  const kind = $('pg-blank-kind')?.value || 'title';
  const isLyric = kind === 'lyric';
  $('pg-blank-sub-wrap')?.classList.toggle('hidden', isLyric);
  $('pg-blank-body-wrap')?.classList.toggle('hidden', !isLyric);
}

function readBlankForm() {
  return {
    blankKind: $('pg-blank-kind')?.value === 'lyric' ? 'lyric' : 'title',
    title: ($('pg-blank-title')?.value || '').trim(),
    subtitle: ($('pg-blank-sub')?.value || '').trim(),
    body: ($('pg-blank-body')?.value || '').trim(),
    accent: $('pg-blank-accent')?.value || '#e8c56a',
    bgPreset: $('pg-blank-preset')?.value || 'auto',
    bgImage: $('pg-blank-bgimg')?.dataset.path || '',
  };
}

function addBlankFromForm() {
  const ev = curEvent();
  if (!ev) return;
  const f = readBlankForm();
  if (!f.title) {
    $('pg-blank-title')?.focus();
    toast('请填写主标题 / 歌名');
    return;
  }
  if (f.blankKind === 'lyric' && !f.body) {
    $('pg-blank-body')?.focus();
    toast('请填写这一段歌词正文');
    return;
  }
  const item = createBlankItem(f);
  ev.items.push(item);
  save();
  renderItems();
  updateNowBar();
  hideBlankPanels();
  revealProgramItem(item.id);
  toast(`已加入空白页：${item.name}`);
}

function addSongSetFromForm() {
  const ev = curEvent();
  if (!ev) return;
  const title = ($('pg-songset-title')?.value || '').trim();
  if (!title) {
    $('pg-songset-title')?.focus();
    toast('请填写歌名');
    return;
  }
  const items = buildSongBlankSet({
    title,
    subtitle: ($('pg-songset-sub')?.value || '').trim(),
    lyrics: $('pg-songset-lyrics')?.value || '',
    accent: $('pg-songset-accent')?.value || '#e8c56a',
    bgPreset: $('pg-songset-preset')?.value || 'auto',
    bgImage: $('pg-songset-bgimg')?.dataset.path || '',
  });
  if (items.length <= 1) {
    toast('未检测到歌词段落（请用空行分段）；已加入歌名片');
  }
  ev.items.push(...items);
  save();
  renderItems();
  updateNowBar();
  toast(`已加入 ${items.length} 页（歌名片 + 歌词）`);
  hideBlankPanels();
  if (items.length) revealProgramItem(items[0].id);
}

async function pickBlankBg(inputId: string) {
  const files = await pickFiles([{ name: '图片', extensions: IMAGE_EXT }], '选择空白页背景图');
  if (!files.length) return;
  const el = ($(inputId) as HTMLInputElement);
  if (!el) return;
  el.dataset.path = files[0];
  el.value = fileName(files[0]);
}

function clearBlankBg(inputId: string) {
  const el = ($(inputId) as HTMLInputElement);
  if (!el) return;
  el.dataset.path = '';
  el.value = '';
}

export function initBlankPanels() {
  for (const kind of ['blank', 'songset']) {
    $(`pg-${kind}-panel`)?.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        hideBlankPanels();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!e.repeat) $(`pg-${kind}-add`)?.click();
      }
    });
  }
  $('pg-add-blank')?.addEventListener('click', () => {
    const panel = $('pg-blank-panel');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    hideLobbyPanel();
    hideBlankPanels();
    panel.classList.toggle('hidden', !show);
    $('pg-add-blank')?.classList.toggle('active', show);
    if (show) {
      syncBlankKindFields();
      $('pg-blank-title')?.select();
    }
  });
  $('pg-add-songset')?.addEventListener('click', () => {
    const panel = $('pg-songset-panel');
    if (!panel) return;
    const show = panel.classList.contains('hidden');
    hideLobbyPanel();
    hideBlankPanels();
    panel.classList.toggle('hidden', !show);
    $('pg-add-songset')?.classList.toggle('active', show);
    if (show) $('pg-songset-title')?.select();
  });
  $('pg-blank-kind')?.addEventListener('change', syncBlankKindFields);
  $('pg-blank-cancel')?.addEventListener('click', () => {
    $('pg-blank-panel')?.classList.add('hidden');
    $('pg-add-blank')?.classList.remove('active');
  });
  $('pg-blank-add')?.addEventListener('click', () => addBlankFromForm());
  $('pg-blank-bgimg-pick')?.addEventListener('click', () => pickBlankBg('pg-blank-bgimg'));
  $('pg-blank-bgimg-clear')?.addEventListener('click', () => clearBlankBg('pg-blank-bgimg'));
  $('pg-songset-cancel')?.addEventListener('click', () => {
    $('pg-songset-panel')?.classList.add('hidden');
    $('pg-add-songset')?.classList.remove('active');
  });
  $('pg-songset-add')?.addEventListener('click', () => addSongSetFromForm());
  $('pg-songset-bgimg-pick')?.addEventListener('click', () => pickBlankBg('pg-songset-bgimg'));
  $('pg-songset-bgimg-clear')?.addEventListener('click', () => clearBlankBg('pg-songset-bgimg'));
  syncBlankKindFields();
}
