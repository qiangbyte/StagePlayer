import type { Hover } from './audio-types.js';
// 音频 · 波形双层绘制（从 audio.js 拆出）
// A 层（#audio-wave）画背景/网格/peaks/刻度；B 层只画进度遮罩/红线/悬停

let getState: () => {
  peaks: Float32Array | null; waveDur: number; pos: number; currentPath: string | null;
  waveHover: Hover | null; fmtCs(s: number): string;
} = () => ({
  peaks: null,
  waveDur: 0,
  pos: 0,
  currentPath: null,
  waveHover: null,
  fmtCs: (s) => String(s),
});

export function bindWaveUiHost(h: {getState: typeof getState}) {
  if (typeof h?.getState === 'function') getState = h.getState;
}

let waveBaseKey = '';
let wavePlayedCv: HTMLCanvasElement | null = null;

export function invalidateWaveBase() {
  waveBaseKey = '';
}

export function drawWave() {
  drawWaveBase();
  drawWaveOverlay();
}

function drawWaveBase() {
  const st = getState();
  const cv = document.getElementById('audio-wave') as HTMLCanvasElement | null;
  if (!cv || !cv.parentElement) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.parentElement.clientWidth;
  const H = cv.parentElement.clientHeight;
  if (W < 10 || H < 10) return;
  const peaks = st.peaks;
  const key = `${st.currentPath || ''}|${peaks ? peaks.length : 0}|${W}x${H}|${dpr}`;
  if (key === waveBaseKey) return;
  waveBaseKey = key;
  if (cv.width !== Math.floor(W * dpr) || cv.height !== Math.floor(H * dpr)) {
    cv.width = Math.floor(W * dpr);
    cv.height = Math.floor(H * dpr);
  }
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#050507';
  g.fillRect(0, 0, W, H);

  const rulerH = 20;
  const waveH = H - rulerH;
  const mid = waveH / 2;

  g.strokeStyle = '#0e120e';
  g.lineWidth = 1;
  for (let x = 0; x < W; x += 48) {
    g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, waveH); g.stroke();
  }
  g.beginPath(); g.moveTo(0, mid + 0.5); g.lineTo(W, mid + 0.5); g.stroke();

  const meta = document.getElementById('audio-meta') as HTMLAudioElement | null;
  const dur = st.waveDur || (meta?.duration || 0);

  if (peaks && peaks.length) {
    const n = peaks.length;
    wavePlayedCv = document.createElement('canvas');
    wavePlayedCv.width = Math.floor(W * dpr);
    wavePlayedCv.height = Math.floor(H * dpr);
    const pg = wavePlayedCv.getContext('2d')!;
    pg.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (let x = 0; x < W; x++) {
      const v = peaks[Math.floor((x / W) * n)] * (waveH / 2 - 4);
      g.fillStyle = '#82888f';
      g.fillRect(x, mid - v, 1, Math.max(1, v * 2));
      pg.fillStyle = '#3dd55f';
      pg.fillRect(x, mid - v, 1, Math.max(1, v * 2));
    }
  } else {
    g.fillStyle = '#445';
    g.font = '13px sans-serif';
    g.textAlign = 'center';
    g.fillText(st.currentPath ? '该格式无法显示波形，播放不受影响' : '单击列表即可播放', W / 2, mid);
  }

  if (dur) {
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const stepV = steps.find((s) => W / (dur / s) >= 48) || 900;
    g.fillStyle = '#556';
    g.font = '10px Consolas, monospace';
    g.textAlign = 'left';
    for (let t = 0; t <= dur; t += stepV) {
      const x = (t / dur) * W;
      g.fillRect(x, waveH, 1, 5);
      const m = Math.floor(t / 60), sec = Math.floor(t % 60);
      g.fillText(`${m}:${String(sec).padStart(2, '0')}`, x + 3, H - 6);
    }
  }
}

function drawWaveOverlay() {
  const st = getState();
  const cv = document.getElementById('audio-wave-overlay') as HTMLCanvasElement | null;
  if (!cv || !cv.parentElement) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.parentElement.clientWidth;
  const H = cv.parentElement.clientHeight;
  if (W < 10 || H < 10) return;
  if (cv.width !== Math.floor(W * dpr) || cv.height !== Math.floor(H * dpr)) {
    cv.width = Math.floor(W * dpr);
    cv.height = Math.floor(H * dpr);
  }
  const g = cv.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const meta = document.getElementById('audio-meta') as HTMLAudioElement | null;
  const dur = st.waveDur || (meta?.duration || 0);
  if (!dur) return;
  const rulerH = 20;
  const waveH = H - rulerH;
  const px = Math.min(W, (st.pos / dur) * W);

  g.fillStyle = 'rgba(255,64,64,.18)';
  g.fillRect(0, 0, px, waveH);
  if (wavePlayedCv && wavePlayedCv.width) {
    g.drawImage(wavePlayedCv, 0, 0, Math.max(1, px * dpr), waveH * dpr, 0, 0, Math.max(1, px), waveH);
  }
  g.fillStyle = '#ff4040';
  g.fillRect(px - 1, 0, 2, waveH);

  const waveHover = st.waveHover;
  if (waveHover && Number.isFinite(waveHover.t)) {
    const hx = Math.max(0, Math.min(W, waveHover.xCss));
    g.strokeStyle = 'rgba(120, 190, 255, 0.95)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(hx + 0.5, 0);
    g.lineTo(hx + 0.5, waveH);
    g.stroke();
    g.fillStyle = 'rgba(120, 190, 255, 0.22)';
    g.fillRect(hx - 1, 0, 3, waveH);
  }

  const tip = document.getElementById('audio-wave-tip');
  if (tip) {
    if (waveHover && dur && Number.isFinite(waveHover.t)) {
      tip.textContent = st.fmtCs(waveHover.t);
      tip.classList.remove('hidden');
      const left = Math.max(8, Math.min(W - 88, waveHover.xCss - 40));
      tip.style.left = `${left}px`;
      tip.style.top = '8px';
    } else {
      tip.classList.add('hidden');
    }
  }
}
