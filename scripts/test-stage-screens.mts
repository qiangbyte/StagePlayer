import type { Listener } from './browser-fixture.js';
declare const send: (event: string, payload: Record<string, unknown>) => void;
declare const events: [string, {latency: number; frameMs: number; backend: string; message?: string}][];
declare const sample: {blue: number; white: boolean};
declare const window: {
  send: typeof send; events: typeof events; sample: typeof sample; decoderError?: string;
  __TAURI_INTERNALS__: object;
  __TAURI__: {
    event: {listen(key: string, fn: Listener): Promise<void>; emit(key: string, data: typeof events[number][1]): Promise<number>};
    core: {convertFileSrc(path: string): string; invoke(name: string, args: {after: number}): Promise<unknown>};
  };
};
// 只使用临时浏览器上下文、路由拦截和内存生成的 JPEG。
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolve, sep } from 'node:path';
import { dimensions, Quality } from '#core/screen-runtime.js';

assert.deepEqual(dimensions('auto',1440,900,2),{width:2880,height:1800,scale:.5});
assert.deepEqual(dimensions('hd',640,480),{width:1280,height:720,scale:.5});
const q = new Quality();
assert.equal(q.sample(20,0,0),false);
assert.equal(q.sample(60,12,8),true);
for (let i=0;i<4;i++) assert.equal(q.sample(60,0,30),true);
assert.equal(q.sample(60,0,30),false);

const root = resolve('src');
const browser = await chromium.launch({channel:process.env.SP_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome')});
try {
  const ctx = await browser.newContext({viewport:{width:640,height:480}});
  const errors: string[] = [];
  ctx.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  ctx.setDefaultTimeout(7000);
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = resolve(root,url.pathname.slice(1));
    if (url.host !== 'stage.test' || !path.startsWith(root+sep)) return route.abort();
    return route.fulfill({path,contentType:path.endsWith('.js')?'text/javascript':undefined});
  });
  await ctx.addInitScript(() => {
    // Playwright 只传递函数源码，页面内补上 tsx 为嵌套函数生成的命名助手。
    Object.defineProperty(window, '__name', {configurable: true, value<T extends object>(fn: T, name: string) {
      return Object.defineProperty(fn, 'name', {value: name, configurable: true})
    }})
    const hooks: Record<string, Listener> = {};
    window.send = (event,payload) => hooks[event]({payload});
    window.events = [];
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      event:{
        listen: async (key,fn) => { hooks[key] = fn; },
        emit: async (key,p) => window.events.push([key,p]),
      },
      core:{convertFileSrc:path=>path,invoke:async (name,{after}) => {
        if (name !== 'video_frame') return;
        const header = new TextEncoder().encode(JSON.stringify({serial:1,paused:true,error:window.decoderError,publishedMs:Date.now()-10})+'\n');
        if (after) return header;
        const c = document.createElement('canvas');
        c.width = 160; c.height = 90;
        const g = c.getContext('2d')!;
        g.fillStyle = 'blue'; g.fillRect(0,0,160,90);
        const jpg = await new Promise<Blob | null>(resolve => c.toBlob(resolve,'image/jpeg'));
        return new Blob([header,jpg!]).arrayBuffer();
      }},
    };
    // 在提交时取像素，避免依赖 preserveDrawingBuffer。
    const proto = WebGL2RenderingContext.prototype;
    const draw = proto.drawArrays;
    proto.drawArrays = function(...args) {
      draw.apply(this,args);
      const w = this.canvas.width;
      const pixels = new Uint8Array(w*120*4);
      this.readPixels(0,0,w,120,this.RGBA,this.UNSIGNED_BYTE,pixels);
      window.sample = {blue:pixels[2], white:pixels.some((v,i)=> i%4===0 && v>200)};
    };
  });
  const live = await ctx.newPage();
  await live.goto('http://stage.test/output.html');
  await live.evaluate(() => {
    send('output:config',{resolution:'hd'});
    send('output:set',{kind:'video',nativeFrame:1,__stage:{revision:1,frame:1,issuedAt:Date.now()-50}});
  });
  await live.waitForFunction(() => window.sample?.blue > 240);
  assert.equal(await live.evaluate(() => sample.white),false);
  await live.evaluate(() => send('output:captions',{on:true,lines:['测试字幕']}));
  await live.waitForFunction(() => sample.white);
  assert.equal(await live.locator('.video-mix').evaluate(c=>(c as HTMLCanvasElement).width),1280);
  await live.waitForFunction(() => events.some(([k,p]) => k==='screen:stats' && p.latency>=50 && p.frameMs>=10 && p.backend==='WebGL2'));
  await live.evaluate(() => { window.decoderError='直播素材读取失败'; });
  await live.waitForFunction(() => events.some(([k,p])=> k==='output:error' && p.message==='直播素材读取失败'));
  await live.evaluate(() => send('output:captions',{on:false}));
  assert.equal(await live.evaluate(() => sample.white),false);
  await live.evaluate(() => {
    send('output:captions',{on:true,lines:['回退字幕']});
    document.querySelector<HTMLCanvasElement>('.video-mix')!.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
  });
  await live.waitForSelector('#output-captions',{state:'visible'});
  assert.equal(await live.locator('.video-mix').count(),0);
  await live.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 160; c.height = 90;
    const g = c.getContext('2d')!;
    const recorder = new MediaRecorder(c.captureStream(15));
    const data = new Promise<Blob>(resolve => { recorder.ondataavailable = e => resolve(e.data); });
    recorder.start();
    for (const color of ['green','blue','green']) {
      g.fillStyle = color;
      g.fillRect(0,0,160,90);
      await new Promise(resolve => setTimeout(resolve,90));
    }
    recorder.stop();
    const video = URL.createObjectURL(await data);
    send('output:set',{kind:'lyricshow',lines:['第一句','第二句'],secOf:[0,0],
      sections:[{start:0,end:2}],active:0,view:'scroll',bg:{mode:'video',video},
      __stage:{revision:2,frame:2,transition:'smooth'}});
    send('output:notice',{on:true,text:'通知',scroll:false});
  });
  await live.waitForFunction(()=>document.querySelector<HTMLVideoElement>('video.lshow-media')?.readyState!>=2);
  assert.equal(await live.locator('.lshow-line.is-active').textContent(),'第一句');
  assert.equal(await live.locator('#output-stage').evaluate(el=>getComputedStyle(el).animationDuration),'0.42s');
  assert.ok(await live.locator('#output-notice').isVisible());
  assert.ok(await live.locator('#output-captions').isVisible());
  await live.evaluate(()=>send('output:set',{__stage:{frame:2,revision:3,black:true}}));
  assert.deepEqual(await live.locator('#output-black-curtain').boundingBox(),{x:0,y:0,width:640,height:480});
  assert.ok(await live.evaluate(()=>Number(getComputedStyle(document.querySelector('#output-black-curtain')!).zIndex) >
    Number(getComputedStyle(document.querySelector('#scene')!).zIndex)));
  const prompt = await ctx.newPage();
  await prompt.goto('http://stage.test/prompt.html');
  const cues = await prompt.evaluate(async () => {
    const {cue} = await import('/js/screens.js');
    const s = {program:{kind:'lyricshow',lines:['直播','下句'],active:0},
      preview:{kind:'audio',lines:[{text:'私有预监'}],path:'secret'}} as Parameters<typeof cue>[0];
    const payload = cue(s,'preview');
    send('prompt:set',{...payload,seq:2,resolution:'full',sent:Date.now()});
    send('prompt:set',{current:'旧画面',seq:1});
    return [cue(s,'live'),payload,cue(s,'note','独立提示')];
  });
  assert.deepEqual(cues.map(c=>c.current),['直播','私有预监','独立提示']);
  assert.equal(cues[0].next,'下句');
  assert.ok(!JSON.stringify(cues).includes('secret'));
  assert.equal(await prompt.locator('#current').textContent(),'私有预监');
  assert.equal(await prompt.locator('#scene').evaluate(el=>el.clientWidth),1920);
  assert.equal(await live.locator('#scene').evaluate(el=>el.clientWidth),1280);
  await prompt.evaluate(()=>send('prompt:set',{seq:3,black:true,current:'黑屏'}));
  assert.ok(await prompt.locator('main').isHidden());
  assert.ok(await prompt.evaluate(()=>events.every(([k])=>k.startsWith('prompt:') || k==='screen:stats')));
  assert.deepEqual(errors,[]);
  console.log('WebGL2 video/caption pixels, context loss, latency, prompt isolation, resolution and quality PASS');
} finally { await browser.close(); }
