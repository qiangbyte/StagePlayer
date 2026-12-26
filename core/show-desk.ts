import type {ProgramEvent as Show,ProgramItem as Item} from './program-store.js';
import {esc,fileName,invoke,lsGet,lsSet,toast} from './util.js';
import {checkpoint,cleanCopy,compareShows,journal,levels,observeChanges,saveLevels,saveVersions,autoMeasureKey,measure,versions} from './show-records.js';
import {clearPendingCut,offerResume,prepared,schedule,setPreload,smartKey,watchStage} from './show-readiness.js';
import {showFileRefs} from './program-relink.js';
import {getLibrarySongsSnapshot} from './lyrics-show.js';
import {getMediaLibraryStats} from './media-vault.js';

interface Host {
  current():Show|undefined;
  events():Show[];
  active():Item|null;
  restore(show:Show):boolean;
  cue(item:Item):void;
}
const tabs=['演前准备','历史版本','素材关联','响度均衡','走台记录'];
const date=(at:number)=>new Date(at).toLocaleString('zh-CN',{hour12:false});
const title=(it:Item)=>it.name||it.title||it.type||'未命名';
const locked=()=>document.body.classList.contains('live-locked');
const command=(op:string,text:string,i=0,primary=false)=>`<button type="button" class="btn${primary?' accent':''}" data-action="${op}" data-index="${i}">${text}</button>`;
const row=(name:string,sub:string,action='')=>`<article><div><strong>${esc(name)}</strong><small>${esc(sub)}</small></div>${action}</article>`;

export function initShowDesk(host:Host) {
  observeChanges(host.events,host.current);
  offerResume(host.current,host.cue);
  watchStage(host.current,host.active);
  document.getElementById('show-desk-open')!.onclick=()=>openDesk(host);
  document.getElementById('show-desk-menu')!.onclick=()=>openDesk(host);
}

function openDesk(host:Host) {
  const current=host.current();
  if (!current) return toast('请先选择一场演出');
  const show=current;
  const box=document.createElement('dialog');
  box.className='show-desk';
  box.setAttribute('aria-label','演出管理');
  box.innerHTML=`<header><h2>演出管理</h2><span>${esc(show.name)} · ${show.items.length} 项</span>${command('close','关闭')}</header>
    <nav>${tabs.map((t,i)=>command('tab',t,i)).join('')}</nav>
    <section></section><footer role="status"></footer>`;
  const body=box.querySelector('section')!;
  const status=box.querySelector('footer')!;
  const tell=(s:string)=>status.textContent=s;
  let tab=0, confirm='', busy=false, stop=false;
  let checkedVersion:{at:number;missing:string[]}|undefined;
  let history=versions().filter(x=>x.show.id===show.id);
  const refs=showFileRefs(show,getLibrarySongsSnapshot());
  const paths=[...refs.keys()];
  const tracks=[...new Set(show.items.filter(it=>it.type==='audio'||it.type==='video').map(it=>it.path).filter(Boolean))];
  let category='全部';
  const kinds:Record<string,string>={video:'视频',audio:'音频',image:'图片',ppt:'PPT',pdf:'PDF'};
  const categoryOf=(path:string)=>{
    const link=refs.get(path)![0];
    return kinds[link.mode||link.type||'']||'背景';
  };
  const categories=['全部',...new Set(paths.map(categoryOf)),'缺失','重复'];
  let duplicates:string[][]=[];
  let missing=new Set<string>();
  const errors=new Map<string,string>();
  let scanInfo='检查素材是否存在，并比对同尺寸文件的完整内容。';
  function report() {
    const log=journal().filter(x=>x.show===show.id);
    const done=new Set(log.filter(x=>x.status==='已切入').map(x=>x.item));
    const missed=show.items.filter(it=>!done.has(it.id));
    let next:typeof log[number]|undefined;
    const entries=log.map(x=>{
      const elapsed=next && x.session && next.session===x.session && x.status==='已切入'?' · 到下一次切入 '+Math.round((next.at-x.at)/1000)+' 秒':'';
      if(x.status==='已切入')next=x;
      return {x,detail:date(x.at)+' · '+x.status+(x.skipped?' · 向前跳过 '+x.skipped+' 项':'')+elapsed};
    });
    return {missed,entries};
  }

  function render() {
    box.querySelectorAll('nav button').forEach((button,i)=>button.setAttribute('aria-pressed',String(i===tab)));
    if (tab===0) {
      const active=host.active();
      const last=journal().find(x=>x.show===show.id&&x.status==='已切入');
      const recent=show.items.find(it=>last && it.id===last.item);
      body.innerHTML=`<div class="sd-actions">${command('rehearse','全场模拟彩排',0,true)}${command('check','演前自检')}
        <label><input type="checkbox" data-preload ${lsGet(smartKey,true)?'checked':''}> 智能预读</label></div>
        <p>离屏检查文稿、歌曲、视频首帧和图片，不出声、不推屏。</p>`+
        (recent && last ? row('上次切入 · '+title(recent),date(last.at)+' · 仅恢复预选，不会自动播放',command('cue','恢复预选',show.items.indexOf(recent))):'')+
        '<h3>接下来</h3>'+show.items.slice(active?show.items.indexOf(active)+1:0).slice(0,5).map(it=>
          row(title(it),prepared.get(it)||'待命',command('cue','预选',show.items.indexOf(it)))).join('');
      return;
    }
    if (tab===1) {
      history=versions().filter(x=>x.show.id===show.id);
      const now=cleanCopy(show);
      body.innerHTML=`<form class="sd-actions"><input required maxlength="48" placeholder="例如　彩排确认版" aria-label="版本名称"><button class="btn accent">保存版本</button></form>
        <p>保留节目编排、目录和素材路径。手动版本和本场最近一次文稿替换前的快照不会自动清理。原文件请另行备份。</p>`+
        history.map((v,i)=>{
          const d=compareShows(v.show,now);
          const checked=confirm==='restore'+i && checkedVersion?.at===v.at;
          const absent=checked ? checkedVersion!.missing : [];
          const warning=absent.length?`<details class="sd-missing" open><summary>缺少 ${absent.length} 个文件，恢复后需重新关联</summary>${absent.map(path=>'<div>'+esc(path)+'</div>').join('')}</details>`:'';
          const detail=['新增','移除','移位','修改'].map((name,j)=>{
            const list=[d.added,d.removed,d.moved,d.edited][j];
            return list.length?`<div>${name} ${list.length} · ${esc(list.map(title).join('、'))}</div>`:'';
          }).join('');
          return row(v.label+(v.pinned?' · 已保留':''),date(v.at)+' · '+v.show.items.length+' 项',
            command('restore',checked?(absent.length?'仍然恢复':'确认恢复'):'恢复',i)+command('delete',confirm==='delete'+i?'确认删除':'删除',i))+warning+
            `<details><summary>从此版本到当前　+${d.added.length}　−${d.removed.length}　修改 ${d.edited.length}　移位 ${d.moved.length}</summary>${detail||'节目条目相同'}</details>`;
        }).join('');
      return;
    }
    if(tab===2) {
      const repeated=new Set(duplicates.flat());
      const matches=(path:string,t:string)=>t==='全部'||(t==='缺失'?missing.has(path):t==='重复'?repeated.has(path):categoryOf(path)===t);
      const filtered=paths.filter(path=>matches(path,category));
      const filters=categories.map((t,i)=>command('filter',t+' '+paths.filter(p=>matches(p,t)).length,i,t===category)).join('');
      body.innerHTML='<div class="sd-actions">'+command('scan','检查缺失与重复',0,true)+command('storage','存储与清理')+'</div><p>'+esc(scanInfo)+'</p>'+
        '<div class="sd-actions">'+filters+'</div>'+
        (category==='全部'||category==='重复'?duplicates:[]).map((group,i)=>row('内容相同 · 第 '+(i+1)+' 组',group.join(' ｜ '))).join('')+
        filtered.map(path=>{
          const links=refs.get(path)!;
          const ids=links.map(l=>show.items.findIndex(it=>it.id===l.id)).filter(i=>i>=0);
          const kind=categoryOf(path);
          return row((missing.has(path)?'缺失 · ':'')+fileName(path),kind+' · '+links.length+' 处引用 '+ids.map(n=>'#'+(n+1)).join(' ')+' · '+path,ids.length?command('cue','定位',ids[0]):'');
        }).join('');
      return;
    }
    if(tab===3) {
      const data=levels();
      body.innerHTML='<div class="sd-actions">'+(busy?command('stop','当前文件完成后停止'):command('measure','分析本场音视频',0,true)+command('enable','应用建议')+command('disable','恢复原始音量'))+'<label><input type="checkbox" data-auto '+(lsGet(autoMeasureKey,false)?'checked':'')+'> 新增节目时后台分析</label></div>'+
        '<p>目标 −16 LUFS，真峰值预留 1.5 dB。下次播放同路径文件时生效，本曲手动音量优先。推子最高 100%，部分提升可能受限。</p>'+
        (tracks.length?tracks.map((path,i)=>{
          const l=data[path];
          return row(fileName(path),errors.get(path)||(l?l.lufs+' LUFS　峰值 '+l.peak+' dBTP　建议 '+(l.gain>0?'+':'')+l.gain+' dB':'待分析'),l&&!busy?command('toggle',l.enabled?'已应用 · 撤销':'应用',i):'');
        }).join(''):'本场还没有音视频');
      return;
    }
    const {missed:skipped,entries}=report();
    body.innerHTML='<div class="sd-actions">'+command('export','导出记录')+command('reset',confirm==='reset0'?'确认开始新一轮':'开始新一轮')+'</div>'+
      '<p>已切入 '+(show.items.length-skipped.length)+' 项 · 失败 '+entries.filter(({x})=>x.status.startsWith('失败')).length+' 次 · 显示本机最近 500 条记录中的本场操作</p>'+
      (skipped.length?'<details><summary>未切入 '+skipped.length+' 项</summary>'+esc(skipped.map(title).join('、'))+'</details>':'')+
      entries.map(({x,detail})=>{
        const n=show.items.findIndex(it=>it.id===x.item);
        return row('#'+(x.index+1)+' '+x.name,detail,n>=0?command('cue','预选',n):'');
      }).join('');
  }

  const refresh=(e:Event)=>{if(!busy && tab===(e.type==='show-ready-change'?0:3))render();};
  document.addEventListener('show-ready-change',refresh);
  document.addEventListener('show-levels-change',refresh);
  box.onclose=()=>{stop=true;document.removeEventListener('show-levels-change',refresh);document.removeEventListener('show-ready-change',refresh);box.remove();};
  box.onchange=(e)=>{
    const input=e.target as HTMLInputElement;
    if(input.hasAttribute('data-auto')){
      if(locked()||!lsSet(autoMeasureKey,input.checked)){
        input.checked=!input.checked;
        tell('未能更改后台分析设置');
      }
    }
    if(input.hasAttribute('data-preload')){
      try {setPreload(input.checked);}catch(err){input.checked=!input.checked;return tell(String(err));}
      schedule(host.current(),host.active());
    }
  };
  box.onsubmit=e=>{
    e.preventDefault();
    if(busy)return tell('请等待当前任务完成');
    if(host.current()!==show)return box.close();
    if(locked()) return tell('现场锁定中');
    const input=body.querySelector('input')!;
    const name=input.value.trim();
    if(!name) return tell('请输入版本名称');
    if(!checkpoint(show,name)) return tell('空间不足，未保存。请清理历史版本或导出备份。');
    confirm='';render();tell('已保存「'+name+'」');
  };
  box.onclick=async e=>{
    const btn=(e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if(!btn)return;
    const op=btn.dataset.action!, i=Number(btn.dataset.index);
    if(op==='close') return box.close();
    if(op==='stop'){stop=true;tell('正在完成当前文件');return;}
    if(busy)return tell('请等待当前任务完成');
    if(host.current()!==show) return box.close();
    if(locked()&&['restore','delete','enable','disable','toggle','reset'].includes(op)) return tell('现场锁定中');
    if(op==='restore' && confirm!==op+i){
      const saved=history[i];
      if(!saved)return tell('版本已变化，请重新选择');
      busy=true;
      confirm='';
      checkedVersion=undefined;
      tell('正在检查该版本的素材…');
      try {
        const files=[...showFileRefs(saved.show,getLibrarySongsSnapshot()).keys()];
        const available=new Set(files.length?await invoke('existing_files',{paths:files}):[]);
        if(!box.open || host.current()!==show)return box.close();
        if(locked())return tell('现场锁定中');
        const absent=files.filter(path=>!available.has(path));
        checkedVersion={at:saved.at,missing:absent};
        confirm=op+i;
        render();
        if(history[i]?.at!==saved.at){
          confirm='';render();
          return tell('版本列表已更新，请重新选择');
        }
        return tell((absent.length?'缺少 '+absent.length+' 个文件。':'素材检查通过。')+'将先备份当前编排，再恢复所选版本。再次点击确认。');
      }catch(err){
        render();return tell('无法核对素材，未执行恢复。'+String(err));
      }finally{busy=false;}
    }
    if(['delete','reset'].includes(op)&&confirm!==op+i){
      confirm=op+i;render();
      return tell('此操作将清除对应记录，再次点击确认。');
    }
    confirm='';tell('');
    try {
      if(op==='tab'){tab=i;render();body.scrollTop=0;return;}
      if(op==='cue'){
        const item=show.items[i];
        if(item){box.close();host.cue(item);}
        return;
      }
      if(op==='rehearse'||op==='check'){
        box.close();
        return await (await import('./preshow-check.js')).runPreShowCheck(op==='rehearse');
      }
      if(op==='restore'){
        const saved=history[i];
        if(!saved || saved.at!==checkedVersion?.at || !versions().some(v=>v.show.id===show.id && v.at===saved.at)){
          render();return tell('版本已变化，请重新选择');
        }
        if(!checkpoint(show,'恢复前备份',false))return tell('无法保存当前版本，未执行恢复');
        if(host.restore(cleanCopy(saved.show))){box.close();toast('已恢复「'+saved.label+'」');}
        else tell('请先停止切换并检查存储空间');
        return;
      }
      if(op==='delete'){
        const v=history[i];
        if(!saveVersions(versions().filter(x=>x.at!==v.at||x.show.id!==v.show.id)))return tell('删除未保存');
      }
      if(op==='storage'){
        e.stopPropagation();
        box.close();
        document.getElementById('btn-settings')?.click();
        document.querySelector<HTMLButtonElement>('[data-pop-tab="storage"]')?.click();
        return;
      }
      if(op==='filter'){category=categories[i];render();return;}
      if(op==='scan'){
        busy=true;tell('正在核对本场素材…');
        const available=await invoke('existing_files',{paths});
        missing=new Set(paths.filter(path=>!available.includes(path)));
        duplicates=await invoke('duplicate_media',{paths:available});
        const stats=await getMediaLibraryStats();
        scanInfo='本场缺失 '+missing.size+' 个 · 重复 '+duplicates.length+' 组 · 全库未引用 '+stats.orphanCount+' 个，未删除任何文件';
        tell('检查完成');
      }
      if(op==='measure'){
        busy=true;stop=false;errors.clear();render();
        for (const [n,path] of tracks.entries()){
          if(stop)break;
          tell('正在分析 '+(n+1)+' / '+tracks.length+'　'+fileName(path));
          try{
            await measure(path);
          }catch(err){errors.set(path,String(err));}
          if(!stop)render();
        }
        tell(stop?'已停止':'分析完成 · '+errors.size+' 个未测得');
      }
      if(op==='toggle'){
        const data=levels(),level=data[tracks[i]];
        if(!level)return;
        level.enabled=!level.enabled;
        tell(saveLevels(data)?'下次播放生效':'保存失败');
      }
      if(op==='enable'||op==='disable'){
        const data=levels();
        let n=0;
        for(const path of tracks) if(data[path] && (op==='disable'||!errors.has(path))){data[path].enabled=op==='enable';n++;}
        tell(saveLevels(data)?'已更新 '+n+' 个文件，下次播放生效':'保存失败');
      }
      if(op==='reset'){
        if(!lsSet('sp.shows.journal',journal().filter(x=>x.show!==show.id)))return tell('未能更新记录');
        if(show.id)clearPendingCut(show.id);
      }
      if(op==='export'){
        const {entries,missed}=report();
        const safeName=(show.name||'演出').replace(/[\\/:*?"<>|]+/g,'_').trim()||'演出';
        const path=await invoke('pick_save_path',{defaultName:safeName+'-走台记录.txt',extensions:['txt']});
        if(!path)return;
        const lines=entries.reverse().map(({x,detail})=>'#'+(x.index+1)+'  '+x.name+'  '+detail);
        await invoke('write_text_file',{path,text:[show.name,'未切入 '+missed.length+' 项　'+missed.map(title).join('、'),...lines].join('\r\n')});
        tell('已导出走台记录');
      }
    } catch(err){tell(String(err));}
    finally{if(busy||!['filter','tab','cue','rehearse','check','restore','storage'].includes(op)){busy=false;render();}}
  };
  document.body.append(box);render();box.showModal();
}
