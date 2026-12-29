import {buildProgramOutline, groupRange, type Group} from './program-groups.js';
import {openLyricTheme} from './program-lyric-theme.js';
import {openArrange} from './program-arrange.js';
import {editChapters} from './program-chapters.js';
import {pushUndo} from './undo.js';
import type { ProgramItem as Item, ProgramEvent as Show } from './program-store.js';
import type { Host } from './program.js';
type Bindings = Pick<Host, 'curEvent' | 'active' | 'staged' | 'selecting' | 'reveal' | 'activate' | 'rememberBatch' | 'renderItems' | 'save' | 'remove' | 'transfer'>;
interface Controls {
}
import { esc, toast } from './util.js';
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

function paint(g?: Group | null) {
  if (!g) return;
  const active = current === g;
  const pending = staged === g;
  const page = active ? g.ids.indexOf(host.active() as Item['id']) + 1 : 0;
  const range = g.count === 1 ? `#${g.start + 1}` : `#${g.start + 1}–${g.end}`;
  const doc = g.type==='ppt'||g.type==='pdf';
  const idle = doc ? groupRange(g)+' · '+range : g.count>1 ? `${g.count} 段 · ${range}` : range;
  const info = !active ? idle : doc ? `当前 P${g.firstPage+page} · ${groupRange(g)}`
    : g.count>1 ? `当前 ${page}/${g.count}` : '当前';
  const badge = g.row!.querySelector<HTMLElement>('.pg-outline-badge')!;
  badge.textContent = pending ? info + ' · 预选' : info;
  g.row!.classList.toggle('is-active', active);
  g.row!.classList.toggle('is-staged', pending);
  const link = g.row!.querySelector<HTMLElement>('.pg-outline-jump')!;
  if (active) link.setAttribute('aria-current','step');
  else link.removeAttribute('aria-current');
  link.title = `${g.title}　${idle}\n单击定位${active && !host.curEvent()?.items[g.start]?.chapterTitle ? '当前页' : '第一页'} · Alt+单击预选第一页`;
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
  </div>` + (canEdit()&&g.type==='lyrics'&&host.curEvent()!.items.slice(g.start,g.end).every(it=>it.type==='lyrics')
    ? '<div class="pg-card-options">'+button('lyric-theme','歌词主题…')+'</div>':'') + (canEdit() ? `<div class="pg-card-options order">
    ${button('up','↑　上移整组',i === 0)}${button('down','↓　下移整组',i === last)}
    ${button('top','移到最前',i === 0)}${button('bottom','移到最后',i === last)}
  </div><div class="pg-card-options">
    ${button('move','移动到其他场…')}${button('copy','复制到其他场…')}
    ${button('insert-after','在此组后插入文件…')}
    ${button('insert-lyrics','插入歌词…')}
    ${button('chapter',firstItem.chapterTitle?'编辑目录…':'自定义目录…')}
    ${(docPath || mediaPath) ? button('replace',replaceBtnLabel) : ''}
  </div>${button('del',`移除整组（${g.count} 项）…`)}` :
    `<p>${locked() ? '现场已锁定' : '多选中'}，不能调整整组节目</p>`);
  openProgramActions(g.row!.querySelector<HTMLElement>('[data-op="more"]')!, `第 ${i+1} 组　${g.title}`, options, op => {
    if (!valid(g)) return toast('节目目录已更新，请重新选择');
    if (op === 'locate') return host.reveal(g.ids[0]);
    if (op === 'preview' || op === 'play') return first(g, op === 'play');
    if (!canEdit()) return;
    switch (op) {
      case 'lyric-theme': {
        const ev=host.curEvent()!;
        const items=ev.items.slice(g.start,g.end);
        return openLyricTheme(g.title,items,theme=>{
          if(!valid(g)||host.curEvent()!==ev||!canEdit()||items.some((item,n)=>ev.items[g.start+n]!==item)){
            toast('节目组已变化或现场已锁定，请重新打开');return false;
          }
          // 替换节目行，已推送和正在跟唱的条目仍保留原有样式。
          const before=ev.items;
          ev.items=before.map((item,n)=>n>=g.start&&n<g.end?{...item,lyricTheme:theme}:item);
          if(!host.save({soft:true})){ev.items=before;host.save({soft:true});return false;}
          host.renderItems({soft:false});
          return true;
        });
      }
      case 'chapter': return editChapters(host.curEvent()!,firstItem,host.curEvent,host.save);
      case 'up': return move(g, groups[i-1], false);
      case 'down': return move(g, groups[i+1], true);
      case 'top': return move(g, groups[0], false);
      case 'bottom': return move(g, groups[last], true);
      case 'move': case 'copy': return host.transfer(g, op === 'copy', () => valid(g) && canEdit());
      case 'insert-after': case 'insert-lyrics':
        document.dispatchEvent(new CustomEvent('sp:request-insert-after', {detail:{itemId:g.ids[g.ids.length - 1], lyrics:op==='insert-lyrics'}}));
        return;
      case 'del': return host.remove(g, () => valid(g) && canEdit());
      case 'replace':
        if (docPath) document.dispatchEvent(new CustomEvent('sp:request-replace-doc', {detail:{oldPath:docPath}}));
        else if (mediaPath && firstItem?.id) document.dispatchEvent(new CustomEvent('sp:request-replace-media', {detail:{itemId:firstItem.id}}));
    }
  });
}

export function initProgramOutline(options: Bindings) {
  host = options;
  $('pg-arrange').onclick=()=>{
    if (!canEdit()) return toast('请先解除现场锁并退出多选');
    const ev=host.curEvent();
    if (!ev?.items.length) return toast('请先添加节目');
    openArrange(ev,host.active(),next=>{
      if (!canEdit() || host.curEvent()!==ev) return false;
      const before=ev.items.slice();
      const previous=new Map(before.map(it=>[it.id,it]));
      const added=new Set(next.filter(it=>!previous.has(it.id)).map(it=>it.id));
      pushUndo('快速编排',()=>{
        const now=new Map(ev.items.map(it=>[it.id,it]));
        const restored=before.filter(it=>now.has(it.id)).map(it=>{
          const current=now.get(it.id)!;
          return {...current,planSec:it.planSec,skipped:it.skipped,chapterTitle:it.chapterTitle,chapterColor:it.chapterColor};
        });
        ev.items=[...restored,...ev.items.filter(it=>!previous.has(it.id)&&!added.has(it.id))];
        host.save();
      });
      ev.items=next;
      host.save();
      return true;
    });
  };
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
    else host.reveal(g === current && !host.curEvent()?.items[g.start]?.chapterTitle ? host.active() : g.ids[0]);
  });
  box.addEventListener('dblclick', e => {
    const g = groupAt(e);
    if (!g || !(e.target as Element).closest<HTMLElement>('.pg-outline-jump') || e.altKey ||
        host.curEvent()?.items[g.start]?.chapterTitle) return;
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
        <span class="pg-outline-name">${ev?.items[g.start]?.chapterTitle?'<b aria-label="自定义目录">◆ </b>':''}${esc(g.title)}</span>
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
