import assert from 'node:assert/strict';
import { partitionPageRuns, lockedPages, alignPages, pageMatches, replaceDocumentPages } from '#core/program-document.js';
import type { ProgramItem } from '#core/program-store.js';
import { programLyricBg, showFileRefs, matchShowFiles, findShowFiles, checkPageCount, resolveShowChanges } from '#core/program-relink.js';

const show = { id:'one', lobby:{bgImage:'P:/old/sky.png'}, items:[
  {id:'a',type:'pdf',page:2,pages:4,path:'P:/old/book.pdf',note:'保留',planSec:22},
  {id:'b',type:'blank',bgImage:'P:/old/sky.png'},
  {id:'c',type:'pdf',page:0,pages:4,path:'P:/old/book.pdf',cueTime:'08:00'},
  {id:'d',type:'audio',path:'P:/first/intro.mp3'},
  {id:'e',type:'audio',path:'P:/second/intro.mp3'},
  {id:'f',type:'lyrics',bg:{mode:'image',image:'P:/old/sky.png'}},
]} satisfies Parameters<typeof showFileRefs>[0];
const original = structuredClone(show);
for (const type of ['ppt', 'pdf'] as const) {
  const pages: ProgramItem[] = Array.from({length: 4}, (_, page) => ({
    type, path: 'old', name: 'old', id: 'p'+page, page, pages: 4, servicePart: 'sermon',
    note: '备注'+page, planSec: 20, cue: {time: '08:00'},
  }));
  const video = (id: string): ProgramItem => ({id, type:'video', path:id, name:id, startAt:5, loop:true});
  const a = video('A'), b = video('B'), tail = video('tail');
  const order = [pages[0], pages[1], a, pages[2], b, pages[3], tail];
  const mixed=[pages[3],...order,pages[2],...pages]
  const indices=mixed.flatMap((it,i)=>it.path==='old'?[i]:[])
  assert.deepEqual(partitionPageRuns(mixed,indices).map(x=>[x.complete,x.indices.length]),[[false,1],[true,4],[false,1],[true,4]])
  const snapshot = structuredClone(order);
  let n = 0;
  const replace = (count: number, items = order) => replaceDocumentPages(items,
    it => it.path === 'old', {path:'new', type, pages:count, name:p => 'new'+p}, () => 'added'+(++n));
  const same = replace(4);
  assert.deepEqual(same.items.map(it => it.id), order.map(it => it.id));
  assert.deepEqual(same.items[3], {...pages[2], path:'new', name:'new2'});
  assert.equal(same.items[2], a);
  assert.equal(same.items[4], b);
  assert.equal(same.shortened, false);
  // 未确认全量同步时，换大文稿不应扩展任何一段。
  assert.deepEqual(replace(6).items.map(it=>it.id),order.map(it=>it.id));
  const syncAll=(items:ProgramItem[],count:number)=>{
    const plan=new Map<ProgramItem,ReturnType<typeof alignPages>[number]>();
    const indices=items.flatMap((it,i)=>it.path==='old'?[i]:[]);
    for(const run of partitionPageRuns(items,indices)){
      if(run.complete)alignPages(run.indices.length,count,new Map()).forEach((slot,i)=>plan.set(items[run.indices[i]],slot));
    }
    return replaceDocumentPages(items,it=>it.path==='old',{path:'new',type,pages:count,name:String},()=> 'added'+(++n),plan);
  };
  const longer = syncAll(order,6);
  assert.deepEqual(longer.items.map(it => it.page ?? it.id), [0,1,'A',2,'B',3,4,5,'tail']);
  assert.equal(longer.items[6].servicePart, 'sermon');
  assert.equal(longer.items[6].note, '');
  const shorter = replace(2);
  assert.equal(shorter.shortened, true);
  assert.deepEqual(shorter.items.map(it => it.id), ['p0','p1','A','B','tail']);
  assert.deepEqual(shorter.groups[0].removed, pages.slice(2));
  assert.deepEqual(replace(5,[pages[2],a,pages[0],b]).items.map(it => it.page ?? it.id), [2,'A',0,'B']);
  const twice=[...order,...pages.map(it => ({...it,id:'copy'+it.id}))];
  assert.deepEqual(replace(5,twice).items.map(it=>it.id),twice.map(it=>it.id));
  const repeat = syncAll(twice,5);
  assert.equal(repeat.groups.length, 2);
  assert.equal(repeat.items.filter(it => it.page === 4).length, 2);
  assert.equal(new Set(repeat.items.map(it => it.id)).size, repeat.items.length);
  // 保留已经编排的返场，不自动补页或删掉已有条目
  const dup = replace(5, [pages[0], { ...pages[0], id: 'dup0' }, pages[1], pages[2], pages[3]]);
  assert.equal(dup.groups.length, 1);
  assert.deepEqual(dup.items.map(it => it.page), [0, 0, 1, 2, 3]);
  // 旧条目缺少 pages 字段时，重复的 page 0 不会误拆成两组并重复追加新页
  const stale = replace(5, [{ ...pages[0], pages: undefined }, { ...pages[0], id: 'dup0b', pages: undefined }, { ...pages[1], pages: undefined }]);
  assert.equal(stale.groups.length, 1);
  assert.deepEqual(stale.items.map(it => it.page), [0, 0, 1]);
  assert.deepEqual(order, snapshot);
  const texts = ['第一章引言','第二章标题','第三章标题','第四章标题'];
  const update = (next: string[], cuts = new Map<number, number>()) => {
    const slots = alignPages(4, next.length, pageMatches(texts, next), cuts);
    return replaceDocumentPages(order, it => it.path === 'old',
      {path:'new', type, pages: next.length, name:String}, () => 'added'+(++n),
      new Map(pages.map((row,i) => [row, slots[i]])));
  };
  const locked=lockedPages(4,6,pageMatches(texts,['新增封面',...texts.slice(0,2),'新增内容',...texts.slice(2)]))!;
  assert.deepEqual(locked.map(s=>s.source),[1,2,4,5]);
  const lockedOrder=replaceDocumentPages(order,it=>it.path==='old',{path:'new',type,pages:6,name:String},
    ()=>{throw Error('锁定编排时不应新建节目')},new Map(pages.map((it,i)=>[it,locked[i]]))).items;
  assert.deepEqual(lockedOrder.map(it=>it.id),order.map(it=>it.id));
  assert.deepEqual(lockedOrder.map(it=>it.page??it.id),[1,2,'A',4,'B',5,'tail']);
  assert.equal(lockedPages(4,6,new Map(),new Map([[0,3]])),null);
  assert.deepEqual(lockedPages(4,6,new Map(),new Map([[1,2]]))!.map(s=>s.source),[0,2,3,4]);
  const inserted = update(['新增封面', ...texts.slice(0,2), '新增内容', ...texts.slice(2)]);
  assert.deepEqual(inserted.items.map(it => it.page ?? it.id), [0,1,2,'A',3,4,'B',5,'tail']);
  assert.equal(inserted.items[2].id, pages[1].id);
  assert.equal(inserted.items[2].note, pages[1].note);
  assert.deepEqual(update(texts.slice(1)).items.map(it => it.page ?? it.id), [0,'A',1,'B',2,'tail']);
  assert.deepEqual(update(Array(6).fill(''), new Map([[2,4],[3,4]])).items.map(it => it.page ?? it.id),
    [0,1,2,3,'A','B',4,5,'tail']);
  assert.throws(() => alignPages(4, 6, new Map(), new Map([[2,4],[3,2]])));
  assert.equal(pageMatches(['重复的页面','重复的页面'], ['重复的页面']).size, 0);
  const moved = update([...texts.slice(1), texts[0]]);
  assert.deepEqual(moved.items.map(it => it.page ?? it.id), [0,'A',1,'B',2,3,'tail']);
  assert.equal(moved.items[0].id, pages[1].id);
  const twelve = Array.from({length:12}, (_,i) => '第' + (i + 1) + '页正文');
  const pairs = pageMatches(twelve, ['新增封面','新增目录','新增前言', ...twelve]);
  assert.equal(alignPages(12, 15, pairs)[9].end, 13);
  assert.equal(alignPages(12, 15, pairs, new Map([[10, 0]]))[9].end, 0);
}
console.log('PPT/PDF in-place replacement with interleaved videos PASS');
const refs = showFileRefs(show);
const matches = matchShowFiles(refs, ['D:/sky.png', 'D:/BOOK.PDF','D:/intro.mp3']);
assert.equal(matches.length,4);
const chosen = matches.filter(m=>!m.reason);
assert.equal(chosen.length,2);
assert.equal(matchShowFiles(refs,['D:/sky.png','D:/more/sky.png']).filter(m=>!m.reason).length,0);
const pdf = chosen.find(m=>m.from.endsWith('.pdf'));
assert.ok(pdf);
assert.ok(checkPageCount(pdf.links,2));
assert.ok(checkPageCount(pdf.links,5));
assert.equal(checkPageCount(pdf.links,4),'');
function confirmed(matches: typeof chosen) {
  return matches.map(match => {
    assert.ok(match.to);
    return {...match, to: match.to};
  });
}
const change = (undo: boolean) => resolveShowChanges(show, confirmed(chosen), undo).forEach(({obj,field,value})=>{obj[field]=value;});
change(false);
assert.equal(show.lobby.bgImage,'D:/sky.png');
assert.equal(show.items[1].bgImage,'D:/sky.png');
assert.equal(show.items[0].path,'D:/BOOK.PDF');
assert.equal(show.items[2].page,0);
assert.equal(show.items[5].bg!.image,'D:/sky.png');
change(true);
assert.deepEqual(show,original);
show.items[2].path='E:/manual.pdf';
assert.throws(()=>change(false));
assert.equal(show.items[0].path,'P:/old/book.pdf');
console.log('Show relink, conflicting paths, page counts and undo PASS');

const old = 'X:/礼拜/abcdef1200001234_';
const files = (...names: string[]) => new Map(names.map(name=>[name,[]]));
const moved = files('X:/礼拜/证道.pptx','x:\\礼拜\\欢迎.jpg',old+'奉献.mp3','X:/其他/结束.mp3',
  'X:/礼拜/..','X:/礼拜/CON.png','X:/礼拜/secret:foo.txt');
const found = await findShowFiles(moved,['D:\\本周\\证道.pptx'], async paths=>{
  assert.deepEqual(paths,['D:\\本周\\欢迎.jpg','D:\\本周\\奉献.mp3']);
  return [...paths,'D:\\本周\\结束.mp3'];
});
assert.deepEqual(found.map(m=>m.suggested).slice(0,3),['','同目录发现','同目录 · 旧版文件名']);
assert.equal(found.filter(m=>!m.reason).length,3);
const rejectProbe = () => assert.fail('不应查找其他目录');
await findShowFiles(moved,['D:/A/证道.pptx','D:/B/欢迎.jpg'],rejectProbe);
await findShowFiles(moved,['D:/奉献.mp3'],rejectProbe);
const legacy = files(old+'讲章.pdf');
assert.equal(matchShowFiles(legacy,['D:/讲章.pdf'])[0].suggested,'旧版文件名');
assert.equal(matchShowFiles(legacy,['D:/讲章.pdf','D:/abcdef1200001234_讲章.pdf'])[0].suggested,'');
assert.ok(matchShowFiles(legacy,['D:/讲章.pdf','E:/讲章.pdf'])[0].reason);
const collision = files(old+'讲章.pdf','X:/另一个/讲章.pdf');
assert.deepEqual(matchShowFiles(collision,['D:/讲章.pdf']).map(m=>!!m.reason),[true,false]);
assert.ok(matchShowFiles(files('X:/讲章_1.pdf'),['D:/讲章.pdf'])[0].reason);
console.log('Sibling discovery, legacy filenames and ambiguous moves PASS');

const song = {id:'s',title:'',text:'',bg:{mode:'video' as const,video:'F:/old/waves.mp4',dim:0.6}};
const shared = {items:[0,1].map(id=>({id:'song'+id,type:'lyrics' as const,songId:'s',bg:song.bg}))};
const movedSong = matchShowFiles(showFileRefs(shared,[song]),['G:/waves.mp4']);
const replace = (matches: typeof movedSong,undo=false) => resolveShowChanges(shared,confirmed(matches),undo,[song])
  .forEach(({obj,field,value})=>{obj[field]=value;});
replace(movedSong);
assert.equal(song.bg.video,'F:/old/waves.mp4');
assert.equal(programLyricBg(shared.items[0],song)!.video,'G:/waves.mp4');
assert.equal(programLyricBg(shared.items[1],{...song,bg:{...song.bg,dim:.1}})!.dim,.1);
assert.equal(programLyricBg(shared.items[1],{...song,bg:{mode:'chroma'}})!.mode,'chroma');
const movedAgain=matchShowFiles(showFileRefs(shared,[song]),['A:/new/waves.mp4']);
replace(movedAgain);
assert.equal(programLyricBg(shared.items[1],song)!.video,'A:/new/waves.mp4');
replace(movedAgain,true);
assert.equal(programLyricBg(shared.items[1],song)!.video,'G:/waves.mp4');
song.bg.video='X:/new/waves.mp4';
assert.equal(programLyricBg(shared.items[1],song)!.video,'X:/new/waves.mp4');
assert.throws(()=>replace(movedSong,true),/歌词背景/);
assert.throws(()=>replace(movedSong),/节目顺序或引用/);
console.log('Shared lyrics, video backgrounds, repeated moves and library edits PASS');
