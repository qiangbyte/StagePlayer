import type {ProgramEvent, ProgramItem} from './program-store.js';
import {buildProgramOutline, groupRange} from './program-groups.js';
import {pickerThumbs} from './program-picker-thumbs.js';
import {esc, toast} from './util.js';
import {checkOrder,duplicateItems} from './program-planning.js';
import {bindCardDrag} from './list-drag.js';
import {parseDuration,durationLabel} from './show-plan.js';

// 仅编辑顺序草稿，保留每一项的身份、备注、播放设置和当前走台位置。
export function openArrange(ev:ProgramEvent, active:ProgramItem['id'] | null, apply:(next:ProgramItem[])=>boolean) {
  if(document.getElementById('pg-arranger')) return;
  const original=ev.items.slice();
  const items=original.slice();
  let groups=buildProgramOutline(items);
  let start=Math.max(0,items.findIndex(it=>it.id===active)), end=start+1, anchor=start;
  const history:{start:number;end:number;items:ProgramItem[]}[]=[];
  const remember=()=>{history.push({start,end,items:items.slice()});if(history.length>50)history.shift();};
  const collapsed=new Set<ProgramItem['id']>();
  const dialog=document.createElement('dialog');
  dialog.id='pg-arranger';
  dialog.className='program-picker';
  dialog.setAttribute('aria-labelledby','arrange-title');
  dialog.innerHTML=`
    <header><div><strong id="arrange-title">快速编排</strong><span></span></div>
      <button data-check>智能检查</button><button data-undo>撤回上一步</button></header>
    <main><aside><h3>节目目录</h3><nav aria-label="节目目录"></nav></aside>
    <section><div class="arrange-position"><h3>顺序预览</h3>
      <label>每行 <input type="range" min="3" max="8" value="3" aria-label="每行页数"><output>3</output></label>
      <button data-before aria-pressed="false">移到…之前</button>
      <button data-after aria-pressed="false">移到…之后</button></div>
    <p class="arrange-hint"></p>
    <div class="st-grid"></div></section></main>
    <div class="arrange-tools">
      <button data-chapter>章节</button><button data-copy>复制</button><button data-skip>跳过</button><button data-time>时长</button>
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
  const [from,through]=dialog.querySelectorAll<HTMLInputElement>('input[type=number]');
  const zoom=dialog.querySelector<HTMLInputElement>('input[type=range]')!;
  zoom.oninput=()=>{
    grid.style.gridTemplateColumns='repeat('+zoom.value+',minmax(0,1fr))';
    grid.classList.toggle('dense',zoom.valueAsNumber>4);
    get('output').textContent=zoom.value;
    grid.children[start]?.scrollIntoView({block:'nearest'});
  };
  const thumbs=pickerThumbs(dialog,grid);
  const cards=new Map<ProgramItem['id'],HTMLButtonElement>();
  let placement:'before'|'after'|null=null;
  function setPlacement(side:typeof placement) {
    placement=side;
    dialog.dataset.placement=side??'';
    btn('before').setAttribute('aria-pressed',String(side==='before'));
    btn('after').setAttribute('aria-pressed',String(side==='after'));
    get('.arrange-hint').textContent=side
      ? `点击目标页或目录，将所选 ${end-start} 项移到它${side==='before'?'之前':'之后'}。按 Esc 取消定位。`
      : '点章节名选整章，Shift 连选多页，拖动选中项调整顺序。';
  }
  for(const side of ['before','after'] as const) {
    btn(side).onclick=()=>setPlacement(placement===side?null:side);
  }
  dialog.oncancel=e=>{
    if(placement) {e.preventDefault();setPlacement(null);}
  };
  let names:string[]=[];
  function choose(a:number,b:number) {
    start=a; end=b;
    setPlacement(null);
    btn('before').disabled=btn('after').disabled=b-a===items.length;
    from.value=String(a+1); through.value=String(b);
    for(const [i,node] of Array.from(grid.children).entries())
      node.setAttribute('aria-pressed',String(i>=a && i<b));
    nav.querySelectorAll<HTMLElement>('[data-start]').forEach(node=>{
      node.setAttribute('aria-pressed',String(Number(node.dataset.end)>a && Number(node.dataset.start)<b));
    });
    nav.querySelector('[aria-pressed=true]:not([hidden])')?.scrollIntoView({block:'nearest'});
    grid.children[a].scrollIntoView({block:'nearest'});
    btn('up').disabled=a===0;
    btn('down').disabled=b===items.length;
    btn('undo').disabled=!history.length;
    btn('confirm').disabled=items.length===original.length && items.every((it,i)=>it===original[i]);
    btn('skip').textContent=items.slice(a,b).every(it=>it.skipped)?'恢复':'跳过';
    target.innerHTML='<option value="">移到指定位置…</option>'+
      (a?'<option value="0">节目单开头</option>':'')+
      names.map((name,i)=>i+1>=a && i<b?'':`<option value="${i+1}">#${i+1}　${esc(name)} 之后</option>`).join('');
    btn('move').disabled=true;
    status.textContent=`已选 #${a+1}${b>a+1?'–'+b:''} · ${names[a]}${b>a+1?' 至 '+names[b-1]:''}`+
      (btn('confirm').disabled?'':'　·　尚未应用');
    status.title=status.textContent;
  }
  function render() {
    groups=buildProgramOutline(items);
    get('header span').textContent=`${ev.name} · ${groups.length} 组 · ${items.length} 项`;
    names=[];
    let folded=false, color='';
    const boundaries=groups.filter(g=>items[g.start].chapterTitle).map(g=>g.start);
    boundaries.push(items.length);
    let part=0;
    nav.innerHTML=groups.map(g=>{
      const first=items[g.start];
      let header='';
      if(first.chapterTitle){
        folded=collapsed.has(first.id);
        color=/^#[\da-f]{6}$/i.test(first.chapterColor||'')?first.chapterColor!:'#8e91ff';
        const stop=boundaries[++part];
        header=`<div class="arr-section" style="--stripe:${color}"><button data-fold="${g.start}" aria-expanded="${!folded}" aria-label="折叠或展开章节">${folded?'▸':'▾'}</button>
          <button data-id="s${g.start}" data-start="${g.start}" data-end="${stop}" title="选择整章"><span>${esc(first.chapterTitle)}</span><small>${stop-g.start} 项</small></button></div>`;
      }
      for(let i=g.start;i<g.end;i++) {
        const it=items[i];
        const prefix=it.type==='pdf'||it.type==='ppt'?'P'+((it.page??0)+1):it.sectionLabel;
        names.push((prefix?prefix+' · ':'')+g.title);
      }
      return header+`<button data-start="${g.start}" data-end="${g.end}" ${folded?'hidden':''} title="${esc(g.title)}"><b>${esc(g.icon)}</b><span>${esc(g.title)}</span>
        <small>${groupRange(g)}</small></button>`;
    }).join('');
    // 缩略图跟随原条目，移动和撤回时保留已加载画面和正在进行的解码。
    const ids=new Set(items.map(it=>it.id));
    for(const [id,card] of cards)if(!ids.has(id)){card.remove();cards.delete(id);}
    color='';
    items.forEach((item,i)=>{
      let card=cards.get(item.id);
      if(!card) {
        card=document.createElement('button');
        card.innerHTML='<div class="pg-thumb" aria-hidden="true"></div><span></span>';
        cards.set(item.id,card);
      }
      card.dataset.id=String(i);
      card.classList.toggle('plan-skipped',!!item.skipped);
      if(item.chapterTitle)color=/^#[\da-f]{6}$/i.test(item.chapterColor||'')?item.chapterColor!:'#8e91ff';
      card.style.setProperty('--stripe',color||'transparent');
      card.title=names[i]+(item.planSec!=null?' · '+durationLabel(item.planSec):'');
      (card.firstElementChild as HTMLElement).dataset.index=String(i);
      card.lastElementChild!.textContent='#'+(i+1)+'　'+(item.planSec!=null?durationLabel(item.planSec)+' · ':'')+names[i];
      if(grid.children[i]!==card) grid.insertBefore(card,grid.children[i]??null);
    });
    thumbs(items);
    anchor=start;
    choose(start,end);
  }
  function move(boundary:number) {
    if(boundary>=start && boundary<=end) {
      status.textContent='所选节目已在这里，请另选位置';
      return;
    }
    const count=end-start, to=boundary<start?boundary:boundary-count;
    remember();
    const block=items.splice(start,count);
    items.splice(to,0,...block);
    start=to; end=to+count;
    render();
  }
  btn('undo').onclick=()=>{
    const step=history.pop();
    if(!step) return;
    start=step.start; end=step.end;
    items.splice(0,items.length,...step.items);
    render();
  };
  btn('up').onclick=()=>move(groups.find(g=>g.end>=start)!.start);
  btn('down').onclick=()=>move(groups.find(g=>g.end>end)!.end);
  target.onchange=()=>{setPlacement(null);btn('move').disabled=!target.value;};
  btn('move').onclick=()=>move(Number(target.value));
  for(const input of [from,through]) input.onchange=()=>{
    const a=from.valueAsNumber,b=through.valueAsNumber;
    if(!Number.isInteger(a)||!Number.isInteger(b)||a<1||b<1||a>items.length||b>items.length) {
      choose(start,end);
      status.textContent='请输入有效的节目序号';
      return;
    }
    anchor=a>b?input.valueAsNumber-1:a-1;
    if(a>b) choose(input.valueAsNumber-1,input.valueAsNumber);
    else choose(a-1,b);
  };
  const drag=bindCardDrag(grid,{cardSelector:'.st-grid > button',dataKey:'id',dragButtons:true,
    disabled:()=>!!placement || !dialog.open,
    onReorder(src,target,where){
      const i=Number(src);
      if(i<start || i>=end){start=i;end=i+1;}
      move(Number(target)+(where==='after'?1:0));
    }});
  const sections=bindCardDrag(nav,{cardSelector:'.arr-section button[data-id]',dataKey:'id',dragButtons:true,
    disabled:()=>!!placement || !dialog.open,
    onReorder(src,target,where){
      const getSection=(id:string)=>nav.querySelector<HTMLElement>('[data-id="'+id+'"]')!.dataset;
      const a=getSection(src),b=getSection(target);
      start=Number(a.start);end=Number(a.end);
      move(Number(where==='after'?b.end:b.start));
    }});
  nav.onclick=e=>{
    if(sections.consumeClickIfDragged())return;
    const button=(e.target as Element).closest('button');
    if(!button) return;
    if(button.dataset.fold!=null){
      const id=items[Number(button.dataset.fold)].id;
      if(collapsed.has(id))collapsed.delete(id);else collapsed.add(id);
      render();return;
    }
    const a=Number(button.dataset.start),b=Number(button.dataset.end);
    if(placement) return move(placement==='before'?a:b);
    anchor=a;
    choose(a,b);
  };
  grid.onclick=e=>{
    if(drag.consumeClickIfDragged())return;
    const button=(e.target as Element).closest('button');
    if(!button) return;
    const i=Array.prototype.indexOf.call(grid.children,button);
    if(placement) return move(placement==='before'?i:i+1);
    if(!e.shiftKey) anchor=i;
    choose(Math.min(anchor,i),Math.max(anchor,i)+1);
  };
  function change(fields:Partial<ProgramItem>,stop=end) {
    remember();
    for(let i=start;i<stop;i++)items[i]={...items[i],...fields};
    render();
  }
  btn('copy').onclick=()=>{
    remember();
    const copies=duplicateItems(items.slice(start,end));
    items.splice(end,0,...copies);
    start=end;end+=copies.length;
    render();
  };
  btn('skip').onclick=()=>change({skipped:!items.slice(start,end).every(it=>it.skipped)});
  function popup(title:string,content:string,submit?:(data:FormData)=>string|void) {
    const pop=document.createElement('dialog');
    pop.className='plan-popup program-picker';
    pop.innerHTML='<form><strong>'+title+'</strong>'+content+'<p role="status"></p><footer><button type="button">关闭</button>'+
      (submit?'<button data-confirm>确定</button>':'')+'</footer></form>';
    pop.querySelector('footer button')!.addEventListener('click',()=>pop.close());
    pop.querySelector('form')!.onsubmit=e=>{
      e.preventDefault();
      const error=submit?.(new FormData(pop.querySelector('form')!));
      if(error)pop.querySelector('[role=status]')!.textContent=error;
      else pop.close();
    };
    pop.onclose=()=>pop.remove();
    document.body.append(pop);pop.showModal();
    return pop;
  }
  btn('chapter').onclick=()=>{
    const it=items[start];
    popup('从第 '+(start+1)+' 项开始新章节',
      '<p>到下一个目录起点为止。清空名称可移除章节标记。</p><label>章名<input name="name" maxlength="100" value="'+esc(it.chapterTitle||'')+'"></label>'+
      '<label>颜色<input name="color" type="color" value="'+esc(it.chapterColor||'#8585ff')+'"></label>',
      data=>{const name=String(data.get('name')).trim();change({chapterTitle:name||undefined,chapterColor:name?String(data.get('color')):undefined},start+1);});
  };
  btn('time').onclick=()=>popup('设置所选 '+(end-start)+' 项的计划时长',
    '<p>每项分别计时，不自动翻页。留空恢复自动估算。</p><label>分:秒 <input name="time" placeholder="例如 0:30" value="'+(items[start].planSec!=null?durationLabel(items[start].planSec!):'')+'"></label>',
    data=>{const value=String(data.get('time')).trim();if(value&&!Number.isFinite(parseDuration(value)))return '请输入分钟或分:秒';change({planSec:value?parseDuration(value):undefined});});
  btn('check').onclick=()=>{
    const notes=checkOrder(items);
    const pop=popup('编排检查 · '+notes.length+' 条提示','<p>按可播放顺序检查，主动选页或返场也可能被提示。点击定位，不自动改动。</p>'+
      notes.map(n=>`<button type="button" data-at="${n.at}">#${n.at+1}　${esc(n.message)} · ${esc(names[n.at])}</button>`).join(''));
    pop.onclick=e=>{const at=(e.target as HTMLElement).dataset.at;if(at!=null){pop.close();anchor=Number(at);choose(anchor,anchor+1);}};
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
  zoom.dispatchEvent(new Event('input'));
}
