// 首屏前先套上上次选的主题，避免从深色闪到浅色（正式逻辑在 js/theme.js）
try {
  var t: unknown = JSON.parse(localStorage.getItem('sp.ui.theme') || 'null');
  var a: unknown = JSON.parse(localStorage.getItem('sp.ui.accent') || 'null');
  var r = document.documentElement;
  if (t === 'auto') t = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  if (t && t !== 'dark') r.setAttribute('data-theme', String(t));
  if (a && a !== 'blue') r.setAttribute('data-accent', String(a));
  if (JSON.parse(localStorage.getItem('sp.ui.lowSpec') || 'false')) r.setAttribute('data-low-spec', '1');
} catch (e) {}
