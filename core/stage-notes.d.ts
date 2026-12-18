export function getStageNotesCount(): number;
export function getStageNotesSnapshot(): {text: string; color: string}[];
export function addStageNoteFromRemote(text: string, color?: string): boolean;
