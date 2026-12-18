export const cardTools: string;
import type {ProgramItem as Item} from './program-store.js';
export function openCardActions(anchor: HTMLElement, item: Item, index: number, total: number, run: (op: string) => void): void;
export function showCardFeedback(row: HTMLElement | null, cls: string): void;
