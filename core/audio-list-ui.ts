import {mediaCaption} from './util.js';
import type { Track, Cue } from './audio-types.js';
interface ButtonMeta {icon: string; title: string; cls: string}
export interface CardHost {
  $(id: string): HTMLElement | null;
  visibleAudioItems(): Track[];
  currentPath: string | null;
  selectedSongPath: string | null;
  playing: boolean;
  cardVolLabel(path: string): {preset: boolean; title: string; text: string};
  getItemLoopMode(path: string): string;
  loopBtnMeta(mode: string): ButtonMeta;
  getItemVocalCancel(path: string): boolean;
  vocalBtnMeta(on: boolean): ButtonMeta;
}
interface ListHost extends CardHost {
  refreshAudioDirs(): void;
  setItemCache(cache: Map<string, Track | null> | null): void;
  esc(text: string): string;
  durationOf(path: string): number;
  fmtHms(sec: number): string;
  cardLabel(item: Track): string;
  getItemCue(path: string): Cue;
  cueBadgeText(cue: Cue): string;
  resolveItemNote(path: string): string;
  paintMissing(): void;
  scheduleDurProbe(paths: string[]): void;
  checkMissing(paths: string[]): void;
}
// 音频卡片列表渲染：只负责 DOM，数据和动作由宿主注入。
export function renderAudioList(host: ListHost) {
  const { $, refreshAudioDirs, visibleAudioItems, currentPath, selectedSongPath, playing,
    setItemCache, esc, durationOf, fmtHms, cardLabel, getItemLoopMode, loopBtnMeta, getItemVocalCancel,
    vocalBtnMeta, getItemCue, cueBadgeText, resolveItemNote, cardVolLabel, paintMissing,
    scheduleDurProbe, checkMissing } = host;

  refreshAudioDirs();
  const list = $('audio-song-list') || $('audio-list');
  if (!list) return;
  const items = visibleAudioItems();
  const count = $('audio-card-count');
  if (count) count.textContent = `[${items.length}]`;
  if (!items.length) {
    list.innerHTML = `<div class="empty-tip library-start">
      <svg class="ui-icon" aria-hidden="true"><use href="#ic-audio"/></svg>
      <strong>暂无音频</strong><p>拖入音频文件，或切换左侧目录</p>
      <button type="button" class="mini-btn primary" id="audio-empty-import">导入音频</button>
    </div>`;
    list.querySelector('#audio-empty-import')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('sp:import-audio'));
    });
    return;
  }
  setItemCache(new Map());
  try {
  list.innerHTML = items.map((it) => {
    const on = it.path === currentPath;
    const sel = it.path === selectedSongPath || on;
    const keyboardSel = it.path === selectedSongPath && !on;
    const dur = durationOf(it.path);
    const label = cardLabel(it);
    const mode = getItemLoopMode(it.path);
    const lm = loopBtnMeta(mode);
    const vocalOn = getItemVocalCancel(it.path);
    const vm = vocalBtnMeta(vocalOn);
    const cue = getItemCue(it.path);
    const badge = cueBadgeText(cue);
    const note = resolveItemNote(it.path);
    const volInfo = cardVolLabel(it.path);
    const tipBits = [
      label, badge, note,
      vocalOn ? '仅伴奏' : '',
      mode === 'stop' ? '播完即停' : mode === 'one' ? '单曲循环' : '',
    ].filter(Boolean).join(' · ');
    const loopCls = mode === 'one' ? 'loop-one' : mode === 'stop' ? 'loop-stop' : '';
    const metaBadges = [
      vocalOn ? '<span class="audio-card-chip">仅伴奏</span>' : '',
      mode === 'stop' ? '<span class="audio-card-chip is-stop">播完即停</span>' : '',
    ].filter(Boolean).join('');
    return `
    <div class="audio-card ${sel ? 'active' : ''} ${keyboardSel ? 'keyboard-selected' : ''} ${on ? 'current' : ''} ${on && playing ? 'playing' : ''} ${loopCls} ${vocalOn ? 'vocal-on' : ''} ${volInfo.preset ? 'has-vol-preset' : ''}" data-path="${esc(it.path)}" title="${esc(tipBits)}">
      <div class="audio-card-body">
        <div class="audio-card-top">
          <span class="audio-card-vol ${volInfo.preset ? 'is-preset' : ''}" title="${esc(volInfo.title)}">${esc(volInfo.text)}</span>
          <div class="audio-card-actions">
            <button type="button" class="audio-card-rename" data-act="rename" title="重命名显示名">✎</button>
            <button type="button" class="audio-card-note-btn" data-act="note" title="编辑备注">📝</button>
            <button type="button" class="audio-card-vocal ${vm.cls}" data-act="vocal" title="${esc(vm.title)}">${vm.icon}</button>
            <button type="button" class="audio-card-go ${lm.cls}" data-act="loop" title="${esc(lm.title)}">${lm.icon}</button>
          </div>
        </div>
        <div class="audio-card-name">${esc(mediaCaption(label))}</div>
        ${note ? `<div class="audio-card-note" title="${esc(note)}">${esc(note)}</div>` : ''}
        ${badge ? `<div class="audio-card-cue">${esc(badge)}</div>` : ''}
        ${metaBadges ? `<div class="audio-card-chips">${metaBadges}</div>` : ''}
      </div>
      <div class="audio-card-foot">
        <span class="audio-card-dur mono">${fmtHms(dur)}</span>
        <button type="button" class="card-del" data-act="del" title="从列表移除（不删除电脑上的文件）">✕</button>
      </div>
    </div>`;
  }).join('');
  } finally {
    setItemCache(null);
  }
  paintMissing();
  scheduleDurProbe(items.map((it) => it.path));
  checkMissing(items.map((it) => it.path));
}
