import type {Host} from './program.js';
export function bindBlankHost(host: Pick<Host, 'curEvent' | 'renderItems' | 'save' | 'updateNowBar' | 'revealProgramItem'>): void;
export function hideBlankPanels(): void;
export function initBlankPanels(): void;
