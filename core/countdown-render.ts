interface Wrapper extends HTMLElement { _cdPayload?: Countdown }
type Countdown = import('./stage.js').Picture<'countdown'>;
interface Stage extends HTMLElement { _cdTimer?: number | null; _cdRaf?: number | null }
// 聚会倒计时全屏渲染器（大屏输出 / 右侧预览 / 弹窗小预览 共用）

import { convertFileSrc } from './util.js';

export const COUNTDOWN_THEMES = [
  {
    id: 'wave-night',
    name: '流光夜幕',
    bg: 'radial-gradient(ellipse 85% 60% at 50% 96%, rgba(28,92,196,.34) 0%, rgba(10,16,36,.42) 44%, #000000 78%)',
    titleColor: '#ffffff',
    digitColor: '#ffffff',
    subColor: 'rgba(226,232,240,.78)',
    swatch: 'linear-gradient(155deg, #02040a 35%, #1652c8 72%, #f59e0b 100%)',
    defaultAnim: 'waves',
    waveColors: [
      ['#1a5bff', '#38d6ff', '#ffffff', '#ffaa22', '#ff7a18'],
      ['#0e3ec9', '#25b8ff', '#e0f4ff', '#ffc44d', '#ff8c24'],
    ],
    particleColor: 'rgba(120,200,255,0.85)',
  },
  {
    id: 'holy-gold',
    name: '圣洁金辉',
    bg: 'radial-gradient(ellipse 80% 68% at 50% 88%, rgba(212,155,58,.30) 0%, rgba(44,27,12,.52) 48%, #070503 88%)',
    titleColor: '#fff8e7',
    digitColor: '#f6d88b',
    subColor: 'rgba(245,222,170,.78)',
    swatch: 'linear-gradient(155deg, #0b0704 28%, #7c5218 70%, #f5cf72 100%)',
    defaultAnim: 'particles',
    waveColors: [
      ['#8a5210', '#d99a36', '#fff2c2', '#f0b24a', '#a85f14'],
      ['#6b3c0a', '#c98628', '#ffe8a3', '#e59d30', '#8c4b10'],
    ],
    particleColor: 'rgba(248,212,124,0.88)',
  },
  {
    id: 'starry-blue',
    name: '静谧星空',
    bg: 'radial-gradient(ellipse 90% 80% at 50% 22%, #102450 0%, #070e24 54%, #02050d 100%)',
    titleColor: '#f0f6ff',
    digitColor: '#e2f0ff',
    subColor: 'rgba(186,214,250,.78)',
    swatch: 'linear-gradient(155deg, #030714 25%, #13306b 68%, #4da3ff 100%)',
    defaultAnim: 'aurora',
    waveColors: [
      ['#1c4ed8', '#38bdf8', '#e0f2fe', '#818cf8', '#3b82f6'],
      ['#1e3a8a', '#22d3ee', '#bae6fd', '#6366f1', '#2563eb'],
    ],
    particleColor: 'rgba(180,220,255,0.85)',
  },
  {
    id: 'forest-mist',
    name: '晨雾森绿',
    bg: 'radial-gradient(ellipse 85% 72% at 50% 88%, rgba(30,152,126,.30) 0%, rgba(10,38,38,.56) 50%, #040a0a 90%)',
    titleColor: '#eefcf7',
    digitColor: '#d2fae9',
    subColor: 'rgba(178,236,216,.78)',
    swatch: 'linear-gradient(155deg, #040c0b 28%, #0f5c4d 70%, #34d399 100%)',
    defaultAnim: 'aurora',
    waveColors: [
      ['#0d9488', '#34d399', '#d1fae5', '#5eead4', '#0f766e'],
      ['#115e59', '#2dd4bf', '#ccfbf1', '#6ee7b7', '#0d9488'],
    ],
    particleColor: 'rgba(130,240,205,0.82)',
  },
  {
    id: 'pure-black',
    name: '极简深黑',
    bg: '#000000',
    titleColor: '#ffffff',
    digitColor: '#ffffff',
    subColor: 'rgba(200,205,215,.72)',
    swatch: 'linear-gradient(155deg, #000000 50%, #24262e 100%)',
    defaultAnim: 'none',
    waveColors: [
      ['#3b82f6', '#93c5fd', '#ffffff', '#fbbf24', '#f59e0b'],
      ['#2563eb', '#60a5fa', '#e5e7eb', '#f59e0b', '#d97706'],
    ],
    particleColor: 'rgba(220,228,240,0.75)',
  },
];

export const COUNTDOWN_DIGIT_STYLES = [
  { id: 'clean', name: '纯净经典' },
  { id: 'flip-card', name: '翻页卡片' },
  { id: 'neon-glow', name: '霓虹流光' },
  { id: 'ring-badge', name: '极简金框' },
  { id: 'outline-bold', name: '镂空大气' },
];

export const COUNTDOWN_FONTS = [
  {
    id: 'serif',
    name: '经典宋体（端庄）',
    titleFont: "'Noto Serif SC', 'Source Han Serif SC', 'Songti SC', 'SimSun', 'Microsoft YaHei', serif",
    digitFont: "'Segoe UI', 'PingFang SC', 'Microsoft YaHei', ui-sans-serif, system-ui, sans-serif",
  },
  {
    id: 'sans',
    name: '现代黑体（清晰）',
    titleFont: "'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', sans-serif",
    digitFont: "'Microsoft YaHei', 'Segoe UI', 'PingFang SC', sans-serif",
  },
  {
    id: 'kaiti',
    name: '楷体书法（温润）',
    titleFont: "'KaiTi', 'STKaiti', 'BiauKai', 'SimSun', serif",
    digitFont: "'Georgia', 'KaiTi', 'Times New Roman', serif",
  },
  {
    id: 'fangsong',
    name: '仿宋雅致（典雅）',
    titleFont: "'FangSong', 'STFangsong', 'SimSun', serif",
    digitFont: "'Georgia', 'FangSong', 'Times New Roman', serif",
  },
  {
    id: 'mono-tech',
    name: '演播等宽（报时）',
    titleFont: "'Microsoft YaHei', 'PingFang SC', sans-serif",
    digitFont: "ui-monospace, 'Cascadia Mono', 'Consolas', 'Courier New', monospace",
  },
  {
    id: 'impact-stage',
    name: '粗黑大字（醒目）',
    titleFont: "'SimHei', 'Microsoft YaHei', 'Heiti SC', sans-serif",
    digitFont: "'Arial Black', 'Impact', 'SimHei', 'Microsoft YaHei', sans-serif",
  },
];

export function getCountdownFont(id: string | undefined) {
  return COUNTDOWN_FONTS.find((f) => f.id === id) || COUNTDOWN_FONTS[0];
}

export function getCountdownTheme(id: string | undefined) {
  return COUNTDOWN_THEMES.find((t) => t.id === id) || COUNTDOWN_THEMES[0];
}

export function fmtCountdownClock(sec: number) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function computeCountdownRemain(payload: Countdown) {
  if (!payload) return 0;
  if (payload.running && Number(payload.endAt) > 0) {
    return Math.max(0, Math.ceil((Number(payload.endAt) - Date.now()) / 1000));
  }
  return Math.max(0, Math.floor(Number(payload.remainSec) || 0));
}

export function stopCountdownEffect(stage: Stage | null) {
  if (!stage) return;
  if (stage._cdTimer) {
    clearInterval(stage._cdTimer);
    stage._cdTimer = null;
  }
  if (stage._cdRaf) {
    cancelAnimationFrame(stage._cdRaf);
    stage._cdRaf = null;
  }
}

function makeParticles(count = 36) {
  const arr = [];
  for (let i = 0; i < count; i++) {
    arr.push({
      x: Math.random(),
      y: Math.random(),
      r: 0.9 + Math.random() * 2.4,
      vx: (Math.random() - 0.5) * 0.012,
      vy: -(0.008 + Math.random() * 0.022),
      alpha: 0.25 + Math.random() * 0.65,
      phase: Math.random() * Math.PI * 2,
    });
  }
  return arr;
}

function startCanvasAnim(stage: Stage, canvas: HTMLCanvasElement | null, animKind: string | undefined, theme: ReturnType<typeof getCountdownTheme>) {
  if (!canvas) return;
  const lowSpec = document.documentElement.hasAttribute('data-low-spec');
  const effAnim = lowSpec ? 'none' : (animKind || theme.defaultAnim || 'waves');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  if (effAnim === 'none') {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }

  const particles = effAnim === 'particles' || effAnim === 'aurora' ? makeParticles(effAnim === 'aurora' ? 42 : 38) : [];
  let lastT = performance.now();
  let tSec = 0;

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, Math.min(1280, Math.round(rect.width || 640)));
    const h = Math.max(135, Math.min(720, Math.round(rect.height || 360)));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  };
  resize();

  const drawWaves = (w: number, h: number, t: number) => {
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const palettes = theme.waveColors || COUNTDOWN_THEMES[0].waveColors;
    const baseY = h * 0.87;
    const ribbonCount = 5;

    for (let r = 0; r < ribbonCount; r++) {
      const pal = palettes[r % palettes.length];
      const grad = ctx.createLinearGradient(0, baseY, w, baseY);
      grad.addColorStop(0.0, pal[0]);
      grad.addColorStop(0.28, pal[1]);
      grad.addColorStop(0.52, pal[2]);
      grad.addColorStop(0.76, pal[3]);
      grad.addColorStop(1.0, pal[4]);

      const phase = t * (0.55 + r * 0.14) + r * 1.15;
      const amp = h * (0.045 + r * 0.011);
      const yOffset = (r - 2) * (h * 0.014);

      // 柔和外发光层
      ctx.beginPath();
      const steps = 48;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const x = u * w;
        const env = Math.sin(u * Math.PI);
        const y = baseY + yOffset
          + Math.sin(u * 4.4 + phase) * amp * (0.45 + 0.55 * env)
          + Math.cos(u * 2.3 - phase * 0.72 + r) * amp * 0.45;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = grad;
      ctx.lineWidth = Math.max(4, h * (0.018 + (r === 2 ? 0.008 : 0)));
      ctx.globalAlpha = r === 2 ? 0.34 : 0.22;
      ctx.filter = `blur(${Math.max(4, Math.round(h * 0.018))}px)`;
      ctx.stroke();

      // 锐利高亮芯线
      ctx.filter = 'none';
      ctx.lineWidth = Math.max(1.2, h * (r === 2 ? 0.0065 : 0.0038));
      ctx.globalAlpha = r === 2 ? 0.92 : 0.62;
      ctx.stroke();
    }
    ctx.restore();
  };

  const drawParticles = (w: number, h: number, t: number, dt: number) => {
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const p of particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.y < -0.05) { p.y = 1.05; p.x = Math.random(); }
      if (p.x < -0.05) p.x = 1.05;
      if (p.x > 1.05) p.x = -0.05;
      const tw = 0.55 + 0.45 * Math.sin(t * 1.8 + p.phase);
      const rad = p.r * Math.max(1, h / 320);
      const px = p.x * w;
      const py = p.y * h;
      const g = ctx.createRadialGradient(px, py, 0, px, py, rad * 4.2);
      g.addColorStop(0, theme.particleColor || 'rgba(248,212,124,0.88)');
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = p.alpha * tw;
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, rad * 4.2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  };

  const drawAurora = (w: number, h: number, t: number, dt: number) => {
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const pal = (theme.waveColors && theme.waveColors[0]) || COUNTDOWN_THEMES[2].waveColors[0];
    // 柔光极光云带
    for (let b = 0; b < 3; b++) {
      const cx = w * (0.28 + b * 0.22 + Math.sin(t * 0.35 + b * 2.1) * 0.08);
      const cy = h * (0.78 + Math.cos(t * 0.42 + b * 1.7) * 0.08);
      const rx = w * (0.34 + b * 0.06);
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rx);
      g.addColorStop(0, pal[(b * 2) % pal.length]);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = 0.20 + 0.06 * Math.sin(t * 0.9 + b);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, rx, 0, Math.PI * 2);
      ctx.fill();
    }
    // 星点轻闪
    for (const p of particles) {
      p.y += p.vy * dt * 0.2;
      if (p.y < -0.02) p.y = 1.02;
      const tw = 0.25 + 0.75 * Math.abs(Math.sin(t * 1.2 + p.phase));
      ctx.globalAlpha = p.alpha * tw * 0.7;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h * 0.75, Math.max(0.8, p.r * 0.55 * (h / 420)), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  };

  let frameSkip = 0;
  const loop = (now: number) => {
    if (!canvas.isConnected) {
      stage._cdRaf = null;
      return;
    }
    const dt = Math.min(0.08, Math.max(0.004, (now - lastT) / 1000));
    lastT = now;
    tSec += dt;
    // 每 2 帧画一次 (~30fps)，既丝滑又不占投影/编码器 GPU
    frameSkip = (frameSkip + 1) % 2;
    if (frameSkip === 0) {
      resize();
      const w = canvas.width;
      const h = canvas.height;
      if (effAnim === 'waves') drawWaves(w, h, tSec);
      else if (effAnim === 'particles') drawParticles(w, h, tSec, dt * 2);
      else if (effAnim === 'aurora') drawAurora(w, h, tSec, dt * 2);
    }
    stage._cdRaf = requestAnimationFrame(loop);
  };

  // 先画首帧，避免刚切屏空白
  if (effAnim === 'waves') drawWaves(canvas.width, canvas.height, 0);
  else if (effAnim === 'particles') drawParticles(canvas.width, canvas.height, 0, 0.016);
  else if (effAnim === 'aurora') drawAurora(canvas.width, canvas.height, 0, 0.016);

  stage._cdRaf = requestAnimationFrame(loop);
}

function renderDigitsContent(digitsEl: HTMLElement, txt: string, digitStyle: string | undefined) {
  if (!digitsEl) return;
  if (digitStyle === 'flip-card') {
    const parts = String(txt || '00:00').split(':');
    digitsEl.innerHTML = parts
      .map((p) => `<span class="out-cd-seg">${p}</span>`)
      .join('<span class="out-cd-colon">:</span>');
  } else {
    digitsEl.textContent = txt;
  }
}

function applyThemeAndContent(wrap: HTMLElement, payload: Countdown) {
  const theme = getCountdownTheme(payload.theme);
  const font = getCountdownFont(payload.fontFamily);
  const digitStyle = COUNTDOWN_DIGIT_STYLES.some((s) => s.id === payload.digitStyle)
    ? payload.digitStyle
    : 'clean';

  wrap.dataset.themeId = theme.id;
  wrap.dataset.bgAnim = payload.bgAnim || theme.defaultAnim || 'waves';
  wrap.dataset.digitAnim = payload.digitAnim || 'pulse';
  wrap.dataset.digitStyle = digitStyle;
  wrap.dataset.fontFamily = font.id;

  wrap.classList.remove('style-clean', 'style-flip-card', 'style-neon-glow', 'style-ring-badge', 'style-outline-bold');
  wrap.classList.add(`style-${digitStyle}`);

  wrap.style.setProperty('--cd-title-color', theme.titleColor);
  wrap.style.setProperty('--cd-digit-color', theme.digitColor);
  wrap.style.setProperty('--cd-sub-color', theme.subColor);
  wrap.style.setProperty('--cd-title-font', font.titleFont);
  wrap.style.setProperty('--cd-digit-font', font.digitFont);

  const bgUrl = payload.bgImage
    ? (String(payload.bgImage).startsWith('http') || String(payload.bgImage).startsWith('asset:') || String(payload.bgImage).startsWith('data:')
      ? payload.bgImage
      : convertFileSrc(payload.bgImage))
    : '';
  if (bgUrl) {
    const safe = String(bgUrl).replace(/\\/g, '/').replace(/"/g, '%22');
    wrap.classList.add('has-bgimg');
    wrap.style.background = '';
    wrap.style.backgroundImage = `linear-gradient(rgba(4,6,12,.52), rgba(4,6,12,.68)), url("${safe}")`;
    wrap.style.backgroundSize = 'cover';
    wrap.style.backgroundPosition = 'center';
  } else {
    wrap.classList.remove('has-bgimg');
    wrap.style.backgroundImage = '';
    wrap.style.background = theme.bg;
  }

  const titleEl = wrap.querySelector<HTMLElement>('.out-cd-title');
  const subEl = wrap.querySelector<HTMLElement>('.out-cd-sub');
  const endEl = wrap.querySelector<HTMLElement>('.out-cd-end');
  if (titleEl) titleEl.textContent = payload.title || '请将手机关闭或调至振动 安静默祷，离开始还有';
  if (subEl) {
    const sub = String(payload.subtitle || '').trim();
    subEl.textContent = sub;
    subEl.classList.toggle('hidden', !sub);
  }
  if (endEl) {
    endEl.textContent = String(payload.endText || '').trim();
  }
  return theme;
}

export function renderCountdownInto(stage: Stage, payload: Countdown) {
  stopCountdownEffect(stage);
  const wrap: Wrapper = document.createElement('div');
  wrap.className = 'out-cd';
  wrap.innerHTML = `
    <canvas class="out-cd-canvas" aria-hidden="true"></canvas>
    <div class="out-cd-inner">
      <div class="out-cd-title"></div>
      <div class="out-cd-digits">00:00</div>
      <div class="out-cd-end hidden"></div>
      <div class="out-cd-sub hidden"></div>
    </div>`;

  const theme = applyThemeAndContent(wrap, payload);
  stage.appendChild(wrap);

  wrap._cdPayload = { ...payload };
  const digitsEl = wrap.querySelector<HTMLElement>('.out-cd-digits')!;
  const endEl = wrap.querySelector<HTMLElement>('.out-cd-end');
  let lastText = '';

  const tick = () => {
    const p = wrap._cdPayload || payload;
    const remain = computeCountdownRemain(p);
    const txt = fmtCountdownClock(remain);
    const finished = remain <= 0;
    const urgent = !finished && remain <= 60 && !!p.running;
    wrap.classList.toggle('is-urgent', urgent);
    wrap.classList.toggle('is-finished', finished);

    if (txt !== lastText) {
      lastText = txt;
      renderDigitsContent(digitsEl, txt, wrap.dataset.digitStyle || 'clean');
      const dAnim = wrap.dataset.digitAnim || 'pulse';
      if (dAnim !== 'none' && !document.documentElement.hasAttribute('data-low-spec')) {
        digitsEl.classList.remove('tick-pulse', 'tick-flip');
        void digitsEl.offsetWidth;
        digitsEl.classList.add(dAnim === 'flip' ? 'tick-flip' : 'tick-pulse');
      }
    }
    const endTxt = String(p.endText || '').trim();
    if (endEl) {
      endEl.textContent = endTxt;
      endEl.classList.toggle('hidden', !(finished && endTxt));
    }
  };

  tick();
  stage._cdTimer = setInterval(() => {
    if (!wrap.isConnected) {
      stopCountdownEffect(stage);
      return;
    }
    tick();
  }, 200);

  const canvas = wrap.querySelector<HTMLCanvasElement>('.out-cd-canvas');
  startCanvasAnim(stage, canvas, payload.bgAnim || theme.defaultAnim, theme);
}

/** 同为倒计时页时就地更新（改文案/换主题/调时长不闪黑） */
export function updateCountdownInPlace(stage: Stage, payload: Countdown) {
  const wrap = stage?.querySelector<Wrapper>('.out-cd');
  if (!wrap) return false;
  const prevAnim = wrap.dataset.bgAnim;
  const prevTheme = wrap.dataset.themeId;
  wrap._cdPayload = { ...payload };
  const theme = applyThemeAndContent(wrap, payload);
  const nextAnim = payload.bgAnim || theme.defaultAnim || 'waves';
  if (prevAnim !== nextAnim || prevTheme !== theme.id) {
    if (stage._cdRaf) {
      cancelAnimationFrame(stage._cdRaf);
      stage._cdRaf = null;
    }
    const canvas = wrap.querySelector<HTMLCanvasElement>('.out-cd-canvas');
    startCanvasAnim(stage, canvas, nextAnim, theme);
  }
  // 立即刷新一次数字
  const digitsEl = wrap.querySelector<HTMLElement>('.out-cd-digits')!;
  const endEl = wrap.querySelector<HTMLElement>('.out-cd-end');
  const remain = computeCountdownRemain(payload);
  if (digitsEl) renderDigitsContent(digitsEl, fmtCountdownClock(remain), wrap.dataset.digitStyle || 'clean');
  const finished = remain <= 0;
  wrap.classList.toggle('is-urgent', !finished && remain <= 60 && !!payload.running);
  wrap.classList.toggle('is-finished', finished);
  if (endEl) {
    const endTxt = String(payload.endText || '').trim();
    endEl.textContent = endTxt;
    endEl.classList.toggle('hidden', !(finished && endTxt));
  }
  return true;
}
