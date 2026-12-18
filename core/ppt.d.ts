export function playPage(path: string, page: number, options: {stay: boolean; outputSeq: number}): Promise<void>;
export function getPageCount(path: string): Promise<number>;
export function getPptSlideText(path: string, page: number): string;
export function mountSlidePreview(container: HTMLElement, path: string, page: number): Promise<boolean>;
export function getPptRemoteState(): {
  docIndex: number; name: string; page: number; total: number;
  docs: {index: number; name: string}[];
  slides: {index: number; raster: string; text: string}[];
};
export function getPptSlideRaster(path: string, page?: number): {raster: string; text: string} | null;
export function pptNavigate(delta: number): void;
export function pptSelectDoc(index: number): void;
export function pptJumpPage(index: number): void;
