interface Window {
  __spStoreAction?: Awaited<ReturnType<typeof import('./store-sync.js').hydrateFromFile>> | 'skip';
  webkitAudioContext: typeof AudioContext;
  __TAURI_INTERNALS__?: unknown;
  __TAURI__?: {
    window: {
      getCurrentWindow(): {
        isFullscreen(): Promise<boolean>;
        setFullscreen(value: boolean): Promise<void>;
        onResized(handler: () => void): Promise<() => void>;
        destroy(): Promise<void>;
      };
    };
    core: {
      invoke<T = unknown>(command: string, args: object): Promise<T>;
      convertFileSrc(path: string): string;
    };
    event: {
      listen<T>(event: string, handler: (event: {payload: T}) => void): Promise<() => void>;
      emit(event: string, payload: unknown): Promise<void>;
      emitTo(target: 'prompt', event: 'prompt:set', payload: import('./screens.js').PromptPayload): Promise<void>;
    };
  };
}
