import type {Host} from './program.js';
export function applyProgramFilter(): void;
export function clearProgramFilter(): void;
export function bindProgramSearch(host: Pick<Host, 'curEvent' | 'types' | 'selecting'> & {syncSelectionUi(): void; reveal(row: HTMLElement): void}): void;
