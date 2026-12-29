declare module '*/lib/pdfjs/pdf.min.mjs' {
  export const GlobalWorkerOptions: {workerSrc: string};
  export interface TextItem { str?: string; hasEOL?: boolean; transform?: number[] }
  export interface RenderTask { promise: Promise<void>; cancel(): void }
  interface Viewport { width: number; height: number }
  export const OPS:{save:number;restore:number;setFont:number;showText:number};
  export interface PdfPage {
    getOperatorList():Promise<{fnArray:number[];argsArray:unknown[][]}>;
    cleanup(): boolean;
    getViewport(options: {scale: number}): Viewport;
    getTextContent(options: {includeMarkedContent: boolean}): Promise<{items: TextItem[]}>;
    render(options: {canvasContext: CanvasRenderingContext2D; viewport: Viewport}): RenderTask;
  }
  export interface Bookmark {title:string;dest:string|unknown[]|null;items:Bookmark[]}
  export interface PdfDocument {
    getOutline(): Promise<Bookmark[]|null>;
    getDestination(name:string): Promise<unknown[]|null>;
    getPageIndex(ref:unknown): Promise<number>;
    numPages: number;
    getPage(page: number): Promise<PdfPage>;
    destroy(): Promise<void>;
  }
  type DocumentOptions = ({url: string; rangeChunkSize: number} | {data: Uint8Array}) & {
    cMapUrl?: string;
    cMapPacked?: boolean;
    standardFontDataUrl?: string;
  };
  export function getDocument(options: DocumentOptions): {promise: Promise<PdfDocument>};
}
