(() => {
  type Snapshot = import('./remote-main.js').RemoteState;
  type State = Snapshot & {next: (NonNullable<Snapshot['next']> & {missing?: boolean}) | null};
  type Pad = Snapshot['pad'];
  type Frame = {type: 'preview'; frame: string; revision: number};
  type Controls = {
    'seek-slider': HTMLInputElement; 'vol-slider': HTMLInputElement;
    'pad-search': HTMLInputElement; 'pad-doc-select': HTMLSelectElement;
    'note-input': HTMLInputElement; code: HTMLInputElement; 'cue-take': HTMLButtonElement;
  };
  function $<K extends keyof Controls>(id: K): Controls[K];
  function $(id: string): HTMLElement;
  function $(id: string) { return document.getElementById(id)!; }
  let ws: WebSocket | null = null;
  let state: State | null = null;
  function readSavedCode(): string {
    // 优先读取扫码 URL fragment (#code=123456)，读取后立刻从地址栏抹除
    const hashMatch = /(?:^|[#&])code=(\d{6})(?:&|$)/.exec(location.hash || '');
    if (hashMatch) {
      try {
        history.replaceState(null, '', location.pathname + location.search);
      } catch { /* ignore */ }
      try { localStorage.setItem('sp_code', hashMatch[1]); } catch { /* ignore */ }
      return hashMatch[1];
    }
    try {
      const persisted = localStorage.getItem('sp_code');
      if (persisted && /^\d{6}$/.test(persisted)) return persisted;
    } catch { /* ignore */ }
    const legacy = sessionStorage.getItem('sp_code') || '';
    if (/^\d{6}$/.test(legacy)) {
      try { localStorage.setItem('sp_code', legacy); } catch { /* ignore */ }
      return legacy;
    }
    return '';
  }
  function persistSavedCode(code: string) {
    savedCode = code;
    try {
      if (code) localStorage.setItem('sp_code', code);
      else localStorage.removeItem('sp_code');
    } catch { /* ignore */ }
    try {
      if (code) sessionStorage.setItem('sp_code', code);
      else sessionStorage.removeItem('sp_code');
    } catch { /* ignore */ }
  }
  let savedCode = readSavedCode();
  let safetyLocked = false;
  let oneTapPlay = localStorage.getItem('sp_pad_1tap') !== '0';
  let padGridView = localStorage.getItem('sp_pad_grid') !== '0';
  let armedId: number | string | null = null;
  let sharedId: number | string | null = null;
  let clientId = 0;
  let lastFeedback = 0;
  let synced = false;

  function sharedAction(name: import('./remote-main.js').StandbyCommand['name'], id?: string) {
    const cue = state?.collaboration?.cue;
    if (!synced || !cue || state?.module !== 'program') return showToast('等待主控同步');
    sendAction(name, { id: id || cue.id, eventId: state.pad.program?.eventId, version: cue.version });
  }
  $('cue-take').onclick = () => sharedAction('takeProgram');
  $('cue-cancel').onclick = () => sharedAction('cancelProgram');

  function paintPeers(st: State) {
    const { cue, peers, timing, feedback } = st.collaboration || {};
    $('peer-label').textContent = 'Pad ' + (clientId || '—') + ' · 在线 ' + (peers || 0) + ' 台';
    const t = $('peer-time');
    t.classList.toggle('over', !!timing?.overtime);
    t.textContent = !timing ? '' : [
      timing.overtime ? '超时 ' + fmtSec(timing.overtime) : timing.current ? '计划剩余 ' + fmtSec(timing.current - timing.elapsed) : '',
      timing.unknown ? timing.unknown + ' 条待估时' : timing.end ? '预计 ' + timing.end + ' 结束' : '',
    ].filter(Boolean).join(' · ');
    const visible = !!cue?.id && st.module === 'program';
    sharedId = visible ? cue.id : null;
    $('shared-cue').classList.toggle('hidden', !visible);
    if (visible) {
      $('cue-name').textContent = cue.name;
      $('cue-by').textContent = '共享预选 · ' + cue.owner + (cue.missing ? ' · 文件缺失' : '');
      $('cue-take').disabled = !!cue.missing;
    }
    if (cue) armedId = visible && !oneTapPlay && cue.owner === 'Pad ' + clientId ? cue.id : null;
    if (feedback?.clientId === clientId && feedback.seq !== lastFeedback) {
      lastFeedback = feedback.seq;
      if (feedback.message) showToast(feedback.message);
    }
  }
  let searchQ = '';
  let draggingSeek = false;
  let draggingVol = false;
  let lastNonZeroVol = 1;
  let lastListSig = '';
  let lastListStructSig = '';
  let lastActiveScrollKey = '';
  let lastNotesSig = '';
  let lastMonSig = '';
  let monImgSeq = 0;
  let pendingFrame: Frame | null = null;
  let frameSeq = 0;
  let frameRevision: number | null = null;
  function resetFrame() {
    frameSeq++;
    frameRevision = null;
    $('pad-frame').replaceChildren();
  }
  function displayFrame(msg: Frame) {
    if (!msg.frame?.startsWith('data:image/jpeg;base64,')) return;
    // 状态和图片走独立通道，先到的图片等对应的节目状态，不允许旧页覆盖新页。
    const expected = state?.previewRevision;
    if (!synced || expected == null || msg.revision > expected) {
      pendingFrame = msg;
      return;
    }
    if (state?.black || msg.revision !== expected) return;
    const seq = ++frameSeq;
    const image = new Image();
    image.alt = '主控输出预览';
    image.onload = () => {
      if (seq !== frameSeq || !synced || state?.black || state?.previewRevision !== msg.revision) return;
      frameRevision = msg.revision;
      $('pad-frame').replaceChildren(image);
    };
    image.src = msg.frame;
  }
  let layoutPref = localStorage.getItem('sp_layout') || 'auto';
  let prompterOn = localStorage.getItem('sp_prompter') === '1';
  let prompterScale = Math.min(1.8, Math.max(0.65, Number(localStorage.getItem('sp_prompter_scale')) || 1));
  let prompterUnlockNav = false;
  let wakeLock: WakeLockSentinel | null = null;

  async function syncWakeLock() {
    // 导播台与讲台提词器只要已连上且在前台均保持屏幕常亮，避免演出间隙息屏断连
    const active = !$('app')?.classList.contains('hidden') && document.visibilityState === 'visible';
    if (active) {
      if (!wakeLock && navigator.wakeLock?.request) {
        try {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; });
        } catch { /* ignore */ }
      }
    } else if (wakeLock) {
      try { await wakeLock.release(); } catch { /* ignore */ }
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', () => {
    void syncWakeLock();
    // iPad 息屏/切后台回来后 Safari 常断开 WebSocket，立刻触发重连无需干等
    if (document.visibilityState === 'visible' && savedCode && (!ws || ws.readyState >= 2) && !$('app')?.classList.contains('hidden')) {
      connect(savedCode);
    }
  });
  window.addEventListener('online', () => {
    if (savedCode && (!ws || ws.readyState >= 2) && !$('app')?.classList.contains('hidden')) {
      connect(savedCode);
    }
  });

  function updatePrompterClock() {
    const el = $('pr-clock');
    if (!el || !prompterOn) return;
    const d = new Date();
    el.textContent = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
  }
  setInterval(updatePrompterClock, 1000);

  function applyPrompterUI() {
    const view = $('prompter-view');
    if (!view) return;
    const appVisible = !$('app')?.classList.contains('hidden');
    const show = prompterOn && appVisible;
    view.classList.toggle('hidden', !show);
    view.style.setProperty('--pr-scale', String(prompterScale));
    $('btn-prompter')?.classList.toggle('is-armed', prompterOn);
    $('pr-nav-bar')?.classList.toggle('hidden', !prompterUnlockNav);
    const tb = $('pr-touch');
    if (tb) {
      tb.classList.toggle('is-on', prompterUnlockNav);
      tb.textContent = prompterUnlockNav ? '🔓 可翻页' : '🔒 仅看';
    }
    syncWakeLock();
    if (show) {
      updatePrompterClock();
      renderPrompter(state);
    }
  }

  function renderPrompter(st: State | null) {
    if (!prompterOn || $('app')?.classList.contains('hidden') || !st) return;
    const pr = st.prompter || {};
    const stEl = $('pr-state');
    const mainEl = $('pr-main');
    $('pr-conn')?.classList.toggle('hidden', synced);
    stEl.classList.remove('is-black', 'is-frozen');
    mainEl?.classList.toggle('is-dim', !synced || !!st.black || !!pr.cleared);
    if (!synced) {
      stEl.textContent = '已断开 · 重连中';
      stEl.classList.add('is-black');
    } else if (st.black) {
      stEl.textContent = '黑屏中';
      stEl.classList.add('is-black');
    } else if (st.frozen) {
      stEl.textContent = '已冻结';
      stEl.classList.add('is-frozen');
    } else if (pr.cleared) {
      stEl.textContent = '已清字幕';
      stEl.classList.add('is-frozen');
    } else {
      stEl.textContent = 'ON AIR';
    }
    $('pr-title').textContent = pr.title || st.now?.name || st.now?.title || '毅步到位 讲台提词';
    const timing = st.collaboration?.timing;
    const subBits = [
      st.now?.step ? `${st.moduleLabel} ${st.now.step}` : '',
      timing?.overtime ? '超时 ' + fmtSec(timing.overtime) : timing?.current ? '计划剩余 ' + fmtSec(timing.current - timing.elapsed) : '',
      st.hud?.remainSec != null ? '媒体剩余 ' + fmtSec(st.hud.remainSec) : '',
    ].filter(Boolean);
    $('pr-sub').textContent = subBits.join(' · ');

    $('pr-cur-label').textContent = pr.currentLabel || '';
    const curLines = Array.isArray(pr.currentLines) && pr.currentLines.length
      ? pr.currentLines
      : [st.black ? '（大屏黑屏中）' : pr.cleared ? '（当前已清空字幕）' : (st.now?.detail || st.now?.title || '等待主控输出…')];
    $('pr-cur-lines').innerHTML = curLines.map((l) => `<div>${esc(l)}</div>`).join('');

    const nxtLines = Array.isArray(pr.nextLines) ? pr.nextLines : [];
    $('pr-next-box').classList.toggle('hidden', !nxtLines.length);
    if (nxtLines.length) {
      $('pr-next-label').textContent = pr.nextLabel || '下一段';
      $('pr-next-lines').innerHTML = nxtLines.map((l) => `<div>${esc(l)}</div>`).join('');
    }
  }

  $('btn-prompter')?.addEventListener('click', () => {
    prompterOn = !prompterOn;
    localStorage.setItem('sp_prompter', prompterOn ? '1' : '0');
    applyPrompterUI();
    showToast(prompterOn ? '已进入讲台提词器（防误触已锁）' : '已返回导播台');
  });
  $('pr-exit')?.addEventListener('click', () => {
    prompterOn = false;
    localStorage.setItem('sp_prompter', '0');
    applyPrompterUI();
  });
  $('pr-sm')?.addEventListener('click', () => {
    prompterScale = Math.max(0.65, +(prompterScale - 0.1).toFixed(2));
    localStorage.setItem('sp_prompter_scale', String(prompterScale));
    applyPrompterUI();
  });
  $('pr-lg')?.addEventListener('click', () => {
    prompterScale = Math.min(1.8, +(prompterScale + 0.1).toFixed(2));
    localStorage.setItem('sp_prompter_scale', String(prompterScale));
    applyPrompterUI();
  });
  $('pr-touch')?.addEventListener('click', () => {
    prompterUnlockNav = !prompterUnlockNav;
    applyPrompterUI();
    showToast(prompterUnlockNav ? '已展开翻页按钮' : '已锁定为纯提词防误触');
  });
  $('pr-prev')?.addEventListener('click', () => { vibrate(14); sendAction('prev'); });
  $('pr-next')?.addEventListener('click', () => { vibrate(14); sendAction('next'); });
  applyPrompterUI();

  function thumbUrl(key?: string | null) {
    return key ? `/thumb/${encodeURIComponent(key)}?code=${encodeURIComponent(savedCode)}` : '';
  }

  // 缩略图加载容错：首次偶发 404 时 500ms 后自动重试一次；仍失败则隐藏问号并露出文字兜底
  function thumbImgHtml(key: string | null | undefined, fallbackText = '') {
    if (!key) return '';
    const u = thumbUrl(key);
    return `<img src="${u}" loading="lazy" decoding="async" alt="" data-fb="${esc(fallbackText)}" />`;
  }
  // 列表与监看窗均动态重建，捕获不冒泡的图片错误。
  document.addEventListener('error', (event) => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement) || !img.hasAttribute('data-fb')) return;
    if (!img.dataset.retried) {
      img.dataset.retried = '1';
      const base = img.src.split('&r=')[0];
      setTimeout(() => { img.src = base + '&r=' + Date.now(); }, 500);
      return;
    }
    const fb = img.dataset.fb || '';
    const parent = img.parentElement;
    img.remove();
    if (parent && fb && !parent.querySelector('.vstage-text, .pad-mon-text')) {
      const d = document.createElement('div');
      d.className = parent.id === 'pad-mon-body' ? 'pad-mon-text' : 'vstage-text';
      d.textContent = fb;
      parent.insertBefore(d, parent.firstChild);
    }
  }, true);

  function applyLayout() {
    const isPad = layoutPref === 'pad' || (layoutPref === 'auto' && window.innerWidth >= 768);
    document.body.classList.toggle('phone-mode', !isPad);
    $('btn-layout').textContent = isPad ? '精简' : 'Pad';
  }
  applyLayout();
  window.addEventListener('resize', applyLayout);
  $('btn-layout').addEventListener('click', () => {
    const nowPhone = document.body.classList.contains('phone-mode');
    layoutPref = nowPhone ? 'pad' : 'phone';
    localStorage.setItem('sp_layout', layoutPref);
    applyLayout();
  });

  let toastT = 0;
  function showToast(msg: string, ms = 1800) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.remove('show'), ms);
  }

  // Pad 浏览器全屏：兼容标准 Fullscreen API 与 Safari webkit 前缀；
  // 若已通过「添加到主屏幕」以独立全屏模式运行则隐藏按钮。
  const docEl = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  const fsDoc = document as Document & {
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
  };
  const isStandalone = () =>
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  const isFullscreen = () => Boolean(document.fullscreenElement || fsDoc.webkitFullscreenElement);

  function syncFullscreenButtons() {
    const standalone = isStandalone();
    const fs = isFullscreen();
    for (const id of ['btn-fullscreen', 'pr-fs']) {
      const btn = $(id);
      if (!btn) continue;
      btn.classList.toggle('hidden', standalone);
      btn.classList.toggle('is-fs', fs);
      btn.textContent = fs ? '退全屏' : '全屏';
      btn.setAttribute('aria-pressed', String(fs));
    }
  }

  async function toggleFullscreen() {
    if (isStandalone()) return;
    try {
      if (isFullscreen()) {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (fsDoc.webkitExitFullscreen) await fsDoc.webkitExitFullscreen();
      } else if (docEl.requestFullscreen) {
        await docEl.requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions);
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen();
      } else {
        showToast('当前浏览器不支持一键全屏，请点分享 →「添加到主屏幕」即可全屏使用', 3600);
        return;
      }
      syncFullscreenButtons();
    } catch {
      showToast('未能进入全屏，可在浏览器菜单选「全屏」或「添加到主屏幕」', 3200);
    }
  }

  $('btn-fullscreen')?.addEventListener('click', () => { vibrate(10); void toggleFullscreen(); });
  $('pr-fs')?.addEventListener('click', () => { vibrate(10); void toggleFullscreen(); });
  document.addEventListener('fullscreenchange', syncFullscreenButtons);
  document.addEventListener('webkitfullscreenchange', syncFullscreenButtons);
  syncFullscreenButtons();

  // Pad 外接键盘 / 蓝牙翻页笔快捷键（自动忽略输入框与修饰键，遵守防误触锁）
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if ($('app')?.classList.contains('hidden')) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.matches('input, textarea, select') || target.isContentEditable)) return;

    const k = e.key;
    if (k === 'ArrowRight' || k === 'PageDown' || k === ' ') {
      e.preventDefault();
      if (prompterOn && !prompterUnlockNav) {
        showToast('提词器已锁防误触，点右上角「🔒 仅看」解锁后可翻页', 2400);
        return;
      }
      vibrate(14);
      sendAction('next');
    } else if (k === 'ArrowLeft' || k === 'PageUp') {
      e.preventDefault();
      if (prompterOn && !prompterUnlockNav) {
        showToast('提词器已锁防误触，点右上角「🔒 仅看」解锁后可翻页', 2400);
        return;
      }
      vibrate(14);
      sendAction('prev');
    } else if (k === 'f' || k === 'F') {
      e.preventDefault();
      void toggleFullscreen();
    } else if ((k === 'b' || k === 'B') && !prompterOn) {
      e.preventDefault();
      runWithSafetyLock($('btn-black'), '黑屏', () => sendAction('toggleBlack'));
    } else if (k === 'Escape' && prompterOn) {
      e.preventDefault();
      prompterOn = false;
      localStorage.setItem('sp_prompter', '0');
      applyPrompterUI();
    }
  });

  function fmtSec(s: number | string) {
    s = Math.max(0, Math.floor(Number(s) || 0));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function esc(s: unknown) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function sendAction(name: import('./remote-main.js').RemoteCommand['name'], extra: Record<string, unknown> = {}) {
    if (!synced || !ws || ws.readyState !== 1) return showToast('等待主控同步');
    ws.send(JSON.stringify({ type: 'action', name, ...extra }));
  }

  function syncTapModeBtn() {
    const b = $('btn-tap-mode');
    b.classList.toggle('on', oneTapPlay);
    b.textContent = oneTapPlay ? '单击即播' : '共享预选';
  }
  syncTapModeBtn();
  $('btn-tap-mode').addEventListener('click', () => {
    oneTapPlay = !oneTapPlay;
    armedId = null;
    localStorage.setItem('sp_pad_1tap', oneTapPlay ? '1' : '0');
    syncTapModeBtn();
    showToast(oneTapPlay ? '已切换：单击条目立即上屏' : '已切换：第一次点选，再点一次上屏');
    renderList();
  });

  function syncViewModeBtn() {
    const b = $('btn-view-mode');
    b.classList.toggle('on', padGridView);
    b.textContent = padGridView ? '16:9' : '列表';
  }
  syncViewModeBtn();
  $('btn-view-mode').addEventListener('click', () => {
    padGridView = !padGridView;
    localStorage.setItem('sp_pad_grid', padGridView ? '1' : '0');
    syncViewModeBtn();
    renderList();
  });

  $('pad-search').addEventListener('input', (e) => {
    searchQ = ((e.target as HTMLInputElement | HTMLSelectElement).value || '').trim().toLowerCase();
    renderList();
  });

  $('pad-doc-select').addEventListener('change', (e) => {
    const val = (e.target as HTMLInputElement | HTMLSelectElement).value;
    const mod = state?.module || 'program';
    if (mod === 'program') sendAction('selectEvent', { id: val });
    else if (mod === 'lyrics') sendAction('selectLyricSong', { id: val });
    else if (mod === 'ppt') sendAction('selectPptDoc', { index: Number(val) });
    else if (mod === 'pdf') sendAction('selectPdfDoc', { index: Number(val) });
  });

  function submitPadNote() {
    const inp = $('note-input');
    const txt = (inp.value || '').trim();
    if (!txt) return;
    sendAction('addStageNote', { text: txt, color: '#ffe08a' });
    inp.value = '';
    showToast('已同步到电脑演出备忘');
  }
  $('note-add-btn').addEventListener('click', submitPadNote);
  $('note-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitPadNote(); });

  // 顶栏模块切换
  $('mod-tabs').addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLElement>('.mod-tab');
    if (!btn) return;
    armedId = null;
    searchQ = '';
    $('pad-search').value = '';
    sendAction('switchModule', { module: btn.dataset.mod });
  });

  function vibrate(ms = 14) {
    try { navigator.vibrate?.(ms); } catch { /* ignore */ }
  }

  let armedSafety: {btn: HTMLElement} | null = null;
  let armedSafetyTimer = 0;
  function clearArmedSafety() {
    if (armedSafety?.btn) armedSafety.btn.classList.remove('is-armed');
    armedSafety = null;
    clearTimeout(armedSafetyTimer);
  }
  function runWithSafetyLock(btn: HTMLElement, label: string, fn: () => void) {
    if (!safetyLocked) {
      vibrate(15);
      fn();
      return;
    }
    if (armedSafety?.btn === btn) {
      clearArmedSafety();
      vibrate(20);
      fn();
      return;
    }
    clearArmedSafety();
    btn.classList.add('is-armed');
    armedSafety = { btn };
    vibrate(10);
    showToast(`防误锁已开：3 秒内再点一次「${label}」确认`);
    armedSafetyTimer = setTimeout(clearArmedSafety, 3000);
  }

  // 大屏安全控制（无原生 confirm，锁定下 3 秒内双击确认）
  $('btn-black').addEventListener('click', () => {
    runWithSafetyLock($('btn-black'), '黑屏', () => sendAction('toggleBlack'));
  });
  $('btn-freeze').addEventListener('click', () => { vibrate(14); sendAction('toggleFreeze'); });
  $('btn-emergency')?.addEventListener('click', () => {
    const btn = $('btn-emergency')!;
    if (state?.emergency) {
      vibrate(14);
      sendAction('toggleEmergency');
      return;
    }
    runWithSafetyLock(btn, '应急', () => sendAction('toggleEmergency'));
  });
  $('btn-clear').addEventListener('click', () => {
    runWithSafetyLock($('btn-clear'), '清屏', () => sendAction('clearOutput'));
  });
  $('btn-lock').addEventListener('click', () => {
    safetyLocked = !safetyLocked;
    clearArmedSafety();
    $('btn-lock').classList.toggle('is-locked', safetyLocked);
    $('btn-lock').textContent = safetyLocked ? '🔒' : '🔓';
    vibrate(12);
    showToast(safetyLocked ? '已开启触控防误锁（黑屏/清屏需点两下）' : '已关闭触控防误锁');
  });

  // 右侧大按键垫 + 触觉反馈
  $('btn-prev').addEventListener('click', () => { vibrate(14); sendAction('prev'); });
  $('btn-play').addEventListener('click', () => { vibrate(16); sendAction('play'); });
  $('btn-next').addEventListener('click', () => { vibrate(14); sendAction('next'); });
  $('next-card').addEventListener('click', () => { vibrate(14); sendAction('next'); });

  // 16:9 监看卡片左右轻滑切上/下一条
  (() => {
    const mon = $('pad-monitor');
    if (!mon) return;
    let sx = 0, sy = 0, tracking = false;
    mon.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    mon.addEventListener('touchend', (e) => {
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - sx;
      const dy = t.clientY - sy;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        vibrate(14);
        sendAction(dx < 0 ? 'next' : 'prev');
      }
    }, { passive: true });
  })();

  // 触控进度与音量
  const seekEl = $('seek-slider');
  const volEl = $('vol-slider');
  seekEl.addEventListener('pointerdown', () => { draggingSeek = true; });
  seekEl.addEventListener('input', () => { $('seek-val').textContent = fmtSec(seekEl.value); });
  seekEl.addEventListener('change', () => {
    draggingSeek = false;
    sendAction('seekMedia', { value: Number(seekEl.value) });
  });
  volEl.addEventListener('pointerdown', () => { draggingVol = true; });
  volEl.addEventListener('input', () => { $('vol-val').textContent = volEl.value + '%'; });
  volEl.addEventListener('change', () => {
    draggingVol = false;
    const v = Number(volEl.value) / 100;
    if (v > 0) lastNonZeroVol = v;
    sendAction('setVolume', { value: v });
  });
  $('vol-dn').addEventListener('click', () => sendAction('nudgeVolume', { delta: -0.05 }));
  $('vol-up').addEventListener('click', () => sendAction('nudgeVolume', { delta: 0.05 }));
  $('vol-mute').addEventListener('click', () => {
    const cur = state?.media?.volume ?? 1;
    if (cur > 0.01) {
      lastNonZeroVol = cur;
      sendAction('setVolume', { value: 0 });
    } else {
      sendAction('setVolume', { value: lastNonZeroVol || 0.8 });
    }
  });

  function scrollActiveIntoView(instant = false) {
    const box = $('pad-list');
    const active = box?.querySelector<HTMLElement>('.vcard.active, .trow.active');
    if (!active) return;
    active.scrollIntoView({ block: 'center', behavior: instant ? 'auto' : 'smooth' });
  }

  $('btn-locate-now')?.addEventListener('click', () => {
    scrollActiveIntoView(false);
  });

  function renderList() {
    if (!state) return;
    const mod = state.module || 'program';
    const box = $('pad-list');
    const secBar = $('sec-bar');
    const pad = state.pad || {};
    const searchEl = $('pad-search');
    const tapBtn = $('btn-tap-mode');
    const viewBtn = $('btn-view-mode');
    const docSel = $('pad-doc-select');

    // 仅在列表数据 / 搜索词 / 预选 / 视图模式变化时重绘，避免音视频每 500ms 走秒触发整表重建
    const modPayload = mod === 'program' ? pad.program
      : mod === 'lyrics' ? pad.lyrics
      : mod === 'ppt' ? pad.ppt
      : mod === 'pdf' ? pad.pdf
      : mod === 'audio' ? pad.audio
      : pad.video;
    const listSig = JSON.stringify([mod, searchQ, armedId, sharedId, oneTapPlay, padGridView, modPayload]);
    const cueBadge = (id?: string | number) => armedId === id ? '再点上屏' : sharedId === id ? '已预选' : '';
    if (listSig === lastListSig) return;
    lastListSig = listSig;

    const structSig = JSON.stringify([
      mod, searchQ, oneTapPlay, padGridView,
      mod === 'program' ? (pad.program?.items || []).map((it) => [it.id, it.name, it.type, it.thumbKey, it.note, it.missing, it.page, it.pages, it.played])
        : mod === 'lyrics' ? (pad.lyrics?.lines || []).map((l) => [l.index, l.text, l.secLabel])
          : mod === 'ppt' ? [pad.ppt?.docIndex, pad.ppt?.total, (pad.ppt?.slides || []).map((s) => s.thumbKey)]
            : mod === 'pdf' ? [pad.pdf?.docIndex, pad.pdf?.total, (pad.pdf?.pages || []).map((p) => p.thumbKey)]
              : mod === 'audio' ? (pad.audio?.items || []).map((it) => [it.path, it.name, it.note])
                : (pad.video?.items || []).map((it) => [it.path, it.name, it.note, it.thumbKey]),
    ]);

    const prevScrollTop = box.scrollTop;
    const prevMod = box.dataset.mod || '';
    box.dataset.mod = mod;
    const modChanged = prevMod !== mod;
    let activeKey = '';
    if (mod === 'program') {
      const act = (pad.program?.items || []).find((it) => it.active);
      activeKey = act ? `program:${act.id}` : '';
    } else if (mod === 'ppt' || mod === 'pdf') {
      const doc = mod === 'ppt' ? pad.ppt : pad.pdf;
      activeKey = doc && Number.isInteger(doc.page) ? `${mod}:${doc.docIndex}:${doc.page}` : '';
    } else if (mod === 'lyrics') {
      const ly = pad.lyrics;
      const act = (ly?.lines || []).find((l) => l.active);
      activeKey = act ? `lyrics:${ly?.songId}:${act.index}` : '';
    } else if (mod === 'audio' || mod === 'video') {
      const data = mod === 'audio' ? pad.audio : pad.video;
      const act = (data?.items || []).find((it) => it.active);
      activeKey = act ? `${mod}:${act.path}` : '';
    }
    const shouldScrollActive = !searchQ && !!activeKey && (activeKey !== lastActiveScrollKey || modChanged);
    const firstScroll = !lastActiveScrollKey || modChanged;
    const finalizeScroll = () => {
      if (shouldScrollActive) {
        lastActiveScrollKey = activeKey;
        requestAnimationFrame(() => scrollActiveIntoView(firstScroll));
      } else if (!modChanged && prevScrollTop > 0) {
        box.scrollTop = prevScrollTop;
      }
    };

    // 列表结构未变（仅翻页切换高亮）：原地更新 .active 与徽章，绝不重建 <img>，彻底消除 Pad 闪烁
    if (!modChanged && structSig === lastListStructSig && box.children.length > 0) {
      if (mod === 'program') {
        const itemsById = new Map((pad.program?.items || []).map((it) => [String(it.id), it]));
        box.querySelectorAll<HTMLElement>('[data-pg-id]').forEach((el) => {
          const id = el.dataset.pgId || '';
          const it = itemsById.get(id);
          if (!it) return;
          const badgeTxt = cueBadge(it.id);
          el.classList.toggle('active', !!it.active);
          el.classList.toggle('done', !!it.done);
          el.classList.toggle('armed', !!badgeTxt);
          if (padGridView) {
            const stageEl = el.querySelector('.vstage');
            const old = stageEl?.querySelector('.vlive');
            if (it.active) {
              if (!old || old.classList.contains('arm')) {
                old?.remove();
                const sp = document.createElement('span');
                sp.className = 'vlive';
                sp.textContent = '播放中';
                stageEl?.appendChild(sp);
              }
            } else if (badgeTxt) {
              if (old) { old.className = 'vlive arm'; old.textContent = badgeTxt; }
              else {
                const sp = document.createElement('span');
                sp.className = 'vlive arm';
                sp.textContent = badgeTxt;
                stageEl?.appendChild(sp);
              }
            } else {
              old?.remove();
            }
          } else {
            const old = el.querySelector('.trow-badge');
            if (it.active) {
              if (old) { old.textContent = '播放中'; (old as HTMLElement).style.cssText = ''; }
              else {
                const sp = document.createElement('span');
                sp.className = 'trow-badge';
                sp.textContent = '播放中';
                el.appendChild(sp);
              }
            } else if (badgeTxt) {
              if (old) { old.textContent = badgeTxt; (old as HTMLElement).style.cssText = 'background:rgba(245,158,11,.22);color:#fbbf24'; }
              else {
                const sp = document.createElement('span');
                sp.className = 'trow-badge';
                sp.style.cssText = 'background:rgba(245,158,11,.22);color:#fbbf24';
                sp.textContent = badgeTxt;
                el.appendChild(sp);
              }
            } else {
              old?.remove();
            }
          }
        });
      } else if (mod === 'ppt' || mod === 'pdf') {
        const curPage = mod === 'ppt' ? pad.ppt?.page : pad.pdf?.page;
        if (Number.isInteger(curPage)) {
          $('list-head-count').textContent = `第 ${(curPage ?? 0) + 1} / ${(mod === 'ppt' ? pad.ppt?.total : pad.pdf?.total) || 0} 页`;
        }
        box.querySelectorAll<HTMLElement>('[data-page]').forEach((el) => {
          const on = Number(el.dataset.page) === curPage;
          el.classList.toggle('active', on);
          const old = el.querySelector('.vlive');
          if (on && !old) {
            const sp = document.createElement('span');
            sp.className = 'vlive';
            sp.textContent = '当前页';
            el.querySelector('.vstage')?.appendChild(sp);
          } else if (!on && old) {
            old.remove();
          }
        });
      } else if (mod === 'lyrics') {
        const actIdx = (pad.lyrics?.lines || []).find((l) => l.active)?.index;
        box.querySelectorAll<HTMLElement>('[data-line]').forEach((el) => {
          const on = Number(el.dataset.line) === actIdx;
          el.classList.toggle('active', on);
          const old = el.querySelector('.vlive');
          if (on && !old) {
            const sp = document.createElement('span');
            sp.className = 'vlive';
            sp.textContent = '大屏中';
            el.querySelector('.vstage')?.appendChild(sp);
          } else if (!on && old) {
            old.remove();
          }
        });
      } else if (mod === 'audio' || mod === 'video') {
        const actPath = ((mod === 'audio' ? pad.audio : pad.video)?.items || []).find((it) => it.active)?.path;
        box.querySelectorAll<HTMLElement>('[data-media-path]').forEach((el) => {
          const on = el.dataset.mediaPath === actPath;
          el.classList.toggle('active', on);
          const badgeCls = mod === 'video' ? '.vlive' : '.trow-badge';
          const old = el.querySelector(badgeCls);
          if (on && !old) {
            const sp = document.createElement('span');
            sp.className = mod === 'video' ? 'vlive' : 'trow-badge';
            sp.textContent = mod === 'video' ? '播放中' : '当前';
            (mod === 'video' ? el.querySelector('.vstage') : el)?.appendChild(sp);
          } else if (!on && old) {
            old.remove();
          }
        });
      }
      finalizeScroll();
      return;
    }
    lastListStructSig = structSig;

    secBar.classList.add('hidden');
    docSel.classList.add('hidden');
    searchEl.classList.toggle('hidden', mod === 'ppt' || mod === 'pdf' || mod === 'lyrics');
    tapBtn.classList.toggle('hidden', mod !== 'program');
    viewBtn.classList.toggle('hidden', mod !== 'program');
    $('btn-locate-now')?.classList.toggle('hidden', mod !== 'program' && mod !== 'ppt' && mod !== 'pdf' && mod !== 'lyrics');

    const fillSelect = (opts: {v: string | number | undefined; t: string}[], curVal: unknown) => {
      if (!opts?.length) return;
      docSel.classList.remove('hidden');
      const sig = opts.map((o) => `${o.v}:${o.t}`).join('|') + '::' + curVal;
      if (docSel.dataset.sig === sig) return;
      docSel.dataset.sig = sig;
      docSel.innerHTML = opts.map((o) => `<option value="${esc(o.v)}"${String(o.v) === String(curVal) ? ' selected' : ''}>${esc(o.t)}</option>`).join('');
    };

    if (mod === 'program') {
      const pg = pad.program || { show: '本场演出', eventId: undefined, items: [], events: [] };
      $('list-head-title').textContent = (pg.events?.length > 1) ? '演出' : (pg.show || '节目单');
      if (pg.events?.length > 1) {
        fillSelect(pg.events.map((e) => ({ v: e.id, t: `${e.name} (${e.count})` })), pg.eventId);
      }
      const filtered = (pg.items || []).filter((it) => {
        if (!searchQ) return true;
        return (it.name + ' ' + it.note + ' ' + it.typeLabel).toLowerCase().includes(searchQ);
      });
      $('list-head-count').textContent = filtered.length + ' 条';
      if (!filtered.length) {
        box.innerHTML = '<div class="empty">当前没有匹配的节目</div>';
        return;
      }
      const missingTag = (it: typeof filtered[number]) => it.missing ? '<span class="pg-missing">缺失 · </span>' : '';
      if (!padGridView) {
        box.innerHTML = filtered.map((it) => {
          const cls = ['trow', it.active ? 'active' : '', it.done ? 'done' : '', cueBadge(it.id) ? 'armed' : ''].filter(Boolean).join(' ');
          const tagStyle = `background:${esc(it.color)}22;color:${esc(it.color)};border-color:${esc(it.color)}55`;
          return `<button class="${cls}" data-pg-id="${esc(it.id)}">
            <span class="trow-num">${it.index}</span>
            <span class="trow-tag" style="${tagStyle}">${esc(it.typeLabel)}</span>
            <div class="trow-main">
              <div class="trow-name">${missingTag(it)}${esc(it.name)}</div>
              ${it.note ? `<div class="trow-note">${esc(it.note)}</div>` : ''}
            </div>
            ${it.active ? '<span class="trow-badge">播放中</span>' : (cueBadge(it.id) ? `<span class="trow-badge" style="background:rgba(245,158,11,.22);color:#fbbf24">${cueBadge(it.id)}</span>` : (it.played ? '<span class="trow-badge" style="background:rgba(15,23,42,.78);color:#86efac;border:1px solid rgba(74,222,128,.45)">已播</span>' : ''))}
          </button>`;
        }).join('');
        finalizeScroll();
        return;
      }
      box.innerHTML = '<div class="grid-16x9">' + filtered.map((it) => {
        const cls = ['vcard', it.active ? 'active' : '', it.done ? 'done' : '', cueBadge(it.id) ? 'armed' : ''].filter(Boolean).join(' ');
        const pageStr = (it.type === 'ppt' || it.type === 'pdf') && it.pages ? ` · ${it.page + 1}/${it.pages}` : '';
        let stageHtml = '';
        if (it.thumbKey) {
          stageHtml = thumbImgHtml(it.thumbKey, it.previewText || it.name);
        } else if (it.type === 'audio') {
          stageHtml = `<div class="vstage-audio">♪<small>音频曲目</small></div>`;
        } else if (it.type === 'video') {
          stageHtml = `<div class="vstage-video-ph">▶<small>视频</small></div>`;
        } else {
          const txt = it.previewText || it.name;
          stageHtml = `<div class="vstage-text" style="${it.accent ? 'color:' + esc(it.accent) : ''}">${esc(txt)}</div>`;
        }
        const liveHtml = it.active ? '<span class="vlive">播放中</span>' : (cueBadge(it.id) ? `<span class="vlive arm">${cueBadge(it.id)}</span>` : (it.played ? '<span class="vlive" style="background:rgba(15,23,42,.78);color:#86efac;border:1px solid rgba(74,222,128,.45)">已播</span>' : ''));
        return `<button class="${cls}" data-pg-id="${esc(it.id)}">
          <div class="vstage">
            ${stageHtml}
            <span class="vnum">${it.index}</span>
            <span class="vtag" style="color:${esc(it.color)}">${esc(it.typeLabel + pageStr)}</span>
            ${liveHtml}
          </div>
          <div class="vcap">
            <div class="vcap-name">${missingTag(it)}${esc(it.name)}</div>
            ${it.note ? `<div class="vcap-note">${esc(it.note)}</div>` : ''}
          </div>
        </button>`;
      }).join('') + '</div>';
      finalizeScroll();
      return;
    }

    if (mod === 'lyrics') {
      const ly = pad.lyrics || { songId: undefined, title: '', bg: '', sections: [], lines: [], songs: [] };
      $('list-head-title').textContent = ly.songs?.length ? '歌词' : (ly.title || '歌词投屏');
      if (ly.songs?.length) {
        fillSelect(ly.songs.map((s) => ({ v: s.id, t: s.title })), ly.songId);
      }
      $('list-head-count').textContent = (ly.lines?.length || 0) + ' 句';
      if (ly.sections?.length) {
        secBar.classList.remove('hidden');
        secBar.innerHTML = ly.sections.map((s) =>
          `<button class="sec-chip" data-sec="${s.index}">${esc(s.label)}</button>`
        ).join('');
      }
      if (!ly.lines?.length) {
        box.innerHTML = '<div class="empty">请先在上方选择一首歌词</div>';
        return;
      }
      const bgStyle = ly.bg ? `background:${esc(ly.bg)}` : 'background:radial-gradient(circle at 50% 35%, #1d263b, #090b10)';
      box.innerHTML = '<div class="grid-16x9">' + ly.lines.map((l) =>
        `<button class="vcard ${l.active ? 'active' : ''}" data-line="${l.index}">
          <div class="vstage" style="${bgStyle}">
            <div class="vstage-text">${esc(l.text)}</div>
            <span class="vnum">${l.index + 1}</span>
            ${l.secLabel ? `<span class="vtag" style="color:#9ec5ff">${esc(l.secLabel)}</span>` : ''}
            ${l.active ? '<span class="vlive">大屏中</span>' : ''}
          </div>
        </button>`
      ).join('') + '</div>';
      finalizeScroll();
      return;
    }

    if (mod === 'ppt' || mod === 'pdf') {
      const doc: Partial<NonNullable<Pad['ppt']> & NonNullable<Pad['pdf']>> = mod === 'ppt' ? (pad.ppt || {}) : (pad.pdf || {});
      $('list-head-title').textContent = doc.docs?.length ? (mod === 'ppt' ? 'PPT' : 'PDF') : (doc.name || (mod === 'ppt' ? 'PPT 演示' : 'PDF 文档'));
      if (doc.docs?.length) {
        fillSelect(doc.docs.map((d) => ({ v: d.index, t: d.name })), doc.docIndex);
      }
      const total = doc.total || 0;
      $('list-head-count').textContent = total ? `第 ${(doc.page ?? -1) + 1} / ${total} 页` : '0 页';
      if (!total) {
        box.innerHTML = '<div class="empty">请先在上方选择一份文稿</div>';
        return;
      }
      const items = mod === 'ppt' ? (doc.slides || []) : (doc.pages || []);
      let html = '<div class="grid-16x9">';
      for (let i = 0; i < total; i++) {
        const it: {index: number; thumbKey: string; text?: string} = items[i] || { index: i, thumbKey: '', text: '' };
        const stageHtml = 'thumbKey' in it && it.thumbKey
          ? thumbImgHtml(it.thumbKey, it.text || `第 ${i + 1} 页`)
          : `<div class="vstage-text">${esc(it.text || `第 ${i + 1} 页`)}</div>`;
        html += `<button class="vcard ${i === doc.page ? 'active' : ''}" data-page="${i}">
          <div class="vstage">
            ${stageHtml}
            <span class="vnum">${i + 1}</span>
            ${i === doc.page ? '<span class="vlive">当前页</span>' : ''}
          </div>
        </button>`;
      }
      html += '</div>';
      box.innerHTML = html;
      finalizeScroll();
      return;
    }

    if (mod === 'audio' || mod === 'video') {
      const data = mod === 'audio' ? (pad.audio || { items: [] }) : (pad.video || { items: [] });
      $('list-head-title').textContent = mod === 'audio' ? '音乐库' : '视频库';
      const filtered = (data.items || []).filter((it) => {
        if (!searchQ) return true;
        return (it.name + ' ' + it.note).toLowerCase().includes(searchQ);
      });
      $('list-head-count').textContent = filtered.length + ' 项';
      if (!filtered.length) {
        box.innerHTML = '<div class="empty">当前目录没有内容</div>';
        return;
      }
      if (mod === 'video') {
        box.innerHTML = '<div class="grid-16x9">' + filtered.map((it) => {
          const stageHtml = 'thumbKey' in it && it.thumbKey
            ? thumbImgHtml(it.thumbKey, it.name)
            : `<div class="vstage-video-ph">▶<small>视频</small></div>`;
          return `<button class="vcard ${it.active ? 'active' : ''}" data-media-path="${esc(it.path)}" data-media-kind="video">
            <div class="vstage">
              ${stageHtml}
              <span class="vnum">${it.index}</span>
              ${it.active ? '<span class="vlive">播放中</span>' : ''}
            </div>
            <div class="vcap">
              <div class="vcap-name">${esc(it.name)}</div>
              ${it.note ? `<div class="vcap-note">${esc(it.note)}</div>` : ''}
            </div>
          </button>`;
        }).join('') + '</div>';
        return;
      }
      box.innerHTML = filtered.map((it) =>
        `<button class="trow ${it.active ? 'active' : ''}" data-media-path="${esc(it.path)}" data-media-kind="audio">
          <span class="trow-num">${it.index}</span>
          <div class="trow-main">
            <div class="trow-name">${esc(it.name)}</div>
            ${it.note ? `<div class="trow-note">${esc(it.note)}</div>` : ''}
          </div>
          ${it.active ? '<span class="trow-badge">当前</span>' : ''}
        </button>`
      ).join('');
    }
  }

  $('sec-bar').addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-sec]');
    if (!b) return;
    sendAction('jumpLyricSection', { index: Number(b.dataset.sec) });
  });

  $('pad-list').addEventListener('click', (e) => {
    const pg = (e.target as Element).closest<HTMLElement>('[data-pg-id]');
    if (pg) {
      const id = pg.dataset.pgId!;
      if (!oneTapPlay && state?.collaboration?.cue) {
        if (armedId === id && state.collaboration.cue.owner === 'Pad ' + clientId) sharedAction('takeProgram', id);
        else sharedAction('cueProgram', id);
        return;
      }
      if (!oneTapPlay && armedId !== id) {
        armedId = id;
        renderList();
        return;
      }
      armedId = null;
      sendAction('jumpProgram', { id });
      return;
    }
    const line = (e.target as Element).closest<HTMLElement>('[data-line]');
    if (line) {
      sendAction('jumpLyricLine', { index: Number(line.dataset.line) });
      return;
    }
    const page = (e.target as Element).closest<HTMLElement>('[data-page]');
    if (page) {
      sendAction('jumpPage', { index: Number(page.dataset.page) });
      return;
    }
    const media = (e.target as Element).closest<HTMLElement>('[data-media-path]');
    if (media) {
      sendAction('playMedia', { path: media.dataset.mediaPath, kind: media.dataset.mediaKind });
    }
  });

  function renderAll(st: State) {
    state = st;
    synced = true;
    if (st.black) resetFrame();
    if (pendingFrame && pendingFrame.revision <= st.previewRevision) {
      const frame = pendingFrame;
      pendingFrame = null;
      displayFrame(frame);
    }
    paintPeers(st);
    const transition = st.pad?.program?.transition;
    const notice = $('pg-transition');
    notice.classList.toggle('hidden', !transition);
    notice.classList.toggle('loading', transition?.phase === 'loading');
    if (transition) {
      const label = transition.phase === 'loading' ? '正在准备' : '未切换，请在主控检查';
      notice.textContent = label + ' · #' + transition.index + ' ' + transition.name;
    }
    const showBase = st.now?.show || st.moduleLabel || '已连接';
    $('show-pill').textContent = st.replayGuard ? `${showBase} · 防重放` : showBase;
    document.querySelectorAll<HTMLElement>('.mod-tab').forEach((b) => b.classList.toggle('on', b.dataset.mod === st.module));

    $('btn-black').classList.toggle('is-black', !!st.black);
    $('btn-black').textContent = st.black ? '恢复画面' : '黑屏';
    $('btn-freeze').classList.toggle('is-frozen', !!st.frozen);
    $('btn-freeze').textContent = st.frozen ? '解冻' : '冻结';
    const emBtn = $('btn-emergency');
    if (emBtn) {
      emBtn.classList.toggle('is-emergency', !!st.emergency);
      emBtn.textContent = st.emergency ? '恢复' : '应急';
    }

    const card = $('now-card');
    const mon = $('pad-monitor');
    const monBadge = $('pad-mon-badge');
    card.classList.remove('live', 'black', 'frozen');
    mon.classList.remove('live', 'black', 'frozen');
    if (st.frozen && !st.black) {
      card.classList.add('frozen');
      mon.classList.add('frozen');
      $('now-badge').textContent = '已冻结';
      $('now-badge').style.color = '#fbbf24';
      monBadge.textContent = '主控预览 · 大屏已冻结';
      monBadge.style.color = '#fbbf24';
    } else if (st.black) {
      card.classList.add('black');
      mon.classList.add('black');
      $('now-badge').textContent = '黑屏中';
      $('now-badge').style.color = '#f87171';
      monBadge.textContent = '● 黑屏中';
      monBadge.style.color = '#f87171';
    } else if (st.emergency) {
      card.classList.add('frozen');
      mon.classList.add('frozen');
      $('now-badge').textContent = '应急背景';
      $('now-badge').style.color = '#fbbf24';
      monBadge.textContent = '● 应急背景中';
      monBadge.style.color = '#fbbf24';
    } else {
      card.classList.add('live');
      mon.classList.add('live');
      $('now-badge').textContent = 'ON AIR';
      $('now-badge').style.color = '#4ade80';
      monBadge.textContent = '● ON AIR';
      monBadge.style.color = '#4ade80';
    }

    // 刷新 Pad 右侧 16:9 实时监看画面（双缓冲预加载防闪烁）
    const monSig = JSON.stringify([!!st.black, st.now?.thumbKey || '', st.now?.kind || '', st.now?.title || '', st.now?.detail || '']);
    if (monSig !== lastMonSig) {
      lastMonSig = monSig;
      const body = $('pad-mon-body');
      const seq = ++monImgSeq;
      if (st.black) {
        body.innerHTML = '<span style="color:#666;font-size:13px">大屏黑屏中</span>';
      } else if (st.now?.thumbKey) {
        const nextUrl = thumbUrl(st.now.thumbKey);
        const fb = st.now?.title || st.now?.name || '';
        const pre = new Image();
        pre.alt = '';
        pre.dataset.fb = fb;
        pre.decoding = 'async';
        pre.onload = () => {
          if (seq !== monImgSeq) return;
          body.replaceChildren(pre);
        };
        pre.onerror = () => {
          if (seq !== monImgSeq) return;
          const d = document.createElement('div');
          d.className = 'pad-mon-text';
          d.textContent = fb;
          body.replaceChildren(d);
        };
        pre.src = nextUrl;
      } else if (st.now?.kind === 'lyricshow' || st.now?.kind === 'bible' || st.now?.kind === 'blank') {
        body.innerHTML = `<div class="pad-mon-text">${esc(st.now?.detail || st.now?.title || '')}</div>`;
      } else {
        body.innerHTML = `<div class="pad-mon-text">${esc(st.now?.title || st.now?.name || '毅步到位 待机')}</div>`;
      }
    }

    $('now-step').textContent = st.now?.step ? `${st.moduleLabel} · ${st.now.step}` : (st.moduleLabel || '当前输出');
    $('now-title').textContent = st.now?.name || st.now?.title || '（待机中）';
    $('now-detail').textContent = st.now?.detail || '';

    const hud = st.hud || {};
    const hudStatus = $('hud-status');
    const hudRemain = $('hud-remain');
    const hudNext = $('hud-next');
    if (hudStatus) {
      hudStatus.classList.remove('is-frozen', 'is-black');
      if (st.frozen) {
        hudStatus.textContent = '已冻结';
        hudStatus.classList.add('is-frozen');
      } else if (st.black) {
        hudStatus.textContent = '黑屏中';
        hudStatus.classList.add('is-black');
      } else if (st.now?.playing) {
        hudStatus.textContent = '播放中';
      } else {
        hudStatus.textContent = '就绪';
      }
    }
    if (hudRemain) {
      const remain = hud.remainSec ?? st.now?.remainSec;
      const sec = remain != null && Number.isFinite(remain) ? Math.max(0, Math.floor(remain)) : null;
      hudRemain.classList.toggle('is-urgent', sec != null && sec <= 30);
      if (sec == null) hudRemain.textContent = '--:--';
      else {
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        hudRemain.textContent = `${m}:${String(s).padStart(2, '0')}`;
      }
    }
    if (hudNext) {
      const n = st.next;
      hudNext.textContent = n
        ? `${n.missing ? '缺失 · ' : ''}#${n.index || hud.nextIndex || ''} ${n.name || hud.nextName || ''}`.trim()
        : (hud.nextName || '—');
    }

    const nxt = st.next;
    $('next-card').classList.toggle('hidden', !nxt);
    if (nxt) {
      $('next-name').textContent = `${nxt.missing ? '缺失 · ' : ''}#${nxt.index || ''} ${nxt.name || ''}${nxt.note ? ' · ' + nxt.note : ''}`;
    }

    const playing = !!st.now?.playing;
    $('play-ico').textContent = (st.module === 'audio' || st.module === 'video') && playing ? '⏸' : '▶';
    $('play-txt').textContent = (st.module === 'audio' || st.module === 'video')
      ? (playing ? '暂停' : '播放')
      : (st.module === 'lyrics' || st.module === 'ppt' || st.module === 'pdf' ? '下一页 / 句' : '播放当前');

    const mb = $('media-box');
    if (st.media) {
      mb.classList.remove('hidden');
      const dur = Math.max(0, Math.floor(st.media.duration || 0));
      const pos = Math.max(0, Math.floor(st.media.pos || 0));
      if (!draggingSeek) {
        seekEl.max = String(dur || 100);
        seekEl.value = String(Math.min(pos, dur || 100));
        $('seek-val').textContent = dur ? `${fmtSec(pos)}/${fmtSec(dur)}` : fmtSec(pos);
      }
      const volPct = Math.round((st.media.volume ?? 1) * 100);
      if (!draggingVol) {
        volEl.value = String(volPct);
        $('vol-val').textContent = volPct + '%';
      }
    } else {
      mb.classList.add('hidden');
    }

    const notes = st.pad?.notes || [];
    const notesSig = JSON.stringify(notes);
    if (notesSig !== lastNotesSig) {
      lastNotesSig = notesSig;
      $('notes-list').innerHTML = notes.length
        ? notes.map((n) => `<div class="note-item" style="border-left-color:${esc(n.color || '#ffe08a')}">${esc(n.text)}</div>`).join('')
        : '<div style="font-size:12px;color:var(--muted);padding:4px 0">暂无备忘，可在下方直接添加并同步到电脑</div>';
    }

    renderList();
    renderPrompter(st);
  }

  let reconnTimer = 0;
  let reconnAttempt = 0;
  let lastRxAt = 0;
  function connect(code: string) {
    clearTimeout(reconnTimer);
    if (ws && ws.readyState < 2) ws.close();
    $('err').textContent = '';
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/ws?code=${encodeURIComponent(code)}`);
    synced = false;
    resetFrame();
    pendingFrame = null;
    lastMonSig = '';
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      clearTimeout(reconnTimer);
      reconnAttempt = 0;
      lastRxAt = Date.now();
      persistSavedCode(code);
      $('gate-wrap').classList.add('hidden');
      $('app').classList.remove('hidden');
      $('dot').classList.add('on');
      $('conn-banner').classList.add('hidden');
      $('pr-conn')?.classList.add('hidden');
      applyPrompterUI();
      void syncWakeLock();
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      lastRxAt = Date.now();
      try {
        const msg: Frame | {type: 'pong'} | {type: 'hello'; clientId: number} | (State & {type?: never}) = JSON.parse(ev.data);
        if (msg.type === 'pong') return;
        if (msg.type === 'preview') { displayFrame(msg); return; }
        if (msg.type === 'hello') { clientId = msg.clientId; lastFeedback = 0; return; }
        renderAll(msg);
      } catch { /* ignore */ }
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      synced = false;
      resetFrame();
      $('pad-mon-body').textContent = '等待主控画面';
      $('shared-cue').classList.add('hidden');
      $('pg-transition').classList.add('hidden');
      $('peer-label').textContent = '等待重连';
      $('peer-time').textContent = '';
      $('dot').classList.remove('on');
      if (ev.code === 4001 || ev.code === 4003) {
        persistSavedCode('');
        $('app').classList.add('hidden');
        $('gate-wrap').classList.remove('hidden');
        $('conn-banner').classList.add('hidden');
        $('err').textContent = ev.reason || '配对码错误或连接被拒，请重试';
        applyPrompterUI();
        void syncWakeLock();
      } else if (!$('app').classList.contains('hidden')) {
        $('show-pill').textContent = '重连中…';
        $('conn-banner').classList.remove('hidden');
        $('pr-conn')?.classList.remove('hidden');
        if (state) renderPrompter(state);
        clearTimeout(reconnTimer);
        const delay = [1500, 2000, 3000, 5000][Math.min(reconnAttempt++, 3)];
        reconnTimer = setTimeout(() => { if (savedCode) connect(savedCode); }, delay);
      }
    };
  }

  $('pr-reconnect')?.addEventListener('click', () => {
    if (savedCode) {
      reconnAttempt = 0;
      showToast('正在尝试重新连接…');
      connect(savedCode);
    }
  });

  $('btn-reconnect').addEventListener('click', () => {
    if (savedCode) {
      reconnAttempt = 0;
      showToast('正在尝试重新连接…');
      connect(savedCode);
    }
  });

  $('btn-join').addEventListener('click', () => {
    const c = ($('code').value || '').trim();
    if (!/^\d{6}$/.test(c)) {
      $('err').textContent = '请输入 6 位数字配对码';
      return;
    }
    reconnAttempt = 0;
    connect(c);
  });
  $('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-join').click(); });

  // 每 5s 发心跳；超过 14s 未收到任何回包（含 pong）判定 Wi-Fi 半开假死并立刻重连
  setInterval(() => {
    if (!ws || ws.readyState !== 1) return;
    if (lastRxAt && Date.now() - lastRxAt > 14000) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    try { ws.send('{"type":"ping"}'); } catch {
      try { ws.close(); } catch { /* ignore */ }
    }
  }, 5000);

  if (/^\d{6}$/.test(savedCode)) {
    $('code').value = savedCode;
    connect(savedCode);
  }
})();
