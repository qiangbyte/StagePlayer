// 功能模块按需开关：不同教会 / 场地可自由隐藏用不到的模块与按钮（仅隐藏界面，绝不删除任何已有数据）

import { lsGet, lsSet, toast } from './util.js';
import { getActiveModule } from './workspace.js';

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

/** 礼拜日模式：节目单（常驻）+ 歌词 + 音频 + 视频 + 文稿 + 圣经 + 通知 + 聚会倒计时 + 直播绿幕 */
const SUNDAY_ENABLED = new Set([
  'mod_lyrics',
  'mod_audio',
  'mod_video',
  'mod_ppt',
  'mod_pdf', // 与文稿合并；开关状态与 mod_ppt 保持一致
  'feat_bible',
  'feat_notice',
  'feat_timers',
  'feat_livestream',
]);

/** 旧版礼拜日预设（缺视频）：用于一次性升级已开启的用户 */
const SUNDAY_ENABLED_LEGACY = new Set([
  'mod_lyrics',
  'mod_audio',
  'mod_ppt',
  'feat_bible',
  'feat_notice',
  'feat_timers',
  'feat_livestream',
]);

const FEAT_LABEL: Record<string,string> = {
  mod_lyrics: '歌词',
  mod_audio: '音频',
  mod_video: '视频',
  mod_ppt: 'PPT',
  mod_pdf: 'PDF',
  mod_spl: '声压',
  mod_talk: '讲话记录',
  mod_transcribe: '转写',
  feat_bible: '圣经',
  feat_notice: '通知',
  feat_timers: '聚会倒计时',
  feat_livestream: '直播绿幕',
  feat_karaoke: '消除人声',
};

function labelsOf(keys: string[]) {
  return [...keys].map((k) => FEAT_LABEL[k] || k).join(' / ');
}

let state: Record<string,boolean> = {};

function matchesPreset(keys: Set<string>) {
  return ALL_KEYS.every((k) => !!state[k] === keys.has(k));
}

function loadState() {
  const saved = lsGet(LS_KEY, null) as Record<string,boolean> | null;
  const out: Record<string,boolean> = {};
  for (const k of ALL_KEYS) {
    out[k] = saved && typeof saved === 'object' && typeof saved[k] === 'boolean' ? saved[k] : true;
  }
  state = out;
  // 已开旧礼拜日模式（缺视频；旧版 mod_pdf 可能与 ppt 不一致）→ 自动补上视频并落盘
  const isLegacySunday = ALL_KEYS.every((k) => {
    if (k === 'mod_video') return !state[k];
    if (k === 'mod_pdf') return true; // 旧版不参与比对
    return !!state[k] === SUNDAY_ENABLED_LEGACY.has(k);
  });
  if (isLegacySunday) {
    state.mod_video = true;
    state.mod_pdf = !!state.mod_ppt;
    saveState();
  } else if (state.mod_ppt !== state.mod_pdf) {
    // 文稿合并：PPT / PDF 对外同一开关
    state.mod_pdf = state.mod_ppt;
    saveState();
  }
}

function saveState() {
  lsSet(LS_KEY, state);
}

export function isSundayMode() {
  return matchesPreset(SUNDAY_ENABLED);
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
  document.querySelectorAll<HTMLInputElement>('#feature-toggle-grid input[data-feat]').forEach((el) => {
    const k = el.dataset.feat!;
    if (k in state) el.checked = !!state[k];
  });

  const chip = document.getElementById('btn-sunday-mode');
  if (chip) {
    const on = isSundayMode();
    chip.classList.toggle('active', on);
    chip.classList.toggle('primary', on);
    chip.textContent = on ? '精简界面 · 开' : '精简界面';
    chip.title = on
      ? '当前为礼拜日精简界面（节目单/歌词/音频/视频/文稿/圣经/通知/倒计时/绿幕）。点击恢复全部功能'
      : '一键隐藏专业演播模块，只留敬拜常用功能';
  }
}

export function applySundayMode(on = true) {
  if (on) {
    for (const k of ALL_KEYS) state[k] = SUNDAY_ENABLED.has(k);
    state.mod_pdf = state.mod_ppt;
  } else {
    for (const k of ALL_KEYS) state[k] = true;
  }
  saveState();
  applyAll();
  const sundayVisible = [...SUNDAY_ENABLED].filter((k) => k !== 'mod_pdf');
  const sundayList = `节目单 / ${labelsOf(sundayVisible)}`;
  const hiddenList = labelsOf(ALL_KEYS.filter((k) => !SUNDAY_ENABLED.has(k)));
  toast(on
    ? `已切换「礼拜日模式」：${sundayList}（可随时再点或在设置恢复）`
    : `已恢复全部功能（含 ${hiddenList}）`, 4500);
}

function offerSundayOnce() {
  if (lsGet(LS_PROMPT, false)) return;
  // 已有自定义开关则不再打扰
  const saved = lsGet(LS_KEY, null) as Record<string,boolean> | null;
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
        日常敬拜建议只保留：<b>节目单、歌词、音频、视频、文稿、圣经、通知、聚会倒计时、直播绿幕</b>。<br>
        转写 / 声压 / 讲话记录等专业功能会先隐藏（数据不删），之后可在设置随时打开。
      </div>
      <div class="sp-modal-actions">
        <button type="button" class="btn" data-role="later">全部保留</button>
        <button type="button" class="btn primary" data-role="sunday">启用礼拜日模式</button>
      </div>
    </div>`;
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      done(false);
    }
  };
  const done = (sunday: boolean) => {
    document.removeEventListener('keydown', onKey, true);
    lsSet(LS_PROMPT, true);
    mask.remove();
    if (sunday) applySundayMode(true);
  };
  document.addEventListener('keydown', onKey, true);
  mask.querySelector<HTMLElement>('[data-role="later"]')?.addEventListener('click', () => done(false));
  mask.querySelector<HTMLElement>('[data-role="sunday"]')?.addEventListener('click', () => done(true));
  mask.addEventListener('click', (e) => { if (e.target === mask) done(false); });
  document.body.appendChild(mask);
}

export function initFeatures() {
  loadState();
  applyAll();

  document.getElementById('feature-toggle-grid')?.addEventListener('change', (e) => {
    const inp = (e.target as HTMLElement).closest<HTMLInputElement>('input[data-feat]');
    if (!inp) return;
    const k = inp.dataset.feat!;
    if (!(k in state)) return;
    state[k] = !!inp.checked;
    // 文稿开关统一：PPT 与 PDF 对外合并为一个模块
    if (k === 'mod_ppt') state.mod_pdf = state.mod_ppt;
    if (k === 'mod_pdf') state.mod_ppt = state.mod_pdf;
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
