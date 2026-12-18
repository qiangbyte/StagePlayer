import type {Host} from './program.js';
import type {ProgramEvent as Show, ProgramItem as Item} from './program-store.js';
export function bindCueHost(host: Pick<Host, 'activate' | 'curEvent' | 'renderItems' | 'save' | 'updateNowBar'>): void;
export function editItemCue(item: Item): Promise<void>;
export function syncCueCountdowns(): void;
export function tickCueAutoPlay(): Promise<void>;
export function nextCueSummary(event?: Show): {label: string; item: Item} | null;
export function stuckCueSummary(event?: Show): {label: string; item: Item} | null;
