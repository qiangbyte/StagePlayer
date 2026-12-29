import type {ProgramItem as Item} from './program-store.js';

// 每个旧页对应一段新页（右端不含）。source 指明哪一页继承旧 ID、备注和倒计时。
export type PageSlot = {start: number; end: number; source: number;clearChapter?:boolean};
export type PagePlan = Map<Item, PageSlot>;

export function pageMatches(before: string[], after: string[]) {
  function unique(texts: string[]) {
    const index = new Map<string, number>();
    texts.forEach((text, i) => {
      const key = text.normalize('NFKC').replace(/\s/g, '');
      if (key.length >= 4) index.set(key, index.has(key) ? -1 : i);
    });
    return index;
  }
  const targets = unique(after);
  // 保留顺序一致的最长匹配序列。封面移到末尾时，不能让它占掉后面所有正文的匹配机会。
  type Match = {old: number; next: number; prev?: Match};
  const tails: Match[] = [];
  for (const [text, old] of unique(before)) {
    const next = targets.get(text) ?? -1;
    if (old < 0 || next < 0) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (tails[mid].next < next) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = {old, next, prev: tails[lo - 1]};
  }
  const pairs: [number, number][] = [];
  for (let match = tails.at(-1); match; match = match.prev) pairs.push([match.old, match.next]);
  return new Map(pairs.reverse());
}

// 锁定编排时每个旧条目只占一个新页。页码偏移只能递增或持平，
// 在人工锚点之间取最长非递减偏移序列，避免偶然的文字匹配挤掉其他页。
export function lockedPages(count:number,pages:number,pairs:Map<number,number>,pins=new Map<number,number>()){
  if(pages<count)return null;
  const result:PageSlot[]=[];
  let shift=0;
  for(const [stop,target] of [...pins.entries()].sort((a,b)=>a[0]-b[0]).concat([[count,pages]])){
    const limit=target-stop;
    if(!Number.isInteger(stop)||stop<result.length||stop>count||!Number.isInteger(limit)||limit<shift)return null;
    type Anchor={at:number;shift:number;prev?:Anchor};
    const tails:Anchor[]=[];
    for(let i=result.length;i<stop;i++){
      const match=pairs.get(i);
      if(match==null)continue;
      const delta=match-i;
      if(delta<shift||delta>limit)continue;
      let lo=0,hi=tails.length;
      while(lo<hi){
        const mid=(lo+hi)>>>1;
        if(tails[mid].shift<=delta)lo=mid+1;else hi=mid;
      }
      tails[lo]={at:i,shift:delta,prev:tails[lo-1]};
    }
    const offsets=new Map<number,number>();
    for(let anchor=tails.at(-1);anchor;anchor=anchor.prev)offsets.set(anchor.at,anchor.shift);
    offsets.set(stop,limit);
    while(result.length<=stop && result.length<count){
      const i=result.length;
      shift=offsets.get(i)??shift;
      const source=i+shift;
      result.push({start:source,end:source+1,source});
    }
    if(stop<count && target>=pages)return null;
  }
  return result;
}

// 人工指定的穿插边界优先。在各段内部按唯一文字对齐，无法确认的页保持原顺序。
export function alignPages(count: number, pages: number, pairs: Map<number, number>, cuts = new Map<number, number>()) {
  const slots: PageSlot[] = [];
  let next = 0;
  for (const [stop, limit] of [...cuts, [count, pages]]) {
    if (stop <= slots.length || stop > count || limit < next || limit > pages || !Number.isInteger(limit))
      throw new Error('穿插页码必须按播放顺序排列');
    const fill = (until: number, max: number) => {
      while (slots.length < until) {
        const start = next;
        if (next < max) next++;
        slots.push({start, end: next, source: start});
      }
    };
    for (let i = slots.length; i < stop; i++) {
      const target = pairs.get(i);
      if (target == null || target < next || target >= limit) continue;
      fill(i, target);
      slots.push({start: next, end: target + 1, source: target});
      next = target + 1;
    }
    fill(stop, limit);
    slots[stop - 1].end = next = limit;
  }
  return slots;
}

// 按完整的 0…N-1 序列识别每次播放，前后的选页独立保留，穿插节目不参与页码判断。
export function partitionPageRuns(items:Item[], indices:number[]) {
  const groups:{complete:boolean;indices:number[]}[]=[];
  let pending=0;
  for(let i=0;i<indices.length;){
    const first=items[indices[i]];
    const count=first.pages||0;
    if(first.page!==0 || !Number.isInteger(count) || count<=0 || count>indices.length-i){
      i++;
      continue;
    }
    let length=1;
    while(length<count){
      const item=items[indices[i+length]];
      if(item.page!==length || (item.pages && item.pages!==count))break;
      length++;
    }
    if(length===count){
      if(pending<i)groups.push({complete:false,indices:indices.slice(pending,i)});
      groups.push({complete:true,indices:indices.slice(i,i+count)});
      pending=i+count;
    }
    i+=length;
  }
  if(pending<indices.length)groups.push({complete:false,indices:indices.slice(pending)});
  return groups;
}

// 页码从 0 开始。视频等穿插条目不分割文稿，同一文件在不同环节分别处理。
export function replaceDocumentPages(
  items: Item[], matches: (item: Item) => boolean,
  doc: {path: string; type: 'ppt' | 'pdf'; pages: number; name: (page: number) => string},
  genId: () => string,
  plan?: PagePlan,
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

  items.forEach((item, index) => {
    const group = slots.get(index);
    if (!group) { next.push(item); return; }
    const put = (page: number, base: Partial<Item>) => {
      const entry = {...base, type: doc.type, path: doc.path, page, pages: doc.pages, name: doc.name(page)};
      group.kept.push(entry);
      next.push(entry);
    };
    const page = item.page ?? 0;
    const slot = plan?.get(item);
    if (slot) {
      if (slot.start === slot.end) group.removed.push(item);
      for (let p = slot.start; p < slot.end; p++) {
        put(p, p === slot.source ? (slot.clearChapter?{...item,chapterTitle:undefined,chapterColor:undefined}:item)
          : {id: genId(), servicePart: item.servicePart, note: ''});
      }
      return;
    }
    // 缺少核对结果时只做原位更新，不能由最后一条推断要追加多少页。
    if (page >= 0 && page < doc.pages) put(page, item);
    else group.removed.push(item);
  });
  return {items: next, groups, shortened: groups.some(g => g.total > doc.pages)};
}
