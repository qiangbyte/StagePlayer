import type {StoredEvent, StoredItem} from '#core/program-store.js';
import assert from 'node:assert/strict';
import {normalizeEvents} from '#core/program-store.js';
import {compareShowPaths,matchShowLine} from '#core/program-running-order.js';
import {caution,inferMeeting} from '#core/program-folder-rules.js';
import {classifyFile} from '#core/service-batch.js';
import {
  serviceChecks, serviceProgress, serviceDateWarning, servicePreparation,
  parts, previous as findPrevious, inherited as inherit, fixedPartSources as findFixedSources, replacePart, availableDate, sermonBoundary as boundary, afterSermonIndex,
  saveCustomTemplate, deleteCustomTemplate, getServiceKinds, partsForKind, partLabel,
  formatServiceName, hasDuplicateService, suggestNextSession, mergeCreedDraft,
} from '#core/service-plan.js';

// 旧场次可缺少 name/path，测试沿用数字 ID 生成器。
type Fixture = StoredEvent & { items: StoredItem[] }
const previous = findPrevious as (events: Fixture[], kind: string, date: string) => Fixture | undefined;
const fixedPartSources = findFixedSources as (events: Fixture[], kind: string, date: string, base?: Fixture) => Map<string, Fixture>;
const sermonBoundary = boundary as (event: Fixture, index: number, next: number) => boolean;
const inherited = inherit as (event: Fixture, genId: () => string | number) => StoredItem[];
const sunday = (date: string, items: StoredItem[]=[]): Fixture & {service: NonNullable<StoredEvent['service']>} => ({service:{date,kind:'sunday'},items});
const legacy = ['worship','creed','welcome','sermon','offering','notice','prayer'].map((key, id) => ({
  id, servicePart:key, cueTime:'09:30', cueDate:'2026-12-13', _walkSec:42, _startedAt:33, meta:{note:'A'}
}));
const [first] = normalizeEvents([sunday('2026-12-13',legacy)]);
const items = first.items;
assert.equal(parts.length,6);
assert.equal(servicePreparation(items,false).required,5);
assert.equal(servicePreparation(items.filter(i=>!i.legacyWelcome),false).ready,5);
assert.equal(legacy[2].servicePart,'welcome');
assert.deepEqual(items.map(i=>i.id),legacy.map(i=>i.id));
assert.match(serviceProgress(items,2),/使徒信经 · 欢迎新人 2\/2.*证道/);
assert.equal(normalizeEvents([{service:{kind:'tpl_1'},items:legacy}])[0].items[2].servicePart,'welcome');
const [migrated]=normalizeEvents([{id:'old',service:{kind:'sunday'},items:[]}]);
assert.equal(migrated.items[0].blankKind,'prayer');
assert.equal(normalizeEvents([migrated])[0].items.length,1);
assert.equal(normalizeEvents([{...migrated,items:[]}])[0].items.length,0);
assert.equal(normalizeEvents([{service:{kind:'tpl_1'},items:[]}])[0].items.length,0);
assert.equal(normalizeEvents([sunday('',[{type:'ppt',path:'custom.pptx',servicePart:'prayer'}])])[0].items.length,1);
assert.deepEqual(mergeCreedDraft(new Map([['welcome',[{id:'new'}]]]),items).get('creed')!.map(i=>i.id),[1,'new']);
assert.deepEqual(mergeCreedDraft(new Map([['creed',[]]]),items).get('creed')!.map(i=>i.id),[2]);
for (const kind of ['sunday','sabbath']) {
  for (const name of ['使徒信经2(1).pptx','使徒信经和欢迎新人.ppt','欢迎新人.pdf']) {
    assert.equal(classifyFile(name,kind,'').key,'creed');
  }
}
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
// 先筹备 20 日，再回填 19 日。只借用两份固定文稿，不能带入未来通知。
const future = sunday('2026-12-20',items);
const partial = sunday('2026-12-18',[{servicePart:'offering',path:'new.pdf'}]);
const sabbath = {...saturday,items};
const earlier = fixedPartSources([activity,future], 'sunday','2026-12-19');
assert.deepEqual([...earlier.keys()],['creed','offering']);
assert.equal(earlier.get('creed'),future);
assert.equal(fixedPartSources([future],'sabbath','2026-12-19').get('offering'),future);
const mixed = fixedPartSources([future,first,partial,sabbath],'sunday','2026-12-19',partial);
assert.equal(mixed.get('creed'),first);
assert.equal(mixed.get('offering'),partial);
assert.equal(fixedPartSources([first,partial],'sunday','2026-12-21',first).get('offering'),first);
assert.equal(fixedPartSources([first],'tpl_1','2026-12-19').size,0);
assert.equal(fixedPartSources([activity,{service:{kind:'tpl_1'},items}],'sunday','2026-12-19').size,0);
assert.deepEqual(copy.map(i=>i.servicePart),['creed','creed','offering','notice','prayer']);
assert.equal(replacePart(copy,'creed',[{id:'combined'}]).filter(i=>i.servicePart==='creed').length,1);
assert(copy.every(i=>(i.id as number)>20 && !i.cueTime && !i.cueDate && !i._startedAt && !i._walkSec));
(copy[0].meta as {note:string}).note = 'B';
assert.equal((items[1].meta as {note:string}).note,'A');
const edit = replacePart([...copy,{id:'manual'}],'sermon',[{id:'one'},{id:'two'}]);
assert.equal(edit.at(-1)!.id,'manual');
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
const pages: StoredItem[] = [0,1,2].map(page=>({id:'p'+page,type:'ppt',path:'a.pptx',page,pages:3,servicePart:'sermon'}));
const order = replacePart<StoredItem>(items.filter(i=>i.servicePart!=='notice'),'sermon',pages);
assert.deepEqual([...servicePreparation(copy,true).pending.keys()],['worship','sermon','notice']);
assert.equal(servicePreparation(copy,true).ready,3);
assert.equal(servicePreparation(copy,false).pending.size,2);
assert.equal(servicePreparation(order,true).pending.size,0);
const broken = servicePreparation(order,true,new Set(['a.pptx']));
assert.equal(broken.ready,4);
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
const responses: StoredItem[] = [0,1].map(n=>({id:'s'+n, responseGroup:'a',responseTitle:'第一首',type:'lyrics'}));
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
assert.equal(serviceChecks(carried).find(r=>r.action==='review-notice')!.level,'warn');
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
const wedItems: StoredItem[] = [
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
for(const alias of ['二堂','第2堂','2堂','第 ２ 堂']){
  assert.ok(hasDuplicateService([s2],'sunday','2026-12-20',alias));
  assert.equal(suggestNextSession([{...s2,service:{...s2.service,session:alias}}],'sunday','2026-12-20'),'第三堂');
}
assert.ok(!hasDuplicateService([s2],'sunday','2026-12-20','第二堂排练'));
const mixedFolder=inferMeeting('主日',['备份/20261220主日一堂敬拜.ppt','20261219安息日二堂（字幕）.ppt','通知.pdf']);
assert.deepEqual([mixedFolder.date,mixedFolder.dates,mixedFolder.sessions,mixedFolder.kinds],['',[],[],['sunday']]);
assert.equal(inferMeeting('主日',['20261220敬拜（草稿）.ppt','20261227敬拜.ppt']).date,'2026-12-27');
for(const common of ['一、二堂通用.pdf','共用/通知.pdf','两堂共用.mp3','通用通知.pdf']){
  assert.equal(caution('第一堂/'+common,'sunday','2026-12-27','第二堂',true),'');
}
assert.equal(caution('第一堂/通知.pdf','sunday','2026-12-27','第二堂',true),'堂次不同');
assert.equal(caution('20261220第一堂/两堂共用.pdf','sunday','2026-12-27','第二堂',true),'日期不同');
assert.equal(caution('第一堂/共用/第二堂敬拜.ppt','sunday','2026-12-27','第一堂',true),'堂次不同');
assert.equal(formatServiceName('sunday', '2026-12-20', '第二堂'), '主日聚会 · 2026-12-20 · 第二堂');
assert.deepEqual(['谢幕.mp4','暖场.mp3','舞蹈.mp4','开场.mp4','散场.mp3'].sort(compareShowPaths),
  ['暖场.mp3','开场.mp4','舞蹈.mp4','谢幕.mp4','散场.mp3']);
assert.deepEqual(['十、合唱.mp4','03独唱.mp3','2. 舞蹈.mp4'].sort(compareShowPaths),['2. 舞蹈.mp4','03独唱.mp3','十、合唱.mp4']);
assert.deepEqual(matchShowLine('合唱《相约》',[{relative:'备份/相约.mp4',type:'video'}]),[]);
assert.deepEqual(matchShowLine('合唱《相约》',[{relative:'相约（草稿）.mp4',type:'video'},{relative:'02相约.mp3',type:'audio'}]),[1]);
console.log('service plan PASS');
