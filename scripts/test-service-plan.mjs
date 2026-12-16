import assert from 'node:assert/strict';
import {
  serviceChecks, serviceProgress, serviceDateWarning, servicePreparation,
  parts, previous, inherited, replacePart, availableDate, sermonBoundary, afterSermonIndex,
  saveCustomTemplate, deleteCustomTemplate, getServiceKinds, partsForKind, partLabel,
  formatServiceName, hasDuplicateService, suggestNextSession,
} from '../src/js/service-plan.js';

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
assert.equal(afterSermonIndex(sunday('', edit)), 4);
assert.equal(afterSermonIndex(activity), -1);
assert.equal(afterSermonIndex(sunday('', copy)), -1);
// 在证道之后插入回应诗歌，证道翻页边界依然锁死在证道末页
const withResp = [...edit];
withResp.splice(afterSermonIndex(sunday('', edit)), 0, { id: 'resp-1', type: 'lyrics' });
assert.equal(sermonBoundary(sunday('', withResp), 3, 4), true);
const pages = [0,1,2].map(page=>({id:'p'+page,type:'ppt',path:'a.pptx',page,pages:3,servicePart:'sermon'}));
const order = replacePart(items.filter(i=>i.servicePart!=='notice'),'sermon',pages);
assert.deepEqual([...servicePreparation(copy,true).pending.keys()],['worship','sermon','notice']);
assert.equal(servicePreparation(copy,true).ready,4);
assert.equal(servicePreparation(copy,false).pending.size,2);
assert.equal(servicePreparation(order,true).pending.size,0);
const broken = servicePreparation(order,true,new Set(['a.pptx']));
assert.equal(broken.ready,5);
assert.deepEqual([...broken.pending],[['sermon','文件缺失']]);
assert.equal(serviceChecks(sunday('',copy))[0].action,'prepare-missing');
assert.ok(serviceChecks(sunday('', order)).every(r=>r.level==='ok'));
assert.deepEqual(serviceChecks(activity),[]);
assert.match(serviceChecks(sunday('',[]))[0].detail,/敬拜诗歌.*证道/);
assert.match(serviceChecks(sunday('',[pages[0],pages[2]]))[1].detail,/缺页/);
assert.match(serviceChecks(sunday('',[pages[0],items[2],...pages.slice(1)]))[1].detail,/中途停止/);
assert.match(serviceProgress(order,'p1'),/证道 2\/3.*乐意奉献/);
assert.match(serviceProgress(order,4),/接下来 主祷文/);
order.splice(afterSermonIndex(sunday('',order)),0,{id:'song',name:'回应诗歌'});
assert.match(serviceProgress(order,'p2'),/末页锁定.*回应诗歌/);
const responses = [0,1].map(n=>({id:'s'+n, responseGroup:'a',responseTitle:'第一首',type:'lyrics'}));
const svc = sunday('2026-12-20',[...pages,...responses,items[4]]);
assert.equal(afterSermonIndex(svc),5);
svc.items.splice(afterSermonIndex(svc),0,{id:'s2',type:'lyrics',responseGroup:'b',responseTitle:'第二首'});
assert.equal(afterSermonIndex(svc),6);
assert.match(serviceProgress(svc.items,'p2'),/末页锁定.*第一首/);
assert.match(serviceProgress(svc.items,'s0'),/第一首 1\/2.*第二首/);
assert.match(serviceProgress(svc.items,'s2'),/第二首 1\/1.*乐意奉献/);
assert.equal(serviceDateWarning('sunday','2026-12-20'),'');
assert.equal(serviceDateWarning('sabbath','2026-12-19'),'');
assert.match(serviceDateWarning('sabbath','2026-12-20'),/星期六/);
const carried = sunday('2026-12-20',items);
carried.service.noticeFrom='2026-12-13';
assert.equal(serviceChecks(carried).find(r=>r.action==='review-notice').level,'warn');
carried.service.noticeReviewed=true;
assert.ok(serviceChecks(carried).some(r=>r.level==='ok' && r.title.includes('已确认沿用')));
assert.ok(!serviceChecks({...carried,items:[]}).some(r=>r.title.includes('已确认沿用')));

// 自定义聚会流程模板测试
const tpl = saveCustomTemplate({
  name: '周三祷告会',
  parts: [
    ['worship', '敬拜赞美', '敬拜 · PPT 转歌词'],
    ['sermon', '信息分享', '分享 · 翻页笔'],
    ['part_pray', '同心祷告', '固定'],
  ],
});
assert.equal(getServiceKinds()[tpl.id], '周三祷告会');
assert.equal(partsForKind(tpl.id).length, 3);
assert.equal(partLabel('part_pray', tpl.id), '同心祷告');
assert.equal(serviceDateWarning(tpl.id, '2026-12-16'), '');
const wedItems = [
  { id: 'w1', servicePart: 'worship', type: 'lyrics' },
  { id: 's1', servicePart: 'sermon', type: 'ppt', path: 'm.pptx', page: 0, pages: 1 },
  { id: 'p1', servicePart: 'part_pray', type: 'image' },
];
const wedEv = { service: { kind: tpl.id, date: '2026-12-16', parts: tpl.parts }, items: wedItems };
assert.equal(sermonBoundary(wedEv, 1, 2), true);
assert.equal(servicePreparation(wedItems, false, new Set(), tpl.parts).ready, 3);
assert.ok(serviceChecks(wedEv).every(r => r.level === 'ok'));
assert.equal(deleteCustomTemplate(tpl.id), true);
// 删除模板后，历史场次保留自己的 parts 快照仍能正常自检和显示名称
assert.equal(partLabel('part_pray', tpl.id, wedEv.service.parts), '同心祷告');
assert.ok(serviceChecks(wedEv).every(r => r.level === 'ok'));

// 同日多场聚会（第一堂 / 第二堂）测试
const s1 = { id: 'e1', service: { kind: 'sunday', date: '2026-12-20' }, items: [] };
assert.equal(hasDuplicateService([s1], 'sunday', '2026-12-20', ''), true);
assert.equal(hasDuplicateService([s1], 'sunday', '2026-12-20', '第二堂'), false);
assert.equal(suggestNextSession([s1], 'sunday', '2026-12-20'), '第二堂');
const s2 = { id: 'e2', service: { kind: 'sunday', date: '2026-12-20', session: '第二堂' }, items: [] };
assert.equal(hasDuplicateService([s1, s2], 'sunday', '2026-12-20', '第二堂'), true);
assert.equal(hasDuplicateService([s1, s2], 'sunday', '2026-12-20', '第二堂', 'e2'), false);
assert.equal(suggestNextSession([s1, s2], 'sunday', '2026-12-20'), '第三堂');
assert.equal(formatServiceName('sunday', '2026-12-20', '第二堂'), '主日聚会 · 2026-12-20 · 第二堂');
console.log('service plan PASS');
