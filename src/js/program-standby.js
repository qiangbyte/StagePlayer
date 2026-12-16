// 预选只保存当前场次与节目 ID，不改动正在播放的节目、输出序号或走台计时。
import { lsGet, lsSet, toast } from './util.js';
import { getMediaMeta } from './media-index.js';
import { mountStandbyThumb, thumbCacheKey } from './program-thumbs.js';

const $ = id => document.getElementById(id);
const MODE_KEY = 'sp.program.standbyOnClick';
let host;
let pending = null;
let version = 0;

function notifyStandby() {
  version++;
  document.dispatchEvent(new CustomEvent('sp:standby-changed'));
}

export function sharedStandby() {
  const item = selectedItem();
  return {
    version,
    id: item?.id || '',
    name: item?.name || item?.title || '',
    owner: item ? pending.owner : '',
    missing: !!(item?.path && getMediaMeta(item.path)?.exists === false),
  };
}

// 校验场次、预选版本和条目。旧平板发来的确认不能切换刚被别人改选的项目。
export function applyRemoteStandby(cmd) {
  const ev = host?.curEvent();
  if (!ev || cmd.eventId !== ev.id || cmd.version !== version) return false;
  if (cmd.name === 'cueProgram') {
    if (!ev.items.some(it => it.id === cmd.id)) return false;
    previewProgram(cmd.id, 'Pad ' + cmd.clientId);
    return selectedItem()?.id === cmd.id;
  }
  if (!cmd.id || selectedItem()?.id !== cmd.id) return false;
  if (cmd.name === 'cancelProgram') return cancelStandby();
  if (cmd.name !== 'takeProgram' || sharedStandby().missing) return false;
  takeStandby();
  return true;
}
let thumb = null;
let thumbTimer = 0;
let clickToPreview = lsGet(MODE_KEY, false) === true;

export function standbyOnClick() {
  return clickToPreview || document.body.classList.contains('room-prepare');
}

export function paintMode() {
  const mode = $('pg-standby-mode');
  const preview = standbyOnClick();
  mode.disabled = document.body.classList.contains('room-prepare');
  mode.setAttribute('aria-checked', String(preview));
  mode.setAttribute('aria-label', '单击预选');
  mode.textContent = preview ? '单击预选' : '单击播放';
  mode.title = mode.disabled ? '筹备模式单击卡片仅预选，Ctrl+Enter 确认播放' :
    preview ? '单击仅预选，Ctrl+Enter 确认播放。点此恢复直接播放' :
    '单击直接播放，Alt+单击仅预选。点此开启单击预选';
  $('pg-items').classList.toggle('standby-mode', preview);
}

export function initStandby(options) {
  host = options;
  paintMode();
  $('pg-standby-mode').addEventListener('click', e => {
    clickToPreview = !clickToPreview;
    lsSet(MODE_KEY, clickToPreview);
    paintMode();
    if (!clickToPreview) cancelStandby();
    e.currentTarget.blur();
    toast(clickToPreview ? '点卡片预选 · Ctrl+Enter 播放预选 · Enter 仍切下一条' : '已恢复单击卡片直接播放', 2600);
  });
  $('pg-standby-prev').addEventListener('click', () => browseStandby(-1));
  $('pg-standby-next').addEventListener('click', () => browseStandby(1));
  $('pg-standby-take').addEventListener('click', takeStandby);
  $('pg-standby-cancel').addEventListener('click', cancelStandby);
  document.addEventListener('sp:program-activated', () => { if (!cancelStandby()) notifyStandby(); });
  document.addEventListener('sp:module-change', e => {
    if (e.detail !== 'program') cancelStandby();
  });

  // 两个不同尺寸的查看区共用同一个预览节点，放大不重新解析文件。
  const dialog = $('pg-inspect-dialog');
  const frame = $('pg-inspect-frame');
  const small = $('pg-inspect');
  const size = new ResizeObserver(entries => {
    for (const { target, contentRect } of entries) {
      if (contentRect.width) target.style.setProperty('--thumb-scale', contentRect.width / 320);
    }
  });
  size.observe(small);
  size.observe(frame);
  new ResizeObserver(() => {
    if (pending) $('pg-items').querySelector('.is-standby')?.scrollIntoView({ block: 'nearest' });
  }).observe($('pg-items'));
  small.addEventListener('click', () => {
    if (!thumb) return;
    frame.append(thumb);
    dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    if (thumb && !dialog.open) small.append(thumb);
  });
  $('pg-inspect-close').addEventListener('click', () => dialog.close());
  $('pg-inspect-prev').addEventListener('click', () => browseStandby(-1));
  $('pg-inspect-next').addEventListener('click', () => browseStandby(1));
  dialog.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    browseStandby(e.key === 'ArrowLeft' ? -1 : 1);
  });
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
}

export function cancelStandby() {
  if (!pending) return false;
  pending = null;
  clearTimeout(thumbTimer);
  thumb?.remove();
  thumb = null;
  $('pg-inspect-dialog').close();
  $('pg-standby').classList.add('hidden');
  notifyStandby();
  $('pg-items').querySelector('.is-standby')?.classList.remove('is-standby');
  return true;
}

function renderThumb(item) {
  const key = thumbCacheKey(item);
  if (thumb && pending.key === key) return;
  pending.key = key;
  clearTimeout(thumbTimer);
  thumb?.remove();
  const node = document.createElement('div');
  thumb = node;
  node.className = 'pg-thumb';
  node.textContent = '正在预览…';
  $($('pg-inspect-dialog').open ? 'pg-inspect-frame' : 'pg-inspect').append(node);
  // 连按浏览时只解码最后停下的条目，迟到的结果只能写入已移除的节点。
  thumbTimer = setTimeout(async () => {
    try {
      if (await mountStandbyThumb(node, item)) return;
    } catch { /* 文件不可读时仍可查看标题与备注 */ }
    if (thumb === node) node.textContent = '暂无静态预览';
  }, 90);
}

function selectedItem() {
  const ev = host.curEvent();
  if (!pending || ev?.id !== pending.eventId) return null;
  return ev.items.find(item => item.id === pending.id);
}

export function syncStandby(scroll = false) {
  if (!pending) return;
  const item = selectedItem();
  const rows = [...$('pg-items').querySelectorAll('.pg-item:not(.pg-filtered-out)')];
  const i = rows.findIndex(row => row.dataset.id === pending.id);
  if (!item || i < 0) return cancelStandby();
  const row = rows[i];
  $('pg-items').querySelector('.is-standby')?.classList.remove('is-standby');
  row.classList.add('is-standby');
  const index = host.curEvent().items.indexOf(item);
  const type = host.types[item.type]?.label || item.type;
  const page = ['ppt', 'pdf'].includes(item.type) ? ` · 第 ${(item.page ?? 0) + 1} 页` : '';
  const title = item.name || item.title || '未命名';
  const missing = item.path && getMediaMeta(item.path)?.exists === false;
  const hint = item.type === 'audio' ? '仅切换声音' : '静态预览 · 点击画面放大';
  const note = missing ? '文件缺失，请先重选文件' : item.note || hint;
  $('pg-standby-meta').textContent = `${pending.owner === '主控' ? '' : pending.owner + ' · '}预选 · #${index + 1} · ${type}${page}`;
  $('pg-standby-title').textContent = title;
  $('pg-standby-title').title = title;
  $('pg-standby-note').textContent = note;
  $('pg-standby-note').title = note;
  $('pg-inspect-title').textContent = `#${index + 1}  ${title}${page}`;
  $('pg-inspect-note').textContent = missing ? note : item.note || '';
  $('pg-standby-take').disabled = !!missing;
  for (const prefix of ['pg-standby', 'pg-inspect']) {
    $(prefix + '-prev').disabled = i === 0;
    $(prefix + '-next').disabled = i === rows.length - 1;
  }
  $('pg-standby').classList.remove('hidden');
  renderThumb(item);
  if (scroll) row.scrollIntoView({ block: 'nearest' });
}

export function previewProgram(id, owner = '主控') {
  if (!host || $('pg-items').classList.contains('select-mode')) return;
  const changed = pending?.id !== id || pending.owner !== owner;
  if (changed) pending = { id, eventId: host.curEvent().id, owner };
  syncStandby(true);
  if (changed && pending) notifyStandby();
}

export function browseStandby(delta) {
  const rows = [...$('pg-items').querySelectorAll('.pg-item:not(.pg-filtered-out)')];
  let i = rows.findIndex(row => row.classList.contains(pending ? 'is-standby' : 'active'));
  if (i < 0 && delta < 0) i = rows.length;
  const row = rows[i + delta];
  if (row) previewProgram(row.dataset.id);
}

export function takeStandby() {
  if (!pending) return;
  const item = selectedItem();
  if (!item) return cancelStandby();
  if (item.path && getMediaMeta(item.path)?.exists === false) {
    syncStandby();
    return;
  }
  cancelStandby();
  host.activate(item);
}
