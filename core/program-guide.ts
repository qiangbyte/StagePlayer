type Step = [selector:string,title:string,tip:string];
const steps:Step[]=[
  ['#pg-folder-new','从文件夹创建节目单','把 PPT、PDF、视频和音频放在同一目录，文件名前加 01、02 标明顺序。点高亮按钮选目录。已有节目单可直接核对场次。'],
  ['#program-events .file-item.active, #program-events','核对当前场次','看左侧选中的场次名称和堂次。需要换场时，在活动或聚会下选择正确的场次。确认后点下一步。'],
  ['#pg-items [data-id], #pg-items','检查第一张画面','按顺序核对节目和歌词。按住 Alt 单击节目卡可预选，Esc 取消预选。普通单击可能立即播放。'],
  ['#pg-preshow-check-quick','检查投影和声音','接好投影仪，按 Win + P 选“扩展”。点演前自检查看缺失素材、显示器和声卡。关闭自检后继续。'],
  ['#stage-manual','分清预监和大屏','手动预监开启时，换页仅更新预监，确认后点直切。自动模式会直接切画面。音频独立控制。'],
  ['#btn-fs-output','确认投影位置','先核对当前画面和目标显示器。点全屏输出或按 F 会真的投屏。只看教程请点下一步。'],
  ['#btn-timers-toggle','按需设置倒计时','点倒计时，选时间并勾选自动开播，核对场次和首张画面。手动预监模式仍需直切。无需倒计时可跳过。'],
  ['#pg-next','按流程切换节目','退出搜索框。Enter 播放下一条，Shift + Enter 回上一条。Alt 单击可先预选，Ctrl + Enter 播放预选。'],
  ['#btn-black','临时隐藏画面','B 切换黑屏，再按一次恢复。声音可能继续。大屏没有变化时，检查黑屏、冻结和手动预监。'],
  ['#btn-close-output','结束与交接','演出结束后先停音乐和视频，确认可以关屏，再点顶栏的关闭。点完成引导只收起提示，不改变播放。']
];
export function initProgramGuide(){
  const trigger=document.getElementById('pg-learn')!;
  if(!trigger)return;
  const card=document.createElement('aside');
  card.id='pg-guide';
  card.popover='manual';
  card.setAttribute('aria-label','节目单操作引导');
  card.innerHTML=`<div><span></span><button type="button" data-exit>退出引导</button></div>
    <section aria-live="polite"><strong></strong><p></p></section>
    <small>实际操作会生效，翻阅提示不会播放或投屏。</small>
    <div><button type="button" data-back>上一步</button><button type="button" data-forward>下一步</button></div>`;
  const get=(s:string)=>card.querySelector<HTMLElement>(s)!;
  const back=get('[data-back]'),next=get('[data-forward]');
  let index=0,timer=0,marked:HTMLElement|null=null,view='';
  let folder:HTMLDialogElement|null=null,checking=false;
  function mark(el:HTMLElement|null){
    if(el===marked)return;
    marked?.classList.remove('pg-guide-focus');
    marked=el;
    marked?.classList.add('pg-guide-focus');
  }
  function stop(){
    clearInterval(timer);
    timer=0;
    mark(null);
    card.remove();
    folder=null;checking=false;view='';
    trigger.textContent='开启引导模式';
  }
  function update(){
    if(!timer)return;
    const dialog=Array.from(document.querySelectorAll<HTMLDialogElement>('dialog[open]')).at(-1);
    if(folder&&!folder.open){
      if(folder.returnValue==='created')index=1;
      folder=null;
    }
    if(checking&&!document.querySelector('#preshow[open]')){checking=false;index=4;}
    const picking=index===0&&dialog?.matches('.folder-create');
    const check=index===3&&dialog?.id==='preshow';
    if(picking)folder=dialog!;
    if(check)checking=true;
    // 其他对话框（例如文稿核对）打开期间让出操作空间。
    if((dialog&&!picking&&!check)||!document.querySelector('#panel-program.active')||
      document.querySelector('#countdown-modal:not(.hidden),.sp-modal-mask:not(.hidden)')){
      card.hidePopover();mark(null);return;
    }
    const host=dialog||document.body;
    if(card.parentElement!==host)host.append(card);
    const [selector,title,tip]:Step=picking?
      ['[data-confirm]','核对后再创建','先选活动或聚会，核对日期、堂次和勾选的素材。用“预览顺序”检查次序。确认创建后继续，取消可重新选目录。']:
      check?['[data-close]','查看自检结果','检查警告和缺失文件，修复后重新检查。关闭自检继续引导。']:steps[index];
    const target=selector.split(", ").map(part=>host.querySelector<HTMLElement>(part)).find(el=>el?.getClientRects().length)??null;
    const id=selector+!!target;
    if(view!==id){
      view=id;
      get('span').textContent='引导模式　'+(index+1)+' / '+steps.length;
      get('strong').textContent=title;
      get('p').textContent=tip+(target?'':' 当前控件未显示，可展开面板或跳过。');
      back.hidden=!index||!!dialog;
      next.hidden=!!dialog;
      next.textContent=!index?'已有场次':index===steps.length-1?'完成引导':'下一步';
      if(target&&!dialog)target.scrollIntoView({block:'nearest',inline:'nearest'});
    }
    mark(target);
    if(!card.matches(':popover-open'))card.showPopover();
    const r=target?.getBoundingClientRect();
    const w=card.offsetWidth,h=card.offsetHeight;
    let x=innerWidth-w-16,y=innerHeight-h-16;
    if(r){
      x=r.right+w+24<innerWidth?r.right+12:r.left>w+24?r.left-w-12:r.left;
      y=x>=r.right||x+w<=r.left?r.top:r.bottom+h+24<innerHeight?r.bottom+12:r.top-h-12;
    }
    card.style.left=Math.max(8,Math.min(x,innerWidth-w-8))+'px';
    card.style.top=Math.max(8,Math.min(y,innerHeight-h-8))+'px';
  }
  // 目录很小时，选择和创建可能在两次定位之间完成。
  document.addEventListener('close',e=>{
    const box=e.target;
    if(!timer||!(box instanceof HTMLDialogElement))return;
    if(index===0&&box.matches('.folder-create'))folder=box;
    if(index===3&&box.id==='preshow')checking=true;
    update();
  },true);
  trigger.onclick=()=>{
    if(timer){stop();return;}
    index=0;
    trigger.textContent='退出引导模式';
    timer=window.setInterval(update,180);
    update();
  };
  card.onclick=e=>e.stopPropagation();
  get('[data-exit]').onclick=stop;
  back.onclick=()=>{index=Math.max(0,index-1);update();};
  next.onclick=()=>{if(index===steps.length-1)stop();else{index++;update();}};
}
