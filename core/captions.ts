// 实时字幕投屏：讲话记录的听写文字实时推到输出窗口覆盖层（大字号、底部对齐）。
// 独立持久监听 sp-dictation —— talk-notes 自己的监听空闲 120 秒会卸载，不能依赖它。
// 输出窗口冻结时主控跳过推送：冻结的语义是「大屏保持不动」。

import { emit, listen, lsGet, lsSet, toast } from './util.js';
import { isOutputFrozen } from './output-main.js';

const LS_ON = 'sp.captions.on';
/** 大屏只保留最近几行落句，往上滚出视线 */
const MAX_LINES = 6;

let on = false;
let finalLines: string[] = [];
let partial = '';
let talkActive = false; // 听写会话进行中（start/stop 事件驱动）

function payload() {
  return { on, lines: finalLines, partial, recording: talkActive };
}

function push() {
  if (!on || isOutputFrozen()) return;
  emit('output:captions', payload()).catch(() => {});
}

function setOn(v: boolean) {
  on = !!v;
  lsSet(LS_ON, on);
  if (!on) {
    finalLines = [];
    partial = '';
  }
  emit('output:captions', payload()).catch(() => {});
  paintToggle();
  if (on && !talkActive) {
    toast('字幕投屏已开启：点「开始识别」后，文字会实时上大屏', 5000);
  }
}

function paintToggle() {
  const btn = document.getElementById('btn-captions');
  if (!btn) return;
  btn.classList.toggle('is-on', on);
  btn.textContent = on ? '字幕投屏中' : '字幕上大屏';
}

export function initCaptions() {
  on = lsGet(LS_ON, false) === true;
  paintToggle();

  listen('sp-dictation', (e) => {
    const p = e?.payload || e;
    if (!p || !p.kind) return;
    if (p.kind === 'partial') {
      partial = String(p.text || '');
      push();
    } else if (p.kind === 'final') {
      const t = String(p.text || '').trim();
      if (t) finalLines.push(t);
      if (finalLines.length > MAX_LINES) finalLines = finalLines.slice(-MAX_LINES);
      partial = '';
      push();
    } else if (p.kind === 'start') {
      talkActive = true;
      push();
    } else if (p.kind === 'stop') {
      talkActive = false;
      // unexpected = 会话中断即将自动续接：不清屏，接着收下一轮
      if (p.message === 'unexpected') return;
      finalLines = [];
      partial = '';
      push();
    }
  }).catch(() => {});

  document.getElementById('btn-captions')?.addEventListener('click', () => setOn(!on));

  // 解冻输出或新开/重开输出窗口时同步字幕状态（含冻结期间关闭或更新的字幕）
  const resync = () => {
    if (isOutputFrozen()) return;
    emit('output:captions', payload()).catch(() => {});
  };
  document.addEventListener('sp:output-unfrozen', resync);
  listen('output:ready', resync).catch(() => {});
}
