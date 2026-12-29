import {
  lyricsFromPresentation, groupPptSongs,
  normalizeSlideLines,
  looksLikeTitleSlide,
  titleFromSlide,
  extractArtist,
} from '#core/ppt-lyrics-import.js';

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
  const pages = (s.text.match(/^\[(?:V\d*|C)\]/gm) || []).length;
  console.log(`* ${s.title} / ${s.singer || '-'} / ${pages} pages / cat=${s.category} / ${s.source}`);
}

const expect = ['全能的创造主', '除你以外', '付出的爱', '当你找到我 & 最真实的我'];
const got = songs.map((s) => s.title);
const ok = expect.length === got.length && expect.every((t, i) => got[i] === t)
  && songs.every((s) => s.category === cat);
console.log('\nPASS', ok, '\nexpected', expect, '\ngot', got);
if (!ok) process.exit(1);
const pages = songs.map((s) => (s.text.match(/^\[(?:V\d*|C)\]/gm) || []).length);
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

// 28 页真实教会敬拜 PPT 回归（无标点赞美诗 + 经文夹歌 + 2页跨页经文末页写出处 + 末尾空Logo页）
const wm = ['杭州·美丽洲基督教会', 'HANGZHOU·MEILIZHOU', 'CHURCH'];
const church28 = [
  [...wm, '当希律王的时候，耶稣生在犹太的伯利恒。有几个博士从东方来到耶路撒冷，说：“那生下来作犹太人之王的在哪里？我们在东方看见他的星，特来拜他。”', '马太福音 2:1-2 和合本'],
  [...wm, '圣诞佳音歌'],
  [...wm, '天使初报 圣诞佳音', '先向田间 贫苦牧人', '牧人正当 看守羊群', '严冬方冷 长夜已深'],
  [...wm, '欢欣 欢欣', '欢欣 欢欣', '天国君王今日降生'],
  [...wm, '牧人抬头 见一景星', '远在东方 灿烂晶明', '发出奇光 照耀世尘', '不分昼夜 光彩永恒'],
  [...wm, '欢欣 欢欣', '欢欣 欢欣', '天国君王今日降生'],
  [...wm, '博士三人 因见星光', '远道而来 离别家乡', '专心一意 寻求君王', '追随景星 不问路长'],
  [...wm, '欢欣 欢欣', '欢欣 欢欣', '天国君王今日降生'],
  [...wm, '景星导引 渡漠越荒', '到伯利恒 停留其上', '景星射照 马棚光芒', '婴孩耶稣 马槽为床'],
  [...wm, '欢欣 欢欣', '欢欣 欢欣', '天国君王今日降生'],
  [...wm, '博士三人 大家走进', '屈膝敬拜 虔诚虚心', '敬将礼物 奉献尊君', '乳香没药 又有黄金'],
  [...wm, '耶稣说：“你们说我是谁？”西门彼得回答说：“你是基督，是永生神的儿子。”耶稣对他说：“西门巴约拿，你是有福的！因为这不是属血肉的指示你的，乃是我在天上的父指示的。', '马太福音 16:15-17 和合本'],
  [...wm, '祂是耶稣'],
  [...wm, '无人能看见天父', '只有耶稣将父表明出来', '耶稣是永生神儿子', '大卫子孙是永远的君王'],
  [...wm, '祂曾创造他是神的荣耀', '发出光辉是神本体的真像', '祂用权能命令拖住万有', '祂是耶稣是永远的君王'],
  [...wm, '耶稣哦耶稣', '耶稣基督是主', '耶稣哦耶稣', '耶稣圣名是我永远依靠。'],
  [...wm, '因此，我在父面前屈膝，求他按着他丰盛的荣耀，藉着他的灵，叫你们心里的力量刚强起来，使基督因你们的信，住在你们心里，叫你们的爱心有根有基，能以和众圣徒一同明白基督的爱是何等长阔高深，并知道这爱是过于人所能测度的，便叫神一切所充满的，充满了你们。', '-- 以弗所书 3:14,16-19'],
  [...wm, '再充满我'],
  [...wm, '愿我心成为你圣灵的圣殿', '愿我灵感到你拥抱的温暖', '愿我成为一个圣洁的居所', '让你圣灵乐意居住'],
  [...wm, '主我渴望更认识你荣耀', '主我向你献上赞美的祭', '求你再一次', '用圣灵充满这殿'],
  [...wm, '我感谢那给我力量的我们主基督耶稣，因他以我有忠心，派我服侍他。我从前是亵渎神的，逼迫人的，侮慢人的；然而我还蒙了怜悯，因我是不信不明白的时候而做的。并且我主的恩是格外丰盛，使我在基督耶稣里有信心和爱心。“基督耶稣降世，为要拯救罪人。”这话是可信的，是十分可佩服的。'],
  [...wm, '在罪人中我是个罪魁。然而，我蒙了怜悯，是因耶稣基督要在我这罪魁身上显明他一切的忍耐，给后来信他得永生的人作榜样。但愿尊贵、荣耀归与那不能朽坏、不能看见、永世的君王、独一的神，直到永永远远。阿们！', '-- 提摩太前书 1:12-17'],
  [...wm, '近主十架'],
  [...wm, '我心依傍主十架 在彼有生命泉', '基督宝血已流出 洗我万众罪愆', '十字架 十字架 永是我的荣耀', '我众罪都洗清洁 惟靠耶稣宝血'],
  [...wm, '十架旁我信虽小 救主总不丢弃', '他赐下圣灵亮光 照我昏昧心里', '十字架 十字架 永是我的荣耀', '我众罪都洗清洁 惟靠耶稣宝血'],
  [...wm, '十架旁我祈求主 默念羔羊宏恩', '每日不论往何处 靠主十架指引', '十字架 十字架 永是我的荣耀', '我众罪都洗清洁 惟靠耶稣宝血'],
  [...wm, '十架旁我心仰望 时刻儆醒祈祷', '敬虔等候主再来 同得天上荣耀', '十字架 十字架 永是我的荣耀', '我众罪都洗清洁 惟靠耶稣宝血'],
  [...wm],
].map((lines, i) => ({ lines: normalizeSlideLines(lines), slide: { index: i } }));

const res28 = groupPptSongs(church28, { fallbackTitle: '圣诞敬拜', category: '圣诞敬拜' });
const summary28 = res28.map((s) => `${s.source}:${s.title}(${s.pages})`);
console.log('\n--- 28-slide real worship PPT ---', summary28);
const expect28 = [
  'ppt-bible:马太福音 2:1-2 和合本(2)',
  'ppt:圣诞佳音歌(9)',
  'ppt-bible:马太福音 16:15-17 和合本(2)',
  'ppt:祂是耶稣(3)',
  'ppt-bible:以弗所书 3:14,16-19(3)',
  'ppt:再充满我(2)',
  'ppt-bible:提摩太前书 1:12-17(6)',
  'ppt:近主十架(4)',
];
if (JSON.stringify(summary28) !== JSON.stringify(expect28)) {
  console.error('28-slide worship PPT mismatch!\nexpected:', expect28, '\ngot:', summary28);
  process.exit(1);
}
for (const b of res28.filter((s) => s.source === 'ppt-bible')) {
  if (b.text.includes('[封面]')) {
    console.error('Bible entry should not include empty [封面]:', b.title);
    process.exit(1);
  }
}
const chorusCnt = (res28[1].text.match(/^\[C\]$/gm) || []).length;
if (chorusCnt !== 4) {
  console.error('Expected 4 [C] chorus blocks in 圣诞佳音歌, got', chorusCnt);
  process.exit(1);
}
console.log('28-slide real worship PPT PASS (4 songs + 4 scriptures, 4 [C] choruses detected)');

const broadcast = groupPptSongs([
  ['诗篇 30:4-6', '甲'], ['诗篇 30:4-6', '乙'], ['诗篇 30:4-6', '丙'],
  ['测试长歌','所属歌手：甲'], ['测试长歌','第一句'], ['测试长歌','第二句'],
  ['测试长歌','第三句'], ['测试长歌','第二句'],
].map(lines=>({lines})),{chroma:true});
if (broadcast.length!==2 || broadcast[0].pages!==3 || broadcast[1].title!=='测试长歌'
    || broadcast[1].singer!=='甲' || broadcast[1].pages!==4
    || (broadcast[1].text.match(/^测试长歌$/gm)||[]).length!==1
    || (broadcast[1].text.match(/^第二句$/gm)||[]).length!==2) throw Error('字幕版经文、页眉或副歌识别错误');
const afterTitle = groupPptSongs([
  ['测试标题'],['一段经文。','——箴言10:22'],['完整的第一行歌词','完整的第二行歌词'],
].map(lines=>({lines})));
if (afterTitle.length!==2 || afterTitle[0].title!=='箴言10:22' || afterTitle[1].title!=='测试标题'
    || !afterTitle[0].text.includes('[经文]\n箴言10:22\n一段经文。')) throw Error('歌名后读经顺序错误');
console.log('Grouped scripture, title before reading and repeated subtitle lines PASS');

const sharedOpening = groupPptSongs([
  ['测试诗歌', '演唱：甲'],
  ['同一句开头', '第一段的后半句'],
  ['同一句开头', '第二段的后半句'],
  ['一起演唱这首歌，', '一起唱出心里的感谢，', '一起唱出我们的盼望，', '一起唱出我们的喜乐。'],
  ['诗篇 1:1','第一节的测试正文'],
].map(lines=>({lines})));
if (sharedOpening.length !== 2 || sharedOpening[0].pages !== 3 ||
    (sharedOpening[0].text.match(/同一句开头/g)||[]).length !== 2 ||
    !sharedOpening[0].text.includes('一起演唱这首歌') || sharedOpening[1].pages !== 1) {
  throw Error('相邻首句、演唱字样或经文前的末段被误删');
}
console.log('Repeated openings and verse before scripture PASS');

const {inspectLyrics,missingLyricLines}=await import('#core/service-batch.js');
const titleOpening = [
  ['我们欢迎君王降临', '所属歌手：赞美之泉'],
  ['宇宙的中心耶稣', '世界的中心耶稣', '万物都本于你属于你归于你', '你是荣耀君王'],
  ['我们欢迎君王降临', '渴望看见你的彰显', '呼求你来翻转震动这土地', '复兴我们圣洁的热情'],
  ['我们欢迎君王降临', '同心高举你圣洁的名', '呼求天窗打开春雨不停息', '我们呼喊欢迎君王降临'],
  ['大大张口大大充满', '恩膏如雨浇灌这地', '眼未看见耳未听见', '渴慕更多看见你的容面'],
];
for (const chroma of [false, true]) {
  const songs = groupPptSongs(titleOpening.map(lines => ({ lines })), { chroma });
  if (songs.length !== 1 || songs[0].pages !== 4 ||
      !titleOpening.slice(1).every((lines, i) => songs[0].text.includes(`[V${i + 1}]\n${lines.join('\n')}`))) {
    throw Error('与歌名相同的 V2、V3 首句应完整保留');
  }
}

const input = {slides:titleOpening.map(lines=>({text_boxes:[{x:0,y:0,lines:lines.map(text=>({text}))}]}))} as unknown as import('#core/render.js').Presentation;
const proofDeck=lyricsFromPresentation(input,'核对.ppt',{proof:true})!;
const verify=()=>inspectLyrics('核对.ppt',proofDeck as Required<typeof proofDeck>,proofDeck.groups!);
if(verify().some(page=>page.removed?.length))throw Error('原样保留的歌词不应误报漏句');
proofDeck.groups![0].bodyByPage[3]=titleOpening[3].slice(1).join('\n');
const flagged=verify();
if(flagged[3].removed?.[0]!==titleOpening[3][0]||flagged[2].removed)throw Error('前一页或封面不应掩盖 V3 漏句');
if(missingLyricLines(['同一句','同一句'],'同一句').length!==1)throw Error('重复行数量应逐页核对');
console.log('Per-page lyric omission checks PASS');

// 现场版的前两页都唱歌名，之后还有一张独立的同名单句页。
const firstTwo=[titleOpening[0],titleOpening[2],titleOpening[3],[titleOpening[0][0]],titleOpening[4]];
const firstDoc={slides:firstTwo.map(lines=>({text_boxes:[{x:0,y:0,lines:lines.map(text=>({text}))}]}))} as unknown as import('#core/render.js').Presentation;
for(const path of ['敬拜（现场）.ppt','普通敬拜.pptx']){
  const deck=lyricsFromPresentation(firstDoc,path,{proof:true})!;
  const check=inspectLyrics(path,deck as Required<typeof deck>,deck.groups!);
  if(deck.songs.length!==1||deck.songs[0].pages!==4||check.some(p=>p.removed||p.reason.includes('未收录'))||
      !deck.songs[0].text.includes('[V3]\n'+titleOpening[0][0]+'\n'))throw Error('现场版首句或同名单句页被过滤');
}
const firstLive=lyricsFromPresentation(firstDoc,'敬拜（现场）.ppt',{chroma:true})!;
if(!firstLive.songs[0].text.includes(firstTwo[1].join('\n')))throw Error('现场版转绿幕时误删首句');
const captionDoc={...firstDoc,slides:firstDoc.slides.slice(0,4)};
const captions=lyricsFromPresentation(captionDoc,'敬拜（字幕）.ppt')!;
if(captions.songs[0].pages!==2||captions.songs[0].text.includes(firstTwo[1].join('\n')))throw Error('字幕版未过滤固定页眉或收尾页');
console.log('Live opening lines, standalone title lyrics and subtitle headers PASS');

// 原版 PPT 字号保留：96pt/1080pt = 8.89cqh -> fontScale 1.39；138pt = 12.78cqh -> coverScale 1.30
const withFontSizes = [
  {
    lines: ['当希律王的时候，耶稣生在犹太的伯利恒。有几个博士从东方来到耶路撒冷，说：“那生下来作犹太人之王的在哪里？我们在东方看见他的星，特来拜他。”', '马太福音 2:1-2 和合本'],
    slide: {
      text_boxes: [{ x: 0, y: 0, w: 1, h: 1,
        lines: [
          { text: '杭州·美丽洲基督教会', size: 2.5 },
          { text: '当希律王的时候，耶稣生在犹太的伯利恒。有几个博士从东方来到耶路撒冷，说：“那生下来作犹太人之王的在哪里？我们在东方看见他的星，特来拜他。”', size: 8.89 },
          { text: '马太福音 2:1-2 和合本', size: 5.56 },
        ],
      }],
    },
  },
  {
    lines: ['圣诞佳音歌'],
    slide: { text_boxes: [{ x: 0, y: 0, w: 1, h: 1, lines: [{ text: '圣诞佳音歌', size: 12.78 }] }] },
  },
  {
    lines: ['天使初报 圣诞佳音', '先向田间 贫苦牧人', '牧人正当 看守羊群', '严冬方冷 长夜已深'],
    slide: {
      text_boxes: [{ x: 0, y: 0, w: 1, h: 1,
        lines: [
          { text: '天使初报 圣诞佳音', size: 8.89 },
          { text: '先向田间 贫苦牧人', size: 8.89 },
          { text: '牧人正当 看守羊群', size: 8.89 },
          { text: '严冬方冷 长夜已深', size: 8.89 },
        ],
      }],
    },
  },
];
const sized = groupPptSongs(withFontSizes);
if (sized.length !== 2 || sized[0].fontScale !== 1.39 || sized[0].coverScale != null
    || sized[1].fontScale !== 1.39 || sized[1].coverScale !== 1.3) {
  console.error('PPT fontScale/coverScale mismatch:', sized.map((s) => ({ title: s.title, fontScale: s.fontScale, coverScale: s.coverScale })));
  process.exit(1);
}
console.log('PPT original font size preservation PASS (fontScale=1.39, coverScale=1.30)');
