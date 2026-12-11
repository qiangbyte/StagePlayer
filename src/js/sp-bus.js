// 轻量事件总线：拆分 program/audio/transcribe 上帝模块的第一步
// 模块间用订阅/发布解耦，避免互相深 import 形成环

const listeners = new Map();

export function on(type, fn) {
  if (!type || typeof fn !== 'function') return () => {};
  let set = listeners.get(type);
  if (!set) {
    set = new Set();
    listeners.set(type, set);
  }
  set.add(fn);
  return () => off(type, fn);
}

export function off(type, fn) {
  const set = listeners.get(type);
  if (!set) return;
  set.delete(fn);
  if (!set.size) listeners.delete(type);
}

export function emitBus(type, detail) {
  const set = listeners.get(type);
  if (set?.size) {
    for (const fn of [...set]) {
      try {
        fn(detail);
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
export function once(type, fn) {
  const stop = on(type, (d) => {
    stop();
    fn(d);
  });
  return stop;
}
