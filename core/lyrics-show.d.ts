import type { ProgramItem, SongBackground } from './program-store.js';
export interface SongDraft {
  title: string;
  text: string;
  bg?: SongBackground;
  source?: string;
}
export interface LibrarySong extends SongDraft {
  id: string;
  fontScale?: number;
  coverScale?: number;
  order?: {sections: string[]; sequence: number[]} | null;
  origBg?: SongBackground;
}
export function addLyricSongs(list: SongDraft[]): LibrarySong[];
export function getLibrarySongsSnapshot(): LibrarySong[];
export function playLyricsItem(item: ProgramItem, seq: number): boolean;
export function expandLyricSongToProgramItems(song: LibrarySong, genId: () => string): ProgramItem[];
export function getLyricsLiveProgress(): {atEnd: boolean; remaining: number; mode: 'page' | 'line'} | null;
export function openScoreSearchForProgram(): Promise<void>;
export function checkProgramLyric(item: ProgramItem): string | undefined;
