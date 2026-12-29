import {invoke,detectMediaType} from './util.js';
import {binding,type Binding} from './program-folder-revisions.js';
import {flagDuplicates,pathKey as keyOf,type FolderRow} from './program-folder-review.js';
import {suggestPart,caution} from './program-folder-rules.js';
import {partsForKind} from './service-plan.js';
import type {ProgramEvent} from './program-store.js';
type Folder={root:string;files:string[];versions?:string[];skipped:number};
export const mediaType=(path:string)=>detectMediaType(path)||(/\.ppt$/i.test(path)?'ppt':null);
export function freshFiles(folder:Folder,link:Binding|null){
  const seen=new Set(link?.seen);
  return folder.files.flatMap((path,i)=>{
    const key=keyOf(path),version=folder.versions?.[i]||'';
    const old=link?.versions?.[key];
    const updated=!!(old&&version&&version!==old);
    const muted=!!version&&link?.muted?.[key]===version;
    return mediaType(path)&&(!seen.has(key)||updated)?[{path,version,updated,muted}]:[];
  });
}
export const refresh=({root,recursive}:Binding)=>invoke('refresh_program_folder',{root,recursive});

export type QuickFile=FolderRow&{label:string;type:'ppt'|'pdf'};

// 后台只扫描文件名与版本。没有明确环节、多个候选或已排过的文稿交给核对窗口。
export function quickFiles(folder:Folder,link:Binding,show:ProgramEvent){
  const service=show.service;
  if(!service||keyOf(folder.root)!==keyOf(link.root))return [];
  const parts=partsForKind(service.kind,service.parts);
  const rows:QuickFile[]=[];
  for(const file of freshFiles(folder,link)){
    const type=mediaType(file.path);
    if((type!=='ppt'&&type!=='pdf')||file.updated||file.muted||!file.version)continue;
    const relative=keyOf(file.path).slice(folder.root.length).replace(/^\/+/, '');
    const {part,reason}=suggestPart(relative,parts,type);
    if(!['notice','sermon'].includes(part)||reason==='按格式预选'||show.items.some(i=>i.servicePart===part))continue;
    if(caution(relative,service.kind,service.date||'',service.session||'',true))continue;
    rows.push({...file,relative:file.path.slice(folder.root.length).replace(/\\/g,'/').replace(/^\/+/, ''),
      part,reason,type,warning:'',checked:true,label:part==='notice'?'通知':'证道'});
  }
  flagDuplicates(rows,link.digests,link.seen);
  const selected=rows.filter(r=>r.checked);
  const solo:QuickFile[]=[];
  for(const part of ['notice','sermon']){
    const matches=selected.filter(r=>r.part===part);
    if(matches.length===1)solo.push(matches[0]);
  }
  return solo;
}

export function watchProgramFolder(button:HTMLElement,current:()=>ProgramEvent|undefined|null,add:(show:ProgramEvent,file:QuickFile)=>void){
  const actions=document.createElement('div');
  actions.id='pg-folder-arrivals';
  actions.setAttribute('aria-live','polite');
  button.after(actions);
  let busy=false,again=false,signature='',previous=current()?.id;
  function clear(){
    actions.replaceChildren();signature='';
    button.classList.remove('has-new');
  }
  async function check(){
    if(busy){again=true;return;}
    if(document.hidden)return;
    const show=current();
    const link=show?.id?binding(show.id):null;
    button.title=link?.root||'将文件夹中的素材加入当前场次';
    if(!link||!show){
      clear();button.textContent='当前场次 · 关联文件夹';return;
    }
    busy=true;
    try{
      const folder=await refresh(link);
      if(current()!==show||again)return;
      const n=freshFiles(folder,link).filter(r=>!r.muted).length;
      const files=n?quickFiles(folder,link,show):[];
      button.textContent=n?'发现 '+n+' 个新增或更新 · 核对':'已关联 · 检查新增素材';
      button.classList.toggle('has-new',!!n);
      const key=JSON.stringify([show.id,files]);
      if(key===signature)return;
      signature=key;
      actions.replaceChildren(...files.map(file=>{
        const el=document.createElement('button');
        el.type='button';el.className='mini-btn';el.dataset.part=file.part;
        el.textContent='＋ 加入'+file.label+' · '+file.relative;
        el.title=file.path+'（只加入当前聚会，不切换画面）';
        el.onclick=()=>{
          if(current()?.id!==show.id||!current())return;
          add(current()!,file);
        };
        return el;
      }));
    }catch{
      if(current()===show){clear();button.textContent='文件夹不可用 · 重新选择';}
    }finally{
      busy=false;if(again){again=false;void check();}
    }
  }
  void check();
  let tick=0;
  window.setInterval(()=>{tick=(tick+1)%6;if(!busy&&(current()?.service||!tick))void check();},5000);
  window.addEventListener('focus',check);
  document.addEventListener('visibilitychange',check);
  button.addEventListener('folder-change',e=>{
    if(e instanceof CustomEvent||previous!==current()?.id){
      previous=current()?.id;clear();void check();
    }
  });
}
