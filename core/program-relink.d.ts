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
