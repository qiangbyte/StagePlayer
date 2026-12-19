import type {ProgramItem as Item} from './program-store.js';

// 页码从 0 开始。视频等穿插条目不分割文稿，同一文件在不同环节分别处理。
export function replaceDocumentPages(
  items: Item[], matches: (item: Item) => boolean,
  doc: {path: string; type: 'ppt' | 'pdf'; pages: number; name: (page: number) => string},
  genId: () => string,
) {
  type Group = {last: number; total: number; seen: Set<number>; kept: Item[]; removed: Item[]};
  const current = new Map<string | undefined, Group>();
  const groups: Group[] = [];
  const slots = new Map<number, Group>();
  items.forEach((item, index) => {
    if (!matches(item)) return;
    const page = item.page ?? 0;
    let group = current.get(item.servicePart);
    // 同一份完整文稿可能被导入多次，每份只追加一次新增页。
    // 只有在前一组已集齐全部页码且当前页声明的总页数不小于前一组时才切分新组，避免缺/旧页数导致误拆分重复。
    if (!group || (page === 0 && group.total > 0 && group.seen.size === group.total && (item.pages || 0) >= group.total)) {
      group = {last: index, total: 0, seen: new Set(), kept: [], removed: []};
      current.set(item.servicePart, group);
      groups.push(group);
    }
    group.last = index;
    group.total = Math.max(group.total, item.pages || 0, page + 1);
    group.seen.add(page);
    slots.set(index, group);
  });

  const next: Item[] = [];
  const emittedInGroup = new WeakMap<Group, Set<number>>();
  items.forEach((item, index) => {
    const group = slots.get(index);
    if (!group) { next.push(item); return; }
    let emitted = emittedInGroup.get(group);
    if (!emitted) {
      emitted = new Set();
      emittedInGroup.set(group, emitted);
    }
    const put = (page: number, base: Partial<Item>) => {
      const entry = {...base, type: doc.type, path: doc.path, page, pages: doc.pages, name: doc.name(page)};
      emitted!.add(page);
      group.kept.push(entry);
      next.push(entry);
    };
    const page = item.page ?? 0;
    if (page < doc.pages && !emitted.has(page)) put(page, item);
    else group.removed.push(item);
    if (index !== group.last) return;
    // 不补回用户手动删过的页，也不改变手动调整过的页序。
    const appendFrom = Math.max(group.total, Math.max(-1, ...group.seen) + 1);
    for (let p = appendFrom; p < doc.pages; p++) {
      if (!group.seen.has(p) && !emitted.has(p)) {
        put(p, {id: genId(), servicePart: item.servicePart, note: ''});
      }
    }
  });
  return {items: next, groups, shortened: groups.some(g => g.total > doc.pages)};
}
