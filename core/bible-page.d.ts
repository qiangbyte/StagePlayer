import type { Picture } from './stage.js';
export function renderBibleInto(stage: HTMLElement, payload: Picture<'bible'>): HTMLElement;
export function updateBibleDom(wrap: HTMLElement, payload: Picture<'bible'>): boolean;
export function bibleToOutputPayload(item: import('./program-store.js').ProgramItem): Picture<'bible'>;
export const DEFAULT_BIBLE_THEME: string;
export function buildBibleItems(options: {sn: number; chapter: number; from: number; to: number; theme: string; fontPercent: number}): Promise<import('./program-store.js').ProgramItem[]>;
export function mountBiblePreview(el: HTMLElement, item: import('./program-store.js').ProgramItem): void;
