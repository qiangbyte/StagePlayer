import type {Host} from './program.js';
import type {ProgramItem as Item} from './program-store.js';
export function bindTickHost(host: Pick<Host, 'curEvent' | 'getActiveItemId' | 'save'>): void;
export function walkStart(item: Item): void;
export function syncItemRemain(): void;
export function syncWalkTimes(): void;
export function clearWalkTimes(): void;
