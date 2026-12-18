// 只由 tsc --noEmit 检查，不执行 IPC 或操作存档。
import { audioCommand } from '../core/audio-dispatch.js';
import { emitBus, on } from '../core/sp-bus.js';
import { applyStage } from '../core/stage-bus.js';
import { invoke } from '../core/util.js';
import { commitCacheGroup } from '../core/store-sync.js';
import { saveCustomTemplate } from '../core/service-plan.js';
import type { NativeReport } from '../core/native-video.js';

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
