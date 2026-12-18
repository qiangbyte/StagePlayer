// 与 stage.rs / audio.rs 一致。初始快照与浏览器演练没有原生媒体字段。
export type Bus = 'pvw' | 'pgm';
export type Toggle = 'manual' | 'black' | 'frozen';
export type Transition = 'none' | 'smooth';
export interface Frame {
  kind: 'clear' | 'black' | 'blank' | 'lyricshow' | 'image' | 'video' | 'bible'
      | 'audio' | 'ppt' | 'pdf' | 'countdown' | 'lobby';
  title?: string;
  name?: string;
  path?: string;
  volume?: number;
  loop?: boolean;
  startAt?: number;
  autoplay?: boolean;
  restart?: boolean;
  [field: string]: unknown;
}
export interface AudioState {
  session: number;
  path: string | null;
  exists: boolean;
  playing: boolean;
  paused: boolean;
  position: number;
  volume: number;
  repeat_at: number | null;
  vocal_cancel: boolean;
}
export interface Mixer extends Record<Toggle, boolean> {
  revision: number;
  frame: number;
  selection_revision: number;
  preview_revision: number;
  pending: boolean;
  program: Frame;
  preview: Frame;
  audio_preview?: AudioState | null;
  audio_live?: AudioState | null;
  video_revision?: number;
  preview_video_revision?: number;
}
export type VideoEdit = { bus: Bus; path: string; position?: number } & (
  | { action: 'play' | 'pause' | 'stop' | 'restart'; value?: undefined }
  | { action: 'seek' | 'volume'; value: number }
  | { action: 'loop'; value: boolean }
  | { action: 'device'; value: string }
);
export type AudioAction = 'play' | 'pause' | 'resume' | 'stop' | 'repeat' | 'seek' | 'set_volume' | 'set_vocal_cancel';
export interface AudioArgs {
  path?: string;
  deviceName?: string | null;
  deviceIndex?: number | null;
  startAt?: number | null;
  repeatAt?: number | null;
  vocalCancel?: boolean;
  volume?: number;
  paused?: boolean;
  t?: number;
  v?: number;
  on?: boolean;
}
export interface Change extends Partial<Record<Toggle, boolean>> {
  toggle?: Toggle;
  preview?: Frame;
  previewRevision?: number;
  take?: Transition | 'auto';
  discard?: boolean;
  sync?: boolean;
  video?: VideoEdit;
  audio?: AudioArgs & { bus: Bus; action: AudioAction; session: number };
  clock?: { frame: number; path: string; t: number; playing: boolean; volume?: number; loop?: boolean } | null;
}
export interface Request {
  id: string;
  issuedAt: number;
  expectedRevision: number;
  change: Change;
}
export interface Receipt {
  id: string;
  state: Mixer;
  output: boolean;
  error: string | null;
  delivery_error: string | null;
}
export interface Applied { revision: number; frame: number }
export type Message = Partial<Frame> & {
  __stage: Applied & { black: boolean; frozen: boolean; video?: VideoEdit; transition?: Transition };
};
export interface Rehearsal {
  state: Mixer;
  error?: string;
  output?: boolean;
  message?: Message | null;
  id?: never;
  delivery_error?: never;
}
