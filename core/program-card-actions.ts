import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import { esc } from './util.js';

// 固定在画面之外，避免鼠标移入时在落点下方出现新按钮。
export const cardTools = `<div class="pg-card-tools">
  <button type="button" data-op="play" title="播放" aria-label="播放">▶</button>
  <button type="button" data-op="more" title="更多操作 · 编辑、排序、移除" aria-label="更多操作" aria-haspopup="dialog">•••</button>
</div>`;

// 菜单关闭后，第二击可能落在刚移来的节目、序号或确认框上。
// WebView2 拦住 click 后仍会发出独立的 dblclick，两个事件都要处理。
export function guardRepeatClick(click: MouseEvent) {
  if (!click.detail) return;
  const block = (e: MouseEvent) => {
    // 重新打开并选歌后，确认按钮仍在相同坐标，属于新一轮操作。
    if ((e.target as Element).closest('[data-op="more"], #pg-card-actions, #room-song[open]')) return;
    if (!e.detail || Math.hypot(e.clientX - click.clientX, e.clientY - click.clientY) > 9) return;
    if (e.detail === 1 && e.timeStamp - click.timeStamp > 330) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  document.addEventListener('click', block, true);
  document.addEventListener('dblclick', block, true);
  setTimeout(() => {
    document.removeEventListener('click', block, true);
    document.removeEventListener('dblclick', block, true);
  }, 750);
}

export const actionButton = (op: string, label: string, disabled = false) =>
  `<button type="button" data-op="${op}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;

export function openCardActions(anchor: HTMLElement, item: Item, index: number, total: number, run: (op: string) => void) {
  const locked = document.body.classList.contains('live-locked');
  const doc = ['ppt', 'pdf'].includes(item.type!);
  const editable = item.blankKind !== 'prayer' && (doc || ['bible', 'blank', 'lyrics'].includes(item.type!));
  const relink = item.path && (doc || ['audio', 'video', 'image'].includes(item.type!));
  const button = actionButton;
  const replaceLabel = doc ? '替换整份文稿'
    : item.type === 'video' ? '替换视频'
      : item.type === 'audio' ? '替换音乐'
        : item.type === 'image' ? '替换图片'
          : '重选文件';
  openProgramActions(anchor, `#${index+1}　${item.name || item.title || '未命名节目'}`, `
    <div class="pg-card-options">
      ${button('note','编辑备注')}${button('cue','定时开播')}
      ${button('chapter',item.chapterTitle?'编辑目录…':'设为目录…',locked)}
      ${editable ? button('edit','编辑内容') : ''}
      ${relink ? button('replace',replaceLabel,locked) : ''}
      ${button('insert-after','在此后插入文件…',locked)}
      ${button('insert-lyrics','插入歌词…',locked)}
    </div>
    ${locked ? '<p>现场已锁定，不能调序或移除</p>' :
      `<div class="pg-card-options order">
        ${button('up','↑　上移一位',index === 0)}${button('down','↓　下移一位',index === total-1)}
        ${button('position','移到指定位置…',total < 2)}
      </div>
      ${button('del','从节目单移除')}`}`, run);
}

export function openProgramActions(anchor: HTMLElement, title: string, options: string, run: (op: string) => void) {
  if (document.getElementById('pg-card-actions')) return;
  const panel = document.createElement('dialog');
  panel.id = 'pg-card-actions';
  panel.setAttribute('aria-labelledby', 'pg-card-title');
  panel.innerHTML = `<header><span id="pg-card-title" title="${esc(title)}">${esc(title)}</span>
      <button type="button" data-op="close" aria-label="关闭" autofocus>×</button></header>${options}`;
  document.body.append(panel);
  const close = (click?: MouseEvent) => {
    if (click) guardRepeatClick(click);
    panel.close();
    panel.remove();
    anchor.removeAttribute('aria-expanded');
    if (click?.detail) anchor.blur();
  };
  panel.addEventListener('cancel', e => { e.preventDefault(); close(); });
  panel.addEventListener('click', e => {
    const btn = (e.target as Element).closest('button');
    if (!btn) {
      const r = panel.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close(e);
      return;
    }
    const op = btn.dataset.op;
    close(e);
    if (op !== 'close') run(op!);
  });
  // 让键盘只操作弹层，避免 Enter、空格或 Esc 传到走台快捷键。
  panel.addEventListener('keydown', e => {
    if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
    e.stopPropagation();
    e.preventDefault();
    const buttons = [...panel.querySelectorAll<HTMLElement>('button:enabled')];
    const step = e.key === 'ArrowDown' ? 1 : -1;
    buttons[(buttons.indexOf(document.activeElement as HTMLElement) + step + buttons.length) % buttons.length].focus();
  });
  const rect = anchor.getBoundingClientRect();
  anchor.setAttribute('aria-expanded','true');
  panel.showModal();
  const w = panel.offsetWidth, h = panel.offsetHeight;
  let left = Math.min(innerWidth - w - 8, Math.max(8, rect.right - w));
  // 菜单尽量避开原点击点，连续点击不会直接选中排序或移除。
  let top = rect.bottom + 8 + h <= innerHeight - 8 ? rect.bottom + 8 : rect.top - h - 8;
  if (top < 8) {
    if (rect.left >= w + 16) left = rect.left - w - 8;
    else if (rect.right + w + 16 <= innerWidth) left = rect.right + 8;
    top = Math.min(innerHeight - h - 8, rect.top - h / 2);
  }
  panel.style.left = left + 'px';
  panel.style.top = Math.max(8,top) + 'px';
}

export function showCardFeedback(row: (HTMLElement & {_pgFeedback?: number}) | null, cls: string) {
  if (!row) return;
  row.classList.remove('pg-taken','pg-moved');
  void row.offsetWidth;
  row.classList.add(cls);
  clearTimeout(row._pgFeedback);
  row._pgFeedback = setTimeout(() => row.classList.remove('pg-taken','pg-moved'), 750);
}
