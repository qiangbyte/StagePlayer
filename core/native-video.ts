import type { NativeVideoFrame } from './stage.js';
import { invoke } from './util.js';

// native_video.rs 在 JPEG 前写入一行 JSON。请求失败时没有解码时钟。
interface NativeHeader {
  revision: number;
  serial: number;
  publishedMs: number;
  t: number;
  d: number;
  ended: boolean;
  paused: boolean;
  error: string | null;
}
export type NativeReport = {path: string; frame: number; preview: boolean} & (
  | NativeHeader
  | {error: string; paused: true}
);

// 每个窗口最多一条在途请求，落后的窗口直接跳到最新帧。
export function mountNativeVideo(
  stage: HTMLElement, source: NativeVideoFrame,
  report?: (value: NativeReport) => void,
  present?: (image: HTMLImageElement, serial: number, publishedMs: number) => void,
  onError?: (message: string) => void
) {
  const frame = source.nativeFrame;
  const preview = !!source.nativePreview;
  const img = document.createElement('img');
  img.className = 'out-fit';
  img.alt = '';
  if (report) {
    const poster = document.createElement('div');
    poster.className = 'out-video-poster';
    img.classList.add('out-preview-video');
    const row = document.createElement('div');
    row.className = 'out-video-status';
    poster.append(img, row);
    stage.appendChild(poster);
    for (const name of ['out-video-time','out-video-remain']) {
      const badge = document.createElement('div');
      badge.className = name;
      row.appendChild(badge);
    }
  } else stage.appendChild(img);
  let after = 0, url: string | undefined, previous: string | undefined, lastReport = 0;
  const decoder = new TextDecoder();
  const revokeCurrent = () => {
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
  };
  async function pull() {
    if (!img.isConnected) {
      revokeCurrent();
      return;
    }
    const started = performance.now();
    let delay = 25;
    try {
      const bytes = new Uint8Array(await invoke('video_frame', {frame, preview, after}));
      if (!img.isConnected) return;
      const split = bytes.indexOf(10);
      if (split < 0) throw Error('无效视频帧');
      const state: NativeHeader = JSON.parse(decoder.decode(bytes.subarray(0, split)));
      if (state.serial && state.serial !== after) {
        const serial = state.serial;
        const next = URL.createObjectURL(new Blob([bytes.subarray(split + 1)], {type:'image/jpeg'}));
        img.src = next;
        revokeCurrent();
        url = next;
        if (present) {
          await img.decode();
          if (!img.isConnected) return;
          present(img, serial, state.publishedMs);
          delay = Math.max(0, 25 - (performance.now() - started));
        }
        after = serial;
      }
      const key = [state.revision,state.paused,state.ended,state.error].join('/');
      if (key !== previous || (!state.paused && performance.now() - lastReport > 150)) {
        if (!report && state.error && key !== previous) onError?.(state.error);
        report?.({...state, path:source.path, frame, preview});
        previous = key;
        lastReport = performance.now();
      }
      if (state.paused && state.serial) delay = 100;
    } catch (err) {
      // 切到新帧号后，旧画面停在最后一帧，不当成播放失败。
      if (String(err).includes('视频已切换')) return;
      if (img.isConnected && previous !== 'error') {
        if (!report) onError?.(String(err));
        report?.({path:source.path,frame,preview,error:String(err),paused:true});
        previous = 'error';
      }
      delay = 250;
    } finally {
      if (img.isConnected) setTimeout(pull, delay);
      else revokeCurrent();
    }
  }
  pull();
}
