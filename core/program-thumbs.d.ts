import type {Host} from './program.js';
export function bindThumbsHost(host: Pick<Host, 'TYPE_META' | 'curEvent' | 'syncCueCountdowns' | 'syncItemRemain' | 'viewMode'>): void;
export function cancelThumbs(): void;
export function fillItemThumbs(): void;
