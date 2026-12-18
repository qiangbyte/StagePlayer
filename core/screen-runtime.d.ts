import type { ScreenStats } from './screens.js';
export function startScreen(role: ScreenStats['role'], report: (stats: ScreenStats) => void): {
  configure(resolution: string): void;
  mark(sent?: number): void;
  frame(serial: number, publishedMs?: number): void;
};
