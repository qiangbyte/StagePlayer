import { bibleChromaLines, sliceLyricChromaWindow } from '#core/chroma-format.js';
import { lyricVersePages } from '#core/bible-page.js';
import assert from 'node:assert/strict';
import { songSheet, mapSongLine, songPresentation, removeSongPage, insertAfterPage } from '#core/lyrics-layout.js';
import { normalizeDbSongText, buildPptxSlidesFromSongs } from '#core/song-db-ui.js';
import { ensureCoverPage, stripCoverPage } from '#core/lyrics-show-render.js';

const plain = normalizeDbSongText({ id: 1, authorId: 0, authorName: '', lang: 1, lyricist: '', composer: '', name: '测试', content: '第一句<br>第二句\n\n第三句' });
assert.equal(stripCoverPage(plain.text), plain.body);
assert.equal(ensureCoverPage(plain.text, { title: '测试', refresh: true }), plain.text.trim());
assert.equal(ensureCoverPage(plain.text), plain.text.trim());
const slides = buildPptxSlidesFromSongs([plain]);
assert.deepEqual(slides.map(s => s.kind), ['cover', 'lyric', 'lyric']);
assert.deepEqual(slides[1].lines, ['第一句', '第二句']);
assert.equal(buildPptxSlidesFromSongs([plain], { includeCover: false }).length, 2);
const song = {
  id: 'song',
  title: '测试',
  text: '[封面]\n测试\n作曲：甲\n\n[V1]\n@123\n[00:03.00]甲\n乙\n@345\n丙\n丁\n戊\n\n[C]\n同声歌唱\n一同欢呼',
  bg: { mode: 'video' as const, video: 'test.mp4', dim: 0.7 },
};
const before = songSheet(song);
const sub = { ...song, ...songPresentation(song, 'chroma', 2) };
const view = songSheet(sub);
assert.deepEqual(view.sections.map(s => s.end - s.start), [1, 2, 2, 1, 2]);
assert.equal(view.times[1], 3);
assert.ok(view.jianpu.every(n => !n));
assert.equal(mapSongLine(before, 6, view), 5);
const black = { ...sub, ...songPresentation(sub, 'black', 1) };
const normal = { ...black, ...songPresentation(black, 'normal', 4) };
assert.equal(normal.bg.video, song.bg.video);
assert.equal(normal.bg.mode, 'video');
assert.equal(normal.bg.dim, 0.7);
assert.equal(normal.text, song.text);
assert.deepEqual(songSheet(normal).jianpu, before.jianpu);
assert.deepEqual(songSheet(normal).lines, before.lines);
assert.equal(mapSongLine(view, 5, songSheet(normal)), 6);
const edited = removeSongPage(sub, view, view.sections[2]);
assert.equal(edited, song.text.replace('@345\n丙\n丁\n', ''));
const inserted = insertAfterPage(sub, view, 1, '[经文]\n测试经文');
assert.match(inserted.text, /乙\s+\[经文\]\s+测试经文\s+\[V1\]\s+@345/);
assert.equal(inserted.after, 4);
const long = { ...sub, layout: { pageLines: 1, subtitle: true }, text: '[V]\n这是一个用于长句分页的前半段测试，接下来是用于长句分页验证的后半段测试。' };
const split = songSheet(long);
assert.equal(split.lines.length, 2);
assert.equal(removeSongPage(long, split, split.sections[0]), '[V]\n' + split.lines[1]);
const implicit = { id:'implicit', title:'', text: '开头\n第二句\n\n接唱\n\n结束' };
const reading = insertAfterPage(implicit, songSheet(implicit), 0, '[经文]\n诗23:1\n正文');
const withReading = songSheet(reading);
assert.deepEqual(withReading.lines, ['开头','第二句','诗23:1','正文','接唱','结束']);
assert.equal(withReading.sections.length, 4);
const passage = '这是第一段话的内容，接着是第二段话。'.repeat(5);
for (const size of [1, 2, 4]) {
  const pages = lyricVersePages([{ n: 8, text: passage }], size);
  assert.ok(pages.length > 1);
  assert.ok(pages.every(p => p.from === 8 && p.to === 8 && p.lines.length <= Math.max(1,size-1)));
  assert.equal(pages.flatMap(p => p.lines).join(''), passage);
}
// 旧版字幕下快插诗篇 30:4–6，9 个单独段头应恢复为 3 页，保留原稿用于再次切回。
const fragments = ['耶和华的圣民哪，','你们要歌颂他，','要颂扬他神圣的名字。','因为，他的怒气不过是转眼',
  '之间，他的恩典乃是一生之','久。一宿虽然有哭泣，','早晨便必欢呼。','至于我，我凡事顺利，就说：','“我永不动摇。”'];
const numbered = fragments.map((t,i) => '[经文'+(i+1)+'] @110%\n诗30:'+(i<3?4:i<7?5:6)+'\n'+t);
const oldText = '[封面]\n读经\n\n'+numbered.join('\n\n')+'\n\n[V1]\n继续唱';
const readingView = (text: string, pageLines: number) => songSheet({text,layout:{pageLines,subtitle:pageLines<4}});
const nine = readingView(oldText, 2);
const four = readingView(oldText,4);
const biblePages = (v: ReturnType<typeof songSheet>) => v.sections.filter(sec=>sec.type==='bible');
assert.equal(biblePages(nine).length,9);
assert.deepEqual(biblePages(four).map(s=>four.lines[s.start]),['诗30:4','诗30:5','诗30:5-6']);
assert.deepEqual(biblePages(four).flatMap(s=>four.lines.slice(s.bodyStart,s.end)),fragments);
assert.ok(biblePages(four).every(s=>s.end-s.start===4 && s.fontPercent===110));
for (const [i,section] of biblePages(nine).entries()) {
  const mapped = mapSongLine(nine, section.start, four);
  assert.equal(four.lines[mapped], fragments[i]);
  assert.equal(nine.lines[mapSongLine(four,mapped,nine)],fragments[i]);
}
const one = readingView(oldText,1);
assert.equal(biblePages(one).length,9);
assert.ok(biblePages(one).every(s=>s.end-s.start===1 && one.lines[s.start].startsWith('诗30:')));
const oneOriginal=oldText.replace(/(诗30:\d)\n/g,'$1  ');
assert.deepEqual(readingView(oneOriginal,4).lines,four.lines);
const deleted=removeSongPage({id:'reading',title:'',text:oldText},four,biblePages(four)[1]);
assert.equal(readingView(deleted,4).lines.at(-1),'继续唱');
assert.deepEqual(readingView(deleted,4).lines.filter(l=>fragments.includes(l)),fragments.slice(0,3).concat(fragments.slice(6)));
const standard='[经文]\n诗30:4\n'+fragments.slice(0,3).join('\n');
const subtitle=readingView(standard,2);
assert.deepEqual(subtitle.lines,fragments.slice(0,3).flatMap(t=>['诗30:4',t]));
assert.deepEqual(readingView(removeSongPage({id:'reading',title:'',text:standard},subtitle,subtitle.sections[1]),4).lines,
  ['诗30:4',fragments[0],fragments[2]]);
assert.equal(biblePages(readingView(standard+'\n\n'+standard,4)).length,2);
console.log('lyrics layout and PPT slide data PASS');

// 主屏逐句与整页的推进粒度不同，整页翻过后从机不会再收到本段中间的事件。
const masterFrame = {
  kind: 'lyricshow' as const,
  lines:['上一段','甲','乙','丙','丁','戊','己','下一段'], active:3,
  secOf:[0,1,1,1,1,1,1,2], sections:[{start:0,end:1,type:'verse'},{start:1,end:7,type:'verse'},{start:7,end:8,type:'verse'}],
};
for (const mode of ['single','pair','stack']) {
  const page = sliceLyricChromaWindow({...masterFrame, view:'page'}, mode);
  assert.ok(page);
  assert.equal(page.lines.join('').replace(/\s/g,''),'甲乙丙丁戊己');
}
const scrollPair = sliceLyricChromaWindow({...masterFrame,view:'scroll'},'pair');
assert.ok(scrollPair);
assert.deepEqual([scrollPair.from,scrollPair.to],[1,5]);
const scrollSingle = sliceLyricChromaWindow({...masterFrame,view:'scroll'},'single');
assert.ok(scrollSingle);
assert.deepEqual([scrollSingle.from,scrollSingle.to],[3,5]);
assert.deepEqual(bibleChromaLines({ref:'诗1:1', verses:[{num:1,text:'旧版正文'}]}),['诗1:1','1 旧版正文']);
assert.deepEqual(bibleChromaLines({refFull:'诗篇 1:1 · 和合本',body:'新版正文',verses:['旧版正文']}),['诗篇 1:1','新版正文']);
console.log('Slave page, scroll and scripture formats PASS');
