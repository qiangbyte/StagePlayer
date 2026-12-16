import {lsGet,lsSet,toast} from './util.js';
import {getServiceKinds} from './service-plan.js';

const key='sp.service.drafts.v1';
const data=new Map();
for (const pair of [].concat(lsGet(key,[]) || [])) {
  if (!Array.isArray(pair)) continue;
  const [id,state]=pair;
  if (typeof id!=='string' || !Array.isArray(state?.changes)) continue;
  if (!state.changes.every(p=>Array.isArray(p) && typeof p[0]==='string' && p[0] && Array.isArray(p[1]))) continue;
  data.set(id,{...state,changes:new Map(state.changes)});
}
let failed=false;
function writeAll() {
  const ok=lsSet(key,Array.from(data,([k,v])=>[k,{...v,changes:[...v.changes]}]));
  if (!ok && !failed) toast('草稿写入失败，仅在当前窗口有效。请释放空间并保存聚会',6000);
  failed=!ok;
  return ok;
}
export function pruneDraftKind(kind) {
  if (!kind) return;
  if (data.delete('new:'+kind)) writeAll();
}
export function draftShelf(edit) {
  const id=kind=>(edit?'event:'+edit.id:'new')+':'+kind;
  return {
    get(kind){return data.get(id(kind));},
    set(kind,state) {
      const allowed = Object.hasOwn(getServiceKinds(),kind) || (edit && edit.service?.kind === kind);
      if (!allowed) return;
      data.set(id(kind),{...state,changes:new Map(state.changes)});
      writeAll();
    },
    delete(kind){if(data.delete(id(kind))) writeAll();},
    get localOnly(){return failed;},
  };
}
