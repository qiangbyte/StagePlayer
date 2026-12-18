import type {LyricSheet} from './lyrics-show-render.js';
import type {LibrarySong} from './lyrics-show.js';
export function validOrder(song: LibrarySong, raw: LyricSheet): number[] | null;
export function songSheet(song: LibrarySong | import('./program-store.js').ProgramItem): LyricSheet;
