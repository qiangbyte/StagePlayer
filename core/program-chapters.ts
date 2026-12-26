import type {ProgramEvent,ProgramItem} from './program-store.js';
import {pickerThumbs} from './program-picker-thumbs.js';
import {pushUndo} from './undo.js';
import {toast} from './util.js';

export function editChapters(ev:ProgramEvent,anchor:ProgramItem,current:()=>ProgramEvent|null|undefined,save:()=>void) {
  const locked=()=>document.body.classList.contains('live-locked');
  if(locked() || document.getElementById('pg-chapters')) return;
  const doc=anchor.path && (anchor.type==='pdf'||anchor.type==='ppt');
  const original=ev.items.slice();
  const entries=original.map((item,i)=>({item,i,prior:item.chapterTitle||''}))
    .filter(({item})=>doc ? item.path===anchor.path && item.type===anchor.type : item===anchor);
  const dialog=document.createElement('dialog');
  dialog.id='pg-chapters';
  dialog.className='program-picker';
  dialog.setAttribute('aria-labelledby','chapters-heading');
  dialog.innerHTML=`<header><div><strong id="chapters-heading">自定义节目目录</strong>
    <span>填写节目名称即可设为起点。清空名称只移除目录标记。</span></div>
    <button data-import>提取 PDF 书签</button><button data-titles>识别页标题</button></header>
    <div class="chapter-tools">
      <input type="search" placeholder="原文页码、目录名或 #节目序号" aria-label="查找目录或页码">
      <button data-filter="all" aria-pressed="true">全部</button>
      <button data-filter="marked" aria-pressed="false">已标记</button>
      <button data-filter="changed" aria-pressed="false">已修改</button>
    </div>
    <div class="chapter-list"></div>
    <footer><span role="status"></span><button data-cancel>取消</button><button data-save>保存目录</button></footer>`;
  const list=dialog.querySelector<HTMLElement>('.chapter-list')!;
  const status=dialog.querySelector<HTMLElement>('[role=status]')!;
  const importer=dialog.querySelector<HTMLButtonElement>('[data-import]')!;
  const confirm=dialog.querySelector<HTMLButtonElement>('[data-save]')!;
  const tools=dialog.querySelector<HTMLElement>('.chapter-tools')!;
  const search=tools.querySelector('input')!;
  const filters=tools.querySelectorAll<HTMLButtonElement>('button');
  tools.hidden=!doc || entries.length===1;
  const touched=new Set<HTMLInputElement>();
  const reset=pickerThumbs(dialog,list);
  const inputs=entries.map(({item,i,prior},index)=>{
    const row=document.createElement('label');
    row.innerHTML=`<div class="pg-thumb" data-index="${index}" aria-hidden="true"></div><b></b>
      <input type="text" placeholder="输入目录名称，例如 敬拜" autocomplete="off">`;
    const label=(doc?'第 '+((item.page??0)+1)+' 页 · ':'')+'#'+(i+1);
    row.querySelector('b')!.textContent=label;
    const input=row.querySelector('input')!;
    input.value=prior;
    input.oninput=()=>{
      touched.add(input);
      row.classList.toggle('edited',input.value.trim()!==prior);
      update();
    };
    input.setAttribute('aria-label',label+' 目录名称');
    list.append(row);
    return input;
  });
  const empty=document.createElement('p');
  empty.textContent='没有符合条件的页面，试试其他页码或点「全部」。';
  list.append(empty);
  let filter='all';
  function update(prefix='',refresh=false) {
    const q=search.value.normalize('NFKC').trim().toLowerCase();
    const page=/^(?:第\s*)?(\d+)\s*页?$/.exec(q);
    const number=/^#\s*(\d+)$/.exec(q);
    let total=0,changes=0,visible=0;
    inputs.forEach((input,i)=>{
      const entry=entries[i],value=input.value.trim();
      const changed=value!==entry.prior;
      if(value) total++;
      if(changed) changes++;
      const row=input.parentElement!;
      if(refresh) {
        const found=page ? (entry.item.page??0)+1===Number(page[1]) :
          number ? entry.i+1===Number(number[1]) : value.normalize('NFKC').toLowerCase().includes(q);
        row.hidden=!found || (filter==='marked' && !value) || (filter==='changed' && !changed);
      }
      if(!row.hidden) visible++;
    });
    empty.hidden=visible>0;
    filters[0].textContent='全部 '+inputs.length;
    filters[1].textContent='已标记 '+total;
    filters[2].textContent='已修改 '+changes;
    filters.forEach(btn=>btn.setAttribute('aria-pressed',String(filter===btn.dataset.filter)));
    const hint=q ? '找到 '+visible+' 项'+(visible?' · 回车定位首项':'') : '已标记 '+total+' 项 · 现场点目录只定位，不切屏';
    status.textContent=prefix+hint;
    confirm.disabled=importer.disabled || !changes;
  }
  function refreshList() {
    update('',true);
    list.scrollTop=0;
  }
  filters.forEach(btn=>btn.onclick=()=>{
    filter=btn.dataset.filter!;
    if(filter==='all') search.value='';
    refreshList();
  });
  search.oninput=()=>{
    filter='all';
    refreshList();
  };
  search.onkeydown=e=>{
    if(e.key!=='Enter' || e.isComposing) return;
    e.preventDefault();
    inputs.find(input=>!input.parentElement!.hidden)?.focus();
  };
  dialog.onkeydown=e=>{
    if(e.key==='Escape' && !e.isComposing && (search.value || filter!=='all')) {
      e.preventDefault();
      const field=document.activeElement;
      filters[0].click();
      if(field instanceof HTMLInputElement) field.scrollIntoView({block:'nearest'});
      return;
    }
    if((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='f' && !tools.hidden) {
      e.preventDefault();
      search.focus();
      search.select();
    }
  };
  importer.hidden=anchor.type!=='pdf'||!anchor.path;
  const titles=dialog.querySelector<HTMLButtonElement>('[data-titles]')!;
  titles.hidden=importer.hidden;
  titles.onclick=importer.onclick=async e=>{
    const infer=e.currentTarget===titles;
    titles.disabled=true;
    importer.disabled=confirm.disabled=true;
    status.textContent=infer?'正在识别页面标题…':'正在读取 PDF 书签…';
    let message='';
    try {
      const {pdfBookmarks,pdfTitleCandidates}=await import('./pdf.js');
      const marks=await (infer?pdfTitleCandidates:pdfBookmarks)(anchor.path);
      if(!dialog.open) return;
      let added=0;
      entries.forEach(({item},i)=>{
        const name=marks.get(item.page??0);
        if(name && !inputs[i].value.trim() && !touched.has(inputs[i])) {
          inputs[i].value=name;
          inputs[i].parentElement!.classList.add('edited');
          added++;
        }
      });
      message=added?'新增 '+added+' 项，请核对后保存。':infer?'未找到可补充的标题，扫描件请手动填写。':marks.size?'没有可补充的书签。':'未找到书签，可试试「识别页标题」。';
    } catch {message='目录读取失败，可手动填写。';}
    titles.disabled=importer.disabled=false;
    update(message,true);
  };
  dialog.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick=()=>dialog.close();
  dialog.onclose=()=>{reset();dialog.remove();};
  confirm.onclick=()=>{
    if(!dialog.open || confirm.disabled) return;
    if(locked() || current()!==ev || original.length!==ev.items.length || original.some((it,i)=>it!==ev.items[i])
      || entries.some(({item,prior})=>(item.chapterTitle||'')!==prior)) {
      status.textContent='节目单已变化或锁定，请关闭后重新打开';
      return;
    }
    const changes=new Map<ProgramItem['id'],string>();
    inputs.forEach((input,i)=>{
      const {item,prior}=entries[i], title=input.value.trim();
      if(title===prior) return;
      changes.set(item.id,prior);
      if(title) item.chapterTitle=title;
      else delete item.chapterTitle;
    });
    pushUndo('编辑节目目录',()=>{
      for(const it of ev.items) {
        const old=changes.get(it.id);
        if(old) it.chapterTitle=old;
        else if(old==='') delete it.chapterTitle;
      }
      save();
    });
    dialog.close();
    save();
    toast('已更新 '+changes.size+' 处目录 · 可撤销');
  };
  update();
  document.body.append(dialog);
  dialog.showModal();
  const focus=inputs[entries.findIndex(({item})=>item===anchor)];
  focus?.focus({preventScroll:true});
  focus?.scrollIntoView({block:'center'});
  reset(entries.map(e=>e.item));
}
