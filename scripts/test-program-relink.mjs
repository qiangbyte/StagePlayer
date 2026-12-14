import assert from 'node:assert/strict';
import { showFileRefs, matchShowFiles, checkPageCount, resolveShowChanges } from '../src/js/program-relink.js';

const show = { id:'one', lobby:{bgImage:'P:/old/sky.png'}, items:[
  {id:'a',type:'pdf',page:2,pages:4,path:'P:/old/book.pdf',note:'保留',planSec:22},
  {id:'b',type:'blank',bgImage:'P:/old/sky.png'},
  {id:'c',type:'pdf',page:0,pages:4,path:'P:/old/book.pdf',cueTime:'08:00'},
  {id:'d',type:'audio',path:'P:/first/intro.mp3'},
  {id:'e',type:'audio',path:'P:/second/intro.mp3'},
  {id:'f',type:'lyrics',bg:{mode:'image',image:'P:/old/sky.png'}},
]};
const original = structuredClone(show);
const refs = showFileRefs(show);
const matches = matchShowFiles(refs, ['D:/sky.png', 'D:/BOOK.PDF','D:/intro.mp3']);
assert.equal(matches.length,4);
const chosen = matches.filter(m=>!m.reason);
assert.equal(chosen.length,2);
assert.equal(matchShowFiles(refs,['D:/sky.png','D:/more/sky.png']).filter(m=>!m.reason).length,0);
const pdf = chosen.find(m=>m.from.endsWith('.pdf'));
assert.ok(checkPageCount(pdf.links,2));
assert.ok(checkPageCount(pdf.links,5));
assert.equal(checkPageCount(pdf.links,4),'');
const change = undo => resolveShowChanges(show, chosen, undo).forEach(({obj,field,value})=>{obj[field]=value;});
change(false);
assert.equal(show.lobby.bgImage,'D:/sky.png');
assert.equal(show.items[1].bgImage,'D:/sky.png');
assert.equal(show.items[0].path,'D:/BOOK.PDF');
assert.equal(show.items[2].page,0);
assert.equal(show.items[5].bg.image,'P:/old/sky.png');
change(true);
assert.deepEqual(show,original);
show.items[2].path='E:/manual.pdf';
assert.throws(()=>change(false));
assert.equal(show.items[0].path,'P:/old/book.pdf');
console.log('Show relink, conflicting paths, page counts and undo PASS');
