// 桌面端与画面共用版本队列。浏览器演练沿用模拟命令。
import { invoke } from './util.js';
import { applyStage, audioTarget, mixer } from './stage-bus.js';

// 只让明确针对正在加载曲目的操作等待它的回执。换曲、停止或切出后失效。
let loading = null;
let intent = 0;
export function invalidateAudioLoad() {
  loading = null;
  intent++;
}

export function trackAudioLoad(play) {
  invalidateAudioLoad();
  const token = intent;
  const {bus} = audioTarget();
  const selection = mixer.selection_revision;
  const result = play();
  const ready = result.then(audio =>
    token === intent && selection === mixer.selection_revision && bus === audioTarget().bus &&
    (!window.__TAURI_INTERNALS__ || (audio && audio.session === audioTarget().session)),
    () => false);
  loading = ready;
  ready.then(() => { if (loading === ready) loading = null; });
  return result;
}

export function pendingAudioLoad() { return loading; }

let volumeSeq = 0;
export async function sendAudioVolume(v) {
  const seq = ++volumeSeq;
  const token = intent;
  if (loading && (!await loading || token !== intent || seq !== volumeSeq)) return;
  return audioCommand('audio_set_volume', {v});
}

// 切出或撤回后仍将自然结束交还给正确的节目单或曲库。
const sources = new Map();
export function audioSource(session, fallback) {
  const source = sources.get(session) || fallback;
  sources.clear();
  if (session) sources.set(session, source);
  return source;
}

export function audioCommand(command, {playSource, selectTrack, stepTrack, userStop, ...args} = {}) {
  if (!window.__TAURI_INTERNALS__) return invoke(command, args);
  return applyStage({
    previewRevision: mixer.preview_revision,
    audio: { ...args, action: command.slice(6), ...audioTarget() },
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

let endedSession;
export function acceptAudioEnd(payload) {
  if (!window.__TAURI_INTERNALS__) return true;
  if (!payload?.session || mixer.audio_preview || payload.session !== mixer.audio_live?.session ||
      endedSession === payload.session) return false;
  endedSession = payload.session;
  return true;
}
