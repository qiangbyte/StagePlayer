import {documentDiff} from './program-diff.js';
import {alignPages, lockedPages, pageMatches, partitionPageRuns, type PagePlan,type PageSlot} from './program-document.js';
import type {ProgramEvent, ProgramItem} from './program-store.js';
import type {Progress} from './import-progress.js';

import {addCustomPages,addChapterCheck,type CustomGroup} from './program-custom-pages.js';
type DocType = 'pdf' | 'ppt';
import {addPictureSearch,type PagePreview} from './program-picture-review.js';

// 同一时间只渲染当前穿插点，翻页、折叠或取消替换会中止旧的渲染。
function comparison(oldPreview:PagePreview,newPreview:PagePreview,total:number) {
  let job:AbortController|undefined;
  let timer=0;
  let opened:HTMLDetailsElement|undefined;
  function stop(){
    clearTimeout(timer);
    job?.abort();
  }
  async function paint(box:HTMLElement,preview:PagePreview,index:number,signal:AbortSignal) {
    const frame=document.createElement('div');
    frame.className='review-picture';
    box.textContent='读取中…';
    try {
      const ok=await preview(frame,index,signal);
      if(signal.aborted)return;
      if(ok){box.replaceChildren(frame);return;}
    }catch{if(signal.aborted)return;}
    box.textContent='预览不可用，请核对页码';
  }
  function attach(container:HTMLElement,cut:number,input:HTMLInputElement,range?:()=>PageSlot|null) {
    const details=document.createElement('details');
    details.innerHTML=`<summary>对照新旧页面</summary><div class="review-pages">
      <figure><figcaption>原版第 ${cut} 页</figcaption><div></div></figure>
      <figure><figcaption></figcaption><div></div></figure>
      <figure><figcaption></figcaption><div></div></figure>
    </div>`;
    container.append(details);
    const [old,left,right]=details.querySelectorAll('figure');
    function refresh(){
      if(!details.open)return;
      stop();
      const slot=range?.();
      const n=range?(slot?slot.start+1:NaN):input.valueAsNumber;
      const valid=Number.isInteger(n)&&n>=0&&n<=total;
      const {signal}=job=new AbortController();
      left.firstElementChild!.textContent=valid&&n?'新版第 '+n+' 页 · 节目前':'节目前';
      right.firstElementChild!.textContent=valid&&n<total?'新版第 '+(n+1)+' 页 · 节目后':'节目后';
      left.lastElementChild!.textContent=valid?(n?'读取中…':'首页前'):'页码无效';
      right.lastElementChild!.textContent=valid?(n<total?'读取中…':'末页后'):'页码无效';
      const last=slot && slot.end>n?slot.end:null;
      if(range){
        const skip=slot?.end===0;
        left.firstElementChild!.textContent=valid&&!skip?'新版第 '+n+' 页':'新版';
        left.lastElementChild!.textContent=skip?'跳过本条':valid?'读取中…':'页码无效';
        right.hidden=!last;
        right.firstElementChild!.textContent=last?'至新版第 '+last+' 页':'';
        right.lastElementChild!.textContent='读取中…';
        details.classList.toggle('single-page',!last);
      }
      timer=window.setTimeout(()=>{
        if(!old.querySelector('.review-picture'))void paint(old.querySelector('div')!,oldPreview,cut-1,signal);
        if(valid&&n&&slot?.end!==0)void paint(left.querySelector('div')!,newPreview,n-1,signal);
        if(last)void paint(right.querySelector('div')!,newPreview,last-1,signal);
        else if(!range&&valid&&n<total)void paint(right.querySelector('div')!,newPreview,n,signal);
      },100);
    }
    details.ontoggle=()=>{
      if(details.open){
        if(opened && opened!==details)opened.open=false;
        opened=details;
        refresh();
      }else{
        if(opened===details)stop();
        details.querySelectorAll('figure > div').forEach(el=>el.replaceChildren());
      }
    };
    input.addEventListener('input',refresh);
    return details;
  }
  return {attach,stop};
}

export interface ReviewRequest {
  preview?:PagePreview;
  oldPath: string; newPath: string; newType: DocType; newPages: number;
  progress: Progress; labels?: () => Promise<string[]>; review?: Promise<PagePlan | null>;
}

async function labels(type: DocType, path: string) {
  try {
    return type === 'pdf' ? await (await import('./pdf.js')).pdfPageLabels(path)
      : await (await import('./ppt.js')).pptPageLabels(path);
  } catch { return []; }
}

export async function reviewReplacement(shows: ProgramEvent[], matches: (it: ProgramItem) => boolean, request: ReviewRequest) {
  const {oldPath, newPath, newPages, newType, progress} = request;
  type Group=CustomGroup & {gaps?:Map<number,string>};
  const groups:Group[]=[];
  for (const show of shows) {
    const parts = new Map<string | undefined, number[]>();
    show.items.forEach((it, i) => {
      if (!matches(it)) return;
      const indices = parts.get(it.servicePart) || [];
      indices.push(i);
      parts.set(it.servicePart, indices);
    });
    for (const indices of parts.values()) {
      for(const {complete,indices:ids} of partitionPageRuns(show.items,indices)){
        if(!complete){
          groups.push({show,indices:ids});
          continue;
        }
        const gaps = new Map<number, string>();
        ids.forEach((idx, i) => {
          if (i && idx > ids[i - 1] + 1) {
            gaps.set(i, show.items.slice(ids[i - 1] + 1, idx).map(it => it.name || it.type).join(' → '));
          }
        });
        groups.push({show,indices:ids,gaps});
      }
    }
  }
  const plan: PagePlan = new Map();
  const hasGaps=groups.some(group=>group.gaps?.size);
  const chapterCount=groups.reduce((count,{show,indices})=>count+indices.filter(i=>show.items[i].chapterTitle).length,0);
  const needsReview=chapterCount>0 || hasGaps || groups.some(group=>!group.gaps);
  if(!groups.length)return plan;
  const oldType=groups[0].show.items[groups[0].indices[0]].type as DocType;
  progress.stage('正在核对穿插节目和新旧页面…');
  let oldPdf:Awaited<ReturnType<typeof import('./pdf.js').preparePdfReplacement>>|undefined;
  if(oldType==='pdf' && oldPath!==newPath){
    oldPdf=await (await import('./pdf.js')).preparePdfReplacement(oldPath).catch(()=>undefined);
  }
  const pptPreview=(path:string):PagePreview=>async(box,index,signal)=>{
    const ppt=await import('./ppt.js');
    return !signal.aborted && ppt.mountSlidePreview(box,path,index);
  };
  const unavailable:PagePreview=async()=>false;
  const compare=comparison(oldPdf?.preview || (oldType==='ppt'?pptPreview(oldPath):unavailable),
    request.preview || (newType==='ppt'?pptPreview(newPath):unavailable),newPages);
  try {
    const [before, after] = oldPath !== newPath ? await Promise.all([
      oldType==='pdf' ? oldPdf?.labels().catch(()=>[])??[] : labels(oldType,oldPath), request.labels?.().catch(() => []) ?? labels(newType, newPath),
    ]) : [[], []];
    const matched=after.length===newPages?pageMatches(before,after):new Map<number,number>();
    return await progress.ask(() => new Promise<PagePlan | null>(resolve => {
      const dialog = document.createElement('dialog');
      dialog.className = 'doc-review';
      dialog.setAttribute('aria-label', '核对穿插位置');
      dialog.innerHTML = `<form>
        <h2>核对穿插位置</h2>
        <p>歌曲、视频按原顺序保留。「页后」填 0 表示放在首页前。自定义页序请按各段说明核对。</p>
        <section></section>
        <footer><button type="button" class="btn">取消</button><button class="btn accent" type="submit">确认替换</button></footer>
      </form>`;
      const section = dialog.querySelector('section')!;
      let initial=true;
      const apply: (() => boolean)[] = [];
      if(!hasGaps)dialog.querySelector('p')!.textContent='视频和歌曲保留在原有节目之间。请检查每条文稿对应的新版页码。';
      if(chapterCount) {
        const title='核对目录'+(hasGaps?'和穿插位置':'')+' · '+chapterCount+' 个目录起点';
        dialog.setAttribute('aria-label',title);
        dialog.querySelector('h2')!.textContent=title;
        dialog.querySelector('p')!.textContent='请核对原页和新版页码。确认后先备份节目单，可在「演出管理 → 历史版本」恢复。'+
          (hasGaps?'穿插节目按原顺序保留，填 0 页后表示放在首页前。':'');
      }
      const first=groups[0];
      const count=before.length || first.show.items[first.indices[0]].pages || first.indices.length;
      const diff=documentDiff(before,after,count,newPages,matched,chapterCount,groups.reduce((n,g)=>n+g.indices.filter((index,i)=>i>0 && index>g.indices[i-1]+1).length,0));
      section.append(diff);
      if(!needsReview){
        dialog.querySelector('h2')!.textContent='核对文稿更新';
        dialog.setAttribute('aria-label','核对文稿更新');
        dialog.querySelector('p')!.textContent='确认后备份原节目单和文稿，可在「演出管理 → 历史版本」恢复。';
        diff.open=true;
      }
      const customMap=new Map(matched);
      if(before.length && newPages>before.length){
        // 再次更新时，先对齐整份旧文稿，再只取节目单上仍在用的页。
        lockedPages(before.length,newPages,matched)?.forEach((slot,i)=>customMap.set(i,slot.source));
      }
      for(const group of groups){
        const {show,indices,gaps}=group;
        if(!gaps){
          apply.push(addCustomPages(section,group,newPages,matched,plan,compare.attach,initial,customMap));
          initial=false;
          continue;
        }
        const rows=indices.map(i=>show.items[i]);
        const chapters=rows.some(it=>it.chapterTitle);

        const pairs = before.length === rows.length ? matched : new Map<number, number>();
        const full = alignPages(rows.length, newPages, pairs);
        const fixed = newPages>rows.length ? lockedPages(rows.length,newPages,pairs) : null;
        const auto = fixed || full;
        const mode=document.createElement('select');
        const locked=()=>!!fixed && mode.value==='keep';
        if(fixed){
          const line=document.createElement('div');
          line.className='review-growth';
          const label=document.createElement('strong');
          label.textContent=show.name+' · 节目 #'+(indices[0]+1)+' 起';
          mode.setAttribute('aria-label',label.textContent+' 的新增页处理');
          mode.add(new Option('保留编排 · '+rows.length+' 项','keep'));
          mode.add(new Option('同步全部页 · '+newPages+' 项','all'));
          const hint=document.createElement('small');
          const ranges:string[]=[];
          let firstUnused=1;
          for(const {source} of [...fixed,{source:newPages}]){
            if(firstUnused<=source)ranges.push(firstUnused===source?String(source):firstUnused+'–'+source);
            firstUnused=source+2;
          }
          const update=()=>{
            hint.textContent=locked()?'每项只替换一页。按初始建议，未加入新版第 '+ranges.join('、')+' 页。':
              '将增加 '+(newPages-rows.length)+' 项，后续节目序号会顺延。';
          };
          mode.onchange=()=>{update();section.dispatchEvent(new Event('input'));};
          update();
          line.append(label,mode,hint);
          section.append(line);
        }
        if(!gaps.size && !chapters){
          apply.push(()=>{
            (locked()?auto:full).forEach((slot,i)=>plan.set(rows[i],slot));
            return true;
          });
          continue;
        }
        const heading = document.createElement('strong');
        heading.textContent = show.name + (gaps.size?' · 穿插位置':' · 自定义目录')+' · 节目 #'+(indices[0]+1)+' 起　' + rows.length + ' → ' + newPages + ' 页';
        section.append(heading);
        const controls = new Map<number, HTMLInputElement>();
        for (const [cut, name] of gaps) {
          const row = document.createElement('article');
          row.dataset.cut=String(cut);
          row.innerHTML = `<span></span><b><button class="mini-btn" type="button" aria-label="提前一页">−</button> <input type="number" required min="0" step="1"> 页后 <button class="mini-btn" type="button" aria-label="推后一页">＋</button></b><small></small>`;
          row.querySelector('span')!.textContent = name;
          const input = row.querySelector('input')!;
          input.setAttribute('aria-label',name+' · 新版第几页后播放');
          input.max = String(newPages);
          const [prev,next]=row.querySelectorAll('button');
          function step(delta:number){
            input.value=String(Math.max(0,Math.min(newPages,(input.valueAsNumber||0)+delta)));
            input.dispatchEvent(new Event('input'));
          }
          prev.onclick=()=>step(-1);
          next.onclick=()=>step(1);
          const details=compare.attach(row,cut,input);
          if(initial){details.open=true;initial=false;}
          input.value = String(auto[cut - 1].end);
          const refresh = () => {
            const n = input.valueAsNumber;
            prev.disabled=n<=0;next.disabled=n>=newPages;
            const status = pairs.get(cut - 1) === n - 1 ? '文字匹配' : '请核对';
            const title = (after[n - 1] || '').trim().slice(0, 50);
            const old = (before[cut - 1] || '').trim().slice(0, 50);
            row.querySelector('small')!.textContent = '原第 ' + cut + ' 页后 · ' + status +
              (old && old !== title ? ' · 原文「' + old + '」' : '') + (title ? ' · 新版「' + title + '」' : '');
            controls.forEach(el => el.setCustomValidity(''));
          };
          input.oninput = refresh;
          controls.set(cut, input);
          refresh();
          section.append(row);
        }
        section.addEventListener('input',()=>controls.forEach(el=>el.setCustomValidity('')));
        const check=addChapterCheck(section,rows,newPages,pairs,auto,compare.attach,initial);
        if(chapters)initial=false;
        apply.push(() => {
          const cuts = new Map<number, number>();
          let last = 0,previousCut=0;
          for (const [cut, input] of controls) {
            if (input.valueAsNumber < last) {
              input.setCustomValidity('页码不能小于上一段，以免改变节目顺序');
              input.reportValidity();
              return false;
            }
            const offset=input.valueAsNumber-cut;
            if(locked() && (offset<last-previousCut || offset>newPages-rows.length)){
              input.setCustomValidity('保留编排需给每项留一页，请调整页码或选择同步全部页');
              input.reportValidity();
              return false;
            }
            previousCut=cut;
            cuts.set(cut, last = input.valueAsNumber);
          }
          const slots=check(cuts,locked());
          if(!slots)return false;
          slots.forEach((slot, i) => plan.set(rows[i], slot));
          return true;
        });
      }
      if(oldPdf && newType==='pdf' && request.preview){
        addPictureSearch(dialog,oldPdf.pages,newPages,oldPdf.preview,request.preview);
      }
      dialog.querySelector<HTMLButtonElement>('footer button')!.onclick = () => dialog.close();
      dialog.querySelector('form')!.onsubmit = e => {
        e.preventDefault();
        if (apply.every(fn => fn())) dialog.close('apply');
      };
      dialog.onclose = () => {
        dialog.remove();
        resolve(dialog.returnValue === 'apply' ? plan : null);
      };
      document.body.append(dialog);
      dialog.showModal();
      dialog.querySelector<HTMLButtonElement>('footer button')!.focus();
    }));
  } finally {
    compare.stop();
    oldPdf?.dispose();
  }
}
