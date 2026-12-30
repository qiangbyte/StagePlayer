import {fileName,toast} from './util.js';
import {getOverride,mediaPageKey,setOverride,clearOverride} from './page-overrides.js';
import {prepareCorrections,corrections,type Correction,type Letter} from './pdf-corrections.js';
import type {PdfDocument,RenderTask} from '../lib/pdfjs/pdf.min.mjs';

export async function editPdfLetters(path:string,index:number){
  const key=mediaPageKey(path,index),prior=getOverride(key);
  const dialog=document.createElement('dialog');
  dialog.id='pdf-correction';
  dialog.setAttribute('aria-label','PDF 原位改字');
  dialog.innerHTML=`<header><strong>原位改字</strong><span></span><button data-zoom>放大</button><button data-overlay>整页叠字…</button><button data-cancel aria-label="取消">×</button></header>
    <p>点击原页上的错字，输入一个新字后预览。仅修改软件内的显示，原文件保持不变。</p>
    <div class="pc-scroll"><div class="pc-page"></div></div>
    <div role="status">正在读取本页文字…</div>
    <footer><label>替换为 <input aria-label="替换为" disabled autocomplete="off"></label>
    <button data-try disabled>预览改字</button><button data-undo disabled>还原此字</button>
    <button data-reset disabled>恢复原页</button><button data-save disabled>保存修改</button></footer>`;
  const find=<T extends HTMLElement=HTMLButtonElement>(s:string)=>dialog.querySelector<T>(s)!;
  const wrap=find<HTMLElement>('.pc-page'),status=find<HTMLElement>('[role=status]');
  const input=find<HTMLInputElement>('input'),save=find('[data-save]');
  find('header span').textContent=fileName(path)+' · 第 '+(index+1)+' 页';
  const changes=new Map<number,Correction>(corrections(path,index).map(c=>[c.at,c]));
  let doc:PdfDocument|undefined,owned=false,task:RenderTask|undefined,selected:Letter|undefined;
  let rendering=false,dirty=false,mismatch=false;
  function sync(){
    const valid=!!selected&&Array.from(input.value.trim()).length===1&&input.value.trim()!==selected.to;
    input.disabled=rendering||!selected;
    find('[data-try]').disabled=rendering||!valid;
    find('[data-undo]').disabled=rendering||!selected||!changes.has(selected.at);
    find('[data-reset]').disabled=rendering||(!changes.size&&!prior?.pageText);
    save.disabled=rendering||mismatch||!dirty||!!input.value.trim();
  }
  function choose(letter:Letter,el:HTMLElement){
    wrap.querySelector('.selected')?.classList.remove('selected');
    el.classList.add('selected');
    selected=letter;input.value='';
    status.textContent='已选「'+letter.to+'」 · 输入新字，按 Enter 预览';
    sync();input.focus({preventScroll:true});
  }
  async function paint(){
    if(!doc||!dialog.open)return;
    rendering=true;sync();
    const letters:Letter[]=[];
    const canvas=document.createElement('canvas');
    const page=await doc.getPage(index+1);
    const size=page.getViewport({scale:1});
    const vp=page.getViewport({scale:Math.min(2400/size.width,3400/size.height)});
    canvas.width=Math.ceil(vp.width);canvas.height=Math.ceil(vp.height);
    const ctx=canvas.getContext('2d')!;
    const restore=await prepareCorrections(page,ctx,[...changes.values()],letters);
    if(!dialog.open)return;
    try{
      task=page.render({canvasContext:ctx,viewport:vp});
      await task.promise;
    }finally{restore?.();task=undefined;}
    if(!dialog.open)return;
    const areas=document.createDocumentFragment();
    let applied=0;
    for(const letter of letters){
      if(letter.width<=0||letter.height<=0)continue;
      const hit=document.createElement('button');
      hit.tabIndex=-1;hit.className='pc-hit';
      hit.title=letter.to;
      Object.assign(hit.style,{left:letter.left*100+'%',top:letter.top*100+'%',width:letter.width*100+'%',height:letter.height*100+'%'});
      if(letter.from!==letter.to){hit.classList.add('modified');applied++;}
      hit.onclick=()=>choose(letter,hit);
      areas.append(hit);
    }
    wrap.replaceChildren(canvas,areas);
    mismatch=applied!==changes.size;
    rendering=false;
    const fallback=letters.filter(l=>l.fallback).length;
    status.textContent=!letters.length?'本页没有可定位的文字，可能是扫描图或轮廓字。可使用整页叠字。':
      applied!==changes.size?'有改字无法匹配原页，请恢复原页后重新选择。':
      prior?.pageText&&!dirty?'本页已有整页叠字。保存原位修改将替换旧叠字。':
      fallback?'有 '+fallback+' 个字使用系统字体，字形可能不同，请核对预览。':
      applied?'已预览 '+applied+' 处改字 · 使用原页字形':'请选择要修改的字';
    sync();

  }
  function failed(err:unknown){
    if(!dialog.open)return;
    status.textContent='无法预览原位修改 · '+String(err);
    save.disabled=true;
  }
  function change(to:string){
    if(!selected||rendering)return;
    const {at,from,x,y}=selected;
    if(to===from)changes.delete(at);
    else changes.set(at,{at,from,to,x,y});
    dirty=true;selected=undefined;input.value='';
    void paint().catch(failed);
  }
  input.oninput=()=>{sync();if(input.value.trim())status.textContent=Array.from(input.value.trim()).length===1?'请先预览改字，再保存':'每次只能替换一个字';};
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();find('[data-try]').click();}};
  dialog.onkeydown=e=>e.stopPropagation();
  find('[data-try]').onclick=()=>change(input.value.trim());
  find('[data-undo]').onclick=()=>{if(selected)change(selected.from);};
  find('[data-reset]').onclick=()=>{
    changes.clear();dirty=true;selected=undefined;input.value='';
    void paint().catch(failed);
  };
  find('[data-zoom]').onclick=()=>{
    find('[data-zoom]').textContent=wrap.classList.toggle('large')?'适合宽度':'放大';
  };
  find('[data-cancel]').onclick=()=>dialog.close();
  find('[data-overlay]').onclick=()=>dialog.close('overlay');
  save.onclick=()=>{
    if(getOverride(key)?.updatedAt!==prior?.updatedAt)return toast('本页已变化，请重新打开');
    if(changes.size){
      if(!setOverride(key,{source:'pdf',pageText:undefined,pdfCorrections:[...changes.values()]}))return;
    }else clearOverride(key);
    dialog.close('saved');
  };
  const closed=new Promise<string>(resolve=>{dialog.onclose=()=>{
    task?.cancel();dialog.remove();
    if(owned)void doc?.destroy().catch(()=>{});
    resolve(dialog.returnValue);
  };});
  document.body.append(dialog);dialog.showModal();
  void import('./pdf.js').then(async({peekPdfDoc,readPdf})=>{
    const shared=peekPdfDoc(path);
    if(shared)doc=shared;
    else{doc=await readPdf(path);owned=true;}
    if(!dialog.open){if(owned)await doc.destroy();return;}
    await paint();
  }).catch(failed);
  return closed;
}
