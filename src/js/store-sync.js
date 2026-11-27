// localStorage ⇄ 安装目录 data/store.json（不可写时回退 AppData）
// localStorage 是运行时缓存；store.json 是真正的存档（转写文字、节目单），升级换 exe 也保留
// 启动：boot.js 先 hydrateFromFile()，再加载 main.js
import { invoke, setLsWriteHook, toast } from './util.js';

const PREFIX = 'sp.';
/** 内部标记，不进存档 */
const SAVED_AT = 'sp.__savedAt';
const DIRTY = 'sp.__dirty';
const DEBOUNCE_MS = 800;
const VERSION = 1;

function isDataKey(k) {
  return k && k.startsWith(PREFIX) && !k.startsWith('sp.__');
}

function snapshotData() {
  const data = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (isDataKey(k)) data[k] = localStorage.getItem(k);
  }
  return data;
}

function hasLocalData() {
  for (let i = 0; i < localStorage.length; i++) {
    if (isDataKey(localStorage.key(i))) return true;
  }
  return false;
}

let lastSaved = '';
let timer = 0;
let saving = null;
/** 保存排队执行：同时只有一次写盘，避免两次写同一个临时文件、旧快照后写完盖掉新快照 */
let saveChain = Promise.resolve();
let failWarned = false;

function saveNow(opts = {}) {
  clearTimeout(timer);
  timer = 0;
  const run = saveChain.then(() => saveOnce(opts));
  saveChain = run.catch(() => {});
  saving = run;
  run.finally(() => { if (saving === run) saving = null; }).catch(() => {});
  return run;
}

/** 轮到这次时才取快照，保证写下去的总是最新数据 */
async function saveOnce({ backup = false } = {}) {
  const data = snapshotData();
  const body = JSON.stringify(data);
  if (body === lastSaved && !backup) {
    localStorage.removeItem(DIRTY);
    return true;
  }
  const savedAt = Date.now();
  const json = `{"version":${VERSION},"savedAt":${savedAt},"data":${body}}`;
  try {
    await invoke('store_save', { json, backup });
    lastSaved = body;
    localStorage.setItem(SAVED_AT, String(savedAt));
    localStorage.removeItem(DIRTY);
    failWarned = false;
    return true;
  } catch (err) {
    console.warn('[store] 保存失败', err);
    // 连续失败只提醒一次（磁盘满 / 文件被占用等），成功后再失败会重新提醒
    if (!failWarned) {
      failWarned = true;
      toast('数据保存到磁盘失败：' + err + '（改动暂存在本机缓存，请检查磁盘空间）', 8000);
    }
    return false;
  }
}

function markDirty() {
  try {
    if (!localStorage.getItem(DIRTY)) localStorage.setItem(DIRTY, '1');
  } catch { /* ignore */ }
  clearTimeout(timer);
  timer = setTimeout(() => saveNow(), DEBOUNCE_MS);
}

/** 立即落盘（导出、关闭前） */
export function flushStore() {
  return timer || localStorage.getItem(DIRTY)
    ? saveNow()
    : saving || Promise.resolve(true);
}

/**
 * 启动时调用一次：
 * - 有未落盘的本地改动（上次异常退出）→ 本地为准，立即落盘（旧存档先备份）
 * - 存档比本地新（换了安装方式 / WebView 数据被清）→ 用存档恢复本地；恢复前先备份本机数据，
 *   备份失败则中止覆盖、保留本机数据
 * - 本地有旧版数据、从未同步过 → 迁移到存档（存档原有内容先备份），不删除任何旧数据
 */
export async function hydrateFromFile() {
  let file = null;
  try {
    const raw = await invoke('store_load');
    if (raw) file = JSON.parse(raw);
  } catch (err) {
    console.warn('[store] 读取失败', err);
  }
  const localAt = +localStorage.getItem(SAVED_AT) || 0;
  const dirty = !!localStorage.getItem(DIRTY);
  const fileAt = +file?.savedAt || 0;
  let action = 'none';

  if (!file?.data) {
    action = hasLocalData() ? 'migrate' : 'none';
  } else if (dirty) {
    action = 'local';
  } else if (!localAt && hasLocalData()) {
    // 旧版本留下的本地数据，从未写过存档：以本地为准，存档内容转为备份
    action = 'migrate';
  } else if (fileAt > localAt) {
    action = 'restore';
  }

  if (action === 'restore') {
    const local = snapshotData();
    let backupOk = true;
    if (Object.keys(local).length) {
      const json = `{"version":${VERSION},"savedAt":${localAt || Date.now()},"data":${JSON.stringify(local)}}`;
      try {
        await invoke('store_backup', { json, tag: 'local' });
      } catch (err) {
        // 备份失败就别覆盖：静默顶掉本机数据可能让较新的改动无提示丢失
        backupOk = false;
        console.warn('[store] 恢复前备份本机数据失败，中止覆盖', err);
        toast('恢复存档前备份本机数据失败，已保留本机数据继续使用：' + err, 8000);
      }
    }
    if (backupOk) {
      for (const [k, v] of Object.entries(file.data)) {
        if (isDataKey(k) && typeof v === 'string') {
          try { localStorage.setItem(k, v); } catch (err) { console.warn('[store] 恢复失败', k, err); }
        }
      }
      localStorage.setItem(SAVED_AT, String(fileAt));
      lastSaved = JSON.stringify(snapshotData());
    } else {
      // 保留本机数据继续生效；落盘前强制把将被覆盖的存档再备份一份
      action = 'local';
    }
  } else if (action === 'none' && file?.data) {
    lastSaved = JSON.stringify(snapshotData());
  }

  setLsWriteHook(markDirty);
  // migrate / local 都会覆盖旧存档：一律先把旧存档备份（快速重启场景也不例外）
  if (action === 'migrate' || action === 'local') await saveNow({ backup: true });

  // 关窗 / 切到后台时尽量落盘（主要依赖 800ms 防抖，这里兜底）
  const flush = () => { if (timer || localStorage.getItem(DIRTY)) saveNow(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
  return action;
}
