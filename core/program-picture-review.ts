// 无文字层的 PDF：只给出新旧两份文稿中均唯一的缩略图匹配，应用前由用户核对。
export type PagePreview=(box:HTMLElement,index:number,signal:AbortSignal)=>Promise<boolean>;

async function picture(preview:PagePreview,index:number,signal:AbortSignal) {
  signal.throwIfAborted();
  const box=document.createElement('div');
  if(!await preview(box,index,signal))throw Error('无法读取页面');
  signal.throwIfAborted();
  const canvas=box.querySelector('canvas');
  if(!canvas)throw Error('页面没有图像');
  try {
    const data=canvas.getContext('2d')!.getImageData(0,0,canvas.width,canvas.height).data;
    // 纯色转场页不能作为位置依据。
    for(let i=4;i<data.length;i+=4){
      if(data[i]!==data[0]||data[i+1]!==data[1]||data[i+2]!==data[2])return canvas.toDataURL('image/png');
    }
    return '';
  }finally{canvas.width=canvas.height=0;}
}

export function addPictureSearch(dialog:HTMLDialogElement,oldPages:number,newPages:number,
  before:PagePreview,after:PagePreview) {
  const bar=document.createElement('div');
  bar.className='review-find';
  bar.innerHTML='<button type="button" class="btn">按画面查找对应页</button><span role="status">适用于无文字层的 PDF，查找不会改动页码。</span>';
  dialog.querySelector('section')!.before(bar);
  const button=bar.querySelector('button')!;
  const status=bar.querySelector('span')!;
  let controller:AbortController|undefined;
  dialog.addEventListener('close',()=>controller?.abort(),{once:true});
  button.onclick=async()=>{
    if(controller){controller.abort();return;}
    controller=new AbortController();
    const {signal}=controller;
    button.textContent='停止查找';
    const rows=[...dialog.querySelectorAll<HTMLElement>('article[data-cut]')];
    const cuts=new Set(rows.map(row=>Number(row.dataset.cut)));
    try{
      // 仅保留穿插点的画面；其它页面逐张比对后立即释放。
      const targets=new Map<string,number>();
      const matches=new Map<number,number>();
      let done=0;
      const read=async(preview:PagePreview,page:number)=>{
        status.textContent='正在比对 '+(++done)+' / '+(oldPages+newPages);
        if(done%4===0)await new Promise(resolve=>setTimeout(resolve,0));
        return picture(preview,page-1,signal);
      };
      for(const cut of cuts){
        if(cut>oldPages)throw Error('原版页数不符');
        const key=await read(before,cut);
        if(key)targets.set(key,targets.has(key)?0:cut);
      }
      for(let i=1;i<=oldPages;i++){
        if(cuts.has(i))continue;
        targets.delete(await read(before,i));
      }
      for(let i=1;i<=newPages;i++){
        const cut=targets.get(await read(after,i));
        if(cut)matches.set(cut,matches.has(cut)?0:i);
      }
      signal.throwIfAborted();
      let found=0;
      for(const row of rows){
        const n=matches.get(Number(row.dataset.cut));
        if(!n)continue;
        found++;
        const input=row.querySelector('input')!;
        const choice=document.createElement('button');
        choice.type='button';
        choice.className='mini-btn review-suggestion';
        choice.textContent=row.classList.contains('custom-page')?'画面匹配 · 使用新版第 '+n+' 页':'画面匹配 · 放到新版第 '+n+' 页后';
        choice.onclick=()=>{
          input.value=String(n);
          input.dispatchEvent(new Event('input'));
          row.querySelector('details')!.open=true;
          input.focus();
        };
        row.querySelector('details')!.before(choice);
      }
      status.textContent='找到 '+found+' / '+rows.length+' 个对应位置。请逐项核对，重复或变化的画面需手动指定。';
      button.hidden=true;
    }catch{
      status.textContent=signal.aborted?'已停止，页码未变。':'无法完成画面对比，请手动核对。';
    }finally{
      controller=undefined;
      button.textContent='按画面查找对应页';
    }
  };
}
