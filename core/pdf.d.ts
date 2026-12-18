export function playPage(path: string, page: number, options: {stay: boolean; outputSeq: number}): Promise<void>;
export function getPageCount(path: string): Promise<number>;
export function renderPdfThumbnail(path: string, page: number, signal?: AbortSignal): Promise<HTMLCanvasElement | null>;
export function getPdfRemoteState(): {
  docIndex: number; name: string; page: number; total: number;
  docs: {index: number; name: string}[];
  path?: string; thumbs: {index: number; dataUrl: string}[];
};
export function getPdfThumbDataUrl(path: string, page?: number): string;
export function pdfNavigate(delta: number): void;
export function pdfSelectDoc(index: number): void;
export function pdfJumpPage(index: number): void;
export function inspectPdfPages(path: string): Promise<number>;
