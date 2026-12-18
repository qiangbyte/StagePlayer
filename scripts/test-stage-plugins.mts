interface Plugin {permissions: string[]; steps: {op: string; text?: string}[]}
interface PluginArgs {source: string; draft: string | null; allowRead: boolean}
declare const calls: {cmd: string; args?: PluginArgs}[];
declare const finishPlugin: (value: string) => void;
declare const window: {
  __spMainReady: boolean; calls: typeof calls; finishPlugin: typeof finishPlugin;
  __TAURI__: {
    core: {convertFileSrc(path: string): string; invoke(cmd: string, args: PluginArgs): Promise<unknown>};
    event: {listen(): Promise<unknown>; emit(name: string): Promise<void>};
    window: {getCurrentWindow(): {onDragDropEvent(): Promise<void>; onCloseRequested(): Promise<void>}};
  };
};
// 临时 Chromium 上下文，使用真实通知弹窗与模拟 Tauri，不连接演出存档。
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolve, sep } from 'node:path';
import { readFile } from 'node:fs/promises';

const browser = await chromium.launch({channel:process.env.SP_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome')});
try {
  const root = resolve('src');
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const path = resolve(root, url.pathname.slice(1) || 'index.html');
    if (url.host !== 'stage.test' || !path.startsWith(root + sep)) return route.abort();
    return route.fulfill({path, contentType: /\.m?js$/.test(path) ? 'text/javascript' : undefined});
  });
  await page.addInitScript(() => {
    // Playwright 只传递函数源码，页面内补上 tsx 为嵌套函数生成的命名助手。
    Object.defineProperty(window, '__name', {configurable: true, value<T extends object>(fn: T, name: string) {
      return Object.defineProperty(fn, 'name', {value: name, configurable: true})
    }})
    let loaded: (Plugin & {reads: boolean})[] = [];
    window.calls = [];
    window.__TAURI__ = {
      core: {
        convertFileSrc: path => path,
        async invoke(cmd, args) {
          if (cmd === 'audio_wave') throw '工作进程不可用：超时';
          if (!cmd.startsWith('plugin_')) return [];
          calls.push({cmd, args});
          if (cmd === 'plugin_load') {
            const p: Plugin = JSON.parse(args.source);
            loaded = [{...p, reads:p.permissions.length > 0}];
            return loaded[0];
          }
          if (cmd === 'plugin_list') return loaded;
          if (cmd === 'plugin_unload') loaded = [];
          if (cmd === 'plugin_apply') {
            if (args.draft === '等待') return new Promise(resolve => { window.finishPlugin = resolve; });
            if (args.draft === '超时') throw '工作进程超时';
            return '插件结果';
          }
        }
      },
      event: { listen: async () => () => {}, emit: async name => { if (name === 'output:notice') calls.push({cmd:name}); } },
      window: {getCurrentWindow: () => ({onDragDropEvent:async()=>{}, onCloseRequested:async()=>{}})},
    };
    localStorage.setItem('sp.ui.features.sundayPrompted','true');
  });
  await page.goto('http://stage.test/');
  await page.waitForFunction(() => window.__spMainReady);
  await page.evaluate(async () => (await import('/js/notice.js')).openNoticeModal());
  const find = (selector: string) => page.locator(selector);
  await find('#notice-plugins summary').click();
  const draft = find('#notice-text');
  const apply = find('#plugin-apply');
  const sample: Plugin = JSON.parse(await readFile('examples/plugins/notice.json', 'utf8'));
  for (const reads of [true,false]) {
    if (!reads) Object.assign(sample,{permissions:[],steps:[{op:'suffix',text:'插件结果'}]});
    await find('#plugin-file').setInputFiles({name:'plugin.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(sample))});
    assert.equal(await find('#plugin-read').isChecked(),false);
    if (reads) await find('#plugin-read').check();
    await find('#plugin-load').click();
    await draft.fill('通知');
    await apply.click();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#notice-text')!.value === '插件结果');
    assert.equal(await page.evaluate(() => calls.findLast(c=>c.cmd==='plugin_apply')!.args!.draft),reads?'通知':null);
    assert.equal(await page.evaluate(() => calls.findLast(c=>c.cmd==='plugin_load')!.args!.allowRead),reads);
    if (reads) {
      await draft.fill('超时');
      await apply.click();
      await page.getByText(/工作进程超时/).first().waitFor();
      assert.equal(await draft.inputValue(),'超时');
      await draft.fill('等待');
      await apply.click();
      await draft.fill('已修改');
      await page.evaluate(() => finishPlugin('延迟结果'));
      await find('#plugin-apply:enabled').waitFor();
      assert.equal(await draft.inputValue(),'已修改');
    }
    await find('#plugin-unload').click();
    await find('#plugin-apply:disabled').waitFor();
  }
  assert.equal(await page.evaluate(() => calls.some(c=>c.cmd==='output:notice')),false);
  assert.equal(await page.evaluate(async () => {
    const {decodeWave} = await import('/js/audio-wave.js');
    try { await decodeWave('temporary.wav',()=>false); } catch(e) {return String(e);}
  }),'工作进程不可用：超时');
  console.log('Plugin permissions, load/unload, draft isolation, timeout and stale responses PASS');
} finally {
  await browser.close();
}
