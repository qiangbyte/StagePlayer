import type { LyricShow, PageOverlay, Slide } from './render.js';
// 与 stage.rs / audio.rs 一致。初始快照与浏览器演练没有原生媒体字段。
export type Bus = 'pvw' | 'pgm';
export type Toggle = 'manual' | 'black' | 'frozen';
export type Transition = 'none' | 'smooth';
// 提词窗在所有画面上按相同顺序取标题、正文或当前行。
interface FrameBase {
  selectionId?: string;
  title?: string;
  name?: string;
  path?: string;
  body?: string;
  subtitle?: string;
  sub?: string;
  ref?: string;
  lines?: (string | {text: string; t?: number | null})[];
  active?: number;
  [field: string]: unknown;
}
export interface VideoFrame extends FrameBase {
  kind: 'video';
  path: string;
  src?: string;
  duration?: number;
  volume?: number;
  loop?: boolean;
  startAt?: number;
  autoplay?: boolean;
  restart?: boolean;
  deviceName?: string | null;
  nativeFrame?: number;
  nativePreview?: boolean;
}
export interface NativeVideoFrame extends VideoFrame {
  nativeFrame: number;
}
interface StyledFrame extends FrameBase {
  bg?: string;
  bgImage?: string;
  accent?: string;
}
interface DocumentFrame extends FrameBase {
  src?: string;
  overlay?: PageOverlay | null;
  page?: number;
  index?: number;
  total?: number;
}
export type Frame =
  | VideoFrame
  | (FrameBase & {kind: 'clear' | 'black'})
  | (StyledFrame & {kind: 'blank'; blankKind?: 'title' | 'lyric' | 'prayer'; light?: boolean})
  | (FrameBase & {kind: 'bible'; readingLayout?: 'passage' | 'verse'; theme?: string; accent?: string;
      pageIndex?: number; pageTotal?: number; refFull?: string; passageRef?: string; versionLabel?: string; fontPercent?: number})
  | (FrameBase & {kind: 'audio'; mode?: 'lyrics'; lines?: {text: string; t?: number | null}[]; timed?: boolean})
  | (FrameBase & LyricShow)
  | (DocumentFrame & {kind: 'image'; dataUrl?: string})
  | (DocumentFrame & {kind: 'ppt'; slide: Slide})
  | (DocumentFrame & {kind: 'pdf'; dataUrl: string})
  | (FrameBase & {kind: 'countdown'; theme?: string; bgImage?: string; bgAnim?: string; digitAnim?: string;
      digitStyle?: string; endText?: string; fontFamily?: string; running: boolean; endAt: number; remainSec: number})
  | (StyledFrame & {kind: 'lobby'; startedText?: string; countingText?: string; startAt: number; startLabel?: string; note?: string; kicker?: string});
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
type VideoCommand<Empty> =
  | { action: 'play' | 'pause' | 'stop' | 'restart'; value?: Empty }
  | { action: 'seek' | 'volume'; value: number }
  | { action: 'loop'; value: boolean }
  | { action: 'device'; value: string };
export type VideoEdit = { bus: Bus; path: string; position?: number } & VideoCommand<undefined>;
// stage.rs 序列化时跳过 bus、position，缺省 value 为 null。浏览器演练直接转发 VideoEdit。
export type OutputVideo = {path: string; bus?: Bus; position?: number} & VideoCommand<null | undefined>;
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
export type Message = (Frame | {kind?: never}) & {
  __stage: Applied & { black: boolean; frozen: boolean; issuedAt?: number; video?: OutputVideo | null; transition?: Transition | null };
};
export interface Rehearsal {
  state: Mixer;
  error?: string;
  output?: boolean;
  message?: Message | null;
  id?: never;
  delivery_error?: never;
}

export type Picture<K extends Frame['kind']> = Extract<Frame, {kind: K}>;
