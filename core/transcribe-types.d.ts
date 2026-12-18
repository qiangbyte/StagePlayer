import type {invoke, toast} from './util.js';
import type {AiState} from './ai-settings.js';
export interface Revision {text: string; note: string; at: number}
export interface Summary {id: string; vendor: string; model: string; label: string; text: string; history: Revision[]; at: number}
export interface Span {start: number; end: number}
export interface Chunk extends Span {text: string}
export interface Candidate {text: string; reason: string}
export interface Issue extends Chunk {
  id: number; suggestion: string; reason: string; cands?: Candidate[]; ok?: boolean; loading?: boolean;
}
export interface Proof {issues: Issue[]; drafts: Record<string,string>; note: string; complete: boolean; resumeAt: number; at: number}
export interface Transcript {
  id: string; title: string; path: string; language: string; textLen: number; preview: string;
  proof?: Proof | null; sums: Summary[]; active: number; durationSec: number; createdAt: number; updatedAt: number;
}
export type Legacy = Partial<Transcript> & {summary?: string; history?: Revision[]; text?: string};
export interface Chapter {id: string; title: string; level: number; start: number}
export interface Column {key: string; title: string; md: boolean; sum?: Summary}
export interface Prompt {id: string; name: string; text: string}
export type Progress = (pct: number, text: string, state?: string, wait?: boolean) => void;
export type Lookup = <K extends string>(id: K) => K extends 'tr-text' | 'tr-summary' | 'tr-prompt' | 'tr-refine-input' ? HTMLTextAreaElement :
  K extends 'tr-lang' | 'tr-preset' ? HTMLSelectElement : K extends 'tr-find' | 'tr-viewer-find' | 'tr-pm-name' | 'tr-search' | 'tr-title' | 'tr-path' ? HTMLInputElement : HTMLElement;
interface Base {
  $: Lookup; getRunning(): boolean; getRecords(): Transcript[]; cur(): Transcript | null;
  newRecord(path?: string): Transcript | null; readEditorInto(record: Transcript): void; persist(): Promise<void>;
  paintTabs(): void; paintButtons(): void; paintList(): void; setSummary(text: string): void; fmtTs(sec: number): string;
}
export interface JobsHost extends Base {
  isPdfPath(path: string): boolean; isDocPath(path: string): boolean; setRunning(on: boolean): void;
  getSummarizing(): boolean; getQueuedPaths(): string[]; setQueuedPaths(paths: string[]): void;
  hasSummary(record: Transcript): boolean; recordSetText(record: Transcript, text: string): void;
  paintEditor(): void; setProgress: Progress; baseName(path: string): string; fmtDur(sec: number): string; fmtPage(n: number): string;
  getViewerOpen(): boolean; refreshViewer(key: string): void; getTextMode(): string; renderReadView(): void;
}
type Feedback = ReturnType<typeof import('./transcribe-feedback.js').createAiFeedback>;
export interface AiHost extends Base, Feedback {
  toast: typeof toast; invoke: typeof invoke; uiConfirm: typeof import('./ui-dialog.js').uiConfirm;
  appendSummary(text: string): void; stripStamps(text: string): string; loadKeyState(): Promise<void>;
  getAiState(): AiState | null; ensureKey(vendor: string): Promise<boolean>; curVendor(): string;
  curSum(record?: Transcript | null): Summary | null; newSum(vendor: string): Summary | null;
  dateStr(ts: number): string; pad2(n: number): string; VENDOR_LABEL: Record<string,string>;
  SUMS_MAX: number; HISTORY_MAX: number; lsSet(key: string, value: unknown): void; LS_PRESET: string; LS_PROMPT: string;
  setProofCancel(v: boolean): void; getProofCancel(): boolean; setProofFollow(v: boolean): void;
  getProofIssues(): Issue[]; setProofIssues(v: Issue[]): void; getProofDrafts(): Map<number,string>;
  setProofNote(v: string): void; setProofComplete(v: boolean): void; getProofResume(): number; setProofResume(v: number): void;
  setProofChunks(v: Span[]): void; getProofScan?(): Span | null; setProofScan(v: Span | null): void;
  getProofTextSnapshot(): string; setProofTextSnapshot(v: string): void; incProofSeq(): number;
  shiftProofState(prefix: number, oldEnd: number, delta: number): void; renderProofread(follow?: boolean): void; schedulePersist(): void;
}
