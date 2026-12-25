import type {ProgramItem, ProgramEvent} from './program-store.js';
import {expandLyricSongToProgramItems, getLibrarySongsSnapshot, type LibrarySong} from './lyrics-show.js';
import {buildProgramOutline, groupRange} from './program-groups.js';
import {pickerThumbs} from './program-picker-thumbs.js';
import {guardRepeatClick} from './program-card-actions.js';
import {esc, toast} from './util.js';

interface Target {
  events(): ProgramEvent[];
  genId(): string;
  current: ProgramEvent;
  sermon: number;
  songs: LibrarySong[];
  label: string;
  caption(item: ProgramItem): string;
  commit(event: ProgramEvent, pages: ProgramItem[], at: number, reveal: boolean): number;
}

// 使用独立的候选场次和选中项，不调用走台的定位、预选或切场操作。
export function openSongTarget(host: Target) {
  if (document.getElementById('song-target')) return;
  const shows = host.events().slice();
  const dialog = document.createElement('dialog');
  dialog.id = 'song-target';
  dialog.className='program-picker';
  dialog.setAttribute('aria-labelledby','song-target-title');
  dialog.innerHTML = `
    <header><div><strong id="song-target-title">加入节目单</strong><span></span></div>
      <label>目标场次 <select aria-label="目标场次"></select></label></header>
    <main><aside><h3>节目目录</h3><nav aria-label="节目目录"></nav></aside>
      <section><h3>节目单预览 <small>选择一项，再选插入位置</small></h3>
      <div class="st-grid"></div></section></main>
    <footer><div class="st-side"><button data-side="before">插到之前</button><button data-side="after">插到之后</button></div>
      <span role="status"></span><button data-cancel>取消</button><button data-confirm>确认插入</button></footer>`;
  const get = (selector:string) => dialog.querySelector<HTMLElement>(selector)!;
  const select = dialog.querySelector('select')!;
  const nav = get('nav'), grid = get('.st-grid'), status = get('[role=status]');
  const sides = dialog.querySelectorAll<HTMLButtonElement>('[data-side]');
  const confirm = get('[data-confirm]') as HTMLButtonElement;
  get('header span').textContent = host.label;
  shows.forEach((ev,i) => select.add(new Option(`${ev.name || '未命名'} · ${ev.items.length} 项`,String(i))));
  select.selectedIndex = shows.indexOf(host.current);
  let event: ProgramEvent, items: ProgramItem[], groups: ReturnType<typeof buildProgramOutline>;
  let index = -1, before = false;
  const at = () => index < 0 ? 0 : index + (before ? 0 : 1);
  const title = (item:ProgramItem) => {
    const page = item.type === 'pdf' || item.type === 'ppt' ? `${item.type.toUpperCase()} 第 ${(item.page ?? 0)+1} 页 · ` : '';
    return page + host.caption(item);
  };

  const thumbs=pickerThumbs(dialog,grid);
  function choose(i:number) {
    index=i;
    const group = groups.findIndex(g=>i>=g.start && i<g.end);
    for(const [box,n] of [[nav,group],[grid,i]] as const) {
      box.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
      const active=box.children[n];
      active?.setAttribute('aria-pressed','true');
      active?.scrollIntoView({block:'nearest'});
    }
    grid.dataset.side = before ? 'before' : 'after';
    sides.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.side===grid.dataset.side)));
    const pos = at();
    const hint = index < 0 ? '空节目单，插入到开头' :
      `第 ${index+1} 项${before?'前':'后'} · ${title(items[index])}`;
    status.textContent = event===host.current && host.sermon===pos ? '证道后 · '+hint : hint;
    status.title = status.textContent;
  }
  function render() {
    event=shows[select.selectedIndex];
    items=event.items.slice();
    groups=buildProgramOutline(items);
    confirm.disabled=false;
    nav.innerHTML=groups.map(g=>`<button title="${esc(g.title)}"><b>${esc(g.icon)}</b><span>${esc(g.title)}</span>
      <small>${groupRange(g)}</small></button>`).join('');
    grid.innerHTML=items.map((item,i)=>`<button title="${esc(title(item))}">
      <div class="pg-thumb" data-index="${i}" aria-hidden="true"></div>
      <span>#${i+1}　${esc(title(item))}</span></button>`).join('');
    if (!items.length) grid.innerHTML='<p>暂无节目，歌词将作为第一项。</p>';
    get('.st-side').hidden=!items.length;
    thumbs(items);
    before=false;
    choose(event===host.current && host.sermon>0 ? host.sermon-1 : items.length-1);
  }
  function bind(box:HTMLElement, click:(n:number)=>void) {
    box.onclick=e=>{
      const button=(e.target as Element).closest('button');
      if(button) click(Array.prototype.indexOf.call(box.children,button));
    };
  }
  bind(nav,i=>choose(before ? groups[i].start : groups[i].end-1));
  bind(grid,choose);
  sides.forEach(btn=>btn.onclick=()=>{before=btn.dataset.side==='before';choose(index);});
  select.onchange=render;
  get('[data-cancel]').onclick=()=>dialog.close();
  dialog.onclose=()=>{thumbs();dialog.remove();};
  confirm.onclick=e=>{
    if (!dialog.open || confirm.disabled) return;
    if (document.body.classList.contains('live-locked')) {
      status.textContent='现场已锁定，请先解锁';
      return;
    }
    const library = new Set(getLibrarySongsSnapshot());
    if (!host.events().includes(event) || items.length!==event.items.length ||
        items.some((item,i)=>event.items[i]!==item) || host.songs.some(song=>!library.has(song))) {
      confirm.disabled=true;
      status.textContent='节目单或歌词已变动，请重新打开';
      return;
    }
    const pos=at();
    const pages=host.songs.flatMap(song=>expandLyricSongToProgramItems(song,undefined,
      event===host.current && host.sermon===pos
        ? {responseGroup:host.genId(),responseTitle:song.title}
        : {servicePart:items[index]?.servicePart}));
    confirm.disabled=true;
    guardRepeatClick(e);
    host.commit(event,pages,pos,false);
    dialog.close();
    toast(`已插入「${event.name}」第 ${pos+1} 项起，共 ${pages.length} 页歌词 · 可撤销`,3500);
  };
  document.body.append(dialog);
  dialog.showModal();
  render();
}
