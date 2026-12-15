import assert from 'node:assert/strict';
import { parts, previous, inherited, replacePart, availableDate, sermonBoundary } from '../src/js/service-plan.js';

const sunday = (date, items=[]) => ({service:{date,kind:'sunday'},items});
const items = parts.map(([key], id) => ({
  id, servicePart:key, cueTime:'09:30', cueDate:'2026-12-13', _walkSec:42, _startedAt:33, meta:{note:'A'}
}));
const first = sunday('2026-12-13',items);
const saturday = {service:{date:'2026-12-19',kind:'sabbath'},items:[]};
const activity = {items};
const all = [sunday('2026-12-06'),saturday,first,activity,sunday('2026-12-27')];
assert.equal(previous(all,'sunday','2026-12-20'),first);
assert.equal(previous(all,'sabbath','2026-12-26'),saturday);
assert.equal(availableDate(all,'sunday',new Date(2026,11,13)),'2026-12-20');
assert.equal(availableDate(all,'sabbath',new Date(2026,11,14)),'2026-12-26');
assert.equal(availableDate(all,'sunday',new Date(2026,11,31)),'2027-01-03');
let seq = 20;
const copy = inherited(first,()=>++seq);
assert.deepEqual(copy.map(i=>i.servicePart),['creed','welcome','offering','notice','prayer']);
assert(copy.every(i=>i.id>20 && !i.cueTime && !i.cueDate && !i._startedAt && !i._walkSec));
copy[0].meta.note = 'B';
assert.equal(items[1].meta.note,'A');
const edit = replacePart([...copy,{id:'manual'}],'sermon',[{id:'one'},{id:'two'}]);
assert.equal(edit.at(-1).id,'manual');
assert.equal(edit[4].servicePart,'offering');
assert.equal(sermonBoundary(sunday('',edit),2,3),false);
assert.equal(sermonBoundary(sunday('',edit),2,1),true);
assert.equal(sermonBoundary(sunday('',edit),3,4),true);
assert.equal(sermonBoundary(activity,3,4),false);
assert.deepEqual(replacePart(edit,'notice',[]),edit.filter(i=>i.servicePart!=='notice'));
console.log('service plan PASS');
