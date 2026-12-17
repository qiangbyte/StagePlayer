// 主控窗口入口：模块切换、侧栏、输出控制、快捷键

import { initTimers } from './timers.js';
import { initAudio, toggleAudio, toggleAudioDuck, fadeOutPauseAudio, getAudioSnapshot, audioStep, audioSelectStep, playSelectedAudio, nudgeAudioVolume, restartAudio } from './audio.js';
import { initVideo, restartVideo, toggleVideo, nudgeVideoVolume } from './video.js';
import { initPpt, pptNavigate } from './ppt.js';
import { initPdf, pdfNavigate } from './pdf.js';
import { initProgram, programGo, programStep, programActiveType, programActiveItem, stepBgAudio, toggleBgAudio, setProgramSelectMode, selectVisiblePrograms, clearProgramFilter } from './program.js';
import { browseStandby, takeStandby, cancelStandby } from './program-standby.js';
import { cancelPendingNextAll, getPendingNextAll, toggleSplitAvMode } from './program-audio-dock.js';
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
  setOutputFrozen, isOutputFrozen, isLowSpecMode, pushLowSpecMode, pushAudioOutputDevice, resyncOutput, setOutputAspect,
  noteOutputWindowOpen, getOutputFrozenElapsedSec, getOutputBlackElapsedSec, formatOutputGateElapsed,
} from './output-main.js';
import { appLog, invoke, listen, lsGet, lsSet, lsApproxBytes, toast } from './util.js';
import { undoLast } from './undo.js';
import { flushStore } from './store-sync.js';
import { initVenue, monitorSigOf, resolveTargetMonitor } from './venue.js';
import { getMediaLibraryStats, cleanupMediaLibrary } from './media-vault.js';
import { initCaptions } from './captions.js';
import { initRemote } from './remote-main.js';
import { initLanSync } from './lan-sync.js';
import { initStageRoom, stageInterruptionStep } from './stage-room.js';
import { initNotice, openNoticeModal, isNoticeActive, clearNotice } from './notice.js';
import { initPreShowCheck } from './preshow-check.js';
import { sermonLoading } from './program-activate.js';
import { isSermonPart } from './service-plan.js';
import { initFeatures } from './features.js';
import { uiConfirm } from './ui-dialog.js';
import { initAiSettingsPanel } from './ai-settings.js';
import { initUpdater } from './updater.js';
import { initMediaIndex } from './media-index.js';
import { emitBus } from './sp-bus.js';

const $ = (id) => document.getElementById(id);

// 全局未捕获异常落盘到 data/logs/app-YYYY-MM-DD.log，方便现场排查
window.addEventListener('error', (e) => {
  const detail = e?.error?.stack || e?.message || 'unknown error';
  appLog('ERROR', 'ui-error', `${detail} (${e?.filename || ''}:${e?.lineno || 0})`);
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e?.reason;
  const detail = r?.stack || r?.message || String(r || 'unhandledrejection');
  appLog('ERROR', 'ui-reject', detail);
});

const MODULES = {
  audio: { listTitle: '目录', importEv: 'sp:import-audio' },
  video: { listTitle: '目录', importEv: 'sp:import-video' },
  ppt: { listTitle: '文稿库', importEv: 'sp:import-ppt' },
  pdf: { listTitle: '目录 · 文档', importEv: 'sp:import-pdf' },
  program: { listTitle: '演出列表' },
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
  ppt: '演示文稿',
  pdf: '演示文稿',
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
  $('btn-clear').addEventListener('click', async () => {
    if (liveLocked) {
      toast('已开启现场防误触锁（Ctrl+L 或点顶部「已锁定」解锁）');
      return;
    }
    const name = MODULE_NAMES[module] || '当前列表';
    if (!(await uiConfirm(
      `清空「${name}」列表？\n（不会删除电脑上的原文件；可用 Ctrl+Z 撤销）`,
      { title: '清空列表确认', okText: '清空', danger: true },
    ))) return;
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
    paintLowSpecPill(initialLow);
    chkLowSpec.addEventListener('change', () => {
      const on = !!chkLowSpec.checked;
      pushLowSpecMode(on);
      document.documentElement.toggleAttribute('data-low-spec', on);
      paintLowSpecPill(on);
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

  let lastMonitorSig = '';
  let monitorPollTimer = 0;

  async function refreshMonitors({ manual = false, forceDom = false } = {}) {
    try {
      const monitors = await invoke('list_monitors');
      const prevCount = cachedMonitors.length;
      cachedMonitors = monitors;
      const target = resolveTargetMonitor(monitors);
      const sig = `${target ?? ''}|${monitors.map((m) => `${m.index}:${m.name}:${m.x},${m.y},${m.width}x${m.height}:${m.is_primary ? 1 : 0}`).join(';')}`;
      if (forceDom || sig !== lastMonitorSig || !selMonitor.options.length) {
        const hadPrev = lastMonitorSig !== '';
        lastMonitorSig = sig;
        selMonitor.innerHTML = monitors.map((m) => {
          const sizeTxt = `${m.width}×${m.height}`;
          const tag = m.is_primary ? '主屏' : '扩展屏';
          const star = target !== null && m.index === target ? ' ✔ 当前投屏' : '';
          return `<option value="${m.index}">${m.index + 1}. ${tag} ${m.name ? m.name + ' ' : ''}${sizeTxt}${star}</option>`;
        }).join('');
        if (target !== null) selMonitor.value = String(target);
        // 未开输出窗时，也按目标扩展屏的真实分辨率提前对齐监看比例（换现场不同尺寸屏即刻生效）
        const targetMon = target !== null ? monitors.find((m) => m.index === target) : null;
        if (!outputOpen && targetMon && targetMon.width > 0 && targetMon.height > 0) {
          setOutputAspect(Math.round((targetMon.width / targetMon.height) * 1000) / 1000);
        }
        if (hadPrev && monitors.length > prevCount && !manual) {
          const extN = monitors.filter((m) => !m.is_primary).length;
          toast(`检测到新显示器（共 ${monitors.length} 块${extN ? `，含 ${extN} 块扩展屏` : ''}），已自动更新列表`, 3200);
        }
      }
      if (manual) {
        const extN = monitors.filter((m) => !m.is_primary).length;
        toast(`已刷新：检测到 ${monitors.length} 块显示器${extN ? `（含 ${extN} 块扩展屏）` : '（当前仅主屏，请确认系统已设为扩展模式）'}`, 2800);
      }
    } catch { /* ignore */ }
  }

  $('btn-refresh-monitors')?.addEventListener('click', () => refreshMonitors({ manual: true, forceDom: true }));

  // 切换 Win+P（复制→扩展）或插拔 HDMI 后，窗口重新获焦/尺寸变化/设置弹窗打开时自动刷新显示器列表
  const syncMonitorPolling = () => {
    const isDisplayOpen = !pop.classList.contains('hidden')
      && !pop.querySelector('.pop-pane[data-pop-pane="display"]')?.classList.contains('hidden');
    if (isDisplayOpen && !monitorPollTimer) {
      monitorPollTimer = setInterval(() => {
        if (pop.classList.contains('hidden')) {
          clearInterval(monitorPollTimer);
          monitorPollTimer = 0;
          return;
        }
        // 下拉框正聚焦操作时不强刷 DOM，仅在列表变化时更新
        refreshMonitors();
      }, 2500);
    } else if (!isDisplayOpen && monitorPollTimer) {
      clearInterval(monitorPollTimer);
      monitorPollTimer = 0;
    }
  };
  const origPopObserver = new MutationObserver(syncMonitorPolling);
  origPopObserver.observe(pop, { attributes: true, attributeFilter: ['class'] });
  const displayPaneEl = pop.querySelector('.pop-pane[data-pop-pane="display"]');
  if (displayPaneEl) origPopObserver.observe(displayPaneEl, { attributes: true, attributeFilter: ['class'] });

  let focusMonTimer = 0;
  const scheduleMonitorRefresh = () => {
    clearTimeout(focusMonTimer);
    focusMonTimer = setTimeout(() => refreshMonitors(), 350);
  };
  window.addEventListener('focus', scheduleMonitorRefresh);
  window.addEventListener('resize', scheduleMonitorRefresh);

  let lastAudioNames = null;
  let lastAudioDefault = '';
  let lastAudioMissing = false;

  async function refreshAudioDevices({ autoDetect = false, manual = false } = {}) {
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
      const missing = !!(savedName && !devices.some((d) => d.name === savedName));
      selDevice.innerHTML = '<option value="">系统默认</option>' + devices.map((d) =>
        `<option value="${escAttr(d.name)}">${escAttr(d.name)}${d.is_default ? '（系统默认）' : ''}</option>`
      ).join('') + (missing ? `<option value="${escAttr(savedName)}">${escAttr(savedName)}（未连接，暂用系统默认）</option>` : '');
      selDevice.value = savedName || '';

      const curNames = new Set(devices.map((d) => d.name));
      const curDef = devices.find((d) => d.is_default)?.name || '';
      if (autoDetect && lastAudioNames) {
        const added = [...curNames].filter((n) => !lastAudioNames.has(n));
        if (savedName && lastAudioMissing && !missing) {
          const pill = $('btn-device-fallback-pill');
          pill?.classList.remove('is-on');
          pill?.classList.add('hidden');
          pushAudioOutputDevice(savedName);
          document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
          toast(`音频设备「${savedName}」已重新连接并自动切回`, 3600);
        } else if (savedName && !lastAudioMissing && missing) {
          const pill = $('btn-device-fallback-pill');
          if (pill) {
            pill.classList.remove('hidden');
            pill.classList.add('is-on');
          }
          pushAudioOutputDevice('');
          document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
          toast(`音频设备「${savedName}」已断开，已临时回落到系统默认输出`, 4200);
        } else if (!savedName && curDef && curDef !== lastAudioDefault) {
          pushAudioOutputDevice('');
          document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
          toast(`检测到新默认音频输出「${curDef}」，已自动切换（无需重启）`, 3800);
        } else if (added.length) {
          toast(`检测到新音频设备「${added[0]}」，可在设置 → 音频与联动直接切换（无需重启）`, 4200);
        }
      } else if (manual) {
        toast(`已刷新音频输出设备（共 ${devices.length} 个）`, 2000);
      }
      lastAudioNames = curNames;
      lastAudioDefault = curDef;
      lastAudioMissing = missing;
    } catch { /* ignore */ }
  }

  function escAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  }

  $('btn-refresh-devices').addEventListener('click', () => refreshAudioDevices({ manual: true }));

  selDevice.addEventListener('change', () => {
    const v = selDevice.value;
    lsSet('sp.audio.deviceName', v === '' ? null : v);
    lsSet('sp.audio.device', null);
    pushAudioOutputDevice(v);
    document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
  });

  // 场地方案切换等其他入口改动声卡时，一并热同步到输出窗口视频声卡
  document.addEventListener('sp:audio-device-changed', () => {
    pushAudioOutputDevice(lsGet('sp.audio.deviceName', null) || '');
  });

  // 插入 3.5mm 音频线 / USB 声卡 / HDMI 音频实时热插拔检测，无需重启软件
  let audioHotplugTimer = 0;
  const scheduleAudioDeviceRefresh = () => {
    clearTimeout(audioHotplugTimer);
    audioHotplugTimer = setTimeout(() => refreshAudioDevices({ autoDetect: true }), 450);
  };
  navigator.mediaDevices?.addEventListener?.('devicechange', scheduleAudioDeviceRefresh);
  window.addEventListener('focus', scheduleAudioDeviceRefresh);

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

  const chkRasterTips = $('chk-ppt-raster-tips');
  if (chkRasterTips) {
    chkRasterTips.checked = !!lsGet('sp.ppt.rasterTips', false);
    chkRasterTips.addEventListener('change', () => {
      lsSet('sp.ppt.rasterTips', !!chkRasterTips.checked);
      toast(chkRasterTips.checked ? '已开启文稿加载过程提示' : '已关闭文稿加载过程提示（失败仍会提示）', 2200);
    });
  }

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
/** 上次主动/被动关屏时间：二次打开时给 Windows 收回独占全屏留一点时间 */
let lastOutputClosedAt = 0;
/** 当前输出是否落在主屏（常驻提醒，避免盖住主控） */
let lastCastIsPrimary = false;
let primaryCastToastAt = 0;

function setOutputOpenState(open) {
  const next = !!open;
  if (outputOpen && !next) {
    lastOutputClosedAt = Date.now();
    lastCastIsPrimary = false;
  }
  outputOpen = next;
  noteOutputWindowOpen(outputOpen);
  document.dispatchEvent(new CustomEvent('sp:output-open-change', { detail: { open: outputOpen } }));
}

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
  if (state !== 'is-off') document.body.classList.remove('output-dropped');
  if (state === 'is-off') {
    const dropped = document.body.classList.contains('output-dropped');
    txt.textContent = dropped ? '屏已断' : '未投屏';
    badge.title = dropped
      ? '输出意外关闭 · 按 F 或点「全屏输出」恢复'
      : '大屏输出窗口尚未打开（按 F 或点「全屏输出」）';
  } else if (state === 'is-black') {
    const stillFrozen = isOutputFrozen();
    const blackSec = getOutputBlackElapsedSec();
    const clock = blackSec > 0 ? ` ${formatOutputGateElapsed(blackSec)}` : '';
    txt.textContent = stillFrozen ? `黑屏 · 仍冻结${clock}` : `黑屏中${clock}`;
    badge.title = stillFrozen
      ? '大屏黑屏中且仍冻结：指挥条点「黑屏·冻」可一键恢复，或先 B 再解冻'
      : '大屏当前为黑屏（再按 B 或点指挥条「黑屏」恢复）';
  } else if (state === 'is-frozen') {
    const frozenSec = getOutputFrozenElapsedSec();
    const clock = frozenSec > 0 ? ` ${formatOutputGateElapsed(frozenSec)}` : '';
    txt.textContent = `已冻结${clock}`;
    badge.title = '大屏已冻结 · 点指挥条「冻结」一键解冻，或 Shift+F';
  } else {
    txt.textContent = lastCastIsPrimary ? '主屏全屏中' : '投屏中';
    badge.title = lastCastIsPrimary
      ? '输出落在主屏 · 可能盖住主控窗口 · 有扩展屏请改到「设置 → 投屏」'
      : '大屏正在实时输出（ON AIR）';
  }
  // 预览栏折叠时，把 tally 同步到节目单指挥条
  const nowTally = $('pg-now-tally');
  if (nowTally) {
    nowTally.classList.remove('is-off', 'is-live', 'is-black', 'is-frozen');
    nowTally.classList.add(state);
    if (state === 'is-off' && document.body.classList.contains('output-dropped')) {
      nowTally.textContent = '屏已断 · 点恢复';
      nowTally.classList.add('is-dropped');
      nowTally.title = '输出意外关闭 · 点击恢复全屏输出（或按 F）';
    } else {
      nowTally.classList.remove('is-dropped');
      const both = state === 'is-black' && isOutputFrozen();
      const blackSec = getOutputBlackElapsedSec();
      const frozenSec = getOutputFrozenElapsedSec();
      const blackClock = blackSec > 0 ? ` ${formatOutputGateElapsed(blackSec)}` : '';
      const frozenClock = frozenSec > 0 ? ` ${formatOutputGateElapsed(frozenSec)}` : '';
      nowTally.textContent = state === 'is-live'
        ? (lastCastIsPrimary ? '主屏全屏' : 'ON AIR')
        : state === 'is-frozen' ? `冻结${frozenClock} · 点恢复`
          : state === 'is-black' ? (both ? `黑屏·冻${blackClock} · 点恢复` : `黑屏${blackClock} · 点恢复`)
            : '未投屏';
      nowTally.classList.toggle('is-primary-cast', state === 'is-live' && lastCastIsPrimary);
      nowTally.title = state === 'is-off'
        ? '未投屏 · 点击全屏输出（或按 F）'
        : (state === 'is-black' || state === 'is-frozen')
          ? '点击一键恢复观众画面（取消黑屏并解冻）'
          : badge.title;
    }
  }
  // 冻/黑屏过久限频提醒
  maybeToastGateLong(state);
}

let gateLongToastAt = 0;
function maybeToastGateLong(state) {
  if (state !== 'is-black' && state !== 'is-frozen') return;
  const sec = state === 'is-black' ? getOutputBlackElapsedSec() : getOutputFrozenElapsedSec();
  if (sec < 90) return;
  const now = Date.now();
  if (now - gateLongToastAt < 60000) return;
  gateLongToastAt = now;
  toast(
    state === 'is-black'
      ? `黑屏已持续 ${formatOutputGateElapsed(sec)} · 点指挥条一键恢复`
      : `冻结已持续 ${formatOutputGateElapsed(sec)} · 点指挥条一键解冻`,
    3500,
  );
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
    const extCount = (monitors || []).filter((m) => !m.is_primary).length;
    // 首次全屏或无扩展屏：轻向导说明选屏路径（与顶栏 F / 设置里「投屏到所选显示器」同一套）
    if (fullscreen && forceIndex === null && !lsGet('sp.output.wizardDone', false)) {
      const tip = extCount
        ? `已检测到 ${extCount} 块扩展屏。将按设置里的「输出显示器」投屏并全屏（快捷键 F）。\n可在「设置 → 投屏与场地」改屏或存场地方案。`
        : '未检测到扩展屏。可先接好 HDMI/矩阵并设为「扩展」，或仍在主屏全屏预览。\n显示器选择在「设置 → 投屏与场地」。';
      const ok = await uiConfirm(tip, {
        title: '投屏提示',
        okText: extCount ? '开始全屏' : '仍要全屏',
        cancelText: '先去设置',
      });
      lsSet('sp.output.wizardDone', true);
      if (!ok) {
        document.getElementById('btn-settings')?.click();
        document.querySelector('[data-pop-tab="display"]')?.click();
        return;
      }
    }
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

    // 创建时就落到目标屏，避免先出现在主屏再跳。
    // 刚关过屏再开：Windows 收回独占全屏需要一点时间，过早钉屏会只剩黑桌面+任务栏。
    const recentlyClosed = Date.now() - lastOutputClosedAt < 8000;
    await invoke('open_output_window', { monitorIndex: target });
    await new Promise((r) => setTimeout(r, recentlyClosed ? 320 : 180));

    if (target !== null) {
      const info = await invoke('place_output_on_monitor', {
        index: target,
        fullscreen: !!fullscreen,
      });
      if (recentlyClosed && fullscreen) {
        await new Promise((r) => setTimeout(r, 180));
        await invoke('place_output_on_monitor', {
          index: target,
          fullscreen: true,
        }).catch(() => {});
      }
      lastCastIsPrimary = !!info?.is_primary;
      const tag = info?.is_primary ? '主屏' : '扩展屏';
      toast(`已投到${tag}${info?.name ? ' ' + info.name : ''}（${info?.width || ''}×${info?.height || ''}）`);
      if (lastCastIsPrimary && Date.now() - primaryCastToastAt > 60000) {
        primaryCastToastAt = Date.now();
        setTimeout(() => toast('当前落在主屏全屏 · 注意别盖住主控操作区', 3500), 800);
      }
    } else if (fullscreen) {
      lastCastIsPrimary = true;
      await invoke('set_output_fullscreen', { fullscreen: true });
    }

    // 置顶（扩展屏投屏默认建议置顶，防止被遮挡）
    const topmost = lsGet('sp.output.topmost', false);
    if (topmost || (mon && !mon.is_primary)) {
      try { await invoke('set_output_always_on_top', { onTop: true }); } catch { /* ignore */ }
    }

    setOutputOpenState(true);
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

/** 主动关屏时置位，避免 output:closed 再弹「被动关闭」提示 */
let closingOutputIntentional = false;

/** 从主控关闭扩展屏输出（演出场景不必跑到大屏点关闭） */
async function closeOutputFromMain({ skipConfirm = false } = {}) {
  if (!outputOpen) return;
  if (liveLocked) {
    toast('已开启现场锁：已拦截关大屏（Ctrl+L 解锁后再关）');
    return;
  }
  if (!skipConfirm) {
    const ok = await uiConfirm('确定关闭输出窗口？大屏将停止显示。', {
      title: '关闭大屏输出',
      okText: '关闭输出',
      danger: true,
    });
    if (!ok) return;
  }
  try {
    closingOutputIntentional = true;
    await invoke('close_output_window');
    setOutputOpenState(false);
    updateOnAirBadge();
    toast('已关闭输出窗口');
  } catch (err) {
    closingOutputIntentional = false;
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
  $('pg-card-actions')?.querySelector('[data-op="close"]')?.click();
  liveLocked = !!next;
  document.body.classList.toggle('live-locked', liveLocked);
  if (!liveLocked) document.dispatchEvent(new CustomEvent('sp:room-unlock'));
  const btn = $('btn-live-lock');
  if (btn) {
    btn.classList.toggle('is-locked', liveLocked);
    const txt = btn.querySelector('.lock-txt');
    if (txt) txt.textContent = liveLocked ? '已锁定' : '现场锁';
    else btn.textContent = liveLocked ? '已锁定' : '现场锁';
    btn.title = liveLocked
      ? '已上锁 · 仍可走台 / 黑屏(B) / 冻结(Shift+F)；禁清空、删除、导入、切整场、调序；开/关大屏请用顶栏或先 Ctrl+L'
      : '现场防误触锁（Ctrl+L）：锁定后禁用清空、删除、导入、切整场、调序与误关大屏单键；黑屏/冻结/走台仍可用';
  }
  const clearBtn = $('btn-clear');
  if (clearBtn) {
    clearBtn.disabled = liveLocked;
    clearBtn.classList.toggle('is-disabled', liveLocked);
  }
  // 上锁时退出多选，避免误删
  if (liveLocked) {
    try { setProgramSelectMode(false); } catch { /* ignore */ }
  }
  if (!silent) {
    toast(liveLocked
      ? '已上锁 · 仍可走台 / 黑屏(B) / 冻结；已禁清空、删除、导入、切整场、调序（开大屏用顶栏或 Ctrl+L）'
      : '已关闭现场防误触锁');
  }
}

function initLiveLock() {
  $('btn-live-lock')?.addEventListener('click', () => setLiveLock(!liveLocked));
  // 捕获阶段拦截危险按钮与危险右键项，无需改写所有模块事件逻辑
  document.addEventListener('click', (e) => {
    if (!liveLocked) return;
    const hit = e.target?.closest?.(
      '#btn-clear, #btn-import, [data-act="del"], [data-op="del"], [data-op="up"], [data-op="down"], #pg-rename, #pg-delete, #pg-del-sel, #pg-clear-items, #pg-import, #pg-add-mixed, #bg-audio-add, #lshow-del, #lyrics-batch-del, #lyrics-import, #lyrics-import-chooser, #lyrics-import-ppt, #lyrics-import-live-ppt, #talk-del, #tr-del, #ai-key-clear, #audio-dir-del, #video-dir-del, #ppt-dir-del, #pdf-dir-del, #btn-venue-del, #btn-media-clean, .sp-ctx-item.is-danger',
    );
    if (!hit) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    toast('已开启现场防误触锁（Ctrl+L 或点顶部「已锁定」解锁）');
  }, true);
}

/** 弹窗 / 内联面板打开时，屏蔽 Enter / G / 空格等走台键，避免翻页笔误切条 */
function isLiveUiBlocking() {
  const modalIds = [
    'countdown-modal', 'notice-modal', 'shortcuts-modal', 'settings-pop', 'bible-quick-modal',
  ];
  for (const id of modalIds) {
    const el = $(id);
    if (el && !el.classList.contains('hidden') && el.style.display !== 'none') return true;
  }
  // 动态确认框等：只认「未 hidden」的 mask。页面里常驻的 notice/countdown 等
  // 也带 .sp-modal-mask，若用 querySelector('.sp-modal-mask') 会永远命中，空格/翻页全废。
  if (document.querySelector('.sp-modal-mask:not(.hidden), #preshow[open], .director-sheet[open], #import-wait[open], #pg-card-actions[open]')) return true;
  const inlineIds = ['pg-lobby-panel', 'pg-blank-panel', 'pg-songset-panel', 'pg-bible-panel', 'pg-lyrics-panel', 'pg-rename-row'];
  for (const id of inlineIds) {
    const el = $(id);
    if (el && !el.classList.contains('hidden')) return true;
  }
  // 定时开播 15s 预警条：挡住走台热键，避免冲掉即将自动开播的条
  const cueWarn = $('cue-warn-bar');
  if (cueWarn && !cueWarn.classList.contains('hidden')) return true;
  return false;
}

function paintLowSpecPill(on) {
  let pill = $('btn-low-spec-pill');
  if (!pill) {
    const host = document.querySelector('.output-controls');
    const before = $('btn-fs-output');
    if (!host) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.id = 'btn-low-spec-pill';
    pill.className = 'btn btn-ghost-top low-spec-pill hidden';
    pill.addEventListener('click', () => {
      const chk = $('chk-low-spec');
      if (chk) {
        chk.checked = false;
        chk.dispatchEvent(new Event('change'));
      }
    });
    if (before) host.insertBefore(pill, before);
    else host.appendChild(pill);
  }
  pill.classList.toggle('hidden', !on);
  pill.classList.toggle('is-on', !!on);
  pill.textContent = '低配模式';
  pill.title = '低配流畅模式开启中 · 点击关闭（恢复动画与预览双路）';
}

function syncFreezeBtn(frozen) {
  const btnFreeze = $('btn-freeze');
  if (!btnFreeze) return;
  const on = !!frozen;
  btnFreeze.classList.toggle('active', on);
  btnFreeze.classList.toggle('primary', on);
  btnFreeze.textContent = on ? '解冻' : '冻结';
}

function initOutputControls() {
  initLiveLock();
  const btnClose = ensureCloseOutputButton();
  $('btn-open-output')?.addEventListener('click', () => openOutput(false));
  $('btn-fs-output')?.addEventListener('click', () => {
    // 现场锁下仍允许「开」大屏（补投屏）；关屏走关闭按钮确认
    openOutput(true);
  });
  document.addEventListener('sp:open-output', (e) => {
    openOutput(e.detail?.fullscreen !== false);
  });
  document.addEventListener('sp:venue-applied', async (e) => {
    const name = e.detail?.name || '场地方案';
    if (outputOpen) return;
    const ok = await uiConfirm(`场地方案「${name}」已套用。是否立刻全屏输出到该屏？`, {
      title: '投屏确认',
      okText: '全屏输出 (F)',
      cancelText: '稍后',
    });
    if (ok) openOutput(true);
  });
  btnClose.addEventListener('click', () => { closeOutputFromMain(); });
  $('btn-black').addEventListener('click', () => {
    const next = toggleBlack();
    updateOnAirBadge();
    if (next) {
      toast(
        isOutputFrozen()
          ? '黑屏中 · 再按 B 恢复；当前仍冻结，取消黑屏后还需解冻'
          : '黑屏中 · 再按 B 恢复画面',
        2200,
      );
    }
  });
  document.addEventListener('sp:output-black-change', () => updateOnAirBadge());
  document.addEventListener('sp:output-freeze-change', (e) => {
    syncFreezeBtn(e.detail?.frozen);
    updateOnAirBadge();
  });
  document.addEventListener('sp:onair-refresh', () => updateOnAirBadge());
  // 冻/黑屏时每秒刷新「已持续」计时
  setInterval(() => {
    if (isOutputBlack() || isOutputFrozen()) updateOnAirBadge();
  }, 1000);
  syncFreezeBtn(isOutputFrozen());
  const btnFreeze = $('btn-freeze');
  // 指挥条 tally：黑屏 / 冻结一键恢复观众画面
  document.addEventListener('sp:restore-output-view', () => {
    const wasBlack = isOutputBlack();
    const wasFrozen = isOutputFrozen();
    if (!wasBlack && !wasFrozen) return;
    if (wasBlack) toggleBlack();
    if (isOutputFrozen()) setOutputFrozen(false);
    syncFreezeBtn(false);
    updateOnAirBadge();
    toast(
      wasBlack && wasFrozen ? '已取消黑屏并解冻 · 观众画面已恢复'
        : wasBlack ? '已取消黑屏 · 观众画面已恢复'
          : '已解冻 · 观众画面已恢复',
      2200,
    );
  });
  btnFreeze.addEventListener('click', () => {
    const next = !isOutputFrozen();
    setOutputFrozen(next);
    // 样式由 sp:output-freeze-change 统一刷新，避免与遥控不同步
    if (next && !outputOpen) {
      toast('已标记冻结 · 当前未投屏，观众暂无画面可冻；开大屏后生效', 2800);
    } else {
      toast(next ? '已冻结大屏 · 主控可继续换页，观众仍看旧画面' : '已解冻 · 观众画面跟随主控', 2200);
    }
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
    setOutputOpenState(true);
    updateOnAirBadge();
    resyncOutput();
  }).catch(() => {});

  // 无论从主控按钮、扩展屏右上角还是 Alt+F4 关闭输出窗口，ON AIR 与 Tally 灯边均立刻归位
  listen('output:closed', () => {
    const wasOpen = outputOpen;
    const intentional = closingOutputIntentional;
    closingOutputIntentional = false;
    setOutputOpenState(false);
    updateOnAirBadge();
    if (wasOpen && !intentional) {
      document.body.classList.add('output-dropped');
      const tally = $('pg-now-tally');
      if (tally) {
        tally.classList.add('is-dropped');
        tally.textContent = '屏已断 · 点恢复';
        tally.title = '输出意外关闭 · 点击恢复全屏输出（或按 F）';
      }
      toast('输出窗口已关闭 · 若非手动操作请检查 HDMI/矩阵 · 点指挥条「屏已断」或按 F 恢复', 5000);
    }
  }).catch(() => {});

  listen('output:set', () => {
    updateOnAirBadge();
  }).catch(() => {});

  // 首次观众上线走台：轻提示开现场锁（只提示一次）
  document.addEventListener('sp:program-activated', () => {
    if (!outputOpen || liveLocked || lsGet('sp.liveLock.tipSeen', false)) return;
    lsSet('sp.liveLock.tipSeen', true);
    toast('观众已上线 · 建议 Ctrl+L 开现场锁，防误删/误导入', 3200);
  });

  updateOnAirBadge();
}

/** 快捷键速查弹窗 + 节目单工具栏下拉菜单交互 */
function initUiPopovers() {
  // 1) 快捷键速查弹窗（按当前模块灰显不适用项）
  const kbModal = $('shortcuts-modal');
  const paintKbForModule = () => {
    const m = module || 'program';
    const hint = $('shortcuts-mod-hint');
    if (hint) hint.textContent = `当前模块：${MODULE_NAMES[m] || m}（灰色项在本页不适用）`;
    kbModal?.querySelectorAll('.sp-kb-row[data-kb-mod]').forEach((row) => {
      const spec = row.getAttribute('data-kb-mod') || '*';
      const ok = spec === '*' || spec.split(',').includes(m);
      row.classList.toggle('is-dim', !ok);
    });
  };
  const openKb = () => {
    paintKbForModule();
    kbModal?.classList.remove('hidden');
  };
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
    trigger.setAttribute('aria-controls', `pg-menu-${trigger.dataset.pgMenu}`);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (trigger.getAttribute('aria-expanded') === 'false') trigger.click();
    });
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
  document.addEventListener('focusin', (e) => {
    const trigger = document.querySelector('[data-pg-menu][aria-expanded="true"]');
    if (trigger && !trigger.closest('.pg-menu-wrap').contains(e.target)) closePgMenus();
  });
  document.addEventListener('keydown', (e) => {
    const trigger = document.querySelector('[data-pg-menu][aria-expanded="true"]');
    if (!trigger) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closePgMenus();
      trigger.focus();
      return;
    }
    if (e.target.tagName === 'SELECT' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const menu = $(trigger.getAttribute('aria-controls'));
    const items = [...menu.querySelectorAll('button, select')].filter(el => !el.disabled && el.getClientRects().length);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const last = items.length - 1;
    const next = { Home: 0, End: last, ArrowUp: i <= 0 ? last : i - 1, ArrowDown: i === last ? 0 : i + 1 };
    items[next[e.key]].focus();
  });
}

/** 根据当前模块或输出内容翻页 / 切歌 */
function navigatePages(delta) {
  if ((module === 'ppt' || module === 'pdf') && bibleQuickNavigate(delta)) return true;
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
function showVolumeToast(v, kind = 'audio') {
  const label = kind === 'video' ? '视频音量' : '音乐音量';
  let box = document.getElementById('sp-toast-box');
  if (!box) {
    toast(`${label} ${Math.round(v * 100)}%`, 1500);
    return;
  }
  let el = document.getElementById('sp-vol-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sp-vol-toast';
    el.className = 'sp-toast';
    box.appendChild(el);
  }
  el.textContent = `${label} ${Math.round(v * 100)}%`;
  clearTimeout(volToastTimer);
  volToastTimer = setTimeout(() => el.remove(), 1500);
}

function initKeyboard() {
  // G 连按两次（约 450ms 内）= 从头重新播放当前音乐/视频
  let lastGAt = -Infinity;
  let lastGTarget = '';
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
    document.dispatchEvent(new KeyboardEvent('keydown', { key: k.key, shiftKey: !!k.shiftKey, repeat: !!k.repeat, bubbles: true, cancelable: true }));
  }).catch(() => {});

  // 证道翻页笔直通（capture 阶段）：牧师在「证道」环节用翻页笔（PageDown / PageUp）翻 PPT 时，
  // 即使主控同工正在切到「歌词」页、打开「搜诗歌」弹窗或在搜索框打字准备回应诗歌，
  // 翻页笔按键依然优先直达证道翻页（并受 sermonBoundary 锁在证道内，绝不误跳其它环节）。
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    if ($('pg-card-actions')?.open) return;
    const pageKey = e.key === 'PageDown' || e.key === 'PageUp';
    // 方向键、空格和 Enter 只在节目单走台时抑制长按，不干扰其他模块及文本输入。
    if (!pageKey) {
      if (module === 'program' && !isTyping(document.activeElement) && !isLiveUiBlocking() &&
          ['ArrowRight','ArrowLeft','ArrowDown','ArrowUp','Enter',' '].includes(e.key) &&
          (sermonLoading() || (e.repeat && isSermonPart(programActiveItem()?.servicePart)))) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      return;
    }
    if (sermonLoading()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const sermonItem = programActiveItem();
    if (!isSermonPart(sermonItem?.servicePart)) return;
    const outKind = getCurrentOutput()?.kind || '';
    // 若主控主动临时投出了别的画种（如圣经快插或歌词），不抢夺该临时画面的翻页
    if (outKind && outKind !== sermonItem.type) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) programStep(e.key === 'PageDown' ? 1 : -1);
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    // Esc 交给浏览器收起从机放大预览，不能同时取消预选或影响大屏。
    if (e.key === 'Escape' && $('lan-return-zoom')?.getClientRects().length) return;
    // Ctrl+L：切换现场防误触锁（即使光标在输入框中也可随时锁定/解锁）
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'l' || e.key === 'L')) {
      e.preventDefault();
      setLiveLock(!liveLocked);
      return;
    }
    // 放大时由浏览器处理 Esc。保留现场黑屏键，但不把预览翻页传给输出窗口。
    if (document.querySelector('.director-sheet[open]')) return;
    if ($('pg-inspect-dialog')?.open || $('preshow')?.open || $('import-wait')?.open || $('pg-card-actions')?.open) {
      if (e.key === 'b' || e.key === 'B' || e.key === '.' || e.key === '。') {
        e.preventDefault();
        if (!e.repeat) $('btn-black')?.click();
      }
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
    // 聚焦滑块时保留原生微调，避免左右键切走正在播放的节目。
    if (active?.matches('#monitor-volume, #pg-audio-seek, .pg-item-seek') &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) return;

    if (module === 'program') {
      const take = (e.ctrlKey || e.metaKey) && e.key === 'Enter';
      const browse = e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key);
      if (take || browse) {
        e.preventDefault();
        if (isLiveUiBlocking() || document.querySelector('[data-pg-menu][aria-expanded="true"]')) return;
        if (browse) browseStandby(e.key === 'ArrowUp' ? -1 : 1);
        else if (!e.repeat) takeStandby();
        return;
      }
    }

    // 系统组合键不能落入单键走台分支（例如 Ctrl+F 触发全屏）。
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      if (e.key.toLowerCase() === 'f') {
        const search = $({ program: 'pg-search', lyrics: 'lyrics-search', audio: 'audio-search',
          video: 'video-search', talk: 'talk-search' }[module]);
        if (search && !isLiveUiBlocking()) {
          e.preventDefault();
          if (search.closest('#sidebar') && $('app').classList.contains('sidebar-collapsed')) $('sidebar-toggle')?.click();
          search.focus();
          search.select();
        }
        return;
      }
      if (e.key.toLowerCase() === 'a' && module === 'program' && !isLiveUiBlocking()) {
        e.preventDefault();
        selectVisiblePrograms();
        return;
      }
    }

    // 打开下拉菜单时，空格、Enter 和方向键只操作菜单。
    if (module === 'program' && document.querySelector('[data-pg-menu][aria-expanded="true"]')
        && [' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) return;

    const isSpace = e.key === ' ';
    const isEnter = e.key === 'Enter';
    const tag = active?.tagName;

    // 焦点停在叠播浮条 / 背景乐坞上时：先失焦再走台，避免空格/翻页被按钮吃掉
    //（常见：刚点过上一曲/暂停，空格变成「再点一次按钮」而不是歌词换行）
    const walkKey = isSpace || isEnter
      || e.key === 'PageDown' || e.key === 'PageUp'
      || e.key === 'ArrowRight' || e.key === 'ArrowLeft'
      || e.key === 'ArrowUp' || e.key === 'ArrowDown';
    if (walkKey && active?.closest?.('#audio-float, #bg-audio-dock, .pg-audio-bar')) {
      e.preventDefault();
      active.blur();
      active = document.activeElement;
    }

    // 弹窗 / 内联面板打开时：屏蔽所有非 Esc 的舞台快捷键，避免在弹窗后面误切大屏/黑屏/跳段；
    // 焦点在弹窗控件内时不阻止默认行为，保证键盘可正常操作按钮/复选框/下拉框。
    if (isLiveUiBlocking() && e.key !== 'Escape') {
      const inModal = active?.closest?.(
        '.sp-modal-mask:not(.hidden), #countdown-modal, #notice-modal, #shortcuts-modal, #settings-pop, #bible-quick-modal, #pg-lobby-panel, #pg-blank-panel, #pg-songset-panel, #pg-bible-panel, #pg-lyrics-panel, #pg-rename-row',
      );
      if (!inModal) {
        const blockWalk =
          isEnter
          || isSpace
          || e.key === 'PageDown' || e.key === 'PageUp'
          || e.key === 'ArrowRight' || e.key === 'ArrowLeft'
          || e.key === 'ArrowUp' || e.key === 'ArrowDown';
        if (blockWalk) e.preventDefault();
      }
      return;
    }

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
      if (!e.repeat) undoLast();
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

    // Alt+N/S/P/T/K：折叠导航/侧栏/预览/计时 & 直播清字；Alt+O：大屏通知；Alt+D：压低；Alt+V：开关音画分离
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const k = e.key.toLowerCase();
      if (k === 'n') { e.preventDefault(); $('btn-rail-toggle')?.click(); return; }
      if (k === 's') { e.preventDefault(); $('sidebar-toggle')?.click(); return; }
      if (k === 'p') { e.preventDefault(); $('preview-toggle')?.click(); return; }
      if (k === 't') { e.preventDefault(); $('btn-timers-toggle')?.click(); return; }
      if (k === 'k') {
        e.preventDefault();
        const lanClear = $('btn-lan-clear-sub');
        if (lanClear && !lanClear.classList.contains('hidden')) lanClear.click();
        else document.dispatchEvent(new CustomEvent('sp:lyrics-clear-text', { detail: { fromShortcut: true } }));
        return;
      }
      if (k === 'o') { e.preventDefault(); openNoticeModal(); return; }
      if (k === 'd') { e.preventDefault(); toggleAudioDuck(); return; }
      if (k === 'v') { e.preventDefault(); toggleSplitAvMode(); return; }
    }

    if (module==='program' && !e.ctrlKey && !e.metaKey && !e.altKey && !(e.shiftKey && e.key===' ') &&
        ['ArrowLeft','ArrowUp','PageUp','ArrowRight','ArrowDown','PageDown',' ','Enter','g','G'].includes(e.key) &&
        stageInterruptionStep(e.key.toLowerCase()==='g' ? 0 :
          ['ArrowLeft','ArrowUp','PageUp'].includes(e.key) || (e.key==='Enter' && e.shiftKey) ? -1 : 1, e.repeat)) {
      e.preventDefault();
      return;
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
      // 搜索定位后焦点回到走台，长按同一次回车不能继续切换大屏。
      if (e.repeat) return;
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
        const target = module + '/' + (onProgram ? programActiveItem()?.id || '' : '') +
          '/' + (onVideo ? getCurrentOutput().path : getAudioSnapshot()?.path);
        const isDouble = target === lastGTarget && now - lastGAt < G_DOUBLE_MS;
        lastGTarget = target;
        lastGAt = isDouble ? -Infinity : now;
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
          // 当前是音乐/视频则暂停/继续（并刷新指挥条播停态），否则当作下一条
          if (programActiveType() === 'audio' || programActiveType() === 'video') programGo();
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
          showVolumeToast(v, onVideo ? 'video' : 'audio');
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
        e.preventDefault();
        // 现场锁下仍允许「开」大屏；若已投屏则 F 不重复打扰
        if (liveLocked && outputOpen) {
          toast('已投屏 · 现场锁开启中（关屏请用顶栏「关闭」并先 Ctrl+L 解锁）');
          break;
        }
        openOutput(true);
        break;
      case 'b':
      case 'B': {
        // 现场锁仍允许黑屏（与顶栏按钮、翻页笔「.」一致）
        const next = toggleBlack();
        updateOnAirBadge();
        if (next) {
          toast(
            isOutputFrozen()
              ? '黑屏中 · 再按 B 恢复；当前仍冻结，取消黑屏后还需解冻'
              : '黑屏中 · 再按 B 恢复画面',
            2200,
          );
        }
        break;
      }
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
        // 2.5) 动态模态框（导入选择 / 演前自检 / 礼拜日模式 / 字幕生成等），避免 Esc 误触关大屏
        const dynMasks = [...document.querySelectorAll('.sp-modal-mask:not(.hidden)')].filter(
          (m) => !['countdown-modal', 'notice-modal', 'shortcuts-modal', 'settings-pop', 'bible-quick-modal'].includes(m.id),
        );
        if (dynMasks.length) {
          const topMask = dynMasks[dynMasks.length - 1];
          const closeBtn = topMask.querySelector('[data-role="cancel"], [data-role="later"], [data-role="close"], [data-role="ok"]');
          if (closeBtn) closeBtn.click();
          else topMask.remove();
          break;
        }
        if (module === 'lyrics' && !$('lyric-cue-cancel')?.classList.contains('hidden')) {
          $('lyric-cue-cancel')?.click();
          break;
        }
        // 3) 节目单内联展开面板
        const inlinePanels = ['pg-lobby-panel', 'pg-blank-panel', 'pg-songset-panel', 'pg-bible-panel', 'pg-lyrics-panel', 'pg-rename-row'];
        const openPanel = inlinePanels.map((id) => $(id)).find((el) => el && !el.classList.contains('hidden'));
        if (openPanel) {
          openPanel.classList.add('hidden');
          break;
        }
        // 4) 取消顺播下条倒计时 / 退出节目单多选 / 歌词批量模式
        if (getPendingNextAll() && cancelPendingNextAll()) break;
        const pgSelBar = $('pg-sel-bar');
        if (pgSelBar && !pgSelBar.classList.contains('hidden')) {
          setProgramSelectMode(false);
          toast('已退出多选', 1400);
          break;
        }
        if (module === 'program' && (cancelStandby() || clearProgramFilter())) break;
        const lyBatchBar = $('lyrics-batch-bar');
        if (lyBatchBar && !lyBatchBar.classList.contains('hidden')) {
          $('lyrics-batch')?.click();
          break;
        }
        // 5) 关屏：统一走 closeOutputFromMain（含现场锁拦截 + 二次确认）
        if (!outputOpen) break;
        closeOutputFromMain();
        break;
      }
      case 'x':
      case 'X':
        if (!outputOpen) break;
        // 节目单里 X 容易误触，仅非节目单时关闭输出
        if (module !== 'program') {
          e.preventDefault();
          closeOutputFromMain();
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
  safeInit('现场操作', () => initStageRoom(setLiveLock));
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
