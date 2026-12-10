// 主控窗口入口：模块切换、侧栏、输出控制、快捷键

import { initTimers } from './timers.js';
import { initAudio, toggleAudio, toggleAudioDuck, fadeOutPauseAudio, getAudioSnapshot, audioStep, audioSelectStep, playSelectedAudio, nudgeAudioVolume, restartAudio } from './audio.js';
import { initVideo, restartVideo, toggleVideo, nudgeVideoVolume } from './video.js';
import { initPpt, pptNavigate } from './ppt.js';
import { initPdf, pdfNavigate } from './pdf.js';
import { initProgram, programGo, programStep, programActiveType, programActiveItem, stepBgAudio, toggleBgAudio } from './program.js';
import { initBibleQuick, openBibleQuick, closeBibleQuick, isBibleQuickOpen, bibleQuickNavigate } from './bible-quick.js';
import { initSpl } from './spl.js';
import { initKaraoke } from './karaoke.js';
import { initLyricsShow, lyricsHandleKey, lyricsProgramKey } from './lyrics-show.js';
import { initTalkNotes } from './talk-notes.js';
import { initTranscribe, flushTranscribe } from './transcribe.js';
import { initTheme } from './theme.js';
import { initStageNotes } from './stage-notes.js';
import {
  setPreviewEl, getCurrentOutput, pushFitMode, pushTransitionMode, toggleBlack, isOutputBlack,
  setOutputFrozen, isOutputFrozen, isLowSpecMode, pushLowSpecMode, resyncOutput,
} from './output-main.js';
import { invoke, listen, lsGet, lsSet, lsApproxBytes, toast } from './util.js';
import { undoLast } from './undo.js';
import { flushStore } from './store-sync.js';
import { initVenue, monitorSigOf, resolveTargetMonitor } from './venue.js';
import { getMediaLibraryStats, cleanupMediaLibrary } from './media-vault.js';
import { initCaptions } from './captions.js';
import { initRemote } from './remote-main.js';
import { initLanSync } from './lan-sync.js';
import { initNotice } from './notice.js';
import { initPreShowCheck } from './preshow-check.js';
import { initFeatures } from './features.js';
import { uiConfirm } from './ui-dialog.js';
import { initAiSettingsPanel } from './ai-settings.js';
import { initUpdater } from './updater.js';
import { initMediaIndex } from './media-index.js';
import { emitBus } from './sp-bus.js';

const $ = (id) => document.getElementById(id);

const MODULES = {
  audio: { listTitle: '目录', importEv: 'sp:import-audio' },
  video: { listTitle: '目录', importEv: 'sp:import-video' },
  ppt: { listTitle: '目录 · 文稿', importEv: 'sp:import-ppt' },
  pdf: { listTitle: '目录 · 文档', importEv: 'sp:import-pdf' },
  program: { listTitle: '本场演出' },
  lyrics: { listTitle: '歌词库', importEv: 'sp:import-lyrics', noClear: true },
  spl: { listTitle: '声压测量' },
  talk: { listTitle: '讲话记录', noClear: true },
  transcribe: { listTitle: '转写记录', noClear: true },
};

const SIDEBAR_MAP = {
  audio: 'audio-list-wrap',
  video: 'video-list-wrap',
  ppt: 'ppt-docs-wrap',
  pdf: 'pdf-docs-wrap',
  program: 'program-events-wrap',
  lyrics: 'lyrics-list-wrap',
  talk: 'talk-list-wrap',
  transcribe: 'tr-list-wrap',
};

let module = 'audio';

/** 其它模块（如圣经快插）读取当前页签 */
export function getActiveModule() {
  return module;
}

const MODULE_NAMES = {
  program: '节目单',
  lyrics: '歌词投屏',
  audio: '音频库',
  video: '视频库',
  ppt: 'PPT 演示',
  pdf: 'PDF 文档',
  spl: '声压测量',
  talk: '讲话记录',
  transcribe: '录音转写',
};

const AUTO_WIDE_MODULES = new Set(['spl', 'transcribe']);
let previewUserCollapsed = !!lsGet('sp.ui.previewCollapsed', false);

function applyPreviewCollapsed(collapsed) {
  const app = $('app');
  const btn = $('preview-toggle');
  if (!app || !btn) return;
  app.classList.toggle('preview-collapsed', !!collapsed);
  btn.textContent = collapsed ? '◂' : '▸';
  btn.title = collapsed ? '展开右侧栏（输出预览 / 演出备忘）' : '收起右侧栏（腾出更多空间）';
}

function switchModule(m) {
  if (m === 'pdf') m = 'ppt';
  if (!MODULES[m]) return;
  module = m;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.module === m));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.dataset.module === m));
  document.querySelectorAll('#sidebar .file-list-wrap').forEach((w) => (w.style.display = 'none'));
  const hasSidebar = !!SIDEBAR_MAP[m];
  $('app')?.classList.toggle('no-sidebar', !hasSidebar);
  const wrap = hasSidebar ? document.getElementById(SIDEBAR_MAP[m]) : null;
  if (wrap) wrap.style.display = 'flex';
  const showIO = !!MODULES[m].importEv;
  $('btn-import').style.display = showIO ? '' : 'none';
  $('btn-clear').style.display = showIO && !MODULES[m].noClear ? '' : 'none';
  $('list-title').textContent = MODULES[m].listTitle;
  const modBadge = $('topbar-mod-badge');
  if (modBadge) modBadge.textContent = MODULE_NAMES[m] || m;
  // 声压 / 转写等宽屏工具页自动轻收起右侧预览栏；切回演播模块自动恢复用户偏好
  applyPreviewCollapsed(AUTO_WIDE_MODULES.has(m) ? true : previewUserCollapsed);
  document.dispatchEvent(new CustomEvent('sp:module-change', { detail: m }));
  emitBus('sp:module-change', m);
}

document.addEventListener('sp:switch-module', (e) => {
  if (e.detail && MODULES[e.detail]) switchModule(e.detail);
});

/** 右侧「输出预览 + 演出备忘」栏、左侧模块导航、左侧列表栏与顶部计时器均可折叠；状态会记住 */
function initPreviewCollapse() {
  const app = $('app');
  const btn = $('preview-toggle');
  if (app && btn) {
    applyPreviewCollapsed(previewUserCollapsed);
    btn.addEventListener('click', () => {
      const next = !app.classList.contains('preview-collapsed');
      applyPreviewCollapsed(next);
      // 仅在常规演播模块保存用户偏好，工具页临时展开/收起不覆盖演播偏好
      if (!AUTO_WIDE_MODULES.has(module)) {
        previewUserCollapsed = next;
        lsSet('sp.ui.previewCollapsed', next);
      }
    });
    $('preview')?.querySelector('.preview-head-title')?.addEventListener('click', () => {
      if (app.classList.contains('preview-collapsed')) btn.click();
    });
  }

  // 左侧模块导航轨折叠（Alt+N）
  const railBtn = $('btn-rail-toggle');
  const applyRailCollapsed = (collapsed) => {
    if (!app) return;
    app.classList.toggle('rail-collapsed', !!collapsed);
    if (railBtn) {
      railBtn.classList.toggle('is-active', !!collapsed);
      railBtn.title = collapsed ? '展开左侧模块导航（Alt+N）' : '收起左侧模块导航（Alt+N）';
    }
  };
  applyRailCollapsed(!!lsGet('sp.ui.railCollapsed', false));
  railBtn?.addEventListener('click', () => {
    const next = !app.classList.contains('rail-collapsed');
    applyRailCollapsed(next);
    lsSet('sp.ui.railCollapsed', next);
  });

  // 左侧目录/列表栏折叠（Alt+S）
  const sideBtn = $('sidebar-toggle');
  const applySidebarCollapsed = (collapsed) => {
    if (!app) return;
    app.classList.toggle('sidebar-collapsed', !!collapsed);
    if (sideBtn) {
      sideBtn.textContent = collapsed ? '▸' : '◂';
      sideBtn.title = collapsed ? '展开左侧列表栏（Alt+S）' : '收起左侧列表栏（Alt+S）';
    }
  };
  applySidebarCollapsed(!!lsGet('sp.ui.sidebarCollapsed', false));
  sideBtn?.addEventListener('click', () => {
    const next = !app.classList.contains('sidebar-collapsed');
    applySidebarCollapsed(next);
    lsSet('sp.ui.sidebarCollapsed', next);
  });
  $('list-title')?.addEventListener('click', () => {
    if (app?.classList.contains('sidebar-collapsed')) sideBtn?.click();
  });

  // 顶部计时器条显示状态（默认折叠，可在「聚会倒计时」弹窗中开关；Alt+T 打开聚会倒计时弹窗）
  const applyTimersCollapsed = (collapsed) => {
    if (!app) return;
    app.classList.toggle('timers-collapsed', !!collapsed);
    const chk = $('cd-show-topbar-bar');
    if (chk) chk.checked = !collapsed;
  };
  applyTimersCollapsed(lsGet('sp.ui.timersCollapsed', true) !== false);
  $('cd-show-topbar-bar')?.addEventListener('change', (e) => {
    const collapsed = !e.target.checked;
    applyTimersCollapsed(collapsed);
    lsSet('sp.ui.timersCollapsed', collapsed);
  });
}

/** 左侧目录栏 & 右侧预览栏可拖拽调宽（记住上次宽度，双击分隔线恢复默认） */
function initSplitters() {
  const bindDrag = (handleId, targetId, lsKey, minW, maxW, fromRight = false) => {
    const handle = $(handleId);
    const target = $(targetId);
    if (!handle || !target) return;
    const applyW = (w) => {
      if (w == null) {
        target.style.width = '';
        target.style.flexBasis = '';
        return;
      }
      const clamped = Math.round(Math.max(minW, Math.min(maxW, w)));
      target.style.width = `${clamped}px`;
      target.style.flexBasis = `${clamped}px`;
    };
    const saved = Number(lsGet(lsKey, 0));
    if (saved >= minW && saved <= maxW) applyW(saved);

    handle.addEventListener('dblclick', () => {
      applyW(null);
      lsSet(lsKey, 0);
    });
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (fromRight && $('app')?.classList.contains('preview-collapsed')) return;
      if (!fromRight && $('app')?.classList.contains('sidebar-collapsed')) return;
      e.preventDefault();
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add('is-dragging');
      document.body.classList.add('is-resizing');
      const startX = e.clientX;
      const startW = target.getBoundingClientRect().width;
      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        applyW(fromRight ? startW - dx : startW + dx);
      };
      const onUp = () => {
        handle.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const finalW = Math.round(target.getBoundingClientRect().width);
        if (finalW >= minW && finalW <= maxW) lsSet(lsKey, finalW);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  };
  bindDrag('split-sidebar', 'sidebar', 'sp.ui.sidebarW', 165, 360, false);
  bindDrag('split-preview', 'preview', 'sp.ui.previewW', 260, 560, true);
}

function initTabs() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => switchModule(tab.dataset.module));
  });
  $('btn-import').addEventListener('click', () => {
    const ev = MODULES[module].importEv;
    if (ev) document.dispatchEvent(new CustomEvent(ev));
  });
  $('btn-clear').addEventListener('click', () => {
    document.dispatchEvent(new CustomEvent('sp:clear-list'));
  });
}

function initSettings() {
  const pop = $('settings-pop');
  const selMonitor = $('sel-monitor');
  const selFit = $('sel-fit');
  const selDevice = $('sel-audio-device');
  let cachedMonitors = [];

  selFit.value = lsGet('sp.output.fit', 'contain');
  selFit.addEventListener('change', () => {
    lsSet('sp.output.fit', selFit.value);
    pushFitMode(selFit.value);
  });

  const selTrans = $('sel-transition');
  if (selTrans) {
    selTrans.value = lsGet('sp.output.transition', 'fast');
    selTrans.addEventListener('change', () => {
      lsSet('sp.output.transition', selTrans.value);
      pushTransitionMode(selTrans.value);
    });
  }

  const chkLowSpec = $('chk-low-spec');
  if (chkLowSpec) {
    const initialLow = isLowSpecMode();
    chkLowSpec.checked = initialLow;
    document.documentElement.toggleAttribute('data-low-spec', initialLow);
    chkLowSpec.addEventListener('change', () => {
      const on = !!chkLowSpec.checked;
      pushLowSpecMode(on);
      document.dispatchEvent(new CustomEvent('sp:low-spec-change', { detail: on }));
      toast(on ? '已开启低配流畅模式（静态背景 · 禁预览双路解码 · 直切）' : '已关闭低配流畅模式');
    });
  }

  const fmtBytes = (n) => {
    const v = Number(n) || 0;
    if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
    if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`;
    return `${v} B`;
  };

  async function refreshMediaStats() {
    const summary = $('media-vault-summary');
    const cleanBtn = $('btn-media-clean');
    if (!summary) return;
    summary.textContent = '正在统计素材库空间…';
    try {
      const st = await getMediaLibraryStats();
      const orphanTip = st.orphanCount > 0
        ? ` · 未引用 ${st.orphanCount} 个（${fmtBytes(st.orphanBytes)}）`
        : ' · 无冗余文件';
      const lsBytes = lsApproxBytes();
      const lsWarn = lsBytes > 3.5 * 1024 * 1024 ? '（偏高，建议清理旧记录）' : '';
      summary.textContent = `已存 ${st.fileCount} 个文件（${fmtBytes(st.totalBytes)}）${orphanTip} ｜ 配置缓存 ${fmtBytes(lsBytes)} / 5 MB${lsWarn}`;
      if (cleanBtn) cleanBtn.disabled = st.orphanCount <= 0;
    } catch (err) {
      summary.textContent = '统计失败：' + (err?.message || err);
    }
  }

  $('btn-media-stats')?.addEventListener('click', refreshMediaStats);
  $('btn-media-clean')?.addEventListener('click', async () => {
    let st;
    try {
      st = await getMediaLibraryStats();
    } catch (err) {
      toast('统计失败：' + (err?.message || err));
      return;
    }
    if (!st?.orphanCount) {
      toast('没有可清理的未引用素材');
      refreshMediaStats();
      return;
    }
    if (!(await uiConfirm(`确定清理 ${st.orphanCount} 个未被任何曲库、文稿库或节目单引用的素材副本（约 ${fmtBytes(st.orphanBytes)}）？\n清理后不可通过 Ctrl+Z 恢复。`, { title: '清理未引用素材', okText: '确认清理', danger: true }))) {
      return;
    }
    try {
      const res = await cleanupMediaLibrary();
      toast(`已清理 ${res.removedCount} 个未引用文件，释放 ${fmtBytes(res.freedBytes)}`);
    } catch (err) {
      toast('清理失败：' + (err?.message || err), 6000);
    }
    refreshMediaStats();
  });

  // 设置面板顶部 4 栏分页（外观 / 显示与投屏 / 音频 / 存储）
  const switchSettingsTab = (tabName) => {
    const tabs = pop.querySelectorAll('.pop-tab');
    const panes = pop.querySelectorAll('.pop-pane');
    tabs.forEach((b) => {
      const on = b.dataset.popTab === tabName;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    panes.forEach((p) => p.classList.toggle('hidden', p.dataset.popPane !== tabName));
    if (tabName === 'display') refreshMonitors();
    else if (tabName === 'audio') refreshAudioDevices();
    else if (tabName === 'storage') refreshMediaStats();
  };
  pop.querySelectorAll('.pop-tab').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      switchSettingsTab(btn.dataset.popTab);
    });
  });

  $('btn-settings').addEventListener('click', (e) => {
    e.stopPropagation();
    pop.classList.toggle('hidden');
    if (!pop.classList.contains('hidden')) {
      refreshMonitors();
      refreshAudioDevices();
      refreshMediaStats();
    }
  });
  $('btn-settings-close')?.addEventListener('click', (e) => {
    e.stopPropagation();
    pop.classList.add('hidden');
  });
  pop.addEventListener('click', (e) => {
    if (e.target === pop) pop.classList.add('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!pop.classList.contains('hidden') && !e.target.closest('.settings-wrap')) {
      pop.classList.add('hidden');
    }
  });

  async function refreshMonitors() {
    try {
      const monitors = await invoke('list_monitors');
      cachedMonitors = monitors;
      const target = resolveTargetMonitor(monitors);
      selMonitor.innerHTML = monitors.map((m) => {
        const sizeTxt = `${m.width}×${m.height}`;
        const tag = m.is_primary ? '主屏' : '扩展屏';
        const star = target !== null && m.index === target ? ' ✔ 当前投屏' : '';
        return `<option value="${m.index}">${m.index + 1}. ${tag} ${m.name ? m.name + ' ' : ''}${sizeTxt}${star}</option>`;
      }).join('');
      if (target !== null) selMonitor.value = String(target);
    } catch { /* ignore */ }
  }

  async function refreshAudioDevices() {
    try {
      const devices = await invoke('list_audio_output_devices');
      // 声卡按名称记（插拔 USB 声卡后序号会变）；旧版只存了序号的，这里换成名称
      let savedName = lsGet('sp.audio.deviceName', null);
      const legacyIdx = lsGet('sp.audio.device', null);
      if (!savedName && legacyIdx != null) {
        const hit = devices.find((d) => d.index === +legacyIdx);
        if (hit) {
          savedName = hit.name;
          lsSet('sp.audio.deviceName', savedName);
          lsSet('sp.audio.device', null);
        }
      }
      const missing = savedName && !devices.some((d) => d.name === savedName);
      selDevice.innerHTML = '<option value="">系统默认</option>' + devices.map((d) =>
        `<option value="${escAttr(d.name)}">${escAttr(d.name)}${d.is_default ? '（系统默认）' : ''}</option>`
      ).join('') + (missing ? `<option value="${escAttr(savedName)}">${escAttr(savedName)}（未连接，暂用系统默认）</option>` : '');
      selDevice.value = savedName || '';
    } catch { /* ignore */ }
  }

  function escAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  }

  $('btn-refresh-devices').addEventListener('click', refreshAudioDevices);

  selDevice.addEventListener('change', () => {
    const v = selDevice.value;
    lsSet('sp.audio.deviceName', v === '' ? null : v);
    lsSet('sp.audio.device', null);
    document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
  });

  $('btn-apply-monitor').addEventListener('click', async () => {
    const idx = parseInt(selMonitor.value, 10);
    if (isNaN(idx)) return;
    lsSet('sp.output.monitor', idx);
    const sig = monitorSigOf(cachedMonitors.find((m) => m.index === idx));
    if (sig) lsSet('sp.output.monitorSig', sig);
    await openOutput(true, idx);
  });

  // 切换下拉即记住目标屏特征与序号（下次全屏输出直接用，插拔副屏不跑偏）
  selMonitor.addEventListener('change', () => {
    const idx = parseInt(selMonitor.value, 10);
    if (!isNaN(idx)) {
      lsSet('sp.output.monitor', idx);
      const sig = monitorSigOf(cachedMonitors.find((m) => m.index === idx));
      if (sig) lsSet('sp.output.monitorSig', sig);
    }
  });

  const chkTop = $('chk-topmost');
  chkTop.checked = lsGet('sp.output.topmost', false);
  chkTop.addEventListener('change', async () => {
    lsSet('sp.output.topmost', chkTop.checked);
    try { await invoke('set_output_always_on_top', { onTop: chkTop.checked }); } catch { /* ignore */ }
  });

  initVenue();

  // 设置面板底部展示当前版本号
  const verEl = $('app-version');
  if (verEl) {
    window.__TAURI__?.app?.getVersion?.()
      .then((v) => { if (v) verEl.textContent = `StagePlayer v${v}`; })
      .catch(() => {});
  }
}

let outputReadyAt = 0;
let outputOpen = false;

/** 刷新右侧预览标题栏的 ON AIR 实时状态徽标 + 顶栏输出按钮状态 + 监看屏 Tally 灯边 */
function updateOnAirBadge() {
  const badge = $('onair-badge');
  const txt = $('onair-text');
  const wrap = $('preview-wrap');
  const fsBtn = $('btn-fs-output');
  const fsSpan = fsBtn?.querySelector('span');
  const state = !outputOpen
    ? 'is-off'
    : isOutputBlack()
      ? 'is-black'
      : isOutputFrozen()
        ? 'is-frozen'
        : 'is-live';
  if (wrap) {
    wrap.classList.remove('is-off', 'is-live', 'is-black', 'is-frozen');
    wrap.classList.add(state);
  }
  if (fsBtn) {
    fsBtn.classList.remove('is-off', 'is-live', 'is-black', 'is-frozen');
    fsBtn.classList.add(state);
    if (fsSpan) {
      fsSpan.textContent = state === 'is-live'
        ? '投屏中'
        : state === 'is-frozen'
          ? '已冻结'
          : state === 'is-black'
            ? '黑屏中'
            : '全屏输出';
    }
  }
  if (!badge || !txt) return;
  badge.classList.remove('is-off', 'is-live', 'is-black', 'is-frozen');
  badge.classList.add(state);
  if (state === 'is-off') {
    txt.textContent = '未投屏';
    badge.title = '大屏输出窗口尚未打开（按 F 或点「全屏输出」）';
  } else if (state === 'is-frozen') {
    txt.textContent = '已冻结';
    badge.title = '大屏画面已冻结，主控翻页不会影响观众看到的内容';
  } else if (state === 'is-black') {
    txt.textContent = '黑屏中';
    badge.title = '大屏当前为黑屏（再按 B 或点「黑屏」恢复）';
  } else {
    txt.textContent = '投屏中';
    badge.title = '大屏正在实时输出（ON AIR）';
  }
}

/**
 * 打开输出窗口并投到扩展屏/所选显示器
 * @param {boolean} fullscreen 是否铺满该屏
 * @param {number|null} [forceIndex] 强制指定显示器索引
 */
async function openOutput(fullscreen, forceIndex = null) {
  try {
    const startedAt = performance.now();
    const monitors = await invoke('list_monitors');
    const target = resolveTargetMonitor(monitors, forceIndex);
    const mon = monitors.find((m) => m.index === target);
    // 扩展屏丢失保护：仅剩主屏且非首次/曾连接过扩展屏时，全屏前轻确认避免覆盖主控
    if (fullscreen && monitors.length === 1 && mon?.is_primary && forceIndex === null) {
      const prevSig = String(lsGet('sp.output.monitorSig', '') || '');
      if (prevSig && prevSig !== monitorSigOf(mon)) {
        const ok = await uiConfirm('未检测到扩展屏，当前仅剩主屏。是否仍在主屏全屏输出？', {
          title: '未检测到扩展屏',
          okText: '主屏全屏',
        });
        if (!ok) return;
      }
    }
    if (target !== null) lsSet('sp.output.monitor', target);
    if (mon) lsSet('sp.output.monitorSig', monitorSigOf(mon));

    // 创建时就落到目标屏，避免先出现在主屏再跳
    await invoke('open_output_window', { monitorIndex: target });
    await new Promise((r) => setTimeout(r, 180));

    if (target !== null) {
      const info = await invoke('place_output_on_monitor', {
        index: target,
        fullscreen: !!fullscreen,
      });
      const tag = info?.is_primary ? '主屏' : '扩展屏';
      toast(`已投到${tag}${info?.name ? ' ' + info.name : ''}（${info?.width || ''}×${info?.height || ''}）`);
    } else if (fullscreen) {
      await invoke('set_output_fullscreen', { fullscreen: true });
    }

    // 置顶（扩展屏投屏默认建议置顶，防止被遮挡）
    const topmost = lsGet('sp.output.topmost', false);
    if (topmost || (mon && !mon.is_primary)) {
      try { await invoke('set_output_always_on_top', { onTop: true }); } catch { /* ignore */ }
    }

    outputOpen = true;
    updateOnAirBadge();

    // 优先由输出窗口 output:ready 事件握手同步；若新建冷启动尚未触发 ready，仅做一次 450ms 兜底
    if (outputReadyAt >= startedAt) {
      resyncOutput();
    } else {
      resyncOutput();
      setTimeout(() => {
        if (outputReadyAt < startedAt) resyncOutput();
      }, 450);
    }
  } catch (err) {
    toast('打开输出窗口失败：' + err);
  }
}

/** 从主控关闭扩展屏输出（演出场景不必跑到大屏点关闭） */
async function closeOutputFromMain() {
  try {
    await invoke('close_output_window');
    outputOpen = false;
    updateOnAirBadge();
    toast('已关闭输出窗口');
  } catch (err) {
    toast('关闭失败：' + err);
  }
}

/** 确保主控有「关闭输出」按钮（兼容旧版嵌入的 HTML） */
function ensureCloseOutputButton() {
  let btn = $('btn-close-output');
  if (!btn) {
    const wrap = document.querySelector('.output-controls');
    const after = $('btn-fs-output') || $('btn-open-output');
    btn = document.createElement('button');
    btn.id = 'btn-close-output';
    btn.className = 'btn danger';
    btn.title = '关闭扩展屏输出（快捷键 Esc / X）';
    btn.textContent = '关闭输出';
    if (wrap && after) after.insertAdjacentElement('afterend', btn);
    else if (wrap) wrap.insertBefore(btn, wrap.firstChild);
  }
  btn.style.display = '';
  btn.textContent = btn.closest('.output-pill') ? '关闭' : '关闭输出';
  btn.classList.add('danger');
  // 旧版「输出窗口」按钮改成次要入口，避免占位
  const oldOpen = $('btn-open-output');
  if (oldOpen && (oldOpen.textContent || '').includes('输出窗口')) {
    oldOpen.textContent = '打开输出';
    oldOpen.style.display = 'none';
  }
  return btn;
}

let liveLocked = false;

function setLiveLock(next, silent = false) {
  liveLocked = !!next;
  document.body.classList.toggle('live-locked', liveLocked);
  const btn = $('btn-live-lock');
  if (btn) {
    btn.classList.toggle('is-locked', liveLocked);
    const txt = btn.querySelector('.lock-txt');
    if (txt) txt.textContent = liveLocked ? '已锁定' : '现场锁';
    else btn.textContent = liveLocked ? '已锁定' : '现场锁';
  }
  if (!silent) {
    toast(liveLocked
      ? '已开启现场防误触锁：禁用清空/删除/导入与误关大屏单键（Ctrl+L 解锁）'
      : '已关闭现场防误触锁');
  }
}

function initLiveLock() {
  $('btn-live-lock')?.addEventListener('click', () => setLiveLock(!liveLocked));
  // 捕获阶段拦截危险按钮与危险右键项，无需改写所有模块事件逻辑
  document.addEventListener('click', (e) => {
    if (!liveLocked) return;
    const hit = e.target?.closest?.(
      '#btn-clear, #btn-import, [data-act="del"], [data-op="del"], #pg-delete, #pg-del-sel, #pg-clear-items, #pg-import, #pg-add-mixed, #bg-audio-add, #lshow-del, #lyrics-batch-del, #lyrics-import, #lyrics-import-ppt, #lyrics-import-live-ppt, #talk-del, #tr-del, #ai-key-clear, #audio-dir-del, #video-dir-del, #ppt-dir-del, #pdf-dir-del, #btn-venue-del, #btn-media-clean, .sp-ctx-item.is-danger',
    );
    if (!hit) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    toast('已开启现场防误触锁（Ctrl+L 或点顶部「已锁定」解锁）');
  }, true);
}

function initOutputControls() {
  initLiveLock();
  const btnClose = ensureCloseOutputButton();
  $('btn-open-output')?.addEventListener('click', () => openOutput(false));
  $('btn-fs-output')?.addEventListener('click', () => openOutput(true));
  document.addEventListener('sp:open-output', (e) => {
    openOutput(e.detail?.fullscreen !== false);
  });
  btnClose.addEventListener('click', () => closeOutputFromMain());
  $('btn-black').addEventListener('click', () => {
    toggleBlack();
    updateOnAirBadge();
  });
  document.addEventListener('sp:output-black-change', () => updateOnAirBadge());
  const btnFreeze = $('btn-freeze');
  btnFreeze.addEventListener('click', () => {
    const next = !isOutputFrozen();
    setOutputFrozen(next);
    btnFreeze.classList.toggle('active', next);
    btnFreeze.textContent = next ? '解冻' : '冻结';
    btnFreeze.classList.toggle('primary', next);
    updateOnAirBadge();
  });

  // 关闭主窗口前先落盘；存盘失败时让用户重试或明确选择仍然退出。
  listen('main:close-requested', async (event) => {
    try { await invoke('close_request_handled', { active: true }); } catch { /* ignore */ }
    if (event.payload && !(await uiConfirm('大屏正在投屏，确定退出演出播放器吗？\n退出后大屏会一起关闭。', { title: '确认退出', okText: '仍然退出', danger: true }))) {
      try { await invoke('close_request_handled', { active: false }); } catch { /* ignore */ }
      return;
    }

    try { await flushTranscribe(); } catch { /* ignore */ }
    let saved = false;
    try { saved = await flushStore(); } catch { saved = false; }
    while (!saved) {
      const retry = await uiConfirm(
        '演出数据保存失败，目前改动只在本机缓存中。\n\n选择“重试保存”再次尝试；选择“仍然退出”放弃落盘。',
        { title: '保存失败', okText: '重试保存', cancelText: '仍然退出' },
      );
      if (!retry) break;
      try { saved = await flushStore(); } catch { saved = false; }
    }

    try {
      await invoke('quit_app');
    } catch (err) {
      try { await invoke('close_request_handled', { active: false }); } catch { /* ignore */ }
      toast('退出播放器失败：' + err, 6000);
    }
  }).catch(() => {});

  // 输出窗口加载完成后自动同步画面并更新 ON AIR 徽标
  listen('output:ready', () => {
    outputReadyAt = performance.now();
    outputOpen = true;
    updateOnAirBadge();
    resyncOutput();
  }).catch(() => {});

  // 无论从主控按钮、扩展屏右上角还是 Alt+F4 关闭输出窗口，ON AIR 与 Tally 灯边均立刻归位
  listen('output:closed', () => {
    outputOpen = false;
    updateOnAirBadge();
  }).catch(() => {});

  listen('output:set', () => {
    updateOnAirBadge();
  }).catch(() => {});

  updateOnAirBadge();
}

/** 快捷键速查弹窗 + 节目单工具栏下拉菜单交互 */
function initUiPopovers() {
  // 1) 快捷键速查弹窗
  const kbModal = $('shortcuts-modal');
  const openKb = () => kbModal?.classList.remove('hidden');
  const closeKb = () => kbModal?.classList.add('hidden');
  $('btn-shortcuts')?.addEventListener('click', openKb);
  $('shortcuts-close')?.addEventListener('click', closeKb);
  kbModal?.addEventListener('click', (e) => {
    if (e.target === kbModal) closeKb();
  });

  // 2) 节目单工具栏「＋ 添加节目」「管理演出」下拉菜单
  const closePgMenus = () => {
    document.querySelectorAll('.pg-menu').forEach((m) => m.classList.add('hidden'));
    document.querySelectorAll('[data-pg-menu]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  };
  document.querySelectorAll('[data-pg-menu]').forEach((trigger) => {
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetId = `pg-menu-${trigger.dataset.pgMenu}`;
      const menu = $(targetId);
      if (!menu) return;
      const willOpen = menu.classList.contains('hidden');
      closePgMenus();
      if (willOpen) {
        menu.classList.remove('hidden');
        trigger.setAttribute('aria-expanded', 'true');
      }
    });
  });
  document.querySelectorAll('.pg-menu .pg-menu-item').forEach((item) => {
    item.addEventListener('click', () => closePgMenus());
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest?.('.pg-menu-wrap')) closePgMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePgMenus();
  });
}

/** 根据当前模块或输出内容翻页 / 切歌 */
function navigatePages(delta) {
  // 音频页：←/→ 上一曲 / 下一曲
  if (module === 'audio') return audioStep(delta);
  if (module === 'ppt') return pptNavigate(delta);
  if (module === 'pdf') return pdfNavigate(delta);
  if (module === 'program') {
    // 节目单走台：含音乐在内，方向键与 Enter 一样翻条
    const t = programActiveType();
    if (t === 'audio' || t === 'ppt' || t === 'pdf' || t === 'bible' || t === 'blank' || t === 'image' || t === 'video' || t === 'lyrics') {
      return programStep(delta);
    }
    const kind = getCurrentOutput().kind;
    if (kind === 'ppt' || kind === 'pdf' || kind === 'bible' || kind === 'blank' || kind === 'image' || kind === 'video') {
      return programStep(delta);
    }
  }
  // 在任意模块，若输出是 PPT/PDF/临时经文会话也允许翻页
  const kind = getCurrentOutput().kind;
  if (kind === 'bible' && bibleQuickNavigate(delta)) return true;
  if (kind === 'ppt') return pptNavigate(delta);
  if (kind === 'pdf') return pdfNavigate(delta);
  return false;
}

/** 正在输入文字（文本框 / 多行编辑）；滑块、勾选框、下拉框不算 */
function isTyping(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA' || el.isContentEditable) return true;
  if (el.tagName !== 'INPUT') return false;
  return ['text', 'search', 'number', 'email', 'url', 'password', 'tel', ''].includes(el.type || '');
}

/** 音量提示只占一条：按住 ↑/↓ 时原地刷新数字，不刷屏 */
let volToastTimer = 0;
function showVolumeToast(v) {
  let box = document.getElementById('sp-toast-box');
  if (!box) {
    toast(`音乐音量 ${Math.round(v * 100)}%`, 1500);
    return;
  }
  let el = document.getElementById('sp-vol-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sp-vol-toast';
    el.className = 'sp-toast';
    box.appendChild(el);
  }
  el.textContent = `音乐音量 ${Math.round(v * 100)}%`;
  clearTimeout(volToastTimer);
  volToastTimer = setTimeout(() => el.remove(), 1500);
}

function initKeyboard() {
  // G 连按两次（约 450ms 内）= 从头重新播放当前音乐/视频
  let lastGAt = 0;
  const G_DOUBLE_MS = 450;

  // 输出窗口获得焦点时，按键转发到这里（全屏在同一块屏上时常见）
  listen('output:key', (ev) => {
    const k = ev.payload || {};
    // 手机远程的按键也走这条链：焦点若停在主控的输入框里会被 isTyping 守卫吞掉，
    // 先失焦再重放，保证远程指令不被输入框挡住
    const active = document.activeElement;
    if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
      active.blur();
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k.key, shiftKey: !!k.shiftKey, bubbles: true, cancelable: true }));
  }).catch(() => {});

  document.addEventListener('keydown', (e) => {
    // Ctrl+L：切换现场防误触锁（即使光标在输入框中也可随时锁定/解锁）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      setLiveLock(!liveLocked);
      return;
    }
    // Ctrl+J：任意模块打开圣经快插（输入框里也能开，方便现场临时插经文）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'j' || e.key === 'J')) {
      e.preventDefault();
      if (isBibleQuickOpen()) closeBibleQuick();
      else openBibleQuick();
      return;
    }
    if (e.key === 'Escape' && isBibleQuickOpen()) {
      e.preventDefault();
      closeBibleQuick();
      return;
    }

    let active = document.activeElement;
    // 在搜索框等输入框中按 Esc：先失焦，让演播快捷键立刻恢复生效
    if (e.key === 'Escape' && isTyping(active)) {
      e.preventDefault();
      active.blur?.();
      return;
    }
    // 正在打字：快捷键全部让开（讲话记录 / 备注 / 搜索框等）
    if (isTyping(active)) return;

    const isSpace = e.key === ' ';
    const isEnter = e.key === 'Enter';
    const tag = active?.tagName;

    // 空格是演出主快捷键（暂停音乐 / 换行 / 下一条）：
    // 焦点若留在「循环」按钮、音量滑条、下拉框上，浏览器会先点控件，导致歌停不掉。
    if (isSpace) {
      if (active && active !== document.body && active !== document.documentElement) {
        const sticky =
          tag === 'BUTTON' ||
          tag === 'SELECT' ||
          tag === 'SUMMARY' ||
          (tag === 'INPUT' &&
            ['range', 'checkbox', 'radio', 'button', 'file', 'color'].includes(active.type || ''));
        if (sticky) {
          e.preventDefault();
          active.blur();
        }
      }
    } else {
      // 歌词模块：点过滑块 / 下拉框 / 按钮后焦点留在控件上，上下键仍要能换行
      if (
        module === 'lyrics' &&
        !isEnter &&
        active &&
        active !== document.body &&
        ['INPUT', 'SELECT', 'BUTTON'].includes(tag)
      ) {
        active.blur();
      }
      // 翻页笔（PageUp/PageDown）以及 PPT/PDF 页面的方向键/空格：只要不在打字，自动移出下拉框/滑块/按钮焦点，确保翻页笔随时灵敏
      const isClickerKey = e.key === 'PageDown' || e.key === 'PageUp'
        || ((module === 'ppt' || module === 'pdf') && (
          e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === ' '
        ));
      if (isClickerKey && active && !isTyping(active) && active !== document.body) {
        active.blur();
      }
      active = document.activeElement;
      if (isTyping(active) || active?.tagName === 'SELECT') return;
      // Enter 聚焦按钮时只保留按钮自身点击，避免同时切歌或推进节目
      if (active?.tagName === 'BUTTON' && isEnter) return;
      // 其它模块：焦点在文本以外的 INPUT（如音量滑块）上时不抢快捷键
      if (module !== 'lyrics' && active?.tagName === 'INPUT') return;
    }

    // Ctrl+Z：撤销最近一次移除 / 清空（文字输入框里仍是普通的撤销输入）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      undoLast();
      return;
    }

    // Alt+1~6：快速切换 6 个主演播模块（节目单/歌词/音频/视频/PPT/PDF）
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && /^[1-6]$/.test(e.key)) {
      const quickMods = ['program', 'lyrics', 'audio', 'video', 'ppt', 'pdf'];
      const targetMod = quickMods[Number(e.key) - 1];
      if (targetMod) {
        e.preventDefault();
        switchModule(targetMod);
        return;
      }
    }

    // Alt+N / Alt+S / Alt+P / Alt+T / Alt+K：一键收起/展开 导航栏/左侧栏/预览栏/计时器 & 直播绿幕间隙清字
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const k = e.key.toLowerCase();
      if (k === 'n') { e.preventDefault(); $('btn-rail-toggle')?.click(); return; }
      if (k === 's') { e.preventDefault(); $('sidebar-toggle')?.click(); return; }
      if (k === 'p') { e.preventDefault(); $('preview-toggle')?.click(); return; }
      if (k === 't') { e.preventDefault(); $('btn-timers-toggle')?.click(); return; }
      if (k === 'k') { e.preventDefault(); $('btn-lan-clear-sub')?.click(); return; }
      if (k === 'd') { e.preventDefault(); toggleAudioDuck(); return; }
    }

    // 歌词投屏：换行 / 段落跳转（B、F、Esc 等全局键不拦）
    if (module === 'lyrics' && lyricsHandleKey(e)) {
      e.preventDefault();
      return;
    }
    // 节目单当前条是未展开的整首歌词时：↑/↓ 换行、C/V/Q… 跳段落；
    // 已按段展开的独立歌词卡（带 sectionIndex）直接交给节目单翻下一张卡（翻页笔/方向键逐卡切换）
    if (
      module === 'program'
      && programActiveType() === 'lyrics'
      && !Number.isInteger(programActiveItem()?.sectionIndex)
      && lyricsProgramKey(e)
    ) {
      e.preventDefault();
      return;
    }

    // 演出节目单：Enter = 下一条；Shift+Enter = 上一条
    if (module === 'program' && e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) programStep(-1);
      else programStep(1);
      return;
    }

    // G：播放/暂停；连按两次 = 从头重新播放（音乐 / 视频 / 节目单当前条）
    if (e.key === 'g' || e.key === 'G') {
      if (e.repeat) return;
      const bgAudioLive = !!(getAudioSnapshot()?.path);
      const onAudio = module === 'audio' || (module === 'program' && (programActiveType() === 'audio' || (programActiveType() !== 'video' && bgAudioLive)));
      const onVideo = module === 'video' || (module === 'program' && programActiveType() === 'video');
      const onProgram = module === 'program';
      if (onAudio || onVideo || onProgram) {
        e.preventDefault();
        const now = performance.now();
        const isDouble = now - lastGAt < G_DOUBLE_MS;
        lastGAt = isDouble ? 0 : now;
        if (isDouble) {
          if (onVideo) restartVideo();
          else if (onAudio) restartAudio();
          return;
        }
        if (onProgram) programGo();
        else if (module === 'audio') toggleAudio();
        else if (module === 'video') toggleVideo();
        return;
      }
    }

    // [ / ] / \：全局一键切背景音乐（上一首 / 下一首 / 暂停继续），不打断 PPT/经文/歌词翻页
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === '[' || e.key === '【') {
        e.preventDefault();
        if (module === 'audio') audioStep(-1);
        else stepBgAudio(-1);
        return;
      }
      if (e.key === ']' || e.key === '】') {
        e.preventDefault();
        if (module === 'audio') audioStep(1);
        else stepBgAudio(1);
        return;
      }
      if (e.key === '\\' || e.key === '、') {
        e.preventDefault();
        if (module === 'audio') toggleAudio();
        else toggleBgAudio();
        return;
      }
    }

    // 音频页：方向键预选歌曲，Enter 确认播放；PPT / PDF 页：Enter 也当作翻下一页（兼容翻页笔）
    if (module === 'audio' && e.key === 'Enter') {
      e.preventDefault();
      playSelectedAudio();
      return;
    }
    if ((module === 'ppt' || module === 'pdf') && e.key === 'Enter') {
      e.preventDefault();
      navigatePages(1);
      return;
    }
    // 翻页笔常用黑屏键「.」（PowerPoint 标准）
    if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '.' || e.key === '。')) {
      e.preventDefault();
      $('btn-black')?.click();
      return;
    }
    if (module === 'audio' && (e.key === 'a' || e.key === 'A' || e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      audioSelectStep(e.key.toLowerCase() === 'a' ? -1 : 1);
      return;
    }

    switch (e.key) {
      case ' ':
        e.preventDefault();
        if (e.shiftKey) {
          fadeOutPauseAudio(2.5);
          break;
        }
        if (module === 'program') {
          // 当前是音乐/视频则暂停/继续，否则当作下一条
          if (programActiveType() === 'audio') toggleAudio();
          else if (programActiveType() === 'video') toggleVideo();
          else programStep(1);
        } else if (module === 'audio') {
          toggleAudio();
        } else if (module === 'video') {
          toggleVideo();
        } else {
          navigatePages(1);
        }
        break;
      case 'ArrowRight':
      case 'PageDown':
        e.preventDefault();
        if (!navigatePages(1) && module === 'audio') toast('请先导入音频');
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        if (!navigatePages(-1) && module === 'audio') toast('请先导入音频');
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        // PPT / PDF 页：↑/↓ 直接翻上/下一页（兼容主流翻页笔上下键）
        if (module === 'ppt' || module === 'pdf') {
          e.preventDefault();
          navigatePages(e.key === 'ArrowUp' ? -1 : 1);
          break;
        }
        // 节目单在非音视频条目（如 PPT/PDF/图片/圣经）时，↑/↓ 快速翻上/下一条（配合背景音乐音画分离）
        if (module === 'program' && !['audio', 'video'].includes(programActiveType())) {
          e.preventDefault();
          programStep(e.key === 'ArrowUp' ? -1 : 1);
          break;
        }
        // 音量推子：↑/↓ 每次 5%，Shift 微调 1%（系统音量键与此无关）
        const onAudio = module === 'audio' || (module === 'program' && programActiveType() === 'audio');
        const onVideo = module === 'video' || (module === 'program' && programActiveType() === 'video');
        if (!onAudio && !onVideo) break;
        e.preventDefault();
        const step = (e.shiftKey ? 0.01 : 0.05) * (e.key === 'ArrowUp' ? 1 : -1);
        const v = onAudio ? nudgeAudioVolume(step) : nudgeVideoVolume(step);
        if (v != null && ((onAudio && module !== 'audio') || (onVideo && module !== 'video'))) {
          showVolumeToast(v);
        }
        break;
      }
      case 'f':
      case 'F':
        if (e.shiftKey) {
          e.preventDefault();
          $('btn-freeze')?.click();
          break;
        }
        if (liveLocked) {
          toast('已开启现场锁：请点顶部「全屏输出」按钮或 Ctrl+L 解锁');
          break;
        }
        openOutput(true);
        break;
      case 'b':
      case 'B':
        if (liveLocked) {
          toast('已开启现场锁：请点顶部「黑屏」按钮或 Ctrl+L 解锁');
          break;
        }
        toggleBlack();
        updateOnAirBadge();
        break;
      case 'Escape': {
        e.preventDefault();
        // 1) 右键菜单
        const ctx = document.querySelector('.sp-ctx-menu');
        if (ctx) {
          ctx.remove();
          break;
        }
        // 2) 快捷键 / 通知 / 聚会倒计时弹窗 / 设置面板
        const cdModal = $('countdown-modal');
        if (cdModal && !cdModal.classList.contains('hidden')) {
          $('cd-modal-close')?.click();
          break;
        }
        const noticeModal = $('notice-modal');
        if (noticeModal && !noticeModal.classList.contains('hidden')) {
          noticeModal.classList.add('hidden');
          break;
        }
        const kb = $('shortcuts-modal');
        if (kb && !kb.classList.contains('hidden')) {
          kb.classList.add('hidden');
          break;
        }
        const sp = $('settings-pop');
        if (sp && !sp.classList.contains('hidden')) {
          sp.classList.add('hidden');
          break;
        }
        // 3) 节目单内联展开面板
        const inlinePanels = ['pg-lobby-panel', 'pg-blank-panel', 'pg-bible-panel', 'pg-lyrics-panel', 'pg-rename-row'];
        const openPanel = inlinePanels.map((id) => $(id)).find((el) => el && !el.classList.contains('hidden'));
        if (openPanel) {
          openPanel.classList.add('hidden');
          break;
        }
        // 4) 退出节目单多选 / 歌词批量模式
        const pgSelBar = $('pg-select-bar');
        if (pgSelBar && !pgSelBar.classList.contains('hidden')) {
          $('pg-sel-cancel')?.click();
          break;
        }
        const lyBatchBar = $('lyrics-batch-bar');
        if (lyBatchBar && !lyBatchBar.classList.contains('hidden')) {
          $('lyrics-batch-btn')?.click();
          break;
        }
        // 5) 未投屏时不弹关屏确认；现场锁开启时拦截
        if (!outputOpen) break;
        if (liveLocked) {
          toast('已开启现场锁：已拦截误关大屏快捷键');
          break;
        }
        // 礼拜中易误触：二次确认后再关扩展屏
        uiConfirm('确定关闭输出窗口？大屏将停止显示。', { title: '关闭大屏输出', okText: '关闭输出', danger: true }).then((ok) => {
          if (ok) closeOutputFromMain();
        });
        break;
      }
      case 'x':
      case 'X':
        if (!outputOpen) break;
        if (liveLocked) {
          e.preventDefault();
          toast('已开启现场锁：已拦截误关大屏快捷键');
          break;
        }
        // 节目单里 X 容易误触，仅非节目单时关闭输出
        // 与 Esc 一样先确认：演出中误按一下大屏就黑了
        if (module !== 'program') {
          e.preventDefault();
          uiConfirm('确定关闭输出窗口？大屏将停止显示。', { title: '关闭大屏输出', okText: '关闭输出', danger: true }).then((ok) => {
            if (ok) closeOutputFromMain();
          });
        }
        break;
    }
  });
}

function safeInit(name, fn) {
  try {
    fn();
  } catch (err) {
    console.error(`[boot] ${name} 失败`, err);
    toast(`${name} 初始化失败：${err?.message || err}`, 6000);
  }
}

function boot() {
  window.addEventListener('error', (e) => {
    toast('错误：' + (e.message || e.error), 6000);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    toast('错误：' + (r?.message || r), 6000);
  });

  // 顶栏计时 / 导入 / 清零必须最先挂上，避免后续模块抛错导致整页按钮假死
  safeInit('主题', initTheme);
  safeInit('媒体索引', initMediaIndex);
  safeInit('功能开关', initFeatures);
  safeInit('计时器', initTimers);
  safeInit('页签', initTabs);
  safeInit('输出预览', () => setPreviewEl($('preview-stage')));
  safeInit('右侧栏折叠', initPreviewCollapse);
  safeInit('分栏拖拽', initSplitters);
  safeInit('演出备忘', initStageNotes);
  safeInit('输出控制', initOutputControls);
  safeInit('设置', initSettings);
  safeInit('AI 设置', initAiSettingsPanel);
  safeInit('在线更新', initUpdater);
  safeInit('弹窗与菜单', initUiPopovers);
  safeInit('快捷键', initKeyboard);
  // 节目单先初始化，确保默认活动存在，供音频列表绑定
  safeInit('节目单', initProgram);
  safeInit('圣经快插', initBibleQuick);
  safeInit('音频', initAudio);
  safeInit('视频', initVideo);
  safeInit('PPT', initPpt);
  safeInit('PDF', initPdf);
  safeInit('声压', initSpl);
  safeInit('卡拉OK', initKaraoke);
  safeInit('歌词', initLyricsShow);
  safeInit('讲话记录', initTalkNotes);
  safeInit('转写', initTranscribe);
  safeInit('实时字幕', initCaptions);
  safeInit('远程控制', initRemote);
  safeInit('局域网联动', initLanSync);
  safeInit('通知条', initNotice);
  safeInit('演前自检', initPreShowCheck);
  // 每日自动静默快照备份（存入 data/backups，防误删或断电丢配置）
  setTimeout(() => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (lsGet('sp.backup.lastDay', '') === today) return;
      const snap = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('sp.')) snap[k] = localStorage.getItem(k);
      }
      invoke('store_backup', { json: JSON.stringify(snap), tag: 'daily' })
        .then(() => lsSet('sp.backup.lastDay', today))
        .catch(() => {});
    } catch { /* ignore */ }
  }, 6000);
  // 默认进入节目单：按一场演出的时间顺序走台
  safeInit('切换模块', () => switchModule('program'));
  window.__spMainReady = true;
  if (typeof window.__spBootMark === 'function') {
    window.__spBootMark('主模块就绪', true);
    setTimeout(() => {
      const b = document.getElementById('sp-boot-badge');
      if (b) b.style.opacity = '0';
      setTimeout(() => b?.remove(), 400);
    }, 2500);
  }
}

// 由 boot.js 在数据恢复后动态加载，此时 DOM 通常已就绪
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', boot);
else boot();
