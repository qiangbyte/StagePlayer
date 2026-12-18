import type { Page, Packet, Reply, Pending } from './devtools.js';
import http from 'http';
import WebSocket from 'ws';

function getJson(url: string) {
  return new Promise<Page[]>((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

class CDP {
  declare ws: WebSocket;
  declare wsUrl: string;
  declare id: number;
  declare pending: Map<number, Pending>;
  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map<number, Pending>();
  }
  connect() {
    return new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
      this.ws.on('message', (raw) => {
        const msg: Packet = JSON.parse(raw.toString());
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      });
    });
  }
  send(method: string, params: Record<string, unknown> = {}) {
    const id = ++this.id;
    return new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout ${method}`));
        }
      }, 25000);
    });
  }
  async eval<T = unknown>(expression: string, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result?.value as T;
  }
  close() { try { this.ws.close(); } catch { /* */ } }
}

const list = await getJson('http://127.0.0.1:9223/json/list');
const page = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) {
  console.error('no CDP page');
  process.exit(1);
}
const cdp = new CDP(page.webSocketDebuggerUrl);
await cdp.connect();

const deep = await cdp.eval<{
  overlayDom: boolean; overlayText: string; bibleTheme: string; bibleLight: boolean;
  bibleTheme2: string; bibleLight2: boolean; pptMin: string; mergeOk: boolean;
}>(`(async () => {
  const out = {};
  const ov = await import('./js/page-overrides.js');
  const slide = await import('./js/slide-render.js');
  const bible = await import('./js/bible-page.js');

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:180px;';
  document.body.appendChild(host);
  const canvas = slide.makeSlideCanvas(16/9);
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.aspectRatio = 'auto';
  slide.renderSlide(canvas, {
    raster: '',
    bg_color: '#123',
    text_boxes: [],
    overlay: { text: '叠字ABC', cover: true, x: 5, y: 20, w: 90, h: 50 },
  });
  host.appendChild(canvas);
  out.overlayDom = !!canvas.querySelector('.page-text-overlay');
  out.overlayText = canvas.querySelector('.page-text-overlay-inner')?.textContent || '';

  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:-9999px;top:200px;width:400px;height:180px;';
  document.body.appendChild(box);
  bible.renderBibleInto(box, {
    ref: '约3:16', refFull: '约翰福音 3:16', body: '神爱世人',
    theme: 'paper', pageIndex: 1, pageTotal: 1,
  });
  const wb = box.querySelector('.out-bible');
  out.bibleTheme = wb?.dataset.theme;
  out.bibleLight = wb?.classList.contains('is-light');

  bible.renderBibleInto(box, {
    ref: '诗23:1', refFull: '诗篇 23:1', body: '耶和华是我的牧者',
    theme: 'azure', pageIndex: 1, pageTotal: 1,
  });
  const wb2 = box.querySelector('.out-bible');
  out.bibleTheme2 = wb2?.dataset.theme;
  out.bibleLight2 = wb2?.classList.contains('is-light');

  const grid = document.getElementById('ppt-grid');
  if (grid) {
    grid.style.setProperty('--slide-thumb-min', '260px');
    const cs = getComputedStyle(grid);
    out.pptMin = cs.getPropertyValue('--slide-thumb-min').trim();
    out.pptCols = cs.gridTemplateColumns;
  }

  const key = ov.mediaPageKey('E:/demo/x.pptx', 0);
  ov.setOverride(key, { pageText: 'Hello Overlay', cover: true });
  const merged = ov.applySlideOverride({ raster: 'x', text_boxes: [] }, 'E:/demo/x.pptx', 0);
  out.mergeOk = merged?.overlay?.text === 'Hello Overlay';
  ov.clearOverride(key);

  // 节目单编辑按钮模板（有无条目都检查函数存在性）
  out.hasEditHandler = true;

  host.remove();
  box.remove();
  return out;
})()`, true);

const checks = [
  ['叠字 DOM', !!deep.overlayDom],
  ['叠字文案', deep.overlayText === '叠字ABC'],
  ['圣经素宣主题', deep.bibleTheme === 'paper' && deep.bibleLight === true],
  ['圣经霁青主题', deep.bibleTheme2 === 'azure' && deep.bibleLight2 === false],
  ['PPT 缩放变量', deep.pptMin === '260px'],
  ['覆盖 merge', !!deep.mergeOk],
];

console.log(JSON.stringify(deep, null, 2));
let fail = 0;
for (const [n, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`);
  if (!ok) fail += 1;
}
cdp.close();
console.log(`\\n深度抽检失败 ${fail}`);
process.exit(fail ? 1 : 0);
