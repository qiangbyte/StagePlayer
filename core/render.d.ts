import type { Applied, Transition } from './stage.js';
import type { NativeReport, mountNativeVideo } from './native-video.js';

export interface Rect { x: number; y: number; w: number; h: number }
export interface PageOverlay extends Partial<Rect> {
  text: string;
  cover?: boolean;
  bgStyle?: 'none' | 'solid' | 'dim';
  fontScale?: number;
  color?: string;
  align?: 'left' | 'center' | 'right';
}

// pptx.rs 的合成页、整页位图及旧缓存的缺省字段。
export interface Slide {
  index?: number;
  background?: string | null;
  bg_color?: string | null;
  raster?: string;
  overlay?: PageOverlay | null;
  pictures?: (Rect & {src: string})[];
  text_boxes?: (Rect & {lines: {
    text: string; size?: number | null; color?: string | null; bold?: boolean; align?: string;
  }[]})[];
}

export interface LyricShow {
  kind: 'lyricshow';
  songId?: string;
  cleared?: boolean;
  preview?: number;
  lines?: string[];
  secOf?: number[];
  sections?: {name?: string; type: string; start: number; end: number; auto?: boolean; fontPercent?: number}[];
  jianpu?: (string | null)[];
  autoPlay?: boolean;
  step?: 1 | 2;
  view?: 'scroll' | 'stanza' | 'page';
  bg?: {
    mode: 'gradient' | 'image' | 'video' | 'chroma';
    color?: string; anim?: boolean; speed?: number; dim?: number; image?: string; video?: string;
    brightness?: number; blur?: number;
  };
  style?: {
    scale?: number; coverScale?: number | null; font?: string; anim?: string;
    showLabel?: boolean; showTitle?: boolean; showJianpu?: boolean;
    letterSpacing?: number; lineHeight?: number; textColor?: string;
    chromaLayout?: string; chromaBox?: boolean; chromaBottom?: number;
    valign?: 'top' | 'upper' | 'center';
    textFx?: 'depth' | 'stroke' | 'band' | 'glow';
  };
}

export interface VideoTime {
  path: string; t: number; d: number; paused: boolean; ended: boolean; error?: string | null;
}
export type OutputTime = VideoTime & Applied;
export interface RenderOptions {
  preview?: boolean;
  muted?: boolean;
  videoPoster?: boolean;
  take?: boolean;
  send?: (report: VideoTime) => void;
  nativeReport?: (report: NativeReport) => void;
  present?: Parameters<typeof mountNativeVideo>[3];
  onMediaError?: (message: string) => void;
}
export type Fit = 'contain' | 'stretch' | 'cover';
export type Fade = Transition | 'fast';
export interface OutputConfig {
  resolution?: string;
  fitMode?: Fit;
  transition?: Fade;
  lowSpec?: boolean;
  audioDeviceName?: string;
}
export interface OutputEvents {
  'output:config': OutputConfig;
  'output:notice': {on: boolean; text: string; size: 'normal' | 'large' | 'xl'; pos: 'top' | 'bottom'; scroll: boolean};
  'output:captions': {on: boolean; lines?: string[]; partial?: string; recording?: boolean};
  'output:size': {w: number; h: number};
  'output:key': {key: string; shiftKey: boolean; repeat: boolean};
  'output:error': {where: string; message: string};
  'output:ready': Record<string, never>;
  'output:video-time': OutputTime;
}
export interface Presentation { name: string; slides: Slide[]; slide_width: number; slide_height: number }
