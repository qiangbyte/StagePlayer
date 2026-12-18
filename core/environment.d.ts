interface Window {
  __TAURI_INTERNALS__?: unknown;
  __TAURI__?: {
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
