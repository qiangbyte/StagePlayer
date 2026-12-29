import {compareShowPaths,runningOrderPanel} from './program-running-order.js';
import {inspectDocument,verifyDocument,flagDuplicates,pathKey as keyOf,type FolderRow as Row} from './program-folder-review.js';
import {suggestPart,inferMeeting,directoryKind,caution,meetingInfo} from './program-folder-rules.js';
import {binding,storageKey,linkedDocument,reviseDocument,type Binding,type ReplaceFolderDocument} from './program-folder-revisions.js';
import {lsSet,invoke,esc,fileName,toast} from './util.js';
import {loadFixedDecks,fillFixedDecks} from './service-defaults.js';
import {kinds as builtinKinds,isWorshipPart,formatServiceName,normalizeSession,getServiceKinds,partsForKind,availableDate,hasDuplicateService,type Part} from './service-plan.js';
import {runImport,runLiveImport,documentPhase,type Progress} from './import-progress.js';
import {ensureLocalMedia} from './media-vault.js';
import type {ProgramEvent,ProgramItem} from './program-store.js';

const labels={audio:'音频',video:'视频',image:'图片',ppt:'PPT',pdf:'PDF'};
type Media=keyof typeof labels;
import {freshFiles,mediaType,refresh,type QuickFile,quickFiles} from './program-folder-watch.js';
export function openFolderCreator(host:{
  target?:ProgramEvent;paste?:boolean;quick?:QuickFile;
  replace:ReplaceFolderDocument;
  events:()=>ProgramEvent[];kind:string;genId:()=>string;blocked:()=>boolean;
  build:(path:string,type:Media)=>Promise<ProgramItem[]>;
  create:(show:ProgramEvent & {id:string})=>void;
}){
  const target=host.target;
  const link=target?.id?binding(target.id):null;
  const changed=()=>document.getElementById('pg-folder-sync')?.dispatchEvent(new CustomEvent('folder-change'));
  if(host.quick&&target?.id&&link){
    const file=host.quick,id=target.id;
    void runLiveImport('加入'+file.label,async progress=>{
      const snapshot=await refresh(link);
      const match=quickFiles(snapshot,link,target).find(r=>r.path===file.path&&r.version===file.version&&r.part===file.part);
      if(!match)throw Error('素材或环节已变化，请重新核对');
      const digest=await invoke('service_file_digest',{path:file.path});
      if(!digest||Object.values(link.digests||{}).includes(digest))throw Error('文件未就绪或内容已导入，请核对新增素材');
      const local=await copyMedia({...file,digest},false,progress);
      progress.stage(documentPhase(file.type));
      const items=await host.build(local,file.type);
      if(!items.length)throw Error('文稿没有可用页面');
      await verifyDocument({...file,digest},file.path);
      const token=host.genId();
      for(const item of items){item.servicePart=file.part;item.folderDocId=token;}
      return {items,digest,token,local};
    }).then(result=>{
      if(!result||host.blocked())return;
      if(!host.events().includes(target)||target.items.some(it=>it.servicePart===file.part)||
          JSON.stringify(binding(id))!==JSON.stringify(link))throw Error('场次或目录已改变，请重新核对');
      const {items,digest,token,local}=result;
      const parts=partsForKind(target.service!.kind,target.service!.parts);
      host.create({...target,id,items:mergeParts(target.items,items,parts)});
      const key=keyOf(file.path);
      link.seen.push(key);
      link.versions={...link.versions,[key]:file.version};
      link.digests={...link.digests,[key]:digest};
      link.docs={...link.docs,[key]:{token,local}};
      if(!lsSet(storageKey(id),link))toast('节目已加入，但目录记录保存失败');
      else toast(file.label+'已加入 · '+items.length+' 页 · 未切换画面');
    }).catch(err=>toast('未加入 · '+String(err),5000)).finally(changed);
    return;
  }
  const box=document.createElement('dialog');
  box.className='program-picker folder-create';
  box.setAttribute('aria-label','目录自动识别');
  box.innerHTML='<header><strong>目录自动识别</strong><button data-close>取消</button></header>'+
    '<section><div class="folder-options"><label>类型<select aria-label="场次类型"><option value="">活动</option></select></label>'+
    '<label>场次名称<input maxlength="80" placeholder="默认使用文件夹名"></label><label>聚会日期<input type="date"></label><label>堂次<input data-session maxlength="12" placeholder="如第二堂"></label></div>'+
    '<div class="folder-options"><button data-pick>选择文件夹…</button><button data-refresh>重新扫描</button><label><input type="checkbox" checked>含子文件夹</label><span></span></div>'+
    '<div class="folder-options"><label><input data-watch type="checkbox" checked>记住文件夹，自动检查新增素材</label><button data-unlink>解除关联</button></div>'+
    '<div class="show-mode"><label>编排方式<select data-mode><option value="smart">智能排序</option><option value="paste">粘贴节目单</option><option value="path">按文件路径</option></select></label></div>'+
    '<div class="folder-meetings"></div><p></p>'+
    '<div class="show-order" hidden><textarea aria-label="节目单文本" placeholder="1. 开场视频&#10;2. 合唱《相约》&#10;3. 谢幕"></textarea><output></output><div data-lines></div></div>'+
    '<div class="folder-tools"><input type="search" data-query placeholder="搜索文件名、目录、环节" aria-label="搜索素材">'+
    '<select data-media aria-label="素材类型"></select><label><input data-review type="checkbox">仅看待核对</label>'+
    '<button data-clear hidden>清除筛选</button><button data-preview aria-pressed="false">预览顺序</button><span></span></div>'+
    '<div class="folder-list"></div><div class="folder-pages" hidden><button data-prev>上一页</button><output></output><button data-next>下一页</button></div></section>'+
    '<footer><button data-recommend>恢复推荐勾选</button><button data-all>全选</button><button data-none>全不选</button><button data-pending hidden>定位未分配</button><span role="status"></span><button data-confirm disabled>确认创建</button></footer>';
  const kind=box.querySelector('select')!;
  const [name,date,session,recursive]=box.querySelectorAll<HTMLInputElement>('.folder-options input');
  const button=(id:string)=>box.querySelector<HTMLButtonElement>('[data-'+id+']')!;
  const watch=box.querySelector<HTMLInputElement>('[data-watch]')!;
  button('unlink').hidden=!link;
  button('unlink').onclick=()=>{
    if(target?.id){lsSet(storageKey(target.id),null);changed();box.close();}
  };
  if(target){
    box.querySelector('strong')!.textContent='添加到「'+target.name+'」';
    kind.parentElement!.parentElement!.hidden=true;
    kind.parentElement!.parentElement!.style.display='none';
    button('confirm').textContent='加入当前场次';
  }
  const status=box.querySelector<HTMLElement>('[role=status]')!;
  const list=box.querySelector<HTMLElement>('.folder-list')!;
  const summary=box.querySelector('p')!;
  const heading=box.querySelector('strong')!;
  const meetings=box.querySelector<HTMLElement>('.folder-meetings')!;
  const review=box.querySelector<HTMLInputElement>('[data-review]')!;
  const counts=box.querySelector<HTMLElement>('.folder-tools span')!;
  const query=box.querySelector<HTMLInputElement>('[data-query]')!;
  const media=box.querySelector<HTMLSelectElement>('[data-media]')!;
  const pages=box.querySelector<HTMLElement>('.folder-pages')!;
  const pageSize=80;
  let offset=0,preview=false,shown:Row[]=[];
  const manualOrder=new Map<string,number>();
  const edits=new Map<string,Row>();
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\\/g,'/');
  const filtered=()=>!!(query.value.trim()||media.value||review.checked);
  function filterRows(){
    const terms=normalize(query.value.trim()).split(/\s+/).filter(Boolean);
    const names=new Map(parts.map(([id,label])=>[id,label]));
    const result=rows.filter(r=>{
      if(preview)return r.checked;
      if(media.value&&media.value!==r.type||review.checked&&!needsReview(r))return false;
      if(!terms.length)return true;
      const key=normalize([r.relative,names.get(r.part),labels[r.type],r.warning,r.note].join(' '));
      return terms.every(t=>key.includes(t));
    });
    offset=Math.min(offset,Math.max(0,Math.floor((result.length-1)/pageSize)*pageSize));
    shown=result.slice(offset,offset+pageSize);
    pages.hidden=pasted()||result.length<=pageSize;
    pages.querySelector('output')!.textContent=(offset+1)+'–'+(offset+shown.length)+' / '+result.length;
    button('prev').disabled=!offset;
    button('next').disabled=offset+pageSize>=result.length;
    return result.length;
  }
  const worship=(r:Row)=>!!kind.value&&r.type==='ppt'&&isWorshipPart(r.part);
  const needsReview=(r:Row)=>!!((worship(r)&&!r.original&&r.issues)||r.warning||r.note||r.digest===''||(kind.value&&(!r.part||r.reason==='按格式预选')));
  const title=box.querySelector('.folder-options span')!;
  const kinds=getServiceKinds();
  for(const [id,label] of Object.entries(kinds))kind.add(new Option('聚会 · '+label,id));
  if(target?.service && !kinds[host.kind])kind.add(new Option(target.service.kindName||'聚会',host.kind));
  kind.value=target?.service?host.kind:(kinds[host.kind]?host.kind:'');
  const collator=new Intl.Collator('zh-CN',{numeric:true});
  let parts:Part[]=[],rows:Row[]=[],busy=false,root='',ignored=0,skipped=0;
  let inferred=inferMeeting('',[]);
  let fixedKind=!!target,fixedDate=false,fixedSession=false,fixedName=false;
  name.oninput=()=>{fixedName=!!name.value.trim();};
  function advise(r:Row){
    const hint=suggestPart(r.relative,parts,r.type);
    if(!r.manual){
      const useText=r.content&&parts.some(([key])=>key===r.content)&&hint.reason==='按格式预选';
      const prior=link?.assignments?.[keyOf(r.path)];
      const reuse=prior&&parts.some(([key])=>key===prior);
      r.part=reuse?prior:useText?r.content!:hint.part;
      r.reason=reuse?'沿用上次指定环节':useText?labels[r.type]+' 正文':hint.reason;
    }
    const unchanged=r.digest&&r.digest===link?.digests?.[keyOf(r.path)];
    const revision=unchanged?'内容未变，仅文件信息更新':'同名更新，勾选后追加，原节目保留';
    r.warning=[r.updated?revision:'',caution(r.relative,kind.value,date.value,session.value.trim(),inferred.sessions.length>1||!!target)].filter(Boolean).join(' · ');
    r.checked=r.choice??(!r.warning&&!r.muted);
  }
  function recommend(){
    rows.forEach(advise);
    flagDuplicates(rows,link?.digests,link?.seen);
    paint();
  }
  function meetingBar(){
    meetings.innerHTML='';
    if(target||!root)return;
    function choices(field:string,values:string[],value:string){
      if(values.length<2)return;
      const group=document.createElement('div');
      group.textContent=field==='date'?'日期':field==='session'?'堂次':'聚会';
      for(const v of values){
        const el=document.createElement('button');
        el.textContent=field==='kind'?kinds[v]:v;
        el.dataset.field=field;
        el.setAttribute('aria-pressed',String(v===value));
        el.disabled=busy;
        el.onclick=()=>{
          const input=field==='date'?date:field==='session'?session:kind;
          input.value=v;
          input.dispatchEvent(new Event('change'));
        };
        group.append(el);
      }
      meetings.append(group);
    }
    choices('kind',inferred.kinds,kind.value);
    if(kind.value){
      choices('date',inferred.dates,date.value);
      choices('session',inferred.sessions,meetingInfo(session.value).session||session.value);
    }
  }
  const mode=box.querySelector<HTMLSelectElement>('[data-mode]')!;
  const orderBox=box.querySelector<HTMLElement>('.show-order')!;
  const pasted=()=>!kind.value&&mode.value==='paste';
  const order=runningOrderPanel(orderBox,update);
  if(host.paste){
    mode.value='paste';kind.value='';fixedKind=true;
    box.querySelector('strong')!.textContent='粘贴节目单 · 匹配素材';
  }
  mode.onchange=()=>{fixedKind=true;preview=false;manualOrder.clear();offset=0;paint();};
  const selected=()=>pasted()?order.entries.map(entry=>entry.row):rows.filter(r=>r.checked);
  function missingMeeting(){
    if(target||!kind.value)return '';
    if(!date.value)return '请选择本次聚会日期';
    if(inferred.sessions.length>1&&!session.value.trim())return '发现多堂素材，请选择本次堂次';
    return '';
  }
  function update(){
    const chosen=selected();
    const checks=rows.filter(needsReview).length;
    counts.textContent='待核对 '+checks+' · 未选 '+(rows.length-chosen.length)+' 项';
    const scoped=filtered()||!pages.hidden;
    button('all').textContent=scoped?'选中本页':'全选';
    button('none').textContent=scoped?'取消本页':'全不选';
    button('refresh').disabled=busy||!root;
    button('preview').disabled=busy||(!preview&&!chosen.length);
    button('recommend').disabled=busy||!rows.length;
    button('all').disabled=button('none').disabled=busy||!shown.length;
    const pending=kind.value?chosen.filter(r=>!r.part).length:0;
    button('pending').hidden=!pending;
    button('pending').disabled=busy;
    status.textContent=pending?'还有 '+pending+' 个文件需要指定环节':'已选 '+chosen.length+' / '+rows.length+' 个文件';
    const missing=missingMeeting();
    if(missing)status.textContent=missing;
    button('confirm').disabled=busy||!!missing||(!chosen.length&&!(root&&watch.checked&&(target||!rows.length)))||!!pending;
    button('confirm').textContent=target?(chosen.length?'加入当前场次':'保存关联'):
      (root&&!rows.length&&watch.checked?'创建并关联空文件夹':'确认创建');
    if(pasted()){
      status.textContent=order.pending?'还有 '+order.pending+' 项需要选择素材或跳过':'已安排 '+chosen.length+' 项';
      button('confirm').disabled=busy||!chosen.length||!!order.pending;
      button('confirm').textContent=target?'追加节目':'创建演出';
    }
    mode.disabled=busy;
    kind.disabled=date.disabled=session.disabled=recursive.disabled=button('pick').disabled=busy;
    button('unlink').disabled=busy;
    list.querySelectorAll('button:not([data-move]),select').forEach(el=>(el as HTMLButtonElement|HTMLSelectElement).disabled=busy);
    meetings.querySelectorAll('button').forEach(b=>b.disabled=busy);
  }
  function paint(resort=true){
    const rank=(r:Row)=>r.part?parts.findIndex(p=>p[0]===r.part):parts.length;
    if(resort)rows.sort((a,b)=>rank(a)-rank(b)||
      (!kind.value&&manualOrder.size?(manualOrder.get(a.path)??Infinity)-(manualOrder.get(b.path)??Infinity):0)||
      (!kind.value&&mode.value==='smart'?compareShowPaths(a.relative,b.relative):collator.compare(a.relative,b.relative)));
    mode.parentElement!.parentElement!.hidden=!!kind.value;
    orderBox.hidden=!pasted();
    list.hidden=pasted();
    counts.parentElement!.hidden=pasted();
    button('recommend').hidden=button('all').hidden=button('none').hidden=pasted()||preview;
    pages.hidden=true;
    meetingBar();
    if(!target&&!host.paste){
      heading.textContent=root?'目录识别 · '+(kind.value?'聚会 · '+kinds[kind.value]:'活动演出')+' · '+rows.length+' 个素材':'目录自动识别';
    }
    summary.textContent=(kind.value?'敬拜 PPT 提取歌词。检查预选环节，未标堂次的共用素材会一起加入。':'按路径和数字排序，子文件夹名作为目录。')+
      '未勾选的版本不再提醒，仍可在此补选。';
    if(pasted()){
      summary.textContent='只导入节目单匹配的素材，按行生成目录。重复使用同一素材会保留每次出场。';
      order.refresh(rows);
      return;
    }
    if(!kind.value&&mode.value==='smart')summary.textContent='同层编号优先，未编号时按暖场、开场、常规节目、谢幕、散场排序。子文件夹生成目录。';
    const type=media.value;
    const totals=new Map<string,number>();
    for(const r of rows)totals.set(r.type,(totals.get(r.type)||0)+1);
    media.replaceChildren(new Option('所有类型 · '+rows.length,''));
    for(const [id,label] of Object.entries(labels)){
      if(totals.has(id))media.add(new Option(label+' · '+totals.get(id),id));
    }
    if(totals.has(type))media.value=type;
    query.hidden=media.hidden=review.parentElement!.hidden=preview;
    button('clear').hidden=preview||!filtered();
    button('preview').textContent=preview?'返回核对':'预览顺序';
    button('preview').setAttribute('aria-pressed',String(preview));
    const total=filterRows();
    if(preview)summary.textContent='仅显示将导入的 '+total+' 个文件，文稿按页展开。'+
      (kind.value?'按聚会环节排列。':'可用上下箭头调整顺序。');
    const options=parts.map(([id,label])=>'<option value="'+esc(id)+'">'+esc(label)+'</option>').join('');
    const indexes=new Map(rows.map((r,i)=>[r,i]));
    list.innerHTML=shown.map((r,j)=>{
      const i=indexes.get(r)!;
      const position=offset+j;
      if(preview){
        const part=parts.find(([id])=>r.part===id)?.[1];
        const detail=worship(r)&&!r.original?r.proofSummary||'提取歌词':labels[r.type];
        const controls=kind.value?'<small>'+esc(part||'待指定环节')+'</small>':
          '<button data-move="-1" aria-label="上移" '+(!position?'disabled':'')+'>↑</button>'+
          '<button data-move="1" aria-label="下移" '+(position===total-1?'disabled':'')+'>↓</button>';
        return '<div data-row="'+i+'" class="folder-preview"><b>'+(position+1)+'</b><span>'+esc(r.relative)+
          '<small class="folder-hint">'+esc(detail)+'</small></span>'+controls+'</div>';
      }
      const lyrics=worship(r);
      const hint=[kind.value?r.reason:'',lyrics&&!r.original?r.proofSummary:'',r.note,
        r.digest===''?'未核验重复':'',r.warning,r.muted&&!r.warning?'上次跳过':''].filter(Boolean).join(' · ');
      const tools=[
        lyrics&&r.proof?.length?'<button type="button" data-proof>逐页校对</button>':'',
        lyrics?'<button type="button" data-original aria-pressed="'+!!r.original+'">'+(r.original?'切回歌词':'按原稿翻页')+'</button>':'',
        linkedDocument(target,link,r)?'<button data-replace type="button">核对替换</button>':'',
      ].join('');
      return '<div data-row="'+i+'"><label><input type="checkbox" '+(r.checked?'checked':'')+'><small>'+labels[r.type]+'</small>'+
        '<span>'+esc(r.relative)+'<small class="folder-hint'+(needsReview(r)?' needs-review':'')+'">'+
        (lyrics&&r.original?'按原稿翻页 · ':'')+esc(hint)+'</small></span></label>'+
        (tools?'<div class="folder-actions">'+tools+'</div>':'')+
        (kind.value?'<select aria-label="所属环节"><option value="">请选择环节</option>'+options+'</select>':'')+'</div>';
    }).join('');
    list.querySelectorAll('select').forEach(el=>el.value=rows[Number(el.parentElement!.dataset.row)].part);
    if(!total&&rows.length)list.textContent=preview?'尚未选择文件。':review.checked&&!query.value&&!media.value?'没有待核对的文件。':'没有符合条件的素材，请清除筛选。';
    if(!rows.length&&root)summary.textContent='未发现新增素材。';
    if(ignored||skipped)summary.textContent+=' 已忽略 '+ignored+' 项，无法读取 '+skipped+' 项。';
    update();
  }
  function reset(){
    parts=kind.value?partsForKind(kind.value,target?.service?.parts):[];
    date.parentElement!.hidden=!kind.value;
    session.parentElement!.hidden=!kind.value;
    const info=inferred;
    if(!fixedDate)date.value=target?target.service?.date||'':info.date||(kind.value&&info.dates.length<2?availableDate(host.events(),kind.value):'');
    if(!fixedSession)session.value=target?target.service?.session||'':info.session;
    if(!fixedName&&!target&&root){
      const multi=info.dates.length>1||info.sessions.length>1||info.kinds.length>1;
      name.value=kind.value&&multi&&date.value
        ?formatServiceName(kind.value,date.value,session.value.trim(),kinds[kind.value])
        :fileName(root);
    }
    recommend();
  }
  function changeMeeting(){
    // 保留明确取消的共用素材，切换堂次时重新评估原先手动选中的文件。
    rows.forEach(r=>{if(r.choice)r.choice=undefined;});
    reset();
    if(!busy)void probe();
  }
  function applyFilter(){
    offset=0;list.scrollTop=0;paint(false);
  }
  function clearFilter(){
    query.value='';media.value='';review.checked=false;offset=0;
  }
  query.oninput=applyFilter;
  media.onchange=review.onchange=applyFilter;
  button('clear').onclick=()=>{clearFilter();applyFilter();};
  let previousView={offset:0,scroll:0};
  button('preview').onclick=()=>{
    if(!preview){
      previousView={offset,scroll:list.scrollTop};
      preview=true;applyFilter();
    }else{
      preview=false;offset=previousView.offset;
      paint(false);list.scrollTop=previousView.scroll;
    }
  };
  button('prev').onclick=()=>{offset=Math.max(0,offset-pageSize);paint(false);list.scrollTop=0;};
  button('next').onclick=()=>{offset+=pageSize;paint(false);list.scrollTop=0;};
  button('pending').onclick=()=>{
    const index=rows.findIndex(r=>r.checked&&!r.part);
    if(index<0)return;
    preview=false;clearFilter();offset=Math.floor(index/pageSize)*pageSize;
    paint(false);
    const input=list.querySelector<HTMLSelectElement>('[data-row="'+index+'"] select');
    input?.scrollIntoView({block:'center'});input?.focus();
  };
  button('recommend').onclick=()=>{
    rows.forEach(r=>{r.choice=undefined;r.muted=false;});
    recommend();
  };
  kind.onchange=()=>{
    fixedKind=true;preview=false;
    const valid=new Set(kind.value?partsForKind(kind.value).map(([id])=>id):[]);
    for(const r of [...rows,...edits.values()]){
      if(!valid.has(r.part))r.manual=false;
      if(r.choice)r.choice=undefined;
    }
    reset();void probe();
  };
  date.onchange=()=>{fixedDate=true;changeMeeting();};
  session.onchange=()=>{fixedSession=true;changeMeeting();};
  list.onclick=async e=>{
    const action=(e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if(!action||busy||host.blocked())return;
    const row=rows[Number(action.closest<HTMLElement>('[data-row]')!.dataset.row)];
    if(action.dataset.move&&preview&&!kind.value){
      const chosen=selected(),from=chosen.indexOf(row),to=from+Number(action.dataset.move);
      if(from<0||!chosen[to])return;
      const i=rows.indexOf(row),j=rows.indexOf(chosen[to]);
      [rows[i],rows[j]]=[rows[j],rows[i]];
      rows.forEach((r,n)=>manualOrder.set(r.path,n));
      offset=Math.floor(to/pageSize)*pageSize;
      paint();
      list.children[to-offset]?.scrollIntoView({block:'nearest'});
      return;
    }
    if(action.hasAttribute('data-proof')&&row.proof?.length){
      const {openProof}=await import('./service-batch.js');
      if(box.open)openProof(row.proof);
      return;
    }
    if(action.hasAttribute('data-original')){row.original=!row.original;paint();return;}
    if(!action.hasAttribute('data-replace')||!link||!target)return;
    busy=true;box.inert=true;
    let message='';
    try{
      if(await reviseDocument(target,link,row,host.replace)){
        rows=rows.filter(r=>r!==row);
        recommend();
        message='已替换「'+fileName(row.path)+'」，可在历史版本恢复';
        if(!rows.length)box.close();
      }else message='未替换，原节目保留';
    }catch(err){message=String(err);}
    finally{busy=false;box.inert=false;update();status.textContent=message;}
  };
  list.onchange=e=>{
    const el=e.target as HTMLSelectElement|HTMLInputElement;
    const r=rows[Number(el.closest<HTMLElement>('[data-row]')!.dataset.row)];
    if(el instanceof HTMLInputElement){r.choice=r.checked=el.checked;update();}
    else {r.manual=true;r.reason='手动指定';r.part=el.value;paint();if(worship(r))void probe();}
  };
  for(const action of ['all','none'])button(action).onclick=()=>{
    for(const r of shown)r.choice=r.checked=action==='all';
    paint();
  };
  watch.onchange=update;
  async function probe(){
    const pending=rows.filter(r=>(r.type==='ppt'||r.type==='pdf')&&(!r.warning||r.updated||r.versionMatch)&&
      (r.digest===undefined||(kind.value&&r.reason==='按格式预选'&&r.content===undefined)||
        (worship(r)&&r.proof===undefined)));
    if(!pending.length)return;
    busy=true;update();
    try{
      // 限制同时打开的文稿数，关闭窗口后不再取下一份。
      let index=0,done=0;
      const inspectNext=async()=>{
        while(box.open&&index<pending.length){
          const r=pending[index++];
          status.textContent='核对文稿 '+done+' / '+pending.length+' · '+fileName(r.path);
          await inspectDocument(r,!!kind.value);
          done++;
        }
      };
      await Promise.all([inspectNext(),inspectNext()]);
      if(box.open)recommend();
    }finally{busy=false;update();}
  }
  let lastRecursive=recursive.checked;
  async function scan(saved?:Binding,initial=false){
    if(busy)return;
    busy=true;update();
    try{
      status.textContent=saved?'正在扫描目录…':'请选择素材目录…';
      const folder=saved?await refresh(saved):await invoke('pick_program_folder',{recursive:recursive.checked});
      if(!box.open)return;
      if(!folder){if(initial)box.close();return;}
      button('pick').textContent='更换目录…';
      lastRecursive=recursive.checked;
      const sameRoot=keyOf(root)===keyOf(folder.root);
      if(sameRoot){
        for(const r of rows)edits.set(keyOf(r.path),r);
      }else{
        edits.clear();manualOrder.clear();clearFilter();
      }
      preview=false;
      root=folder.root;
      title.textContent=root;
      title.setAttribute('title',root);
      rows=[];
      const files=freshFiles(folder,link);
      for(const {path,version,updated,muted} of files){
        const type=mediaType(path);
        if(!type)continue;
        const relative=path.slice(root.length).replace(/\\/g,'/').replace(/^\/+/,'');
        const old=edits.get(keyOf(path));
        if(old&&version&&old.version===version){
          rows.push({...old,path,relative});
          continue;
        }
        rows.push({path,relative,type,version,updated,muted,checked:true,part:'',warning:'',reason:'',
          original:updated&&!!link?.docs?.[keyOf(path)]});
      }
      ignored=folder.files.filter(p=>!mediaType(p)).length;skipped=folder.skipped;
      const paths=rows.map(r=>r.relative);
      inferred=inferMeeting(fileName(root),paths);
      if(!fixedKind)kind.value=directoryKind(fileName(root),paths,inferred,host.kind);
      reset();
      await probe();
    }catch(err){
      if(saved&&root&&saved.recursive!==lastRecursive)recursive.checked=lastRecursive;
      summary.textContent='目录读取失败，请重新选择。'+String(err);
    }
    finally{busy=false;update();}
  };
  button('pick').onclick=()=>scan();
  button('refresh').onclick=recursive.onchange=()=>{
    if(root)void scan({root,recursive:recursive.checked,seen:[]});
  };
  button('confirm').onclick=async()=>{
    if(busy||host.blocked())return;
    const chosen=selected(),key=kind.value;
    if(pasted()&&(!chosen.length||order.pending))return;
    const arranged=pasted()?order.entries:null;
    const included=new Set(chosen);
    if(!root||(!chosen.length&&!(watch.checked&&(target||!rows.length)))||chosen.some(r=>key&&!r.part))return;
    const sessionName=normalizeSession(session.value);
    if(missingMeeting()){status.textContent=missingMeeting();return;}
    if(!target && key && hasDuplicateService(host.events(),key,date.value,sessionName)){
      status.textContent='该日期和堂次已有聚会，请调整日期或堂次';return;
    }
    const docs={...link?.docs};
    function remember(id:string){
      const seen=link&&keyOf(root)===keyOf(link.root)?link.seen:[];
      const versions={...(link&&keyOf(root)===keyOf(link.root)?link.versions:{})};
      const digests={...link?.digests};
      const assignments={...link?.assignments};
      const muted:Record<string,string>={};
      for(const r of rows){
        const path=keyOf(r.path);
        if(!included.has(r)){if(r.version)muted[path]=r.version;continue;}
        versions[path]=r.version;
        if(r.manual&&key)assignments[path]=r.part;
        if(r.digest)digests[path]=r.digest;
        else delete digests[path];
      }
      if(!lsSet(storageKey(id),watch.checked?{root,recursive:recursive.checked,versions,muted,digests,assignments,docs,seen:[...new Set([...seen,...chosen.map(r=>keyOf(r.path))])]}:null))
        toast('文件夹关联保存失败');
      changed();
    }
    if(!chosen.length&&target?.id){remember(target.id);box.close();return;}
    const show:ProgramEvent & {id:string}={id:host.genId(),name:name.value.trim()||fileName(root),items:[]};
    if(key)show.service={kind:key,kindName:kinds[key],parts,date:date.value,session:sessionName,prayerInitialized:true};
    async function addDefaults(){
      if(target||!Object.hasOwn(builtinKinds,key))return;
      const decks=await loadFixedDecks(host.build);
      show.items=fillFixedDecks(show.items,parts,decks) as ProgramItem[];
    }
    if(!chosen.length){
      busy=true;box.inert=true;
      try{await addDefaults();if(host.blocked())return;host.create(show);remember(show.id);box.close('created');}
      catch(err){status.textContent='创建失败 · '+String(err);}
      finally{busy=false;box.inert=false;}
      return;
    }
    const documentIds=new Map<string,string>();
    const drafts:ProgramItem[]=[];
    busy=true;box.inert=true;
    try{
      const completed=await runImport(target?'加入当前场次':'从文件夹创建',chosen.map(r=>r.path),async progress=>{
        let previous='';
        for(const [index,r] of chosen.entries()){
          progress.file(index,'正在复制到素材库…');
          const lyrics=worship(r)&&!r.original;
          const local=await copyMedia(r,lyrics,progress);
          if(lyrics){
            delete docs[keyOf(r.path)];
            progress.stage('正在识别诗歌与经文…');
            const {readPptLyrics}=await import('./ppt-lyrics-import.js');
            const songs=r.songs??(await readPptLyrics(local,{originalPath:r.path}))!.songs;
            for(const song of songs){
              const draft:ProgramItem={id:host.genId(),path:local,type:'lyrics',name:song.title,servicePart:r.part,draftSong:song};
              drafts.push(draft);
              show.items.push(draft);
            }
            continue;
          }
          progress.stage(documentPhase(r.type));
          const items=await host.build(local,r.type);
          if(!items.length)throw Error('无法导入 '+r.relative+'，请取消勾选后重试');
          if(r.type==='ppt'||r.type==='pdf'){
            const token=documentIds.get(r.path)||host.genId();
            documentIds.set(r.path,token);
            docs[keyOf(r.path)]={token,local};
            for(const it of items)it.folderDocId=token;
          }
          const dir=r.relative.split('/').slice(0,-1).join('/');
          if(key)for(const it of items)it.servicePart=r.part;
          else if(arranged)items[0].chapterTitle=arranged[index].title;
          else if(dir && dir!==previous)items[0].chapterTitle=dir;
          previous=dir;
          show.items.push(...items);
        }
        await addDefaults();
        return true;
      });
      if(!completed||host.blocked())return;
      const commit=(items:ProgramItem[])=>{
        if(target?.id){
          if(!host.events().includes(target))throw Error('场次已更改，请重新打开');
          host.create({...target,id:target.id,items:mergeParts(target.items,items,parts)});
        }else host.create({...show,items});
        remember(target?.id||show.id);
        box.close('created');
        toast((target?'已添加到':'已新建')+'「'+(target||show).name+'」 · '+items.length+' 项');
      };
      if(drafts.length){
        const {saveServiceSongs,expandLyricSongToProgramItems}=await import('./lyrics-show.js');
        saveServiceSongs(drafts.map(it=>({...it.draftSong!,category:(target||show).name})),songs=>{
          const map=new Map(drafts.map((d,i)=>[d,songs[i]]));
          commit(show.items.flatMap(it=>map.has(it)?expandLyricSongToProgramItems(map.get(it)!,host.genId,{servicePart:it.servicePart}):[it]));
        });
      }else commit(show.items);
    }catch(err){status.textContent='导入失败 · '+String(err);}
    finally{busy=false;box.inert=false;}
  };
  button('close').onclick=()=>box.close();
  box.oncancel=e=>{if(box.inert)e.preventDefault();};
  box.onclose=()=>box.remove();
  reset();document.body.append(box);box.showModal();
  if(link){recursive.checked=link.recursive;void scan(link);}
  else if(!host.paste)void scan(undefined,true);
}

async function copyMedia(r:Row,lyrics:boolean,progress:Pick<Progress,'stage'>){
  const source=!lyrics&&/\.ppt$/i.test(r.path)?await invoke('ensure_pptx',{path:r.path}):r.path;
  const local=await ensureLocalMedia(source,r.type);
  if(r.digest){
    progress.stage('正在核对导入版本…');
    // 旧版 PPT 转换后字节会变化，只能用原文件核对。
    await verifyDocument(r,source===r.path?local:r.path);
  }
  return local;
}

function mergeParts(previous:ProgramItem[],items:ProgramItem[],parts:Part[]){
  // 新项目已按环节排好，一次合并，不改变旧节目之间的相对顺序。
  const order=new Map(parts.map(([id],index)=>[id,index]));
  const rank=(it:ProgramItem)=>order.get(it.servicePart||'')??-1;
  const merged:ProgramItem[]=[];
  let entry=0;
  for(const old of previous){
    while(entry<items.length&&rank(items[entry])>=0&&rank(items[entry])<rank(old)){
      merged.push(items[entry++]);
    }
    merged.push(old);
  }
  while(entry<items.length)merged.push(items[entry++]);
  return merged;
}
