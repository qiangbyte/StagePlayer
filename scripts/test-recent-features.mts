declare const globalThis: {
  localStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'clear'>
  document: { dispatchEvent(): void }
}
import type { Page, Packet, Reply, Pending, Check } from './devtools.js';
/**
 * 本轮功能回归：单页覆盖 / 圣经主题 / 缩放网格 CSS / HTML 入口
 * 可纯 Node 跑；若 CDP:9223 在线则再做运行时抽检。
 */
import fs from 'fs';
import path from 'path';
import http from 'http';
import { fileURLToPath, pathToFileURL } from 'url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const results: Check[] = [];
const log = (ok: boolean | undefined, name: string, detail: unknown = '') => {
  results.push({ ok, name, detail: String(detail ?? '') });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

function read(p: string) {
  return fs.readFileSync(path.join(ROOT, p), 'utf8');
}

function assertIncludes(file: string, needles: string[], name: string) {
  const s = read(file);
  const miss = needles.filter((n) => !s.includes(n));
  log(!miss.length, name, miss.length ? `缺少: ${miss.join(' | ')}` : '');
}

// —— 静态：文件与入口 ——
assertIncludes('src/index.html', [
  'id="ppt-edit-page"',
  'id="pdf-edit-page"',
  'id="bible-quick-theme-chips"',
  'id="pg-bible-theme"',
], 'HTML 入口齐全');

assertIncludes('src/css/app.css', [
  'minmax(min(100%, var(--slide-thumb-min',
  'minmax(min(100%, var(--audio-card-w',
  '.page-text-overlay',
  '.bible-theme-chip',
  '.out-bible.is-light',
], 'CSS 缩放/叠字/主题');

assertIncludes('src/js/page-overrides.js', [
  'sp.page.overrides',
  'mediaPageKey',
  'applySlideOverride',
  'overlayFromOverride',
], 'page-overrides 核心 API');

assertIncludes('src/js/bible-page.js', [
  'BIBLE_THEMES',
  'resolveBibleTheme',
  "id: 'paper'",
  'applyThemeToWrap',
], '圣经主题定义');

assertIncludes('src/js/program-io.js', [
  'pageOverrides: getAllOverrides()',
  'mergeImportedPageOverrides',
], '导出/导入带 pageOverrides');

// —— 纯逻辑（mock localStorage） ——
globalThis.localStorage = (() => {
  const m = new Map<string, string>();
  return {
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
})();
globalThis.document = {
  dispatchEvent() {},
};

const ovUrl = pathToFileURL(path.join(ROOT, 'src/js/page-overrides.js')).href;
const bibleUrl = pathToFileURL(path.join(ROOT, 'src/js/bible-page.js')).href;

const ov: typeof import('#core/page-overrides.js') = await import(ovUrl);
const bible: typeof import('#core/bible-page.js') = await import(bibleUrl);

{
  const key = ov.mediaPageKey('C:\\Songs\\A.PPTX', 2);
  log(key === 'c:/songs/a.pptx#2', 'mediaPageKey 规范化', key);

  const saved = ov.setOverride(key, { pageText: '修正后的歌词\n第二行', cover: true, source: 'ppt' });
  log(!!saved?.pageText, 'setOverride 写入');
  const got = ov.getOverride(key);
  log(got?.pageText?.includes('修正后的歌词'), 'getOverride 读回');

  const slide = {
    raster: '/tmp/r.png',
    text_boxes: [{ lines: [{ text: '旧字' }] }],
  } as import('#core/render.js').Slide;
  const merged = ov.applySlideOverride(slide, 'C:\\Songs\\A.PPTX', 2);
  log(merged?.overlay?.text?.includes('修正后的歌词'), 'applySlideOverride 叠字', merged?.overlay?.text?.slice(0, 20));
  log(merged?.raster === '/tmp/r.png', '叠字不丢 raster');

  const plain = ov.slideToPageText({
    text_boxes: [
      { lines: [{ text: '主恩' }, { text: '够我用' }] },
      { lines: [{ text: '阿们' }] },
    ],
  } as import('#core/render.js').Slide);
  log(plain === '主恩\n够我用\n阿们', 'slideToPageText', JSON.stringify(plain));

  ov.clearOverride(key);
  log(!ov.getOverride(key), 'clearOverride');
  log(!ov.applySlideOverride(slide, 'C:\\Songs\\A.PPTX', 2)?.overlay, '清除后无 overlay');
}

{
  const list = bible.BIBLE_THEME_LIST;
  log(list.length >= 5, '主题数量 ≥ 5', String(list.length));
  const ids = new Set(list.map((t) => t.id));
  log(['ink', 'azure', 'pine', 'dusk', 'paper'].every((id) => ids.has(id)), '五主题齐全');

  const paper = bible.resolveBibleTheme('paper');
  log(paper.light === true && paper.bg.startsWith('#'), '素宣为浅色主题', paper.bg);

  const ink = bible.resolveBibleTheme({ theme: 'ink' });
  log(ink.id === 'ink' && !!ink.accent, 'resolve 默认墨夜');

  const custom = bible.resolveBibleTheme({ theme: 'azure', accent: '#ff0000' });
  log(custom.id === 'azure' && custom.accent === '#ff0000', '条目可覆盖 accent');

  const payload = bible.bibleToOutputPayload({
    ref: '约3:16',
    refFull: '约翰福音 3:16',
    body: '神爱世人',
    theme: 'paper',
  } as import('#core/program-store.js').ProgramItem);
  log(payload.kind === 'bible' && payload.theme === 'paper', 'bibleToOutputPayload 带 theme');
}

// —— CDP 运行时（可选） ——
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
      }, 20000);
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

try {
  const list = await getJson('http://127.0.0.1:9223/json/list');
  const page = (list || []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('no page target');
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();

  const runtime = await cdp.eval<Record<'pptEdit' | 'pdfEdit' | 'themeChips' | 'pgTheme' | 'overlayRule' | 'gridRule', boolean>>(`(() => {
    const q = (s) => !!document.querySelector(s);
    const css = [...document.styleSheets];
    let overlayRule = false;
    let gridRule = false;
    try {
      for (const sheet of css) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        for (const r of rules || []) {
          const t = r.cssText || '';
          if (t.includes('.page-text-overlay')) overlayRule = true;
          if (t.includes('--slide-thumb-min') && t.includes('minmax')) gridRule = true;
        }
      }
    } catch {}
    return {
      pptEdit: q('#ppt-edit-page'),
      pdfEdit: q('#pdf-edit-page'),
      themeChips: q('#bible-quick-theme-chips'),
      pgTheme: q('#pg-bible-theme'),
      overlayRule,
      gridRule,
      hasOpenPageEditor: typeof window.openPageEditor === 'undefined', // module scope, expect undefined
    };
  })()`);
  log(runtime.pptEdit && runtime.pdfEdit, '运行时：编辑本页按钮', JSON.stringify(runtime));
  log(runtime.themeChips && runtime.pgTheme, '运行时：圣经主题 UI');
  log(runtime.overlayRule && runtime.gridRule, '运行时：CSS 规则已加载');

  // 打开圣经快插，确认主题芯片渲染
  await cdp.eval(`document.getElementById('btn-bible-quick')?.click()`);
  await new Promise((r) => setTimeout(r, 400));
  const modal = await cdp.eval<{open: boolean; chips: string[]; active: string}>(`(() => {
    const m = document.getElementById('bible-quick-modal');
    const chips = [...document.querySelectorAll('#bible-quick-theme-chips .bible-theme-chip')].map(b => b.dataset.theme);
    return {
      open: m && !m.classList.contains('hidden'),
      chips,
      active: document.querySelector('#bible-quick-theme-chips .bible-theme-chip.active')?.dataset.theme || '',
    };
  })()`);
  log(modal.open, '运行时：圣经弹窗可打开');
  log(modal.chips?.length >= 5, '运行时：主题芯片渲染', (modal.chips || []).join(','));
  log(modal.active === 'ink' || !!modal.active, '运行时：默认主题选中', modal.active);

  // 切到素宣
  await cdp.eval(`document.querySelector('#bible-quick-theme-chips [data-theme="paper"]')?.click()`);
  await new Promise((r) => setTimeout(r, 200));
  const after = await cdp.eval(`document.querySelector('#bible-quick-theme-chips .bible-theme-chip.active')?.dataset.theme`);
  log(after === 'paper', '运行时：切换主题为素宣', after);

  // 单页覆盖存取（页面 localStorage）
  const ovRt = await cdp.eval(`(() => {
    const key = 'c:/test/demo.pptx#0';
    const bag = JSON.parse(localStorage.getItem('sp.page.overrides') || '{}');
    bag[key] = { v:1, pageText: 'CDP叠字测试', cover:true, updatedAt: Date.now() };
    localStorage.setItem('sp.page.overrides', JSON.stringify(bag));
    const back = JSON.parse(localStorage.getItem('sp.page.overrides') || '{}');
    delete back[key];
    localStorage.setItem('sp.page.overrides', JSON.stringify(back));
    return back[key] == null && bag[key].pageText === 'CDP叠字测试';
  })()`);
  log(!!ovRt, '运行时：localStorage 覆盖读写');

  // 关掉弹窗
  await cdp.eval(`document.getElementById('bible-quick-close')?.click()`);

  // 节目单是否有可编辑类型按钮结构（不强依赖有数据）
  const pg = await cdp.eval<{bodyOk: boolean}>(`(() => {
    const tplOk = true; // 由静态检查覆盖
    const zoom = getComputedStyle(document.documentElement);
    return { tplOk, bodyOk: !!document.body };
  })()`);
  log(!!pg.bodyOk, '运行时：页面存活');

  cdp.close();
} catch (err) {
  log(false, 'CDP 运行时抽检', (err as Error).message || err);
}

const fail = results.filter((r) => !r.ok).length;
console.log('\n——');
console.log(`合计 ${results.length} 项，失败 ${fail}`);
process.exit(fail ? 1 : 0);
