import type {Host} from './program.js';
import {skipped} from './program-skip.js';
import {isManualPreview,isOutputBlack,isOutputFrozen,isOutputWindowOpen} from './output-main.js';
import {toast} from './util.js';

type CountdownHost=Pick<Host,'curEvent'|'activate'> & {loading:()=>boolean};
let host:CountdownHost|undefined;
let launching=false;

export function bindCountdownHost(value:CountdownHost){
  host=value;
}

// 尊重用户的节目单顺序及自定义页码，不能强制跳回源文件第 1 页。
function resolveOpening(visual:boolean){
  const show=host?.curEvent();
  const item=show?.items.find(it=>!skipped(it)&&(!visual||it.type!=='audio'));
  const prefix=show?.name||'未选择场次';
  if(!show||!item){
    const reason=!show?.items.length?'节目单为空':show.items.every(skipped)?'所有节目均已跳过':'没有可播画面，可选择按第一条节目播放';
    return {label:prefix+' · '+reason,key:'',visual,item:undefined};
  }
  const name=item.name||item.title||'未命名节目';
  return {
    item,visual,label:prefix+' · '+name,
    key:JSON.stringify([show.id,item.id,item.type,item.path,item.page,item.sectionIndex,item.songId])
  };
}

export function openingTarget(visual=true){
  const {label,key}=resolveOpening(visual);
  return {label,key,visual};
}

export async function startOpening(target:ReturnType<typeof openingTarget>){
  const current=resolveOpening(target.visual);
  const stop=(message:string)=>{toast('未自动开播 · '+message,5000);return false;};
  if(!host||!current.key)return stop(current.label);
  if(target.key!==current.key)return stop('场次或首项已变动，请重新确认开播目标');
  if(launching||host.loading())return stop('正在切换节目，请稍后重试');
  if(isOutputFrozen())return stop('输出已冻结，解冻后可点顶栏重试');
  if(isOutputBlack())return stop('输出已黑屏，解除后请重新开播');
  const item=current.item;
  if(!item)return stop('目标已不存在');
  launching=true;
  try{
    const ok=await host.activate(item,null,{skipReplayGuard:true,autoStart:true});
    if(!ok)return stop('节目加载失败或已被切换，请检查后重试');
    const audio=item.type==='audio';
    const label=audio?'音频已触发':isManualPreview()?'已送预监，请手动切出':isOutputWindowOpen()?'已切换':'仅本机预览，按 F 投屏';
    toast(label+' · '+target.label,4000);
    if(!audio&&!isOutputWindowOpen()){
      document.dispatchEvent(new CustomEvent('sp:offline-fire',{detail:{label:'倒计时已触发 · 未投屏 · 按 F'}}));
    }
    return true;
  }catch(err){return stop(String(err));}
  finally{launching=false;}
}
