export function playByPath(path: string, options: {stay: boolean; outputSeq: number; verify: boolean; signal: AbortSignal}): Promise<true | void>;
export function toggleVideo(): void;
export function isVideoLoop(path: string): boolean;
export function toggleVideoLoopByPath(path: string): boolean;
export function verifyVideoFrame(path: string, signal: AbortSignal): Promise<void>;
