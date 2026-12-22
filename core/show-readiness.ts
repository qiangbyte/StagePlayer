import type {ProgramEvent as Show, ProgramItem as Item} from './program-store.js';
import {invoke,lsGet,lsSet,toast} from './util.js';
import {journal,record} from './show-records.js';
import {programTransition} from './program-activate.js';

// 仅本机的未正常退出标记，不进入节目包或跨机同步。
const resumeKey='stageplayer.pendingCut';
type Cut={show:string;item:Item['id'];at:number};
export function clearPendingCut(show?:string){
  if(show && (lsGet(resumeKey,null) as Cut|null)?.show!==show)return;
  document.getElementById('show-recovery')?.remove();
  try{localStorage.removeItem(resumeKey);}catch{/* 存储不可用时仍允许退出 */}
}

export function offerResume(current:()=>Show|undefined,cue:(it:Item)=>void){
  const cut=lsGet(resumeKey,null) as Cut|null;
  if(!cut)return;
  const banner=document.createElement('div');
  banner.id='show-recovery';
  banner.setAttribute('role','status');
  banner.innerHTML='<span></span><button class="mini-btn" type="button">恢复预选</button><button class="mini-btn" type="button">忽略</button>';
  const resolve=()=>{
    const show=current();
    return cut.show===show?.id?show?.items.find(it=>it.id===cut.item):undefined;
  };
  const refresh=()=>{
    const it=resolve();
    banner.hidden=!it;
    if(it)banner.querySelector('span')!.textContent='上次未正常退出 · '+new Date(cut.at).toLocaleString('zh-CN')+' · '+(it.name||it.title||it.type);
  };
  const dismiss=()=>{
    clearPendingCut();
    banner.remove();
    document.removeEventListener('sp:program-changed',refresh);
    document.removeEventListener('sp:program-activated',dismiss);
  };
  const [restore,ignore]=banner.querySelectorAll('button');
  restore.onclick=()=>{
    const it=resolve();
    if(!it)return refresh();
    if(document.body.classList.contains('live-locked')||programTransition()?.phase==='loading')return toast('请先解除现场锁定并等待切换完成');
    cue(it);
    dismiss();
  };
  ignore.onclick=dismiss;
  document.getElementById('pg-transition')?.before(banner);
  document.addEventListener('sp:program-changed',refresh);
  document.addEventListener('sp:program-activated',dismiss);
  refresh();
}

export const prepared = new Map<Item,string>();
export const smartKey='sp.shows.preload';
let job:AbortController | undefined;
let start=0;

async function prepare(it:Item,signal:AbortSignal) {
  if (it.type==='lyrics') {
    const warning=await (await import('./show-warmup.js')).probeLyricBackground(it,signal);
    if(warning)throw Error(warning);
    return;
  }
  if (it.type==='pdf') return (await import('./pdf.js')).prepareShowPage(it.path,it.page??0,signal);
  if (it.type==='ppt') {
    if (!await (await import('./ppt.js')).prepareShowSlide(it.path,it.page??0,signal)) throw Error('原稿未生成');
    return;
  }
  if (it.type==='video') return (await import('./video.js')).verifyVideoFrame(it.path,signal);
  if (it.type==='audio') return invoke('media_warm',{path:it.path});
  if (it.type==='image') {
    const img=new Image();
    img.src=(await import('./util.js')).convertFileSrc(it.path);
    await img.decode();
  }
}

function refresh() {
  const indicator=document.getElementById('show-ready');
  if (!indicator) return;
  const entries=[...prepared.values()];
  const total=entries.length;
  const warn=entries.filter(v=>v==='需检查').length;
  indicator.textContent=warn?'检查 '+warn:total?entries.filter(v=>v==='已预读').length+'/'+total:'';
  indicator.classList.toggle('has-issue',!!warn);
  indicator.title=[...prepared].map(([it,state])=>(it.name||it.type)+' · '+state).join('\n');
  document.dispatchEvent(new Event('show-ready-change'));
}

export function schedule(show?:Show, active?:Item|null) {
  job?.abort();
  clearTimeout(start);
  prepared.clear();
  refresh();
  if (!show || !lsGet(smartKey,true)) return;
  const controller=job=new AbortController();
  const low=document.documentElement.hasAttribute('data-low-spec');
  const memory=(navigator as Navigator & {deviceMemory?:number}).deviceMemory||4;
  const limit=low || memory<=2?1:memory>=8?4:2;
  const from=active?show.items.indexOf(active)+1:0;
  const queue=show.items.slice(from,from+limit).filter(it=>it.type==='lyrics'||it.path && ['ppt','pdf','image','video','audio'].includes(it.type!));
  queue.forEach(it=>prepared.set(it,'等待'));
  refresh();
  start=window.setTimeout(async()=>{
    for (const it of queue) {
      if (controller.signal.aborted) return;
      prepared.set(it,'预读中');
      refresh();
      try {
        await prepare(it,controller.signal);
        if (!controller.signal.aborted) prepared.set(it,'已预读');
      } catch {
        if (!controller.signal.aborted) prepared.set(it,'需检查');
      }
      if (!controller.signal.aborted) refresh();
    }
  },850);
}

export function watchStage(current:()=>Show|undefined,active:()=>Item|null|undefined) {
  let warned=false;
  const log=(show:Show,item:Item,message:string)=>{
    if (!record(show,item,message) && !warned) {
      warned=true;
      toast('空间不足，无法保存走台记录');
    }
  };
  let lastFailed:unknown;
  document.addEventListener('sp:program-transition',()=>{
    const state=programTransition();
    if (state?.phase==='loading') {
      lastFailed=null;
      schedule();
    }
    const show=current();
    if (state?.phase==='failed' && state.id!==lastFailed && show) {
      const it=show.items.find(x=>x.id===state.id);
      if (it) log(show,it,'失败 · '+state.message);
      lastFailed=state.id;
    }
  });
  document.addEventListener('sp:program-activated',e=>{
    const show=current(), it=show?.items.find(x=>x.id===e.detail.id);
    if (!show || !it) return;
    log(show,it,'已切入');
    lsSet(resumeKey,{show:show.id,item:it.id,at:Date.now()});
    schedule(show,it);
  });
  document.addEventListener('sp:program-changed',e=>{
    if (!e.detail?.soft) schedule(current(),active());
  });
  const last=journal().find(x=>x.show===current()?.id&&x.status==='已切入');
  if (last && current()?.items.some(it=>it.id===last.item)) {
    const btn=document.getElementById('show-desk-open');
    if (btn) btn.title='上次切入「'+last.name+'」，可在走台记录中恢复预选';
  }
  schedule(current(),active());
}

export function setPreload(on:boolean) {
  if (!lsSet(smartKey,on)) throw new Error('预读设置未保存');
}
