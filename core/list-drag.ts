export interface DragOptions {
  dragButtons?:boolean;
  cardSelector: string;
  handleSelector?: string;
  dataKey?: 'path' | 'id';
  disabled?(): boolean;
  onReorder(src: string, target: string, where: 'before' | 'after'): void;
  dropSelector?: string;
  onDrop?(src: string, target: HTMLElement): void;
}
// 列表卡片拖拽排序：pointer 实现，不依赖 HTML5 DnD
//（Tauri 的 dragDropEnabled 会拦截 WebView2 的原生拖拽事件，HTML5 DnD 在卡片区不可靠）。
// 按下后移动超过 8px 进入拖拽，其他卡片上显示插入位置，松手回调 onReorder。

/**
 * @param {HTMLElement} list
 * @param {{ cardSelector: string, handleSelector?: string, onReorder: (src: string, target: string, where: 'before'|'after') => void, dataKey?: 'path'|'id', disabled?: () => boolean, dropSelector?: string, onDrop?: (src: string, dropEl: Element) => void }} opts
 */
export function bindCardDrag(list: HTMLElement | null, options: DragOptions): {consumeClickIfDragged(): boolean};
export function bindCardDrag(list: HTMLElement | null, { cardSelector, handleSelector, onReorder, dataKey = 'path', disabled, dropSelector, onDrop, dragButtons }: Partial<DragOptions> = {}) {
  if (!list) return { consumeClickIfDragged: () => false };

  const readKey = (el?: HTMLElement | null) => (dataKey === 'id' ? el?.dataset?.id : el?.dataset?.path) || null;
  const isGridMode = () => {
    try {
      const st = getComputedStyle(list);
      if (st.display === 'flex' && st.flexDirection === 'row') return true;
      if (st.display !== 'grid') return false;
      const cols = st.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
      return cols.length > 1;
    } catch {
      return false;
    }
  };

  let dragKey: string | null = null;
  let started = false;
  let startX = 0;
  let startY = 0;
  let justDragged = false;

  const clearMark = () => {
    list.querySelectorAll('.drag-before, .drag-after, .drag-over').forEach((el) => {
      el.classList.remove('drag-before', 'drag-after', 'drag-over');
    });
  };

  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || dragKey) return;
    justDragged = false;
    if (handleSelector && !(e.target as Element).closest<HTMLElement>(handleSelector)) return;
    if (disabled?.()) return;
    const card = (e.target as Element).closest<HTMLElement>(cardSelector!);
    const key = readKey(card);
    if (!key) return;
    if (!dragButtons && (e.target as Element).closest<HTMLElement>('button, input, select, textarea, a')) return;
    dragKey = key;
    started = false;
    startX = e.clientX;
    startY = e.clientY;

    const move = (ev: PointerEvent) => {
      if (!dragKey || ev.pointerId !== e.pointerId) return;
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
      if (!started) {
        started = true;
        card!.classList.add('dragging');
      }
      const hitEl = document.elementFromPoint(ev.clientX, ev.clientY);
      const over = hitEl?.closest<HTMLElement>(cardSelector!);
      clearMark();
      const overKey = readKey(over);
      if (over && overKey && overKey !== dragKey) {
        const rect = over.getBoundingClientRect();
        const before = isGridMode()
          ? ev.clientX < rect.left + rect.width / 2
          : ev.clientY < rect.top + rect.height / 2;
        over.classList.add(before ? 'drag-before' : 'drag-after');
      } else if (dropSelector && onDrop) {
        const dropEl = hitEl?.closest<HTMLElement>(dropSelector);
        if (dropEl && list.contains(dropEl)) dropEl.classList.add('drag-over');
      }
    };
    const finish = (ev: PointerEvent | FocusEvent) => {
      if (ev.type !== 'blur' && (ev as PointerEvent).pointerId !== e.pointerId) return;
      window.removeEventListener('blur', finish);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      card!.classList.remove('dragging');
      const hitEl = started && ev.type === 'pointerup' && !disabled?.() && list.contains(card)
        ? document.elementFromPoint((ev as PointerEvent).clientX, (ev as PointerEvent).clientY) : null;
      const over = hitEl?.closest<HTMLElement>(cardSelector!);
      const mark = over?.classList.contains('drag-before') ? 'before' : 'after';
      const target = readKey(over);
      const dropEl = (!target && dropSelector && onDrop) ? hitEl?.closest<HTMLElement>(dropSelector) : null;
      clearMark();
      const src = dragKey;
      dragKey = null;
      if (!started) return; // 没动 = 普通点击
      justDragged = true;   // 随后的 click 让调用方忽略（松手不触发播放）
      if (target && target !== src && list.contains(over!)) onReorder!(src!, target, mark);
      else if (dropEl && list.contains(dropEl)) onDrop!(src!, dropEl);
    };
    window.addEventListener('blur', finish);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  });

  return {
    /** 拖拽结束后的一次 click 应被忽略（否则松手会触发卡片单击行为） */
    consumeClickIfDragged() {
      const v = justDragged;
      justDragged = false;
      return v;
    },
  };
}
