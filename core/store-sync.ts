type Cache = Record<string, string | null>;
type BuildGroup = () => Cache;
export interface StorePatch { base: number; savedAt: number; changes: Cache }
type Snapshot = {savedAt: number} & (
  | {version: 1; data: Record<string, unknown>}
  | {version: 2; revision: number; data: Record<string, string>}
);

// localStorage 是运行时缓存。Rust 将旧存档迁移进 stage.db，并按版本提交变更。
// 启动：boot.js 先 hydrateFromFile()，再加载 main.js
import { type StartupCommands, invoke, setLsWriteHook, toast } from './util.js';

const PREFIX = 'sp.';
/** 内部标记，不进存档 */
const SAVED_AT = 'sp.__savedAt';
const DIRTY = 'sp.__dirty';
const BASE = 'sp.__dbRevision';
const DEBOUNCE_MS = 800;
const VERSION = 1;

function isDataKey(k: string | null) {
  return k && k.startsWith(PREFIX) && !k.startsWith('sp.__');
}

function snapshotData() {
  const data: Cache = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (isDataKey(k)) data[k!] = localStorage.getItem(k!);
  }
  return data;
}

function hasLocalData() {
  for (let i = 0; i < localStorage.length; i++) {
    if (isDataKey(localStorage.key(i))) return true;
  }
  return false;
}

function readableProgramEvents(raw: string | null | undefined) {
  if (!raw) return false;
  try { return Array.isArray(JSON.parse(raw)); }
  catch { return false; }
}

let lastSaved: Cache = {};
let databaseRevision: number | null = null;
let diskTime = 0;
let blocked = false;
const pending = new Map<string, BuildGroup>();

// 多键更新要么一起进入下一轮快照，要么回滚并在 flush 时从最新内存重试。
function writeGroup(build: BuildGroup) {
  const prior = new Map<string, string | null>();
  try {
    for (const [key, value] of Object.entries(build())) {
      const old = localStorage.getItem(key);
      if (old === value) continue;
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      prior.set(key, old);
    }
    return true;
  } catch (err) {
    for (const key of prior.keys()) localStorage.removeItem(key);
    for (const [key, value] of prior) if (value !== null) localStorage.setItem(key, value);
    console.warn('[store] 缓存提交失败', err);
    return false;
  }
}

export function commitCacheGroup(name: string, build: BuildGroup, retry = true) {
  const ok = writeGroup(build);
  if (ok) pending.delete(name);
  else if (retry) pending.set(name, build);
  if (ok || retry) markDirty();
  return ok;
}

export function hasPendingProgram() {
  return pending.has('program');
}

let timer = 0;
/** 保存排队执行：同时只有一次写盘，避免两次写同一个临时文件、旧快照后写完盖掉新快照 */
let saveChain: Promise<void | boolean> = Promise.resolve();
let failWarned = false;
let revision = 0;
let requireBackup = false;
let cacheStampPending = false;

// SQLite 已提交后若缓存满，下一次 flush 只补写标记，不能再提交一次补丁。
function confirmCache(startRevision: number) {
  if (cacheStampPending) {
    if (databaseRevision !== null) localStorage.setItem(BASE, String(databaseRevision));
    localStorage.setItem(SAVED_AT, String(diskTime));
    cacheStampPending = false;
  }
  if (revision === startRevision) localStorage.removeItem(DIRTY);
  failWarned = false;
  return true;
}

function saveNow(opts: {backup?: boolean} = {}) {
  clearTimeout(timer);
  timer = 0;
  const run = saveChain.then(() => saveOnce(opts));
  saveChain = run.catch(() => {});
  return run;
}

/** 轮到这次时才取快照，保证写下去的总是最新数据 */
async function saveOnce({ backup = false } = {}) {
  const startRevision = revision;
  let confirming = false;
  requireBackup ||= backup;
  if (blocked) return false;
  try {
    for (const [name, build] of pending) {
      if (!writeGroup(build)) return false;
      pending.delete(name);
    }
    const data = snapshotData();
    const changes: Cache = {};
    for (const [k,v] of Object.entries(data)) if (lastSaved[k] !== v) changes[k] = v;
    for (const k of Object.keys(lastSaved)) if (!(k in data)) changes[k] = null;
    if (!Object.keys(changes).length && !requireBackup) {
      confirming = true;
      return confirmCache(startRevision);
    }
    const savedAt = Math.max(Date.now(), diskTime + 1);
    if (databaseRevision !== null) {
      const next = await invoke('store_save', {
        patch: { base: databaseRevision, savedAt, changes }, backup: requireBackup,
      });
      if (next !== databaseRevision + 1) throw Error('存档版本未确认');
      databaseRevision = next;
    } else {
      // 兼容尚未切换到 SQLite 的主机。
      await invoke('store_save', {json: JSON.stringify({version:VERSION,savedAt,data}), backup:requireBackup});
    }
    requireBackup = false;
    lastSaved = data;
    diskTime = savedAt;
    confirming = true;
    cacheStampPending = true;
    return confirmCache(startRevision);
  } catch (err) {
    console.warn('[store] 保存失败', err);
    // 连续失败只提醒一次（磁盘满 / 文件被占用等），成功后再失败会重新提醒
    if (!failWarned) {
      failWarned = true;
      toast(confirming ? '已写入磁盘，本机缓存标记更新失败，请检查存储空间：' + err
        : '数据保存到磁盘失败：' + err + '（改动暂存在本机缓存，请检查磁盘空间）', 8000);
    }
    return false;
  }
}

function markDirty() {
  if (blocked) return;
  revision++;
  try {
    if (!localStorage.getItem(DIRTY)) localStorage.setItem(DIRTY, '1');
  } catch { /* ignore */ }
  clearTimeout(timer);
  timer = setTimeout(() => saveNow(), DEBOUNCE_MS);
}

/** 立即落盘（导出、关闭前） */
export async function flushStore({ drain = false } = {}) {
  if (blocked) return false;
  do {
    if (!await saveNow()) return false;
  } while (drain && (timer || pending.size));
  return true;
}

// 超时仅中止等待 IO。迟到的存档不能再写入已启动的主控。
async function readBeforeStartup<K extends keyof StartupCommands>(
  command: K, args: StartupCommands[K]['args'], timeout: number
) {
  let timer: number | undefined;
  try {
    return await Promise.race([
      invoke(command, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('数据恢复超时')), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function restoreCache(file: Snapshot, local: Cache) {
  const changed: string[] = [];
  try {
    if (file.version === 2) {
      for (const key of Object.keys(local)) {
        if (!(key in file.data)) {
          localStorage.removeItem(key);
          changed.push(key);
        }
      }
    }
    for (const [k,v] of Object.entries(file.data)) {
      if (!isDataKey(k) || typeof v !== 'string' || local[k] === v) continue;
      localStorage.setItem(k,v);
      changed.push(k);
    }
    localStorage.setItem(SAVED_AT, String(file.savedAt));
  } catch (err) {
    // localStorage 没有事务。先释放已写入的空间，再还原原值。
    for (const k of changed) localStorage.removeItem(k);
    for (const k of changed) if (k in local) localStorage.setItem(k,local[k]!);
    throw err;
  }
}

/**
 * 启动时调用一次：
 * - 有未落盘的本地改动（上次异常退出）→ 本地为准，立即落盘（旧存档先备份）
 * - 存档比本地新（换了安装方式 / WebView 数据被清）→ 用存档恢复本地；恢复前先备份本机数据，
 *   备份失败则中止覆盖、保留本机数据
 * - 本地有旧版数据、从未同步过 → 迁移到存档（存档原有内容先备份），不删除任何旧数据
 */
export async function hydrateFromFile(timeout = 12000) {
  try {
    return await hydrateLoaded(timeout);
  } catch (err) {
    console.warn('[store] 恢复中断', err);
    enterStoreProtection();
    return 'failed' as const;
  }
}

/** 启动恢复没完成时禁止把残缺缓存写回数据库。 */
export function enterStoreProtection() {
  requireBackup = true;
  blocked = databaseRevision !== null || !!window.__TAURI_INTERNALS__;
  if (blocked && typeof document !== 'undefined' && document.body && typeof document.body.appendChild === 'function') {
    const id = 'sp-store-blocked-banner';
    if (!document.getElementById(id)) {
      const bar = document.createElement('div');
      bar.id = id;
      bar.setAttribute('role', 'alert');
      bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b91c1c;color:#fff;font-size:13px;padding:6px 14px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.35);';
      bar.textContent = '⚠ 存档读取或恢复未完成，当前已进入只读保护模式（本次改动不会写入磁盘）。请检查数据目录权限或重启软件。';
      document.body.appendChild(bar);
    }
  }
}

async function hydrateLoaded(timeout: number) {
  const deadline = Date.now() + timeout;
  let file: Snapshot | null = null;
  let readFailed = false;
  try {
    const raw = await readBeforeStartup('store_load', {}, timeout);
    if (raw) file = JSON.parse(raw);
    if (file?.version === 2 && (
      !Number.isSafeInteger(file.revision) || file.revision < 0 ||
      !Number.isSafeInteger(file.savedAt) || file.savedAt < 0 ||
      (file.revision === 0) !== (file.savedAt === 0) ||
      !file.data || typeof file.data !== 'object' || Array.isArray(file.data) ||
      Object.values(file.data).some(v => typeof v !== 'string') ||
      (!file.revision && Object.keys(file.data).length)
    )) throw Error('数据库快照无效');
  } catch (err) {
    file = null;
    console.warn('[store] 读取失败', err);
    readFailed = true;
    toast('存档读取失败，当前使用本机缓存，请检查数据目录。', 8000);
  }
  const localAt = +localStorage.getItem(SAVED_AT)! || 0;
  const dirty = !!localStorage.getItem(DIRTY);
  const fileAt = +file?.savedAt! || 0;
  if (file?.version === 2) {
    databaseRevision = file.revision;
    diskTime = fileAt;
    lastSaved = file.data;
  }
  let action: 'none' | 'migrate' | 'restore' | 'local' | 'failed' = 'none';

  if (readFailed) {
    action = 'failed';
  } else if (!file?.data || (databaseRevision === 0 && !fileAt)) {
    action = hasLocalData() ? 'migrate' : 'none';
  } else if (databaseRevision !== null && dirty && localStorage.getItem(BASE) !== null &&
      Number(localStorage.getItem(BASE)) !== databaseRevision) {
    // 另一主控已经保存过，不能把上次冲突的缓存当作新的修改重放。
    action = 'restore';
    toast('存档版本有变动，将先备份本机未同步的内容，再使用数据库版本。', 8000);
  } else if (file?.data && !readableProgramEvents(localStorage.getItem('sp.program.events')) && readableProgramEvents(String(file.data['sp.program.events'] ?? ''))) {
    action = 'restore';
  } else if (dirty) {
    action = 'local';
  } else if (!dirty && databaseRevision !== null && localStorage.getItem(BASE) === String(databaseRevision)) {
    const local = snapshotData();
    const fileKeys = Object.keys(file.data).filter(isDataKey);
    if (Object.keys(local).length !== fileKeys.length || fileKeys.some(key => local[key] !== file.data[key]))
      action = 'local';
  } else if (databaseRevision !== null && (fileAt >= localAt || localStorage.getItem(BASE) !== null || !hasLocalData())) {
    const local = snapshotData();
    const fileKeys = Object.keys(file.data).filter(isDataKey);
    if (fileAt !== localAt || Object.keys(local).length !== fileKeys.length ||
        fileKeys.some(key => local[key] !== file.data[key])) action = 'restore';
  } else if (databaseRevision !== null) {
    action = 'local';
  } else if (!localAt && hasLocalData()) {
    // 旧版本留下的本地数据，从未写过存档：以本地为准，存档内容转为备份
    action = 'migrate';
  } else if (fileAt > localAt) {
    action = 'restore';
  }

  if (action === 'restore') {
    const local = snapshotData();
    try {
      if (Object.keys(local).length) {
        const json = JSON.stringify({version:VERSION, savedAt:localAt || Date.now(), data:local});
        await readBeforeStartup('store_backup', {json, tag:'local'}, Math.max(Math.min(timeout, 6000), deadline-Date.now()));
      }
      restoreCache(file!,local);
      lastSaved = snapshotData();
    } catch (err) {
      console.warn('[store] 恢复失败', err);
      action = 'failed';
      toast('未完成存档恢复，已保留本机数据。请检查存储空间和数据目录权限。', 9000);
    }
  } else if (action === 'none' && file?.data) {
    lastSaved = snapshotData();
  }

  if (action === 'failed') {
    // 未读到数据库版本或恢复不完整时不允许把残缺缓存覆盖到数据库。
    enterStoreProtection();
  }
  if (!blocked && databaseRevision !== null) {
    try { localStorage.setItem(BASE, String(databaseRevision)); } catch { /* 缓存已满 */ }
    if (action === 'restore') localStorage.removeItem(DIRTY);
  }
  setLsWriteHook(markDirty);
  // migrate / local 都会覆盖旧存档：一律先把旧存档备份（快速重启场景也不例外）
  if (action === 'migrate' || action === 'local') {
    try { localStorage.setItem(DIRTY, '1'); } catch { /* 缓存已满仍要尝试落盘 */ }
    saveNow({ backup: true });
  }

  // 关窗 / 切到后台时尽量落盘（主要依赖 800ms 防抖，这里兜底）
  const flush = () => { if (timer || localStorage.getItem(DIRTY)) saveNow(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
  return action;
}
