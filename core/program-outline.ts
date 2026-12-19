interface Group {
  groupKey: string | null; type: Item['type']; start: number; end: number; count: number;
  ids: Item['id'][]; icon: string; typeCls: string; title: string; eventId?: string; row?: HTMLElement;
}
import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'active' | 'staged' | 'selecting' | 'reveal' | 'activate' | 'rememberBatch' | 'save' | 'remove' | 'transfer'>;
interface Controls {
}
import { esc, fileName, toast } from './util.js';
import { getDisplayName } from './media-library.js';
import { bindCardDrag } from './list-drag.js';
import { openProgramActions, actionButton as button, showCardFeedback } from './program-card-actions.js';
import { standbyOnClick, previewProgram } from './program-standby.js';

const $ = <K extends string>(id: K) => document.getElementById(id) as
  K extends keyof Controls ? Controls[K] : HTMLElement;
let host: Bindings;
let groups: Group[] = [];
let byItem = new Map<Item['id'] | null, Group>();
let current: Group | null | undefined = null;
let staged: Group | null | undefined = null;
const locked = () => document.body.classList.contains('live-locked');
const canEdit = () => !locked() && !host.selecting();

/** 清理本地缓存路径里的 16 位哈希前缀，让目录名更干净直观 */
function cleanOutlineTitle(raw: string) {
  const s = String(raw || '').trim();
  if (!s) return '未命名';
  return s.replace(/^[0-9a-f]{12,24}_/i, '').trim() || s;
}

/**
 * 把节目单扁平条目按「连续同来源」聚合成左侧节目目录：
 * - 连续同 path 的 PPT/PDF 页 → 合并为 1 条（显示文稿名 + N页）
 * - 连续同 songId 的歌词段 → 合并为 1 条（显示歌名 + N段）
 * - 音频 / 视频 / 图片 / 圣经 / 空白页 → 独立 1 条
 */
function buildProgramOutline(items: Item[]) {
  const groups: Group[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    let groupKey = null;
    if ((it.type === 'ppt' || it.type === 'pdf') && it.path) {
      groupKey = `${it.type}:${it.path}`;
    } else if (it.type === 'lyrics' && it.songId) {
      groupKey = `lyrics:${it.songId}`;
    }

    const prev = groups[groups.length - 1];
    if (groupKey && prev && prev.groupKey === groupKey) {
      prev.end = i + 1;
      prev.count += 1;
      prev.ids.push(it.id);
      continue;
    }

    let icon = '•';
    let typeCls = '';
    let title = '';
    if (it.type === 'ppt') {
      icon = 'P';
      typeCls = 't-ppt';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PPT');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'pdf') {
      icon = 'PDF';
      typeCls = 't-pdf';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PDF');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'lyrics') {
      const isBibleSec = /^经文/.test(String(it.sectionLabel || '')) || /^\s*\[经文/m.test(String(it.text || ''));
      icon = isBibleSec ? '经' : '词';
      typeCls = isBibleSec ? 't-bible' : 't-lyrics';
      const rawName = String(it.name || '歌词').replace(/\s*·\s*(歌名|歌名页|T\s*封面|T\s*歌名页|第\d+段|V\d*\s*主歌|C\d*\s*副歌|经文\s*\d*).*$/i, '');
      title = cleanOutlineTitle(rawName || it.name || '歌词');
    } else if (it.type === 'video') {
      icon = '▶';
      typeCls = 't-video';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '视频'));
    } else if (it.type === 'audio') {
      icon = '♪';
      typeCls = 't-audio';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '音乐'));
    } else if (it.type === 'image') {
      icon = '图';
      typeCls = 't-image';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '图片'));
    } else if (it.type === 'bible') {
      icon = '经';
      typeCls = 't-bible';
      title = String(it.name || it.ref || '经文').trim();
    } else {
      icon = '页';
      typeCls = 't-blank';
      title = String(it.name || '空白页').trim();
    }

    groups.push({
      groupKey,
      type: it.type,
      start: i,
      end: i + 1,
      count: 1,
      ids: [it.id],
      icon,
      typeCls,
      title,
    });
  }
  return groups;
}

function paint(g?: Group | null) {
  if (!g) return;
  const active = current === g;
  const pending = staged === g;
  const page = active ? g.ids.indexOf(host.active() as Item['id']) + 1 : 0;
  const range = g.count === 1 ? `#${g.start + 1}` : `#${g.start + 1}–${g.end}`;
  const idle = g.count > 1 ? `${g.count} 页 · ${range}` : range;
  const info = active ? (g.count > 1 ? `当前 ${page}/${g.count}` : '当前') : pending ? range : idle;
  const badge = g.row!.querySelector<HTMLElement>('.pg-outline-badge')!;
  badge.textContent = pending ? info + ' · 预选' : info;
  g.row!.classList.toggle('is-active', active);
  g.row!.classList.toggle('is-staged', pending);
  const link = g.row!.querySelector<HTMLElement>('.pg-outline-jump')!;
  if (active) link.setAttribute('aria-current','step');
  else link.removeAttribute('aria-current');
  link.title = `${g.title}　${idle}\n单击定位${active ? '当前页' : '第一页'} · Alt+单击预选第一页`;
}

// 翻页只更新前后两组，保留目录滚动位置、焦点和已打开的菜单。
export function syncOutline(follow = false) {
  if (!host) return;
  const prev = current, prevStaged = staged;
  current = byItem.get(host.active());
  staged = byItem.get(host.staged().id);
  for (const g of new Set([prev, prevStaged, current, staged])) paint(g);
  if (follow && current && prev !== current && !$('pg-card-actions')) {
    current.row!.scrollIntoView({block:'nearest'});
  }
}

function valid(g: Group) {
  // 新建目标场次也会重绘目录。核对原场次及整组 ID，避免旧菜单误改另一组。
  const now = byItem.get(g.ids[0]);
  return now?.eventId === g.eventId && host.curEvent()?.id === g.eventId &&
    now!.start === g.start && now!.count === g.count && g.ids.every((id,i) => id === now!.ids[i]);
}

function move(g: Group | undefined, target: Group | undefined, after: boolean) {
  if (!canEdit() || !g || !target || !valid(g) || !valid(target) || target === g) return;
  const ev = host.curEvent()!;
  const to = (after ? target.end : target.start) - (target.start > g.start ? g.count : 0);
  if (to === g.start) return;
  const picked = ev.items.slice(g.start, g.end);
  host.rememberBatch(`调整「${g.title}」顺序`, ev, picked, true);
  ev.items.splice(g.start, g.count);
  ev.items.splice(to, 0, ...picked);
  host.save();
  const row = byItem.get(g.ids[0])?.row;
  row?.scrollIntoView({block:'nearest'});
  showCardFeedback(row!, 'pg-moved');
}

function first(g: Group, play: boolean) {
  if (!valid(g) || host.selecting()) return;
  host.reveal(g.ids[0]);
  if (play) host.activate(host.curEvent()!.items[g.start]);
  else previewProgram(g.ids[0]);
}

function menu(g: Group) {
  if (!valid(g)) return;
  const i = groups.indexOf(g), last = groups.length - 1;
  const firstItem = host.curEvent()!.items[g.start];
  const docPath = ['ppt','pdf'].includes(g.type!) && firstItem?.path;
  const mediaPath = ['video','audio','image'].includes(g.type!) && firstItem?.path;
  const replaceBtnLabel = docPath ? '替换整份文稿…'
    : g.type === 'video' ? '替换视频…'
      : g.type === 'audio' ? '替换音乐…'
        : g.type === 'image' ? '替换图片…' : '';
  const options = `<div class="pg-card-options">
    ${button('locate','定位第一页')}${button('preview','预选第一页',host.selecting())}
    ${button('play','立即播放第一页',host.selecting())}
  </div>` + (canEdit() ? `<div class="pg-card-options order">
    ${button('up','↑　上移整组',i === 0)}${button('down','↓　下移整组',i === last)}
    ${button('top','移到最前',i === 0)}${button('bottom','移到最后',i === last)}
  </div><div class="pg-card-options">
    ${button('move','移动到其他场…')}${button('copy','复制到其他场…')}
    ${(docPath || mediaPath) ? button('replace',replaceBtnLabel) : ''}
  </div>${button('del',`移除整组（${g.count} 项）…`)}` :
    `<p>${locked() ? '现场已锁定' : '多选中'}，不能调整整组节目</p>`);
  openProgramActions(g.row!.querySelector<HTMLElement>('[data-op="more"]')!, `第 ${i+1} 组　${g.title}`, options, op => {
    if (!valid(g)) return toast('节目目录已更新，请重新选择');
    if (op === 'locate') return host.reveal(g.ids[0]);
    if (op === 'preview' || op === 'play') return first(g, op === 'play');
    if (!canEdit()) return;
    switch (op) {
      case 'up': return move(g, groups[i-1], false);
      case 'down': return move(g, groups[i+1], true);
      case 'top': return move(g, groups[0], false);
      case 'bottom': return move(g, groups[last], true);
      case 'move': case 'copy': return host.transfer(g, op === 'copy', () => valid(g) && canEdit());
      case 'del': return host.remove(g, () => valid(g) && canEdit());
      case 'replace':
        if (docPath) document.dispatchEvent(new CustomEvent('sp:request-replace-doc', {detail:{oldPath:docPath}}));
        else if (mediaPath && firstItem?.id) document.dispatchEvent(new CustomEvent('sp:request-replace-media', {detail:{itemId:firstItem.id}}));
    }
  });
}

export function initProgramOutline(options: Bindings) {
  host = options;
  const box = $('pg-outline');
  const drag = bindCardDrag(box, {
    cardSelector: '.pg-outline-row', handleSelector: '.pg-outline-grip', dataKey: 'id',
    disabled: () => !canEdit() || groups.length < 2,
    onReorder: (src, target, where) => move(byItem.get(src), byItem.get(target), where === 'after'),
  });
  const groupAt = (e: MouseEvent) => byItem.get((e.target as Element).closest<HTMLElement>('.pg-outline-row')?.dataset.id);
  box.addEventListener('click', e => {
    const g = groupAt(e);
    if (!g || drag.consumeClickIfDragged()) return;
    if ((e.target as Element).closest<HTMLElement>('[data-op="more"]')) return menu(g);
    if ((e.target as Element).closest<HTMLElement>('.pg-outline-grip')) return;
    if (e.detail) (e.target as Element).closest<HTMLElement>('button')?.blur();
    if (e.altKey) first(g, false);
    else host.reveal(g === current ? host.active() : g.ids[0]);
  });
  box.addEventListener('dblclick', e => {
    const g = groupAt(e);
    if (!g || !(e.target as Element).closest<HTMLElement>('.pg-outline-jump') || e.altKey) return;
    // 现场锁和筹备期间，连续点名称不会让大屏突然回到第一页。
    first(g, !locked() && !standbyOnClick());
  });
  box.addEventListener('contextmenu', e => {
    const g = groupAt(e);
    if (!g) return;
    e.preventDefault();
    e.stopPropagation();
    menu(g);
  });
  document.addEventListener('sp:standby-changed', () => {
    const prev = staged;
    staged = byItem.get(host.staged().id);
    paint(prev);
    if (prev !== staged) paint(staged);
  });
}

export function renderProgramOutline(ev?: Show) {
  const box = $('pg-outline');
  if (!box || !host) return;
  groups = buildProgramOutline(ev?.items || []);
  current = staged = null;
  byItem = new Map();
  $('pg-outline-count').textContent = `${groups.length} 组`;
  if (!groups.length) {
    box.innerHTML = '<div class="empty-tip"><svg class="ui-icon" aria-hidden="true"><use href="#ic-list"/></svg>添加节目后，可在这里<br>定位或调整整组节目</div>';
    return;
  }
  box.innerHTML = groups.map(g => `
    <div class="pg-outline-row" data-id="${esc(g.ids[0])}">
      <span class="pg-outline-grip" title="拖动调整整组顺序" aria-hidden="true">⠿</span>
      <button type="button" class="pg-outline-jump">
        <span class="pg-outline-name">${esc(g.title)}</span>
        <span class="pg-outline-meta"><span class="pg-outline-ic ${g.typeCls}">${esc(g.icon)}</span>
        <span class="pg-outline-badge"></span></span>
      </button>
      <button type="button" data-op="more" aria-haspopup="dialog" title="整组操作" aria-label="${esc(g.title)} · 整组操作">•••</button>
    </div>`).join('');
  groups.forEach((g,i) => {
    g.eventId = ev!.id;
    g.row = box.children[i] as HTMLElement;
    for (const id of g.ids) byItem.set(id, g);
    paint(g);
  });
  syncOutline();
}
