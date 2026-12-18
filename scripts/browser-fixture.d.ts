import type { Request } from '#core/stage.js'
export type Listener = (event: {payload?: unknown}) => unknown
export type Args = {active?: boolean} & (
  {request: Request} | {isOutput: boolean; msgJson: string} | Record<string, unknown>
)
type EventData = {on?: boolean; key?: string; shiftKey?: boolean}
interface DesktopWindow {
  onDragDropEvent?(): Promise<void>
  onCloseRequested?(): Promise<void>
  isFullscreen?(): Promise<boolean>
  setFullscreen?(full: boolean): Promise<void>
}
export interface BrowserFixture {
  __spMainReady: boolean
  __TAURI_INTERNALS__?: object
  __TAURI__: {
    core: {invoke(cmd: string, args: Args): Promise<unknown> | import("#core/stage.js").Mixer; convertFileSrc(path: string): string}
    event: {
      listen(name: string, fn: Listener): Promise<unknown>
      emit(name: string, payload: EventData): Promise<unknown>
      emitTo?(target: string, name: string, payload: {current: string}): Promise<unknown>
    }
    window: {getCurrentWindow(): DesktopWindow}
  }
  hooks: Record<string, Listener[]>
  sent: [string, EventData][]
  changes: string[]
  readings: number
  replyReading: ((ok: boolean) => void) | null
  KeyboardEvent: typeof KeyboardEvent
  WebSocket: typeof WebSocket | (new () => {close(): void})
}
