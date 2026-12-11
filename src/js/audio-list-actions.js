// 音频卡片列表：高亮刷新与交互（右键 / 拖拽 / 单击），行为由宿主回调注入。
import { showCtxMenu } from './ctx-menu.js';
import { bindCardDrag } from './list-drag.js';

/** 只改高亮/状态，不重建整表（起播零卡顿关键） */
export function paintAudioSongActive(host) {
  const {
    $, currentPath, selectedSongPath, playing, cardVolLabel, getItemLoopMode, loopBtnMeta,
    getItemVocalCancel, vocalBtnMeta, folderTitle, visibleAudioItems,
  } = host;

  const list = $('audio-song-list') || $('audio-list');
  if (!list) return;
  list.querySelectorAll('.audio-card, .song-row, .file-item').forEach((row) => {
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
    const volInfo = cardVolLabel(path);
    row.classList.toggle('has-vol-preset', volInfo.preset);
    let stateBadge = row.querySelector('.audio-card-paused-badge, .audio-card-playing-badge');
    if (on) {
      const cls = playing ? 'audio-card-playing-badge' : 'audio-card-paused-badge';
      const text = playing ? '播放中' : '已暂停';
      if (!stateBadge) {
        stateBadge = document.createElement('div');
        stateBadge.className = cls;
        stateBadge.textContent = text;
        const body = row.querySelector('.audio-card-body');
        const name = body?.querySelector('.audio-card-name');
        if (body && name) body.insertBefore(stateBadge, name);
        else body?.appendChild(stateBadge);
      } else if (!stateBadge.classList.contains(cls)) {
        stateBadge.className = cls;
        stateBadge.textContent = text;
      } else if (stateBadge.textContent !== text) {
        stateBadge.textContent = text;
      }
    } else if (stateBadge) {
      stateBadge.remove();
    }
    const volEl = row.querySelector('.audio-card-vol');
    if (volEl) {
      if (volEl.textContent !== volInfo.text) volEl.textContent = volInfo.text;
      if (volEl.title !== volInfo.title) volEl.title = volInfo.title;
      volEl.classList.toggle('is-preset', volInfo.preset);
    }
    const loopBtn = row.querySelector('[data-act="loop"]');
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
    const vocalBtn = row.querySelector('[data-act="vocal"]');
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

export function bindAudioListInteractions(list, host) {
  if (!list) return;

  const {
    onContextMenuItems, onReorder, onRename, onNote, onDelete, onLoop, onVocal, onCardActivate,
  } = host;

  list.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.audio-card, .song-row, .file-item');
    if (!item?.dataset.path) return;
    const path = item.dataset.path;
    const menuItems = onContextMenuItems(path);
    if (menuItems?.length) showCtxMenu(e, menuItems);
  });

  const audioDragCtl = bindCardDrag(list, {
    cardSelector: '.audio-card',
    onReorder,
  });

  let lastCardClick = { path: null, at: 0 };
  list.addEventListener('click', (e) => {
    if (audioDragCtl.consumeClickIfDragged()) return;
    const item = e.target.closest('.audio-card, .song-row, .file-item');
    if (!item?.dataset.path) return;
    const path = item.dataset.path;

    if (e.target.closest('[data-act="rename"]')) {
      onRename(path);
      return;
    }
    if (e.target.closest('[data-act="note"]')) {
      onNote(path);
      return;
    }
    if (e.target.closest('[data-act="del"]')) {
      onDelete(path);
      return;
    }
    if (e.target.closest('[data-act="loop"]')) {
      onLoop(path);
      e.target.closest('[data-act="loop"]')?.blur?.();
      return;
    }
    if (e.target.closest('[data-act="vocal"]')) {
      onVocal(path);
      e.target.closest('[data-act="vocal"]')?.blur?.();
      return;
    }

    const now = Date.now();
    if (path === lastCardClick.path && now - lastCardClick.at < 400) return;
    lastCardClick = { path, at: now };
    onCardActivate(path);
  });
}