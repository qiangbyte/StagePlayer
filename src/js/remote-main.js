// 手机远程控制的主控侧：接收 remote.rs 转发的演出动作（remote:cmd），
// 并把状态（黑屏 / 当前模块 / 输出内容类型）回推给手机。按键类指令走
// output:key 重放链（main.js），这里只管动作直调与状态回推。

import { emit, invoke, listen, toast } from './util.js';
import { toggleBlack, clearOutput, getCurrentOutput } from './output-main.js';
import { programStep, programGo, programActiveType } from './program.js';

const $ = (id) => document.getElementById(id);
let lastState = '';

function pushState() {
  const cur = getCurrentOutput();
  const state = JSON.stringify({
    black: cur?.kind === 'black',
    outKind: cur?.kind || '',
    module: document.querySelector('.tab.active')?.dataset.module || '',
    programType: programActiveType() || '',
  });
  if (state === lastState) return;
  lastState = state;
  // 字符串整体透传，remote.rs 原样转发给手机（控制页 JSON.parse 后用）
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
  // 轻量轮询兜底状态回推（1s，字符串比较去重；输出推送 / 走台都会体现在 current 上）
  setInterval(pushState, 1000);
  initRemotePanel();
}
