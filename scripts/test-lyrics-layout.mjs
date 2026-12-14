import { lyricVersePages } from '../src/js/bible-page.js';
import assert from 'node:assert/strict';
import { songSheet, mapSongLine, songPresentation, removeSongPage, insertAfterPage } from '../src/js/lyrics-layout.js';
import { normalizeDbSongText, buildPptxSlidesFromSongs } from '../src/js/song-db-ui.js';
import { ensureCoverPage, stripCoverPage } from '../src/js/lyrics-show-render.js';

const plain = normalizeDbSongText({ name: '测试', content: '第一句<br>第二句\n\n第三句' });
assert.equal(stripCoverPage(plain.text), plain.body);
assert.equal(ensureCoverPage(plain.text, { title: '测试', refresh: true }), plain.text.trim());
assert.equal(ensureCoverPage(plain.text), plain.text.trim());
const slides = buildPptxSlidesFromSongs([plain]);
assert.deepEqual(slides.map(s => s.kind), ['cover', 'lyric', 'lyric']);
assert.deepEqual(slides[1].lines, ['第一句', '第二句']);
assert.equal(buildPptxSlidesFromSongs([plain], { includeCover: false }).length, 2);
const song = {
  title: '测试',
  text: '[封面]\n测试\n作曲：甲\n\n[V1]\n@123\n[00:03.00]甲\n乙\n@345\n丙\n丁\n戊\n\n[C]\n同声歌唱\n一同欢呼',
  bg: { mode: 'video', video: 'test.mp4', dim: 0.7 },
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
const implicit = { text: '开头\n第二句\n\n接唱\n\n结束' };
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
console.log('lyrics layout and PPT slide data PASS');
