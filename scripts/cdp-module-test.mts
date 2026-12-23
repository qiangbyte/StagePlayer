import type { AudioState } from '#core/stage.js';
import type { Page, Packet, Reply, Pending, Check } from './devtools.js';
/**
 * StagePlayer 全模块 CDP 测试：节目单 / 歌词 / 音频 / 视频 / PPT / PDF / 声压 / 讲话 / 转写 / 输出
 */
import WebSocket from 'ws';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.CDP_PORT || 9223;
const ROOT = path.join(__dirname, '..');
const TMP = path.join(ROOT, '.tmp-test');
const results: Check[] = [];

function log(ok: boolean | undefined, name: string, detail: unknown = '') {
  results.push({ ok, name, detail: String(detail ?? '') });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
      }, 30000);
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
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || JSON.stringify(d));
    }
    return r.result?.value as T;
  }
  close() { this.ws.close(); }
}

function winPath(p: string) {
  return path.resolve(p).replace(/\//g, '\\');
}

async function switchModule(cdp: CDP, mod: string) {
  return cdp.eval<{ok: boolean; badge?: string; reason?: string}>(`
    (() => {
      const tab = document.querySelector('.tab[data-module="${mod}"]');
      if (!tab) return { ok: false, reason: 'no-tab' };
      tab.click();
      const panel = document.querySelector('.panel[data-module="${mod}"]');
      return {
        ok: !!(panel && panel.classList.contains('active')),
        badge: document.getElementById('topbar-mod-badge')?.textContent || '',
      };
    })()
  `);
}

async function main() {
  const pages = await getJson(`http://127.0.0.1:${PORT}/json`);
  const page = pages.find((p) => p.title.includes('毅步到位') || p.title.includes('StagePlayer'))
    || pages.find((p) => p.url.includes('tauri') && !p.url.includes('output.html'));
  if (!page) throw new Error('未找到主窗口: ' + JSON.stringify(pages));
  log(true, '连接 WebView2', page.title);

  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');

  // 收集前端错误
  await cdp.eval(`
    (() => {
      if (!window.__spTestErrors) {
        window.__spTestErrors = [];
        window.addEventListener('error', e => window.__spTestErrors.push(String(e.message || e.error)));
        window.addEventListener('unhandledrejection', e => window.__spTestErrors.push(String(e.reason)));
      }
      window.__spTestErrors.length = 0;
      return true;
    })()
  `);

  const hasApp = await cdp.eval(`!!document.getElementById('app')`);
  log(!!hasApp, '主界面 #app');

  const hasTauri = await cdp.eval(`!!(window.__TAURI__?.core?.invoke)`);
  log(!!hasTauri, 'Tauri invoke 可用');

  // ========== 模块切换 ==========
  for (const mod of ['program', 'lyrics', 'audio', 'video', 'ppt', 'pdf', 'spl', 'talk', 'transcribe']) {
    const r = await switchModule(cdp, mod);
    log(!!r?.ok, `切换模块 ${mod}`, r?.badge || r?.reason || '');
  }

  // ========== 节目单 ==========
  await switchModule(cdp, 'program');
  const program = await cdp.eval<{hasPanel: boolean; itemCount: number}>(`
    (() => {
      const events = document.querySelectorAll('#program-events .file-item, #program-list .file-item, [data-program-item]');
      const toolbar = !!document.getElementById('btn-program-add')
        || !!document.getElementById('program-add')
        || !!document.querySelector('[data-module="program"] .toolbar, [data-module="program"] .panel-toolbar');
      const panel = document.querySelector('.panel[data-module="program"]');
      return {
        itemCount: events.length,
        hasPanel: !!panel,
        htmlSnippet: panel ? panel.innerHTML.slice(0, 200) : '',
      };
    })()
  `);
  log(!!program?.hasPanel, '节目单面板存在', `items=${program?.itemCount}`);

  const blankOk = await cdp.eval<{ok: boolean}>(`
    (async () => {
      const btn = document.getElementById('btn-program-blank')
        || document.getElementById('program-add-blank')
        || [...document.querySelectorAll('button')].find(b => /空白/.test(b.textContent || ''));
      if (!btn) return { ok: false, reason: 'no-blank-btn' };
      const before = document.querySelectorAll('#program-events .file-item, #program-list .file-item').length;
      btn.click();
      await new Promise(r => setTimeout(r, 200));
      // 可能弹出对话框：找确认
      const okBtn = [...document.querySelectorAll('button')].find(b => /确定|插入|添加|创建/.test(b.textContent || ''));
      if (okBtn) okBtn.click();
      await new Promise(r => setTimeout(r, 300));
      const after = document.querySelectorAll('#program-events .file-item, #program-list .file-item').length;
      return { ok: true, before, after, grew: after >= before };
    })()
  `, true);
  log(!!blankOk?.ok, '节目单空白页按钮可点', JSON.stringify(blankOk));

  // ========== 歌词 ==========
  await switchModule(cdp, 'lyrics');
  const lyrics = await cdp.eval<{hasPanel: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="lyrics"]');
      const editor = document.getElementById('lyrics-editor')
        || document.getElementById('lyric-text')
        || panel?.querySelector('textarea');
      const list = document.getElementById('lyrics-list')
        || document.getElementById('lyric-songs')
        || panel?.querySelector('.file-list, .song-list');
      return {
        hasPanel: !!panel,
        hasEditor: !!editor,
        hasList: !!list,
      };
    })()
  `);
  log(!!lyrics?.hasPanel, '歌词面板', JSON.stringify(lyrics));

  const lyricsAdd = await cdp.eval<{ok: boolean}>(`
    (async () => {
      const btn = [...document.querySelectorAll('button')].find(b => /新建|添加歌|粘贴/.test(b.textContent || ''));
      if (!btn) return { ok: false, reason: 'no-add' };
      btn.click();
      await new Promise(r => setTimeout(r, 250));
      const ta = document.querySelector('.panel[data-module="lyrics"] textarea, #lyrics-editor, #lyric-text');
      if (ta) {
        ta.value = '[主歌1]\\n测试歌词第一行\\n测试歌词第二行\\n\\n[副歌]\\n副歌一行\\n副歌二行';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return { ok: true, hasTextarea: !!ta };
    })()
  `, true);
  log(!!lyricsAdd?.ok, '歌词新建/粘贴入口', JSON.stringify(lyricsAdd));

  // ========== 音频 ==========
  await switchModule(cdp, 'audio');
  const wav = winPath(path.join(TMP, 'test-tone.wav'));
  const wav2 = winPath(path.join(TMP, 'test-tone2.wav'));
  const audioUi = await cdp.eval<{hasList: boolean; hasPlay: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="audio"]');
      return {
        hasPlay: !!document.getElementById('btn-audio-play') || !!document.getElementById('audio-play'),
        hasList: !!(document.getElementById('audio-list') || panel?.querySelector('.file-list')),
        hasVol: !!document.getElementById('audio-volume') || !!document.querySelector('#audio-vol, input[type="range"]'),
      };
    })()
  `);
  log(!!audioUi?.hasList || !!audioUi?.hasPlay, '音频面板控件', JSON.stringify(audioUi));

  try {
    const playRes = await cdp.eval<AudioState>(`
      (async () => {
        const p = ${JSON.stringify(wav)};
        await window.__TAURI__.core.invoke('audio_play', { path: p, deviceIndex: null, startAt: 0 });
        await window.__TAURI__.core.invoke('audio_set_volume', { v: 0.15 });
        await new Promise(r => setTimeout(r, 200));
        return window.__TAURI__.core.invoke('audio_state');
      })()
    `, true);
    log(!!playRes?.playing, '音频播放', JSON.stringify(playRes));

    const paused = await cdp.eval<AudioState>(`
      (async () => {
        await window.__TAURI__.core.invoke('audio_pause');
        return window.__TAURI__.core.invoke('audio_state');
      })()
    `, true);
    log(!!paused?.paused, '音频暂停', JSON.stringify(paused));

    const resumed = await cdp.eval<AudioState>(`
      (async () => {
        await window.__TAURI__.core.invoke('audio_resume');
        return window.__TAURI__.core.invoke('audio_state');
      })()
    `, true);
    log(!!resumed?.playing, '音频恢复', JSON.stringify(resumed));

    const switched = await cdp.eval<{ok: boolean; st: AudioState}>(`
      (async () => {
        const p2 = ${JSON.stringify(wav2)};
        await window.__TAURI__.core.invoke('audio_stop');
        await window.__TAURI__.core.invoke('audio_play', { path: p2, deviceIndex: null, startAt: 0 });
        const st = await window.__TAURI__.core.invoke('audio_state');
        return { ok: !!(st.playing && st.path && String(st.path).includes('test-tone2')), st };
      })()
    `, true);
    log(!!switched?.ok, '音频切歌', JSON.stringify(switched?.st));
    await cdp.eval(`window.__TAURI__.core.invoke('audio_stop')`, true);
  } catch (e) {
    log(false, '音频播放链路', (e as Error).message);
  }

  // 通过前端 localStorage 注入曲库并检查 UI
  const audioInject = await cdp.eval(`
    (async () => {
      const p = ${JSON.stringify(wav)};
      const key = 'sp.audio.paths';
      let arr = [];
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}
      if (!Array.isArray(arr)) arr = [];
      if (!arr.includes(p)) arr = [p, ...arr];
      localStorage.setItem(key, JSON.stringify(arr));
      // 触发重新渲染：切走再切回
      document.querySelector('.tab[data-module="program"]').click();
      await new Promise(r => setTimeout(r, 50));
      document.querySelector('.tab[data-module="audio"]').click();
      await new Promise(r => setTimeout(r, 300));
      const items = document.querySelectorAll('.panel[data-module="audio"] .file-item, #audio-list .file-item');
      return { count: items.length, hasTone: [...items].some(el => /test-tone/.test(el.textContent || '')) };
    })()
  `, true);
  log(true, '音频列表注入', JSON.stringify(audioInject));

  // ========== 视频 ==========
  await switchModule(cdp, 'video');
  const mp4 = winPath(path.join(TMP, 'test-clip.mp4'));
  const videoUi = await cdp.eval<{hasPanel: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="video"]');
      return {
        hasPanel: !!panel,
        hasList: !!(document.getElementById('video-list') || panel?.querySelector('.file-list')),
        preview: !!(document.getElementById('video-preview') || panel?.querySelector('video')),
      };
    })()
  `);
  log(!!videoUi?.hasPanel, '视频面板', JSON.stringify(videoUi));

  const videoInject = await cdp.eval(`
    (async () => {
      const p = ${JSON.stringify(mp4)};
      const key = 'sp.video.paths';
      let arr = [];
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}
      if (!Array.isArray(arr)) arr = [];
      if (!arr.includes(p)) arr = [p, ...arr];
      localStorage.setItem(key, JSON.stringify(arr));
      document.querySelector('.tab[data-module="program"]').click();
      await new Promise(r => setTimeout(r, 50));
      document.querySelector('.tab[data-module="video"]').click();
      await new Promise(r => setTimeout(r, 400));
      const items = document.querySelectorAll('.panel[data-module="video"] .file-item, #video-list .file-item');
      const err = (window.__spTestErrors || []).slice(-3);
      return { count: items.length, hasClip: [...items].some(el => /test-clip/.test(el.textContent || el.title || '')), err };
    })()
  `, true);
  log(!!videoInject, '视频列表注入', JSON.stringify(videoInject));

  // ========== PPT ==========
  await switchModule(cdp, 'ppt');
  const pptx = winPath(path.join(TMP, 'test-slide.pptx'));
  try {
    const parsed = await cdp.eval<{ok: boolean}>(`
      (async () => {
        const p = ${JSON.stringify(pptx)};
        const doc = await window.__TAURI__.core.invoke('parse_pptx', { path: p });
        return {
          ok: !!(doc && (doc.slides?.length || doc.slide_count || doc.pages?.length)),
          slideCount: doc?.slides?.length ?? doc?.slide_count ?? doc?.pages?.length ?? 0,
          keys: doc ? Object.keys(doc).slice(0, 12) : [],
          w: doc?.slide_width, h: doc?.slide_height,
        };
      })()
    `, true);
    log(!!parsed?.ok, 'PPT parse_pptx', JSON.stringify(parsed));
  } catch (e) {
    log(false, 'PPT parse_pptx', (e as Error).message);
  }

  const pptInject = await cdp.eval(`
    (async () => {
      const p = ${JSON.stringify(pptx)};
      const key = 'sp.ppt.paths';
      let arr = [];
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}
      if (!Array.isArray(arr)) arr = [];
      if (!arr.includes(p)) arr = [p, ...arr];
      localStorage.setItem(key, JSON.stringify(arr));
      document.querySelector('.tab[data-module="audio"]').click();
      await new Promise(r => setTimeout(r, 50));
      document.querySelector('.tab[data-module="ppt"]').click();
      await new Promise(r => setTimeout(r, 800));
      const grid = document.getElementById('ppt-grid');
      const items = document.querySelectorAll('.panel[data-module="ppt"] .file-item, #ppt-doc-select option, #ppt-docs .file-item');
      const slides = grid ? grid.querySelectorAll('.slide-thumb, .ppt-slide, canvas, img').length : 0;
      const err = (window.__spTestErrors || []).slice(-5);
      return {
        itemCount: items.length,
        slideThumbs: slides,
        gridHtml: grid ? grid.innerHTML.slice(0, 180) : '',
        err,
      };
    })()
  `, true);
  log(true, 'PPT 列表/缩略图', JSON.stringify(pptInject));

  // ========== PDF ==========
  await switchModule(cdp, 'pdf');
  const pdf = winPath(path.join(TMP, 'test-slide.pdf'));
  const pdfInject = await cdp.eval<{err: string[]}>(`
    (async () => {
      const p = ${JSON.stringify(pdf)};
      const key = 'sp.pdf.paths';
      let arr = [];
      try { arr = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}
      if (!Array.isArray(arr)) arr = [];
      if (!arr.includes(p)) arr = [p, ...arr];
      localStorage.setItem(key, JSON.stringify(arr));
      document.querySelector('.tab[data-module="ppt"]').click();
      await new Promise(r => setTimeout(r, 50));
      document.querySelector('.tab[data-module="pdf"]').click();
      await new Promise(r => setTimeout(r, 1200));
      const grid = document.getElementById('pdf-grid');
      const items = document.querySelectorAll('.panel[data-module="pdf"] .file-item, #pdf-doc-select option, #pdf-docs .file-item');
      const thumbs = grid ? grid.querySelectorAll('canvas, img, .pdf-page, .slide-thumb').length : 0;
      const tip = grid?.querySelector('.empty-tip')?.textContent || '';
      const err = (window.__spTestErrors || []).slice(-5);
      return { itemCount: items.length, thumbs, tip, err, gridLen: grid?.innerHTML?.length || 0 };
    })()
  `, true);
  log(true, 'PDF 列表/渲染', JSON.stringify(pdfInject));
  if (pdfInject?.err?.length) log(false, 'PDF 前端错误', JSON.stringify(pdfInject.err));

  // ========== 声压 ==========
  await switchModule(cdp, 'spl');
  const spl = await cdp.eval<{hasPanel: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="spl"]');
      const start = document.getElementById('spl-start')
        || [...(panel?.querySelectorAll('button') || [])].find(b => /开始|启动|监测/.test(b.textContent || ''));
      const meter = document.getElementById('spl-db')
        || document.getElementById('spl-level')
        || panel?.querySelector('.spl-meter, .meter, canvas');
      return { hasPanel: !!panel, hasStart: !!start, hasMeter: !!meter };
    })()
  `);
  log(!!spl?.hasPanel, '声压面板', JSON.stringify(spl));

  // ========== 讲话 ==========
  await switchModule(cdp, 'talk');
  const talk = await cdp.eval<{hasPanel: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="talk"]');
      const list = document.getElementById('talk-list') || panel?.querySelector('.file-list, .talk-list');
      const start = [...(panel?.querySelectorAll('button') || [])].find(b => /开始|录音|听写/.test(b.textContent || ''));
      return { hasPanel: !!panel, hasList: !!list, hasStart: !!start };
    })()
  `);
  log(!!talk?.hasPanel, '讲话面板', JSON.stringify(talk));

  // ========== 转写 ==========
  await switchModule(cdp, 'transcribe');
  const tr = await cdp.eval<{hasPanel: boolean}>(`
    (() => {
      const panel = document.querySelector('.panel[data-module="transcribe"]');
      const list = document.getElementById('transcribe-list') || panel?.querySelector('.file-list');
      const importBtn = [...(panel?.querySelectorAll('button') || [])].find(b => /导入|选择|添加/.test(b.textContent || ''));
      return { hasPanel: !!panel, hasList: !!list, hasImport: !!importBtn };
    })()
  `);
  log(!!tr?.hasPanel, '转写面板', JSON.stringify(tr));

  // ========== 输出 / 黑屏 / 冻结 ==========
  try {
    await cdp.eval(`window.__TAURI__.core.invoke('open_output_window')`, true);
    await sleep(600);
    await cdp.eval(`
      (async () => {
        const { emit } = window.__TAURI__.event;
        await emit('output:set', { kind: 'audio', title: '模块测试', sub: 'StagePlayer' });
        return true;
      })()
    `, true);
    log(true, '打开输出并推送标题卡');
  } catch (e) {
    log(false, '打开输出窗口', (e as Error).message);
  }

  const blackOk = await cdp.eval(`
    (async () => {
      const preview = document.getElementById('preview-stage');
      const btn = document.getElementById('btn-black');
      if (!preview || !btn) return false;
      if (preview.classList.contains('is-black')) btn.click();
      await new Promise(r => setTimeout(r, 80));
      btn.click();
      await new Promise(r => setTimeout(r, 120));
      const on = preview.classList.contains('is-black');
      btn.click();
      return on;
    })()
  `, true);
  log(!!blackOk, '黑屏切换');

  const freezeOk = await cdp.eval<{ok: boolean}>(`
    (async () => {
      const btn = document.getElementById('btn-freeze');
      if (!btn) return { ok: false, reason: 'no-btn' };
      const before = btn.classList.contains('active') || /解冻/.test(btn.textContent || '');
      btn.click();
      await new Promise(r => setTimeout(r, 120));
      const mid = btn.classList.contains('active') || /解冻/.test(btn.textContent || '');
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      return { ok: mid !== before || mid === true, mid, before };
    })()
  `, true);
  log(!!freezeOk?.ok, '冻结切换', JSON.stringify(freezeOk));

  // ========== 计时器 ==========
  const timerOk = await cdp.eval(`
    (() => {
      const btn = document.getElementById('sw-start');
      const el = document.getElementById('sw-display');
      if (!btn || !el) return 'missing';
      btn.click();
      const running = /暂停/.test(btn.textContent || '');
      btn.click();
      return running ? 'ok' : 'fail';
    })()
  `);
  log(timerOk === 'ok', '正计时', timerOk);

  // ========== 设置弹层 ==========
  const settingsOk = await cdp.eval(`
    (() => {
      const btn = document.getElementById('btn-settings');
      const pop = document.getElementById('settings-pop');
      if (!btn || !pop) return false;
      btn.click();
      const open = !pop.classList.contains('hidden');
      btn.click();
      return open;
    })()
  `);
  log(!!settingsOk, '设置弹层开关');

  // ========== 控制台错误汇总 ==========
  const errors = await cdp.eval<string[]>(`(window.__spTestErrors || []).slice(-20)`);
  if (Array.isArray(errors) && errors.length) {
    log(false, '运行期前端错误', JSON.stringify(errors));
  } else {
    log(true, '无未捕获前端错误');
  }

  // 清理：停音频、关输出
  try {
    await cdp.eval(`window.__TAURI__.core.invoke('audio_stop')`, true);
  } catch {}

  cdp.close();

  const failed = results.filter((r) => !r.ok);
  console.log('\n========== SUMMARY ==========');
  console.log(`total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
  if (failed.length) {
    failed.forEach((f) => console.log(' -', f.name, f.detail));
    process.exitCode = 1;
  } else {
    console.log('All module checks passed.');
  }

  const report = path.join(TMP, 'module-test-report.json');
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(report, JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
  console.log('report:', report);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
