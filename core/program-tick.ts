import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'getActiveItemId' | 'save'>;
// 节目单 · 走台计时 / 剩余时间 LED（从 program.js 拆出）

import { toast } from './util.js';
import { getAudioSnapshot } from './audio.js';
import { isVideoLoop } from './video.js';
import { getLiveVideoProgress } from './output-main.js';

let curEvent: () => ReturnType<Bindings["curEvent"]> | null = () => null;
let getActiveItemId: () => ReturnType<Bindings["getActiveItemId"]> | null = () => null;
let save: (options: {soft: boolean}) => void = () => {};

export function bindTickHost(h: Bindings) {
  curEvent = h.curEvent;
  getActiveItemId = h.getActiveItemId;
  save = h.save;
}

let walkSaveTimer = 0;
let mediaNearEndKey = '';
let mediaEndedToastKey = '';
let mediaPausedSince = 0;
let mediaPausedToastKey = '';

/** 列表行上的「还剩多久播完」LED 倒计时（音频 + 视频，视频跟输出进度时钟） */
export function syncItemRemain() {
  const activeId = getActiveItemId();
  const item = curEvent()?.items.find((i) => i.id === activeId);
  const snap = getAudioSnapshot();
  const vLive = getLiveVideoProgress();
  document.querySelectorAll<HTMLElement>('.pg-remain').forEach((el) => {
    const row = el.closest<HTMLElement>('.pg-item');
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
    if (el.dataset.sec === String(remainSec) && el.querySelector<HTMLElement>('.pg-r-num')) return;
    el.dataset.sec = String(remainSec);
    el.innerHTML = `<span class="pg-r-label">剩余</span><span class="pg-r-num">${m}</span><span class="pg-r-colon">:</span><span class="pg-r-num">${String(s).padStart(2, '0')}</span>`;
  });
  // 指挥条：当前音/视频剩余
  const nowRemain = document.getElementById('pg-now-remain');
  if (nowRemain) {
    let remainSec = -1;
    let playing = false;
    let mediaEnded = false;
    let mediaKind = '';
    if (item?.type === 'audio' && snap.path === item.path && snap.duration > 0) {
      remainSec = Math.floor(Math.max(0, snap.duration - snap.pos));
      playing = !!snap.playing;
      mediaKind = 'audio';
      // 播完停在末尾：未播放且已到头/尾附近
      mediaEnded = !playing && remainSec <= 0 && snap.pos > 0.5;
    } else if (
      item?.type === 'video'
      && vLive
      && vLive.path === item.path
      && vLive.d > 0
    ) {
      remainSec = Math.floor(Math.max(0, vLive.d - vLive.t));
      playing = !!vLive.playing;
      mediaKind = 'video';
      mediaEnded = !!(vLive.ended || (remainSec <= 0 && !playing));
      if (item.path && isVideoLoop(item.path)) mediaEnded = false;
    }
    if (remainSec < 0) {
      nowRemain.classList.add('hidden');
      nowRemain.textContent = '';
      nowRemain.classList.remove('is-live', 'is-urgent', 'is-paused', 'is-ended');
      nowRemain.removeAttribute('role');
      nowRemain.title = '当前音/视频剩余';
    } else if (mediaEnded) {
      mediaPausedSince = 0;
      const key = `${item!.id}|${item!.path}|end`;
      if (mediaEndedToastKey !== key) {
        mediaEndedToastKey = key;
        toast(
          mediaKind === 'audio'
            ? '音乐已播完 · 点指挥条「下一条」或按 Enter'
            : '视频已播完 · 点指挥条「下一条」或按 Enter',
          3200,
        );
      }
      const text = '已播完 · 下一条';
      if (nowRemain.textContent !== text) nowRemain.textContent = text;
      nowRemain.classList.remove('hidden', 'is-live', 'is-paused', 'is-urgent');
      nowRemain.classList.add('is-ended');
      nowRemain.setAttribute('role', 'button');
      nowRemain.title = `${mediaKind === 'audio' ? '音乐' : '视频'}已播完 · 点击切到下一条（Enter）`;
    } else {
      if (mediaKind && playing && remainSec > 0 && remainSec <= 10) {
        const key = `${item!.id}|near`;
        if (mediaNearEndKey !== key) {
          mediaNearEndKey = key;
          toast(`${mediaKind === 'audio' ? '音乐' : '视频'}约 ${remainSec} 秒结束`, 1800);
        }
      } else if (mediaKind && remainSec > 12) {
        mediaNearEndKey = '';
        mediaEndedToastKey = '';
      }
      // 暂停过久：指挥条提示空格续播
      if (mediaKind && !playing && remainSec > 0) {
        if (!mediaPausedSince) mediaPausedSince = Date.now();
        const pausedSec = Math.floor((Date.now() - mediaPausedSince) / 1000);
        if (pausedSec >= 12) {
          const pKey = `${item!.id}|paused`;
          if (mediaPausedToastKey !== pKey) {
            mediaPausedToastKey = pKey;
            toast(`${mediaKind === 'audio' ? '音乐' : '视频'}已暂停较久 · 空格继续`, 2800);
          }
          const text = '暂停中 · 空格';
          if (nowRemain.textContent !== text) nowRemain.textContent = text;
          nowRemain.classList.remove('hidden', 'is-live', 'is-ended', 'is-urgent');
          nowRemain.classList.add('is-paused', 'is-paused-long');
          nowRemain.removeAttribute('role');
          nowRemain.title = '已暂停较久 · 按空格或 G 继续';
          return;
        }
      } else {
        mediaPausedSince = 0;
        mediaPausedToastKey = '';
      }
      const m = Math.floor(remainSec / 60);
      const s = remainSec % 60;
      const text = `剩 ${m}:${String(s).padStart(2, '0')}`;
      if (nowRemain.textContent !== text) nowRemain.textContent = text;
      nowRemain.classList.remove('hidden', 'is-ended', 'is-paused-long');
      nowRemain.removeAttribute('role');
      nowRemain.title = '当前音/视频剩余';
      nowRemain.classList.toggle('is-live', playing);
      nowRemain.classList.toggle('is-paused', !playing);
      nowRemain.classList.toggle('is-urgent', playing && remainSec <= 30);
    }
  }
}

/** 走台计时：进 activate 时给上一条落账、本条起表。
 *  `_walkSec/_startedAt` 下划线前缀 = 本地保留、导出节目单时自动剔除（cleanItem 规则）。
 *  同一条重播（G 连按）只重起表不落账，避免把重播时间累进上一轮 */
export function walkStart(item: Item) {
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

function walkSecText(sec: number) {
  const s = Math.max(0, Math.round(sec));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

/** 行上的「⏱ 用时」：当前条实时走秒、已走完的显示落账值；值变化才写 DOM */
export function syncWalkTimes() {
  const ev = curEvent();
  if (!ev) return;
  document.querySelectorAll<HTMLElement>('.pg-walk').forEach((el) => {
    const row = el.closest<HTMLElement>('.pg-item');
    const it = ev.items.find((i) => i.id === row?.dataset.id);
    const running = it?._startedAt ? (Date.now() - it._startedAt) / 1000 : null;
    const sec = running != null ? running : (Number(it?._walkSec) || 0);
    const show = running != null || sec > 0;
    const text = show ? `⏱ ${walkSecText(sec)}` : '';
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('hidden', !show);
  });
  // 指挥条：当前条走台用时（预览折叠时也能看见）
  const nowWalk = document.getElementById('pg-now-walk');
  if (nowWalk) {
    const activeId = getActiveItemId();
    const it = ev.items.find((i) => i.id === activeId);
    const running = it?._startedAt ? (Date.now() - it._startedAt) / 1000 : null;
    const sec = running != null ? running : (Number(it?._walkSec) || 0);
    const show = !!it && (running != null || sec > 0);
    const text = show ? `⏱ ${walkSecText(sec)}` : '';
    if (nowWalk.textContent !== text) nowWalk.textContent = text;
    nowWalk.classList.toggle('hidden', !show);
    nowWalk.classList.toggle('is-live', running != null);
    const long = running != null && running >= (it?.planSec ?? 8 * 60) && it?.planSec !== 0;
    nowWalk.classList.toggle('is-long', long);
    if (it && running != null && it.planSec == null && curEvent()?.planEnabled == null) maybeToastWalkLong(it.id, running);
  }
}

const walkLongToastAt: Record<'m8' | 'm15', Item['id']> = { m8: '', m15: '' };
function maybeToastWalkLong(itemId: Item["id"], sec: number) {
  if (sec >= 15 * 60 && walkLongToastAt.m15 !== itemId) {
    walkLongToastAt.m15 = itemId;
    walkLongToastAt.m8 = itemId;
    toast(`本条已走 ${walkSecText(sec)} · 确认是否切下一条`, 4000);
  } else if (sec >= 8 * 60 && walkLongToastAt.m8 !== itemId) {
    walkLongToastAt.m8 = itemId;
    toast(`本条已走 ${walkSecText(sec)} · 确认是否切下一条`, 3200);
  }
  if (sec < 60) {
    if (walkLongToastAt.m8 === itemId) walkLongToastAt.m8 = '';
    if (walkLongToastAt.m15 === itemId) walkLongToastAt.m15 = '';
  }
}

/** 清除本场全部走台用时统计 */
export function clearWalkTimes() {
  for (const it of curEvent()?.items || []) {
    delete it._startedAt;
    delete it._walkSec;
  }
  syncWalkTimes();
}
