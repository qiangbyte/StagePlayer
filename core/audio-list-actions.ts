import type { CardHost } from './audio-list-ui.js';
interface Actions {
  onContextMenuItems(path: string): Parameters<typeof showCtxMenu>[1];
  onReorder: import('./list-drag.js').DragOptions['onReorder'];
  onRename(path: string): void;
  onNote(path: string): void;
  onDelete(path: string): void;
  onLoop(path: string): void;
  onVocal(path: string): void;
  onCardActivate(path: string): void;
}
// 音频卡片列表：高亮刷新与交互（右键 / 拖拽 / 单击），行为由宿主回调注入。
import { showCtxMenu } from './ctx-menu.js';
import { bindCardDrag } from './list-drag.js';

/** 只改高亮/状态，不重建整表（起播零卡顿关键） */
export function paintAudioSongActive(host: CardHost & {folderTitle: string | (() => string); isPlayed?: (path: string) => boolean; stopped: boolean}) {
  const {
    $, currentPath, selectedSongPath, playing, cardVolLabel, getItemLoopMode, loopBtnMeta,
    getItemVocalCancel, vocalBtnMeta, folderTitle, visibleAudioItems, isPlayed,
  } = host;

  const list = $('audio-song-list') || $('audio-list');
  if (!list) return;
  list.querySelectorAll<HTMLElement>('.audio-card, .song-row, .file-item').forEach((row) => {
    const path = row.dataset.path;
    if (!path) return;
    const on = path === currentPath;
    const sel = path === selectedSongPath || on;
    const isPlaying = on && playing;
    const kb = path === selectedSongPath && !on;
    row.classList.toggle('active', sel);
    row.classList.toggle('keyboard-selected', kb);
    row.classList.toggle('current', on);
    row.classList.toggle('playing', isPlaying);
    const played = (!on || host.stopped) && !!isPlayed?.(path);
    row.classList.toggle('is-played', played);
    let playedBadge = row.querySelector<HTMLElement>('.media-played-badge');
    if (played && !playedBadge) {
      playedBadge = document.createElement('span');
      playedBadge.className = 'media-played-badge';
      playedBadge.textContent = '已播';
      (row.querySelector('.audio-card-foot') || row).appendChild(playedBadge);
    } else if (!played && playedBadge) {
      playedBadge.remove();
    }
    const volInfo = cardVolLabel(path);
    row.classList.toggle('has-vol-preset', volInfo.preset);
    const stateBadge = row.querySelector<HTMLElement>('.audio-card-paused-badge, .audio-card-playing-badge');
    if (stateBadge) stateBadge.remove();
    const volEl = row.querySelector<HTMLElement>('.audio-card-vol');
    if (volEl) {
      if (volEl.textContent !== volInfo.text) volEl.textContent = volInfo.text;
      if (volEl.title !== volInfo.title) volEl.title = volInfo.title;
      volEl.classList.toggle('is-preset', volInfo.preset);
    }
    const loopBtn = row.querySelector<HTMLElement>('[data-act="loop"]');
    if (loopBtn) {
      const mode = getItemLoopMode(path);
      const m = loopBtnMeta(mode);
      if (loopBtn.textContent !== m.icon) loopBtn.textContent = m.icon;
      if (loopBtn.title !== m.title) loopBtn.title = m.title;
      loopBtn.classList.toggle('is-one', mode === 'one');
      loopBtn.classList.toggle('is-stop', mode === 'stop');
      loopBtn.classList.toggle('is-next', mode === 'next');
      row.classList.toggle('loop-one', mode === 'one');
      row.classList.toggle('loop-stop', mode === 'stop');
    }
    const vocalBtn = row.querySelector<HTMLElement>('[data-act="vocal"]');
    if (vocalBtn) {
      const vocalOn = getItemVocalCancel(path);
      const m = vocalBtnMeta(vocalOn);
      if (vocalBtn.textContent !== m.icon) vocalBtn.textContent = m.icon;
      if (vocalBtn.title !== m.title) vocalBtn.title = m.title;
      vocalBtn.classList.toggle('is-on', vocalOn);
      row.classList.toggle('vocal-on', vocalOn);
    }
  });
  const title = $('audio-folder-title');
  const folder = typeof folderTitle === 'function' ? folderTitle() : folderTitle;
  if (title && title.textContent !== folder) title.textContent = folder;
  const count = $('audio-card-count');
  const n = `[${visibleAudioItems().length}]`;
  if (count && count.textContent !== n) count.textContent = n;
}

export function bindAudioListInteractions(list: HTMLElement | null, host: Actions) {
  if (!list) return;

  const {
    onContextMenuItems, onReorder, onRename, onNote, onDelete, onLoop, onVocal, onCardActivate,
  } = host;

  list.addEventListener('contextmenu', (e) => {
    const item = (e.target as Element).closest<HTMLElement>('.audio-card, .song-row, .file-item');
    if (!item?.dataset.path) return;
    const path = item.dataset.path;
    const menuItems = onContextMenuItems(path);
    if (menuItems?.length) showCtxMenu(e, menuItems);
  });

  const audioDragCtl = bindCardDrag(list, {
    cardSelector: '.audio-card',
    onReorder,
  });

  let lastCardClick = { path: null as string | null, at: 0 };
  list.addEventListener('click', (e) => {
    if (audioDragCtl.consumeClickIfDragged()) return;
    const item = (e.target as Element).closest<HTMLElement>('.audio-card, .song-row, .file-item');
    if (!item?.dataset.path) return;
    const path = item.dataset.path;

    if ((e.target as Element).closest<HTMLElement>('[data-act="rename"]')) {
      onRename(path);
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('[data-act="note"]')) {
      onNote(path);
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('[data-act="del"]')) {
      onDelete(path);
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('[data-act="loop"]')) {
      onLoop(path);
      (e.target as Element).closest<HTMLElement>('[data-act="loop"]')?.blur?.();
      return;
    }
    if ((e.target as Element).closest<HTMLElement>('[data-act="vocal"]')) {
      onVocal(path);
      (e.target as Element).closest<HTMLElement>('[data-act="vocal"]')?.blur?.();
      return;
    }

    const now = Date.now();
    if (path === lastCardClick.path && now - lastCardClick.at < 400) return;
    lastCardClick = { path, at: now };
    onCardActivate(path);
  });
}
