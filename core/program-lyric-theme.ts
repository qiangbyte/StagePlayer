import type {ProgramItem} from './program-store.js';
import {parseLyricSheet,renderLyricShowInto,themedBackground} from './lyrics-show-render.js';
import {lsGet,toast} from './util.js';

type Theme=NonNullable<ProgramItem['lyricTheme']>;
type Style=NonNullable<Theme['style']>;
let dismiss:(()=>void)|undefined;

export function openLyricTheme(title:string,items:ProgramItem[],apply:(theme?:Theme)=>boolean){
  dismiss?.();
  const notes=document.getElementById('stage-notes')!;
  const preview=document.getElementById('preview')!;
  const panel=document.createElement('section');
  panel.id='pg-lyric-theme';
  panel.setAttribute('aria-label','本组歌词主题');
  panel.innerHTML=`
    <header><div><strong>歌词主题</strong><small></small></div><button data-close aria-label="取消并关闭">×</button></header>
    <div class="lt-sample"><div></div><span>仅预览</span></div>
    <div class="lt-options">
      <div class="lt-presets"></div>
      <label>背景<input type="color" data-key="gradient"><button data-original>沿用原背景</button></label>
      <label>背景压暗<input data-key="dim" type="range" min="0" max="0.9" step="0.01"><output></output></label>
      <label>歌词颜色<input type="color" data-key="textColor"></label>
      <label>显示模式<select data-key="mode"></select></label>
      <label>字体<select data-key="font"></select></label>
      <label>字号<input type="range" data-key="scale" min="0.75" max="2.4" step="0.01"><output></output></label>
      <label>歌词位置<select data-key="valign"></select></label>
      <details><summary>更多显示设置</summary>
        <label>切换动画<select data-key="anim"></select></label>
        <label>字幕质感<select data-key="textFx"></select></label>
        <label>字间距<input data-key="letterSpacing" type="range" min="0" max="0.35" step="0.01"><output></output></label>
        <label>行间距<input data-key="lineHeight" type="range" min="1" max="2.2" step="0.05"><output></output></label>
        <label><input type="checkbox" data-key="showLabel">显示段落名</label>
        <label><input type="checkbox" data-key="showTitle">显示歌名</label>
      </details>
    </div>
    <footer><small>仅本场本组 · 下次播放生效</small><div><button data-reset>恢复原设置</button><button data-apply>应用到本组</button></div></footer>`;
  const find=<T extends HTMLElement=HTMLElement>(s:string)=>panel.querySelector<T>(s)!;
  find('header small').textContent=title+' · '+items.length+' 页';
  const item=items.find(it=>it.sectionIndex!==0&&it.text)||items[0];
  const sheet=parseLyricSheet(item.text||title);
  const base:Style={font:'fzchs',anim:'fade',showLabel:true,showTitle:false,letterSpacing:0,lineHeight:1.35,
    textColor:'#ffffff',valign:'center',textFx:'depth',scale:1,...lsGet('sp.lyrics.style',{}) as Style};
  if(item.fontScale)base.scale=item.fontScale;
  const inherited=lsGet('sp.lyrics.style',{}) as {view?:string;step?:number};
  const defaultMode=inherited?.view==='page'?'page':inherited?.step===2?'line2':'line';
  const initial=item.lyricTheme;
  let draft:Theme={...initial,style:{...initial?.style}};
  const sample=find('.lt-sample div') as HTMLElement&{_lshowRO?:ResizeObserver};
  const controls=Array.from(panel.querySelectorAll<HTMLInputElement|HTMLSelectElement>('[data-key]'));
  const presets=[['暮金','#c8902e','#ffffff'],['深蓝','#215bb8','#fff4da'],['松绿','#167764','#ffffff'],['绛紫','#653395','#ffdfa1']];
  const chroma=item.bg?.mode==='chroma';
  for(const [name,color,textColor] of presets){
    const button=document.createElement('button');
    button.textContent=name;
    button.style.setProperty('--tone',color);
    button.onclick=()=>{draft.gradient=color;draft.style!.textColor=textColor;refresh();};
    find('.lt-presets').append(button);
  }
  if(chroma){
    find('.lt-presets').textContent='绿幕保留原背景';
    find('[data-original]').closest('label')!.hidden=true;
    find('[data-key=dim]').closest('label')!.hidden=true;
  }
  for(const el of controls){
    const key=el.dataset.key!;
    if(el instanceof HTMLSelectElement){
      const source=document.getElementById('lshow-'+(key==='textFx'?'text-fx':key)) as HTMLSelectElement;
      for(const opt of source.options)el.add(new Option(opt.text,opt.value));
    }
    el.oninput=()=>{
      const value=el instanceof HTMLInputElement&&el.type==='checkbox'?el.checked:el.type==='range'?Number(el.value):el.value;
      Object.assign(key==='mode'||key==='gradient'||key==='dim'?draft:draft.style!,{[key]:value});
      refresh();
    };
  }
  let raf=0;
  function refresh(){
    const style={...base,...draft.style};
    const bg=themedBackground(item.bg,draft);
    const mode=draft.mode||defaultMode;
    const values:Record<string,unknown>={...style,gradient:bg.color,dim:bg.dim,mode};
    for(const el of controls){
      const key=el.dataset.key!,v=values[key];
      if(el instanceof HTMLInputElement&&el.type==='checkbox')el.checked=!!v;
      else el.value=String(v);
      if(el.type==='range')el.nextElementSibling!.textContent=key==='dim'?Math.round(Number(v)*100)+'%':Number(v).toFixed(2)+(key==='scale'?'×':'');
    }
    find('.lt-presets').querySelectorAll('button').forEach((b,i)=>b.setAttribute('aria-pressed',String(draft.gradient===presets[i][1])));
    cancelAnimationFrame(raf);
    raf=requestAnimationFrame(()=>{
      sample.replaceChildren();
      const video=bg.mode==='video';
      find('.lt-sample span').textContent=video?'文字预览 · 视频未播放':'仅预览';
      renderLyricShowInto(sample,{...sheet,title,active:0,view:mode==='page'||sheet.sections[0]?.type==='bible'?'page':'scroll',step:mode==='line2'?2:1,style:{...style,anim:'none'},
        bg:{...bg,mode:video?'gradient':bg.mode,anim:false}},{preview:true,muted:true,videoPoster:true});
    });
  }
  const abort=new AbortController();
  const signal=abort.signal;
  function position(){
    const side=preview.getBoundingClientRect();
    const siblings=Array.from(preview.children);
    const top=Math.max(...siblings.slice(0,siblings.indexOf(notes)).filter(el=>el!==panel).map(el=>el.getBoundingClientRect().bottom));
    const dock=document.getElementById('bg-audio-dock')!;
    const space=side.bottom-top-(dock.offsetHeight?190:0)-18;
    const floating=side.width<285||space<400||document.getElementById('app')!.classList.contains('preview-collapsed');
    if(floating&&panel.parentElement!==document.body)document.body.append(panel);
    if(!floating&&panel.parentElement!==preview)notes.before(panel);
    panel.classList.toggle('lt-floating',floating);

    panel.style.setProperty('--lt-right',Math.max(8,innerWidth-side.left+6)+'px');
  }
  let layoutFrame=0;
  const observer=new ResizeObserver(()=>{
    cancelAnimationFrame(layoutFrame);
    layoutFrame=requestAnimationFrame(position);
  });
  function close(){
    observer.disconnect();cancelAnimationFrame(layoutFrame);abort.abort();cancelAnimationFrame(raf);
    sample._lshowRO?.disconnect();panel.remove();dismiss=undefined;
  }
  dismiss=close;
  find('[data-close]').onclick=close;
  find('[data-original]').onclick=()=>{delete draft.gradient;delete draft.dim;refresh();};
  find('[data-reset]').onclick=()=>{draft={style:{}};refresh();};
  find('[data-apply]').onclick=()=>{
    const theme=Object.keys(draft.style!).length||draft.mode||draft.gradient||draft.dim!=null?draft:undefined;
    if(!apply(theme))return;
    close();toast('已保存本组歌词主题 · 下次播放生效');
  };
  panel.addEventListener('keydown',e=>{
    if(e.key!=="Escape"&&!["Enter"," ","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
    e.stopPropagation();
    if(e.key==='Escape'){e.preventDefault();close();}
  });
  document.addEventListener('sp:module-change',close,{signal});
  window.addEventListener('resize',position,{signal});
  notes.before(panel);
  observer.observe(preview);
  observer.observe(document.getElementById('preview-wrap')!);
  observer.observe(document.getElementById('preview-next')!);
  observer.observe(document.getElementById('bg-audio-dock')!);
  position();refresh();
}
