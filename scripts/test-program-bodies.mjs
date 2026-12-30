import assert from 'node:assert/strict';

const state = new Map();
globalThis.window = {
  addEventListener() {},
  __TAURI__: { core: { invoke: async () => 1 }, event: { listen: async () => () => {}, emit: async () => {} } },
};
globalThis.localStorage = {
  get length() { return state.size; },
  key: (i) => [...state.keys()][i],
  getItem: (k) => (state.has(k) ? state.get(k) : null),
  setItem: (k, v) => { state.set(k, String(v)); },
  removeItem: (k) => { state.delete(k); },
};

const { normalizeEvents } = await import('../src/js/program-store.js');
const { persistProgram } = await import('../src/js/program-persistence.js');

state.clear();
state.set('sp.program.bodies', JSON.stringify({ song1: '旧歌词' }));
const missingRef = normalizeEvents([{
  id: 'ev',
  items: [{ id: 'song1', type: 'blank', blankKind: 'lyric', body: '', _bodyRef: 'missing' }],
}]);
assert.equal(missingRef[0].items[0].body, '旧歌词');
persistProgram(missingRef, 'ev');
assert.equal(JSON.parse(state.get('sp.program.events'))[0].items[0].body, '旧歌词');
console.log('Missing body ref falls back to item id PASS');

state.clear();
state.set('sp.program.bodies', JSON.stringify({ song1: '按id存放' }));
const byId = normalizeEvents([{
  id: 'ev',
  items: [{ id: 'song1', type: 'blank', blankKind: 'lyric', body: '' }],
}]);
assert.equal(byId[0].items[0].body, '按id存放');
persistProgram(byId, 'ev');
assert.equal(JSON.parse(state.get('sp.program.events'))[0].items[0].body, '按id存放');
console.log('Body keyed by item id restores without _bodyRef PASS');

state.clear();
state.set('sp.program.bodies', JSON.stringify({ other: '还没对上' }));
const unresolved = normalizeEvents([{
  id: 'ev',
  items: [{ id: 'song1', type: 'blank', blankKind: 'lyric', body: '', _bodyRef: 'missing' }],
}]);
assert.equal(unresolved[0].items[0].body, '');
assert.equal(unresolved[0].items[0]._bodyRef, 'missing');
persistProgram(unresolved, 'ev');
assert.equal(JSON.parse(state.get('sp.program.bodies')).other, '还没对上');
assert.equal(JSON.parse(state.get('sp.program.events'))[0].items[0]._bodyRef, 'missing');
console.log('Unresolved body keeps external table PASS');
