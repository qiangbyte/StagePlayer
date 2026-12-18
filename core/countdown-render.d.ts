import type { Picture } from './stage.js';
export function stopCountdownEffect(stage: HTMLElement | null): void;
export function updateCountdownInPlace(stage: HTMLElement, payload: Picture<'countdown'>): boolean;
export function renderCountdownInto(stage: HTMLElement, payload: Picture<'countdown'>): void;
