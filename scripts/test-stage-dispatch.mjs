// 无磁盘、无窗口。模拟 Tauri 的两条独立返回路径，刻意颠倒回执与事件顺序。
import assert from 'node:assert/strict';

const hooks = new Map();
const calls = [];
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    classList: {toggle() {}}, querySelector: element, querySelectorAll: () => [],
    setAttribute() {}, appendChild() {}, remove() {},
  });
  return elements.get(id);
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
const bus = await import('../src/js/stage-bus.js');
const updates = [];
await bus.restoreStage();
bus.bindStage({changed:previous => updates.push(previous.revision)});
bus.setConnected(true);
const send = (name,payload) => hooks.get(name)({payload});
const tick = () => new Promise(resolve => setImmediate(resolve));
const receipt = () => element('#stage-receipt').textContent;
const first = bus.applyStage({toggle:'black'});
const second = bus.applyStage({toggle:'black'});
await tick();
assert.equal(calls.length,1);
assert.equal(calls[0].request.expectedRevision,7);
assert.equal(bus.mixer.black,false);
const ack = {id:calls[0].request.id, state:{...bus.mixer,revision:8,black:true},output:true};
send('stage:applied',{revision:8,frame:0});
send('stage:state',ack);
assert.equal(receipt(),'输出已接收');
calls[0].resolve(ack);
assert.equal((await first).black,true);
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
const denied = bus.applyStage({toggle:'manual'});
const dependent = bus.applyStage({preview:{kind:'blank'}});
await tick();
calls[2].resolve({id:calls[2].request.id,state:{...bus.mixer,revision:10,frozen:true},error:'版本冲突'});
assert.equal(await denied,null);
assert.equal(await dependent,null);
assert.equal(calls.length,3);
assert.equal(bus.mixer.frozen,true);
assert.equal(bus.mixer.manual,false);
const retry = bus.applyStage({toggle:'frozen'});
await tick();
assert.equal(calls[3].request.expectedRevision,10);
calls[3].resolve({id:'wrong',state:{...bus.mixer,revision:11,frozen:false}});
assert.equal(await retry,null);
assert.equal(bus.mixer.revision,10);
assert.equal(receipt(),'同步异常');
clearTimeout(element('div')._dismissTimer);
bus.setConnected(false);
console.log('Stage IPC ordering, receipts, conflicts and stale state PASS');
