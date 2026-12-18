import type {Host} from './program.js';
import type {ProgramEvent as Show} from './program-store.js';
export function initProgramOutline(host: Pick<Host, 'curEvent' | 'active' | 'staged' | 'selecting' | 'reveal' | 'activate' | 'rememberBatch' | 'save' | 'remove' | 'transfer'>): void;
export function renderProgramOutline(event?: Show): void;
export function syncOutline(scroll?: boolean): void;
