import type {ProgramItem, ProgramEvent} from './program-store.js';
import {expandLyricSongToProgramItems, getLibrarySongsSnapshot, saveServiceSongs, type LibrarySong} from './lyrics-show.js';
import {openStageSong} from './stage-song.js';
import {toast} from './util.js';

export function chooseProgramSong(event: ProgramEvent, index: number, caption: (item: ProgramItem) => string,
  current: () => ProgramEvent | undefined, insert: (items: ProgramItem[], at: number) => void) {
  const locked = () => document.body.classList.contains('live-locked');
  if (locked()) return toast('请先解除现场锁');
  const items = event.items.slice();
  const labels = items.map(item => {
    const page = item.type === 'pdf' || item.type === 'ppt' ? `第 ${(item.page ?? 0)+1} 页 · ` : '';
    return page + caption(item);
  });
  openStageSong(getLibrarySongsSnapshot(), (pick, save, selected, before) => {
    if (locked()) throw Error('请先解除现场锁');
    if (current() !== event || items.length !== event.items.length || items.some((it,i) => event.items[i] !== it)) {
      throw Error('节目单已变动，请重新选择插入位置');
    }
    const anchor = items[selected];
    if (items.length && !anchor) throw Error('请选择插入位置');
    const at = anchor ? selected + (before ? 0 : 1) : 0;
    const add = (song: LibrarySong) => {
      const pages = expandLyricSongToProgramItems(song, undefined, {servicePart:anchor?.servicePart});
      if (!pages.length) throw Error('没有可插入的歌词');
      if (!song.id) for (const page of pages) delete page.songId;
      insert(pages, at);
    };
    if (!pick.offline) {
      if (!getLibrarySongsSnapshot().includes(pick.draft)) throw Error('歌词库已更新，请重新选歌');
      add(pick.draft);
    } else if (save) {
      saveServiceSongs([pick.draft], ([song]) => add(song), '歌词库空间不足，可取消勾选后直接插入');
    } else {
      add({...pick.draft, id:''});
    }
  }, {labels,index});
}
