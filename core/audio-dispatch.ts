import type { AudioAction, AudioArgs } from './stage.js';

type DispatchFlags = { selectTrack?: boolean; stepTrack?: boolean; userStop?: boolean };
type Source = 'program' | 'library';
type Options = AudioArgs & DispatchFlags & { playSource?: Source };
type PlayOptions = Pick<Options, 'playSource' | 'selectTrack' | 'stepTrack' | 'deviceName' | 'deviceIndex' | 'startAt'
  | 'repeatAt' | 'vocalCancel' | 'volume' | 'paused'> & {path: string};
type AudioCall =
  | ['audio_play', PlayOptions]
  | ['audio_seek', {t: number}]
  | ['audio_repeat', {repeatAt: number | null}]
  | ['audio_set_volume', {v: number}]
  | ['audio_set_vocal_cancel', {on: boolean}]
  | ['audio_stop', Pick<DispatchFlags, 'userStop'>?]
  | ['audio_pause' | 'audio_resume'];

// 桌面端与画面共用版本队列。浏览器演练沿用模拟命令。
import { invoke } from './util.js';
import { applyStage, audioTarget, mixer } from './stage-bus.js';

// 只让明确针对正在加载曲目的操作等待它的回执。换曲、停止或切出后失效。
let loading: Promise<boolean> | null = null;
let intent = 0;
export function invalidateAudioLoad() {
  loading = null;
  intent++;
}

export function trackAudioLoad<T>(play: () => Promise<T>): Promise<T> {
  invalidateAudioLoad();
  const token = intent;
  const {bus} = audioTarget();
  const selection = mixer.selection_revision;
  const result = play();
  const ready = result.then(audio =>
    token === intent && selection === mixer.selection_revision && bus === audioTarget().bus &&
    (!window.__TAURI_INTERNALS__ || Boolean(audio && typeof audio === 'object' && 'session' in audio && (audio as {session: number}).session === audioTarget().session)),
    () => false);
  loading = ready;
  ready.then(() => { if (loading === ready) loading = null; });
  return result;
}

export function pendingAudioLoad() { return loading; }

let volumeSeq = 0;
export async function sendAudioVolume(v: number) {
  const seq = ++volumeSeq;
  const token = intent;
  if (loading && (!await loading || token !== intent || seq !== volumeSeq)) return;
  return audioCommand('audio_set_volume', {v});
}

// 切出或撤回后仍将自然结束交还给正确的节目单或曲库。
const sources = new Map<number, Source>();
export function audioSource(session: number, fallback: Source) {
  const source = sources.get(session) || fallback;
  sources.clear();
  if (session) sources.set(session, source);
  return source;
}

export function audioCommand(...args: AudioCall): Promise<unknown>;
export function audioCommand(command: `audio_${AudioAction}`, {playSource, selectTrack, stepTrack, userStop, ...args}: Options = {}) {
  if (!window.__TAURI_INTERNALS__) return invoke(command, args);
  return applyStage({
    previewRevision: mixer.preview_revision,
    audio: { ...args, action: command.slice(6) as AudioAction, ...audioTarget() },
  }, undefined, {selectTrack, stepTrack, userStop}).then(state => {
    if (!state) throw Error('音频操作未执行');
    const audio = state.audio_preview || state.audio_live;
    if (playSource && audio) {
      sources.set(audio.session, playSource);
      for (const id of sources.keys()) {
        if (id !== audio.session && id !== state.audio_live?.session) sources.delete(id);
      }
    }
    return audio;
  });
}

let endedSession: number | undefined;
type End = {session: number; path?: string | null};
let deferred: End | undefined;

// 预监期间控件显示的是另一条轨道，先按直播会话核对。撤回时引擎可能已清空 path。
export function takeDeferredEnd() {
  const end = deferred;
  deferred = undefined;
  return end && acceptAudioEnd(end) ? end : undefined;
}

export function acceptAudioEnd(payload?: End | null) {
  if (!window.__TAURI_INTERNALS__) return true;
  const live = mixer.audio_live;
  if (!payload?.session || payload.session !== live?.session || endedSession === payload.session ||
      (payload.path && live.path && payload.path !== live.path)) return false;
  if (mixer.audio_preview) {
    deferred = payload;
    return false;
  }
  endedSession = payload.session;
  return true;
}
