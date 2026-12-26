import {skipped as isSkipped} from './program-skip.js';
import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'activeIndex' | 'save'>;
import { esc, toast } from './util.js';
import { getMediaMeta } from './media-index.js';

const pad = (n: number) => String(n).padStart(2, '0');
export function durationLabel(seconds: number) {
  const n = Math.max(0, Math.round(seconds));
  return Math.floor(n / 60) + ':' + pad(n % 60);
}
export function parseDuration(value: string) {
  const m = String(value).trim().match(/^(\d{1,4})(?::([0-5]\d))?$/);
  return m ? Number(m[1]) * 60 + Number(m[2] || 0) : NaN;
}

function estimate(item: Item) {
  if (item.planSec != null && Number.isFinite(item.planSec)) return item.planSec;
  const media = ['audio', 'video'].includes(item.type!);
  const seconds = media && (item.duration || getMediaMeta(item.path)?.duration);
  return Number.isFinite(seconds) && (seconds as number) > 0 ? Math.max(1, Math.round(seconds as number)) : 0;
}

export function timeline(items: Item[], index: number, now = Date.now(), seconds = items.map(estimate)) {
  if(items.some(isSkipped))seconds=seconds.map((s,i)=>isSkipped(items[i])?0:s);
  const active = items[index];
  const elapsed = active?._startedAt ? Math.max(0, Math.floor((now - active._startedAt) / 1000)) : 0;
  const current = seconds[index] || 0;
  const total = seconds.reduce((a,b) => a + b, 0);
  const rest = seconds.slice(Math.max(index, 0));
  const left = rest.reduce((a,b) => a + b, 0) - Math.min(current, elapsed);
  const unknown = rest.filter((n, i) => !n && !isSkipped(items[Math.max(index,0)+i]) && items[Math.max(index, 0) + i].planSec !== 0).length;
  const end = new Date(now + left * 1000);
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const nextDay = (day(end) - day(new Date(now))) / 86400000;
  return {
    total, left, unknown, current, elapsed,
    overtime: current ? Math.max(0, elapsed - current) : 0,
    end: unknown || !total ? '' : (nextDay ? '+' + nextDay + '天 ' : '') + pad(end.getHours()) + ':' + pad(end.getMinutes()),
  };
}

let host: Bindings;
let lastWarning: number | string | null | undefined = '';
export function showTiming() {
  const ev = host?.curEvent();
  if (!ev?.items.length) return null;
  return timeline(ev.items, host.activeIndex());
}

function paint() {
  const bar = document.getElementById('show-clock')!;
  const state = showTiming();
  const item = host.curEvent()?.items[host.activeIndex()];
  bar.classList.toggle('over', !!state?.overtime);
  const main = state?.current
    ? (state.overtime ? '本条超时 ' : '本条剩余 ') + durationLabel(Math.abs(state.current - state.elapsed))
    : state?.total ? '计划 ' + durationLabel(state.total) : '设置节目时长';
  const next = !state ? '' : state.unknown ? state.unknown + ' 条待估时'
    : state.end ? '余 ' + durationLabel(state.left) + ' · 预计 ' + state.end + ' 结束' : '';
  const info = bar.querySelector<HTMLElement>('span')!;
  const text = [main, next].filter(Boolean).join('　');
  if (info.textContent !== text) info.textContent = text;
  info.title = text;
  if (state?.overtime && host.curEvent()?.planEnabled && lastWarning !== item!._startedAt) {
    lastWarning = item!._startedAt;
    toast('「' + (item!.name || item!.title || '本条节目') + '」已超出计划时长', 4000);
  }
}

function edit() {
  const ev = host.curEvent();
  if (!ev?.items.length) return toast('请先添加节目');
  const items = [...ev.items];
  const active = host.activeIndex();
  const dialog = document.createElement('dialog');
  dialog.className = 'sp-modal-card director-sheet';
  dialog.id = 'plan-editor';
  dialog.setAttribute('aria-label', '演出时间轴');
  dialog.innerHTML = `<header><h2>演出时间轴</h2><span>${esc(ev.name)} · ${items.length} 条</span></header>
    <p>输入分钟或分:秒。留空使用已知媒体时长，填 0 表示叠播、不单独计时。超时只提醒，不会自动切换。</p>
    <div class="plan-tools"><label>补齐空白 <input id="plan-default" value="0:30" aria-label="批量时长"></label>
    <button class="mini-btn" data-fill>应用</button><span data-total></span></div>
    <div class="plan-track" aria-label="各节目时长占比"></div>
    <div class="director-list">${items.map((it,i) => `<label class="plan-row ${i === active ? 'current' : ''}">
      <span class="mono">#${i+1}</span><span>${esc(it.name || it.title || it.type)}</span>
      <small data-offset></small>
      <input data-time aria-label="第 ${i+1} 条计划时长" value="${it.planSec != null ? durationLabel(it.planSec) : ''}"
        placeholder="${estimate(it) ? durationLabel(estimate(it)) : '待设置'}"></label>`).join('')}</div>
    <footer><label><input type="checkbox" data-alert ${ev.planEnabled !== false ? 'checked' : ''}> 超时提醒</label>
    <button class="btn" data-cancel>取消</button><button class="btn primary" data-save>保存计划</button></footer>`;
  const $ = (s: string) => dialog.querySelector<HTMLInputElement>(s)!;
  const fields = [...dialog.querySelectorAll<HTMLInputElement>('[data-time]')];
  const values = () => fields.map((f,i) => f.value.trim() ? parseDuration(f.value) : estimate({...items[i], planSec: null}));
  function update() {
    let sum = 0, missing = 0;
    const times = values();
    $('.plan-track').innerHTML = times.map((sec,i) => sec > 0
      ? `<button type="button" style="flex-grow:${sec}" data-at="${i}" title="#${i+1} ${esc(items[i].name)} · ${durationLabel(sec)}"></button>`
      : '').join('');
    fields.forEach((f,i) => {
      f.setAttribute('aria-invalid', String(!Number.isFinite(times[i])));
      f.previousElementSibling!.textContent = missing ? '—' : '+' + durationLabel(sum);
      if (!Number.isFinite(times[i]) || (!times[i] && !f.value.trim())) missing++;
      else sum += times[i];
    });
    $('[data-total]').textContent = '合计 ' + durationLabel(sum) + (missing ? ' · ' + missing + ' 条待确认' : '');
  }
  $('.plan-track').onclick = e => {
    if ((e.target as HTMLElement).dataset.at != null) fields[+(e.target as HTMLElement).dataset.at!].select();
  };
  dialog.oninput = update;
  $('[data-fill]').onclick = () => {
    const n = parseDuration($('#plan-default').value);
    if (!Number.isFinite(n)) return $('#plan-default').select();
    fields.forEach(f => { if (!f.value.trim() && f.placeholder === '待设置') f.value = durationLabel(n); });
    update();
  };
  $('[data-cancel]').onclick = () => dialog.close();
  $('[data-save]').onclick = () => {
    const invalid = $('[aria-invalid=true]');
    if (invalid) return invalid.select();
    if (host.curEvent() !== ev || items.length !== ev.items.length || items.some((it,i) => ev.items[i] !== it)) {
      $('p').textContent = '节目顺序已改变，请重新打开时间轴。';
      return;
    }
    const times = values();
    items.forEach((it,i) => {
      if (fields[i].value.trim()) it.planSec = times[i];
      else delete it.planSec;
    });
    ev.planEnabled = $('[data-alert]').checked;
    host.save({soft:true});
    dialog.close();
    paint();
  };
  dialog.onclose = () => dialog.remove();
  document.body.appendChild(dialog);
  update();
  dialog.showModal();
  $('.current')?.scrollIntoView({block:'center'});
}

export function initShowPlan(options: Bindings) {
  host = options;
  document.querySelector<HTMLElement>('#show-clock button')!.onclick = edit;
  document.addEventListener('sp:program-changed', () => queueMicrotask(paint));
  document.addEventListener('sp:program-activated', () => queueMicrotask(paint));
  setInterval(paint, 1000);
  paint();
}
