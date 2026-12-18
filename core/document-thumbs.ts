// 文稿网格保留轻量的页码和按钮，只在视口附近挂载预览。
// 每帧最多启动两页，慢 PDF 未完成时也占用名额。
export function observeDocumentThumbs(grid: HTMLElement, render: (cell: HTMLElement, index: number, signal: AbortSignal) => void | Promise<unknown>) {
  const pending = new Set<Element>();
  const running = new Map<Element, AbortController>();
  const nearbyCells = new Set<Element>();
  let frame = 0;
  let stopped = false;

  function schedule() {
    if (!stopped && !frame && pending.size && running.size < 2) {
      frame = requestAnimationFrame(pump);
    }
  }

  async function start(cell: Element) {
    const controller = new AbortController();
    running.set(cell, controller);
    try {
      await render(cell as HTMLElement, Number((cell as HTMLElement).dataset.i), controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        console.warn('文稿缩略图加载失败', err);
        cell.classList.add('thumb-failed');
      }
    } finally {
      running.delete(cell);
      schedule();
    }
  }

  function pump() {
    frame = 0;
    // 先读布局，再写 DOM。快速跳页时可见页优先于上下预加载区。
    const bounds = grid.getBoundingClientRect();
    const slots = 2 - running.size;
    const visible = [];
    const nearby = [];
    for (const cell of pending) {
      if (running.has(cell)) continue; // 刚离开又返回，等上次取消完成
      const rect = cell.getBoundingClientRect();
      if (rect.bottom > bounds.top && rect.top < bounds.bottom) visible.push(cell);
      else if (nearby.length < slots) nearby.push(cell);
      if (visible.length === slots) break;
    }
    for (const cell of visible.concat(nearby).slice(0, slots)) {
      pending.delete(cell);
      start(cell);
    }
  }

  const observer = new IntersectionObserver((entries) => {
    if (stopped) return;
    for (const { target: cell, isIntersecting } of entries) {
      if (isIntersecting) {
        nearbyCells.add(cell);
        pending.add(cell);
      } else if (nearbyCells.delete(cell)) {
        pending.delete(cell);
        running.get(cell)?.abort();
        cell.querySelector(':scope > .slide-canvas, :scope > .pg-page-stage')?.remove();
        cell.classList.remove('thumb-failed');
      }
    }
    schedule();
  }, { root: grid, rootMargin: '240px 0px' });
  for (const cell of grid.children) observer.observe(cell);

  return () => {
    stopped = true;
    observer.disconnect();
    cancelAnimationFrame(frame);
    pending.clear();
    for (const controller of running.values()) controller.abort();
  };
}
