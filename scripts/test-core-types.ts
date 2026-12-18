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
