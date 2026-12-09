// 节目单 · 走台计时 / 剩余时间 LED（从 program.js 拆出）

import { getAudioSnapshot } from './audio.js';
import { getLiveVideoProgress } from './output-main.js';

let curEvent = () => null;
let getActiveItemId = () => null;
let save = () => {};

export function bindTickHost(h) {
  curEvent = h.curEvent;
  getActiveItemId = h.getActiveItemId;
  save = h.save;
}

let walkSaveTimer = 0;

/** 列表行上的「还剩多久播完」LED 倒计时（音频 + 视频，视频跟输出进度时钟） */
export function syncItemRemain() {
  const activeId = getActiveItemId();
  const item = curEvent()?.items.find((i) => i.id === activeId);
  const snap = getAudioSnapshot();
  const vLive = getLiveVideoProgress();
  document.querySelectorAll('.pg-remain').forEach((el) => {
    const row = el.closest('.pg-item');
    const id = row?.dataset.id;
    let remainSec = -1;
    let playing = false;

    if (item?.type === 'audio' && id === item.id && snap.path === item.path && snap.duration > 0) {
      remainSec = Math.floor(Math.max(0, snap.duration - snap.pos));
      playing = !!snap.playing;
    } else if (
      item?.type === 'video'
      && id === item.id
      && vLive
      && vLive.path === item.path
      && vLive.d > 0
    ) {
      remainSec = Math.floor(Math.max(0, vLive.d - vLive.t));
      playing = !!vLive.playing;
    }

    if (remainSec < 0) {
      if (el.classList.contains('hidden') && !el.dataset.sec) return;
      el.classList.add('hidden');
      el.classList.remove('is-live', 'is-urgent', 'is-paused');
      el.dataset.sec = '';
      return;
    }
    const m = Math.floor(remainSec / 60);
    const s = remainSec % 60;
    el.classList.remove('hidden');
    el.classList.toggle('is-live', playing);
    el.classList.toggle('is-paused', !playing);
    el.classList.toggle('is-urgent', playing && remainSec <= 30);
    if (el.dataset.sec === String(remainSec) && el.querySelector('.pg-r-num')) return;
    el.dataset.sec = String(remainSec);
    el.innerHTML = `<span class="pg-r-label">剩余</span><span class="pg-r-num">${m}</span><span class="pg-r-colon">:</span><span class="pg-r-num">${String(s).padStart(2, '0')}</span>`;
  });
}

/** 走台计时：进 activate 时给上一条落账、本条起表。
 *  `_walkSec/_startedAt` 下划线前缀 = 本地保留、导出节目单时自动剔除（cleanItem 规则）。
 *  同一条重播（G 连按）只重起表不落账，避免把重播时间累进上一轮 */
export function walkStart(item) {
  const ev = curEvent();
  if (!ev) return;
  const now = Date.now();
  const activeId = getActiveItemId();
  const prev = ev.items.find((i) => i.id === activeId && i.id !== item.id);
  if (prev?._startedAt) {
    prev._walkSec = Math.round(((now - prev._startedAt) / 1000) * 10) / 10;
    prev._startedAt = null;
  }
  item._startedAt = now;
  clearTimeout(walkSaveTimer);
  walkSaveTimer = setTimeout(() => save({ soft: true }), 1200);
  syncWalkTimes();
}

function walkSecText(sec) {
  const s = Math.max(0, Math.round(sec));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

/** 行上的「⏱ 用时」：当前条实时走秒、已走完的显示落账值；值变化才写 DOM */
export function syncWalkTimes() {
  const ev = curEvent();
  if (!ev) return;
  document.querySelectorAll('.pg-walk').forEach((el) => {
    const row = el.closest('.pg-item');
    const it = ev.items.find((i) => i.id === row?.dataset.id);
    const running = it?._startedAt ? (Date.now() - it._startedAt) / 1000 : null;
    const sec = running != null ? running : (Number(it?._walkSec) || 0);
    const show = running != null || sec > 0;
    const text = show ? `⏱ ${walkSecText(sec)}` : '';
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('hidden', !show);
  });
}

/** 清除本场全部走台用时统计 */
export function clearWalkTimes() {
  for (const it of curEvent()?.items || []) {
    delete it._startedAt;
    delete it._walkSec;
  }
  syncWalkTimes();
}
