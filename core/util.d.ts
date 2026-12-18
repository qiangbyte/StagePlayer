// 仅声明已迁移调用方使用的 util.js 接口。
import type { Applied, AudioAction, AudioArgs, Message, Mixer, Receipt, Request } from './stage.js';

export interface PluginInfo { id: string; name: string; version: string; reads: boolean }
export function invoke(command: 'plugin_list'): Promise<PluginInfo[]>;
export function invoke(command: 'plugin_load', args: {source: string; allowRead: boolean}): Promise<PluginInfo>;
export function invoke(command: 'plugin_unload', args: {id: string}): Promise<void>;
export function invoke(command: 'plugin_apply', args: {id: string; draft: string | null}): Promise<string>;
export function invoke(...args: ['stage_read', undefined] | ['stage_apply', {request: Request}]): Promise<Mixer | Receipt>;
export function invoke(command: `audio_${AudioAction}`, args: AudioArgs): Promise<unknown>;
export function listen<K extends 'stage:state' | 'stage:applied'>(
  event: K, handler: (event: {payload: K extends 'stage:state' ? Receipt : Applied}) => void
): Promise<() => void>;
export function emit(event: 'output:set', payload: Message): Promise<void>;
export function toast(message: string, duration?: number): void;
export function fileName(path: string): string;
export function lsGet(key: string, fallback: unknown): unknown;
