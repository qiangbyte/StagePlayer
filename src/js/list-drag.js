// 列表卡片拖拽排序：pointer 实现，不依赖 HTML5 DnD
//（Tauri 的 dragDropEnabled 会拦截 WebView2 的原生拖拽事件，HTML5 DnD 在卡片区不可靠）。
// 按下后移动超过 8px 进入拖拽，其他卡片上显示插入位置，松手回调 onReorder。

/**
 * @param {HTMLElement} list
 * @param {{ cardSelector: string, onReorder: (src: string, target: string, where: 'before'|'after') => void, dataKey?: 'path'|'id', disabled?: () => boolean }} opts
 */
export function bindCardDrag(list, { cardSelector, onReorder, dataKey = 'path', disabled } = {}) {
  if (!list) return { consumeClickIfDragged: () => false };

  const readKey = (el) => (dataKey === 'id' ? el?.dataset?.id : el?.dataset?.path) || null;
  const isGridMode = () => {
    try {
      const st = getComputedStyle(list);
      if (st.display !== 'grid') return false;
      const cols = st.gridTemplateColumns.trim().split(/\s+/).filter(Boolean);
      return cols.length > 1;
    } catch {
      return false;
    }
  };

  let dragKey = null;
  let started = false;
  let startX = 0;
  let startY = 0;
  let justDragged = false;

  const clearMark = () => {
    list.querySelectorAll('.drag-before, .drag-after').forEach((el) => {
      el.classList.remove('drag-before', 'drag-after');
    });
  };

  list.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (disabled?.()) return;
    const card = e.target.closest(cardSelector);
    const key = readKey(card);
    if (!key) return;
    if (e.target.closest('button, input, select, textarea, a')) return; // 控件不触发拖拽
    dragKey = key;
    started = false;
    startX = e.clientX;
    startY = e.clientY;

    const move = (ev) => {
      if (!dragKey) return;
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
      if (!started) {
        started = true;
        card.classList.add('dragging');
      }
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(cardSelector);
      clearMark();
      const overKey = readKey(over);
      if (over && overKey && overKey !== dragKey) {
        const rect = over.getBoundingClientRect();
        const before = isGridMode()
          ? ev.clientX < rect.left + rect.width / 2
          : ev.clientY < rect.top + rect.height / 2;
        over.classList.add(before ? 'drag-before' : 'drag-after');
      }
    };
    const finish = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      card.classList.remove('dragging');
      const over = started ? document.elementFromPoint(ev.clientX, ev.clientY)?.closest(cardSelector) : null;
      const mark = over?.classList.contains('drag-before') ? 'before' : 'after';
      const target = readKey(over);
      clearMark();
      const src = dragKey;
      dragKey = null;
      if (!started) return; // 没动 = 普通点击
      justDragged = true;   // 随后的 click 让调用方忽略（松手不触发播放）
      if (target && target !== src) onReorder(src, target, mark);
    };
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
