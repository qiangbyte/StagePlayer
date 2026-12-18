(function () {
  var badge = document.getElementById('sp-boot-badge');
  function setBadge(t: string, ok: boolean) {
    if (!badge) return;
    badge.textContent = t;
    badge.style.background = ok ? '#1d3a24' : '#3a2030';
    badge.style.borderColor = ok ? '#2f6b45' : '#8a4058';
    badge.style.color = ok ? '#c8ffd8' : '#ffd0e0';
  }
  window.__spBootMark = setBadge;
  window.addEventListener('error', function (e) {
    setBadge('脚本错误: ' + (e.message || e.error), false);
  });
  window.addEventListener('unhandledrejection', function (e) {
    const r: unknown = e.reason;
    setBadge('Promise 错误: ' + ((r && typeof r === 'object' && 'message' in r && r.message) || r), false);
  });

  function pad(n: number) { return String(n).padStart(2, '0'); }
  function fmt(sec: number) {
    sec = Math.max(0, Math.floor(sec || 0));
    return pad(Math.floor(sec / 3600)) + ':' + pad(Math.floor((sec % 3600) / 60)) + ':' + pad(sec % 60);
  }

  const swEl = document.getElementById('sw-display');
  const swStart = document.getElementById('sw-start');
  const swReset = document.getElementById('sw-reset');
  if (swStart && swEl && !swStart.dataset.fallbackBound) {
    swStart.dataset.fallbackBound = '1';
    var running = false, base = 0, t0 = 0, timer: number | undefined = undefined;
    window.__spTakeFallbackStopwatch = function () {
      clearInterval(timer);
      timer = undefined;
      var snap = { running: running, base: running ? (base + performance.now() - t0) : base };
      running = false;
      base = 0;
      return snap;
    };
    swStart.addEventListener('click', function (ev) {
      // 主模块就绪后由 timers.js 接管；这里只负责启动等待期的兜底
      if (window.__spMainReady) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (running) {
        base += performance.now() - t0;
        clearInterval(timer);
        timer = undefined;
        running = false;
        swStart.textContent = '开始';
        swStart.classList.remove('active');
      } else {
        t0 = performance.now();
        timer = setInterval(function () {
          if (window.__spMainReady) {
            clearInterval(timer);
            timer = undefined;
            return;
          }
          swEl.textContent = fmt((base + performance.now() - t0) / 1000);
        }, 100);
        running = true;
        swStart.textContent = '暂停';
        swStart.classList.add('active');
      }
    }, true);
    if (swReset) {
      swReset.addEventListener('click', function (ev) {
        if (window.__spMainReady) return;
        ev.preventDefault();
        ev.stopPropagation();
        clearInterval(timer);
        timer = undefined;
        running = false;
        base = 0;
        swStart.textContent = '开始';
        swStart.classList.remove('active');
        swEl.textContent = fmt(0);
      }, true);
    }
  }

  var imp = document.getElementById('btn-import');
  if (imp && !imp.dataset.fallbackBound) {
    imp.dataset.fallbackBound = '1';
    imp.addEventListener('click', function () {
      if (!window.__spMainReady) {
        setBadge('主脚本未就绪：导入暂不可用', false);
      }
    }, true);
  }

  setBadge('基础脚本已加载，等待主模块…', false);
  setTimeout(function () {
    if (!window.__spMainReady && badge && badge.textContent.indexOf('主模块') >= 0) {
      setBadge('主模块未加载（检查控制台 / 路径）', false);
    }
  }, 4000);
})();
