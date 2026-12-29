import {invoke} from './util.js';
import {contentPart} from './program-folder-rules.js';
import type {detectMediaType} from './util.js';
import type {Proof} from './service-batch.js';
import {isWorshipPart} from './service-plan.js';

export type FolderRow={
  path:string; relative:string; type:NonNullable<ReturnType<typeof detectMediaType>>;
  part:string; checked:boolean; version:string; updated:boolean;
  reason:string; warning:string; versionMatch?:boolean; content?:string; manual?:boolean; choice?:boolean;
  digest?:string; note?:string; muted?:boolean;
  songs?:NonNullable<Awaited<ReturnType<typeof import('./ppt-lyrics-import.js').readPptLyrics>>>['songs'];
  proof?:Proof[]; proofSummary?:string; issues?:number; original?:boolean;
};

export const pathKey=(path:string)=>path.replace(/\\/g,'/').toLowerCase();

// 后台轮询只读目录。打开核对窗口才读取文稿，且同一窗口内不重复解析。
export async function inspectDocument(row:FolderRow,service:boolean){
  if(row.digest===undefined){
    row.digest=await invoke('service_file_digest',{path:row.path}).catch(()=>null)||'';
  }
  if(!service)return;
  const worship=row.type==='ppt'&&isWorshipPart(row.part);
  const classify=row.reason==='按格式预选'&&row.content===undefined;
  if(!classify&&(!worship||row.proof!==undefined))return;
  if(classify)row.content='';
  try{
    if(row.type==='pdf'){
      const {inspectPdfIntro}=await import('./pdf.js');
      const pages=await inspectPdfIntro(row.path);
      row.content=contentPart(pages,false);
      if(!pages.some(lines=>lines.join('').trim()))row.note='前两页未提取到文字';
    }else{
      const {slideLines,isSongTitleSlide,lyricsFromPresentation}=await import('./ppt-lyrics-import.js');
      const doc=await invoke('parse_pptx',{path:row.path,lyricsOnly:true});
      const pages=doc.slides.map(slideLines).filter(lines=>lines.length);
      if(classify)row.content=contentPart(pages,pages.some(isSongTitleSlide));
      if(!pages.length)row.note='未提取到文字';
      if(worship||row.content==='worship'){
        row.proof=[];
        try{
          const deck=lyricsFromPresentation(doc,row.path,{proof:true});
          if(!deck?.groups)throw Error();
          const {inspectLyrics}=await import('./service-batch.js');
          row.proof=inspectLyrics(row.path,deck as Required<typeof deck>,deck.groups);
          if(row.digest)row.songs=deck.songs;
          const alerts=row.proof.filter(p=>p.reason);
          row.issues=alerts.length;
          row.proofSummary=deck.songCount+' 首诗歌 · '+deck.bibleCount+' 段经文'+
            (alerts.length?' · '+alerts.length+' 页需核对':' · '+deck.slideCount+' 页');
        }catch{
          row.note='未识别出歌词，可选择按原稿翻页';
        }
      }
    }
  }catch{
    if(worship)row.proof=[];
    row.note='正文读取失败，请核对环节';
  }
}

export async function verifyDocument(row:FolderRow,path:string){
  if(!row.digest)return;
  const digest=await invoke('service_file_digest',{path});
  if(digest!==row.digest)throw Error('核对后文件已变动，请重新扫描：'+row.relative);
}

// 只剥离明确的版本尾标，保留堂次、序号和括号里的数字。
function documentVersion(path:string){
  const normalized=pathKey(path);
  const slash=normalized.lastIndexOf('/');
  const name=normalized.slice(slash+1).normalize('NFKC');
  const match=/^(.+)\.(pptx?|pdf)$/.exec(name);
  if(!match)return;
  const [,stem,ext]=match;
  const base=stem.replace(/[\s_-]*(?:最新(?:版)?|最终版|定稿版?|\((?:最新(?:版)?|最终版|定稿版?)\))\s*$/,'');
  if(!base)return;
  return {key:normalized.slice(0,slash+1)+base+'.'+ext,marked:base!==stem};
}

function flagVersions(rows:FolderRow[],seen:string[]){
  const existing=new Map<string,string>();
  for(const path of seen){
    const v=documentVersion(path);
    if(v)existing.set(v.key,path);
  }
  const groups=new Map<string,{row:FolderRow;marked:boolean;modified:bigint}[]>();
  for(const row of rows){
    row.versionMatch=false;
    if(row.warning||row.muted)continue;
    const v=documentVersion(row.path);
    if(!v)continue;
    const prior=existing.get(v.key);
    if(prior&&pathKey(prior)!==pathKey(row.path)){
      row.warning='已导入同名版本 · '+pathKey(prior).split('/').pop();
      row.versionMatch=true;
      row.checked=row.choice??false;
      continue;
    }
    const group=groups.get(v.key)??[];
    // Rust 的版本串为大小-修改时间（纳秒），不能用文件大小判断新旧。
    const modified=BigInt(/^\d+-(\d+)$/.exec(row.version)?.[1]||0);
    group.push({row,marked:v.marked,modified});
    groups.set(v.key,group);
  }
  for(const group of groups.values()){
    if(group.length<2||!group.some(v=>v.marked))continue;
    group.sort((a,b)=>Number(b.marked)-Number(a.marked)||
      (a.modified===b.modified?a.row.relative.localeCompare(b.row.relative,'zh-CN'):a.modified>b.modified?-1:1));
    const preferred=group[0].row;
    for(const {row} of group.slice(1)){
      row.warning='同名版本 · 推荐 '+preferred.relative;
      row.versionMatch=true;
      row.checked=row.choice??false;
    }
  }
}

// 先按日期、堂次和版本排除不合适的文件，再从相同内容里优先选原件。
export function flagDuplicates(rows:FolderRow[],known:Record<string,string>={},seen:string[]=[]){
  flagVersions(rows,seen);
  const imported=new Map(Object.entries(known).map(([key,hash])=>[hash,key]));
  const first=new Map<string,FolderRow>();
  const copy=(r:FolderRow)=>Number(/(?:\(\d+\)|副本|拷贝|copy)(?:\.\w+)?$/i.test(r.relative.normalize('NFKC')));
  const ordered=rows.filter(r=>r.digest&&!r.warning).sort((a,b)=>
    copy(a)-copy(b)||a.relative.localeCompare(b.relative,'zh-CN',{numeric:true}));
  for(const row of ordered){
    const digest=row.digest!;
    const other=first.get(digest);
    const previous=imported.get(digest);
    if(previous||other){
      row.warning=previous?'内容已导入 · '+previous.split('/').pop():'内容相同 · '+other!.relative;
      row.checked=row.choice??false;
    }else first.set(digest,row);
  }
}
