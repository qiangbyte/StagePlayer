// 音频 · 音量渐变 / 引擎推子（从 audio.js 拆出）

import { invoke } from './util.js';

let engineVol = 0.9;
let fadeGen = 0;
let fadeTimer = null;
let syncVolReadout = () => {};

export function bindTransportHost(h) {
  if (typeof h?.syncVolReadout === 'function') syncVolReadout = h.syncVolReadout;
}

export function getEngineVol() {
  return engineVol;
}

export function setEngineVolState(v) {
  engineVol = Math.max(0, Math.min(1, Number(v) || 0));
}

export function cancelFade() {
  fadeGen += 1;
  if (fadeTimer) {
    clearInterval(fadeTimer);
    fadeTimer = null;
  }
}

export function setEngineVol(v) {
  engineVol = Math.max(0, Math.min(1, v));
  // 演出稳定性：音量 IPC 失败不打断播放，仅静默重试一次
  invoke('audio_set_volume', { v: engineVol }).catch(() => {
    setTimeout(() => {
      invoke('audio_set_volume', { v: engineVol }).catch(() => {});
    }, 80);
  });
  syncVolReadout();
}

/** 音量渐变到目标；durationSec<=0 则立刻到位 */
export function fadeTo(target, durationSec) {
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
  return new Promise((resolve) => {
    fadeTimer = setInterval(() => {
      if (gen !== fadeGen) {
        clearInterval(fadeTimer);
        fadeTimer = null;
        resolve();
        return;
      }
      i += 1;
      setEngineVol(from + (to - from) * (i / steps));
      if (i >= steps) {
        clearInterval(fadeTimer);
        fadeTimer = null;
        setEngineVol(to);
        resolve();
      }
    }, dt);
  });
}

export function isFading() {
  return !!fadeTimer;
}

export function getFadeGen() {
  return fadeGen;
}
