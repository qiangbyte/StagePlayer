import type { Mixer, Frame } from './stage.js';
export interface Events {
  'sp:screen-change': void;
  'sp:stage-recovered': void;
  'sp:caption-readiness': void;
  'sp:audio-preview-closed': Mixer['audio_live'];
  'sp:audio-list-invalidate': {soft: boolean};
  'sp:output-changed': Frame;
  'sp:output-pushed': Frame;
  'sp:leaving-video': Frame | null;
  'sp:module-change': string;
  'sp:ppt-rasters-ready': string;
  'sp:program-locate': {id: string};
  'sp:program-song-target': {songs: import('./lyrics-show.js').LibrarySong[]; label: string};
  'sp:program-activate': {id: string; type: string; name: string};
  'sp:program-transport': {delta: number; handled: boolean};
  'sp:media-index-saved': {count: number};
  'sp:media-note-changed': {path: string; note: string; type: 'audio'};
  'sp:lan-chroma-style': Record<string, unknown>;
  'sp:transcribe-records-changed': {reason: 'persist' | 'delete'; id: string | null};
  'sp:transcribe-ai-progress': {kind: string; phase: string; [field: string]: unknown};
  'sp:transcribe-ai-busy': Record<string, unknown>;
  'sp:transcribe-job-progress': Record<string, unknown>;
  'sp:transcribe-job-finished': Record<string, unknown>;
}
