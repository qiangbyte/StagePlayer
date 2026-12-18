export function initServiceFlow(host: import('./program.js').ServiceHost): void;
export function paintService(): void;
export function dropServiceFiles(paths: string[]): boolean;
export function reviewServicePart(eventId: string, key: 'notice' | 'pending'): void;
