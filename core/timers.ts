// 计时器与聚会倒计时模块：正计时（秒表）+ 聚会大屏倒计时（顶部实时同步 + 动画主题）

import { fmtTimeLong, toast, lsGet, lsSet, pickFiles, fileName } from './util.js';
import {openingTarget,startOpening} from './program-countdown.js';
import { pushToOutput, claimOutputSeq, getCurrentOutput, isManualPreview } from './output-main.js';
import {
  COUNTDOWN_THEMES,
  COUNTDOWN_DIGIT_STYLES,
  COUNTDOWN_FONTS,
  getCountdownTheme,
  fmtCountdownClock,
  renderCountdownInto,
  updateCountdownInPlace,
  stopCountdownEffect,
} from './countdown-render.js';

const $ = (id: string) => document.getElementById(id)!;
const LS_CD_CFG = 'sp.countdown.cfg';

const DEFAULT_CFG = {
  mode: 'duration', // 'duration' | 'target'
  minutes: 10,
  targetTime: '09:00',
  title: '请将手机关闭或调至振动 安静默祷，离开始还有',
  subtitle: '',
  endText: '聚会即将开始',
  theme: 'wave-night',
  digitStyle: 'clean',
  fontFamily: 'serif',
  bgAnim: 'waves',
  digitAnim: 'pulse',
  bgImage: '',
  autoPlayFirst: false,
  firstVisual: true,
};

function loadCfg() {
  const saved = lsGet(LS_CD_CFG, null);
  return { ...DEFAULT_CFG, ...(saved && typeof saved === 'object' ? saved : {}) };
}

function saveCfg(cfg: typeof DEFAULT_CFG) {
  lsSet(LS_CD_CFG, cfg);
}

/** 计算「离固定时间还有多久」的目标毫秒时间戳与是否次日 */
function computeTargetMs(timeStr: string) {
  const m = String(timeStr || '09:00').match(/^(\d{1,2}):(\d{2})$/);
  const hh = m ? Math.min(23, Math.max(0, parseInt(m[1], 10))) : 9;
  const mm = m ? Math.min(59, Math.max(0, parseInt(m[2], 10))) : 0;
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
  let tomorrow = false;
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
    tomorrow = true;
  }
  return { ms: target.getTime(), tomorrow, label: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` };
}

export function initTimers() {
  // ---------- 1. 正计时（台口秒表） ----------
  const swEl = $('sw-display');
  const swStart = $('sw-start') as HTMLButtonElement;
  const swReset = $('sw-reset') as HTMLButtonElement;
  let swRunning = false;
  let swBase = 0;
  let swT0 = 0;
  let swTimer: number | null = null;

  const swRender = () => { if (swEl) swEl.textContent = fmtTimeLong(swBase / 1000); };

  function swToggle() {
    if (!swStart) return;
    if (swRunning) {
      swBase += performance.now() - swT0;
      clearInterval(swTimer!);
      swRunning = false;
      swStart.textContent = '开始';
      swStart.classList.remove('active');
    } else {
      swT0 = performance.now();
      swTimer = setInterval(() => {
        if (swEl) swEl.textContent = fmtTimeLong((swBase + performance.now() - swT0) / 1000);
      }, 100);
      swRunning = true;
      swStart.textContent = '暂停';
      swStart.classList.add('active');
    }
  }

  swStart?.addEventListener('click', swToggle);
  swReset?.addEventListener('click', () => {
    clearInterval(swTimer!);
    swRunning = false;
    swBase = 0;
    if (swStart) {
      swStart.textContent = '开始';
      swStart.classList.remove('active');
    }
    swRender();
  });

  if (typeof window.__spTakeFallbackStopwatch === 'function') {
    const snap = window.__spTakeFallbackStopwatch();
    if (snap && snap.base > 0) {
      swBase = snap.base;
      swRender();
    }
    if (snap?.running) swToggle();
  } else {
    swRender();
  }

  // ---------- 2. 聚会倒计时（顶栏同步 + 大屏动画投屏） ----------
  const cfg = loadCfg();
  const cdEl = $('cd-display');
  const cdMin = $('cd-minutes') as HTMLInputElement;
  const cdStart = $('cd-start') as HTMLButtonElement;
  const cdReset = $('cd-reset') as HTMLButtonElement;
  const topBtn = $('btn-timers-toggle') as HTMLButtonElement;
  const topPill = $('topbar-cd-pill');

  const modal = $('countdown-modal');
  const previewEl = $('cd-live-preview');
  const statusEl = $('cd-status-text');
  const modalPauseBtn = $('cd-modal-pause') as HTMLButtonElement;
  const modalResetBtn = $('cd-modal-reset') as HTMLButtonElement;
  const modeDurBtn = $('cd-mode-duration') as HTMLButtonElement;
  const modeTgtBtn = $('cd-mode-target') as HTMLButtonElement;
  const panelDur = $('cd-panel-duration');
  const panelTgt = $('cd-panel-target');
  const modalMinInput = $('cd-modal-minutes') as HTMLInputElement;
  const targetTimeInput = $('cd-target-time') as HTMLInputElement;
  const targetHintEl = $('cd-target-hint');
  const titleInput = $('cd-title-input') as HTMLTextAreaElement;
  const subInput = $('cd-sub-input') as HTMLInputElement;
  const endInput = $('cd-end-input') as HTMLInputElement;
  const themeGrid = $('cd-theme-grid');
  const styleGrid = $('cd-style-grid');
  const fontSel = $('cd-font-sel') as HTMLSelectElement;
  const pickBgBtn = $('cd-pick-bg') as HTMLButtonElement;
  const clearBgBtn = $('cd-clear-bg') as HTMLButtonElement;
  const bgNameEl = $('cd-bg-name');
  const bgAnimSel = $('cd-bg-anim') as HTMLSelectElement;
  const digitAnimSel = $('cd-digit-anim') as HTMLSelectElement;

  const autoMode=$('cd-auto-mode') as HTMLSelectElement;
  const autoOptions=$('cd-auto-options');
  const autoLabel=$('cd-auto-target');
  let armed:ReturnType<typeof openingTarget>|undefined;
  let retry=false,starting=false,projected=false,paused=false,run=0;
  let cdRunning = false;
  let cdRemain = Math.max(0, (Number(cfg.minutes) || 10) * 60);
  let cdEndAtEpoch = 0; // Date.now() 截止时间（毫秒，供输出窗口与目标时刻使用）
  let cdEndAtPerf = 0;  // performance.now() 单调截止时间（防系统时钟跳变导致固定时长倒计时提前归零）
  let cdRunMode = 'duration';
  let cdTimer: number | null = null;
  let modalOpen = false;
  let targetHintTimer: number | null = null;

  function calcLiveRemain() {
    if (!cdRunning) return cdRemain;
    if (cdRunMode === 'duration' && cdEndAtPerf > 0) {
      return Math.max(0, Math.ceil((cdEndAtPerf - performance.now()) / 1000));
    }
    return Math.max(0, Math.ceil((cdEndAtEpoch - Date.now()) / 1000));
  }

  if (cdMin) cdMin.value = String(cfg.minutes || 10);

  function plannedRemainSec() {
    if (cfg.mode === 'target') {
      const info = computeTargetMs(cfg.targetTime);
      return Math.max(0, Math.ceil((info.ms - Date.now()) / 1000));
    }
    return Math.max(0, Math.round((Number(cfg.minutes) || 0) * 60));
  }

  function buildPayload() {
    const liveRem = calcLiveRemain();
    return {
      kind: 'countdown' as const,
      title: cfg.title || DEFAULT_CFG.title,
      subtitle: cfg.subtitle || '',
      endText: cfg.endText || '',
      theme: cfg.theme || 'wave-night',
      digitStyle: cfg.digitStyle || 'clean',
      fontFamily: cfg.fontFamily || 'serif',
      bgAnim: cfg.bgAnim || 'waves',
      digitAnim: cfg.digitAnim || 'pulse',
      bgImage: cfg.bgImage || '',
      running: cdRunning,
      endAt: cdRunning ? (cdEndAtPerf ? Date.now()+cdEndAtPerf-performance.now() : cdEndAtEpoch) : 0,
      remainSec: liveRem,
    };
  }

  function syncTopbarAndStatus() {
    const remain = calcLiveRemain();
    cdRemain = remain;

    if (cdEl) {
      cdEl.textContent = fmtTimeLong(remain);
      cdEl.classList.toggle('danger', cdRunning && remain <= 60);
      cdEl.classList.toggle('stopped', remain === 0);
    }
    if (cdStart) {
      cdStart.textContent = cdRunning ? '暂停' : '开始';
      cdStart.classList.toggle('active', cdRunning);
    }
    const onAir = getCurrentOutput()?.kind === 'countdown';
    const topOnly = cdRunning && !onAir;
    const projectCurrent=$('cd-project-current');
    if(projectCurrent)projectCurrent.hidden=!topOnly;
    if(autoOptions)autoOptions.hidden=!cfg.autoPlayFirst;
    const now=$('cd-auto-now') as HTMLButtonElement;
    if(now)now.hidden=!retry||starting;
    if(cfg.autoPlayFirst&&modalOpen&&autoLabel){
      const current=openingTarget(cfg.firstVisual);
      const changed=armed&&current.key!==armed.key;
      autoLabel.textContent=(changed?'首项已变化，重新开启后生效 · ':'开播目标 · ')+current.label+
        (isManualPreview()?'（手动模式只送预监）':'');
    }
    if (topPill) {
      const due = !cdRunning && remain === 0 && cdEndAtEpoch > 0;
      const showPill = cdRunning || paused || due;
      topPill.classList.toggle('hidden', !showPill);
      const clock = fmtCountdownClock(remain);
      const autoTag = cfg.autoPlayFirst && cdRunning ? ' · ▶1' : '';
      topPill.textContent = cdRunning
        ? (topOnly ? `顶栏 · ${clock}${autoTag}` : `${clock}${autoTag}`)
        : due
          ? starting?'正在开播…':retry?'到点 · 重试开播':'到点 · 点开场'
          : (paused ? `已暂停 · ${clock}` : clock);
      topPill.classList.toggle('is-urgent', (cdRunning && remain <= 60) || due);
      topPill.classList.toggle('is-top-only', topOnly);
      topPill.classList.toggle('is-paused', paused);
      topPill.classList.toggle('is-due', due);
      const autoHint = cfg.autoPlayFirst ? '（开播目标：'+(armed?.label||'未设定')+'）' : '';
      topPill.title = due
        ? retry?'点击重试 · '+armed?.label:'倒计时已到 · 单击推开场页 · Shift+单击打开设置'
        : paused
          ? `倒计时已暂停 · 单击继续 · Shift+单击打开设置${autoHint}`
          : topOnly
            ? `仅顶栏倒数 · 单击暂停/继续 · Shift+单击打开设置投屏${autoHint}`
            : (onAir
              ? `大屏倒计时中 · 单击暂停/继续 · Shift+单击打开设置${autoHint}`
              : `聚会倒计时 · 单击暂停/继续 · Shift+单击打开设置${autoHint}`);
    }
    if (topBtn) {
      topBtn.classList.toggle('is-cd-running', cdRunning);
      topBtn.classList.toggle('is-top-only', topOnly);
      topBtn.title = cdRunning
        ? (topOnly
          ? `仅顶栏倒数中：剩 ${fmtCountdownClock(remain)}（大屏未投；点开可投屏 / Alt+T）`
          : `大屏倒计时进行中：剩余 ${fmtCountdownClock(remain)}（点击打开设置 / Alt+T）`)
        : '打开聚会倒计时设置与投屏（Alt+T）';
    }
    if (statusEl) {
      if (cdRunning) {
        statusEl.textContent = `${onAir ? '大屏倒计时中' : '顶部倒计时中（未投大屏）'} · 剩 ${fmtCountdownClock(remain)}`;
      } else if (remain === 0) {
        statusEl.textContent = starting?'正在开播…':retry?'未开播 · 点顶栏重试':'已归零';
      } else {
        statusEl.textContent = `${paused?'已暂停':'已就绪'} · ${fmtCountdownClock(remain)}`;
      }
      statusEl.classList.toggle('is-live', cdRunning);
    }
    if (modalPauseBtn) {
      modalPauseBtn.disabled = !cdRunning && !paused;
      modalPauseBtn.textContent = cdRunning ? '暂停' : '继续';
    }
  }

  function syncPreviewAndLiveOutput(forcePush = false) {
    const payload = buildPayload();
    if (modalOpen && previewEl) {
      if (!updateCountdownInPlace(previewEl, payload)) {
        previewEl.innerHTML = '';
        renderCountdownInto(previewEl, payload);
      }
    }
    if (forcePush || getCurrentOutput()?.kind === 'countdown') {
      pushToOutput(payload, claimOutputSeq());
    }
  }

  function stopTick() {
    if (cdTimer) {
      clearInterval(cdTimer);
      cdTimer = null;
    }
  }

  function clearOpening(){
    run++;
    armed=undefined;retry=false;projected=false;paused=false;
    cdEndAtEpoch=0;cdEndAtPerf=0;
  }

  async function fireOpening(){
    if(starting||!armed)return;
    const token=run;
    starting=true;
    syncTopbarAndStatus();
    const ok=await startOpening(armed);
    starting=false;
    if(token!==run)return;
    retry=!ok;
    if(ok){cdEndAtEpoch=0;armed=undefined;}
    syncTopbarAndStatus();
  }

  function finishCountdown(){
    if(!cdRunning)return;
    stopTick();
    cdRemain=0;cdRunning=false;cdEndAtPerf=0;
    if(cfg.autoPlayFirst&&armed){
      if(projected&&getCurrentOutput()?.kind!=='countdown'){
        retry=true;
        toast('画面已切换，已停止自动开播 · 点顶栏可重试',5000);
      }else{
        void fireOpening();
        return;
      }
    }else{
      syncPreviewAndLiveOutput(false);
      toast('⏰ 聚会倒计时时间到！点顶栏「到点 · 点开场」可推开场页',6000);
    }
    syncTopbarAndStatus();
  }

  function startCountdown({ pushScreen = false, fresh = false } = {}) {
    if(starting)return false;
    const resume=paused&&!fresh;
    if(!resume){
      clearOpening();
      if(cfg.autoPlayFirst)armed=openingTarget(cfg.firstVisual);
    }
    paused=false;
    projected=projected||pushScreen||getCurrentOutput()?.kind==='countdown';
    cdRunMode = cfg.mode === 'target' ? 'target' : 'duration';
    if (fresh || cdRemain <= 0 || cdRunMode === 'target') {
      if (cdRunMode === 'target') {
        const info = computeTargetMs(cfg.targetTime);
        if(!resume)cdEndAtEpoch = info.ms;
        if(resume&&cdEndAtEpoch<=Date.now()){
          cdRunning=true;
          finishCountdown();
          return false;
        }
        cdEndAtPerf = 0;
        cdRemain = Math.max(0, Math.ceil((cdEndAtEpoch - Date.now()) / 1000));
      } else {
        const mins = Math.max(0.25, Number(cfg.minutes) || 10);
        cfg.minutes = mins;
        cdRemain = Math.round(mins * 60);
        cdEndAtEpoch = Date.now() + cdRemain * 1000;
        cdEndAtPerf = performance.now() + cdRemain * 1000;
      }
    } else {
      cdEndAtEpoch = Date.now() + cdRemain * 1000;
      cdEndAtPerf = cdRunMode === 'duration' ? (performance.now() + cdRemain * 1000) : 0;
    }

    if (cdRemain <= 0) {
      toast('请先设置大于 0 的倒计时时长');
      return false;
    }

    cdRunning = true;
    stopTick();
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(pushScreen);

    cdTimer = setInterval(() => {
      if(calcLiveRemain()===0)finishCountdown();
      else syncTopbarAndStatus();
    }, 100);
    return true;
  }

  function pauseCountdown() {
    if (!cdRunning) return;
    cdRemain = calcLiveRemain();
    if(!cdRemain){finishCountdown();return;}
    paused=true;
    cdRunning = false;
    cdEndAtPerf = 0;
    stopTick();
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(false);
  }

  function resetCountdown() {
    clearOpening();
    cdRunning = false;
    cdEndAtPerf = 0;
    stopTick();
    cdRemain = plannedRemainSec();
    cdEndAtEpoch = 0;
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(false);
  }

  // 顶栏旧按钮同步联动
  cdStart?.addEventListener('click', () => {
    if (cdRunning) {
      pauseCountdown();
    } else {
      if (cdRemain <= 0 && cdMin && cfg.mode === 'duration') {
        cfg.minutes = Math.max(0.25, parseFloat(cdMin.value) || 5);
        saveCfg(cfg);
      }
      const ok = startCountdown({ pushScreen: false, fresh: cdRemain <= 0 });
      if (ok && getCurrentOutput()?.kind !== 'countdown' && !lsGet('sp.cd.topOnlyTipSeen', false)) {
        lsSet('sp.cd.topOnlyTipSeen', true);
        toast('仅在顶栏倒数 · 投大屏请点「倒计时」→「开启并投屏」', 3200);
      }
    }
  });

  cdReset?.addEventListener('click', () => {
    if (cdMin) {
      cfg.minutes = Math.max(0.25, parseFloat(cdMin.value) || 5);
      saveCfg(cfg);
    }
    resetCountdown();
  });

  cdMin?.addEventListener('change', () => {
    cfg.mode = 'duration';
    cfg.minutes = Math.max(0.25, parseFloat(cdMin.value) || 5);
    saveCfg(cfg);
    if (!cdRunning) {
      clearOpening();
      cdRemain = Math.round(cfg.minutes * 60);
      syncTopbarAndStatus();
      syncPreviewAndLiveOutput(false);
    }
  });

  cdEl?.addEventListener('click', () => openModal());
  if (cdEl) {
    cdEl.style.cursor = 'pointer';
    cdEl.title = '点击打开聚会倒计时设置与大屏投屏';
  }

  // ---------- 3. 弹窗 UI 渲染与交互 ----------
  function updateTargetHint() {
    if (!targetHintEl) return;
    const info = computeTargetMs(cfg.targetTime);
    const sec = Math.max(0, Math.ceil((info.ms - Date.now()) / 1000));
    targetHintEl.textContent = `距${info.tomorrow ? '明日' : '今日'} ${info.label} 还有 ${fmtCountdownClock(sec)}`;
  }

  function renderThemeGrid() {
    if (!themeGrid) return;
    themeGrid.innerHTML = COUNTDOWN_THEMES.map((t) => `
      <button type="button" class="cd-theme-card ${cfg.theme === t.id && !cfg.bgImage ? 'active' : ''}" data-cd-theme="${t.id}" title="${t.name}">
        <span class="cd-theme-swatch" style="background:${t.swatch}"></span>
        <span class="cd-theme-name">${t.name}</span>
      </button>`).join('');
    themeGrid.querySelectorAll<HTMLElement>('[data-cd-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = getCountdownTheme(btn.dataset.cdTheme);
        cfg.theme = t.id;
        cfg.bgImage = '';
        cfg.bgAnim = t.defaultAnim || 'waves';
        if (bgAnimSel) bgAnimSel.value = cfg.bgAnim;
        saveCfg(cfg);
        paintModalFields();
        syncPreviewAndLiveOutput(false);
      });
    });
  }

  function renderStyleAndFontControls() {
    if (styleGrid) {
      styleGrid.innerHTML = COUNTDOWN_DIGIT_STYLES.map((s) => `
        <button type="button" class="mini-btn ${(cfg.digitStyle || 'clean') === s.id ? 'active' : ''}" data-cd-style="${s.id}">${s.name}</button>`).join('');
      styleGrid.querySelectorAll<HTMLElement>('[data-cd-style]').forEach((btn) => {
        btn.addEventListener('click', () => {
          cfg.digitStyle = btn.dataset.cdStyle || 'clean';
          saveCfg(cfg);
          renderStyleAndFontControls();
          syncPreviewAndLiveOutput(false);
        });
      });
    }
    if (fontSel && !fontSel.options.length) {
      fontSel.innerHTML = COUNTDOWN_FONTS.map((f) => `<option value="${f.id}">${f.name}</option>`).join('');
    }
    if (fontSel) fontSel.value = cfg.fontFamily || 'serif';
  }

  function paintModalFields() {
    const isTgt = cfg.mode === 'target';
    modeDurBtn?.classList.toggle('active', !isTgt);
    modeTgtBtn?.classList.toggle('active', isTgt);
    panelDur?.classList.toggle('hidden', isTgt);
    panelTgt?.classList.toggle('hidden', !isTgt);

    if (modalMinInput) modalMinInput.value = String(cfg.minutes || 10);
    if (cdMin) cdMin.value = String(cfg.minutes || 10);
    if (targetTimeInput) targetTimeInput.value = cfg.targetTime || '09:00';
    if (titleInput && titleInput.value !== cfg.title) titleInput.value = cfg.title || DEFAULT_CFG.title;
    if (subInput && subInput.value !== cfg.subtitle) subInput.value = cfg.subtitle || '';
    if (endInput && endInput.value !== cfg.endText) endInput.value = cfg.endText || '';
    if (bgAnimSel) bgAnimSel.value = cfg.bgAnim || 'waves';
    if (digitAnimSel) digitAnimSel.value = cfg.digitAnim || 'pulse';
    const autoChk = $('cd-autostart-program') as HTMLInputElement | null;
    if (autoChk) autoChk.checked = !!cfg.autoPlayFirst;
    if(autoMode)autoMode.value=cfg.firstVisual?'visual':'first';

    if (clearBgBtn) clearBgBtn.classList.toggle('hidden', !cfg.bgImage);
    if (bgNameEl) bgNameEl.textContent = cfg.bgImage ? `已选图片：${fileName(cfg.bgImage)}` : '';

    modal?.querySelectorAll<HTMLElement>('[data-cd-min]').forEach((b) => {
      b.classList.toggle('active', !isTgt && Number(b.dataset.cdMin) === Number(cfg.minutes));
    });
    modal?.querySelectorAll<HTMLElement>('[data-cd-time]').forEach((b) => {
      b.classList.toggle('active', isTgt && b.dataset.cdTime === cfg.targetTime);
    });
    renderThemeGrid();
    renderStyleAndFontControls();
    updateTargetHint();
  }

  function openModal() {
    if (!modal) return;
    modalOpen = true;
    modal.classList.remove('hidden');
    if (!cdRunning&&!paused&&!cdEndAtEpoch) {
      cdRemain = plannedRemainSec();
    }
    paintModalFields();
    syncTopbarAndStatus();
    if (previewEl) {
      previewEl.innerHTML = '';
      renderCountdownInto(previewEl, buildPayload());
    }
    clearInterval(targetHintTimer!);
    targetHintTimer = setInterval(() => {
      if (modalOpen && cfg.mode === 'target') {
        updateTargetHint();
        if (!cdRunning&&!paused&&!cdEndAtEpoch) {
          cdRemain = plannedRemainSec();
          syncPreviewAndLiveOutput(false);
        }
      }
    }, 1000);
  }

  function closeModal() {
    if (!modal) return;
    modalOpen = false;
    modal.classList.add('hidden');
    clearInterval(targetHintTimer!);
    targetHintTimer = null;
    if (previewEl) {
      stopCountdownEffect(previewEl);
      previewEl.innerHTML = '';
    }
  }

  topBtn?.addEventListener('click', () => {
    if (modalOpen) closeModal();
    else openModal();
  });

  // 顶栏倒计时 pill：单击暂停/继续；Shift+单击打开设置（与 Alt+T 同入口）
  topPill?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.shiftKey) {
      if (modalOpen) closeModal();
      else openModal();
      return;
    }
    if (cdRunning) {
      pauseCountdown();
      if(paused)toast('倒计时已暂停 · 再点继续', 1800);
      return;
    }
    if(starting||(!cdEndAtEpoch&&cdRemain<=0))return;
    if(retry&&armed){
      const current=openingTarget(cfg.firstVisual);
      if(current.key!==armed.key){
        toast('开播目标已变化，请在设置中重新确认');
        openModal();
      }else void fireOpening();
      return;
    }
    if (cdRemain <= 0) {
      // 归零：一键推开场页；若无开场则尝试播节目单第一条
      cdEndAtEpoch = 0;
      syncTopbarAndStatus();
      const lobbyBtn = $('pg-lobby-push') || $('pg-lobby-push2');
      if (lobbyBtn) {
        lobbyBtn.click();
        toast('已推送开场页', 2200);
        return;
      }
      document.dispatchEvent(new CustomEvent('sp:countdown-due-go'));
      return;
    }
    const ok = startCountdown({ pushScreen: false, fresh: false });
    if (ok) toast('倒计时继续', 1400);
  });

  $('cd-modal-x')?.addEventListener('click', closeModal);
  $('cd-modal-close')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (modalOpen && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeModal();
    }
  }, true);

  // 切换模式：固定时长 / 目标时刻
  const setMode = (mode: string) => {
    cfg.mode = mode === 'target' ? 'target' : 'duration';
    saveCfg(cfg);
    if (!cdRunning) {clearOpening();cdRemain = plannedRemainSec();}
    paintModalFields();
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(false);
  };
  modeDurBtn?.addEventListener('click', () => setMode('duration'));
  modeTgtBtn?.addEventListener('click', () => setMode('target'));

  // 快捷分钟按钮（支持 0.5 分钟 = 30 秒彩排快测）
  modal?.querySelectorAll<HTMLElement>('[data-cd-min]').forEach((btn) => {
    btn.addEventListener('click', () => {
      cfg.mode = 'duration';
      cfg.minutes = Math.max(0.25, parseFloat(btn.dataset.cdMin!) || 10);
      saveCfg(cfg);
      if (!cdRunning) {clearOpening();cdRemain = Math.round(cfg.minutes * 60);}
      paintModalFields();
      syncTopbarAndStatus();
      syncPreviewAndLiveOutput(false);
    });
  });

  modalMinInput?.addEventListener('input', () => {
    const raw = parseFloat(modalMinInput.value);
    if (!Number.isFinite(raw) || raw <= 0) return;
    const v = Math.max(0.25, Math.min(600, raw));
    cfg.mode = 'duration';
    cfg.minutes = v;
    saveCfg(cfg);
    if (cdMin) cdMin.value = String(v);
    if (!cdRunning) {clearOpening();cdRemain = Math.round(v * 60);}
    modal?.querySelectorAll<HTMLElement>('[data-cd-min]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.cdMin) === v);
    });
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(false);
  });

  // 目标时刻输入与快捷按钮
  targetTimeInput?.addEventListener('change', () => {
    cfg.mode = 'target';
    cfg.targetTime = targetTimeInput.value || '09:00';
    saveCfg(cfg);
    if (!cdRunning) {clearOpening();cdRemain = plannedRemainSec();}
    paintModalFields();
    syncTopbarAndStatus();
    syncPreviewAndLiveOutput(false);
  });

  modal?.querySelectorAll<HTMLElement>('[data-cd-time]').forEach((btn) => {
    btn.addEventListener('click', () => {
      cfg.mode = 'target';
      cfg.targetTime = btn.dataset.cdTime || '09:00';
      saveCfg(cfg);
      if (!cdRunning) {clearOpening();cdRemain = plannedRemainSec();}
      paintModalFields();
      syncTopbarAndStatus();
      syncPreviewAndLiveOutput(false);
    });
  });

  // 文案输入与快捷模板
  titleInput?.addEventListener('input', () => {
    cfg.title = titleInput.value;
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });
  subInput?.addEventListener('input', () => {
    cfg.subtitle = subInput.value;
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });
  endInput?.addEventListener('input', () => {
    cfg.endText = endInput.value;
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });
  modal?.querySelectorAll<HTMLElement>('[data-cd-title]').forEach((btn) => {
    btn.addEventListener('click', () => {
      cfg.title = btn.dataset.cdTitle || DEFAULT_CFG.title;
      if (titleInput) titleInput.value = cfg.title;
      saveCfg(cfg);
      syncPreviewAndLiveOutput(false);
    });
  });

  // 自定义背景图
  pickBgBtn?.addEventListener('click', async () => {
    const picked = await pickFiles(['png', 'jpg', 'jpeg', 'webp', 'bmp'], '选择倒计时背景图片');
    const first = Array.isArray(picked) ? picked[0] : picked;
    if (!first) return;
    cfg.bgImage = first;
    saveCfg(cfg);
    paintModalFields();
    syncPreviewAndLiveOutput(false);
  });
  clearBgBtn?.addEventListener('click', () => {
    cfg.bgImage = '';
    saveCfg(cfg);
    paintModalFields();
    syncPreviewAndLiveOutput(false);
  });

  // 字体与动画选择
  fontSel?.addEventListener('change', () => {
    cfg.fontFamily = fontSel.value || 'serif';
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });
  bgAnimSel?.addEventListener('change', () => {
    cfg.bgAnim = bgAnimSel.value || 'waves';
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });
  digitAnimSel?.addEventListener('change', () => {
    cfg.digitAnim = digitAnimSel.value || 'pulse';
    saveCfg(cfg);
    syncPreviewAndLiveOutput(false);
  });

  // 暂停 / 重置 / 仅顶部开启 / 开启并投屏
  modalPauseBtn?.addEventListener('click', () => {
    if (cdRunning) pauseCountdown();
    else startCountdown({ pushScreen: getCurrentOutput()?.kind === 'countdown', fresh: false });
  });
  modalResetBtn?.addEventListener('click', () => resetCountdown());

  $('cd-autostart-program')?.addEventListener('change', () => {
    const chk = $('cd-autostart-program') as HTMLInputElement | null;
    cfg.autoPlayFirst = !!chk?.checked;
    saveCfg(cfg);
    armed=cfg.autoPlayFirst&&(cdRunning||paused)?openingTarget(cfg.firstVisual):undefined;
    retry=false;
    syncTopbarAndStatus();
  });
  autoMode?.addEventListener('change',()=>{
    cfg.firstVisual=autoMode.value==='visual';
    saveCfg(cfg);
    if(cfg.autoPlayFirst&&(cdRunning||paused||retry))armed=openingTarget(cfg.firstVisual);
    syncTopbarAndStatus();
  });
  $('cd-auto-now')?.addEventListener('click',()=>{
    if(!retry||starting)return;
    armed=openingTarget(cfg.firstVisual);
    closeModal();
    void fireOpening();
  });

  $('cd-project-current')?.addEventListener('click',()=>{
    if(!cdRunning||getCurrentOutput()?.kind==='countdown')return;
    if(calcLiveRemain()===0){finishCountdown();return;}
    projected=true;
    syncPreviewAndLiveOutput(true);
    closeModal();
  });

  $('cd-modal-only-start')?.addEventListener('click', () => {
    if (startCountdown({ pushScreen: false, fresh: true })) {
      toast(cfg.autoPlayFirst ? '已开启顶部倒计时 · 到点开播' : '已开启顶部倒计时');
      closeModal();
    }
  });

  $('cd-modal-go')?.addEventListener('click', () => {
    if (startCountdown({ pushScreen: true, fresh: true })) {
      toast(
        cfg.autoPlayFirst
          ? '已开启倒计时并投屏 · 到点开播'
          : '已开启聚会倒计时并投屏（点击任意 PPT/歌词即可直接换页）',
        4000,
      );
      closeModal();
    }
  });

  // 初始同步
  cdRemain = plannedRemainSec();
  syncTopbarAndStatus();
}
