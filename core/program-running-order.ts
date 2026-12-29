import {esc} from './util.js';
import {referenceReason} from './program-folder-rules.js';
import type {FolderRow} from './program-folder-review.js';

const collator=new Intl.Collator('zh-CN',{numeric:true});
const prefix=/^(?:第\s*)?(\d{1,3}|[一二三四五六七八九十]{1,3})(?:\s*[个項项]?\s*节目|\s*[、.．:：)）_-]|\s+|号节目|(?<=[0-9])(?=[\p{L}]))/u;
function numberOf(name:string){
  const match=prefix.exec(name);
  if(!match)return null;
  const n=match[1];
  if(/^\d+$/.test(n))return Number(n);
  const digit=(c:string)=>'一二三四五六七八九'.indexOf(c)+1;
  const [a,b]=n.split('十');
  return b===undefined?digit(a):(digit(a)||1)*10+digit(b);
}
function clean(name:string){
  return name.normalize('NFKC').trim().replace(/^[•●◆▪*·-]\s*/,'')
    .replace(/^\d{1,2}:\d{2}\s+/,'').replace(prefix,'').trim();
}
function key(s:string){
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
}
function cue(name:string){
  if(/暖场|入场|迎宾|候场/.test(name))return -2;
  if(/开场|开幕|序幕|倒计时/.test(name))return -1;
  if(/散场|退场|离场/.test(name))return 2;
  if(/谢幕|闭幕|结束语|片尾|尾声|大合影/.test(name))return 1;
  return 0;
}

// 按目录逐层比较，保证同一子目录的素材连续。显式编号优先。
export function compareShowPaths(left:string,right:string){
  const a=left.normalize('NFKC').split('/'),b=right.normalize('NFKC').split('/');
  for(let i=0;i<Math.min(a.length,b.length);i++){
    if(a[i]===b[i])continue;
    const x=numberOf(a[i]),y=numberOf(b[i]);
    const order=(n:number|null,s:string)=>n??(cue(s)<0?cue(s):1000+cue(s));
    return order(x,a[i])-order(y,b[i])||collator.compare(a[i],b[i])||a[i].localeCompare(b[i]);
  }
  return a.length-b.length;
}

type Source=Pick<FolderRow,'relative'|'type'>;
export function matchShowLine(line:string,files:Source[]){
  const label=clean(line);
  const type=/视频|短片|影片/i.test(label)?'video':/伴奏|音频|音乐/.test(label)?'audio':
    /PPT/i.test(label)?'ppt':/PDF/i.test(label)?'pdf':/图片|照片/.test(label)?'image':'';
  const title=label.match(/《([^》]+)》/)?.[1]||label.replace(/^(?:节目|独唱|合唱|舞蹈|视频|短片|伴奏|音频|音乐|图片|演讲|朗诵|PPT|PDF)\s*[:：]\s*/i,'');
  const full=key(label),short=key(title);
  if(!short)return [];
  const ranked=files.map((file,index)=>{
    if(referenceReason(file.relative))return {index,score:0};
    const name=file.relative.split('/').pop()!;
    const stem=key(clean(name.replace(/\.[^.]+$/,'')));
    let score=0;
    if(full===key(clean(name)))score=5;
    else if(full===stem)score=4;
    else if(short===stem)score=3;
    else if(short.length>=2&&stem.includes(short))score=2;
    else if(stem.length>=3&&full.includes(stem))score=1;
    if(type&&type!==file.type&&score<4)score=0;
    return {index,score};
  });
  const best=ranked.reduce((n,r)=>Math.max(n,r.score),0);
  return best?ranked.filter(r=>r.score===best).map(r=>r.index):[];
}

export function runningOrderPanel(panel:HTMLElement,changed:()=>void){
  const text=panel.querySelector('textarea')!;
  const result=panel.querySelector<HTMLElement>('[data-lines]')!;
  const summary=panel.querySelector<HTMLElement>('output')!;
  const manual=new Map<string,string>();
  let files:FolderRow[]=[],entries:{row:FolderRow;title:string}[]=[],pending=0;
  function paint(){
    entries=[];pending=0;
    const lines=text.value.split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
    let skipped=0;
    const used=new Set<FolderRow>();
    const seen=new Map<string,number>();
    result.innerHTML=lines.map((line,i)=>{
      const count=(seen.get(line)||0)+1;
      seen.set(line,count);
      const id=count+'|'+line;
      const candidates=matchShowLine(line,files);
      const saved=manual.get(id);
      const index=saved===undefined?(candidates.length===1?candidates[0]:-1):files.findIndex(f=>f.path===saved);
      const row=files[index];
      const skip=saved==='';
      let reason=skip?'已跳过':candidates.length>1?'多个候选':'未匹配';
      if(skip)skipped++;
      else if(!row)pending++;
      else{
        reason=used.has(row)?'重复使用':saved?'手动指定':'已匹配';
        used.add(row);
        entries.push({row,title:clean(line)||line});
      }
      const ids=new Set([...candidates,index]);
      return '<div><b>'+(i+1)+'</b><span>'+esc(line)+'</span><small class="'+(!row&&!skip?'needs-review':'')+'">'+reason+'</small>'+
        '<select aria-label="第'+(i+1)+'项素材" data-id="'+esc(id)+'"><option value="-1">请选择素材</option>'+
        '<option value="-2" '+(skip?'selected':'')+'>跳过此项</option>'+
        [...ids].filter(n=>n>=0).map(n=>option(n,index)).join('')+'</select></div>';
    }).join('');
    summary.textContent=lines.length?'已安排 '+entries.length+' 项 · 待确认 '+pending+' 项 · 跳过 '+skipped+' 项 · 未用素材 '+(files.length-used.size)+' 个':'每行一个节目，可保留序号和书名号。';
    changed();
  }
  function option(n:number,index:number){
    const reason=referenceReason(files[n].relative);
    return '<option value="'+n+'" '+(n===index?'selected':'')+'>'+esc(files[n].relative+(reason?' · '+reason:''))+'</option>';
  }
  // 打开选择器时才补全其他文件，避免每一行都生成整个目录。
  function expand(e:Event){
    const el=e.target;
    if(!(el instanceof HTMLSelectElement)||el.dataset.full)return;
    const listed=new Set(Array.from(el.options,o=>Number(o.value)));
    el.insertAdjacentHTML('beforeend',files.map((_,i)=>listed.has(i)?'':option(i,-1)).join(''));
    el.dataset.full='1';
  }
  result.addEventListener('pointerdown',expand);
  result.addEventListener('focusin',expand);
  result.onchange=e=>{
    const el=e.target as HTMLSelectElement;
    const i=Number(el.value);
    if(i===-1)manual.delete(el.dataset.id!);
    else manual.set(el.dataset.id!,i===-2?'':files[i].path);
    paint();
  };
  text.oninput=paint;
  return {
    refresh(rows:FolderRow[]){files=rows;paint();},
    get entries(){return entries;},
    get pending(){return pending;},
  };
}
