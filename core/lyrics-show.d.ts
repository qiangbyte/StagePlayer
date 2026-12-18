import type { SongBackground } from './program-store.js';
export interface SongDraft {
  title: string;
  text: string;
  bg?: SongBackground;
  source?: string;
}
export interface LibrarySong extends SongDraft {
  id: string;
  origBg?: SongBackground;
}
export function addLyricSongs(list: SongDraft[]): LibrarySong[];
export function getLibrarySongsSnapshot(): LibrarySong[];
