// 手机远程控制的主控侧：接收 remote.rs 转发的演出动作（remote:cmd），
// 并把「正在放什么」状态回推给手机（黑屏 / 当前节目条 / 输出内容细节）。
// 状态推送以事件驱动为主（output:set / 走台变更），500ms 轮询只兜底音频进度。

import { emit, invoke, listen, toast } from './util.js';
import { toggleBlack, clearOutput, getCurrentOutput } from './output-main.js';
import { getAudioSnapshot, toggleAudio, audioStep, getAudioNeighbors } from './audio.js';
import { toggleVideo, videoStep, getVideoNeighbors } from './video.js';
import {
  programStep, programGo, programActiveType, programNowInfo, programNeighbors,
} from './program.js';

const $ = (id) => document.getElementById(id);
let lastState = '';

const MODULE_LABEL = {
  audio: '音乐',
  video: '视频',
  program: '节目单',
};

function currentModule() {
  return document.querySelector('.tab.active')?.dataset.module || '';
}

function fmtPos(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function buildState() {
  const cur = getCurrentOutput();
  const snap = getAudioSnapshot();
  const now = programNowInfo();
  const mod = currentModule();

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
  } else if (kind === 'video') {
    title = cur?.title || cur?.name || (cur?.path ? String(cur.path).split(/[/\\]/).pop() : '') || '';
    detail = title ? '视频输出' : '';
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

  // 按当前主控模块给「刚才 / 下一条」，防误切
  let prev = null;
  let next = null;
  let nowName = now?.name || title || '';
  let step = now ? `${now.index}/${now.total}` : '';
  if (mod === 'audio') {
    const nb = getAudioNeighbors();
    prev = nb.prev;
    next = nb.next;
    if (nb.now?.name) nowName = nb.now.name;
    if (nb.now?.index) step = `${nb.now.index}`;
  } else if (mod === 'video') {
    const nb = getVideoNeighbors();
    prev = nb.prev;
    next = nb.next;
    if (nb.now?.name) nowName = nb.now.name;
    if (nb.now?.index) step = `${nb.now.index}`;
  } else {
    const nb = programNeighbors();
    prev = nb.prev;
    next = nb.next;
  }

  return {
    black: cur?.kind === 'black',
    outKind: kind,
    module: mod,
    moduleLabel: MODULE_LABEL[mod] || mod,
    programType: programActiveType() || '',
    now: {
      name: nowName,
      step,
      show: now?.show || MODULE_LABEL[mod] || '',
      kind,
      title,
      detail,
      playing: !!snap.playing || (kind === 'video' && cur?.autoplay !== false),
    },
    prev,
    next,
  };
}

function pushState() {
  const state = buildState();
  const encoded = JSON.stringify(state);
  if (encoded === lastState) return;
  lastState = encoded;
  // 直接 emit 对象：Rust 侧 payload() 拿到的就是 JSON 对象文本，手机 parse 即得对象
  emit('sp-remote-state', state).catch(() => {});
}

function switchToModule(m) {
  if (!MODULE_LABEL[m]) return;
  document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: m }));
  toast(`已切换到${MODULE_LABEL[m]}`, 1800);
  lastState = '';
  pushState();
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
    const mod = currentModule();
    switch (name) {
      case 'toggleBlack': toggleBlack(); break;
      case 'clearOutput': clearOutput(); break;
      case 'switchModule':
        switchToModule(e?.payload?.module);
        return;
      case 'prev':
        if (mod === 'audio') audioStep(-1);
        else if (mod === 'video') videoStep(-1);
        else programStep(-1);
        break;
      case 'next':
        if (mod === 'audio') audioStep(1);
        else if (mod === 'video') videoStep(1);
        else programStep(1);
        break;
      case 'play':
        if (mod === 'audio') toggleAudio();
        else if (mod === 'video') toggleVideo();
        else programGo();
        break;
      default: return;
    }
    pushState();
  }).catch(() => {});
  // 事件驱动：任何输出推送（换行/换页/换内容）与节目单/模块变化都立即回推手机
  listen('output:set', () => pushState()).catch(() => {});
  listen('sp:program-changed', () => pushState()).catch(() => {});
  document.addEventListener('sp:module-change', () => {
    lastState = '';
    pushState();
  });
  // 兜底：音频进度走秒等不触发 output:set 的变化，500ms 一拍
  setInterval(pushState, 500);
  // 手机连上时立刻推当前状态
  listen('sp-remote-status', (e) => {
    if (e?.payload?.clientConnected) {
      lastState = '';
      pushState();
    }
  }).catch(() => {});
  initRemotePanel();
}
