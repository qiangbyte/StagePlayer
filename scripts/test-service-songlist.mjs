import assert from 'node:assert/strict';
import { parseSongListInput } from '../src/js/service-songlist.js';

// 1) 书名号连续粘贴 + 串烧拆开 + 过滤微信元信息行
const sample = `
直播时间：09:30-11:00
音乐敬拜：09:30-10:00
诗歌名称：《阿拉法俄梅戛》《马太福音 2:1-2》《奇异恩典&不再有捆绑》《恩典之路》
领唱：张三 李四
伴奏：王五
`;
assert.deepEqual(parseSongListInput(sample), [
  '阿拉法俄梅戛',
  '马太福音 2:1-2',
  '奇异恩典',
  '不再有捆绑',
  '恩典之路',
]);

// 2) 带编号与顿号分隔（保留以数字开头的真实歌名如 10000 Reasons / 365 天）
const numbered = `
1. 这一生最美的祝福
2、能不能+一生爱你
3. 诗篇 23:1-6
10000 Reasons
365 天
赞美之泉、安静、永远的依靠
`;
assert.deepEqual(parseSongListInput(numbered), [
  '这一生最美的祝福',
  '能不能',
  '一生爱你',
  '诗篇 23:1-6',
  '10000 Reasons',
  '365 天',
  '赞美之泉',
  '安静',
  '永远的依靠',
]);

console.log('service songlist PASS');
