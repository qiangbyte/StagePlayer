import type {ProgramItem as Item} from './program-store.js';
export function openPageEditor(options: {kind: Item["type"]; item: Item; path?: string; page?: number; loadText?(): Promise<string>; onSaved(): void}): Promise<unknown>;
