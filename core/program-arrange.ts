import type {ProgramEvent, ProgramItem} from './program-store.js';
import {buildProgramOutline, groupRange} from './program-groups.js';
import {pickerThumbs} from './program-picker-thumbs.js';
import {esc, toast} from './util.js';

// 仅编辑顺序草稿，保留每一项的身份、备注、播放设置和当前走台位置。
export function openArrange(ev:ProgramEvent, active:ProgramItem['id'] | null, apply:(next:ProgramItem[])=>boolean) {
  if(document.getElementById('pg-arranger')) return;
  const original=ev.items.slice();
  const items=original.slice();
  let groups=buildProgramOutline(items);
  let start=Math.max(0,items.findIndex(it=>it.id===active)), end=start+1, anchor=start;
  const history:{start:number;end:number;to:number}[]=[];
  const dialog=document.createElement('dialog');
  dialog.id='pg-arranger';
  dialog.className='program-picker';
  dialog.setAttribute('aria-labelledby','arrange-title');
  dialog.innerHTML=`
    <header><div><strong id="arrange-title">快速编排</strong><span></span></div>
      <button data-undo>撤回上一步</button></header>
    <main><aside><h3>点目录选整组</h3><nav aria-label="节目目录"></nav></aside>
    <section><h3>顺序预览<small>点缩略图选单项，按住 Shift 再点可连选</small></h3>
    <div class="st-grid"></div></section></main>
    <div class="arrange-tools">
      <label>节目序号 <input type="number" aria-label="起始序号" min="1" max="${items.length}"> 至
      <input type="number" aria-label="结束序号" min="1" max="${items.length}"></label>
      <button data-up title="移到上一组之前">↑ 上移一组</button><button data-down title="移到下一组之后">↓ 下移一组</button>
      <select aria-label="移动位置"></select><button data-move>移动</button>
    </div>
    <footer><span role="status"></span><button data-cancel>取消</button><button data-confirm>应用编排</button></footer>`;
  const get=(selector:string)=>dialog.querySelector<HTMLElement>(selector)!;
  const btn=(name:string)=>dialog.querySelector<HTMLButtonElement>('[data-'+name+']')!;
  const nav=get('nav'),grid=get('.st-grid'),status=get('[role=status]');
  const target=dialog.querySelector('select')!;
  const [from,through]=dialog.querySelectorAll('input');
  const thumbs=pickerThumbs(dialog,grid);
  let names:string[]=[];
  function choose(a:number,b:number) {
    start=a; end=b;
    from.value=String(a+1); through.value=String(b);
    for(const [i,node] of Array.from(grid.children).entries())
      node.setAttribute('aria-pressed',String(i>=a && i<b));
    groups.forEach((g,i)=>nav.children[i].setAttribute('aria-pressed',String(g.end>a && g.start<b)));
    nav.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
    grid.children[a].scrollIntoView({block:'nearest'});
    btn('up').disabled=a===0;
    btn('down').disabled=b===items.length;
    btn('undo').disabled=!history.length;
    btn('confirm').disabled=items.every((it,i)=>it===original[i]);
    target.innerHTML='<option value="">移到指定位置…</option>'+
      (a?'<option value="0">节目单开头</option>':'')+
      names.map((name,i)=>i+1>=a && i<b?'':`<option value="${i+1}">#${i+1}　${esc(name)} 之后</option>`).join('');
    btn('move').disabled=true;
    status.textContent=`已选 ${b-a} 项 · ${a===0?'开头':'#'+a+' 之后'} → ${b===items.length?'末尾':'#'+(b+1)+' 之前'}`+
      (btn('confirm').disabled?'':'　·　尚未应用');
  }
  function render() {
    groups=buildProgramOutline(items);
    get('header span').textContent=`${ev.name} · ${groups.length} 组 · ${items.length} 项`;
    names=[];
    nav.innerHTML=groups.map(g=>{
      for(let i=g.start;i<g.end;i++) {
        const it=items[i];
        const prefix=it.type==='pdf'||it.type==='ppt'?'P'+((it.page??0)+1):it.sectionLabel;
        names.push((prefix?prefix+' · ':'')+g.title);
      }
      return `<button title="${esc(g.title)}"><b>${esc(g.icon)}</b><span>${esc(g.title)}</span>
        <small>${groupRange(g)}</small></button>`;
    }).join('');
    grid.innerHTML=names.map((name,i)=>`<button title="${esc(name)}">
      <div class="pg-thumb" data-index="${i}" aria-hidden="true"></div>
      <span>#${i+1}　${esc(name)}</span></button>`).join('');
    thumbs(items);
    anchor=start;
    choose(start,end);
  }
  function move(boundary:number) {
    if(boundary>=start && boundary<=end) return;
    const count=end-start, to=boundary<start?boundary:boundary-count;
    history.push({start,end,to});
    const block=items.splice(start,count);
    items.splice(to,0,...block);
    start=to; end=to+count;
    render();
  }
  btn('undo').onclick=()=>{
    const step=history.pop();
    if(!step) return;
    start=step.start; end=step.end;
    const block=items.splice(step.to,end-start);
    items.splice(start,0,...block);
    render();
  };
  btn('up').onclick=()=>move(groups.find(g=>g.end>=start)!.start);
  btn('down').onclick=()=>move(groups.find(g=>g.end>end)!.end);
  target.onchange=()=>{btn('move').disabled=!target.value;};
  btn('move').onclick=()=>move(Number(target.value));
  for(const input of [from,through]) input.onchange=()=>{
    const a=from.valueAsNumber,b=through.valueAsNumber;
    if(!Number.isInteger(a)||!Number.isInteger(b)||a<1||b<1||a>items.length||b>items.length) {
      choose(start,end);
      status.textContent='请输入有效的节目序号';
      return;
    }
    anchor=a-1;
    if(a>b) choose(input.valueAsNumber-1,input.valueAsNumber);
    else choose(a-1,b);
  };
  nav.onclick=e=>{
    const button=(e.target as Element).closest('button');
    if(!button) return;
    const g=groups[Array.prototype.indexOf.call(nav.children,button)];
    anchor=g.start;
    choose(g.start,g.end);
  };
  grid.onclick=e=>{
    const button=(e.target as Element).closest('button');
    if(!button) return;
    const i=Array.prototype.indexOf.call(grid.children,button);
    if(!e.shiftKey) anchor=i;
    choose(Math.min(anchor,i),Math.max(anchor,i)+1);
  };
  btn('cancel').onclick=()=>dialog.close();
  btn('confirm').onclick=()=>{
    if(!dialog.open || btn('confirm').disabled) return;
    if(ev.items.length!==original.length || original.some((it,i)=>ev.items[i]!==it) || !apply(items)) {
      status.textContent='节目单已变动或锁定，请关闭后重新编排';
      return;
    }
    dialog.close();
    toast('已应用编排，可撤销');
  };
  dialog.onclose=()=>{thumbs();dialog.remove();};
  document.body.append(dialog);
  dialog.showModal();
  render();
}
