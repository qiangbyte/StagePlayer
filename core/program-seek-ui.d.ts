import type {Host} from './program.js';
export function bindSeekHost(host: Pick<Host, 'curEvent' | 'getActiveItemId' | 'syncAudioBar' | 'syncCardLivePreview' | '$' | 'fmtClock'>): void;
export function bindMediaSeek(el: HTMLInputElement): void;
export function bindProgramCardSeek(el: HTMLElement): void;
export function syncItemSeek(): void;
export function getActiveMediaProgress(): {kind: 'audio' | 'video'; path: string; pos: number; duration: number; playing: boolean} | null;
export function isSeekingMedia(): boolean;
export function getScrubTargetSec(): number | null;
export function fmtClock(sec: number): string;
