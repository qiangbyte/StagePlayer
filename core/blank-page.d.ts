import type { Picture } from './stage.js';
export function renderBlankInto(stage: HTMLElement, payload: Picture<'blank'>): HTMLElement | null;
export function blankToOutputPayload(item: import('./program-store.js').ProgramItem): Picture<'blank'>;
type Blank = import('./program-store.js').ProgramItem;
export function createBlankItem(partial?: Partial<Blank>): Blank;
export function buildSongBlankSet(options: Partial<Blank> & {lyrics: string}): Blank[];
export function mountBlankPreview(el: HTMLElement, item: Blank): void;
