import type { Events } from './events.js';
type Listener<K extends keyof Events> = (detail: Events[K]) => void;

// 轻量事件总线：拆分 program/audio/transcribe 上帝模块的第一步
// 模块间用订阅/发布解耦，避免互相深 import 形成环

const listeners = new Map<keyof Events, Set<(detail: never) => void>>();

export function on<K extends keyof Events>(type: K, fn: Listener<K>) {
  if (!type || typeof fn !== 'function') return () => {};
  let set = listeners.get(type);
  if (!set) {
    set = new Set();
    listeners.set(type, set);
  }
  set.add(fn);
  return () => off(type, fn);
}

export function off<K extends keyof Events>(type: K, fn: Listener<K>) {
  const set = listeners.get(type);
  if (!set) return;
  set.delete(fn);
  if (!set.size) listeners.delete(type);
}

export function emitBus<K extends keyof Events>(type: K, ...args: Events[K] extends void ? [] : [Events[K]]): void;
export function emitBus<K extends keyof Events>(type: K, detail?: Events[K]) {
  const set = listeners.get(type);
  if (set?.size) {
    for (const fn of [...set]) {
      try {
        // 注册和派发均以同一事件名索引。
        (fn as Listener<K>)(detail as Events[K]);
      } catch (err) {
        console.warn('[sp-bus]', type, err);
      }
    }
  }
  // 同步桥到 DOM，方便既有 CustomEvent 监听渐进迁移（即使 bus 侧暂无订阅也必须派发）
  try {
    document.dispatchEvent(new CustomEvent(type, { detail }));
  } catch { /* ignore */ }
}

/** 一次性 */
export function once<K extends keyof Events>(type: K, fn: Listener<K>) {
  const stop = on(type, (d) => {
    stop();
    fn(d);
  });
  return stop;
}
