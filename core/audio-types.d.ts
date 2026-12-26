import type { Library } from './media-library.js';

export interface Track {
  id?: string;
  type?: string;
  path: string;
  name?: string;
  note?: string;
  startAt?: number;
  fadeIn?: number;
  fadeOut?: number;
  volume?: number | '' | null;
  loop?: string;
  vocalCancel?: boolean;
  folderId?: string | null;
}
export interface Cue { startAt: number; fadeIn: number; fadeOut: number; volume: number | null }
export interface PackSettings {
  pathMap?: Record<string, string>;
  labels?: Record<string, string>;
  notes?: Record<string, string>;
  lib?: Library;
  volume?: number;
  deviceName?: string | null;
  loopMode?: string;
  dockExtra?: boolean;
  dockMonitor?: boolean;
  uiAudioSize?: number;
}
export interface StemProgress {
  phase?: string; percent?: number; path?: string | null; message?: string;
  bytesTotal?: number | null; bytesDone?: number | null; busy?: boolean;
}
export interface SystemVolume { volume: number; muted: boolean; device?: string }
export interface WaveCache {
  peaks: Float32Array; waveDur: number; sampleRate: number;
  bands: Uint8Array | null; bandsSr: number; bandsN: number;
}
export interface Hover { xCss: number; t: number }
