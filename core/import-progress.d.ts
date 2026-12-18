interface Progress {
  file(index: number, message: string): void;
  stage(message: string, path?: string): void;
  ask<T>(prompt: () => Promise<T>): Promise<T>;
}
export function runImport<T>(title: string, paths: string[], work: (progress: Progress) => Promise<T>): Promise<T | null>;
