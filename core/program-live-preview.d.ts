import type {Host} from './program.js';
export function bindLivePreviewHost(host: Pick<Host, 'curEvent' | 'getActiveItemId' | 'getViewMode' | 'isSeekingMedia' | 'getScrubTargetSec'>): void;
export function syncCardLivePreview(force?: boolean): void;
