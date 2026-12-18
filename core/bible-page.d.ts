import type { Picture } from './stage.js';
export function renderBibleInto(stage: HTMLElement, payload: Picture<'bible'>): HTMLElement;
export function updateBibleDom(wrap: HTMLElement, payload: Picture<'bible'>): boolean;
export function bibleToOutputPayload(item: import('./program-store.js').ProgramItem): Picture<'bible'>;
