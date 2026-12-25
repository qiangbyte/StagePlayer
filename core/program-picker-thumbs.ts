import {mountStandbyThumb} from './program-thumbs.js';
import type {ProgramItem} from './program-store.js';

export function pickerThumbs(dialog:HTMLDialogElement,grid:HTMLElement) {
  let items:ProgramItem[]=[];
  // 只加载可见页，切场后丢弃旧队列，限制并行解码的文稿和视频数量。
  const queue = new Map<HTMLElement,ProgramItem>();
  let running = 0;
  function pump() {
    while (running < 2 && queue.size && dialog.open) {
      const [node,item] = queue.entries().next().value!;
      queue.delete(node);
      observer.unobserve(node);
      running++;
      mountStandbyThumb(node,item).catch(()=>{node.textContent='暂无预览';})
        .finally(()=>{running--;pump();});
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (entry.isIntersecting && grid.contains(node)) queue.set(node,items[Number(node.dataset.index)]);
      else queue.delete(node);
    }
    pump();
  },{root:grid,rootMargin:'100px'});

  function reset(next:ProgramItem[] = []) {
    observer.disconnect();
    queue.clear();
    items=next;
    if(next.length) grid.querySelectorAll('.pg-thumb').forEach(node=>observer.observe(node));
  }
  return reset;
}
