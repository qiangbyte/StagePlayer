
// 人声消除导出（轻客户端）：
//  - 处理完全在 Rust 原生端（流式，不受 WebView 内存限制）
//  - 优先导出 AI 分离引擎的伴奏缓存（秒级）；否则用快速中置消除算法
//  - 进度通过 karaoke-progress 事件显示

import { getAudioSnapshot } from './audio.js';
import { invoke, listen, toast } from './util.js';

const $ = (id: string) => document.getElementById(id);

// ---------- 进度提示（单实例，不堆积） ----------
function setProg(text: string) {
  let box = document.getElementById('sp-toast-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'sp-toast-box';
    document.body.appendChild(box);
  }
  let el = document.getElementById('sp-progress');
  if (!el) {
    el = document.createElement('div');
    el.id = 'sp-progress';
    el.className = 'sp-toast';
    box.appendChild(el);
  }
  el.textContent = text;
}

function clearProg(delayMs = 0) {
  const el = document.getElementById('sp-progress');
  if (el) setTimeout(() => el.remove(), delayMs);
}

// ---------- 保存路径 ----------
// 必须走 Rust 命令：后端只允许写入经保存对话框确认过的路径
function pickSavePath(defName: string) {
  return invoke('pick_save_path', { defaultName: defName, extensions: ['wav'] });
}

// ---------- 主流程 ----------
let exporting = false;

async function doExport() {
  const snap = getAudioSnapshot();
  if (!snap.path) {
    toast('请先选择音频');
    return;
  }

  const savePath = await pickSavePath(`${snap.name || 'audio'}-伴奏.wav`);
  if (!savePath) return;

  // 1) 优先：AI 分离引擎的伴奏缓存（无损复制，秒级完成）
  try {
    const info = await invoke('stem_get_instrumental', { path: snap.path });
    if (info?.ready && info.instrumentalPath) {
      setProg('⏳ 正在导出 AI 分离伴奏...');
      await invoke('copy_file', { src: info.instrumentalPath, dst: savePath });
      clearProg(300);
      toast(`✅ 伴奏（AI 分离）已导出：${savePath}`, 8000);
      return;
    }
  } catch { /* stem 引擎不可用时走快速算法 */ }

  // 2) 快速中置消除（Rust 流式处理，长曲可取消）
  exporting = true;
  setProg('⏳ 正在消除人声... 0%（再点一次「伴奏导出」可取消）');
  try {
    await invoke('vocal_cancel_export', {
      path: snap.path,
      savePath,
      duration: snap.duration || 0,
    });
    clearProg(300);
    toast(`✅ 伴奏已导出：${savePath}`, 8000);
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (msg === '已取消') {
      clearProg();
      toast('已取消导出');
    } else {
      throw err;
    }
  } finally {
    exporting = false;
  }
}

export function initKaraoke() {
  $('audio-karaoke')?.addEventListener('click', () => {
    if (exporting) {
      invoke('karaoke_cancel').catch(() => {});
      return;
    }
    doExport().catch((err) => {
      clearProg();
      toast('导出失败：' + ((err as Error)?.message || err), 6000);
    });
  });

  // Rust 端处理进度
  listen('karaoke-progress', (e) => {
    const pct = e.payload;
    if (typeof pct === 'number') setProg(`⏳ 正在消除人声... ${pct}%`);
  });
}
