import type {Request, Applied, Receipt, Mixer, Change} from '#core/stage.js';
type Ack = Pick<Receipt, 'id' | 'state'> & Partial<Receipt>;
type Listener = (event: {payload: Ack | Applied}) => void;
interface Control {
  classList: {toggle(): void};
  querySelector(selector: string): Control | null;
  querySelectorAll(): Control[];
  textContent?: string;
  _dismissTimer?: number;
  setAttribute?(): void;
  appendChild?(): void;
  remove?(): void;
}
declare const globalThis: {
  document: {getElementById: typeof element; createElement: typeof element; querySelectorAll(): Control[]};
  window: {__TAURI_INTERNALS__: object; __TAURI__: {
    core: {invoke(cmd: string, args: {request: Request}): unknown};
    event: {listen(name: string, fn: Listener): Promise<unknown>};
  }};
  setTimeout(fn: () => void, ms: number): NodeJS.Timeout;
};
declare const document: {getElementById(id: string): Control | null};
// 无磁盘、无窗口。模拟 Tauri 的两条独立返回路径，刻意颠倒回执与事件顺序。
import assert from 'node:assert/strict';

const hooks = new Map<string, Listener>();
const calls: {request: Request; resolve(ack: Ack): void}[] = [];
const elements = new Map<string, Control>();
function element(id: string): Control {
  if (!elements.has(id)) elements.set(id, {
    classList: {toggle() {}}, querySelector: element, querySelectorAll: () => [],
    setAttribute() {}, appendChild() {}, remove() {},
  });
  return elements.get(id)!;
}
globalThis.document = {getElementById:element, createElement:element, querySelectorAll:()=>[]};
globalThis.window = {
  __TAURI_INTERNALS__: {},
  __TAURI__: {
    core:{invoke(cmd, {request}) {
      if (cmd === 'stage_read') return {...bus.mixer, revision:7};
      assert.equal(cmd, 'stage_apply');
      return new Promise(resolve => calls.push({request, resolve}));
    }},
    event:{listen:async (name, fn) => hooks.set(name, fn)},
  },
};
const bus = await import('#core/stage-bus.js');
const updates: number[] = [];
await bus.restoreStage();
const controls: Partial<Parameters<typeof bus.bindStage>[0]> = {changed: previous => updates.push(previous.revision)};
bus.bindStage(controls as Parameters<typeof bus.bindStage>[0]);
bus.mixer.program = {kind:'lyricshow',title:''};
bus.setConnected(true);
assert.equal(element('#stage-program').textContent,'歌词');
const send = (name: string, payload: Ack | Applied) => hooks.get(name)!({payload});
const tick = () => new Promise(resolve => setImmediate(resolve));
const receipt = () => element('#stage-receipt').textContent;
const accepted: number[] = [];
const record = (state: Mixer) => accepted.push(state.revision);
const first = bus.applyStage({toggle:'black'}, record);
const second = bus.applyStage({toggle:'black'}, record);
await tick();
assert.equal(calls.length,1);
assert.equal(calls[0].request.expectedRevision,7);
assert.equal(bus.mixer.black,false);
const ack = {id:calls[0].request.id, state:{...bus.mixer,revision:8,black:true},output:true};
send('stage:applied',{revision:99,frame:0});
send('stage:applied',{revision:8,frame:0});
send('stage:state',ack);
assert.equal(receipt(),'输出已接收');
calls[0].resolve(ack);
assert.equal((await first)!.black,true);
await tick();
assert.equal(calls[1].request.expectedRevision,8);
assert.ok(calls[1].request.issuedAt <= Date.now());
const next = {id:calls[1].request.id, state:{...bus.mixer,revision:9,black:false}, output:true};
calls[1].resolve(next);
await second;
send('stage:state',ack);
send('stage:applied',{revision:8,frame:0});
send('stage:applied',{revision:9,frame:1});
assert.equal(receipt(),'同步中');
send('stage:applied',{revision:9,frame:0});
assert.equal(receipt(),'输出已接收');
assert.deepEqual(updates,[7,8]);
const denied = bus.applyStage({toggle:'manual'}, record);
const dependent = bus.applyStage({preview:{kind:'blank'}});
await tick();
calls[2].resolve({id:calls[2].request.id,state:{...bus.mixer,revision:10,frozen:true},error:'版本冲突'});
assert.equal(await denied,null);
assert.equal(await dependent,null);
assert.deepEqual(accepted,[8,9]);
assert.equal(calls.length,3);
assert.equal(bus.mixer.frozen,true);
assert.equal(bus.mixer.manual,false);
const retry = bus.applyStage({toggle:'frozen'});
await tick();
assert.equal(calls[3].request.expectedRevision,10);
calls[3].resolve({id:calls[3].request.id,state:{...bus.mixer,revision:11,frozen:false,manual:true,
  preview:{kind:'video',path:'A'},pending:true,selection_revision:11,preview_revision:11}});
await retry;
const drag = (value: number) => bus.applyStage({previewRevision:11,video:{bus:'pvw',path:'A',action:'seek',value}});
const drag1 = drag(1);
const drag2 = drag(2);
const staleTake = bus.applyStage({take:'none',previewRevision:11});
await tick();
for (const [index, operation] of [[4,drag1],[5,drag2]] as const) {
  const call = calls[index];
  assert.equal(call.request.change.previewRevision,bus.mixer.preview_revision);
  const revision = bus.mixer.revision + 1;
  call.resolve({id:call.request.id,state:{...bus.mixer,revision,preview_revision:revision}});
  await operation;
  await tick();
}
assert.equal(calls[6].request.change.previewRevision,11);
calls[6].resolve({id:calls[6].request.id,state:bus.mixer,error:'预监画面已变化'});
assert.equal(await staleTake,null);
const invalid = bus.applyStage({toggle:'black'});
await tick();
calls[7].resolve({id:'wrong',state:{...bus.mixer,revision:14,black:true}});
assert.equal(await invalid,null);
assert.equal(bus.mixer.revision,13);
assert.equal(receipt(),'同步异常');
clearTimeout(element('div')._dismissTimer);
bus.setConnected(false);
console.log('Stage IPC ordering, receipts, conflicts and stale state PASS');

const {rehearse} = await import('#core/stage-rehearsal.js');
let simulated = {manual:false, frozen:false, black:false, pending:false, revision:0, frame:0,
  preview_revision:0, program:{kind:'clear'}, preview:{kind:'clear'}} as Mixer;
function step(command: Change) {
  const result = rehearse(simulated, command);
  assert.equal(result.error, undefined);
  simulated = result.state;
  return result.message;
}
assert.equal(step({preview:{kind:'blank',title:'private'}}), null);
assert.equal(step({sync:true})!.kind,'clear');
step({preview:{kind:'video',path:'A',startAt:3},take:'auto'});
step({toggle:'manual'});
const previewRevision = simulated.preview_revision;
assert.ok(rehearse(simulated,{previewRevision,video:{bus:'pgm',action:'pause',path:'A'}}).error);
assert.equal(step({previewRevision,video:{bus:'pvw',action:'pause',position:12,path:'A'}}),null);
assert.equal(simulated.preview.startAt,12);
assert.equal(step({previewRevision:simulated.preview_revision,video:{bus:'pvw',action:'seek',value:0,path:'A'}}),null);
assert.equal(simulated.pending,true);
assert.equal(simulated.preview.startAt,0);
assert.equal(simulated.program.startAt,3);
assert.equal((step({sync:true,clock:{frame:1,path:'A',t:13,playing:false}}) as import('#core/stage.js').VideoFrame).startAt,13);
assert.equal(simulated.program.startAt,3);
assert.ok(rehearse(simulated,{take:'none',previewRevision}).error);
assert.equal((step({take:'none',previewRevision:simulated.preview_revision}) as import('#core/stage.js').VideoFrame).startAt,0);
assert.equal(simulated.frame,2);
console.log('Stage rehearsal preview isolation and video controls PASS');

const hung = await import('../src/js/stage-bus.js?hung');
const originalTimer = globalThis.setTimeout;
const count = calls.length;
try {
  globalThis.setTimeout = (fn, ms) => originalTimer(fn, ms === 10000 ? 1 : ms);
  const timeout = hung.applyStage({toggle:'black'}, record);
  const queued = hung.applyStage({toggle:'frozen'}, record);
  assert.deepEqual(await Promise.all([timeout,queued]), [null,null]);
  assert.equal(calls.length, count+1);
  assert.equal(receipt(),'同步异常');
  assert.deepEqual(accepted,[8,9]);
} finally { globalThis.setTimeout = originalTimer; }

const partial = await import('../src/js/stage-bus.js?partial');
document.getElementById = id => id === 'stage-buses'
  ? {classList:{toggle(){}},querySelector:()=>null,querySelectorAll:()=>[]} : null;
partial.bindStage({} as Parameters<typeof partial.bindStage>[0]);
partial.setConnected(true);
partial.setConnected(false);
console.log('Partial stage controls PASS');
