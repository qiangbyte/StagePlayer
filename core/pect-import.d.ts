import type { SongDraft } from './lyrics-show.js';
export function readPect(path: string): Promise<{name: string; songs: SongDraft[]}>;
