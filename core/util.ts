import type { OutputEvents } from './render.js';
import type { Applied, AudioAction, AudioArgs, Message, Mixer, Receipt, Request } from './stage.js';
import type { StorePatch } from './store-sync.js';
import type { ScreenStats } from './screens.js';

export interface PluginInfo { id: string; name: string; version: string; reads: boolean }

export interface StartupCommands {
  store_load: {args: Record<string, never>; result: string};
  store_backup: {args: {json: string; tag: string}; result: void};
}

interface Invoke {
  (command: 'media_library_stats', args: {keepPaths: string[]}): Promise<{
    dir: string; fileCount: number; totalBytes: number; orphanCount: number; orphanBytes: number;
  }>;
  (command: 'media_library_cleanup', args: {keepPaths: string[]}): Promise<{removedCount: number; freedBytes: number}>;
  (command: 'remote_publish_preview', args: {revision: number; frame: string}): Promise<void>;
  (command: 'import_pect', args: {path: string}): Promise<{index: string; files: Record<string, string>}>;
  (command: 'import_media', args: {path: string; kind: string}): Promise<string>;
  (command: 'audio_wave', args: {path: string}): Promise<ArrayBuffer>;
  (command: 'pick_save_path', args: {defaultName: string; extensions: string[]}): Promise<string | null>;
  (command: 'write_text_file', args: {path: string; text: string}): Promise<void>;
  (command: 'read_show_file', args: {path: string}): Promise<string>;
  (command: 'existing_files', args: {paths: string[]}): Promise<string[]>;
  (command: 'show_pack_export', args: {dest: string; event: import('./program-io.js').PackedEvent}): Promise<string>;
  (command: 'show_pack_import', args: {path: string}): Promise<import('./program-io.js').PackResult>;
  (command: 'set_output_fullscreen', args: {fullscreen: boolean}): Promise<void>;
  (command: 'close_output_window'): Promise<void>;
  (command: 'plugin_list'): Promise<PluginInfo[]>;
  (command: 'plugin_load', args: {source: string; allowRead: boolean}): Promise<PluginInfo>;
  (command: 'plugin_unload', args: {id: string}): Promise<void>;
  (command: 'plugin_apply', args: {id: string; draft: string | null}): Promise<string>;
  (...args: ['stage_read', undefined] | ['stage_apply', {request: Request}]): Promise<Mixer | Receipt>;
  (command: `audio_${AudioAction}`, args: AudioArgs): Promise<unknown>;
  (command: 'pick_files', args: {title: string; extensions: string[]}): Promise<string[]>;
  <K extends keyof StartupCommands>(command: K, args: StartupCommands[K]['args']): Promise<StartupCommands[K]['result']>;
  (command: 'store_save', args: {patch: StorePatch; backup: boolean}): Promise<number>;
  (command: 'store_save', args: {json: string; backup: boolean}): Promise<void>;
  (command: 'video_frame', args: {frame: number; preview: boolean; after: number}): Promise<ArrayBuffer>;
  (command: 'set_prompt_window', args: {monitorIndex: number | null}): Promise<void>;
}

export interface Incoming extends OutputEvents {
  'tauri://drag-drop': {paths: string[]};
  'tauri://drag-enter': {paths: string[]};
  'tauri://drag-over': {position: {x: number; y: number}};
  'tauri://drag-leave': void;
  'output:set': Message;
  'stage:state': Receipt;
  'stage:applied': Applied;
  'screen:stats': ScreenStats;
  'prompt:ready': void;
  'prompt:set': import('./screens.js').PromptPayload;
  'prompt:probe': Record<string, never>;
  'prompt:closed': void;
  'output:closed': void;
}
interface Outgoing extends OutputEvents {
  'prompt:ready': Record<string, never>;
  'stage:applied': Applied;
  'screen:stats': ScreenStats;
  'output:set': Message;
  'prompt:probe': Record<string, never>;
}
type WriteHook = (key: string) => void;
type Notice = HTMLElement & {_dismissTimer?: ReturnType<typeof setTimeout>};

// 基础工具：封装 Tauri API（withGlobalTauri 模式）

export const invoke: Invoke = <T>(cmd: string, args: object = {}) => window.__TAURI__!.core.invoke<T>(cmd, args);
export const listen = <K extends keyof Incoming>(
  event: K, handler: (event: {payload: Incoming[K]}) => void
) => window.__TAURI__!.event.listen(event, handler);
export const emit = <K extends keyof Outgoing>(event: K, payload: Outgoing[K]) =>
  window.__TAURI__!.event.emit(event, payload);
/** 兼容旧调用：emit 本身已返回 Promise */
export const emitAsync = emit;
export const convertFileSrc = (p: string) => window.__TAURI__!.core.convertFileSrc(p);

export async function pickFiles(extensions: (string | {name?: string; extensions: string[]})[], title = '选择文件') {
  // extensions: 字符串数组 或 [{ extensions: [...] }] 混合形式
  const flat = (extensions || [])
    .flatMap((e) => (typeof e === 'string' ? [e] : (e.extensions || [])));
  try {
    const r = await invoke('pick_files', { title, extensions: flat });
    return Array.isArray(r) ? r : [];
  } catch (err) {
    toast('打开文件选择器失败：' + err);
    return [];
  }
}

/** 写一条应用日志到 data/logs/app-YYYY-MM-DD.log（异步不阻塞 UI，失败静默忽略） */
export function appLog(level: string, tag: string, message: unknown) {
  try {
    const fn = window.__TAURI__?.core?.invoke;
    if (typeof fn === 'function') {
      fn('app_log', {
        level: String(level || 'INFO'),
        tag: String(tag || 'ui'),
        message: String(message ?? ''),
      }).catch(() => {});
    }
  } catch { /* ignore */ }
}

/** 底部提示条 */
export function toast(msg: string, ms = 4000) {
  let box = document.getElementById('sp-toast-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'sp-toast-box';
    document.body.appendChild(box);
  }
  // 合并连按产生的重复提示。音量和导出进度有独立生命周期，不参与淘汰。
  const notices = [...box.querySelectorAll<Notice>('.sp-notice')];
  const text = String(msg);
  const existing = notices.find(el => el.textContent === text);
  const t: Notice = existing || document.createElement('div');
  if (!existing && notices.length >= 2) notices[0].remove();
  t.className = 'sp-toast sp-notice';
  t.textContent = text;
  box.appendChild(t);
  clearTimeout(t._dismissTimer);
  t._dismissTimer = setTimeout(() => t.remove(), ms);
}

export function fmtTime(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtTimeLong(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function esc(s: unknown) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]!));
}

export function fileName(p: string) {
  return String(p).replace(/\\/g, '/').split('/').pop() || p;
}

export function fileExt(p: string) {
  const n = fileName(p);
  const i = n.lastIndexOf('.');
  return i < 0 ? '' : n.slice(i + 1).toLowerCase();
}

export function lsGet(key: string, fallback: unknown): unknown {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

const lsMemo = new Map<string, {raw: string; val: unknown}>(); // key → { raw, val }

/**
 * 同 lsGet，但原始字符串未变时复用上次解析结果（定时器热路径用，避免反复 JSON.parse 整个节目单）
 * 返回值是共享对象：调用方只读，需要修改请先拷贝
 */
export function lsGetCached(key: string, fallback: unknown): unknown {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const hit = lsMemo.get(key);
    if (hit && hit.raw === raw) return hit.val;
    const val: unknown = JSON.parse(raw);
    lsMemo.set(key, { raw, val });
    return val;
  } catch {
    return fallback;
  }
}

let lsWriteHook: WriteHook | null = null;
/** 主窗口挂上：每次 lsSet 后通知落盘（见 store-sync.js） */
export function setLsWriteHook(fn: WriteHook | null) { lsWriteHook = fn; }

/** @returns {boolean} 是否写入成功 */
export function lsSet(key: string, val: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
    lsWriteHook?.(key);
    return true;
  } catch (err) {
    const name = (err as {name?: string} | null)?.name || '';
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      console.warn('[lsSet] QuotaExceeded', key);
    }
    return false;
  }
}

/** 估算 localStorage 已用字符数（粗略） */
export function lsApproxBytes() {
  let n = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      n += (k?.length || 0) + (localStorage.getItem(k!)?.length || 0);
    }
  } catch { /* ignore */ }
  return n * 2; // UTF-16
}

// 音频：常见消费级 + 广播/苹果格式；后端 Symphonia 解码（m4a 含 moov 在尾）
export const AUDIO_EXT = [
  'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'wma', 'opus',
  'm4b', 'aiff', 'aif', 'aifc', 'caf', 'mp2', 'mp1', 'ac3', 'amr',
];
// 视频：WebView 原生 mp4/webm/mov；其余容器在本机有 ffmpeg 时自动转封装/转码为 mp4 缓存
export const VIDEO_EXT = [
  'mp4', 'webm', 'm4v', 'mov', 'mkv', 'avi',
  'wmv', 'flv', 'f4v', 'ts', 'm2ts', 'mts', 'mpg', 'mpeg', 'mpe', '3gp', '3g2',
  'asf', 'vob', 'divx', 'xvid', 'rm', 'rmvb',
];
export const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'];
export const PPT_EXT = ['pptx'];
export const PDF_EXT = ['pdf'];

/** 根据扩展名判断节目类型 */
export function detectMediaType(path: string): 'audio' | 'video' | 'image' | 'ppt' | 'pdf' | null {
  const ext = fileExt(path);
  if (AUDIO_EXT.includes(ext)) return 'audio';
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (PPT_EXT.includes(ext)) return 'ppt';
  if (PDF_EXT.includes(ext)) return 'pdf';
  return null;
}
