// 只比较可读文字。匹配点之间按顺序配对，图像页不推断修改内容。
export function documentDiff(before:string[],after:string[],oldCount:number,newCount:number,
  matched:Map<number,number>,chapters:number,media:number){
  const panel=document.createElement('details');
  panel.className='document-diff';
  const summary=document.createElement('summary');
  panel.append(summary);
  const totals={新增:0,疑似修改:0,删除:0,待核对:0};
  function add(kind:keyof typeof totals,i:number|null,j:number|null){
    const row=document.createElement('div');
    row.dataset.change=kind;
    const label=(index:number|null,text:string[])=>index===null?'—':'第 '+(index+1)+' 页 '+(text[index]||'').trim().slice(0,40);
    row.textContent=kind+'　'+label(i,before)+' → '+label(j,after);
    totals[kind]++;
    panel.append(row);
  }
  let i=0,j=0;
  for(const [x,y] of [...matched.entries()].sort((a,b)=>a[0]-b[0]).concat([[oldCount,newCount]])){
    while(i<x && j<y){
      if(!before[i]?.trim()||!after[j]?.trim())add('待核对',i,j);
      else if(before[i]!==after[j])add('疑似修改',i,j);
      i++;j++;
    }
    while(i<x)add('删除',i++,null);
    while(j<y)add('新增',null,j++);
    if(x<oldCount && before[x]!==after[y])add('疑似修改',x,y);
    i=x+1;j=y+1;
  }
  summary.textContent='新旧对比 · '+oldCount+' → '+newCount+' 页　'+Object.entries(totals).map(([k,v])=>k+' '+v).join(' · ');
  const note=document.createElement('p');
  note.textContent='按提取文字估算，移动页、图片和版式请人工核对。涉及 '+chapters+' 个目录起点、'+media+' 处穿插，具体位置见下方。';
  summary.after(note);
  return panel;
}
