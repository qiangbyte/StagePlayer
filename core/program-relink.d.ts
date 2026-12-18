import type { LibrarySong } from './lyrics-show.js';
import type { StoredEvent, StoredItem, SongBackground } from './program-store.js';
interface FileRef {
  id: StoredItem['id'] | null;
  field: 'bgImage' | 'bg' | 'path';
  label: string;
  type?: StoredItem['type'];
  page?: number;
  pages?: number;
  mode?: 'image' | 'video';
  songId?: string;
  source?: string;
  previous?: SongBackground;
}
export function showFileRefs(event: StoredEvent, songs?: LibrarySong[]): Map<string, FileRef[]>;
export interface Match {from: string; to: string; links: FileRef[]; reason?: string}
export function programLyricBg(item: StoredItem, song?: LibrarySong): SongBackground | undefined;
export function resolveShowChanges(event: StoredEvent, matches: Match[], undo: boolean, songs: LibrarySong[]): {
  obj: {id?: StoredItem['id']; [key: string]: unknown}; field: FileRef['field']; value: string | SongBackground | undefined
}[];
