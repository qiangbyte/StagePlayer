import type { Picture } from './stage.js';
import type { RenderOptions } from './render.js';
export function updateLyricShowInPlace(stage: HTMLElement, payload: Picture<'lyricshow'>): boolean;
export function rebuildLyricShowKeepChroma(stage: HTMLElement, payload: Picture<'lyricshow'>): boolean;
export function renderLyricShowInto(stage: HTMLElement, payload: Picture<'lyricshow'>, opts?: RenderOptions): void;
