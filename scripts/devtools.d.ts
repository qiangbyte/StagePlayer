export interface Page { type: string; title: string; url: string; webSocketDebuggerUrl: string }
export interface Monitor { index: number; is_primary: boolean; width: number; height: number; x: number; y: number; name: string }
export interface Reply {
  result?: { type: string; value?: unknown }
  exceptionDetails?: { text: string; exception?: { description?: string } }
}
export type Packet =
  | { id?: never; method: string; params: unknown }
  | { id: number; error: { code: number; message: string }; result?: never }
  | { id: number; error?: never; result: Reply }
export interface Pending { resolve(value: Reply): void; reject(error: Error): void }
export interface Check { ok: boolean | undefined; name: string; detail: string }
