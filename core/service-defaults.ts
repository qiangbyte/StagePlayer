import {invoke,toast} from './util.js';
import {replacePart,type Part} from './service-plan.js';
import type {ProgramItem,StoredItem} from './program-store.js';

const files=[['creed','使徒信经.pptx'],['offering','乐意奉献.pptx']] as const;
type Build=(path:string,type:'ppt')=>Promise<ProgramItem[]>;

// 私人文稿在应用数据目录内，独立于可清理的媒体库。
export async function loadFixedDecks(build:Build){
  const decks=new Map<string,ProgramItem[]>();
  const media=await invoke('media_library_dir').catch(()=>null);
  if(!media)return decks;
  const root=media.replace(/[\\/]media[\\/]?$/i,'')+'/聚会默认文稿/';
  const paths=files.map(([,name])=>root+name);
  const found=await invoke('existing_files',{paths}).catch(()=>null);
  if(!found)return decks;
  for(const [key,name] of files){
    const path=root+name;
    if(!found.includes(path))continue;
    const pages=await build(path,'ppt').catch(()=>[]);
    if(pages.length)decks.set(key,pages);
    else toast('默认文稿无法读取，请手动添加 '+name);
  }
  return decks;
}

export function fillFixedDecks<T extends StoredItem>(items:T[],parts:Part[],decks:Map<string,ProgramItem[]>,skip:string[]=[]){
  let result:StoredItem[]=items;
  for(const [key,pages] of decks){
    if(skip.includes(key)||!parts.some(([id])=>id===key)||result.some(it=>it.servicePart===key))continue;
    result=replacePart(result,key,pages,parts);
  }
  return result;
}
