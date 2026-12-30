interface Snapshot { version?: number; revision?: number; savedAt: number; data: Record<string,string> }
interface Patch {base: number; savedAt: number; changes: Record<string,string | null>}
type Save = {backup: boolean; json: string; patch?: never} | {backup: boolean; patch: Patch};
type Invoke = (cmd: 'store_load' | 'store_backup' | 'store_save', args: Save) => Promise<unknown>;
declare const globalThis: {
  window: {addEventListener(): void; __TAURI__: {core: {invoke: Invoke}}};
  document: {addEventListener(): void; getElementById(): {querySelectorAll(): never[]; appendChild(): void}; createElement(): {remove(): void}};
  localStorage: Pick<Storage,'length' | 'key' | 'getItem' | 'setItem' | 'removeItem'>;
  setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
};
declare const window: {__TAURI_INTERNALS__: object};
import assert from 'node:assert/strict';
import {lsSet} from '#core/util.js';

const disk = JSON.stringify({savedAt:3,data:{'sp.program':'new','sp.songs':'newer'}} satisfies Snapshot);
const state = new Map<string,string>();
let blockSongs = false;
let invoke: Invoke;
globalThis.window = {addEventListener(){},__TAURI__:{core:{invoke:(...args)=>invoke(...args)}}};
globalThis.document = {
  addEventListener(){},
  getElementById:()=>({querySelectorAll:()=>[],appendChild(){}}),
  createElement:()=>({remove(){}}),
};
globalThis.localStorage = {
  get length(){return state.size;},
  key:i=>[...state.keys()][i],
  getItem:key=>state.get(key) ?? null,
  setItem(key,value){
    if(blockSongs && key==='sp.songs') throw Error('quota');
    state.set(key,String(value));
  },
  removeItem:key=>state.delete(key),
};

const realTimer = globalThis.setTimeout;
globalThis.setTimeout = (fn,ms) => {
  const timer=realTimer(fn,ms);
  if(ms>=8000) timer.unref();
  return timer;
};
const saves: Save[]=[];
for (const scenario of ['ok','quota','backup','timeout','mid-save']) {
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?'+scenario);
  state.clear();
  state.set('sp.__savedAt','1');
  state.set('sp.program','old');
  state.set('sp.songs','old');
  blockSongs=scenario==='quota';
  let resume!: (value?: string) => void;
  saves.length=0;
  invoke=async(cmd,args)=>{
    if (cmd==='store_load') {
      if (scenario==='timeout') return new Promise(resolve=>{resume=resolve;});
      return disk;
    }
    if (cmd==='store_backup') {
      if (scenario==='backup') throw Error('backup');
      return;
    }
    assert.equal(cmd,'store_save');
    saves.push(args);
    if (scenario==='mid-save' && saves.length===1) return new Promise(resolve=>{resume=resolve;});
  };
  const action=await store.hydrateFromFile(25);
  if (scenario==='timeout') {
    resume(disk);
    await new Promise(resolve=>setImmediate(resolve));
  }
  assert.equal(saves.length,0);
  if (scenario==='ok'||scenario==='mid-save') {
    assert.equal(action,'restore');
    assert.equal(state.get('sp.__savedAt'),'3');
    assert.equal(state.get('sp.songs'),'newer');
  } else {
    assert.equal(action,'failed');
    assert.equal(state.get('sp.__savedAt'),'1');
    assert.equal(state.get('sp.program'),'old');
    assert.equal(state.get('sp.songs'),'old');
  }
  lsSet('sp.program','first');
  const first=store.flushStore();
  if (scenario==='mid-save') {
    await new Promise(resolve=>setImmediate(resolve));
    lsSet('sp.program','second');
    resume();
    await first;
    assert.equal(state.get('sp.__dirty'),'1');
    await store.flushStore();
    assert.equal((JSON.parse((saves[1] as Extract<Save,{json:string}>).json) as Snapshot).data['sp.program'],'"second"');
  }
  assert.ok(await first);
  assert.equal(saves[0].backup,action==='failed');
  assert.ok(!state.has('sp.__dirty'));
  console.log('Store recovery',scenario,'PASS');
}

blockSongs=false;
window.__TAURI_INTERNALS__={};
for (const scenario of ['patch','conflict','failed-read']) {
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?db-'+scenario);
  state.clear();
  state.set('sp.pref','old');
  if (scenario==='conflict') {
    state.set('sp.__dbRevision','2');
    state.set('sp.__dirty','1');
  }
  const backups: Snapshot[]=[];
  saves.length=0;
  invoke=async(cmd,args)=>{
    if (cmd==='store_load') {
      if (scenario==='failed-read') throw Error('unavailable');
      return JSON.stringify({version:2,revision:3,savedAt:20,data:{'sp.theme':'1','sp.program':'2'}});
    }
    if (cmd==='store_backup') return backups.push(JSON.parse((args as Extract<Save,{json:string}>).json));
    assert.equal(cmd,'store_save');
    saves.push(args);
    if (saves.length===1) throw Error('disk full');
    return args.patch!.base+1;
  };
  const action=await store.hydrateFromFile();
  if (scenario==='failed-read') {
    assert.equal(action,'failed');
    lsSet('sp.theme',2);
    assert.equal(await store.flushStore(),false);
    assert.equal(saves.length,0);
    assert.ok(!state.has('sp.__dirty'));
  } else {
    assert.equal(action,'restore');
    assert.equal(backups[0].data['sp.pref'],'old');
    assert.ok(!state.has('sp.pref'));
    assert.ok(!state.has('sp.__dirty'));
    lsSet('sp.theme',2);
    assert.equal(await store.flushStore(),false);
    assert.equal(await store.flushStore(),true);
    assert.deepEqual(saves[1].patch!.changes,{'sp.theme':'2'});
    assert.equal(saves[1].patch!.base,3);
    state.delete('sp.program');
    assert.equal(await store.flushStore(),true);
    assert.deepEqual(saves[2].patch!.changes,{'sp.program':null});
    assert.equal(saves[2].patch!.base,4);
  }
  console.log('SQLite',scenario,'PASS');
}

for (const [index,invalid] of [
  {revision:-1}, {revision:2**53}, {savedAt:0}, {revision:0,savedAt:0},
  {data:null}, {data:[]}, {data:{'sp.program':null}},
].entries()) {
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?invalid-'+index);
  state.clear();
  state.set('sp.program','keep');
  const calls: string[]=[];
  invoke=async cmd=>{
    calls.push(cmd);
    return JSON.stringify({version:2,revision:2,savedAt:5,data:{'sp.program':'bad'},...invalid});
  };
  assert.equal(await store.hydrateFromFile(),'failed');
  assert.equal(state.get('sp.program'),'keep');
  assert.equal(await store.flushStore(),false);
  assert.deepEqual(calls,['store_load']);
}
console.log('Invalid SQLite snapshots preserve cache and block writes PASS');

{
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?stamp-retry');
  state.clear();
  const saves: Patch[]=[];
  invoke=async(cmd,args)=>{
    if (cmd==='store_load') return JSON.stringify({version:2,revision:1,savedAt:1,data:{}});
    assert.equal(cmd,'store_save');
    saves.push(args.patch!);
    return args.patch!.base+1;
  };
  await store.hydrateFromFile();
  lsSet('sp.program','changed');
  const set=localStorage.setItem;
  localStorage.setItem=(k,v)=>{
    if(k==='sp.__dbRevision') throw Error('quota');
    set(k,v);
  };
  assert.equal(await store.flushStore(),false);
  assert.ok(state.has('sp.__dirty'));
  localStorage.setItem=set;
  assert.equal(await store.flushStore(),true);
  assert.equal(saves.length,1);
  assert.equal(state.get('sp.__dbRevision'),'2');
  assert.equal(state.get('sp.__savedAt'),String(saves[0].savedAt));
  assert.ok(!state.has('sp.__dirty'));
  console.log('Retry committed database stamp without duplicate save PASS');
}

{
  // v0.1.x 没有数据库版本号，单独残留的时间戳不能代表整场删除。
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?legacy-empty');
  state.clear();
  state.set('sp.__savedAt','99');
  const calls: string[]=[];
  invoke=async cmd=>{
    calls.push(cmd);
    return JSON.stringify({version:2,revision:1,savedAt:20,data:{'sp.program.events':'[{"id":"old"}]'}});
  };
  assert.equal(await store.hydrateFromFile(),'restore');
  assert.equal(state.get('sp.program.events'),'[{"id":"old"}]');
  assert.equal(await store.flushStore(),true);
  assert.deepEqual(calls,['store_load']);
}
console.log('Legacy timestamp without cached data preserves migrated events PASS');

{
  // 强制退出时仅缓存有新改动，重启后同一数据库版本应先备份、只补写一次。
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?interrupted');
  state.clear();
  state.set('sp.__dbRevision','5');
  state.set('sp.__dirty','1');
  state.set('sp.program.events','[{"id":"临时场次"}]');
  saves.length = 0;
  invoke = async (cmd,args) => {
    if (cmd === 'store_load') return JSON.stringify({version:2,revision:5,savedAt:30,data:{'sp.program.events':'[]'}});
    assert.equal(cmd,'store_save');
    saves.push(args);
    return 6;
  };
  assert.equal(await store.hydrateFromFile(),'local');
  assert.equal(await store.flushStore({drain:true}),true);
  assert.equal(saves.length,1);
  assert.equal(saves[0].backup,true);
  assert.equal(saves[0].patch!.base,5);
  assert.deepEqual(saves[0].patch!.changes,{'sp.program.events':'[{"id":"临时场次"}]'});
  assert.equal(state.get('sp.__dbRevision'),'6');
  assert.ok(!state.has('sp.__dirty'));
  console.log('Interrupted edits recovered and drained once PASS');
}

{
  // 脏标记没写上时，同一数据库版本下的本机改动不能被存档盖掉。
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?dirty-miss');
  state.clear();
  state.set('sp.__dbRevision','5');
  state.set('sp.__savedAt','30');
  state.set('sp.program.events','[{"id":"未落盘"}]');
  invoke = async (cmd) => {
    if (cmd === 'store_load') return JSON.stringify({version:2,revision:5,savedAt:30,data:{'sp.program.events':'[]'}});
    return 6;
  };
  assert.equal(await store.hydrateFromFile(),'local');
  assert.equal(state.get('sp.program.events'),'[{"id":"未落盘"}]');
  console.log('Missing dirty flag keeps unsynced cache PASS');
}

{
  // 读到存档后本地缓存再抛错，不能继续把残缺数据写回数据库。
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?hydrate-throw');
  state.clear();
  saves.length = 0;
  let loaded = false;
  invoke = async (cmd) => {
    if (cmd === 'store_load') {
      loaded = true;
      return JSON.stringify({version:2,revision:3,savedAt:20,data:{'sp.theme':'1'}});
    }
    saves.push({backup:false,json:''});
    return 4;
  };
  const read = localStorage.getItem.bind(localStorage);
  localStorage.getItem = (key) => {
    if (loaded && key === 'sp.__savedAt') throw Error('ls-get-failed');
    return read(key);
  };
  assert.equal(await store.hydrateFromFile(),'failed');
  localStorage.getItem = read;
  assert.equal(await store.flushStore(),false);
  assert.equal(saves.length,0);
  console.log('Hydrate throw after load blocks writes PASS');
}

{
  const store: typeof import('#core/store-sync.js') = await import('../src/js/store-sync.js?corrupt-events');
  state.clear();
  state.set('sp.__dbRevision','5');
  state.set('sp.__savedAt','30');
  state.set('sp.program.events','{broken');
  state.set('sp.theme','1');
  invoke = async (cmd) => {
    if (cmd === 'store_load') return JSON.stringify({version:2,revision:5,savedAt:30,data:{'sp.program.events':'[{"id":"完整场次"}]','sp.theme':'1'}});
    return 6;
  };
  assert.equal(await store.hydrateFromFile(),'restore');
  assert.equal(state.get('sp.program.events'),'[{"id":"完整场次"}]');
  console.log('Corrupt program cache restores database events PASS');
}
