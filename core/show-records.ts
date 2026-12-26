import type {ProgramEvent as Show, ProgramItem as Item} from './program-store.js';
import {invoke,lsGet, lsGetCached, lsSet, toast} from './util.js';

export type Revision = {at:number; label:string; pinned:boolean; show:Show; replacement?:boolean};
export type RecordEntry = {at:number; show:string; item:Item['id']; index:number; name:string; status:string; session?:number; skipped?:number};
const HISTORY = 'sp.shows.history';
const JOURNAL = 'sp.shows.journal';
const LEVELS = 'sp.shows.levels';

function serialize(show:Show) {
  return JSON.stringify(show, (k,v) =>
    ['_walkSec','_startedAt','_bodyRef'].includes(k) ? undefined : v);
}

export function cleanCopy(show:Show):Show {
  return JSON.parse(serialize(show));
}

export function compareShows(old:Show, current:Show) {
  const a = new Map(old.items.map(item=>[item.id,item]));
  const b = new Map(current.items.map(item=>[item.id,item]));
  const common = old.items.filter(it=>b.has(it.id));
  const after = current.items.filter(it=>a.has(it.id));
  return {
    added:current.items.filter(it=>!a.has(it.id)),
    removed:old.items.filter(it=>!b.has(it.id)),
    moved:after.filter((it,i)=>it.id!==common[i]?.id),
    edited:after.filter(it=>JSON.stringify(a.get(it.id))!==JSON.stringify(it)),
  };
}

export function versions(): Revision[] { return lsGet(HISTORY,[]) as Revision[]; }
export function saveVersions(list:Revision[]) {
  const kept: Revision[] = [];
  let automatic = 0;
  for (const row of list) {
    if (row.pinned || automatic++ < 12) kept.push(row);
  }
  // 为节目单正文保留空间，永不挤掉手动保存的版本。
  while (JSON.stringify(kept).length > 900000 || !lsSet(HISTORY, kept)) {
    const last = kept.map(x=>x.pinned).lastIndexOf(false);
    if (last <= 0) return false;
    kept.splice(last,1);
  }
  return true;
}

export function checkpoint(show:Show, label:string, pinned = true) {
  const list = versions();
  const copy = cleanCopy(show);
  if (!pinned && list[0]?.show.id===show.id && JSON.stringify(list[0].show)===JSON.stringify(copy)) return true;
  return saveVersions([{at:Date.now(), label, pinned, show:copy},...list]);
}

// 整批只写一次。每场最近一次替换前的版本受保护，更早的随普通自动版本轮转。
export async function archiveDocument(path:string) {
  if(/^https?:\/\//i.test(path))return path;
  const copy=await invoke('import_media',{path,kind:'doc-version'});
  if(!copy)throw new Error('无法保留旧文稿，已取消替换');
  return copy;
}

const archivedOriginal=new WeakMap<Show,string>();
export function backupBeforeReplacement(shows:Show[],name:string|((show:Show)=>string),archive?:{path:string;copy:string}) {
  if(!shows.length)return true;
  if(document.body.classList.contains('live-locked')){
    toast('现场已锁定，未替换文稿');
    return false;
  }
  const ids=new Set(shows.map(show=>show.id));
  const history=versions().map(row=>row.replacement && ids.has(row.show.id)
    ? {...row,pinned:false}:row);
  const at=Math.max(Date.now(),...history.map(row=>row.at+1));
  const copies=shows.map(show=>{
    const version=cleanCopy(show);
    if(archive)for(const it of version.items) {
      if(it.path===archive.path && (it.type==='pdf'||it.type==='ppt')) it.path=archive.copy;
    }
    return {at,label:'替换前 · '+(typeof name==='string'?name:name(show)),pinned:true,replacement:true,show:version};
  });
  if(saveVersions([...copies,...history])){
    for(const show of shows)archivedOriginal.set(show,serialize(show));
    return true;
  }
  toast('替换前快照未能保存，已取消替换。请在「演出管理 → 历史版本」清理空间后重试。',7000);
  return false;
}

export const autoMeasureKey='sp.shows.autoMeasure';
const pending=new Map<string,Promise<void>>();
let tail=Promise.resolve();
export function measure(path:string, background=false) {
  const existing=pending.get(path);
  if(existing)return existing;
  const task=tail.then(async()=>{
    if(background && (!lsGet(autoMeasureKey,false)||document.body.classList.contains('live-locked')))return;
    const [lufs,peak]=await invoke('measure_track',{path});
    const data=levels();
    data[path]={lufs,peak,gain:suggestedGain(lufs,peak),enabled:!!data[path]?.enabled};
    if(!saveLevels(data,data[path].enabled))throw Error('存储空间不足');
  }).finally(()=>{
    pending.delete(path);
    document.dispatchEvent(new Event('show-levels-change'));
  });
  pending.set(path,task);
  tail=task.catch(()=>{});
  return task;
}

export function observeChanges(events:()=>Show[],current:()=>Show|undefined) {
  const previous = new Map(events().map(ev=>[ev.id,serialize(ev)]));
  const last = new Map<string,number>();
  let warned=false;
  document.addEventListener('sp:program-changed', e=>{
    if (e.detail?.soft) {
      // 软更新可能包含刚填写的备注，下一次重排前必须保留这些内容。
      const ev=current();
      if(ev?.id) previous.set(ev.id,serialize(ev));
      return;
    }
    const auto=lsGet(autoMeasureKey,false);
    const data=auto?levels():{};
    const shows=events();
    const ids=new Set(shows.map(s=>s.id));
    for(const id of previous.keys()) if(!ids.has(id))previous.delete(id);
    for (const ev of shows) {
      if (!ev.id) continue;
      const before=previous.get(ev.id);
      const next=serialize(ev);
      if(next===before)continue;
      const prior:Show|undefined=before?JSON.parse(before):undefined;
      if(auto && !document.body.classList.contains('live-locked')){
        const oldPaths=new Set(prior?.items.map(it=>it.path));
        for(const it of ev.items) {
          if((it.type==='audio'||it.type==='video') && it.path && !oldPaths.has(it.path) && !data[it.path]){
            measure(it.path,true).catch(err=>console.warn('后台响度分析失败',err));
          }
        }
      }
      if (prior?.items.length) {
        const structural = prior.items.length!==ev.items.length ||
          prior.items.some((it,i)=>it.path!==ev.items[i].path || it.id!==ev.items[i].id);
        if (structural || Date.now()-(last.get(ev.id)||0)>60000) {
          const backedUp=structural && archivedOriginal.get(ev)===before;
          archivedOriginal.delete(ev);
          if (!backedUp && !checkpoint(prior, structural?'编排调整前':'内容修改前',false) && !warned) {
            warned=true;
            toast('版本空间不足，本次未自动留存，请导出节目单备份');
          }
          last.set(ev.id,Date.now());
        }
      }
      previous.set(ev.id,next);
    }
  });
}

export function journal():RecordEntry[] {return lsGet(JOURNAL,[]) as RecordEntry[];}
const session=Date.now();
let previousCut:{show:Show;item:Item;at:number}|undefined;
export function record(show:Show,item:Item,status:string) {
  const log=journal();
  const index=show.items.indexOf(item);
  const at=Date.now();
  let skipped=0;
  if(status==='已切入'){
    const prior=previousCut;
    if(prior?.show===show && log.some(x=>x.at===prior.at && x.show===show.id)){
      const from=show.items.indexOf(prior.item);
      if(from>=0) skipped=Math.max(0,index-from-1);
    }
    previousCut={show,item,at};
  }
  const entry={at,session,skipped,show:show.id!,item:item.id,index,name:item.name||item.title||item.type||'节目',status};
  return lsSet(JOURNAL,[entry,...log.slice(0,499)]);
}

export interface Level {lufs:number; peak:number; gain:number; enabled:boolean}
export function levels() {return lsGet(LEVELS,{}) as Record<string,Level>;}
export function saveLevels(data:Record<string,Level>,refresh=true) {
  if(!lsSet(LEVELS,data))return false;
  if(refresh)document.dispatchEvent(new Event('show-gain-change'));
  return true;
}
export function enabledGain(path:string){
  const data=lsGetCached(LEVELS,{}) as Record<string,Level>;
  const level=data[path];
  return level?.enabled && Number.isFinite(level.gain)?level.gain:null;
}
export function suggestedGain(lufs:number, peak:number) {
  // 目标 -16 LUFS，最多提升 6 dB，预留 1.5 dB 真峰值余量。
  return Math.floor(Math.min(6,-16-lufs,-1.5-peak)*10)/10;
}
export function balancedVolume(path:string, base:number) {
  const gain=enabledGain(path);
  return gain===null?base:Math.min(1,Math.max(0,base*Math.pow(10,gain/20)));
}
