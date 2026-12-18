// 仅声明 CDP 客户端使用的 ws 接口。
declare module 'ws' {
  export default class WebSocket {
    constructor(url: string)
    on(event: 'open', fn: () => void): void
    on(event: 'message', fn: (data: Buffer) => void): void
    on(event: 'error', fn: (error: Error) => void): void
    send(data: string): void
    close(): void
  }
}
