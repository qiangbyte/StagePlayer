import type {ProgramItem} from './program-store.js';
import {buildProgramOutline} from './program-groups.js';
import {esc,fileName,lsGet,lsSet,toast} from './util.js';
import {skipped,skipOnce,temporaryCount,resumeSkipped} from './program-skip.js';
import {programStepIndex,programTransition} from './program-activate.js';
import {cancelStandby,previewProgram,takeStandby,sharedStandby} from './program-standby.js';

export function initLiveNav(locate:(id:string,chapter?:boolean)=>void,refresh:()=>void){
  const box=document.getElementById('room-work')!;
  const bar=document.getElementById('room-progress')!;
  const side=box.querySelector('aside')!;
  const nav=side.querySelector('nav')!;
  const doc=side.querySelector('select')!;
  const query=side.querySelector('input')!;
  const button=(s:string)=>document.querySelector<HTMLButtonElement>('#room-'+s)!;
  const toggle=button('directory');
  const status=bar.querySelector('span')!;
  const warning=bar.querySelector('strong')!;
  const fold=(open:boolean)=>{
    side.hidden=!open;
    toggle.setAttribute('aria-expanded',String(open));
  };
  fold(lsGet('sp.room.directory',true)!==false);
  toggle.onclick=()=>{fold(!!side.hidden);lsSet('sp.room.directory',!side.hidden);toggle.blur();};
  let signature='',items:ProgramItem[]=[],next=-1,selected:ProgramItem|undefined;
  const changed=()=>{
    document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'program',soft:true}}));
    refresh();
  };
  button('skip').onclick=()=>{
    const it=items[next];
    if(!it || programTransition()?.phase==='loading')return;
    skipOnce(it);
    if(sharedStandby().id===it.id)cancelStandby();
    changed();
  };
  button('resume').onclick=()=>{resumeSkipped();changed();};
  nav.onclick=e=>{
    const el=(e.target as Element).closest<HTMLButtonElement>('button');
    if(!el)return;
    el.blur();locate(el.dataset.id!,true);
  };
  side.querySelector('form')!.onsubmit=e=>{
    e.preventDefault();
    const value=query.value.trim(),n=Number(value.replace(/^#/,''));
    if(!Number.isInteger(n)||n<1)return toast('请输入正整数页码');
    const matches=value.startsWith('#')||!doc.value ? [items[n-1]].filter(Boolean)
      :items.filter(it=>it.path===doc.value && (it.page??0)+1===n && !skipped(it));
    if(matches.length>1)return toast('这页出现多次，请用 #节目序号 指定位置');
    const it=matches[0];
    if(!it||skipped(it))return toast('未找到可用页面，请核对页码或跳过状态');
    selected=it;
    query.blur();
    previewProgram(it.id);
    locate(String(it.id));
  };
  button('take-page').onclick=()=>{
    if(selected && !skipped(selected) && selected.id===sharedStandby().id)takeStandby();
  };
  function paint(all:ProgramItem[],item?:ProgramItem|null){
    if(items!==all && temporaryCount() && !all.some(it=>!it.skipped && skipped(it)))resumeSkipped();
    items=all;
    const idx=item?all.findIndex(it=>it.id===item.id):-1;
    next=programStepIndex(all,idx,1);
    const upcoming=all[next];
    const played=all.slice(0,Math.max(idx,0)).filter(it=>!skipped(it)).length;
    const remaining=all.slice(idx+1).filter(it=>!skipped(it)).length;
    status.textContent='已过 '+played+' 项 · 待播 '+remaining+' 项';
    warning.textContent=upcoming?'下一项 · '+(upcoming.type==='video'?'视频 ':upcoming.type==='audio'?'音乐 ':'')+
      (upcoming.chapterTitle||upcoming.name||'节目'):'已到末尾';
    warning.classList.toggle('media-next',upcoming?.type==='video'||upcoming?.type==='audio');
    const first=programStepIndex(all,idx,1,false);
    if(first>=0 && first!==next && all[first].type==='audio'){
      warning.textContent='手动音乐 · '+all[first].name+'　'+warning.textContent;
      warning.classList.add('media-next');
    }
    button('skip').title=upcoming?'本次跳过 #'+(next+1)+' '+upcoming.name:'没有可跳过的节目';
    warning.title=warning.textContent;
    button('skip').disabled=!upcoming || programTransition()?.phase==='loading';
    button('resume').hidden=!temporaryCount();
    button('resume').textContent='恢复跳过的 '+temporaryCount()+' 项';
    button('take-page').disabled=!selected || !items.includes(selected) || skipped(selected) || sharedStandby().id!==selected.id;
    const sig=JSON.stringify(all.map(it=>[it.id,it.chapterTitle,it.chapterColor,it.path,it.page,it.name,skipped(it)]));
    if(signature!==sig){
      signature=sig;
      const docs=[...new Set(all.filter(it=>it.type==='pdf'||it.type==='ppt').map(it=>it.path))];
      const path=doc.value;
      doc.replaceChildren(...docs.map(p=>new Option(fileName(p),p)));
      if(docs.includes(path))doc.value=path;
      doc.hidden=docs.length<2;
      query.placeholder=docs.length?'页码或 #序号':'节目序号';
      const groups=buildProgramOutline(all);
      nav.innerHTML=groups.map(g=>{
        const first=all[g.start];
        let pos=g.start;
        while(pos<g.end && skipped(all[pos]))pos++;
        if(pos===g.end)pos=-1;
        const color=/^#[\da-f]{6}$/i.test(first.chapterColor||'')?first.chapterColor:'#9292ff';
        return `<button type="button" data-id="${esc(String(all[pos]?.id||''))}" data-from="${g.start}" data-to="${g.end}" ${pos<0?'disabled':''} style="--stripe:${color}">
          <small>${first.chapterTitle?'◆ ':''}${g.type==='pdf'||g.type==='ppt'?'P'+(g.firstPage+1):'#'+(g.start+1)}</small>
          <span>${esc(g.title)}</span></button>`;
      }).join('');
    }
    for(const node of nav.querySelectorAll('button')){
      const inGroup=(i:number)=>i>=Number(node.dataset.from)&&i<Number(node.dataset.to);
      const current=inGroup(idx);
      const follow=current&&!node.classList.contains('live-current');
      node.classList.toggle('live-current',current);
      node.classList.toggle('live-next',inGroup(next));
      if(follow)node.scrollIntoView({block:'nearest'});
    }
  }
  return {paint,reset(){
    selected=undefined;signature='';query.value='';
    if(temporaryCount()){resumeSkipped();changed();}
  }};
}
