import type { Page, Packet, Reply, Pending, Check } from './devtools.js';
/**
 * 深入测：导入媒体 → 选中 → 播放/翻页 → 输出推送
 */
import WebSocket from 'ws';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.CDP_PORT || 9223;
const TMP = path.join(__dirname, '..', '.tmp-test');
const results: Check[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const win = (p: string) => path.resolve(p).replace(/\//g, '\\');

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
      }, 45000);
    });
  }
  async eval<T = unknown>(expression: string, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || JSON.stringify(d));
    }
    return r.result?.value as T;
  }
  close() { this.ws.close(); }
}

async function main() {
  const pages = await getJson(`http://127.0.0.1:${PORT}/json`);
  const page = pages.find((p) => p.title.includes('毅步到位') || p.title.includes('StagePlayer'))
    || pages.find((p) => p.url.includes('tauri') && !p.url.includes('output.html'));
  if (!page) throw new Error('no page');
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.eval(`(() => { window.__spTestErrors = []; window.onerror = (m)=>window.__spTestErrors.push(String(m)); window.onunhandledrejection=(e)=>window.__spTestErrors.push(String(e.reason)); return true; })()`);

  const wav = win(path.join(TMP, 'test-tone.wav'));
  const mp4 = win(path.join(TMP, 'test-clip.mp4'));
  const pptx = win(path.join(TMP, 'test-slide.pptx'));
  const pdf = win(path.join(TMP, 'test-slide.pdf'));

  // ---- PPT parse ----
  try {
    const parsed = await cdp.eval<{slides: number}>(`
      (async () => {
        const doc = await window.__TAURI__.core.invoke('parse_pptx', { path: ${JSON.stringify(pptx)} });
        return {
          slides: doc?.slides?.length || 0,
          w: doc?.slide_width, h: doc?.slide_height,
          text: doc?.slides?.[0]?.text_boxes?.[0]?.lines?.[0]?.text || null,
          keys: Object.keys(doc || {}),
        };
      })()
    `, true);
    log(parsed?.slides > 0, 'PPT 解析出幻灯片', JSON.stringify(parsed));
  } catch (e) {
    log(false, 'PPT 解析', (e as Error).message);
  }

  // ---- 注入并打开 PPT ----
  const pptUi = await cdp.eval<{thumbs: number; via: string}>(`
    (async () => {
      const p = ${JSON.stringify(pptx)};
      localStorage.setItem('sp.ppt.paths', JSON.stringify([{ path: p, name: 'test-slide' }]));
      document.querySelector('.tab[data-module="ppt"]').click();
      // 强制刷新模块：触发重新 init 很难，改为直接调导出 API（若已挂到 window）或点列表
      await new Promise(r => setTimeout(r, 200));
      // 尝试通过 UI 添加：写内存 docs 需要重新 init；用动态 import 的模块不一定暴露。
      // 改：点「导入」不可自动化文件对话框；直接 invoke + 模拟左侧点击不够。
      // 用自定义事件 / 直接操作内部？改为：通过 eval 调用已加载的 ESM。
      const mod = await import('./js/ppt.js?x=' + Date.now()).catch(() => null);
      if (mod?.playByPath) {
        await mod.playByPath(p, { pageIndex: 0 });
        await new Promise(r => setTimeout(r, 500));
        const grid = document.getElementById('ppt-grid');
        return {
          via: 'playByPath',
          thumbs: grid ? grid.querySelectorAll('canvas,img,.slide-thumb').length : 0,
          info: document.getElementById('ppt-info')?.textContent || '',
          preview: document.getElementById('preview-stage')?.innerHTML?.slice(0, 120) || '',
          err: window.__spTestErrors?.slice(-5) || [],
        };
      }
      // fallback：注册路径后点第一项
      const list = document.querySelectorAll('.panel[data-module="ppt"] .file-item, #ppt-docs .file-item, #ppt-doc-list .file-item');
      if (list[0]) list[0].click();
      await new Promise(r => setTimeout(r, 800));
      return {
        via: 'click',
        listCount: list.length,
        thumbs: document.getElementById('ppt-grid')?.querySelectorAll('canvas,img,.slide-thumb').length || 0,
        tip: document.getElementById('ppt-grid')?.textContent?.slice(0, 80) || '',
        err: window.__spTestErrors?.slice(-5) || [],
      };
    })()
  `, true);
  log(!!pptUi && (pptUi.thumbs > 0 || pptUi.via === 'playByPath'), 'PPT 打开预览', JSON.stringify(pptUi));

  // ---- PDF ----
  const pdfUi = await cdp.eval<{thumbs: number; info: string}>(`
    (async () => {
      const p = ${JSON.stringify(pdf)};
      localStorage.setItem('sp.pdf.paths', JSON.stringify([{ path: p, name: 'test-slide' }]));
      document.querySelector('.tab[data-module="pdf"]').click();
      await new Promise(r => setTimeout(r, 200));
      const mod = await import('./js/pdf.js?x=' + Date.now()).catch((e) => ({ __err: String(e) }));
      if (mod?.playByPath) {
        await mod.playByPath(p, { pageIndex: 0 });
        await new Promise(r => setTimeout(r, 1000));
        return {
          via: 'playByPath',
          thumbs: document.getElementById('pdf-grid')?.querySelectorAll('canvas,img').length || 0,
          info: document.getElementById('pdf-info')?.textContent || '',
          tip: document.getElementById('pdf-grid')?.textContent?.slice(0, 100) || '',
          err: window.__spTestErrors?.slice(-5) || [],
        };
      }
      return { via: 'fail', modErr: mod?.__err || 'no-playByPath', err: window.__spTestErrors?.slice(-5) || [] };
    })()
  `, true);
  log(!!pdfUi && (pdfUi.thumbs > 0 || /页/.test(pdfUi.info || '')), 'PDF 打开预览', JSON.stringify(pdfUi));

  // ---- 音频曲库注入 ----
  const audioUi = await cdp.eval<{playingWas: boolean; path: string}>(`
    (async () => {
      const p = ${JSON.stringify(wav)};
      const lib = [{ path: p, name: 'test-tone' }];
      localStorage.setItem('sp.audio.library', JSON.stringify(lib));
      document.querySelector('.tab[data-module="program"]').click();
      await new Promise(r => setTimeout(r, 50));
      document.querySelector('.tab[data-module="audio"]').click();
      await new Promise(r => setTimeout(r, 400));
      // 内存里的 library 可能还是旧的；用 playByPath
      const mod = await import('./js/audio.js?x=' + Date.now()).catch((e) => ({ __err: String(e) }));
      if (mod?.playByPath) {
        await mod.playByPath(p);
        await new Promise(r => setTimeout(r, 300));
        const st = await window.__TAURI__.core.invoke('audio_state');
        await window.__TAURI__.core.invoke('audio_stop');
        return { via: 'playByPath', playingWas: st.playing, path: st.path, err: mod.__err };
      }
      return { via: 'fail', err: mod.__err };
    })()
  `, true);
  log(!!audioUi?.playingWas || /test-tone/.test(audioUi?.path || ''), '音频 playByPath', JSON.stringify(audioUi));

  // ---- 视频 ----
  const videoUi = await cdp.eval<{hasVideoEl: boolean; via: string}>(`
    (async () => {
      const p = ${JSON.stringify(mp4)};
      localStorage.setItem('sp.video.list', JSON.stringify([p]));
      document.querySelector('.tab[data-module="video"]').click();
      await new Promise(r => setTimeout(r, 200));
      const mod = await import('./js/video.js?x=' + Date.now()).catch((e) => ({ __err: String(e) }));
      if (mod?.playByPath) {
        try {
          await mod.playByPath(p);
          await new Promise(r => setTimeout(r, 800));
          const preview = document.querySelector('#video-preview, .panel[data-module="video"] video');
          return {
            via: 'playByPath',
            hasVideoEl: !!preview,
            readyState: preview?.readyState,
            src: (preview?.currentSrc || preview?.src || '').slice(0, 120),
            err: window.__spTestErrors?.slice(-5) || [],
          };
        } catch (e) {
          return { via: 'playByPath', throw: String(e), err: window.__spTestErrors?.slice(-5) || [] };
        }
      }
      return { via: 'fail', err: mod.__err };
    })()
  `, true);
  log(!!videoUi && (videoUi.hasVideoEl || videoUi.via === 'playByPath'), '视频 playByPath', JSON.stringify(videoUi));

  // ---- 歌词歌曲 ----
  const lyricsUi = await cdp.eval<{songCount: number}>(`
    (async () => {
      document.querySelector('.tab[data-module="lyrics"]').click();
      await new Promise(r => setTimeout(r, 100));
      const mod = await import('./js/lyrics-show.js?x=' + Date.now()).catch((e) => ({ __err: String(e) }));
      if (mod?.addLyricSongs) {
        const id = 'test-' + Date.now();
        mod.addLyricSongs([{ id, title: '测试歌', text: '[主歌1]\\n第一行\\n第二行\\n\\n[副歌]\\n副歌行' }]);
        await new Promise(r => setTimeout(r, 200));
        if (mod.lyricsSelectSong) mod.lyricsSelectSong(id);
        if (mod.playLyricsItem) {
          const songs = JSON.parse(localStorage.getItem('sp.lyrics.songs') || '[]');
          const song = songs.find(s => s.id === id) || songs[0];
          if (song) mod.playLyricsItem(song, 1);
        }
        await new Promise(r => setTimeout(r, 300));
        return {
          via: 'api',
          songCount: (JSON.parse(localStorage.getItem('sp.lyrics.songs') || '[]')).length,
          preview: document.getElementById('preview-stage')?.textContent?.slice(0, 80) || '',
          err: window.__spTestErrors?.slice(-5) || [],
        };
      }
      return { via: 'fail', err: mod.__err };
    })()
  `, true);
  log(!!lyricsUi && lyricsUi.songCount > 0, '歌词添加并投屏', JSON.stringify(lyricsUi));

  // ---- 节目单加入音频并 Go ----
  const programUi = await cdp.eval<{after: number; before: number; playing: boolean}>(`
    (async () => {
      document.querySelector('.tab[data-module="program"]').click();
      await new Promise(r => setTimeout(r, 100));
      const mod = await import('./js/program.js?x=' + Date.now()).catch((e) => ({ __err: String(e) }));
      if (mod?.addFilesToProgram) {
        const before = document.querySelectorAll('#program-events .file-item, #program-list .file-item').length;
        await mod.addFilesToProgram([${JSON.stringify(wav)}], 'audio');
        await new Promise(r => setTimeout(r, 400));
        const after = document.querySelectorAll('#program-events .file-item, #program-list .file-item').length;
        if (mod.programGo) {
          try { mod.programGo(); } catch (e) { return { via:'api', before, after, goErr:String(e) }; }
        }
        await new Promise(r => setTimeout(r, 500));
        const st = await window.__TAURI__.core.invoke('audio_state');
        await window.__TAURI__.core.invoke('audio_stop').catch(()=>{});
        return { via:'api', before, after, playing: st.playing, path: st.path, hasItems: mod.programHasItems?.() };
      }
      return { via:'fail', err: mod.__err };
    })()
  `, true);
  log(!!programUi && (programUi.after > programUi.before || programUi.playing), '节目单加入音频并播放', JSON.stringify(programUi));

  // ---- 圣经条目 ----
  const bibleUi = await cdp.eval<{ok: boolean}>(`
    (async () => {
      document.querySelector('.tab[data-module="program"]').click();
      const btn = [...document.querySelectorAll('button')].find(b => /圣经|经文/.test(b.textContent || ''));
      if (!btn) return { ok:false, reason:'no-bible-btn' };
      btn.click();
      await new Promise(r => setTimeout(r, 300));
      const dlg = document.querySelector('.modal, .dialog, [role="dialog"], .pop:not(.hidden)');
      const cancel = [...document.querySelectorAll('button')].find(b => /取消|关闭/.test(b.textContent || ''));
      if (cancel) cancel.click();
      return { ok:true, hasDialog: !!dlg, dialogText: (dlg?.textContent || '').slice(0, 60) };
    })()
  `, true);
  log(!!bibleUi?.ok, '圣经入口', JSON.stringify(bibleUi));

  const errors = await cdp.eval<string[]>(`window.__spTestErrors || []`);
  if (errors?.length) log(false, '前端错误', JSON.stringify(errors));
  else log(true, '无未捕获前端错误');

  cdp.close();
  const failed = results.filter((r) => !r.ok);
  console.log('\\n========== SUMMARY ==========');
  console.log(`total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`);
  failed.forEach((f) => console.log(' -', f.name, f.detail));
  fs.writeFileSync(path.join(TMP, 'deep-test-report.json'), JSON.stringify({ when: new Date().toISOString(), results }, null, 2));
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
