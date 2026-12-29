import type {ProgramEvent,ProgramItem} from './program-store.js';
import type {PagePlan,PageSlot} from './program-document.js';
import {alignPages,lockedPages} from './program-document.js';

export interface CustomGroup {show:ProgramEvent; indices:number[]}
type Attach=(row:HTMLElement,cut:number,input:HTMLInputElement,range:()=>PageSlot|null)=>HTMLDetailsElement;

// 目录锚定新版中的某一页；穿插节目锚定两页间的间隙，两者都要满足。
export function addChapterCheck(section:HTMLElement,rows:ProgramItem[],total:number,
  pairs:Map<number,number>,auto:PageSlot[],attach:Attach,expand:boolean) {
  const controls=new Map<number,HTMLInputElement>();
  rows.forEach((item,i)=>{
    if(!item.chapterTitle)return;
    const row=document.createElement('article');
    row.className='custom-page chapter-check';
    row.dataset.cut=String(i+1);
    row.innerHTML='<span></span><b>新版第 <input type="number" required min="0" step="1"> 页</b><small></small>';
    const label='目录「'+item.chapterTitle+'」 · 原第 '+(i+1)+' 页';
    row.querySelector('span')!.textContent=label;
    const input=row.querySelector('input')!;
    input.setAttribute('aria-label',label+' 对应新版页码');
    input.max=String(total);
    const slot=auto[i];
    input.value=slot.end>slot.start?String(slot.source+1):'';
    const refresh=()=>{
      input.setCustomValidity('');
      const tip=input.value==='0'?'将移除此目录标记':pairs.get(i)===input.valueAsNumber-1?'文字匹配':'请核对起始页';
      const status=row.querySelector('small')!;
      status.textContent=tip+' · 填 0 只移除标记';
      status.classList.toggle('needs-review',!input.value || input.value==='0' || pairs.get(i)!==input.valueAsNumber-1);
    };
    input.oninput=refresh;
    refresh();
    controls.set(i,input);
    const details=attach(row,i+1,input,()=>pageRange(input.value,total));
    if(expand){details.open=true;expand=false;}
    section.append(row);
  });
  // 编辑别的目录或穿插位置后，原先的冲突可能已解决。
  if(controls.size)section.addEventListener('input',()=>controls.forEach(field=>field.setCustomValidity('')));
  return (cuts:Map<number,number>,locked=false)=>{
    if(locked){
      const pins=new Map<number,number>();
      for(const [cut,page] of cuts)pins.set(cut-1,page-1);
      for(const [i,input] of controls){
        const target=input.valueAsNumber-1;
        if(target<0)continue;
        if(pins.has(i)&&pins.get(i)!==target){
          input.setCustomValidity('目录与该页后的穿插位置不一致，请核对新版页码');
          input.reportValidity();
          return null;
        }
        pins.set(i,target);
      }
      const slots=lockedPages(rows.length,total,pairs,pins);
      if(!slots){
        // 标出首个无法保留所有原节目位置的目录。
        let shift=0;
        for(const [i,target] of [...pins].sort((a,b)=>a[0]-b[0])){
          if(target-i<shift || target-i>total-rows.length){
            const field=controls.get(i) || [...controls].reverse().find(([k])=>k<i)?.[1];
            field?.setCustomValidity('页码冲突，请为前后节目留出足够的页面，或选择同步全部页');
            field?.reportValidity();
            break;
          }
          shift=target-i;
        }
        return null;
      }
      for(const [i,input] of controls)if(input.valueAsNumber===0)slots[i].clearChapter=true;
      return slots;
    }
    const pinned=new Map(pairs);
    let limit=total;
    for(let i=rows.length-1;i>=0;i--){
      const page=controls.get(i)?.valueAsNumber;
      if(page){limit=page-1;pinned.set(i,limit);}
      else if((pairs.get(i)??-1)>=limit)pinned.delete(i);
    }
    const slots=alignPages(rows.length,total,pinned,cuts);
    for(const [i,input] of controls) {
      const slot=slots[i];
      if(input.valueAsNumber===0){slot.clearChapter=true;continue;}
      if(slot.source!==input.valueAsNumber-1 || slot.start===slot.end) {
        input.setCustomValidity('目录页码与其他目录或穿插位置冲突，请按演出顺序调整');
        input.reportValidity();
        return null;
      }
    }
    return slots;
  };
}

// UI 页码从 1 开始，内部使用左闭右开区间。明确填 0 才跳过旧条目。
export function pageRange(value:string,total:number,matched?:number):PageSlot|null {
  const text=value.normalize('NFKC').trim();
  if(text==='0')return {start:0,end:0,source:0};
  const parts=/^(\d+)(?:\s*[-–—至]\s*(\d+))?$/.exec(text);
  if(!parts)return null;
  const start=Number(parts[1])-1;
  const end=Number(parts[2]??parts[1]);
  if(start<0||end<=start||end>total)return null;
  return {start,end,source:matched!=null && matched>=start && matched<end ? matched : start};
}

export function addCustomPages(section:HTMLElement,group:CustomGroup,total:number,
  pairs:Map<number,number>,plan:PagePlan,attach:Attach,expand:boolean,suggestions=pairs) {
  const {show,indices}=group;
  const heading=document.createElement('strong');
  heading.textContent=show.name+' · 自定义页序 · 原节目 #'+(indices[0]+1)+' 至 #'+(indices.at(-1)!+1);
  const hint=document.createElement('p');
  hint.textContent='按现有节目顺序填写新版页码。填 3-5 可在该位置连续放入第 3 至 5 页，填 0 跳过该条。未选的页面不会自动添加。';
  const summary=document.createElement('p');
  summary.className='review-summary';
  section.append(heading,hint,summary);
  const fields:{item:ProgramItem;input:HTMLInputElement;range:()=>PageSlot|null}[]=[];
  function summarize(){
    const ranges=fields.map(f=>f.range());
    const invalid=ranges.filter(r=>!r).length;
    const skipped=ranges.filter(r=>r&&r.start===r.end).length;
    const spans=ranges.filter((r):r is PageSlot=>!!r&&r.start<r.end).sort((a,b)=>a.start-b.start);
    let end=0,used=0,count=0;
    for(const r of spans){
      count+=r.end-r.start;
      used+=Math.max(0,r.end-Math.max(end,r.start));
      end=Math.max(end,r.end);
    }
    summary.textContent='新版共 '+total+' 页 · 选用 '+used+' 页 · 重复播放 '+(count-used)+' 页次 · 跳过 '+skipped+' 条'+(invalid?' · 待填写 '+invalid+' 条':'');
    if(ranges[0])fields[0].input.setCustomValidity(!invalid&&!count?'请至少保留一页':'');
    if(!invalid&&!count)return false;
    return !invalid;
  }
  // 先统一映射不同的源页，再按节目顺序取用。返场保留，未匹配页不能占用已匹配页。
  const distinct=[...new Set(indices.map(i=>show.items[i].page??0))].sort((a,b)=>a-b);
  const fallback=new Map<number,number>();
  const used=new Set(suggestions.values());
  for(const page of distinct){
    const match=suggestions.get(page);
    if(match!=null)fallback.set(page,match);
    else if(page<total && !used.has(page))fallback.set(page,page);
  }
  indices.forEach((index,i)=>{
    const item=show.items[index];
    const page=item.page??0;
    const matched=pairs.get(page);
    if(i && index>indices[i-1]+1){
      const gap=document.createElement('div');
      gap.className='review-gap';
      gap.textContent='保留穿插 · '+show.items.slice(indices[i-1]+1,index).map(it=>it.name||it.title||it.type).join(' → ');
      section.append(gap);
    }
    const row=document.createElement('article');
    row.className='custom-page';
    row.dataset.cut=String(page+1);
    row.innerHTML='<span></span><b>新版 <input required type="text" placeholder="页码或范围" autocomplete="off"> 页</b><small></small>';
    const label='#'+(index+1)+' · 原第 '+(page+1)+' 页';
    row.querySelector('span')!.textContent=label+(item.chapterTitle?' · 目录「'+item.chapterTitle+'」':'')+(item.note?' · '+item.note:'');
    const input=row.querySelector('input')!;
    input.setAttribute('aria-label',label+' 对应新版页码');
    input.value=fallback.has(page)?String(fallback.get(page)!+1):'';
    const range=()=>pageRange(input.value,total,matched);
    fields.push({item,input,range});
    const refresh=()=>{
      const slot=range();
      input.setCustomValidity(slot?'':'请填写 1 到 '+total+' 的页码、连续范围或 0');
      const status=row.querySelector('small')!;
      status.textContent=!slot?'请指定新版页码或填 0 跳过':slot.end===slot.start?(item.chapterTitle?'此条、目录和备注将移除':'此条及其备注将移除'):
        (slot.source===matched?'文字匹配':'请核对')+' · '+(item.chapterTitle?'目录、':'')+'备注和计时保留在新版第 '+(slot.source+1)+' 页';
      status.classList.toggle('needs-review',!slot||slot.end===slot.start);
    };
    input.addEventListener('input',()=>{refresh();summarize();});
    refresh();
    const details=attach(row,page+1,input,range);
    if(i===0 && expand)details.open=true;
    section.append(row);
  });
  summarize();
  return ()=>{
    if(!summarize()){
      fields.find(f=>!f.input.validity.valid)?.input.reportValidity();
      return false;
    }
    for(const field of fields)plan.set(field.item,field.range()!);
    return true;
  };
}
