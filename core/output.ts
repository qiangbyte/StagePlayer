import type { Incoming } from './util.js';
import type { Fit, Fade, LyricShow } from './render.js';
import { startScreen } from './screen-runtime.js';
import { createVideoMix } from './video-mix.js';
// 输出窗口入口

import {
  OUTPUT_EVENT, VIDEO_TIME_EVENT, renderOutput, controlVideo, applyFitMode, applyTransitionMode,
  setOutputAudioDevice, triggerStageFade,
} from './output-core.js';
import { appLog, listen, emit, invoke, lsGet, esc } from './util.js';

const stage = () => document.getElementById('output-stage')!;

let frozen = false;
let ctrlTimer: number | null = null;
let isFs = false;
let closing = false;

// 全局兜底：输出窗口没有告警 UI，渲染 / 脚本异常时大屏保持现状，
// 只把原因通知主控弹 toast（限频，避免逐帧报错刷屏）
let lastErrNotify = 0;
function reportError(where: string, err: unknown) {
  console.error(`[输出窗口] ${where}:`, err);
  const msg = String((err as {message?: unknown})?.message || err || '未知错误');
  const now = Date.now();
  if (now - lastErrNotify < 10000) return;
  lastErrNotify = now;
  appLog('ERROR', 'output-win', `${where}: ${msg}`);
  emit('output:error', { where, message: msg }).catch(() => {});
}
window.addEventListener('error', (e) => reportError('脚本错误', e.error || e.message));
window.addEventListener('unhandledrejection', (e) => reportError('异步错误', e.reason));

window.addEventListener('DOMContentLoaded', async () => {
  try {
    document.documentElement.toggleAttribute('data-low-spec', !!lsGet('sp.ui.lowSpec', false));
    applyTransitionMode(stage(), lsGet('sp.output.transition', 'fast') as Fade);
    renderOutput(stage(), { kind: 'clear' });
    applyFitMode(stage(), lsGet('sp.output.fit', 'contain') as Fit);
  } catch (err) { reportError('初始化渲染', err); }

  // 各事件独立注册：一个失败不影响其余，输出不至于彻底收不到推送
  const reg = async <K extends keyof Incoming>(event: K, handler: (event: {payload: Incoming[K]}) => void) => {
    try { await listen(event, handler); } catch (err) { reportError(`注册事件 ${event}`, err); }
  };
  const screen = startScreen('live', data => emit('screen:stats', data).catch(() => {}));
  const mix = createVideoMix(document.getElementById('scene')!, stage());
  screen.configure(lsGet('sp.screen.live', 'auto') as string);
  let revision = -1;
  let frame = -1;
  let videoRevision = -1;
  let nativeVideo = false;
  let failedFrame = -1;
  await reg(OUTPUT_EVENT, (e) => {
    const meta = e.payload?.__stage;
    const acknowledge = () => emit('stage:applied', {revision, frame}).catch(() => {});
    if (!meta) return;
    if (!Number.isSafeInteger(meta.revision) || !Number.isSafeInteger(meta.frame)
        || meta.revision <= revision || meta.frame < frame) return;
    revision = meta.revision;
    if (!e.payload.kind) screen.mark(meta.issuedAt);
    frozen = meta.frozen;
    document.getElementById('output-black-curtain')?.classList.toggle('show', meta.black);
    document.getElementById('output-freeze-badge')?.classList.toggle('show', frozen);
    // 遮罩或视频控制先于对应画面到达时，补取 PGM，不给缺失的帧回执。
    if (!e.payload.kind && frame !== meta.frame) {
      emit('output:ready', {}).catch(() => {});
      return;
    }
    if (meta.video) {
      if (frame !== meta.frame || frozen) return;
      videoRevision = revision;
      if (!nativeVideo) controlVideo(meta.video.action, meta.video.value);
      return acknowledge();
    }
    if (!e.payload.kind || (frame === meta.frame && failedFrame !== frame)) return acknowledge();
    if (meta.transition) stage().classList.remove('is-fading');
    applyTransitionMode(stage(), meta.transition || lsGet('sp.output.transition', 'fast') as Fade);
    try {
      // 视频的进度回报监听在 renderOutput 内部按元素绑定（opts.send），
      // 换片缓冲期有新旧两个 video，这里统一交给渲染层处理
      nativeVideo = Number.isSafeInteger(e.payload.nativeFrame);
      videoRevision = revision;
      mix.reset();
      screen.frame(0);
      let first = true;
      // 等待首帧再淡入，避免解码耗时把原生视频转场吃掉。
      failedFrame = -1;
      renderOutput(stage(), e.payload, {
        onMediaError(message) {
          failedFrame = meta.frame;
          reportError('素材加载', message);
        },
        present(img, serial, publishedMs) {
          mix.upload(img);
          screen.frame(serial, publishedMs);
          if (first) {
            triggerStageFade(stage());
            screen.mark(meta.issuedAt);
          }
          first = false;
        },
        take: !!meta.transition,
        send: (rep) => emit(VIDEO_TIME_EVENT, {...rep, frame:meta.frame, revision:videoRevision}).catch(() => {}),
      });
      if (nativeVideo) stage().classList.remove('is-fading');
    } catch (err) {
      // 渲染失败：大屏保持已显示的内容，不再做 fit / 视频回报，通知主控排查
      reportError(`渲染 ${e.payload?.kind || '?'} 内容`, err);
      return;
    }
    applyFitMode(stage(), lsGet('sp.output.fit', 'contain') as Fit);
    // 同类型差分渲染不经过全量换页的淡入路径。
    if (!nativeVideo && meta.transition === 'smooth' && !stage().classList.contains('is-fading') &&
        (e.payload.bg as LyricShow['bg'])?.mode !== 'chroma' && !e.payload.emergencyBg) triggerStageFade(stage());
    if (!nativeVideo) screen.mark(meta.issuedAt);
    frame = meta.frame;
    acknowledge();
  });
  await reg('output:config', (e) => {
    if (e.payload?.resolution) screen.configure(e.payload.resolution);
    if (e.payload?.fitMode) {
      applyFitMode(stage(), e.payload.fitMode);
      mix.refresh();
    }
    if (e.payload?.transition) applyTransitionMode(stage(), e.payload.transition);
    if (typeof e.payload?.lowSpec === 'boolean') {
      document.documentElement.toggleAttribute('data-low-spec', e.payload.lowSpec);
    }
    if (typeof e.payload?.audioDeviceName === 'string') {
      setOutputAudioDevice(e.payload.audioDeviceName).catch(() => {});
    }
  });
  await reg('output:notice', (e) => {
    const p = e.payload || {};
    const bar = document.getElementById('output-notice');
    const txt = document.getElementById('output-notice-text');
    if (!bar || !txt) return;
    bar.classList.toggle('hidden', !p.on);
    if (!p.on) return;
    const text = String(p.text || '');
    const changed = txt.textContent !== text;
    txt.textContent = text;
    bar.dataset.size = ['normal', 'large', 'xl'].includes(p.size) ? p.size : 'large';
    bar.dataset.pos = p.pos === 'top' ? 'top' : 'bottom';
    const scrollOn = p.scroll !== false;
    if (scrollOn) {
      const sec = Math.max(16, Math.min(34, Math.round(14 + text.length * 0.38)));
      bar.style.setProperty('--notice-dur', `${sec}s`);
      if (changed && bar.classList.contains('is-scroll')) {
        bar.classList.remove('is-scroll');
        void bar.offsetWidth;
      }
    }
    bar.classList.toggle('is-scroll', scrollOn);
  });
  // 实时字幕覆盖层（主控 captions 模块推送；冻结时主控侧不发）
  await reg('output:captions', (e) => {
    const p = e.payload || {};
    const box = document.getElementById('output-captions');
    if (!box) return;
    box.classList.toggle('hidden', !p.on);
    if (!p.on) return mix.refresh();
    const wrap = box.querySelector('.out-caption-lines')!;
    const parts = (p.lines || []).map((t) => `<div class="out-caption-line">${esc(String(t))}</div>`);
    if (p.partial) parts.push(`<div class="out-caption-line is-partial">${esc(String(p.partial))}</div>`);
    wrap.innerHTML = parts.join('');
    wrap.scrollTop = wrap.scrollHeight;
    mix.refresh();
  });

  // 回报输出窗口真实视口尺寸（切到任意比例扩展屏/LED 墙都立刻精准同步到主控监看）
  const reportSize = () => {
    const w = stage().clientWidth || window.innerWidth;
    const h = stage().clientHeight || window.innerHeight;
    if (w > 0 && h > 0) emit('output:size', { w, h }).catch(() => {});
  };
  document.getElementById('scene')!.addEventListener('layout', reportSize);
  let sizeTimer = 0;
  window.addEventListener('resize', () => { clearTimeout(sizeTimer); sizeTimer = setTimeout(reportSize, 180); });
  reportSize();
  setTimeout(reportSize, 400);

  // 通知主控：输出窗口已就绪，请重推当前画面
  try { await emit('output:ready', {}); } catch { /* ignore */ }
  setTimeout(() => { emit('output:ready', {}).catch(() => {}); }, 300);

  // 控制按钮默认隐藏：只有鼠标进入右上角热区才出现，离开约 0.8 秒后收起；
  // 鼠标在画面其它地方移动不打扰观众。指针静止 2 秒自动隐藏
  const ctrls = document.getElementById('output-ctrls')!;
  const hot = document.getElementById('output-hot')!;
  const showCtrls = () => {
    clearTimeout(ctrlTimer!);
    ctrls.classList.add('show');
  };
  const hideCtrlsSoon = () => {
    clearTimeout(ctrlTimer!);
    ctrlTimer = setTimeout(() => {
      if (!ctrls.matches(':hover') && !hot.matches(':hover')) ctrls.classList.remove('show');
    }, 800);
  };
  hot.addEventListener('mouseenter', showCtrls);
  hot.addEventListener('mouseleave', hideCtrlsSoon);
  ctrls.addEventListener('mouseenter', showCtrls);
  ctrls.addEventListener('mouseleave', hideCtrlsSoon);
  document.documentElement.addEventListener('mouseleave', hideCtrlsSoon);

  let cursorTimer = 0;
  document.addEventListener('mousemove', () => {
    document.body.classList.remove('hide-cursor');
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => {
      if (!ctrls.classList.contains('show')) document.body.classList.add('hide-cursor');
    }, 2000);
  });

  document.getElementById('oc-full')!.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleFs();
  });
  document.getElementById('oc-close')!.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeOutput();
  });

  document.addEventListener('dblclick', (e) => {
    if ((e.target as Element).closest('#output-ctrls')) return;
    toggleFs();
  });
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      // 退出全屏后，按住同一次 Esc 不能继续关闭窗口。
      if (!e.repeat) exitFsOrClose();
      return;
    }
    if (!e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      if (!e.repeat) toggleFs();
      return;
    }
    // 其余按键（上下换行、翻页、黑屏、段落跳转…）交给主控处理
    if (e.key.length === 1 || /^(Arrow|Page|Home|End|Enter)/.test(e.key)) {
      e.preventDefault();
      emit('output:key', { key: e.key, shiftKey: e.shiftKey, repeat: e.repeat }).catch(() => {});
    }
  });

  try {
    const win = window.__TAURI__!.window.getCurrentWindow();
    isFs = await win.isFullscreen();
    syncFsIcon();
    win.onResized(() => {
      win.isFullscreen().then((v) => { isFs = v; syncFsIcon(); }).catch(() => {});
    }).catch(() => {});
  } catch { /* ignore */ }
});

/** 全屏时显示「还原」图标，窗口模式显示「全屏」图标 */
function syncFsIcon() {
  const btn = document.getElementById('oc-full')!;
  if (!btn) return;
  btn.classList.toggle('is-fs', !!isFs);
  btn.dataset.tip = isFs ? '还原窗口（F）' : '全屏（F）';
}

async function currentWin() {
  return window.__TAURI__!.window.getCurrentWindow();
}

async function toggleFs() {
  try {
    const win = await currentWin();
    const cur = await win.isFullscreen();
    await win.setFullscreen(!cur);
    isFs = !cur;
    syncFsIcon();
  } catch {
    try {
      await invoke('set_output_fullscreen', { fullscreen: !isFs });
      isFs = !isFs;
    } catch { /* ignore */ }
  }
}

async function exitFsOrClose() {
  try {
    const win = await currentWin();
    const cur = await win.isFullscreen();
    if (cur || isFs) {
      await win.setFullscreen(false);
      isFs = false;
      return;
    }
  } catch {
    try {
      await invoke('set_output_fullscreen', { fullscreen: false });
      isFs = false;
      return;
    } catch { /* ignore */ }
  }
  await closeOutput();
}

/**
 * 可靠关闭：交给后端隐藏 + 强制销毁。
 * 不用 win.close()：全屏 / 置顶时它偶尔「成功返回但窗口还在」，之后再点也没反应
 */
async function closeOutput() {
  if (closing) return;
  closing = true;
  // 万一没关掉，过一会儿允许再点
  setTimeout(() => { closing = false; }, 1500);
  try {
    await invoke('close_output_window');
  } catch (err) {
    console.error('关闭输出窗口失败', err);
    try { await (await currentWin()).destroy(); } catch { /* ignore */ }
  }
}
