// 列表卡片拖拽排序：pointer 实现，不依赖 HTML5 DnD
//（Tauri 的 dragDropEnabled 会拦截 WebView2 的原生拖拽事件，HTML5 DnD 在卡片区不可靠）。
// 按下后移动超过 8px 进入拖拽，其他卡片上显示插入位置，松手回调 onReorder。

export function bindCardDrag(list, { cardSelector, onReorder }) {
  if (!list) return { consumeClickIfDragged: () => false };

  let dragPath = null;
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
    const card = e.target.closest(cardSelector);
    if (!card?.dataset.path) return;
    if (e.target.closest('button, input, select, textarea')) return; // 控件不触发拖拽
    dragPath = card.dataset.path;
    started = false;
    startX = e.clientX;
    startY = e.clientY;

    const move = (ev) => {
      if (!dragPath) return;
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 8) return;
      if (!started) {
        started = true;
        card.classList.add('dragging');
      }
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(cardSelector);
      clearMark();
      if (over && over.dataset.path && over.dataset.path !== dragPath) {
        const rect = over.getBoundingClientRect();
        over.classList.add(ev.clientY < rect.top + rect.height / 2 ? 'drag-before' : 'drag-after');
      }
    };
    const finish = (ev) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      card.classList.remove('dragging');
      const over = started ? document.elementFromPoint(ev.clientX, ev.clientY)?.closest(cardSelector) : null;
      const mark = over?.classList.contains('drag-before') ? 'before' : 'after';
      const target = over?.dataset.path || null;
      clearMark();
      const src = dragPath;
      dragPath = null;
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
