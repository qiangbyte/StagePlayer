// 大屏临时通知条（挪车 / 静音提醒）：独立覆盖在大屏底部，绝不打断正在播放的 PPT / 视频 / 歌词

import { emit, listen, toast } from './util.js';

const $ = (id) => document.getElementById(id);

let active = false;
let currentText = '';
let currentScroll = true;
let hideTimer = 0;
let hideAt = 0;
let remainTick = 0;

function payload() {
  return { on: active, text: currentText, scroll: currentScroll };
}

function remainSecLeft() {
  if (!active || !hideAt) return -1;
  return Math.max(0, Math.ceil((hideAt - Date.now()) / 1000));
}

function paintUi() {
  const topBtn = $('btn-notice-open');
  if (topBtn) {
    topBtn.classList.toggle('is-live-notice', active);
    const left = remainSecLeft();
    if (active) {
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
  const stopBtn = $('notice-stop');
  if (stopBtn) stopBtn.disabled = !active;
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

function pushNotice() {
  emit('output:notice', payload()).catch(() => {});
  paintUi();
  if (active && hideAt) ensureRemainTick();
}

export function clearNotice(silent = false) {
  clearTimeout(hideTimer);
  hideTimer = 0;
  hideAt = 0;
  if (remainTick) {
    clearInterval(remainTick);
    remainTick = 0;
  }
  if (!active) return;
  active = false;
  currentText = '';
  pushNotice();
  if (!silent) toast('已关闭大屏通知条');
}

export function showNotice(text, { durationSec = 30, scroll = true } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return toast('请输入通知内容');
  clearTimeout(hideTimer);
  hideTimer = 0;
  active = true;
  currentText = clean;
  currentScroll = !!scroll;
  if (durationSec > 0) {
    hideAt = Date.now() + durationSec * 1000;
    hideTimer = setTimeout(() => {
      active = false;
      currentText = '';
      hideAt = 0;
      pushNotice();
    }, durationSec * 1000);
    toast(`已推送通知条（${durationSec} 秒后自动关闭）`);
  } else {
    hideAt = 0;
    toast('已推送通知条（需手动关闭）');
  }
  pushNotice();
}

export function isNoticeActive() {
  return !!active;
}

export function openNoticeModal() {
  const modal = $('notice-modal');
  const input = $('notice-text');
  if (!modal) return;
  if (input && currentText) input.value = currentText;
  modal.classList.remove('hidden');
  paintUi();
  setTimeout(() => input?.focus(), 20);
}

export function initNotice() {
  const modal = $('notice-modal');
  const input = $('notice-text');
  const durSel = $('notice-duration');
  const scrollChk = $('notice-scroll');

  const closeModal = () => modal?.classList.add('hidden');

  // 通知已上大屏时：单击顶栏按钮一键关闭；按住 Shift 再点仍打开编辑
  $('btn-notice-open')?.addEventListener('click', (e) => {
    if (active && !e.shiftKey) {
      clearNotice();
      return;
    }
    openNoticeModal();
  });
  $('notice-close')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

  modal?.querySelectorAll('[data-notice-preset]').forEach((btn) => {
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
    if (!txt) return toast('请输入通知内容');
    showNotice(txt, { durationSec: dur, scroll: sc });
    closeModal();
  });

  $('notice-stop')?.addEventListener('click', () => {
    clearNotice();
    closeModal();
  });

  input?.addEventListener('keydown', (e) => {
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
    if (active) emit('output:notice', payload()).catch(() => {});
  }).catch(() => {});

  paintUi();
}
