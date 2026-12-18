interface Options {title?: string; message?: string; defaultValue?: string; mode?: 'prompt' | 'confirm'; okText?: string; cancelText?: string; danger?: boolean; placeholder?: string}
// 自定义主题模态框：替代阻塞主线程且刺眼的原生 window.confirm / window.prompt
// 异步 Promise，弹窗期间计时器、音频电平表与大屏时钟继续流畅走动；完全跟随 5 套主题配色。

import { esc } from './util.js';

let activeCloser: (() => void) | null = null;

function openDialog(opts: Options & {mode: 'confirm'}): Promise<boolean>;
function openDialog(opts: Options & {mode: 'prompt'}): Promise<string | null>;
function openDialog({ title = '确认', message = '', mode = 'confirm', defaultValue = '', placeholder = '', okText = '确定', cancelText = '取消', danger = false }: Options) {
  // 若已有旧模态框未关闭，先取消旧的避免重叠
  if (activeCloser) activeCloser();

  return new Promise<boolean | string | null>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');

    const linesHtml = esc(message).replace(/\n/g, '<br>');
    const inputHtml = mode === 'prompt'
      ? `<input type="text" class="sp-modal-input" id="sp-modal-input" value="${esc(defaultValue)}" placeholder="${esc(placeholder)}" />`
      : '';

    mask.innerHTML = `
      <div class="sp-modal-card">
        <div class="sp-modal-title">${esc(title)}</div>
        ${message ? `<div class="sp-modal-msg">${linesHtml}</div>` : ''}
        ${inputHtml}
        <div class="sp-modal-actions">
          <button type="button" class="btn" data-role="cancel">${esc(cancelText)}</button>
          <button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-role="ok">${esc(okText)}</button>
        </div>
      </div>`;

    let done = false;
    const finish = (val: boolean | string | null) => {
      if (done) return;
      done = true;
      activeCloser = null;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };


    const inputEl = mask.querySelector<HTMLInputElement>('#sp-modal-input');
    const okBtn = mask.querySelector<HTMLElement>('[data-role="ok"]');
    const cancelBtn = mask.querySelector<HTMLElement>('[data-role="cancel"]');

    const submit = () => finish(mode === 'prompt' ? (inputEl?.value ?? '') : true);
    const cancel = () => finish(mode === 'prompt' ? null : false);

    activeCloser = cancel;
    okBtn?.addEventListener('click', submit);
    cancelBtn?.addEventListener('click', cancel);
    mask.addEventListener('click', (e) => {
      if (e.target === mask) cancel();
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Tab') {
        const controls = [inputEl, cancelBtn, okBtn].filter(Boolean);
        const i = controls.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        e.stopImmediatePropagation();
        const next = i < 0 ? (e.shiftKey ? controls.length - 1 : 0)
          : (i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length;
        controls[next]!.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        if (document.activeElement === cancelBtn) cancel();
        else if (!danger || document.activeElement === okBtn) submit();
      }
    };
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(mask);
    requestAnimationFrame(() => {
      if (done) return;
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
      } else {
        (danger ? cancelBtn : okBtn)?.focus();
      }
    });
  });
}

/**
 * 主题确认框（替代 window.confirm）
 * @param {string} message
 * @param {{ title?: string, okText?: string, cancelText?: string, danger?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export function uiConfirm(message: string, opts: Options = {}) {
  return openDialog({
    title: opts.title || '请确认',
    message,
    mode: 'confirm',
    okText: opts.okText || '确定',
    cancelText: opts.cancelText || '取消',
    danger: !!opts.danger,
  });
}

/**
 * 主题输入框（替代 window.prompt）
 * @param {string} message
 * @param {string} [defaultValue]
 * @param {{ title?: string, placeholder?: string, okText?: string, cancelText?: string }} [opts]
 * @returns {Promise<string | null>}
 */
export function uiPrompt(message: string, defaultValue = '', opts: Options = {}) {
  return openDialog({
    title: opts.title || '请输入',
    message,
    mode: 'prompt',
    defaultValue,
    placeholder: opts.placeholder || '',
    okText: opts.okText || '确定',
    cancelText: opts.cancelText || '取消',
  });
}
