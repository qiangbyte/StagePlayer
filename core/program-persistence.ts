import type { ProgramEvent } from './program-store.js';
// 先完整更新浏览器缓存，再通知写入队列。失败时保存内存引用，退出前重新尝试。
import { commitCacheGroup } from './store-sync.js';
import { LS_BODIES } from './program-store.js';

function lsBodies() {
  try { return JSON.parse(localStorage.getItem(LS_BODIES) || '{}'); }
  catch { return {}; }
}

export function persistProgram(events: ProgramEvent[], currentId: string | null, retry = true) {
  const bodies = lsBodies();
  const unresolved = events.some((ev) => ev.items?.some((it) => {
    if ((it.type !== 'blank' && it.type !== 'bible') || it.body) return false;
    if (it._bodyRef) return true;
    return typeof bodies[String(it.id)] === 'string';
  }));
  return commitCacheGroup('program', () => ({
    // 正文还没对上时保留外置表，避免一次保存把歌词删掉。
    [LS_BODIES]: unresolved ? JSON.stringify(lsBodies()) : null,
    'sp.program.events': JSON.stringify(events, (key, value: unknown) =>
      key === '_bodyRef' && !unresolved ? undefined : value),
    'sp.program.current': JSON.stringify(currentId),
  }), retry);
}
