type MediaKind = 'audio' | 'video' | 'ppt' | 'pdf';
interface MediaItem {path: string}
interface Folder {id: string; name: string; order?: number}
export interface Library {
  folders: Folder[];
  assign: Record<string, string>;
  selected: string;
  uncatLabel?: string;
}
// 媒体库目录：音频/视频/PPT/PDF 共用「左目录 · 中列表」

import { lsGet, lsGetCached, lsSet, esc, fileName, toast } from './util.js';
import { showCtxMenu } from './ctx-menu.js';
import { uiConfirm, uiPrompt } from './ui-dialog.js';
import { requestAddToProgram } from './program-bridge.js';

const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const ALL = '__all__';
const UNCAT = '__uncat__';
const LABELS_KEY = 'sp.media.labels';
const NOTES_KEY = 'sp.media.notes';

export { ALL as FOLDER_ALL, UNCAT as FOLDER_UNCAT };

/** 显示名（不改磁盘）；优先自定义标签 */
export function getDisplayName(path: string, fallback = '') {
  if (!path) return fallback || '';
  const labels = lsGetCached(LABELS_KEY, {}) as Record<string, string> || {};
  const n = labels[path];
  if (n != null && String(n).trim()) return String(n).trim();
  if (fallback) return fallback;
  return fileName(path).replace(/\.[^.]+$/, '');
}

export function setDisplayName(path: string, name: string) {
  if (!path) return false;
  const labels = { ...(lsGet(LABELS_KEY, {}) as Record<string, string> || {}) };
  const n = String(name || '').trim();
  if (!n) delete labels[path];
  else labels[path] = n;
  return lsSet(LABELS_KEY, labels);
}

/** 启动时按路径去重，兼容旧版字符串列表。统一文稿库在旧 PDF 库之前，重名时优先。 */
export function restoreDocuments(entries: (string | {path: string; name?: string})[], { syncLabels = false } = {}) {
  const labels = lsGet(LABELS_KEY, {}) as Record<string, string> || {};
  const seen = new Set<string>();
  const documents = [];
  let changed = false;
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry?.path;
    if (typeof path !== 'string' || !path || seen.has(path)) continue;
    seen.add(path);
    const savedName = String((entry as {name?: string})?.name || '').trim();
    const label = String(labels[path] || '').trim();
    const name = savedName || label || fileName(path).replace(/\.(pptx|pdf)$/i, '');
    documents.push({ path, name });
    if (syncLabels && savedName && savedName !== label) {
      labels[path] = savedName;
      changed = true;
    }
  }
  if (changed) lsSet(LABELS_KEY, labels);
  return documents;
}

/** 媒体备注（音频/视频开播提示等）。用缓存读：renderList 每卡都会查一次 */
export function getMediaNote(path: string) {
  if (!path) return '';
  const notes = lsGetCached(NOTES_KEY, {}) as Record<string, string> || {};
  const n = notes[path];
  return n != null ? String(n) : '';
}

export function setMediaNote(path: string, note: string) {
  if (!path) return false;
  const notes = { ...(lsGet(NOTES_KEY, {}) as Record<string, string> || {}) };
  const n = String(note || '').trim();
  if (!n) delete notes[path];
  else notes[path] = n;
  return lsSet(NOTES_KEY, notes);
}

/** @returns {Promise<string|null|false>} 新名 / 取消 / 空名 */
export async function promptRenameMedia(path: string, currentName: string) {
  const cur = currentName || getDisplayName(path);
  const name = await uiPrompt('重命名（仅改显示名，不改磁盘文件）', cur, { title: '重命名' });
  if (name == null) return null;
  const n = String(name).trim();
  if (!n) return false;
  setDisplayName(path, n);
  return n;
}

function sizeKey(kind: MediaKind | "videoCard") {
  return `sp.ui.${kind}Size`;
}

/** PPT/PDF 缩略图列宽、视频预览高度 */
export function getViewSize(kind: MediaKind | "videoCard", def = 180) {
  return Math.min(420, Math.max(120, Number(lsGet(sizeKey(kind), def)) || def));
}

export function applyViewSize(kind: MediaKind | "videoCard", n: number) {
  const size = n ?? getViewSize(kind);
  if (kind === 'ppt') {
    document.getElementById('ppt-grid')?.style.setProperty('--slide-thumb-min', `${size}px`);
  } else if (kind === 'pdf') {
    document.getElementById('pdf-grid')?.style.setProperty('--slide-thumb-min', `${size}px`);
  } else if (kind === 'video') {
    document.querySelector<HTMLElement>('#panel-video .video-wrap')?.style.setProperty('--video-preview-h', `${size}px`);
  } else if (kind === 'videoCard') {
    document.getElementById('video-song-list')?.style.setProperty('--audio-card-w', `${size}px`);
  } else if (kind === 'audio') {
    document.getElementById('audio-song-list')?.style.setProperty('--audio-card-w', `${size}px`);
  }
  const idBase = kind === 'videoCard' ? 'video-card' : kind;
  const val = document.getElementById(`${idBase}-zoom-val`);
  if (val) val.textContent = String(size);
  const range = document.getElementById(`${idBase}-zoom`) as HTMLInputElement | null;
  if (range && +range.value !== size) range.value = String(size);
  return size;
}

export function setViewSize(kind: MediaKind | "videoCard", v: number, def = 180) {
  const n = Math.min(420, Math.max(120, Number(v) || def));
  lsSet(sizeKey(kind), n);
  applyViewSize(kind, n);
  return n;
}

/** 绑定大小滑条；onChange 在松手/停顿后触发（便于 PDF 重渲） */
export function bindViewZoom(kind: MediaKind | "videoCard", { def = 180, onChange }: {def?: number; onChange?(size: number): void} = {}) {
  const idBase = kind === 'videoCard' ? 'video-card' : kind;
  const range = document.getElementById(`${idBase}-zoom`) as HTMLInputElement | null;
  applyViewSize(kind, getViewSize(kind, def));
  if (!range) return;
  range.min = '120';
  range.max = '420';
  range.value = String(getViewSize(kind, def));
  let t = 0;
  range.addEventListener('input', () => {
    applyViewSize(kind, +range.value);
    clearTimeout(t);
    t = setTimeout(() => {
      const n = setViewSize(kind, +range.value, def);
      onChange?.(n);
    }, 140);
  });
}

function keyOf(kind: MediaKind) {
  return `sp.lib.${kind}`;
}

/** sp.lib.<kind> 进程内缓存：renderDirList / countInFolder 一帧内会触发十几次
 *  load，原来每次都全量 JSON.parse；写路径经 save/saveLib 刷新，外部直写须走 saveLib */
const libCache = new Map<MediaKind, Library | null>(); // kind → lsGet 解析结果

function load(kind: MediaKind): Library {
  let raw = libCache.get(kind);
  if (raw === undefined) {
    raw = lsGet(keyOf(kind), null) as Library | null;
    libCache.set(kind, raw);
  }
  if (raw && Array.isArray(raw.folders)) {
    return {
      folders: raw.folders.map((f) => ({ ...f })),
      assign: { ...(raw.assign && typeof raw.assign === 'object' ? raw.assign : {}) },
      selected: raw.selected || ALL,
      uncatLabel: typeof raw.uncatLabel === 'string' ? raw.uncatLabel : undefined,
    };
  }
  return { folders: [], assign: {}, selected: ALL, uncatLabel: undefined };
}

function save(kind: MediaKind, state: Library) {
  return saveLib(kind, {
    folders: state.folders,
    assign: state.assign,
    selected: state.selected,
    uncatLabel: state.uncatLabel,
  });
}

/** 整体写入目录结构（曲库打包导入等直接写场景），并同步刷新进程内缓存 */
export function saveLib(kind: MediaKind, payload: Library) {
  const ok = lsSet(keyOf(kind), payload);
  if (ok) libCache.set(kind, payload);
  return ok;
}

/** @returns {{ folders, assign, selected }} */
export function getLib(kind: MediaKind) {
  return load(kind);
}

export function getSelectedFolder(kind: MediaKind) {
  return load(kind).selected || ALL;
}

export function setSelectedFolder(kind: MediaKind, folderId: string) {
  const st = load(kind);
  st.selected = folderId || ALL;
  save(kind, st);
  return st.selected;
}

export function listFolders(kind: MediaKind) {
  return load(kind).folders.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/** 未分类的自定义显示名（用户可重命名；未设置时用默认名） */
export function uncatLabelOf(kind: MediaKind) {
  return load(kind).uncatLabel || '未分类';
}

export function addFolder(kind: MediaKind, name: string) {
  const st = load(kind);
  const n = String(name || '').trim() || `目录 ${st.folders.length + 1}`;
  if (st.folders.some((f) => f.name === n)) return null;
  const folder = { id: genId(), name: n, order: st.folders.length };
  st.folders.push(folder);
  st.selected = folder.id;
  save(kind, st);
  return folder;
}

export function renameFolder(kind: MediaKind, folderId: string, name: string) {
  const st = load(kind);
  const n = String(name || '').trim();
  if (!n || n === '全部') return false;
  // 未分类是虚拟目录：改名即存自定义标签（避免与自定义目录重名）
  if (folderId === UNCAT) {
    if (st.folders.some((x) => x.name === n)) return false;
    st.uncatLabel = n;
    save(kind, st);
    return true;
  }
  const f = st.folders.find((x) => x.id === folderId);
  if (!f) return false;
  const uncat = (st.uncatLabel || '').trim() || '未分类';
  if (n === uncat || st.folders.some((x) => x.id !== folderId && x.name === n)) return false;
  f.name = n;
  save(kind, st);
  return true;
}

export function removeFolder(kind: MediaKind, folderId: string) {
  const st = load(kind);
  st.folders = st.folders.filter((f) => f.id !== folderId);
  for (const [path, fid] of Object.entries(st.assign)) {
    if (fid === folderId) delete st.assign[path];
  }
  if (st.selected === folderId) st.selected = ALL;
  save(kind, st);
  return true;
}

export function assignPath(kind: MediaKind, path: string, folderId: string | null) {
  const st = load(kind);
  if (!path) return false;
  if (!folderId || folderId === UNCAT || folderId === ALL) {
    delete st.assign[path];
  } else {
    st.assign[path] = folderId;
  }
  save(kind, st);
  return true;
}

/** 重新导入时同步当前目录，尤其要清除已移除条目遗留的目录归属。 */
export function assignToSelectedFolder(kind: MediaKind, path: string) {
  const sel = getSelectedFolder(kind);
  if (!path || !sel || sel === ALL) return false;
  const target = sel === UNCAT ? null : sel;
  if (folderOfPath(kind, path) === target) return false;
  return assignPath(kind, path, target);
}

/** 定位到导入条目，不改变播放状态。 */
export function revealImportedMedia(kind: MediaKind, path: string) {
  const list = document.getElementById(kind + '-song-list') || document.getElementById(kind + '-list');
  const row = [...(list?.querySelectorAll<HTMLElement>('[data-path]') || [])].find(el => el.dataset.path === path);
  if (!row) return;
  row.scrollIntoView({ block: 'nearest' });
  row.animate([{outline:'2px solid #75baff',outlineOffset:'-2px'}, {outline:'2px solid transparent',outlineOffset:'-2px'}], 2200);
}

export function folderOfPath(kind: MediaKind, path: string) {
  return load(kind).assign[path] || null;
}

/** 按当前选中目录过滤条目；items 需含 path */
export function filterByFolder<T extends MediaItem>(kind: MediaKind, items: T[]) {
  const st = load(kind);
  const sel = st.selected || ALL;
  const list = Array.isArray(items) ? items : [];
  if (sel === ALL) return list;
  if (sel === UNCAT) return list.filter((it) => !st.assign[it.path]);
  return list.filter((it) => st.assign[it.path] === sel);
}

export function itemsInFolder<T extends MediaItem>(kind: MediaKind, folderId: string, items: T[]) {
  const st = load(kind);
  const list = Array.isArray(items) ? items : [];
  if (folderId === ALL) return list;
  if (folderId === UNCAT) return list.filter((it) => !st.assign[it.path]);
  return list.filter((it) => st.assign[it.path] === folderId);
}

export function countInFolder(kind: MediaKind, folderId: string, items: MediaItem[]) {
  return itemsInFolder(kind, folderId, items).length;
}

/** 目录显示名（含全部 / 未分类） */
export function folderLabel(kind: MediaKind, folderId: string) {
  if (folderId === ALL) return '全部';
  if (folderId === UNCAT) return uncatLabelOf(kind);
  return listFolders(kind).find((f) => f.id === folderId)?.name || '目录';
}

/** 交互：新建目录 */
export async function promptAddFolder(kind: MediaKind, { defaultName = '新建目录', onDone }: {defaultName?: string; onDone?(folder: Folder): void} = {}) {
  const name = await uiPrompt('请输入目录名称', defaultName, { title: '新建目录', placeholder: defaultName });
  if (name == null) return null;
  const folder = addFolder(kind, name);
  if (!folder) {
    toast('目录名无效或已存在');
    return null;
  }
  toast(`已创建目录「${folder.name}」`);
  onDone?.(folder);
  return folder;
}

/** 交互：重命名目录（自定义目录或未分类） */
export async function promptRenameFolder(kind: MediaKind, folderId: string, { onDone }: {onDone?(id: string): void} = {}) {
  if (!folderId || folderId === ALL) {
    toast('「全部」不是目录，无法改名');
    return false;
  }
  const def = folderLabel(kind, folderId);
  const name = await uiPrompt(
    folderId === UNCAT ? '请输入「未分类」的新显示名' : '请输入新的目录名称',
    def,
    { title: folderId === UNCAT ? '重命名「未分类」' : '重命名目录' },
  );
  if (name == null) return false;
  if (!renameFolder(kind, folderId, name)) {
    toast('改名失败');
    return false;
  }
  toast(`已改名为「${String(name).trim()}」`);
  onDone?.(folderId);
  return true;
}

/** 交互：删除自定义目录 */
export async function promptRemoveFolder(kind: MediaKind, folderId: string, { onDone }: {onDone?(id: string): void} = {}) {
  if (!folderId || folderId === ALL || folderId === UNCAT) {
    toast('请先选中一个自定义目录');
    return false;
  }
  const label = folderLabel(kind, folderId);
  if (!(await uiConfirm(`删除目录「${label}」？\n内容会回到「${uncatLabelOf(kind)}」，不会删除文件`, { title: '删除目录', okText: '删除', danger: true }))) {
    return false;
  }
  removeFolder(kind, folderId);
  toast('目录已删除');
  onDone?.(folderId);
  return true;
}

/**
 * 内容右键「移入目录」菜单项
 * @param {string} kind
 * @param {string} path
 * @param {() => void} onMoved
 */
export function buildMoveFolderMenuItems(kind: MediaKind, path: string, onMoved: () => void) {
  const cur = folderOfPath(kind, path);
  const uncat = uncatLabelOf(kind);
  return [
    { label: '移到目录', action: null, disabled: true },
    {
      label: `${cur ? '○' : '●'} ${uncat}`,
      action: () => {
        assignPath(kind, path, null);
        toast(`已移到「${uncat}」`);
        onMoved?.();
      },
    },
    ...listFolders(kind).map((f) => ({
      label: `${cur === f.id ? '●' : '📁'} ${f.name}`,
      action: () => {
        assignPath(kind, path, f.id);
        toast(`已移入「${f.name}」`);
        onMoved?.();
      },
    })),
    { sep: true },
    {
      label: '＋ 新建目录并移入…',
      action: async () => {
        const folder = await promptAddFolder(kind, { defaultName: '新目录' });
        if (!folder) return;
        assignPath(kind, path, folder.id);
        toast(`已移入「${folder.name}」`);
        onMoved?.();
      },
    },
  ];
}

/**
 * 左侧目录右键菜单
 * @param {MouseEvent} e
 * @param {string} kind
 * @param {string} folderId
 * @param {() => void} onChange
 * @param {object[]|null} folderItems 当前目录内条目列表（用于整目录加入节目单）
 */
export function showDirCtxMenu(e: MouseEvent, kind: MediaKind, folderId: string, onChange: () => void, folderItems: MediaItem[] | null = null) {
  const id = folderId || ALL;
  const items = [];
  if (Array.isArray(folderItems)) {
    const paths = folderItems.map((it) => it?.path).filter(Boolean);
    const unit = kind === 'audio' ? '首' : kind === 'video' ? '个' : '份';
    const suffix = (kind === 'ppt' || kind === 'pdf') ? ' · 按页展开' : '';
    if (paths.length) {
      items.push({
        label: `整目录加入节目单（共 ${paths.length} ${unit}${suffix}）`,
        action: () => requestAddToProgram(paths, kind === 'ppt' ? null : kind),
      });
    } else {
      items.push({
        label: '整目录加入节目单（目录为空）',
        action: null,
        disabled: true,
      });
    }
    items.push({ sep: true });
  }
  items.push({
    label: '＋ 新建目录',
    action: () => {
      promptAddFolder(kind, {
        defaultName: kind === 'audio' ? '敬拜诗歌' : kind === 'video' ? '宣教视频' : kind === 'ppt' ? '敬拜 PPT' : '资料',
        onDone: () => onChange?.(),
      });
    },
  });
  if (id !== ALL) {
    items.push({
      label: id === UNCAT ? '重命名「未分类」…' : '重命名目录…',
      action: () => promptRenameFolder(kind, id, { onDone: () => onChange?.() }),
    });
  }
  if (id !== ALL && id !== UNCAT) {
    items.push({ sep: true });
    items.push({
      label: '删除此目录',
      danger: true,
      action: () => promptRemoveFolder(kind, id, { onDone: () => onChange?.() }),
    });
  }
  if (id === ALL) {
    items.push({ sep: true });
    items.push({ label: '提示：右键目录可整目录加入节目单 / 改名 / 删除', action: null, disabled: true });
  }
  showCtxMenu(e, items);
}

/**
 * 渲染左侧目录
 * @param {HTMLElement} el
 * @param {string} kind
 * @param {object[]} items 含 path
 * @param {(folderId:string)=>void} onSelect
 */
export function renderDirList(el: HTMLElement | null, kind: MediaKind, items: MediaItem[], onSelect: (id: string) => void) {
  if (!el) return;
  const st = load(kind);
  const sel = st.selected || ALL;
  const folders = listFolders(kind);
  const rows = [];

  rows.push({
    id: ALL,
    label: '全部',
    icon: '▣',
    count: countInFolder(kind, ALL, items),
  });
  for (const f of folders) {
    rows.push({
      id: f.id,
      label: f.name,
      icon: '📁',
      count: countInFolder(kind, f.id, items),
      folder: true,
    });
  }
  rows.push({
    id: UNCAT,
    label: uncatLabelOf(kind),
    icon: '○',
    count: countInFolder(kind, UNCAT, items),
  });

  el.innerHTML = rows.map((r) => `
    <div class="dir-item ${r.id === sel ? 'active' : ''}" data-folder="${esc(r.id)}" title="${esc(r.label)} · ${r.count} 个文件&#10;右键：整目录加入节目单 / 改名 / 删除 / 新建">
      <span class="dir-icon">${r.icon}</span>
      <span class="dir-name">${esc(r.label)}</span>
      <span class="dir-count" title="文件数（不是页数）">${r.count}</span>
    </div>`).join('');

  const refresh = () => {
    // 目录变更后保持当前选中并重绘列表
    onSelect?.(getSelectedFolder(kind));
  };

  el.querySelectorAll<HTMLElement>('.dir-item').forEach((node) => {
    const id = node.dataset.folder!;
    node.addEventListener('click', () => {
      setSelectedFolder(kind, id);
      onSelect?.(id);
    });
    node.addEventListener('contextmenu', (e) => {
      setSelectedFolder(kind, id);
      // 先切到该目录，再弹出菜单
      onSelect?.(id);
      showDirCtxMenu(e, kind, id, refresh, itemsInFolder(kind, id, items));
    });
    // 双击自定义目录 / 未分类 → 改名
    node.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (id === ALL) return;
      promptRenameFolder(kind, id, { onDone: refresh });
    });
  });
}

export function folderTitle(kind: MediaKind) {
  const st = load(kind);
  if (st.selected === ALL) return '全部';
  if (st.selected === UNCAT) return uncatLabelOf(kind);
  return st.folders.find((f) => f.id === st.selected)?.name || '全部';
}
