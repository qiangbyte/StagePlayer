// 只由 tsc --noEmit 检查，不执行 IPC 或操作存档。
import { audioCommand } from '../core/audio-dispatch.js';
import { emitBus, on } from '../core/sp-bus.js';
import { applyStage } from '../core/stage-bus.js';
import { emit, invoke } from '../core/util.js';
import { commitCacheGroup } from '../core/store-sync.js';
import { saveCustomTemplate } from '../core/service-plan.js';
import type { NativeReport } from '../core/native-video.js';

import { pushToOutput, sendVideoControl } from '../core/output-main.js';
import { importShowPackFromPath } from '../core/program-io.js';
import { activate, bindActivateHost } from '../core/program-activate.js';
import { addFilesToProgram, programInsertItems } from '../core/program.js';
import { fadeTo } from '../core/audio-transport.js';
import { startScreen } from '../core/screen-runtime.js';
import { setOverride } from '../core/page-overrides.js';
import type { ProgramEvent } from '../core/program-store.js';

audioCommand('audio_seek', {t: 5});
applyStage({previewRevision: 4, video: {bus: 'pvw', action: 'loop', path: 'demo', value: true}});
on('sp:program-transport', request => { request.handled = true; });
emitBus('sp:screen-change');
invoke('plugin_apply', {id: 'demo', draft: null});

// @ts-expect-error 跳转必须传秒数
audioCommand('audio_seek');
// @ts-expect-error 循环开关不能传数字
applyStage({video: {bus: 'pgm', action: 'loop', path: 'demo', value: 1}});
// @ts-expect-error 定位事件需要节目 ID
emitBus('sp:program-locate', {});
// @ts-expect-error 插件加载必须传入读取授权
invoke('plugin_load', {source: '{}'});

commitCacheGroup('program', () => ({'sp.program.events': '[]', 'sp.program.bodies': null}));
const revision: Promise<number> = invoke('store_save', {
  patch: {base: 0, savedAt: 1, changes: {'sp.key': null}}, backup: true,
});
saveCustomTemplate({name: '测试', parts: [['part', '环节', '固定']]});
applyStage({preview: {kind: 'video', path: 'demo', nativeFrame: 1}});
const failed: NativeReport = {frame: 1, path: 'demo', preview: true, paused: true, error: '失败'};

// @ts-expect-error 缓存组必须先序列化
commitCacheGroup('program', () => ({'sp.program.events': []}));
// @ts-expect-error 补丁必须带数据库基准版本
invoke('store_save', {patch: {savedAt: 1, changes: {}}, backup: false});
// @ts-expect-error 原生拉帧必须指定总线
invoke('video_frame', {frame: 1, after: 0});
// @ts-expect-error 视频必须提供路径
applyStage({preview: {kind: 'video', volume: 1}});
// @ts-expect-error 拉帧失败没有播放时钟
failed.t;
// @ts-expect-error PDF 页图必须是字符串
applyStage({preview: {kind: 'pdf', dataUrl: 1}});

pushToOutput({kind: 'ppt', slide: {raster: 'page.png', overlay: {text: '校对', bgStyle: 'dim'}}});
pushToOutput({kind: 'lyricshow', lines: ['第一行'], bg: {mode: 'chroma'}, style: {valign: 'upper'}});
sendVideoControl('pause');
sendVideoControl('seek', 10, {localOnly: true});
emit('output:set', {__stage: {revision: 2, frame: 1, black: true, frozen: false}});
emit('stage:applied', {revision: 2, frame: 1});
emit('output:set', {__stage: {
  revision: 3, frame: 1, black: false, frozen: false, video: {path: 'demo', action: 'pause', value: null},
}});
const imported: Promise<ProgramEvent | null> = importShowPackFromPath('demo.spshow', () => 'id');

// @ts-expect-error 合成页图片需要位置与尺寸
pushToOutput({kind: 'ppt', slide: {pictures: [{src: 'image.png'}]}});
// @ts-expect-error 单页叠字的缩放值必须是数字
pushToOutput({kind: 'pdf', dataUrl: 'page', overlay: {text: '标题', fontScale: '大'}});
// @ts-expect-error 歌词背景不能直接传空白页的 CSS 字符串
pushToOutput({kind: 'lyricshow', bg: 'black'});
// @ts-expect-error 跳转需要秒数
sendVideoControl('seek');
// @ts-expect-error 回执不能省略帧号
emit('stage:applied', {revision: 2});
// @ts-expect-error 完整输出消息中的视频必须带路径
emit('output:set', {kind: 'video', __stage: {revision: 2, frame: 1, black: false, frozen: false}});
// @ts-expect-error 解包后仍是外部数据，需要重新生成 ID 和规范化条目
const raw: Promise<ProgramEvent | null> = invoke('show_pack_import', {path: 'demo'}).then(result => result.event);

// 节目单宿主、输出确认、导入和播放边界。
const inserted = programInsertItems([{name: '测试', path: '', type: 'blank'}]);
if (!inserted.ok && inserted.reason === 'cache') {
  const retained: true = inserted.inMemory;
}
activate({name: '测试', path: '', type: 'blank'}, seq => seq > 0);
bindActivateHost({setActivateSeq(seq) { seq.toFixed(); }});
invoke('audio_wave', {path: 'test.wav'}).then(buffer => new DataView(buffer));
invoke('remote_publish_preview', {revision: 1, frame: 'data:image/jpeg;base64,'});
// @ts-expect-error 恢复回调必须同步返回是否成功
activate(null, async () => true);
// @ts-expect-error 背景音频播放需要返回异步结果
bindActivateHost({playBgAudioItem: () => true});
// @ts-expect-error 经文不能作为拖入的文件类型
addFilesToProgram([], 'bible');
// @ts-expect-error 渐变时长以秒数表示
fadeTo(1, '2');
// @ts-expect-error 输出窗角色必须匹配 ScreenStats
startScreen('main', () => {});
// @ts-expect-error 叠字背景枚举
setOverride('test', {bgStyle: 'full'});
// @ts-expect-error Pad 画面需要版本号
invoke('remote_publish_preview', {frame: 'test'});

// 第五批，覆盖主控、Pad 指令和双机同步的调用边界。
import { playByPath as startAudio } from '../core/audio.js';
import { playByPath as startVideo } from '../core/video.js';
import { captionPacket } from '../core/lan-caption.js';
import type { RemoteCommand } from '../core/remote-main.js';
import { bindCardDrag } from '../core/list-drag.js';
const byIndex: RemoteCommand = {name: 'jumpProgram', clientId: 1, index: 0};
const byId: RemoteCommand = {name: 'jumpProgram', clientId: 1, id: 'p1'};
startAudio('song.wav', {source: 'program', outputSeq: 1, stay: true});
startVideo('clip.mp4', {verify: true, signal: new AbortController().signal});
captionPacket(2, 'empty', false);
invoke('lan_sync_broadcast', {msgJson: '{}', black: null, isOutput: true});
// @ts-expect-error Pad 预选必须携带版本号
const staleCue: RemoteCommand = {name: 'cueProgram', clientId: 1, id: 'p1', eventId: 'ev'};
// @ts-expect-error 跳转指令只能选择一种定位方式
const ambiguous: RemoteCommand = {...byId, index: 0};
// @ts-expect-error 仅主控显示的超时状态不能由从机上报
captionPacket(2, 'late', true);
// @ts-expect-error 播放世代为数字
startAudio('song.wav', {outputSeq: '1'});
// @ts-expect-error 视频首帧验证需要 AbortSignal
startVideo('clip.mp4', {signal: true});
// @ts-expect-error 拖动排序依赖宿主回调
bindCardDrag(null, {cardSelector: '.card'});
// @ts-expect-error 缩略图注册需要键和路径组成的二元组
invoke('remote_register_thumb_files', {entries: ['a.png']});

import {playPage as playDocumentPage} from '../core/ppt.js';
import {extractPdfText} from '../core/pdf-text.js';
import {buildBibleItems} from '../core/bible-page.js';
import {groupPptSongs} from '../core/ppt-lyrics-import.js';
import {songSheet} from '../core/lyrics-layout.js';
import {parseJianpuTokens} from '../core/jianpu.js';

playDocumentPage('demo.pptx', 0, {stay: true, outputSeq: 1});
extractPdfText('demo.pdf', {onProgress: event => event.percent.toFixed()});
invoke('ocr_image', {bytes: new Uint8Array(8)});
buildBibleItems({sn: 19, chapter: 1, from: 1, to: 2, readingLayout: 'verse'});
groupPptSongs([{lines: ['歌名'], slide: {index: 1}}], {onGroup: song => songSheet(song)});
for (const token of parseJianpuTokens('1 2 | 3')) {
  if (token.type === 'note') token.oct.toFixed();
  // @ts-expect-error 小节线没有音高
  if (token.type === 'bar') token.oct.toFixed();
}
// @ts-expect-error 输出序号不能是字符串
playDocumentPage('demo.pdf', 0, {outputSeq: '1'});
// @ts-expect-error OCR 命令接收 PNG 字节
invoke('ocr_image', {bytes: 'image.png'});
// @ts-expect-error 读经布局仅支持整段和分节
buildBibleItems({sn: 19, chapter: 1, from: 1, to: 2, readingLayout: 'scroll'});
// @ts-expect-error 自定义顺序使用数字段索引
songSheet({order: {sections: ['主歌'], sequence: ['0']}});

import {addLyricSongs, lyricsStep} from '../core/lyrics-show.js';
import {renderCountdownInto} from '../core/countdown-render.js';
import {reviewServicePart} from '../core/service-flow.js';
import {onTranscribeEvent} from '../core/transcribe-jobs.js';
import {applyProofIssue} from '../core/transcribe-ai.js';
import {openMediaBgPicker} from '../core/media-bg-picker.js';
import {showNotice} from '../core/notice.js';

addLyricSongs([{title: '示例', text: '[主歌]\n第一行', layout: {pageLines: 2, subtitle: true}}]);
invoke('songdb_get', {songId: 1});
onTranscribeEvent({phase: 'para', start: 3, text: '示例', percent: 50, message: ''});
showNotice('示例', {size: 'large', pos: 'bottom'});
// @ts-expect-error 歌词步进量必须为数字
lyricsStep('1');
// @ts-expect-error 倒计时载荷需要明确运行状态
renderCountdownInto(document.body, {kind: 'countdown', endAt: 0, remainSec: 5});
// @ts-expect-error 自检只能定位通知或待办
reviewServicePart('demo', 'sermon');
// @ts-expect-error 段落事件需要起始时间
onTranscribeEvent({phase: 'para', text: '示例', percent: 50, message: ''});
// @ts-expect-error 校对替换需要字符串
applyProofIssue(0, 123);
// @ts-expect-error 背景选择器不接受音频
openMediaBgPicker({kind: 'audio'});
// @ts-expect-error 歌库查询需要数字 ID
invoke('songdb_get', {songId: '1'});

// Vite 入口的真实参数和返回值必须兼容原生工作区的动态导入声明。
import type {mountConsole} from '../ui/index.js';
import type {ConsoleActions, Workspace} from '../core/workspace.js';
declare const mount: typeof mountConsole;
declare const actions: ConsoleActions;
const mounted: Workspace = mount(false, () => {}, actions);
