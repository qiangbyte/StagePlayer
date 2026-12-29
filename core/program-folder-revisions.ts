import {invoke,lsGet,lsSet} from './util.js';
import {runImport,type Progress} from './import-progress.js';
import type {ProgramItem,ProgramEvent} from './program-store.js';
import {pathKey,verifyDocument,type FolderRow} from './program-folder-review.js';

export interface DocumentLink {token:string;local:string}
export type ReplaceFolderDocument=(ev:ProgramEvent,item:ProgramItem,path:string,p:Progress,undo:()=>void)=>Promise<string|void>;
export type Binding={docs?:Record<string,DocumentLink>;root:string;recursive:boolean;seen:string[];versions?:Record<string,string>;digests?:Record<string,string>;muted?:Record<string,string>;assignments?:Record<string,string>};
export const storageKey=(id:string)=>'sp.folder.'+id;
export function binding(id:string){
  const value=lsGet(storageKey(id),null) as Binding|null;
  return value && typeof value.root==='string' && Array.isArray(value.seen)?value:null;
}

// 只认创建该组节目时记录的标记和素材库路径，避免误替换同名或另一个环节的文稿。
export function linkedDocument(target:ProgramEvent|undefined,link:Binding|null,row:FolderRow){
  if(!target?.id||!row.updated||!row.digest||!link||!['pdf','ppt'].includes(row.type))return;
  const key=pathKey(row.path),ref=link.docs?.[key];
  if(!ref||link.digests?.[key]===row.digest)return;
  return target.items.find(it=>it.folderDocId===ref.token&&it.path===ref.local&&it.type===row.type&&
    (it.servicePart||'')===row.part);
}

export async function reviseDocument(target:ProgramEvent,link:Binding,row:FolderRow,replace:ReplaceFolderDocument){
  const item=linkedDocument(target,link,row);
  if(!item||!target.id||!row.digest)return false;
  const key=pathKey(row.path),id=target.id,ref=link.docs![key];
  const previous=link.versions?.[key],digest=link.digests?.[key];
  const changed=()=>document.getElementById('pg-folder-sync')?.dispatchEvent(new CustomEvent('folder-change'));
  const undo=()=>{
    const saved=binding(id);
    if(saved?.docs?.[key]?.token!==ref.token||saved.versions?.[key]!==row.version)return;
    saved.docs[key]=ref;
    saved.versions[key]=previous||'';
    if(saved.digests)saved.digests[key]=digest||'';
    if(saved.muted)delete saved.muted[key];
    lsSet(storageKey(id),saved);
    changed();
  };
  const local=await runImport('核对文稿更新',[row.path],async progress=>{
    progress.stage('正在核对文件版本…');
    await verifyDocument(row,row.path);
    const source=/\.ppt$/i.test(row.path)?await invoke('ensure_pptx',{path:row.path}):row.path;
    return replace(target,item,source,progress,undo);
  });
  if(!local)return false;
  link.docs![key]={...ref,local};
  link.versions={...link.versions,[key]:row.version};
  link.digests={...link.digests,[key]:row.digest};
  if(link.muted)delete link.muted[key];
  if(!lsSet(storageKey(id),link))throw Error('文稿已替换，文件夹记录保存失败');
  changed();
  return true;
}
