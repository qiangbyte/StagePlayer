// 仅模拟 IPC、二进制帧和 DOM，不启动桌面端或声卡。
import assert from 'node:assert/strict';

const calls = [];
const elements = [];
globalThis.document = {
  getElementById: id => id === 'sp-toast-box' ? {querySelectorAll:()=>[],appendChild(){}} : null,
  createElement: tag => {
    const el = {tag,remove(){},isConnected:true,append(){},appendChild(){},classList:{add(){}}};
    elements.push(el);
    return el;
  },
};
globalThis.window = {
  __TAURI_INTERNALS__: {},
  __TAURI__: {
    event:{ listen() {} },
    core:{ async invoke(cmd, args) {
      if (cmd === 'stage_read') return {...stage.mixer,revision:8,audio_live:{session:7,path:'A'}};
      if (cmd === 'video_frame') {
        assert.deepEqual(args,{frame:6,preview:true,after:0});
        return new Uint8Array([...new TextEncoder().encode('{"serial":1,"revision":10,"paused":true,"t":12}\n'),255,216,255,217]).buffer;
      }
      assert.equal(cmd,'stage_apply');
      const {request} = args;
      calls.push(request);
      if (calls.length === 3) return {id:request.id,error:'音频已切换',
        state:{...stage.mixer,audio_live:{session:0,exists:false}}};
      const revision = request.expectedRevision+1;
      const state = {...stage.mixer,revision};
      if (request.change.audio.bus === 'pgm') state.audio_live = {session:revision,path:'A'};
      else state.audio_preview = {session:state.audio_live.session,position:request.change.audio.t};
      return {id:request.id,state};
    }},
  },
};
const stage = await import('../src/js/stage-bus.js');
const {audioCommand,acceptAudioEnd} = await import('../src/js/audio-dispatch.js');
await stage.restoreStage();
await audioCommand('audio_play',{path:'A'});
assert.equal(calls[0].change.audio.session,7);
assert.equal(calls[0].change.audio.bus,'pgm');
assert.equal(acceptAudioEnd({path:'A',session:7}),false);
assert.equal(acceptAudioEnd({path:'A',session:9}),true);
assert.equal(acceptAudioEnd({path:'A',session:9}),false);
stage.mixer.manual = true;
await audioCommand('audio_seek',{t:40});
assert.equal(calls[1].change.audio.bus,'pvw');
assert.equal(stage.mixer.audio_preview.position,40);
assert.deepEqual(stage.mixer.audio_live,{session:9,path:'A'});
stage.mixer.manual=false;
stage.mixer.audio_preview=null;
await assert.rejects(audioCommand('audio_play',{path:'A'}),/音频操作未执行/);
clearTimeout(elements.find(el=>el._dismissTimer)._dismissTimer);
assert.equal(calls.length,3);
await audioCommand('audio_play',{path:'A'});
assert.equal(calls[3].change.audio.session,0);
const {mountNativeVideo} = await import('../src/js/native-video.js');
const report=await new Promise(resolve=>mountNativeVideo({appendChild(){}},
  {nativeFrame:6,nativePreview:true,path:'A'},resolve));
const img=elements.find(el=>el.tag==='img');
img.isConnected=false;
assert.match(img.src,/^blob:/);
assert.equal(report.t,12);
assert.equal(report.preview,true);
assert.equal(report.frame,6);
console.log('Media dispatch, stale and duplicate endings, native preview frame PASS');

// 取消淡出后必须释放 fadeOutPauseAudio 的 finally，旧代次不得继续暂停。
const transport = await import('../src/js/audio-transport.js');
const fading = transport.fadeTo(0, 10);
const generation = transport.getFadeGen();
const interrupted = Array.from({length:500}, (_, i) => transport.fadeTo((i % 100) / 100, 1));
transport.cancelFade();
assert.notEqual(transport.getFadeGen(), generation);
assert.equal(transport.isFading(), false);
await Promise.all([fading, ...interrupted]);
const before = calls.length;
await transport.fadeTo(0.25, 0.06);
await new Promise(resolve => setImmediate(resolve));
assert.equal(calls.length - before, 6);
assert.equal(calls.at(-1).change.audio.v, 0.25);
assert.equal(transport.isFading(), false);
console.log('Interrupted fades and final volume PASS');
