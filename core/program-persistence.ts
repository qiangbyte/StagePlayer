import type { ProgramEvent } from './program-store.js';
// 先完整更新浏览器缓存，再通知写入队列。失败时保存内存引用，退出前重新尝试。
import { commitCacheGroup } from './store-sync.js';
import { LS_BODIES } from './program-store.js';

export function persistProgram(events: ProgramEvent[], currentId: string | null, retry = true) {
  return commitCacheGroup('program', () => ({
    [LS_BODIES]: null,
    // 正文跟随节目行入库。旧版 _bodyRef 仅在加载时解析一次。
    'sp.program.events': JSON.stringify(events, (key, value: unknown) =>
      key === '_bodyRef' ? undefined : value),
    'sp.program.current': JSON.stringify(currentId),
  }), retry);
}
