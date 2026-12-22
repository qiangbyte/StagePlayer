type Kind = 'image' | 'video';
interface PickResult {kind: Kind; path: string}
export interface Media {name: string; path: string; kind: string; size: number; updatedAt: number}
// 歌词背景素材库弹窗：左选素材 / AI 生成，右上角实时投屏预览

import { esc, invoke, toast, pickFiles, IMAGE_EXT, VIDEO_EXT, convertFileSrc, fileName, fileExt } from './util.js';
import { ensureLocalMedia } from './media-vault.js';
import { renderOutput } from './output-core.js';
import { defaultLshowBg } from './lyrics-show-render.js';

/**
 * @param {{
 *   kind?: 'image'|'video',
 *   title?: string,
 *   previewPayload?: object | null,
 *   currentBg?: object | null,
 * }} [opts]
 * @returns {Promise<{ kind: 'image'|'video', path: string } | null>}
 */
export function openMediaBgPicker(opts: {kind?: Kind; title?: string; currentBg?: import('./program-store.js').SongBackground | null; previewPayload?: import('./stage.js').Picture<'lyricshow'> | null} = {}) {
  return new Promise<PickResult | null>((resolve) => {
    let kind: Kind = opts.kind === 'video' ? 'video' : 'image';
    const basePayload = opts.previewPayload && opts.previewPayload.kind === 'lyricshow'
      ? structuredClone(opts.previewPayload)
      : null;
    const baseBg = { ...defaultLshowBg(), ...(opts.currentBg || basePayload?.bg || {}) };

    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.innerHTML = `
      <div class="sp-modal-card media-bg-card">
        <div class="sp-modal-title">${esc(opts.title || '选择背景素材')}</div>
        <div class="media-bg-tabs">
          <button type="button" class="mini-btn ${kind === 'image' ? 'accent' : ''}" data-kind="image">图片库</button>
          <button type="button" class="mini-btn ${kind === 'video' ? 'accent' : ''}" data-kind="video">视频库</button>
          <button type="button" class="mini-btn" data-role="import">导入文件</button>
          <button type="button" class="mini-btn" data-role="reveal" title="打开素材文件夹">打开目录</button>
        </div>
        <div class="media-bg-hint muted" id="media-bg-dir">程序目录 data/image · data/video（与打包资源同布局）</div>
        <div class="media-bg-ai" id="media-bg-ai">
          <input type="text" class="sp-modal-input" id="media-bg-prompt"
            placeholder="AI 生成背景：深蓝星空、柔和金光、抽象水彩…" />
          <button type="button" class="btn primary" data-role="ai-gen">AI 生成</button>
        </div>
        <div class="media-bg-status" id="media-bg-status"></div>
        <div class="media-bg-split">
          <div class="media-bg-left">
            <div class="media-bg-grid" id="media-bg-grid"></div>
          </div>
          <div class="media-bg-right">
            <div class="media-bg-preview-hd">
              <span>投屏预览</span>
              <span class="media-bg-preview-meta muted" id="media-bg-preview-meta">点左侧选素材</span>
            </div>
            <div class="media-bg-preview out-stage" id="media-bg-preview">
              <div class="empty-tip">预览</div>
            </div>
            <div class="media-bg-preview-tip muted">
              <span data-role="info" aria-live="polite"></span>
              <button type="button" class="mini-btn" data-role="original" aria-pressed="false" hidden>查看原图</button>
            </div>
          </div>
        </div>
        <div class="sp-modal-actions">
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn primary" data-role="ok" disabled>选用</button>
        </div>
      </div>`;

    let done = false;
    let busy = false;
    let selected: PickResult | null = null;
    let rootDir = '';
    let listCache: Media[] = [];

    const grid = mask.querySelector<HTMLElement>('#media-bg-grid')!;
    const status = mask.querySelector<HTMLElement>('#media-bg-status')!;
    const dirEl = mask.querySelector<HTMLElement>('#media-bg-dir')!;
    const okBtn = mask.querySelector<HTMLButtonElement>('[data-role="ok"]')!;
    const aiBox = mask.querySelector<HTMLElement>('#media-bg-ai')!;
    const promptEl = mask.querySelector<HTMLTextAreaElement>('#media-bg-prompt')!;
    const previewEl = mask.querySelector<HTMLElement>('#media-bg-preview')!;
    const previewMeta = mask.querySelector<HTMLElement>('#media-bg-preview-meta')!;
    const info = mask.querySelector<HTMLElement>('[data-role="info"]')!;
    const original = mask.querySelector<HTMLButtonElement>('[data-role="original"]')!;
    const showOriginal = (on: boolean) => {
      previewEl.classList.toggle('show-original', on);
      original.setAttribute('aria-pressed', String(on));
      original.textContent = on ? '返回投屏预览' : '查看原图';
    };
    original.onclick = () => showOriginal(!previewEl.classList.contains('show-original'));
    let previewSeq = 0;

    const unloadVideos = (root: HTMLElement) => {
      root?.querySelectorAll('video').forEach((v) => {
        try { v.pause(); v.removeAttribute('src'); v.load(); } catch { /* ignore */ }
      });
    };

    const finish = (val: PickResult | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      // 停掉预览与缩略图里的视频，避免后台继续占用解码器
      unloadVideos(previewEl);
      unloadVideos(grid);
      mask.remove();
      resolve(val);
    };

    const setStatus = (msg: string, isErr = false) => {
      status.textContent = msg || '';
      status.classList.toggle('is-err', !!isErr);
    };

    const paintTabs = () => {
      mask.querySelectorAll<HTMLElement>('[data-kind]').forEach((b) => {
        b.classList.toggle('accent', b.dataset.kind === kind);
      });
      aiBox.classList.toggle('hidden', kind !== 'image');
    };

    const sampleLines = () => {
      const lines = (basePayload?.lines || []).filter(Boolean);
      if (lines.length) return lines.slice(0, 6);
      return ['从天父而来的爱和恩典，', '把我们冰冷的心溶解，'];
    };

    const paintPreview = (pick: PickResult | null) => {
      if (!previewEl) return;
      const seq = ++previewSeq;
      okBtn.disabled = !pick;
      original.hidden = true;
      showOriginal(false);
      info.textContent = '确认效果后点「选用」';
      const bg = { ...baseBg };
      if (pick?.path) {
        bg.mode = pick.kind;
        bg.image = pick.kind === 'image' ? pick.path : (bg.image || '');
        bg.video = pick.kind === 'video' ? pick.path : (bg.video || '');
        previewMeta.textContent = fileName(pick.path);
      } else {
        previewMeta.textContent = '当前背景';
      }
      const lines = sampleLines() as string[];
      const sections = basePayload?.sections?.length
        ? basePayload.sections
        : [{ name: 'V 主歌', type: 'verse', start: 0, end: lines.length }];
      const p: import('./stage.js').Picture<'lyricshow'> = {
        kind: 'lyricshow',
        songId: basePayload?.songId || 'preview',
        title: basePayload?.title || '背景预览',
        lines,
        secOf: basePayload?.secOf || lines.map(() => 0),
        sections,
        active: Math.min(basePayload?.active || 0, Math.max(0, lines.length - 1)),
        preview: -1,
        autoPlay: false,
        step: basePayload?.step || 1,
        view: basePayload?.view || 'page',
        bg,
        style: {
          scale: 0.85,
          font: basePayload?.style?.font || 'fzchs',
          anim: 'none',
          showLabel: basePayload?.style?.showLabel !== false,
          showTitle: !!basePayload?.style?.showTitle,
          letterSpacing: basePayload?.style?.letterSpacing || 0,
          lineHeight: basePayload?.style?.lineHeight || 1.35,
        },
      };
      try {
        // 背景素材弹窗里允许静音播放视频预览，方便直观确认视频背景效果
        renderOutput(previewEl, p, { muted: true, videoPoster: false });
        const img = previewEl.querySelector<HTMLImageElement>('img.lshow-media');
        if (img) {
          const updateInfo = () => {
            if (done || previewSeq !== seq || !previewEl.contains(img)) return;
            const {naturalWidth: w, naturalHeight: h} = img;
            original.hidden = !w;
            info.textContent = w ? w + ' × ' + h + (w < 1920 || h < 1080 ? ' · 铺满 1080p 需放大' : '')
              : '图片无法读取，请重新选择';
            if (pick) okBtn.disabled = !w;
          };
          if (img.complete) updateInfo();
          else {
            info.textContent = '正在读取图片…';
            okBtn.disabled = true;
            img.onload = img.onerror = updateInfo;
          }
        }
      } catch (err) {
        okBtn.disabled = true;
        previewEl.innerHTML = `<div class="empty-tip">预览失败：${esc((err as Error)?.message || err)}</div>`;
      }
    };

    const selectItem = (hit: Media, { scrollIntoView = false } = {}) => {
      if (!hit || done) return;
      selected = { kind, path: hit.path };
      const index = listCache.findIndex(x => x.path === hit.path);
      grid.querySelectorAll<HTMLElement>('.media-bg-item').forEach((el) => {
        const on = Number(el.dataset.i) === index;
        el.classList.toggle('active', on);
        if (on && scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      });
      paintPreview(selected);
    };

    let listSeq = 0;
    const loadList = async ({ preferPath = '' } = {}) => {
      const seq = ++listSeq;
      const reqKind = kind;
      previewSeq++;
      original.hidden = true;
      showOriginal(false);
      unloadVideos(grid);
      grid.replaceChildren();
      listCache = [];
      setStatus('加载中…');
      selected = null;
      okBtn.disabled = true;
      try {
        if (!rootDir) {
          rootDir = await invoke('bg_assets_dir');
        }
        if (seq !== listSeq || done) return;
        dirEl.textContent = `素材目录：${rootDir}\\${reqKind}（把文件放进程序根目录 data\\${reqKind}，或点导入）`;
        const rawFiles = await invoke('list_media_files', { kind: reqKind }) || [];
        if (seq !== listSeq || done) return;
        const allowExt = reqKind === 'video' ? VIDEO_EXT : IMAGE_EXT;
        const baseOf = (n: string) => String(n || '').replace(/\.[^.]+$/, '').toLowerCase();
        // data/video 中若存在同名 .jpg/.png/.webp 伴随封面图，用作视频缩略图（不作为独立黑块项显示）
        const posterMap = new Map<string,string>();
        if (reqKind === 'video') {
          for (const f of rawFiles) {
            if (IMAGE_EXT.includes(fileExt(f.name || f.path))) {
              posterMap.set(baseOf(f.name || fileName(f.path)), f.path);
            }
          }
        }
        listCache = rawFiles.filter((f) => allowExt.includes(fileExt(f.name || f.path)));
        if (!listCache.length) {
          grid.innerHTML = `<div class="empty-tip">data\\${reqKind} 里还没有文件。可把素材拷进该目录，或点「导入文件」${reqKind === 'image' ? '，也可用 AI 生成' : ''}</div>`;
          setStatus('');
          paintPreview(null);
          return;
        }
        grid.innerHTML = listCache.map((it, i) => {
          const src = convertFileSrc(it.path);
          if (reqKind === 'video') {
            const posterPath = posterMap.get(baseOf(it.name || fileName(it.path)));
            if (posterPath) {
              return `<button type="button" class="media-bg-item" data-i="${i}" title="${esc(it.name)}">
                <img class="media-bg-thumb" src="${esc(convertFileSrc(posterPath))}" alt="" loading="lazy" />
                <span class="media-bg-name">${esc(it.name)}</span>
              </button>`;
            }
            return `<button type="button" class="media-bg-item" data-i="${i}" title="${esc(it.name)}">
              <video class="media-bg-thumb" src="${esc(src)}" muted preload="metadata"></video>
              <span class="media-bg-name">${esc(it.name)}</span>
            </button>`;
          }
          return `<button type="button" class="media-bg-item" data-i="${i}" title="${esc(it.name)}">
            <img class="media-bg-thumb" src="${esc(src)}" alt="" loading="lazy" />
            <span class="media-bg-name">${esc(it.name)}</span>
          </button>`;
        }).join('');
        grid.querySelectorAll<HTMLElement>('.media-bg-item').forEach((btn) => {
          btn.addEventListener('click', () => {
            if (busy || seq !== listSeq) return;
            const hit = listCache[Number(btn.dataset.i)];
            if (hit) selectItem(hit);
          });
          btn.addEventListener('dblclick', () => {
            if (busy || seq !== listSeq || okBtn.disabled) return;
            const hit = listCache[Number(btn.dataset.i)];
            if (hit) finish({ kind: reqKind, path: hit.path });
          });
        });
        setStatus(`共 ${listCache.length} 个`);
        const prefer = preferPath
          || (reqKind === 'image' ? baseBg.image : baseBg.video)
          || '';
        const hit = prefer ? listCache.find((x) => x.path === prefer) : listCache[0];
        if (hit) selectItem(hit, { scrollIntoView: !!preferPath });
        else paintPreview(null);
      } catch (err) {
        if (seq !== listSeq || done) return;
        grid.innerHTML = '';
        listCache = [];
        setStatus(String((err as Error)?.message || err || '加载失败'), true);
        paintPreview(null);
      }
    };

    mask.querySelectorAll<HTMLElement>('[data-kind]').forEach((b) => {
      b.addEventListener('click', () => {
        if (busy) return;
        kind = b.dataset.kind === 'video' ? 'video' : 'image';
        paintTabs();
        loadList();
      });
    });

    mask.querySelector<HTMLElement>('[data-role="import"]')!.addEventListener('click', async () => {
      if (busy) return;
      const files = await pickFiles(
        [{ name: kind === 'video' ? '视频' : '图片', extensions: kind === 'video' ? VIDEO_EXT : IMAGE_EXT }],
        kind === 'video' ? '导入背景视频' : '导入背景图片',
      );
      if (!files?.length) return;
      busy = true;
      okBtn.disabled = true;
      setStatus(`正在导入 ${files.length} 个…`);
      try {
        let last = '';
        for (const f of files) last = await ensureLocalMedia(f, kind);
        toast(`已导入 ${files.length} 个到素材库`);
        await loadList({ preferPath: last });
      } catch (err) {
        setStatus(String((err as Error)?.message || err), true);
        paintPreview(selected);
      } finally {
        busy = false;
      }
    });

    mask.querySelector<HTMLElement>('[data-role="reveal"]')!.addEventListener('click', async () => {
      try {
        const dir = rootDir || await invoke('bg_assets_dir');
        toast(`请打开：${dir}\\${kind}`);
        setStatus(`目录：${dir}\\${kind}`);
      } catch (err) {
        setStatus(String((err as Error)?.message || err), true);
      }
    });

    mask.querySelector<HTMLElement>('[data-role="ai-gen"]')!.addEventListener('click', async () => {
      if (busy) return;
      const prompt = String(promptEl.value || '').trim();
      if (!prompt) {
        setStatus('先写一句背景描述', true);
        promptEl.focus();
        return;
      }
      busy = true;
      okBtn.disabled = true;
      setStatus('AI 正在生成背景（约 20～60 秒）…');
      previewSeq++;
      original.hidden = true;
      info.textContent = '';
      previewMeta.textContent = 'AI 生成中…';
      previewEl.innerHTML = '<div class="empty-tip">AI 生成中，完成后会显示在这里</div>';
      try {
        const res = await invoke('ai_generate_bg_image', { prompt });
        kind = 'image';
        paintTabs();
        await loadList({ preferPath: res.path });
        if (selected?.path !== res.path) {
          selected = { kind: 'image', path: res.path };
          paintPreview(selected);
        }
        setStatus(`已生成：${fileName(res.path)}，右侧可预览效果，点「选用」应用`);
        toast('背景已生成，请看右上角预览');
      } catch (err) {
        setStatus(String((err as Error)?.message || err || '生成失败'), true);
        paintPreview(selected);
      } finally {
        busy = false;
      }
    });

    okBtn.addEventListener('click', () => {
      if (!busy && selected) finish(selected);
    });
    mask.querySelector<HTMLElement>('[data-role="cancel"]')!.addEventListener('click', () => {
      if (busy) return;
      finish(null);
    });
    mask.addEventListener('click', (e) => {
      if (e.target === mask && !busy) finish(null);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(null);
      }
    };
    document.addEventListener('keydown', onKey, true);

    document.body.appendChild(mask);
    paintTabs();
    paintPreview(null);
    loadList();
  });
}
