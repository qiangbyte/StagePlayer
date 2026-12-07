// 大屏临时通知条（挪车 / 静音提醒）：独立覆盖在大屏底部，绝不打断正在播放的 PPT / 视频 / 歌词

import { emit, listen, toast } from './util.js';

const $ = (id) => document.getElementById(id);

let active = false;
let currentText = '';
let currentScroll = true;
let hideTimer = 0;

function payload() {
  return { on: active, text: currentText, scroll: currentScroll };
}

function paintUi() {
  const topBtn = $('btn-notice-open');
  if (topBtn) {
    topBtn.classList.toggle('is-live-notice', active);
    topBtn.title = active ? `大屏正在显示通知：${currentText}` : '大屏临时通知条（挪车 / 静音提醒，不打断 PPT/视频）';
  }
  const pv = $('preview-notice-bar');
  if (pv) {
    pv.classList.toggle('hidden', !active);
    pv.textContent = active ? `📢 ${currentText}` : '';
  }
  const stopBtn = $('notice-stop');
  if (stopBtn) stopBtn.disabled = !active;
}

function pushNotice() {
  emit('output:notice', payload()).catch(() => {});
  paintUi();
}

export function clearNotice(silent = false) {
  clearTimeout(hideTimer);
  hideTimer = 0;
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
  pushNotice();
  if (durationSec > 0) {
    hideTimer = setTimeout(() => {
      active = false;
      currentText = '';
      pushNotice();
    }, durationSec * 1000);
    toast(`已推送通知条（${durationSec} 秒后自动关闭）`);
  } else {
    toast('已推送通知条（需手动关闭）');
  }
}

export function initNotice() {
  const modal = $('notice-modal');
  const input = $('notice-text');
  const durSel = $('notice-duration');
  const scrollChk = $('notice-scroll');

  const openModal = () => {
    if (!modal) return;
    if (input && currentText) input.value = currentText;
    modal.classList.remove('hidden');
    paintUi();
    setTimeout(() => input?.focus(), 20);
  };
  const closeModal = () => modal?.classList.add('hidden');

  $('btn-notice-open')?.addEventListener('click', openModal);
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
