// 主控的操作模式和画面回退。只持有上一帧和临时插播前的帧，不写入节目单。
import {on} from './sp-bus.js';
import {toast,esc} from './util.js';
import {getCurrentProgramEvent as eventNow, programActiveItem as active, clearProgramFilter, programStep} from './program.js';
import {activate,programTransition} from './program-activate.js';
import {previewProgram,standbyOnClick,sharedStandby,paintMode} from './program-standby.js';
import {mountStandbyThumb} from './program-thumbs.js';
import {getCurrentOutput,claimOutputSeq,pushToOutput,isOutputBlack,isOutputFrozen} from './output-main.js';
import {captureLyricPosition,getLyricsRemoteState,playLyricsItem,lyricsStep} from './lyrics-show.js';
import {bibleQuickNavigate} from './bible-quick.js';
import {captionReadiness,checkCaptionLink} from './lan-caption.js';
import {resendStage} from './lan-sync.js';
import {parts,servicePreparation} from './service-plan.js';

const $=id=>document.getElementById(id);
let current,previous,pinned,temporary='',eventId,mode='manage',lockOwned=false;
let viewKey='', observer, warningTimer, lastWarning='';
const live=()=>mode==='live';
const partNames=new Map(parts);

function syncEvent() {
  const id=eventNow()?.id;
  if (eventId===id) return;
  eventId=id;
  current=previous=pinned=null;
  temporary=viewKey='';
}
function pin(kind) {
  syncEvent();
  if (!temporary) pinned=current;
  temporary=kind;
}
function record(out) {
  syncEvent();
  if (temporary && out!==pinned?.out && out?.kind!==({'经文':'bible','诗歌':'lyricshow','背景':'blank'})[temporary]) {
    temporary='';
    pinned=null;
  }
  if (pinned && out===pinned.out) {
    current=pinned;
    pinned=null;
    temporary='';
  } else {
    const item=!temporary && current?.item?.type==='lyrics' && out?.kind==='lyricshow'
      && out.songId && current.out.songId===out.songId ? current.item : undefined;
    if (current && current.out!==out && !temporary) previous=current;
    current=out?.kind && out.kind!=='none' ? {out,item,lyric:captureLyricPosition(out)} : null;
  }
  queueMicrotask(paint);
}
function targetFrame() {
  return temporary ? pinned : previous;
}
async function restore() {
  syncEvent();
  const frame=targetFrame();
  if (!frame) return;
  if (programTransition()?.phase==='loading') return toast('请等待节目加载或先取消切换');
  const item=frame.item && eventNow()?.items.find(it=>it.id===frame.item.id);
  if (frame.item && (!item || item.type!==frame.item.type || item.path!==frame.item.path || item.page!==frame.item.page))
    return toast('原节目已移除或替换，请重新选择');
  const send=seq=>{
    frame.lyric?.();
    return pushToOutput(frame.out,seq);
  };
  const ok=item ? await activate(item,send) : send(claimOutputSeq());
  if (ok) {
    pinned=null;
    temporary='';
    if (current) current.item=item;
    paint();
  }
}

export function stageInterruptionStep(delta) {
  if (!temporary) return false;
  if (temporary==='经文' && bibleQuickNavigate(delta)) return true;
  if (temporary==='诗歌' && getCurrentOutput()?.kind==='lyricshow') {
    lyricsStep(delta);
    return true;
  }
  if (temporary==='背景') {toast('应急背景中 · 点「返回原画面」继续');return true;}
  return false;
}

function pickSong() {
  const songs=getLyricsRemoteState().songs;
  const dialog=document.createElement('dialog');
  dialog.className='director-sheet svc-dialog';
  dialog.id='room-song';
  dialog.innerHTML='<header><strong>临时诗歌</strong><span>播放后可返回原画面</span><button class="mini-btn">取消</button></header>'+
    '<input placeholder="输入歌名" aria-label="搜索临时诗歌"><section></section>';
  const input=dialog.querySelector('input'), list=dialog.querySelector('section');
  function draw() {
    list.replaceChildren();
    for (const song of songs.filter(s=>s.title.toLowerCase().includes(input.value.trim().toLowerCase()))) {
      const btn=document.createElement('button');
      btn.innerHTML='<strong>'+esc(song.title)+'</strong> 临时播放';
      btn.onclick=()=>{
        const saved={temporary,pinned};
        try {
          pin('诗歌');
          if (!playLyricsItem({songId:song.id},claimOutputSeq())) throw new Error('没有可播放的歌词');
          dialog.close();
        } catch(err) {({temporary,pinned}=saved);toast(err.message);}
      };
      list.append(btn);
    }
    if (!list.children.length) list.textContent='没有匹配的歌曲';
  }
  input.oninput=draw;
  dialog.querySelector('header button').onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  draw();
  dialog.showModal();
  input.focus();
}

function paintLink() {
  const btn=$('room-resend');
  const {running,clients,ready}=captionReadiness();
  btn.hidden=!running;
  btn.disabled=!clients;
  btn.title=checkCaptionLink().detail;
  btn.textContent=clients?'重新同步 '+ready+'/'+clients:'从机未连接';
  const problem=running && clients && ready<clients;
  btn.classList.toggle('attention',!!problem);
  clearTimeout(warningTimer);
  if (!problem) {lastWarning='';return;}
  warningTimer=setTimeout(()=>{
    const detail=checkCaptionLink().detail;
    if (detail!==lastWarning && live()) {
      toast('从机需要检查 · '+detail,4500);
      lastWarning=detail;
    }
  },2500);
}

function paint() {
  syncEvent();
  const frame=targetFrame();
  const back=$('room-return');
  back.disabled=!frame;
  back.textContent=temporary?'返回原画面':'上一画面';
  back.title=frame ? '恢复 '+(frame.item?.name || frame.out.title || frame.out.ref || '刚才的画面') : '尚无可恢复的画面';
  $('room-normal').hidden=!isOutputBlack()&&!isOutputFrozen();
  $('room-interrupt').hidden=!temporary;
  $('room-interrupt').textContent=temporary==='背景'?'应急背景':'临时'+temporary;
  if (mode==='prepare') {
    const ev=eventNow(), service=ev?.service;
    const progress=service && servicePreparation(ev.items,service.noticeFrom && !service.noticeReviewed);
    $('room-prep-summary').textContent=progress ?
      '必备环节 '+progress.ready+' / '+progress.required+(progress.pending.has('notice')?' · 通知待核对':'') :
      '当前节目单 '+(ev?.items.length||0)+' 项';
    $('room-plan').textContent=service?'调整本场':'筹备聚会';
  }
  if (!live()) return;
  const ev=eventNow(), item=active(), board=$('room-board');
  const key=item?.servicePart, response=item?.responseGroup;
  const group=response ? ev.items.filter(i=>i.responseGroup===response)
    : key ? ev.items.filter(i=>i.servicePart===key) : ev?.items || [];
  const staged=sharedStandby().id;
  const i=group.findIndex(it=>it.id===item?.id);
  $('room-context').textContent=temporary ? '临时'+temporary+' · '+(current?.out.title||current?.out.ref||'返回后继续流程') :
    (response?'回应诗歌':partNames.get(key)||ev?.name||'节目单')+'  '+(i<0?'待开始':(i+1)+' / '+group.length)+
    (key==='sermon' ? (i===group.length-1?' · 末页锁定':' · 翻页笔控制') : '');
  const sig=JSON.stringify([ev?.id,key,response,group.map(it=>it.id)]);
  if (viewKey!==sig) {
    viewKey=sig;
    observer?.disconnect();
    board.replaceChildren();
    board.dataset.part=key||'';
    observer=new IntersectionObserver(entries=>{
      for (const entry of entries) if (entry.isIntersecting) {
        const el=entry.target;
        observer.unobserve(el);
        mountStandbyThumb(el,group[+el.dataset.index]).catch(()=>{el.textContent='无法预览';});
      }
    },{root:board,rootMargin:'150px'});
    group.forEach((it,index)=>{
      const btn=document.createElement('button');
      btn.dataset.id=it.id;
      const text=it.type==='lyrics' ? String(it.text||'').replace(/^\[[^\]]+\]\s*/,'') : '';
      btn.innerHTML='<small>'+String(index+1).padStart(2,'0')+'　'+esc(it.name||it.title||it.type)+'</small>'+
        (text?'<div class="room-words">'+esc(text)+'</div>':'<div class="pg-thumb" data-index="'+index+'"></div>');
      btn.onclick=e=>{
        btn.blur();
        if (eventNow()?.id!==ev.id) return;
        const target=eventNow().items.find(t=>t.id===it.id);
        if (target) e.altKey||standbyOnClick() ? previewProgram(target.id) : activate(target);
      };
      board.append(btn);
      if (!text) observer.observe(btn.lastElementChild);
    });
    if (!group.length) board.textContent='暂无节目，请切到筹备模式添加';
  }
  for (const btn of board.children) {
    const show=btn.dataset.id===item?.id;
    if (show && !btn.classList.contains('on')) btn.scrollIntoView({block:'nearest'});
    btn.classList.toggle('on',show);
    btn.classList.toggle('queued',btn.dataset.id===staged);
  }
}

export function initStageRoom(setLock) {
  $('show-clock').insertAdjacentHTML('beforeend',
    '<div id="room-tools"><select aria-label="操作模式" id="room-mode"><option value="manage">管理模式</option><option value="prepare">筹备模式</option><option value="live">现场模式</option></select>'+
    '<button id="room-return" disabled>上一画面</button><button id="room-normal" hidden>恢复输出</button>'+
    '<button id="room-resend" hidden></button><button id="room-tools-more">应急</button></div>');
  $('show-clock').insertAdjacentHTML('afterend',
    '<div id="room-prep"><strong id="room-prep-summary"></strong><button id="room-plan"></button><button id="room-check">检查并预加载</button><button id="room-go">进入现场</button></div>'+
    '<div id="room-controls"><strong id="room-context"></strong><button id="room-prev">上一页</button><button id="room-next">下一页</button>'+
    '<button id="room-reading">临时经文</button><button id="room-song-open">临时诗歌</button><button id="room-bg">应急背景</button></div>'+
    '<div id="room-interrupt" hidden></div><div id="room-board"></div>');
  function change(next) {
    mode=next;
    $('room-mode').value=mode;
    document.body.classList.toggle('room-live',live());
    document.body.classList.toggle('room-prepare',mode==='prepare');
    paintMode();
    if (live()) {
      lockOwned=!document.body.classList.contains('live-locked');
      if (lockOwned) setLock(true,true);
      clearProgramFilter();
      toast('现场模式 · 已上锁，单击操作遵循底栏播放设置');
    } else {
      if (lockOwned && document.body.classList.contains('live-locked')) setLock(false,true);
      lockOwned=false;
      observer?.disconnect();
      viewKey='';
      $('room-board').replaceChildren();
      $('panel-program').classList.remove('room-expanded');
    }
    paint();
    paintLink();
  }
  $('room-mode').onchange=e=>{e.target.blur();change(e.target.value);};
  $('room-plan').onclick=()=>$(eventNow()?.service?'service-edit':'service-new')?.click();
  $('room-check').onclick=async()=>{
    try { await (await import('./preshow-check.js')).runPreShowCheck(true); }
    catch(err) {toast('检查失败 · '+err.message);}
  };
  $('room-go').onclick=()=>change('live');
  $('room-tools-more').onclick=e=>{
    e.target.blur();
    $('panel-program').classList.toggle('room-expanded');
  };
  $('room-return').onclick=e=>{e.target.blur();restore().catch(err=>toast(err.message));};
  $('room-normal').onclick=()=>document.dispatchEvent(new CustomEvent('sp:restore-output-view'));
  $('room-resend').onclick=resendStage;
  $('room-reading').onclick=()=>$('btn-bible-quick').click();
  $('room-song-open').onclick=pickSong;
  $('room-bg').onclick=e=>{
    e.target.blur();
    pin('背景');
    pushToOutput({kind:'blank',title:'',body:'',subtitle:'',bg:'linear-gradient(140deg,#102738,#134156 48%,#101929)',blankKind:'title'},claimOutputSeq());
  };
  for (const [id,dir] of [['room-prev',-1],['room-next',1]]) {
    $(id).onclick=e=>{e.target.blur(); if (!stageInterruptionStep(dir)) programStep(dir);};
  }
  on('sp:leaving-video',out=>{if(current?.out.kind==='video') current.out=out;});
  on('sp:output-changed',record);
  on('sp:caption-readiness',paintLink);
  document.addEventListener('sp:temporary-reading',()=>{if ($('panel-program').classList.contains('active')) pin('经文');});
  document.addEventListener('sp:program-activated',e=>{
    syncEvent();
    if (current && e.detail.type!=='audio') {
      current.item=active();
      pinned=null;
      temporary='';
    }
    paint();
  });
  for (const name of ['sp:output-black-change','sp:output-freeze-change','sp:standby-changed','sp:onair-refresh'])
    document.addEventListener(name,()=>queueMicrotask(paint));
  on('sp:module-change',m=>{if (live() && m!=='program') change('manage');});
  document.addEventListener('sp:room-unlock',()=>{if (live()) change('manage');});
  paint();
  paintLink();
}
