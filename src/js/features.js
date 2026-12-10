// 功能模块按需开关：不同教会 / 场地可自由隐藏用不到的模块与按钮（仅隐藏界面，绝不删除任何已有数据）

import { lsGet, lsSet, toast } from './util.js';
import { getActiveModule } from './main.js';

const LS_KEY = 'sp.ui.features';
const LS_PROMPT = 'sp.ui.features.sundayPrompted';

const ALL_KEYS = [
  'mod_lyrics',
  'mod_audio',
  'mod_video',
  'mod_ppt',
  'mod_pdf',
  'mod_spl',
  'mod_talk',
  'mod_transcribe',
  'feat_bible',
  'feat_notice',
  'feat_timers',
  'feat_livestream',
  'feat_karaoke',
];

/** 礼拜日模式：节目单（常驻）+ 歌词 + 音频 + PPT + 圣经 + 通知 + 聚会倒计时 + 直播绿幕 */
const SUNDAY_ENABLED = new Set([
  'mod_lyrics',
  'mod_audio',
  'mod_ppt',
  'feat_bible',
  'feat_notice',
  'feat_timers',
  'feat_livestream',
]);

let state = {};

function loadState() {
  const saved = lsGet(LS_KEY, null);
  const out = {};
  for (const k of ALL_KEYS) {
    out[k] = saved && typeof saved === 'object' && typeof saved[k] === 'boolean' ? saved[k] : true;
  }
  state = out;
}

function saveState() {
  lsSet(LS_KEY, state);
}

export function isSundayMode() {
  return ALL_KEYS.every((k) => !!state[k] === SUNDAY_ENABLED.has(k));
}

function applyAll() {
  const root = document.documentElement;
  for (const k of ALL_KEYS) {
    root.toggleAttribute(`data-hide-${k}`, !state[k]);
  }
  // 三个工具模块全部隐藏时，自动隐藏导航轨分隔线
  const allToolsHidden = !state.mod_spl && !state.mod_talk && !state.mod_transcribe;
  root.toggleAttribute('data-hide-tools-sep', allToolsHidden);
  root.toggleAttribute('data-sunday-mode', isSundayMode());

  // 若当前停留的模块刚被隐藏，自动切回常驻的「节目单」
  const curMod = getActiveModule?.();
  if (curMod && curMod !== 'program' && state[`mod_${curMod}`] === false) {
    document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'program' }));
  }

  // 同步设置页复选框状态
  document.querySelectorAll('#feature-toggle-grid input[data-feat]').forEach((el) => {
    const k = el.dataset.feat;
    if (k in state) el.checked = !!state[k];
  });

  const chip = document.getElementById('btn-sunday-mode');
  if (chip) {
    const on = isSundayMode();
    chip.classList.toggle('active', on);
    chip.classList.toggle('primary', on);
    chip.textContent = on ? '礼拜日模式 · 开' : '礼拜日模式';
    chip.title = on
      ? '当前为礼拜日精简界面（节目单/歌词/音频/PPT/圣经/通知/倒计时/绿幕）。点击恢复全部功能'
      : '一键隐藏专业演播模块，只留敬拜常用功能';
  }
}

export function applySundayMode(on = true) {
  if (on) {
    for (const k of ALL_KEYS) state[k] = SUNDAY_ENABLED.has(k);
  } else {
    for (const k of ALL_KEYS) state[k] = true;
  }
  saveState();
  applyAll();
  toast(on
    ? '已切换「礼拜日模式」：节目单 / 歌词 / 音频 / PPT / 圣经 / 直播绿幕（可随时在设置恢复）'
    : '已开启全部专业演播功能', 4000);
}

function offerSundayOnce() {
  if (lsGet(LS_PROMPT, false)) return;
  // 已有自定义开关则不再打扰
  const saved = lsGet(LS_KEY, null);
  if (saved && typeof saved === 'object') {
    lsSet(LS_PROMPT, true);
    return;
  }
  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.innerHTML = `
    <div class="sp-modal-card" style="width:min(440px,92vw)">
      <div class="sp-modal-title">要启用「礼拜日模式」吗？</div>
      <div class="pop-tip" style="margin:0 0 12px;line-height:1.55">
        日常敬拜建议只保留：<b>节目单、歌词、音频、PPT、圣经、直播绿幕</b>。<br>
        转写 / 声压 / 视频库等专业功能会先隐藏（数据不删），之后可在设置随时打开。
      </div>
      <div class="sp-modal-actions">
        <button type="button" class="btn" data-role="later">全部保留</button>
        <button type="button" class="btn primary" data-role="sunday">启用礼拜日模式</button>
      </div>
    </div>`;
  const done = (sunday) => {
    lsSet(LS_PROMPT, true);
    mask.remove();
    if (sunday) applySundayMode(true);
  };
  mask.querySelector('[data-role="later"]')?.addEventListener('click', () => done(false));
  mask.querySelector('[data-role="sunday"]')?.addEventListener('click', () => done(true));
  mask.addEventListener('click', (e) => { if (e.target === mask) done(false); });
  document.body.appendChild(mask);
}

export function initFeatures() {
  loadState();
  applyAll();

  document.getElementById('feature-toggle-grid')?.addEventListener('change', (e) => {
    const inp = e.target.closest('input[data-feat]');
    if (!inp) return;
    const k = inp.dataset.feat;
    if (!(k in state)) return;
    state[k] = !!inp.checked;
    saveState();
    applyAll();
  });

  document.getElementById('feat-preset-lite')?.addEventListener('click', () => applySundayMode(true));
  document.getElementById('feat-preset-all')?.addEventListener('click', () => applySundayMode(false));
  document.getElementById('btn-sunday-mode')?.addEventListener('click', () => {
    applySundayMode(!isSundayMode());
  });

  // 首次启动轻提示（延后，避免挡住主界面加载）
  setTimeout(() => {
    try { offerSundayOnce(); } catch { /* ignore */ }
  }, 1600);
}
