import { audioCommand } from './audio-dispatch.js';
// 音频 · 音量渐变 / 引擎推子（从 audio.js 拆出）

let engineVol = 0.9;
let fadeGen = 0;
let fadeTimer: number | null = null;
let finishFade: (() => void) | null = null;
let syncVolReadout = () => {};

export function bindTransportHost(h: {syncVolReadout(): void}) {
  if (typeof h?.syncVolReadout === 'function') syncVolReadout = h.syncVolReadout;
}

export function getEngineVol() {
  return engineVol;
}

export function setEngineVolState(v: number) {
  engineVol = Math.max(0, Math.min(1, Number(v) || 0));
}

export function cancelFade() {
  fadeGen += 1;
  // 被推子或切歌中断时也要唤醒等待者，由代次检查阻止旧的暂停。
  finishFade?.();
}

export function setEngineVol(v: number) {
  engineVol = Math.max(0, Math.min(1, v));
  // 冲突或过期后不能把旧音量重放到新会话。
  audioCommand('audio_set_volume', { v: engineVol }).catch(() => {});
  syncVolReadout();
}

/** 音量渐变到目标；durationSec<=0 则立刻到位 */
export function fadeTo(target: number, durationSec: number) {
  cancelFade();
  const gen = fadeGen;
  const to = Math.max(0, Math.min(1, target));
  if (!(durationSec > 0)) {
    setEngineVol(to);
    return Promise.resolve();
  }
  const from = engineVol;
  const steps = Math.max(6, Math.ceil(durationSec * 20));
  const dt = (durationSec * 1000) / steps;
  let i = 0;
  return new Promise<void>((resolve) => {
    finishFade = () => {
      clearInterval(fadeTimer!);
      fadeTimer = null;
      finishFade = null;
      resolve();
    };
    fadeTimer = setInterval(() => {
      if (gen !== fadeGen) return;
      i += 1;
      setEngineVol(i >= steps ? to : from + (to - from) * (i / steps));
      if (i >= steps && gen === fadeGen) finishFade!();
    }, dt);
  });
}

export function isFading() {
  return !!fadeTimer;
}

export function getFadeGen() {
  return fadeGen;
}
