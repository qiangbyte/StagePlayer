export function playByPath(path: string, options: {stay: boolean; outputSeq: number; pushOutput: boolean}): Promise<void>;
export function toggleAudio(): void;
export function getAudioSnapshot(): {path: string | null; playing: boolean; pos: number; duration: number; name: string};
