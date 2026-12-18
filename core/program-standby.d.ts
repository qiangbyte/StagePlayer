import type {Host} from './program.js';
import type {ProgramItem as Item} from './program-store.js';
export function initStandby(host: Pick<Host, 'curEvent' | 'activate' | 'types' | 'reveal'>): void;
export function sharedStandby(): {version: number; id: string | number; name: string; owner: string; missing: boolean};
export function standbyOnClick(): boolean;
export function previewProgram(id: Item['id']): void;
export function cancelStandby(): void;
export function syncStandby(scroll?: boolean): void;
