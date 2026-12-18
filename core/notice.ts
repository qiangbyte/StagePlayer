type Notice = import('./render.js').OutputEvents['output:notice'];
// 大屏临时通知条（挪车 / 静音提醒）：独立覆盖在大屏底部，绝不打断正在播放的 PPT / 视频 / 歌词

import { initNoticePlugins } from './notice-plugins.js';
import { emit, listen, lsGet, lsSet, toast } from './util.js';

const $ = (id: string) => document.getElementById(id)!;

const LS_NOTICE_SIZE = 'sp.notice.size';
const LS_NOTICE_POS = 'sp.notice.pos';

let active = false;
let syncFailed = false;
let currentText = '';
let currentScroll = true;
let currentSize = lsGet(LS_NOTICE_SIZE, 'large') as Notice['size'] || 'large';
let currentPos = lsGet(LS_NOTICE_POS, 'bottom') as Notice['pos'] || 'bottom';
let hideTimer = 0;
let hideAt = 0;
let remainTick = 0;

function payload() {
  return {
    on: active,
    text: currentText,
    scroll: currentScroll,
    size: currentSize,
    pos: currentPos,
  };
}

function remainSecLeft() {
  if (!active || !hideAt) return -1;
  return Math.max(0, Math.ceil((hideAt - Date.now()) / 1000));
}

function paintUi() {
  const topBtn = $('btn-notice-open') as HTMLButtonElement;
  if (topBtn) {
    topBtn.classList.toggle('is-live-notice', active);
    const left = remainSecLeft();
    if (syncFailed) {
      const label = active ? '通知未同步' : '关闭未同步';
      topBtn.dataset.label = label;
      (topBtn.querySelector('span') || topBtn).textContent = label;
      topBtn.title = '请核对大屏。单击重试关闭，Shift+单击编辑并重新发送';
    } else if (active) {
      const label = left >= 0 ? `通知 ${left}s` : '通知中';
      if (topBtn.dataset.label !== label) {
        topBtn.dataset.label = label;
        const span = topBtn.querySelector('span');
        if (span) span.textContent = label;
        else topBtn.textContent = label;
      }
      topBtn.title = left >= 0
        ? `大屏通知中（剩 ${left}s）：${currentText}（单击关闭 · Shift+单击编辑 · Alt+O）`
        : `大屏通知中：${currentText}（单击关闭 · Shift+单击编辑 · Alt+O）`;
    } else {
      topBtn.dataset.label = '';
      const span = topBtn.querySelector('span');
      if (span) span.textContent = '通知';
      else topBtn.textContent = '通知';
      topBtn.title = '大屏临时通知条（挪车 / 静音提醒，不打断 PPT/视频 · Alt+O）';
    }
  }
  const pv = $('preview-notice-bar');
  if (pv) {
    pv.classList.toggle('hidden', !active);
    if (!active) {
      pv.textContent = '';
    } else {
      const left = remainSecLeft();
      const suffix = left >= 0 ? ` · ${left}s` : '';
      pv.textContent = `📢 ${currentText}${suffix}`;
    }
  }
  const stopBtn = $('notice-stop') as HTMLButtonElement;
  if (stopBtn) stopBtn.disabled = !active && !syncFailed;
}

function ensureRemainTick() {
  if (remainTick) return;
  remainTick = setInterval(() => {
    if (!active) {
      clearInterval(remainTick);
      remainTick = 0;
      return;
    }
    paintUi();
  }, 500);
}

let sendRevision = 0;
async function pushNotice(message?: string) {
  const revision = ++sendRevision;
  syncFailed = false;
  paintUi();
  if (active && hideAt) ensureRemainTick();
  else if (remainTick) {
    clearInterval(remainTick);
    remainTick = 0;
  }
  let timer;
  try {
    await Promise.race([
      emit('output:notice', payload()),
      new Promise((_, reject) => { timer = setTimeout(reject, 5000); }),
    ]);
    if (message && revision === sendRevision) toast(message);
  } catch {
    if (revision !== sendRevision) return;
    syncFailed = true;
    paintUi();
    toast('通知同步失败，请核对大屏并重新发送或关闭通知', 8000);
  } finally {
    clearTimeout(timer);
  }
}

export function clearNotice(silent = false) {
  clearTimeout(hideTimer);
  hideTimer = 0;
  hideAt = 0;
  if (remainTick) {
    clearInterval(remainTick);
    remainTick = 0;
  }
  if (!active && !syncFailed) return;
  active = false;
  currentText = '';
  pushNotice(silent ? '' : '已发送关闭通知指令');
}

export function showNotice(text: string, { durationSec = 30, scroll = true, size, pos }: Partial<Notice> & {durationSec?: number} = {}) {
  const clean = String(text || '').trim();
  if (!clean) return toast('请输入通知内容');
  clearTimeout(hideTimer);
  hideTimer = 0;
  active = true;
  currentText = clean;
  currentScroll = !!scroll;
  if (size && ['normal', 'large', 'xl'].includes(size)) {
    currentSize = size;
    lsSet(LS_NOTICE_SIZE, currentSize);
  }
  if (pos && ['bottom', 'top'].includes(pos)) {
    currentPos = pos;
    lsSet(LS_NOTICE_POS, currentPos);
  }
  if (durationSec > 0) {
    hideAt = Date.now() + durationSec * 1000;
    hideTimer = setTimeout(() => {
      active = false;
      currentText = '';
      hideAt = 0;
      pushNotice();
    }, durationSec * 1000);
  } else {
    hideAt = 0;
  }
  pushNotice(durationSec > 0 ? `已发送通知条（${durationSec} 秒后自动关闭）` : '已发送通知条（需手动关闭）');
}

export function isNoticeActive() {
  return !!active;
}

export function openNoticeModal() {
  const modal = $('notice-modal');
  const input = $('notice-text') as HTMLInputElement;
  if (!modal) return;
  if (input && currentText) input.value = currentText;
  modal.classList.remove('hidden');
  paintUi();
  setTimeout(() => input?.focus(), 20);
}

export function initNotice() {
  const modal = $('notice-modal');
  const input = $('notice-text') as HTMLInputElement;
  initNoticePlugins(modal, input);
  const durSel = $('notice-duration') as HTMLSelectElement;
  const scrollChk = $('notice-scroll') as HTMLInputElement;
  const sizeSel = $('notice-size') as HTMLSelectElement;
  const posSel = $('notice-pos') as HTMLSelectElement;

  if (sizeSel) sizeSel.value = currentSize;
  if (posSel) posSel.value = currentPos;
  sizeSel?.addEventListener('change', () => {
    currentSize = sizeSel.value as Notice['size'] || 'large';
    lsSet(LS_NOTICE_SIZE, currentSize);
    if (active) pushNotice();
  });
  posSel?.addEventListener('change', () => {
    currentPos = posSel.value as Notice['pos'] || 'bottom';
    lsSet(LS_NOTICE_POS, currentPos);
    if (active) pushNotice();
  });

  const closeModal = () => modal?.classList.add('hidden');

  // 通知已上大屏时：单击顶栏按钮一键关闭；按住 Shift 再点仍打开编辑
  $('btn-notice-open')?.addEventListener('click', (e) => {
    if ((active || syncFailed) && !e.shiftKey) {
      clearNotice();
      return;
    }
    openNoticeModal();
  });
  $('notice-close')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

  modal?.querySelectorAll<HTMLElement>('[data-notice-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (input) {
        input.value = btn.dataset.noticePreset || '';
        input.focus();
      }
    });
  });

  $('notice-send')?.addEventListener('click', () => {
    const txt = input?.value?.trim() || '';
    const dur = Number(durSel?.value || 30);
    const sc = scrollChk ? !!scrollChk.checked : true;
    const sz = sizeSel?.value as Notice['size'] || currentSize;
    const ps = posSel?.value as Notice['pos'] || currentPos;
    if (!txt) return toast('请输入通知内容');
    showNotice(txt, { durationSec: dur, scroll: sc, size: sz, pos: ps });
    closeModal();
  });

  $('notice-stop')?.addEventListener('click', () => {
    clearNotice();
    closeModal();
  });

  input?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && e.repeat) { e.preventDefault(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      $('notice-send')?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
    }
  });

  // 输出窗口新开/重连时自动同步通知条状态
  listen('output:ready', () => {
    if (active || syncFailed) pushNotice();
  }).catch(() => {});

  paintUi();
}
