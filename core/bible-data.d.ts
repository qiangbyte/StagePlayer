interface Book {sn: number; name: string; short: string; nt: boolean; chapters: number}
interface BibleData {books: Book[]; v: Record<number, Record<number, Record<number, string>>>}
interface Version {id: string; name: string}
export function ensureBible(): Promise<BibleData>;
export function listBibleVersions(): Promise<Version[]>;
export function getCurrentBibleVersionId(): string;
export function getCurrentBibleVersionInfo(): Version | null;
export function setBibleVersion(id: string): Promise<BibleData | null>;
export function getBooks(): Book[];
export function getBook(sn: number): Book | null;
export function chapterCount(sn: number): number;
export function verseCount(sn: number, ch: number): number;
export function getVerses(sn: number, ch: number, from: number, to: number): {n: number; text: string}[];
export function parseReference(input: string): {book: Book; chapter: number; from: number; to: number} | null;
export function formatRefFull(book: Book | null, chapter: number, from: number, to: number): string;
export function searchKeyword(q: string, limit?: number): {sn: number; short: string; chapter: number; verse: number; text: string}[];
