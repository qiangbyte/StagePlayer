import type {Part} from './service-plan.js';
type Deck = Required<NonNullable<Awaited<ReturnType<typeof import('./ppt-lyrics-import.js').readPptLyrics>>>>;
type Row = ReturnType<typeof classifyFile>;
export type Proof = ReturnType<typeof inspectLyrics>[number];
import { partsForKind, kindLabel, isWorshipPart, kinds } from './service-plan.js';
import { fileName, esc, invoke } from './util.js';

export function classifyFile(path: string, kind: string, date: string, partList?: Part[]) {
  const list = partList || partsForKind(kind);
  const name = fileName(path).normalize('NFKC').replace(/\s/g,'');
  const m = name.match(/(?:^|\D)(?:20)?(\d{2})[年._-]?(\d{2})[月._-]?(\d{2})(?!\d)/);
  const day = m ? '20'+m[1]+'-'+m[2]+'-'+m[3] : '';
  const type = /安息日|周六|星期六/.test(name) ? 'sabbath' : /主日|周日|礼拜日|星期日/.test(name) ? 'sunday' : '';
  const reference = /字幕|直播|绿幕/.test(name);
  const builtinPatterns: Record<string, RegExp> = {
    notice: /通知|报告|家事|周报|公告/,
    sermon: /证道|讲道|讲章|信息分享|讲题/,
    creed: Object.hasOwn(kinds,kind) ? /使徒信经|欢迎新人/ : /使徒信经/,
    offering: /奉献/,
    prayer: /主祷文/,
    welcome: /欢迎/,
    worship: /敬拜|诗歌|赞美/,
  };
  const keys = list.filter(([k, title]) => {
    const pat = builtinPatterns[k];
    if (pat && pat.test(name)) return true;
    const cleanTitle = String(title || '').replace(/\s/g, '');
    return cleanTitle.length >= 2 && name.includes(cleanTitle);
  });
  const key = keys.length === 1 ? keys[0][0] : '';
  const ppt = /\.pptx?$/i.test(name);
  const reason = reference ? '字幕或直播参考版' : (type && (kind === 'sunday' || kind === 'sabbath') && type !== kind) ? '聚会类型不同' :
    day && day !== date ? '日期不同' : isWorshipPart(key) && !ppt ? '敬拜需要 PPT' :
    !key ? '请指定环节' : '';
  return {path, day, type, ppt, reason, key:reason ? '' : key};
}

export async function batchRows(paths: string[], kind: string, date: string, partList?: Part[], progress?: import('./import-progress.js').Progress) {
  const list = partList || partsForKind(kind);
  const seen = new Map<string, Row>(), rows = [];
  for (const [index,path] of [...new Set(paths)].entries()) {
    progress?.file(index,'正在核对日期和重复文件…');
    if (!/\.(pptx?|pdf|jpg|jpeg|png)$/i.test(path)) continue;
    const row = classifyFile(path,kind,date,list);
    const hash = await invoke('service_file_digest',{path}).catch(()=>null);
    if (hash && seen.has(hash)) {
      const other = seen.get(hash)!;
      const duplicate = !other.key && row.key ? other : row;
      if (duplicate===other) seen.set(hash,row);
      duplicate.key = '';
      duplicate.reason = '内容重复，默认跳过';
    } else if (hash) seen.set(hash,row);
    else row.reason = [row.reason,'未核验重复'].filter(Boolean).join(' · ');
    rows.push(row);
  }
  for (const [key] of list) {
    const same = rows.filter(r=>r.key===key);
    if (same.length>1) for (const row of same) {
      row.key = '';
      row.reason = '同一环节有多个文件，请选择';
    }
  }
  return rows;
}

// 只在确认后复制文件。调用方在所有环节解析成功后才替换草稿。
export function reviewBatch(rows: Row[], kind: string, date: string, occupied: Set<string>, partList?: Part[]) {
  if (!rows.length) throw new Error('请选择 PPT、PDF 或图片');
  const list = partList || partsForKind(kind);
  return new Promise<Map<string, string[]> | undefined>(resolve=>{
    const dialog = document.createElement('dialog');
    dialog.className = 'director-sheet svc-dialog';
    dialog.id = 'svc-batch';
    dialog.innerHTML = '<header><strong>核对本周文件</strong><span>'+esc(kindLabel(kind))+' · '+esc(date)+'</span><button class="mini-btn" data-close>取消</button></header>'+
      '<p>仅导入已分配的文件。同一环节选择多份时按下列顺序合并，替换该环节原有内容。</p><section>'+
      rows.map((r,i)=>'<label><div><strong title="'+esc(r.path)+'">'+esc(fileName(r.path))+'</strong><small>'+
        esc([r.day,r.type ? kindLabel(r.type) : '',r.reason].filter(Boolean).join(' · ')||'根据文件名识别')+'</small></div>'+
        '<select aria-label="文件 '+(i+1)+' 的环节"><option value="">跳过</option>'+
        list.filter(([key])=>!isWorshipPart(key)||r.ppt).map(([key,name])=>
          '<option value="'+esc(key)+'" '+(r.key===key?'selected':'')+'>'+esc(name)+(occupied.has(key)?' · 替换':'')+'</option>'
        ).join('')+'</select></label>').join('')+'</section><footer><span role="status"></span><button class="btn primary" data-apply>确认分配</button></footer>';
    const apply = dialog.querySelector<HTMLButtonElement>('[data-apply]')!;
    let groups: Map<string, string[]>, selected: typeof groups | undefined;
    dialog.onchange = ()=>{
      groups = new Map();
      let total = 0;
      dialog.querySelectorAll('select').forEach((s,i)=>{
        if (!s.value) return;
        if (!groups.has(s.value)) groups.set(s.value,[]);
        groups.get(s.value)!.push(rows[i].path);
        total++;
      });
      apply.disabled = !total;
      dialog.querySelector<HTMLElement>('[role=status]')!.textContent = '已选 '+total+' 份 · '+groups.size+' 个环节 · 跳过 '+(rows.length-total)+' 份';
    };
    dialog.querySelector<HTMLElement>('[data-close]')!.onclick=()=>dialog.close();
    apply.onclick=()=>{ selected = groups; dialog.close(); };
    dialog.onclose=()=>{ dialog.remove(); resolve(selected); };
    (dialog.onchange as () => void)();
    document.body.append(dialog);
    dialog.showModal();
  });
}

// 逐页消耗相同句子的出现次数，不能用封面或别页的同一句抵消漏句。
export function missingLyricLines(lines:string[],body:string){
  const clean=(s:string)=>s.normalize('NFKC').replace(/[\s\p{P}]/gu,'');
  const available=new Map<string,number>();
  for(const text of body.split('\n')){
    const key=clean(text);
    available.set(key,(available.get(key)||0)+1);
  }
  return lines.filter(text=>{
    const key=clean(text);
    if(!key)return false;
    const n=available.get(key)||0;
    if(n)available.set(key,n-1);
    return !n;
  });
}

export function inspectLyrics(path: string, deck: Deck, groups: Deck['groups']) {
  const seen = new Map<string, number>();
  const byPage=new Map<number,Deck['groups'][number]>();
  for(const group of groups)for(const page of group.pages)byPage.set(page,group);
  return deck.lines.map((lines,i)=>{
    const key = lines.join('').replace(/\s/g,'');
    const reasons = [];
    const group = byPage.get(i);
    const body=group?.bodyByPage?.[i];
    const removed=body===undefined?[]:missingLyricLines(lines,body);
    if(removed.length)reasons.push('有 '+removed.length+' 行未进入本页歌词');
    if (!key) reasons.push('无文字，检查图片页');
    else {
      if (seen.has(key)) reasons.push('与第 '+seen.get(key)+' 页相同，可能是副歌');
      else seen.set(key,i+1);
      if (lines.length>5 || lines.some(l=>Array.from(l).length>24)) reasons.push('文字较长');
      if (!group) reasons.push('未收录');
      else if (!group.titlePage && i===group.pages[0] && group.song.source!=='ppt-bible') reasons.push('歌名由首句推断');
    }
    const first=group?.pages[0];
    return {path,page:i,...(removed.length?{removed,body}:{}),title:group?.song.title || '',text:lines.join('\n'),reason:reasons.join(' · '),
      first,generated:first===i ? group!.song.text : undefined};
  });
}

export function openProof(pages: Proof[]) {
  const dialog = document.createElement('dialog');
  dialog.className='director-sheet svc-dialog';
  dialog.id='svc-proof';
  dialog.innerHTML='<header><strong>敬拜校对</strong><span></span><button class="mini-btn">完成</button></header>'+
    '<section><div class="proof-left"><label><input type="checkbox"> 只看提醒</label><div></div></div>'+
    '<div class="proof-page"><small></small><div class="proof-slide"></div></div><div class="proof-text"><strong></strong><pre></pre><pre class="proof-diff"></pre>'+
    '<details><summary>查看生成的完整分段</summary><div></div></details></div></section>';
  const find=(s: string)=>dialog.querySelector<HTMLElement>(s)!;
  const filter=find('input') as HTMLInputElement, list=find('.proof-left div');
  const flagged=pages.filter(p=>p.reason).length;
  find('header span').textContent=pages.length+' 页 · '+flagged+' 页需核对';
  filter.checked=!!flagged;
  filter.disabled=!flagged;
  async function view(page: Proof, btn: HTMLButtonElement) {
    list.querySelector<HTMLElement>('[aria-current]')?.removeAttribute('aria-current');
    btn.setAttribute('aria-current','page');
    find('small').textContent=fileName(page.path)+' · 原稿第 '+(page.page+1)+' 页';
    find('.proof-text strong').textContent=page.title||'未识别到分组';
    find('pre').textContent=page.text||'本页未提取到文字';
    const diff=find('.proof-diff');
    diff.hidden=!page.removed?.length;
    diff.textContent=diff.hidden?'':'未进入本页歌词（可能是页眉或水印）\n'+page.removed!.join('\n')+
      '\n\n生成的本页歌词\n'+page.body;
    const generated=pages.find(p=>p.path===page.path && p.page===page.first)?.generated;
    find('details').hidden=!generated;
    find('details div').textContent=generated||'';
    const box=document.createElement('div');
    find('.proof-slide').replaceChildren(box);
    box.textContent='正在读取原稿…';
    try {
      const {mountSlidePreview}=await import('./ppt.js');
      if (!await mountSlidePreview(box,page.path,page.page)) throw new Error();
    } catch { box.textContent='无法预览原稿，请核对源文件'; }
  }
  filter.onchange=()=>{
    list.replaceChildren();
    for (const page of pages) {
      if (filter.checked && !page.reason) continue;
      const btn=document.createElement('button');
      btn.textContent='第 '+(page.page+1)+' 页 · '+(page.reason||page.title);
      btn.title=fileName(page.path);
      btn.onclick=()=>view(page,btn);
      list.append(btn);
    }
    (list.firstElementChild as HTMLElement | null)?.click();
  };
  find('header button').onclick=()=>dialog.close();
  dialog.onclose=()=>dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  (filter.onchange as () => void)();
}
