// 只由 tsc --noEmit 检查，不执行 IPC 或操作存档。
import { audioCommand } from '../core/audio-dispatch.js';
import { emitBus, on } from '../core/sp-bus.js';
import { applyStage } from '../core/stage-bus.js';
import { invoke } from '../core/util.js';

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
