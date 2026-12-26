import type {ProgramEvent,ProgramItem} from './program-store.js';
import {esc,lsGet,lsSet,toast} from './util.js';
import {cleanCopy} from './show-records.js';

const freshId=()=>Date.now().toString(36)+Math.random().toString(36).slice(2);
export function duplicateItems(items:ProgramItem[]) {
  const responses=new Map<string,string>();
  return items.map(item=>{
    const copy=structuredClone(item);
    copy.id=freshId();
    for(const key of ['_walkSec','_startedAt','cueTime','cueDate','cueFired','_cueRetryAt','_cueFrozenTip'] as const) delete copy[key];
    if(copy.responseGroup){
      if(!responses.has(copy.responseGroup))responses.set(copy.responseGroup,freshId());
      copy.responseGroup=responses.get(copy.responseGroup);
    }
    return copy;
  });
}

export function checkOrder(items:ProgramItem[]){
  const notes:{at:number;message:string}[]=[];
  const docs=new Map<string,{seen:Set<number>;last:number;at:number;total:number}>();
  const songs=new Map<string,number>();
  items.forEach((it,i)=>{
    if(it.skipped)return;
    if(it.type==='pdf'||it.type==='ppt'){
      const doc=docs.get(it.path)??{seen:new Set<number>(),last:-1,at:i,total:0};
      const p=it.page??0;
      if(doc.seen.has(p)) notes.push({at:i,message:'重复页 · P'+(p+1)});
      else if(doc.last>=0 && p!==doc.last+1)notes.push({at:i,message:'跳页 · P'+(doc.last+1)+' → P'+(p+1)});
      doc.seen.add(p);
      doc.total=Math.max(doc.total,it.pages||0);
      doc.last=p;
      docs.set(it.path,doc);
    }
    const key=it.type==='lyrics'?it.songId:it.type==='audio'?it.path:'';
    const prev=items[i-1];
    if(!key || (it.type==='lyrics' && prev?.songId===key && (it.sectionIndex??1)>(prev.sectionIndex??0)))return;
    const prior=songs.get(key);
    if(prior!=null)notes.push({at:i,message:'重复歌曲 · 同 #'+(prior+1)});
    else songs.set(key,i);
  });
  for(const doc of docs.values()){
    let from=0;
    for(const p of [...doc.seen].sort((a,b)=>a-b).concat(doc.total)){
      if(p>from)notes.push({at:doc.at,message:'疑似缺页 · P'+(from+1)+(p>from+1?'–'+p:'')});
      from=p+1;
    }
  }
  return notes;
}

const key='sp.program.templates';
export function openTemplates(current:()=>ProgramEvent|undefined|null,create:(show:ProgramEvent & {id:string})=>void){
  const locked=()=>document.body.classList.contains('live-locked');
  if(locked())return toast('请先退出现场锁定');
  const show=current();
  const saved=lsGet(key,[]) as ProgramEvent[];
  const box=document.createElement('dialog');
  box.className='program-picker plan-templates';
  box.setAttribute('aria-label','节目单模板');
  box.innerHTML='<header><strong>节目单模板</strong><button data-close>关闭</button></header><section></section><footer><input aria-label="模板名称" maxlength="60" placeholder="输入模板名称"><button data-confirm>保存当前场次为模板</button></footer>';
  const name=box.querySelector('input')!;
  name.value=show?.name||'';
  const body=box.querySelector('section')!;
  function paint(){
    body.innerHTML='<p>套用后新建独立场次，保留章节、素材路径、备注和计划时长。定时开播、临时跳过和走台记录不会带入。</p>'+
      saved.map((s,i)=>`<article><div><b>${esc(s.name)}</b><small>${s.items.length} 项 · ${s.items.filter(it=>it.chapterTitle).length} 个目录</small></div>
        <button data-create="${i}">套用并新建</button><button data-delete="${i}">删除</button></article>`).join('')+
      (saved.length?'':'<p>还没有模板。排好节目后，点击下方保存。</p>');
  }
  box.onclick=e=>{
    const btn=(e.target as Element).closest('button');
    if(!btn)return;
    const d=btn.dataset;
    if(d.close!=null)return box.close();
    if(locked() || current()!==show)return toast('场次已切换或锁定，请重新打开');
    if(d.create!=null){
      const copy=cleanCopy(saved[+d.create]);
      copy.items=duplicateItems(copy.items);
      if(copy.service)copy.service.date=new Date().toLocaleDateString('sv-SE');
      box.close();
      create({...copy,id:freshId(),name:copy.name+' · 新场次'});
      return;
    }
    if(d.delete!=null){
      if(btn.textContent==='删除'){btn.textContent='确认删除';return;}
      const next=saved.filter((_,i)=>i!==Number(d.delete));
      if(!lsSet(key,next))return toast('删除未保存');
      saved.splice(+d.delete,1);
    }else{
      if(!show?.items.length)return toast('请先添加节目');
      if(!name.value.trim()||saved.some(x=>x.name===name.value.trim()))return toast('请填写不重复的模板名');
      const copy=cleanCopy(show);
      copy.name=name.value.trim();
      copy.items=duplicateItems(copy.items);
      copy.items.forEach(it=>delete it.skipped);
      if(!lsSet(key,[copy,...saved]))return toast('保存模板失败，请检查剩余空间');
      saved.unshift(copy);
    }
    paint();
  };
  paint();
  box.onclose=()=>box.remove();
  document.body.append(box);
  box.showModal();
}
