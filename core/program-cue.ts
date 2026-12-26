import {skipped as isSkipped} from './program-skip.js';
import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'activate' | 'curEvent' | 'renderItems' | 'save' | 'updateNowBar'>;
// 节目单 · 定时开播：设定开播时刻、列表倒计时、到点自动播放

import { toast, esc } from './util.js';
import { isOutputFrozen, isOutputWindowOpen } from './output-main.js';

// 由 program.js 注入的宿主回调（避免与 program.js 循环引用）
let activate: Bindings['activate'],
  curEvent: Bindings['curEvent'],
  renderItems: Bindings['renderItems'],
  save: Bindings['save'],
  updateNowBar: Bindings['updateNowBar'];

export function bindCueHost(h: Bindings) {
  ({ activate, curEvent, renderItems, save, updateNowBar } = h);
}

let cueFiring = false;

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

export function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function tomorrowStr() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 节目开播时间点 → 毫秒时间戳 */
export function cueStartAtMs(item: Item) {
  if (!item?.cueTime || isSkipped(item)) return 0;
  const date = item.cueDate || todayStr();
  const [y, m, d] = date.split('-').map(Number);
  const parts = String(item.cueTime).split(':').map(Number);
  if (!y || !m || !d) return 0;
  return new Date(y, m - 1, d, parts[0] || 0, parts[1] || 0, parts[2] || 0, 0).getTime();
}

export function fmtCueClock(sec: number) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`;
  return `${m}:${pad2(s)}`;
}

/** 指挥条用：最近一条未触发的定时开播摘要；无则返回 null */
export function nextCueSummary(ev?: Show) {
  const items = Array.isArray(ev?.items) ? ev.items : [];
  const now = Date.now();
  let best = null as Item | null;
  let bestAt = Infinity;
  let bestIdx = -1;
  items.forEach((it, idx) => {
    if (!it?.cueTime || it.cueFired) return;
    const at = cueStartAtMs(it);
    if (!at || at < now - 1000) return;
    if (at < bestAt) {
      best = it;
      bestAt = at;
      bestIdx = idx;
    }
  });
  if (!best) return null;
  const remain = Math.max(0, Math.ceil((bestAt - now) / 1000));
  const tod = todayStr();
  const date = best.cueDate || tod;
  const dayTag = date > tod ? '明日' : (date < tod ? date.slice(5) : '');
  const hhmm = String(best.cueTime).slice(0, 5);
  return {
    item: best,
    index: bestIdx,
    remain,
    label: `⏰ 下一定时 #${bestIdx + 1} ${best.name || '未命名'} · ${dayTag ? dayTag + ' ' : ''}${hhmm}（还有 ${fmtCueClock(remain)}）`,
  };
}

/** 到点仍未成功开播（冻结重试 / 失败重试）→ 指挥条粘性 chip */
export function stuckCueSummary(ev?: Show) {
  const items = Array.isArray(ev?.items) ? ev.items : [];
  const now = Date.now();
  let best = null as Item | null;
  let bestIdx = -1;
  let overdue = 0;
  items.forEach((it, idx) => {
    if (!it?.cueTime || it.cueFired) return;
    const at = cueStartAtMs(it);
    if (!at) return;
    const late = Math.floor((now - at) / 1000);
    if (late < 2) return;
    if (!best || late > overdue) {
      best = it;
      bestIdx = idx;
      overdue = late;
    }
  });
  if (!best) return null;
  const why = isOutputFrozen() ? '冻结中' : (best._cueRetryAt ? '重试中' : '未开播');
  return {
    item: best,
    index: bestIdx,
    overdue,
    label: `⏰ 定时卡住 #${bestIdx + 1} · ${why} · 点开播`,
  };
}

/** 时间选择器弹窗（含快捷延后芯片 + 清除） */
function openCueTimeDialog(initialVal: string, itemName: string) {
  return new Promise<string | null>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    const defTime = initialVal || (() => {
      const d = new Date(Date.now() + 3 * 60 * 1000);
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    })();
    mask.innerHTML = `
      <div class="sp-modal-card" style="width:min(380px,92vw)">
        <div class="sp-modal-title">⏰ 设定开播定时</div>
        <div class="sp-modal-msg">节目「${esc(itemName || '未命名')}」将在设定时刻自动开播（到点前 15 秒会弹出预警条，可随时延后或取消）。</div>
        <div class="cue-picker-row">
          <input type="time" id="cue-time-inp" value="${esc(defTime.slice(0, 5))}" step="60" />
        </div>
        <div class="cue-chip-row">
          <button type="button" class="mini-btn" data-add="1">+1 分</button>
          <button type="button" class="mini-btn" data-add="3">+3 分</button>
          <button type="button" class="mini-btn" data-add="5">+5 分</button>
          <button type="button" class="mini-btn" data-add="10">+10 分</button>
        </div>
        <div class="sp-modal-actions">
          ${initialVal ? '<button type="button" class="btn danger" data-role="clear" style="margin-right:auto">清除定时</button>' : ''}
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn primary" data-role="ok">确定</button>
        </div>
      </div>`;

    const inp = mask.querySelector<HTMLInputElement>('#cue-time-inp')!;
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish(null); }
      if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); finish(inp.value || ''); }
    };
    mask.querySelectorAll<HTMLElement>('[data-add]').forEach((b) => {
      b.addEventListener('click', () => {
        const mins = Number(b.dataset.add) || 1;
        const d = new Date(Date.now() + mins * 60 * 1000);
        inp.value = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      });
    });
    mask.querySelector<HTMLElement>('[data-role="clear"]')?.addEventListener('click', () => finish(''));
    mask.querySelector<HTMLElement>('[data-role="cancel"]')!.addEventListener('click', () => finish(null));
    mask.querySelector<HTMLElement>('[data-role="ok"]')!.addEventListener('click', () => finish(inp.value || ''));
    mask.addEventListener('click', (e) => { if (e.target === mask) finish(null); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    setTimeout(() => inp?.focus(), 0);
  });
}

/** 设定本条节目的开播时刻（到点自动播放 + 倒计时） */
export async function editItemCue(item: Item) {
  if (!item) return;
  const display = item.cueTime
    ? (item.cueTime.length >= 8 && item.cueTime.endsWith(':00') ? item.cueTime.slice(0, 5) : item.cueTime)
    : '';
  const v = await openCueTimeDialog(display, item.name);
  if (v === null) return;
  const t = v.trim();
  if (!t) {
    item.cueTime = '';
    item.cueDate = '';
    item.cueFired = false;
    save({ soft: true });
    renderItems({ soft: true });
    toast('已清除开播定时');
    return;
  }
  const m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) {
    toast('格式应为 09:35 或 09:35:00');
    return;
  }
  const hh = +m[1];
  const mm = +m[2];
  const ss = m[3] != null ? +m[3] : 0;
  if (hh > 23 || mm > 59 || ss > 59) {
    toast('时间无效');
    return;
  }
  item.cueTime = `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  item.cueDate = todayStr();
  item.cueFired = false;
  let at = cueStartAtMs(item);
  if (at <= Date.now()) {
    item.cueDate = tomorrowStr();
    at = cueStartAtMs(item);
    toast(`该时刻已过，已排到明天 ${item.cueTime.slice(0, 5)} 开播`);
  } else {
    toast(`已设定 ${item.cueTime.slice(0, 5)} 开播，将自动倒计时`);
  }
  save({ soft: true });
  renderItems({ soft: true });
  syncCueCountdowns();
}

let cueWarnBar: HTMLElement | null = null;
let cueWarnItemId: Item['id'] | null = null;

function ensureCueWarnBar() {
  if (cueWarnBar && document.body.contains(cueWarnBar)) return cueWarnBar;
  const bar = document.createElement('div');
  bar.id = 'cue-warn-bar';
  bar.className = 'cue-warn-bar hidden';
  bar.setAttribute('role', 'status');
  bar.innerHTML = `
    <span class="cue-warn-text"></span>
    <button type="button" class="mini-btn primary" data-act="now">立刻开播</button>
    <button type="button" class="mini-btn" data-act="delay">+1 分钟</button>
    <button type="button" class="mini-btn danger" data-act="cancel">取消本次</button>`;
  bar.addEventListener('click', async (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-act]');
    if (!btn || !cueWarnItemId) return;
    const ev = curEvent();
    const item = ev?.items?.find((i) => i.id === cueWarnItemId);
    if (!item) { bar.classList.add('hidden'); return; }
    if (btn.dataset.act === 'now') {
      bar.classList.add('hidden');
      toast(`立刻开播：${item.name || '本条'}`, 2200);
      try {
        const ok = await activate(item);
        if (ok) {
          item.cueFired = true;
          delete item._cueRetryAt;
          delete item._cueFrozenTip;
          save({ soft: true });
          renderItems({ soft: true });
          syncCueCountdowns();
        }
      } catch (err) {
        toast('立刻开播失败：' + ((err as Error)?.message || err));
      }
    } else if (btn.dataset.act === 'delay') {
      const nextMs = Math.max(Date.now(), cueStartAtMs(item)) + 60 * 1000;
      const d = new Date(nextMs);
      item.cueDate = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      item.cueTime = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      item.cueFired = false;
      save({ soft: true });
      renderItems({ soft: true });
      bar.classList.add('hidden');
      toast(`已延后 1 分钟至 ${item.cueTime.slice(0, 5)}`);
    } else if (btn.dataset.act === 'cancel') {
      item.cueTime = '';
      item.cueDate = '';
      item.cueFired = false;
      save({ soft: true });
      renderItems({ soft: true });
      bar.classList.add('hidden');
      toast(`已取消「${item.name || '本条'}」定时开播`);
    }
  });
  document.body.appendChild(bar);
  cueWarnBar = bar;
  return bar;
}

function syncCueWarnBar(ev?: Show) {
  const items = ev?.items || [];
  let soon = null;
  let soonSec = Infinity;
  const now = Date.now();
  for (const it of items) {
    if (!it.cueTime || it.cueFired) continue;
    const at = cueStartAtMs(it);
    if (!at) continue;
    const sec = Math.ceil((at - now) / 1000);
    if (sec >= 1 && sec <= 15 && sec < soonSec) {
      soon = it;
      soonSec = sec;
    }
  }
  if (!soon) {
    if (cueWarnBar && !cueWarnBar.classList.contains('hidden')) cueWarnBar.classList.add('hidden');
    cueWarnItemId = null;
    return;
  }
  const bar = ensureCueWarnBar();
  cueWarnItemId = soon.id;
  const txt = bar.querySelector<HTMLElement>('.cue-warn-text');
  if (txt) txt.textContent = `⏰ ${soonSec} 秒后自动开播「${soon.name || '未命名'}」`;
  bar.classList.remove('hidden');
}

export function syncCueCountdowns() {
  const ev = curEvent();
  syncCueWarnBar(ev);
  const nodes = document.querySelectorAll<HTMLElement>('.pg-cue');
  if (!nodes.length) return;
  const byId = new Map((ev?.items || []).map((i) => [i.id, i]));
  nodes.forEach((el) => {
    const id = el.closest<HTMLElement>('.pg-item')?.dataset.id;
    const item = byId.get(id);
    if (!item?.cueTime) {
      if (!el.classList.contains('hidden')) el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    const at = cueStartAtMs(item);
    const remain = Math.floor((at - Date.now()) / 1000);
    const atEl = el.querySelector<HTMLElement>('.pg-cue-at');
    const cdEl = el.querySelector<HTMLElement>('.pg-cue-cd');
    const label = item.cueTime.slice(0, 5);
    if (atEl && atEl.textContent !== `开播 ${label}`) atEl.textContent = `开播 ${label}`;
    if (item.cueFired || remain <= 0) {
      el.classList.remove('is-live', 'is-urgent');
      el.classList.add('is-due');
      const dueText = item.cueFired ? '已开播' : '到点';
      if (cdEl && cdEl.textContent !== dueText) cdEl.textContent = dueText;
      el.dataset.sec = '';
      return;
    }
    el.classList.add('is-live');
    el.classList.remove('is-due');
    el.classList.toggle('is-urgent', remain <= 60);
    // 仅秒数变化时写 DOM，避免 250ms 空转
    if (cdEl && el.dataset.sec !== String(remain)) {
      el.dataset.sec = String(remain);
      cdEl.textContent = fmtCueClock(remain);
    }
  });
}

export async function tickCueAutoPlay() {
  if (cueFiring) return;
  const ev = curEvent();
  if (!ev?.items?.length) return;
  const now = Date.now();
  for (const it of ev.items) {
    if (!it.cueTime || it.cueFired) continue;
    if (it._cueRetryAt && now < it._cueRetryAt) continue;
    const at = cueStartAtMs(it);
    if (!at || now < at) continue;
    // 冻结时不抢标「已开播」，解冻后重试，避免扩展屏没换页
    if (isOutputFrozen()) {
      it._cueRetryAt = now + 2000;
      if (!it._cueFrozenTip) {
        it._cueFrozenTip = true;
        toast('输出已冻结：定时到点但扩展屏未换页，解冻后将自动重试', 5000);
        try { updateNowBar?.(); } catch { /* ignore */ }
      }
      continue;
    }
    cueFiring = true;
    toast(`⏰ 定时开播：${it.name}`);
    try {
      const ok = await activate(it, null, { skipReplayGuard: true });
      if (ok && !isOutputFrozen()) {
        it.cueFired = true;
        delete it._cueRetryAt;
        delete it._cueFrozenTip;
        save({ soft: true });
        syncCueCountdowns();
        if (!isOutputWindowOpen()) {
          document.dispatchEvent(new CustomEvent('sp:offline-fire', {
            detail: { label: '定时已触发 · 未投屏 · 按 F' },
          }));
        }
      } else if (ok && isOutputFrozen()) {
        it._cueRetryAt = now + 2000;
        toast('输出冻结中，扩展屏未更新，解冻后重试', 4000);
        try { updateNowBar?.(); } catch { /* ignore */ }
      } else {
        it._cueRetryAt = now + 3000;
        toast(`定时开播失败，将稍后重试：${it.name}`, 4000);
        try { updateNowBar?.(); } catch { /* ignore */ }
      }
    } finally {
      cueFiring = false;
    }
    break;
  }
}
