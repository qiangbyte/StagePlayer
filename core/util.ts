import type { RemoteStatus } from './remote-main.js';
import type { LanStatus } from './lan-sync.js';
import type { SystemVolume, Track, PackSettings, StemProgress } from './audio-types.js';
import type { OutputEvents } from './render.js';
import type { Applied, AudioAction, AudioArgs, Message, Mixer, Receipt, Request } from './stage.js';
import type { StorePatch } from './store-sync.js';
import type { ScreenStats } from './screens.js';

export interface PluginInfo { id: string; name: string; version: string; reads: boolean }

export interface StartupCommands {
  store_load: {args: Record<string, never>; result: string};
  store_backup: {args: {json: string; tag: string}; result: void};
}

export interface Probes {
  existing_files: {args: {paths: string[]}; result: string[]};
  ensure_pptx: {args: {path: string}; result: string};
  parse_pptx: {args: {path: string; lyricsOnly?: boolean; phase?: 'preview' | 'rasters'; outputSize?: [number, number]}; result: import('./render.js').Presentation};
  list_monitors: {args: undefined; result: import('./venue.js').Monitor[]};
  list_audio_output_devices: {args: undefined; result: {index: number; name: string; is_default: boolean}[]};
  ffmpeg_available: {args: undefined; result: boolean};
  lyric_asr_status: {args: undefined; result: {ready: boolean; path: string; message: string}};
  output_window_is_open: {args: undefined; result: boolean};
  songdb_status: {args: undefined; result: {available: boolean; path: string; songCount: number; authorCount: number}};
}
export interface SongHit {id: number; name: string; authorId: number; authorName: string; lang: number; preview: string}
export interface SongDetail extends Omit<SongHit, 'preview'> {content: string; lyricist: string; composer: string}
export interface MicInput {index: number; name: string; maxChannels: number; max_channels?: number; isDefault: boolean; is_default?: boolean}
interface UpdateConfig {currentVersion: string; repoUrl: string; hasToken: boolean; autoCheck: boolean}
interface RefineModelStatus {senseVoiceReady: boolean; punctReady: boolean; senseVoicePath: string; punctPath: string; message: string}
interface Invoke {
  (command: 'spl_set_params', args: {response: string; calOffset: number}): Promise<void>;
  (command: 'spl_start', args: {deviceIndex: number | null; channel: number}): Promise<void>;
  (command: 'spl_stop' | 'quit_app'): Promise<void>;
  (command: 'close_request_handled', args: {active: boolean}): Promise<void>;
  (command: 'open_output_window', args: {monitorIndex: number | null}): Promise<void>;
  (command: 'place_output_on_monitor', args: {index: number; fullscreen: boolean}): Promise<import('./venue.js').Monitor>;
  (command: 'updater_download_and_apply', args: {downloadUrl: string; sha256Url: string | null; assetName: string | null}): Promise<void>;
  (command: 'updater_get_config'): Promise<UpdateConfig>;
  (command: 'updater_save_config', args: {input: {repoUrl: string; token: string | null; autoCheck: boolean}}): Promise<UpdateConfig>;
  (command: 'updater_check'): Promise<import('./updater.js').Update>;
  (command: 'output_window_is_open'): Promise<boolean>;
  (command: 'app_open_log_dir' | 'store_export'): Promise<string>;
  (command: 'songdb_authors', args: {lang: number}): Promise<import('./song-db-ui.js').Author[]>;
  (command: 'songdb_set_file', args: {srcPath: string; copyLocal: boolean}): Promise<Probes['songdb_status']['result']>;
  (command: 'export_lyrics_pptx', args: {path: string; slides: import('./song-db-ui.js').Slide[]; theme: string}): Promise<string>;
  (command: 'generate_lyrics_pptx_local', args: {fileName: string; slides: import('./song-db-ui.js').Slide[]; theme: string}): Promise<string>;
  (command: 'media_library_dir'): Promise<string>;
  (command: 'bg_assets_dir'): Promise<string>;
  (command: 'list_media_files', args: {kind: string}): Promise<import('./media-bg-picker.js').Media[]>;
  (command: 'ai_generate_bg_image', args: {prompt: string}): Promise<{path: string; prompt: string}>;
  (command: 'search_song_scores', args: {keyword: string}): Promise<{title: string; img: string; hymnal: string; word?: string}[]>;
  (command: 'score_fetch_png_base64', args: {img: string}): Promise<string>;
  (command: 'score_save_image', args: {img: string; destPath: string}): Promise<string>;
  (command: 'score_image_to_lyrics_ai', args: {img: string; title: string; hymnal: string}): Promise<{text: string; title: string; hymnal: string; lyricist?: string; singer?: string; img: string; rawLines: string[]; scorePath: string | null; imageDataUrl: string; source: string; warning: string | null; cues: unknown[]}>;
  (command: 'ai_recall_lyrics', args: {title: string}): Promise<{text: string; title: string | null; artist: string | null; lyricist: string | null; singer: string | null}>;
  (command: 'ai_settings_get'): Promise<import('./ai-settings.js').AiState>;
  (command: 'ai_settings_set', args: {input: import('./ai-settings.js').AiInput}): Promise<import('./ai-settings.js').AiState>;
  (command: 'ai_cancel' | 'transcribe_cancel'): Promise<void>;
  (command: 'ai_summarize', args: {text: string; prompt: string; vendor: string}): Promise<string>;
  (command: 'ai_refine', args: {text: string; summary: string; instruction: string; vendor: string}): Promise<string>;
  (command: 'transcribe_file', args: {path: string; language: string}): Promise<{durationSec: number; elapsedSec: number; chunks: number; paragraphs: {start: number; text: string}[]}>;
  (command: 'extract_doc_text', args: {path: string}): Promise<{title: string; text: string; kind: string; chars: number}>;
  (command: 'transcribe_write_text', args: {id: string; text: string}): Promise<void>;
  (command: 'transcribe_read_text', args: {id: string}): Promise<string>;
  (command: 'transcribe_delete_text', args: {id: string}): Promise<void>;
  (command: 'transcribe_search_text', args: {ids: string[]; query: string}): Promise<string[]>;
  (command: 'songdb_status'): Promise<Probes['songdb_status']['result']>;
  (command: 'dictation_start', args: {deviceIndex: number | null; channel: number}): Promise<void>;
  (command: 'dictation_stop'): Promise<void>;
  (command: 'dictation_refine_status' | 'dictation_ensure_refine_model'): Promise<RefineModelStatus>;
  (command: 'dictation_polish_text', args: {text: string}): Promise<string>;
  (command: 'songdb_search', args: {query: string | null; authorId?: number | null; lang: number; searchLyrics: boolean; titleOnly?: boolean; limit: number}): Promise<SongHit[]>;
  (command: 'songdb_get', args: {songId: number}): Promise<SongDetail>;
  (command: 'service_file_digest', args: {path: string}): Promise<string>;
  (command: 'spl_list_inputs'): Promise<MicInput[]>;
  (command: 'lyric_follow_stop'): Promise<void>;
  (command: 'lyric_follow_sync', args: {index: number}): Promise<void>;
  (command: 'lyric_follow_start', args: {lines: {text: string; songId: number; isTitle: boolean; sectionType: string}[]; startIndex: number; deviceIndex: number | null; channel: number; refChannel: number | null}): Promise<void>;
  (command: 'lyric_asr_status' | 'lyric_asr_ensure_model'): Promise<Probes['lyric_asr_status']['result']>;
  <K extends keyof Probes>(command: K, args: Probes[K]['args']): Promise<Probes[K]['result']>;
  (command: 'karaoke_cancel'): Promise<void>;
  (command: 'vocal_cancel_export', args: {path: string; savePath: string; duration: number}): Promise<void>;
  (command: 'copy_file', args: {src: string; dst: string}): Promise<number>;
  (command: 'bible_list_versions'): Promise<import('./bible-data.js').Version[]>;
  (command: 'bible_load_version', args: {versionId: string}): Promise<import('./bible-data.js').BibleData>;
  (command: 'bible_import_db_files', args: {paths: string[]}): Promise<number>;
  (command: 'ocr_status'): Promise<{ready: boolean; message: string}>;
  (command: 'ocr_image', args: {bytes: Uint8Array}): Promise<string>;
  (command: 'list_monitors'): Promise<Probes['list_monitors']['result']>;
  (command: 'set_output_always_on_top', args: {onTop: boolean}): Promise<void>;
  (command: 'remote_status' | 'remote_start'): Promise<RemoteStatus>;
  (command: 'remote_stop'): Promise<void>;
  (command: 'remote_register_thumb_files' | 'remote_register_thumb_data', args: {entries: [string, string][]}): Promise<void>;
  (command: 'lan_sync_register_media', args: {path: string}): Promise<string>;
  (command: 'lan_sync_stage_image', args: {dataUrl: string}): Promise<string>;
  (command: 'lan_sync_broadcast', args: {msgJson: string; isOutput: boolean; black: boolean | null; clearSub?: boolean}): Promise<number>;
  (command: 'lan_sync_start_master', args: {pin: string | null; name: string | null}): Promise<LanStatus>;
  (command: 'lan_sync_stop_master' | 'lan_sync_status'): Promise<LanStatus>;
  (command: 'lan_sync_discover'): Promise<{name: string; ip: string; port: number; hasPin: boolean; version: string}[]>;
  (command: 'lan_sync_temp_pack_path'): Promise<string>;
  (command: 'lan_sync_stage_pack', args: {path: string; name: string}): Promise<{name: string; size: number; packId: string}>;
  (command: 'lan_sync_pull_pack', args: {host: string; port: number; pin: string | null}): Promise<string>;
  (command: 'ensure_playable_video' | 'media_url', args: {path: string}): Promise<string>;
  (command: 'media_warm', args: {path: string}): Promise<void>;
  (command: 'probe_audio_start', args: {path: string}): Promise<void>;
  (command: 'measure_track', args: {path: string}): Promise<[number, number]>;
  (command: 'duplicate_media', args: {paths: string[]}): Promise<string[][]>;
  (command: 'make_video_thumb' | 'make_image_thumb', args: {path: string}): Promise<string | null>;
  (command: 'audio_state'): Promise<import('./stage.js').AudioState>;
  (command: 'system_volume_get', args?: {deviceName?: string | null}): Promise<SystemVolume>;
  (command: 'system_volume_set', args: {v: number; deviceName?: string | null}): Promise<SystemVolume>;
  (command: 'list_audio_output_devices'): Promise<Probes['list_audio_output_devices']['result']>;
  (command: 'stem_cancel'): Promise<void>;
  (command: 'stem_job_status'): Promise<Required<StemProgress>>;
  (command: 'stem_get_instrumental' | 'stem_ensure_instrumental', args: {path: string}): Promise<{ready: boolean; instrumentalPath: string | null; message: string}>;
  (command: 'audio_pack_import', args: {path: string}): Promise<{mediaRoot: string; library: Track[]; settings?: PackSettings; message: string; imported: number; missing: number}>;
  (command: 'audio_pack_export', args: {req: {dest: string; library: Track[]; settings: PackSettings; includeStems: boolean}}): Promise<string>;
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
  (command: 'pick_program_folder', args: {recursive:boolean}): Promise<{root:string;files:string[];versions?:string[];skipped:number}|null>;
  (command: 'refresh_program_folder', args: {root:string;recursive:boolean}): Promise<{root:string;files:string[];versions?:string[];skipped:number}>;
  (command: 'pick_files', args: {title: string; extensions: string[]}): Promise<string[]>;
  <K extends keyof StartupCommands>(command: K, args: StartupCommands[K]['args']): Promise<StartupCommands[K]['result']>;
  (command: 'store_save', args: {patch: StorePatch; backup: boolean}): Promise<number>;
  (command: 'store_save', args: {json: string; backup: boolean}): Promise<void>;
  (command: 'video_frame', args: {frame: number; preview: boolean; after: number}): Promise<ArrayBuffer>;
  (command: 'set_prompt_window', args: {monitorIndex: number | null}): Promise<void>;
}

export interface Incoming extends OutputEvents {
  'ppt:page-ready': [string,number,string];
  'main:close-requested': boolean;
  'spl:tick': import('./spl.js').Tick;
  'sp-update-progress': {percent: number; total: number; downloaded: number; phase: string; message: string};
  'sp-summary': {kind: 'delta' | 'start' | 'progress' | 'done' | 'error' | 'cancelled'; text?: string; message?: string; percent?: number};
  'sp-transcribe': {message: string; percent: number} & (
    {phase: 'para'; text: string; start: number} |
    {phase: 'prepare' | 'download' | 'progress' | 'done' | 'error' | 'cancelled'; text: string | null; start: number | null}
  );
  'sp-dictation': {kind: 'refining' | 'download' | 'refined' | 'stop' | 'input' | 'level' | 'partial' | 'final' | 'start' | 'error'; percent?: number; rmsDb?: number; text?: string; message?: string};
  'sp-lyric-follow': {kind: 'input' | 'level' | 'partial' | 'start' | 'download' | 'armed' | 'jump' | 'error' | 'stop'; text?: string; rmsDb?: number; percent?: number; message?: string; index?: number};
  'remote:cmd': import('./remote-main.js').RemoteCommand;
  'sp-remote-status': import('./remote-main.js').PeerStatus;
  'sp:program-changed': void;
  'lan-sync:clients': number;
  'lan-sync:refresh': void;
  'lan-sync:caption': import('./lan-caption.js').CaptionEvent;
  'stage:recover': void;
  'karaoke-progress': number;
  'sp-stem-progress': Required<StemProgress>;
  'sp-audio-device-fallback': string;
  'sp-audio-error': string;
  'sp-audio-ended': {path: string; session: number};
  'sp-audio-pack': {phase: string; message: string; current: number; total: number; percent: number};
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
  'sp-remote-state': import('./remote-main.js').RemoteState;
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
export function mediaSrc(s: string) {
  if (!s || /^(https?:|data:|blob:|asset:)/i.test(s)) return s;
  return convertFileSrc(s);
}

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

/** 仅用于卡片显示，保留原名供搜索和悬停核对。 */
export function mediaCaption(label:string) {
  return label.replace(/^[a-f0-9]{16,64}_(?=.)/i,'')
    .replace(/\.(mp3|wav|ogg|flac|aac|m4a|opus|wma|mp4|mov|mkv|webm|avi|m4v|wmv)$/i,'') || label;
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
