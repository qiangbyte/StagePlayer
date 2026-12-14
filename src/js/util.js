// 基础工具：封装 Tauri API（withGlobalTauri 模式）

export const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);
export const listen = (event, handler) => window.__TAURI__.event.listen(event, handler);
export const emit = (event, payload) => window.__TAURI__.event.emit(event, payload);
/** 兼容旧调用：emit 本身已返回 Promise */
export const emitAsync = emit;
export const convertFileSrc = (p) => window.__TAURI__.core.convertFileSrc(p);

export async function pickFiles(extensions, title = '选择文件') {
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
export function appLog(level, tag, message) {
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
export function toast(msg, ms = 4000) {
  let box = document.getElementById('sp-toast-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'sp-toast-box';
    document.body.appendChild(box);
  }
  // 合并连按产生的重复提示。音量和导出进度有独立生命周期，不参与淘汰。
  const notices = [...box.querySelectorAll('.sp-notice')];
  const text = String(msg);
  const existing = notices.find(el => el.textContent === text);
  const t = existing || document.createElement('div');
  if (!existing && notices.length >= 2) notices[0].remove();
  t.className = 'sp-toast sp-notice';
  t.textContent = text;
  box.appendChild(t);
  clearTimeout(t._dismissTimer);
  t._dismissTimer = setTimeout(() => t.remove(), ms);
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtTimeLong(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function fileName(p) {
  return String(p).replace(/\\/g, '/').split('/').pop() || p;
}

export function fileExt(p) {
  const n = fileName(p);
  const i = n.lastIndexOf('.');
  return i < 0 ? '' : n.slice(i + 1).toLowerCase();
}

export function lsGet(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

const lsMemo = new Map(); // key → { raw, val }

/**
 * 同 lsGet，但原始字符串未变时复用上次解析结果（定时器热路径用，避免反复 JSON.parse 整个节目单）
 * 返回值是共享对象：调用方只读，需要修改请先拷贝
 */
export function lsGetCached(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const hit = lsMemo.get(key);
    if (hit && hit.raw === raw) return hit.val;
    const val = JSON.parse(raw);
    lsMemo.set(key, { raw, val });
    return val;
  } catch {
    return fallback;
  }
}

let lsWriteHook = null;
/** 主窗口挂上：每次 lsSet 后通知落盘（见 store-sync.js） */
export function setLsWriteHook(fn) { lsWriteHook = fn; }

/** @returns {boolean} 是否写入成功 */
export function lsSet(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
    lsWriteHook?.(key);
    return true;
  } catch (err) {
    const name = err?.name || '';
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
      n += (k?.length || 0) + (localStorage.getItem(k)?.length || 0);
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
export function detectMediaType(path) {
  const ext = fileExt(path);
  if (AUDIO_EXT.includes(ext)) return 'audio';
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (PPT_EXT.includes(ext)) return 'ppt';
  if (PDF_EXT.includes(ext)) return 'pdf';
  return null;
}
