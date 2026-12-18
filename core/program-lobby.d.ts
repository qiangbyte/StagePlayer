import type {Host} from './program.js';
import type {ProgramEvent as Show} from './program-store.js';
export function bindLobbyHost(host: Pick<Host, 'activate' | 'curEvent' | 'save'>): void;
export function tickLobbyAutoStart(): void;
export function fillLobbyForm(): void;
export function syncLobbyRemain(): void;
export function defaultLobby(name: string): {
  date: string; time: string; title: string; subtitle: string; note: string; kicker: string;
  bg: string; bgImage: string; accent: string; autoStart: boolean; countingText: string; startedText: string;
};
export function ensureLobby(event: Show): ReturnType<typeof defaultLobby>;
export function readLobbyForm(save?: boolean, refresh?: boolean): ReturnType<typeof defaultLobby> | null;
export function pushLobbyPage(open?: boolean): void;
export function nextLobbySummary(event?: Show): {due: boolean; label: string} | null;
