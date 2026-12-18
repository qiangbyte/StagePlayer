import type { StoredEvent, StoredItem, ProgramEvent } from './program-store.js';
import type { PageOverride } from './page-overrides.js';

type GenId = () => string;
type ImportedEvent = ProgramEvent & {id: string};
type Overrides = Record<string, PageOverride>;

// 外部格式沿用旧版的可选字段，格式和 items 数组仍由导入入口检查。
// 只有重新分配 ID 并逐行 normalizeItem 后才返回 ImportedEvent。
interface ShowFile {
  format?: unknown;
  version?: unknown;
  event?: StoredEvent | null;
  pageOverrides?: unknown;
}
export interface PackResult {
  event: StoredEvent | null;
  importedFiles: number;
  missingFiles: number;
}
export interface PackedEvent extends StoredEvent {
  items: StoredItem[];
  pageOverrides: Overrides;
}
interface ExportFile {
  format: typeof FORMAT;
  version: typeof VERSION;
  exportedAt: string;
  event: StoredEvent & {items: StoredItem[]};
  pageOverrides: Overrides;
}

// 节目单导出 / 导入（单场演出 → .json 文件，换电脑或备份用）

import { invoke, pickFiles, toast, lsGet, lsSet } from './util.js';
import { runImport } from './import-progress.js';
import { normalizeItem } from './program-store.js';
import { flushStore } from './store-sync.js';
import { readPect } from './pect-import.js';
import { addLyricSongs, getLibrarySongsSnapshot } from './lyrics-show.js';
import { showFileRefs } from './program-relink.js';
import { getAllOverrides } from './page-overrides.js';

const FORMAT = 'stageplayer-show';
const VERSION = 1;

/** 去掉运行时字段（下划线开头、已触发标记等），正文保持内联 */
function cleanItem(it: StoredItem) {
  const out: StoredItem = {};
  for (const [k, v] of Object.entries(it)) {
    if (k.startsWith('_') || k === 'cueFired') continue;
    out[k] = v;
  }
  return out;
}

// 整场包只携带找回后的文件，原电脑的歌词库路径不写入包内。
function packItem(it: StoredItem) {
  const out = cleanItem(it);
  if (out.type === 'lyrics' && out.bg?.relinkedFrom) {
    const { relinkedFrom, ...bg } = out.bg;
    out.bg = bg;
    out.packedLyricBg = true;
  }
  return out;
}

function safeFileName(s: string | undefined) {
  return String(s || '演出').replace(/[\/:*?"<>|]+/g, '_').trim().slice(0, 80) || '演出';
}

export async function exportEvent(ev: StoredEvent | null | undefined) {
  if (!ev) return toast('没有可导出的演出');
  await flushStore();
  const path = await invoke('pick_save_path', {
    defaultName: `${safeFileName(ev.name)}.json`,
    extensions: ['json'],
  }).catch((err) => { toast('打开保存对话框失败：' + err); return null; });
  if (!path) return;
  const { id: _id, ...rest } = ev;
  const doc: ExportFile = {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date().toISOString(),
    event: { ...rest, items: (ev.items || []).map(cleanItem) },
    pageOverrides: getAllOverrides(),
  };
  try {
    await invoke('write_text_file', { path, text: JSON.stringify(doc, null, 2) });
    toast(`已导出「${ev.name}」（${doc.event.items.length} 条）`);
  } catch (err) {
    toast('导出失败：' + err, 6000);
  }
}

/** .pect 诗歌演示 → 一场新演出：每首歌进歌词库，节目单里按原顺序排好 */
async function importPectEvent(path: string, genId: GenId): Promise<ImportedEvent | null> {
  let pect;
  try {
    pect = await readPect(path);
  } catch (err) {
    toast('读取 .pect 失败：' + err, 6000);
    return null;
  }
  if (!pect.songs.length) {
    toast('这个文件里没有歌词', 5000);
    return null;
  }
  const lib = addLyricSongs(pect.songs);
  const items = lib.map((s) => normalizeItem({
    id: genId(), type: 'lyrics', songId: s.id, name: s.title, text: s.text, bg: s.bg!, path: '', note: '',
  }));
  toast(`已导入「${pect.name}」（${items.length} 首歌，已同时加入歌词库）`, 5000);
  return { id: genId(), name: pect.name, items };
}

export async function exportShowPackToPath(ev: StoredEvent | null, destPath: string) {
  if (!ev) throw new Error('没有可打包的演出');
  await flushStore();
  const { id: _id, ...rest } = ev;
  const cleaned = {
    ...rest,
    items: (ev.items || []).map(packItem),
    pageOverrides: getAllOverrides(),
  };
  return invoke('show_pack_export', { dest: destPath, event: cleaned });
}

export async function exportShowPack(ev: StoredEvent | null | undefined) {
  if (!ev) return toast('没有可打包的演出');
  await flushStore();
  const path = await invoke('pick_save_path', {
    defaultName: `${safeFileName(ev.name)}.spshow`,
    extensions: ['spshow'],
  }).catch((err) => { toast('打开保存对话框失败：' + err); return null; });
  if (!path) return;
  toast(`正在打包「${ev.name}」（含全部媒体素材，请稍候）…`, 6000);
  try {
    const msg = await exportShowPackToPath(ev, path);
    toast(`整场打包完成：${msg}`, 6000);
  } catch (err) {
    toast('打包失败：' + ((err as {message?: unknown})?.message || err), 6000);
  }
}

function mergeImportedPageOverrides(bag: unknown) {
  if (!bag || typeof bag !== 'object') return 0;
  const cur: Record<string, unknown> = { ...getAllOverrides() };
  let n = 0;
  for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object') continue;
    if (!cur[k]) {
      cur[k] = v;
      n += 1;
    }
  }
  if (n) lsSet('sp.page.overrides', cur);
  return n;
}

export async function importShowPackFromPath(path: string, genId: GenId): Promise<ImportedEvent | null> {
  return importShowPackEvent(path, genId);
}

async function importShowPackEvent(path: string, genId: GenId): Promise<ImportedEvent | null> {
  let res;
  try {
    res = await invoke('show_pack_import', { path });
  } catch (err) {
    toast('导入整场包失败：' + ((err as {message?: unknown})?.message || err), 7000);
    return null;
  }
  const src = res?.event;
  if (!src || !Array.isArray(src.items)) {
    toast('演出包数据无效', 6000);
    return null;
  }
  const { pageOverrides, ...rest } = src;
  const library = new Map(getLibrarySongsSnapshot().map(s => [s.id, s]));
  const items = (rest.items || src.items)
    .map((it) => {
      const { packedLyricBg, ...item } = cleanItem(it);
      if (packedLyricBg && item.type === 'lyrics' && item.bg) {
        const song = library.get(item.songId!);
        const source = song?.bg?.mode === 'chroma' ? song.origBg : song?.bg;
        const mode = source?.mode;
        if ((mode === 'image' || mode === 'video') && source![mode] && item.bg[mode]) {
          item.bg = { ...item.bg, relinkedFrom: source![mode] };
        }
      }
      return normalizeItem({ ...item, id: genId() });
    })
    .filter(Boolean);
  const ev = { ...rest, id: genId(), name: rest.name || src.name || '导入的演出', items };
  mergeImportedPageOverrides(pageOverrides);
  await reportImportedFiles(ev, `已导入整场「${ev.name}」（${items.length} 条，还原 ${res.importedFiles || 0} 个素材）`, res.missingFiles);
  return ev;
}

/**
 * 选择文件导入为一场新演出；返回规范化后的演出对象（失败 / 取消返回 null）
 * @param {() => string} genId
 */
export async function importEvent(genId: GenId): Promise<ImportedEvent | null> {
  const files = await pickFiles(
    [{ name: '整场包 / 节目单 / 诗歌演示', extensions: ['spshow', 'json', 'pect'] }],
    '导入演出',
  );
  if (!files.length) return null;
  return runImport('正在导入演出',[files[0]],progress=>{
    if (/\.spshow$/i.test(files[0])) {
      progress.stage('正在解压演出包和媒体素材…');
      return importShowPackEvent(files[0], genId);
    }
    if (/\.pect$/i.test(files[0])) return importPectEvent(files[0], genId);
    return readShowJson(files[0],genId);
  });
}

async function readShowJson(path: string, genId: GenId): Promise<ImportedEvent | null> {
  let doc: ShowFile;
  try {
    doc = JSON.parse(await invoke('read_show_file', { path }));
  } catch (err) {
    toast('读取节目单失败：' + err, 6000);
    return null;
  }
  const src = doc?.format === FORMAT ? doc.event : null;
  if (!src || !Array.isArray(src.items)) {
    toast('不是演出播放器导出的节目单文件', 6000);
    return null;
  }
  const items = src.items
    .map((it) => normalizeItem({ ...cleanItem(it), id: genId() }))
    .filter(Boolean);
  const ev = { ...src, id: genId(), name: src.name || '导入的演出', items };

  // 合并单页文字覆盖（不覆盖本机已有同键修改）
  mergeImportedPageOverrides(doc.pageOverrides || src.pageOverrides);

  await reportImportedFiles(ev, `已导入「${ev.name}」（${items.length} 条）`);
  return ev;
}

async function reportImportedFiles(ev: ImportedEvent, message: string, unpackMissing = 0) {
  const paths = [...showFileRefs(ev, getLibrarySongsSnapshot()).keys()];
  let timer: number | undefined;
  try {
    const result = paths.length ? await Promise.race([
      invoke('existing_files', { paths }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('检测超时')), 8000); }),
    ]) : [];
    if (!Array.isArray(result)) throw new Error('文件检测未返回清单');
    const have = new Set(result);
    const missing = paths.filter(p => !have.has(p)).length;
    if (missing) toast(message + '，缺少 ' + missing + ' 个文件，请到「演前自检 → 找回素材」核对', 7000);
    else if (unpackMissing) toast(message + '，解包时有素材缺失，请进行演前自检', 7000);
    else toast(message);
  } catch {
    toast(message + '，素材检查未完成，请在「演前自检」中重试', 7000);
  } finally {
    clearTimeout(timer);
  }
}
