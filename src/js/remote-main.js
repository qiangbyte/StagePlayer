// 手机远程控制的主控侧：接收 remote.rs 转发的演出动作（remote:cmd），
// 并把「正在放什么」状态回推给手机（黑屏 / 当前节目条 / 输出内容细节）。
// 状态推送以事件驱动为主（output:set / 走台变更），500ms 轮询只兜底音频进度。

import { emit, invoke, listen, toast } from './util.js';
import { toggleBlack, clearOutput, getCurrentOutput } from './output-main.js';
import { getAudioSnapshot } from './audio.js';
import { programStep, programGo, programActiveType, programNowInfo } from './program.js';

const $ = (id) => document.getElementById(id);
let lastState = '';

function fmtPos(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function buildState() {
  const cur = getCurrentOutput();
  const snap = getAudioSnapshot();
  const now = programNowInfo();

  let kind = cur?.kind || '';
  let title = '';
  let detail = '';
  if (kind === 'audio') {
    title = cur?.title || snap.name || '';
    if (cur?.mode === 'lyrics' && Array.isArray(cur.lines)) {
      detail = String(cur.lines[cur.active] || '').trim();
    }
    if (snap.path) {
      const dur = snap.duration > 0 ? ` / ${fmtPos(snap.duration)}` : '';
      detail = `${detail ? detail + '　' : ''}${fmtPos(snap.pos)}${dur}${snap.playing ? '' : ' · 已暂停'}`;
    }
  } else if (kind === 'lyricshow') {
    title = cur?.title || '';
    detail = String(Array.isArray(cur?.lines) ? cur.lines[cur.active] || '' : '').trim();
  } else if (kind === 'ppt' || kind === 'pdf') {
    title = cur?.name || cur?.title || '';
    if (Number.isInteger(cur?.index)) {
      detail = `第 ${cur.index + 1} / ${cur.total} 页`;
    }
  } else if (kind === 'bible' || kind === 'blank' || kind === 'lobby') {
    title = cur?.title || cur?.ref || '';
  }

  return {
    black: cur?.kind === 'black',
    outKind: kind,
    module: document.querySelector('.tab.active')?.dataset.module || '',
    programType: programActiveType() || '',
    now: {
      name: now?.name || title || '',
      step: now ? `${now.index}/${now.total}` : '',
      show: now?.show || '',
      kind,
      title,
      detail,
      playing: !!snap.playing,
    },
  };
}

function pushState() {
  const state = buildState();
  const encoded = JSON.stringify(state);
  if (encoded === lastState) return;
  lastState = encoded;
  // 直接 emit 对象：Rust 侧 payload() 拿到的就是 JSON 对象文本，手机 parse 即得对象
  // （之前 emit 字符串会被再包一层编码，手机 parse 出来是字符串、读不到任何字段）
  emit('sp-remote-state', state).catch(() => {});
}

/** 设置面板的远程块：启动 / 停止 / 地址与配对码展示 */
function initRemotePanel() {
  const btnToggle = $('btn-remote-toggle');
  if (!btnToggle) return;

  async function refresh() {
    const st = await invoke('remote_status').catch(() => null);
    const running = !!st?.running;
    btnToggle.textContent = running ? '停止远程控制' : '启动远程控制';
    btnToggle.classList.toggle('danger', running);
    $('remote-info')?.classList.toggle('hidden', !running);
    if (!running || !st) return;
    $('remote-addr').textContent = st.addr || '（启动中…）';
    $('remote-code').textContent = st.code || '';
    $('remote-qr').innerHTML = st.qrSvg || '';
    $('remote-client')?.classList.toggle('hidden', !st.clientConnected);
    if (!st.addr) setTimeout(refresh, 600); // 还没监听上：稍后再刷一次
  }

  btnToggle.addEventListener('click', async () => {
    const st = await invoke('remote_status').catch(() => null);
    if (st?.running) {
      await invoke('remote_stop').catch(() => {});
      toast('远程控制已停止');
    } else {
      const started = await invoke('remote_start').catch((err) => {
        toast('启动失败：' + (err?.message || err), 6000);
        return null;
      });
      if (started) toast('远程控制已启动：手机连同一 Wi-Fi，扫码或输入地址，再输配对码', 6000);
    }
    refresh();
  });

  $('btn-settings')?.addEventListener('click', () => setTimeout(refresh, 150));
  listen('sp-remote-status', () => refresh()).catch(() => {});
}

export function initRemote() {
  listen('remote:cmd', (e) => {
    const name = e?.payload?.name;
    switch (name) {
      case 'toggleBlack': toggleBlack(); break;
      case 'clearOutput': clearOutput(); break;
      case 'prev': programStep(-1); break;
      case 'next': programStep(1); break;
      case 'play': programGo(); break;
      default: return;
    }
    pushState();
  }).catch(() => {});
  // 事件驱动：任何输出推送（换行/换页/换内容）与节目单变化都立即回推手机
  listen('output:set', () => pushState()).catch(() => {});
  listen('sp:program-changed', () => pushState()).catch(() => {});
  // 兜底：音频进度走秒等不触发 output:set 的变化，500ms 一拍
  setInterval(pushState, 500);
  // 手机连上时立刻推当前状态：状态推送按「变化才发」去重，不补这一下手机要等下一次变化才有画面
  listen('sp-remote-status', (e) => {
    if (e?.payload?.clientConnected) {
      lastState = '';
      pushState();
    }
  }).catch(() => {});
  initRemotePanel();
}
