import type {Host} from './program.js';
export function bindBibleHost(host: Pick<Host, 'activate' | 'curEvent' | 'renderItems' | 'save' | 'updateNowBar'>): void;
export function initBiblePanel(): void;
