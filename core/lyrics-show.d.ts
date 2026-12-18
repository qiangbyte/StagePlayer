import type { ProgramItem, SongBackground } from './program-store.js';
export interface SongDraft {
  title: string;
  text: string;
  bg?: SongBackground;
  source?: string;
}
export interface LibrarySong extends SongDraft {
  id: string;
  lyricist?: string; singer?: string; category?: string; hymnal?: string; updatedAt?: number;
  layout?: {pageLines: number; subtitle: boolean} | null;
  score?: {kind: string; path: string | null; url?: string} | null;
  cues?: unknown[];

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
export function getLyricsRemoteState(): {
  songId: string; title: string; bg?: string; active: number;
  songs: {id: string; title: string}[];
  sections: {index: number; label: string; type: string; start: number}[];
  lines: {index: number; text: string; secLabel: string; active: boolean}[];
};
export function lyricsJumpLine(index: number): void;
export function lyricsJumpSection(index: number): void;
export function lyricsStep(delta: number): void;
export function lyricsSelectSong(id: string): void;
export function getCurrentLyricSong(): LibrarySong | null;
export function readingStyle(percent?: number): NonNullable<import('./render.js').LyricShow['style']> & {scale: number};
export function insertBibleLyricPages(options: {title: string; text: string; pagesOnly: string; project: boolean}): {
  song: LibrarySong; mode: 'insert' | 'new'; fromLine: number;
};
