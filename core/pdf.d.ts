export function playPage(path: string, page: number, options: {stay: boolean; outputSeq: number}): Promise<void>;
export function getPageCount(path: string): Promise<number>;
export function renderPdfThumbnail(path: string, page: number, signal: AbortSignal): Promise<HTMLCanvasElement | null>;
