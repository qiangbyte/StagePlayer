import {
  groupPptSongs,
  normalizeSlideLines,
  looksLikeTitleSlide,
  titleFromSlide,
  extractArtist,
} from '../src/js/ppt-lyrics-import.js';

const rawSlides = [
  ['全能的创造', '主', '所属歌手', '：', '赞美之泉'],
  ['你使天空绚丽，大地富足，', '你命江河涌流，群山复苏。', '你使百鸟欢唱，百花盛开，', '你赐生命绵延，命令万物。'],
  ['哈利路亚全能的创造主', '哈利路亚万国万民都向你跪拜'],
  ['崇山峻岭向你屈膝敬拜，', '江河湖海为你翩翩起舞。', '诸天穹苍传扬你的荣耀，', '日月星宿向你扬声欢呼。'],
  ['我心赞美你，永远赞美你，', '一生要赞美那伟大的创造主。'],
  ['除你以外', '所属歌手：', '赞美之泉'],
  ['除你以外，在天上我还能有谁？', '除你以外，在地上我别无着恋。', '除你以外，有谁能擦干我眼泪？', '除你以外，有谁能带给我安慰？'],
  ['虽然我的肉体和我的心肠，渐渐地衰退', '但是神是我心里的力量'],
  ['付出的', '爱'],
  ['每当我想起你牺牲的爱，', '我要高举双手献上敬拜。', '我的心要不停献上感谢，', '主耶稣你为我做的一切。'],
  ['尊贵羔羊，配得我赞美。', '荣耀君王，配得我尊崇。', '再次献上赞美祭，我灵向你歌颂，', '感谢主你为我付出的爱', '。'],
  ['再次献上赞美祭，我灵向你歌颂，', '感谢主你为我付出的爱。'],
  ['当你找到我', '&', '最真实的', '我'],
  ['当你找到我，在生命十字路口；', '你靠近我，你拥抱我，从此你不放手。', '过去的种种，全然交在你手中；', '你医治我，你恢复我，从此我不放手。'],
  ['夜再黑，心再疲惫，我仰望你至圣荣面，', '我已决定永不后退！', '你作为何等荣美，你大能在我心间，', '我愿一生紧紧跟随！'],
  ['我跟随你，从高山到低谷，', '我跟随你，即使荆棘满布；', '纵然面对挑战，也有眼泪，感到疲惫，', '我要挣脱缠累永远不后悔！'],
  ['在你翅膀荫下我得保护，', '你话语使我生命得坚固。', '你应许不摇动，自始至终永不落空，', '未来在你的手中，我不忘初衷！当你找到我。'],
  ['我只想要藏在你翅膀荫下，', '渴求能更多停留在你同在。', '生命最大的盼望就在你恩典之中，', '你就站立在我的身旁。'],
  ['我只想要藏在你翅膀荫下，', '渴求能更多停留在你同在。', '生命最大的盼望就在你恩典之中，', '你就站立在我的身旁。'],
];

const entries = rawSlides.map((lines, i) => ({
  lines: normalizeSlideLines(lines),
  slide: { index: i, bg_color: '#FFFFFF' },
}));

console.log('--- title detection ---');
entries.forEach((e, i) => {
  const prev = i ? entries[i - 1].lines : null;
  const next = i + 1 < entries.length ? entries[i + 1].lines : null;
  const title = looksLikeTitleSlide(e.lines, prev, next);
  if (title) {
    console.log(`slide${i + 1}: TITLE「${titleFromSlide(e.lines)}」 singer=${extractArtist(e.lines) || '-'}`);
  }
});

const cat = '20261205安息日敬拜（现场）';
const songs = groupPptSongs(entries, { fallbackTitle: '安息日敬拜', category: cat });
console.log('\n--- songs ---');
for (const s of songs) {
  const pages = (s.text.match(/^\[V/gm) || []).length;
  console.log(`* ${s.title} / ${s.singer || '-'} / ${pages} pages / cat=${s.category} / ${s.source}`);
}

const expect = ['全能的创造主', '除你以外', '付出的爱', '当你找到我 & 最真实的我'];
const got = songs.map((s) => s.title);
const ok = expect.length === got.length && expect.every((t, i) => got[i] === t)
  && songs.every((s) => s.category === cat);
console.log('\nPASS', ok, '\nexpected', expect, '\ngot', got);
if (!ok) process.exit(1);
const pages = songs.map((s) => (s.text.match(/^\[V/gm) || []).length);
if (JSON.stringify(pages) !== JSON.stringify([4, 2, 3, 6])) {
  console.error('page counts wrong', pages);
  process.exit(1);
}
console.log('page counts OK', pages);

// 夹一段经文
const withBible = [
  ...entries.slice(0, 5),
  { lines: normalizeSlideLines(['诗篇 23:1-3', '1  耶和华是我的牧者，', '2  我必不至缺乏。']), slide: {} },
  { lines: normalizeSlideLines(['3  他使我躺卧在青草地上，', '领我在可安歇的水边。']), slide: {} },
  ...entries.slice(5),
];
const mixed = groupPptSongs(withBible, { fallbackTitle: '安息日敬拜', category: cat });
const bible = mixed.filter((s) => s.source === 'ppt-bible');
console.log('\n--- with bible ---', mixed.map((s) => `${s.source}:${s.title}`));
const bibleLabels = bible[0]?.text.match(/^\[经文\d*\]$/gm) || [];
if (bible.length !== 1 || !/诗篇/.test(bible[0].title) || bible[0].pages !== 2
    || bibleLabels.join(',') !== '[经文1],[经文2]') {
  console.error('bible detect failed', bible, 'sections', bibleLabels);
  process.exit(1);
}
if (mixed.some((s) => s.title === '安息日敬拜')) {
  console.error('orphan fallback song appeared', mixed.map((s) => s.title));
  process.exit(1);
}
console.log('bible OK', bible[0].title, 'pages', bibleLabels.length);
