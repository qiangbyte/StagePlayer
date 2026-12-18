import assert from 'node:assert/strict';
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
