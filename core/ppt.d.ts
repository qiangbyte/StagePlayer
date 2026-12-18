export function playPage(path: string, page: number, options: {stay: boolean; outputSeq: number}): Promise<void>;
export function getPageCount(path: string): Promise<number>;
export function getPptSlideText(path: string, page: number): string;
export function mountSlidePreview(container: HTMLElement, path: string, page: number): Promise<boolean>;
