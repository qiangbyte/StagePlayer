// 功能模块按需开关：不同教会 / 场地可自由隐藏用不到的模块与按钮（仅隐藏界面，绝不删除任何已有数据）

import { lsGet, lsSet, toast } from './util.js';
import { getActiveModule } from './main.js';

const LS_KEY = 'sp.ui.features';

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

const LITE_ENABLED = new Set([
  'mod_lyrics',
  'mod_audio',
  'mod_ppt',
  'feat_bible',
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

function applyAll() {
  const root = document.documentElement;
  for (const k of ALL_KEYS) {
    root.toggleAttribute(`data-hide-${k}`, !state[k]);
  }
  // 三个工具模块全部隐藏时，自动隐藏导航轨分隔线
  const allToolsHidden = !state.mod_spl && !state.mod_talk && !state.mod_transcribe;
  root.toggleAttribute('data-hide-tools-sep', allToolsHidden);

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

  document.getElementById('feat-preset-lite')?.addEventListener('click', () => {
    for (const k of ALL_KEYS) state[k] = LITE_ENABLED.has(k);
    saveState();
    applyAll();
    toast('已切换为「精简敬拜模式」（仅保留节目单、歌词、音频、PPT、圣经；随时可重新勾选）', 4000);
  });

  document.getElementById('feat-preset-all')?.addEventListener('click', () => {
    for (const k of ALL_KEYS) state[k] = true;
    saveState();
    applyAll();
    toast('已开启全部专业演播功能', 2500);
  });
}
