import type { AudioAction, AudioArgs } from './stage.js';

type Source = 'program' | 'library';
type Options = AudioArgs & { playSource?: Source };
type PlayOptions = Pick<Options, 'playSource' | 'deviceName' | 'deviceIndex' | 'startAt'
  | 'repeatAt' | 'vocalCancel' | 'volume' | 'paused'> & {path: string};
type AudioCall =
  | ['audio_play', PlayOptions]
  | ['audio_seek', {t: number}]
  | ['audio_repeat', {repeatAt: number | null}]
  | ['audio_set_volume', {v: number}]
  | ['audio_set_vocal_cancel', {on: boolean}]
  | ['audio_pause' | 'audio_resume' | 'audio_stop'];

// 桌面端与画面共用版本队列。浏览器演练沿用模拟命令。
import { invoke } from './util.js';
import { applyStage, mixer } from './stage-bus.js';

// 切出或撤回后仍将自然结束交还给正确的节目单或曲库。
const sources = new Map<number, Source>();
export function audioSource(session: number, fallback: Source) {
  const source = sources.get(session) || fallback;
  sources.clear();
  if (session) sources.set(session, source);
  return source;
}

export function audioCommand(...args: AudioCall): Promise<unknown>;
export function audioCommand(command: `audio_${AudioAction}`, {playSource, ...args}: Options = {}) {
  if (!window.__TAURI_INTERNALS__) return invoke(command, args);
  const preview = mixer.manual || mixer.pending || mixer.frozen || !!mixer.audio_preview;
  const session = (mixer.audio_preview || mixer.audio_live)?.session || 0;
  return applyStage({
    previewRevision: mixer.preview_revision,
    audio: { ...args, action: command.slice(6) as AudioAction, bus: preview ? 'pvw' : 'pgm', session },
  }).then(state => {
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
export function acceptAudioEnd(payload?: {session: number} | null) {
  if (!window.__TAURI_INTERNALS__) return true;
  if (!payload?.session || mixer.audio_preview || payload.session !== mixer.audio_live?.session ||
      endedSession === payload.session) return false;
  endedSession = payload.session;
  return true;
}
