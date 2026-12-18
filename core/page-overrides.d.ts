import type { PageOverlay } from './render.js';
export function mountTextOverlay(container: HTMLElement, overlay: PageOverlay): HTMLElement | null;
export type PageOverride = Partial<Omit<PageOverlay, 'text'>> & {
  pageText?: string;
  updatedAt?: number;
  [field: string]: unknown;
};
export function getAllOverrides(): Record<string, PageOverride>;
