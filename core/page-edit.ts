import type {ProgramItem} from './program-store.js';
import type {PageOverride} from './page-overrides.js';
import type {Slide} from './render.js';

type ItemKind = 'blank' | 'lyrics' | 'bible';
type Saved = {item: ProgramItem; kind: ItemKind} | {key: string; cleared: boolean} | {key: string; override: ReturnType<typeof setOverride>};
interface EditorOptions {
  kind?: ProgramItem['type']; item?: ProgramItem; path?: string; page?: number; title?: string;
  loadText?: string | (() => Promise<string> | string);
  onSaved?(result: Saved): void;
}
type Style = Pick<PageOverride, 'align' | 'bgStyle' | 'fontScale' | 'color'>;
type ModalResult = Saved | {ok: true} | {cleared: true} | null;
interface TextOptions {
  title: string; hint: string; value: string; initialStyle?: Style;
  placeholder: string; clearLabel: string; canClear: boolean;
  onClear(): Promise<boolean>;
  onSave(text: string, style: Style): Saved;
}
interface Field {
  key: string; label: string; value: string; multiline?: boolean; rows?: number;
  options?: (string | {value: string; label: string})[];
}
type Values = Record<string, string>;

// 单页内容编辑：PPT/PDF 叠字覆盖；圣经/空白/歌词改节目条目字段

import { esc, toast, fileName } from './util.js';
import {
  mediaPageKey, getOverride, setOverride, clearOverride,
  slideToPageText, applySlideOverride, overlayFromOverride, mountTextOverlay,
} from './page-overrides.js';
import { uiConfirm } from './ui-dialog.js';

let activeCloser: ((value: null) => void) | null = null;

/**
 * @param {{
 *   kind: 'ppt'|'pdf'|'bible'|'blank'|'lyrics',
 *   path?: string,
 *   page?: number,
 *   item?: object,
 *   title?: string,
 *   loadText?: () => Promise<string>|string,
 *   onSaved?: (result: object) => void,
 * }} opts
 */
export async function openPageEditor(opts: EditorOptions = {}) {
  const kind = opts.kind || 'ppt';
  const item = opts.item || null;
  const path = opts.path || item?.path || '';
  const page = Number.isFinite(+opts.page!) ? +opts.page!
    : Number.isFinite(+item?.page!) ? +item!.page! : 0;

  if (kind === 'bible' || kind === 'blank' || kind === 'lyrics') {
    if (!item) {
      toast('没有可编辑的条目');
      return null;
    }
    return openItemEditor(kind, item, opts);
  }

  if (!path) {
    toast('没有可编辑的页面');
    return null;
  }

  const key = mediaPageKey(path, page);
  if(kind==='pdf'){
    const {editPdfLetters}=await import('./pdf-correction-editor.js');
    const result=await editPdfLetters(path,page);
    if(result==='saved'){
      const saved={key,override:getOverride(key)};
      opts.onSaved?.(saved);
      toast('已保存本页显示修改，原 PDF 未改动');
      return saved;
    }
    if(result!=='overlay')return null;
  }
  const existing = getOverride(key);
  let initial = existing?.pageText != null ? String(existing.pageText) : '';
  if (!initial && typeof opts.loadText === 'function') {
    try {
      initial = String(await opts.loadText() || '');
    } catch {
      initial = '';
    }
  } else if (!initial && opts.loadText != null && typeof opts.loadText !== 'function') {
    initial = String(opts.loadText || '');
  }

  const pageLabel = `${fileName(path) || '文档'} · 第 ${page + 1} 页`;
  const title = opts.title || `编辑本页 · ${kind.toUpperCase()}`;

  return openTextModal({
    title,
    hint: `修改后只影响本软件内显示，不会改磁盘上的原文件。\n${pageLabel}`,
    value: initial,
    initialStyle: {
      fontScale: Number.isFinite(+existing?.fontScale!) ? +existing!.fontScale! : 1.0,
      align: existing?.align || 'center',
      color: existing?.color || '#ffffff',
      bgStyle: existing?.bgStyle || (existing?.cover === false ? 'none' : 'dim'),
    },
    placeholder: '在此输入本页要显示的文字（可多行）…',
    clearLabel: '清除修改',
    canClear: !!(existing?.pageText != null),
    onClear: async () => {
      const ok = await uiConfirm('清除本页的文字修改？将恢复显示原稿画面。', {
        title: '清除修改',
        okText: '清除',
        danger: true,
      });
      if (!ok) return false;
      clearOverride(key);
      toast('已清除本页修改');
      opts.onSaved?.({ key, cleared: true });
      return true;
    },
    onSave: (text, style = {}) => {
      const trimmed = String(text ?? '');
      if (!trimmed.trim()) {
        clearOverride(key);
        toast('已清除本页修改（正文为空）');
        opts.onSaved?.({ key, cleared: true });
        return { key, cleared: true };
      }
      const bgStyle = style.bgStyle || 'dim';
      const ov = setOverride(key, {
        pageText: trimmed, pdfCorrections:undefined,
        cover: bgStyle !== 'none',
        bgStyle,
        fontScale: Number.isFinite(+style.fontScale!) ? +style.fontScale! : 1.0,
        align: style.align || 'center',
        color: style.color || '#ffffff',
        source: kind,
      });
      toast('本页文字已保存');
      opts.onSaved?.({ key, override: ov });
      return { key, override: ov };
    },
  });
}

async function openItemEditor(kind: ItemKind, item: ProgramItem, opts: EditorOptions) {
  if (kind === 'bible') {
    const { BIBLE_THEME_LIST, DEFAULT_BIBLE_THEME, resolveBibleTheme } = await import('./bible-page.js');
    const curTheme = item.theme || DEFAULT_BIBLE_THEME;
    const result = await openFieldsModal({
      title: opts.title || '编辑经文页',
      hint: '可改正文，也可单独换本页主题（不改圣经库原文）。',
      fields: [
        { key: 'refFull', label: '引用标题', value: item.refFull || item.ref || '' },
        {
          key: 'theme',
          label: '投屏主题',
          value: curTheme,
          options: BIBLE_THEME_LIST.map((t) => ({ value: t.id, label: t.label })),
        },
        { key: 'body', label: '经文正文', value: item.body || '', multiline: true, rows: 10 },
      ],
    });
    if (!result) return null;
    if (result.cleared) return result;
    item.refFull = result.refFull.trim();
    if (result.refFull.trim()) item.ref = result.refFull.trim();
    item.body = result.body;
    const th = resolveBibleTheme(result.theme || DEFAULT_BIBLE_THEME);
    item.theme = th.id;
    item.accent = th.accent;
    if (item.name && item.ref) {
      const m = String(item.name).match(/\((\d+\/\d+)\)$/);
      item.name = m ? `${item.ref} (${m[1]})` : item.ref;
    }
    opts.onSaved?.({ item, kind });
    toast('经文已更新');
    return { item, kind };
  }

  if (kind === 'blank') {
    const isLyric = item.blankKind === 'lyric';
    const fields: Field[] = [
      { key: 'title', label: '标题 / 歌名', value: item.title || '' },
      { key: 'subtitle', label: '副标题', value: item.subtitle || '' },
    ];
    if (isLyric) {
      fields.push({ key: 'body', label: '歌词正文', value: item.body || '', multiline: true, rows: 10 });
    }
    const result = await openFieldsModal({
      title: opts.title || (isLyric ? '编辑歌词页' : '编辑歌名片'),
      hint: '修改后立即用于本条节目输出。',
      fields,
    });
    if (!result) return null;
    item.title = result.title.trim();
    item.subtitle = (result.subtitle || '').trim();
    if (isLyric) item.body = result.body || '';
    const { blankDisplayName } = await import('./blank-page.js');
    item.name = blankDisplayName(item);
    opts.onSaved?.({ item, kind });
    toast('空白页已更新');
    return { item, kind };
  }

  // lyrics
  const result = await openFieldsModal({
    title: opts.title || '编辑歌词条目',
    hint: '此处改的是节目单里的歌词快照；完整编辑请到「歌词」模块。',
    fields: [
      { key: 'name', label: '显示名', value: item.name || '' },
      { key: 'text', label: '歌词正文', value: item.text || '', multiline: true, rows: 12 },
    ],
  });
  if (!result) return null;
  item.name = result.name.trim() || item.name;
  item.text = result.text;
  item.customText = true;
  opts.onSaved?.({ item, kind });
  toast('歌词条目已更新');
  return { item, kind };
}

function openTextModal({ title, hint, value, initialStyle = {}, placeholder, clearLabel, canClear, onClear, onSave }: TextOptions) {
  if (activeCloser) activeCloser(null);

  return new Promise<ModalResult>((resolve) => {
    const style: Required<Style> = {
      fontScale: Number.isFinite(+initialStyle.fontScale!) ? +initialStyle.fontScale! : 1.0,
      align: initialStyle.align || 'center',
      color: initialStyle.color || '#ffffff',
      bgStyle: initialStyle.bgStyle || 'dim',
    };
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask page-edit-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.innerHTML = `
      <div class="sp-modal-card page-edit-card">
        <div class="sp-modal-title">${esc(title)}</div>
        <div class="sp-modal-msg page-edit-hint">${esc(hint || '').replace(/\n/g, '<br>')}</div>
        <div class="page-edit-stylebar">
          <label class="page-edit-ctrl" title="拖动调节大屏字号（自动适配基础上放大或缩小）">
            <span>字号</span>
            <input type="range" id="pe-scale" min="0.6" max="2.0" step="0.05" value="${style.fontScale}" />
            <span id="pe-scale-val" class="mono">${Math.round(style.fontScale * 100)}%</span>
          </label>
          <div class="page-edit-seg" role="group" aria-label="对齐">
            <button type="button" class="mini-btn ${style.align === 'left' ? 'accent' : ''}" data-align="left">左</button>
            <button type="button" class="mini-btn ${style.align === 'center' ? 'accent' : ''}" data-align="center">中</button>
            <button type="button" class="mini-btn ${style.align === 'right' ? 'accent' : ''}" data-align="right">右</button>
          </div>
          <div class="page-edit-seg" role="group" aria-label="底色">
            <button type="button" class="mini-btn ${style.bgStyle === 'dim' ? 'accent' : ''}" data-bg="dim" title="半透明暗底覆盖原字">暗底</button>
            <button type="button" class="mini-btn ${style.bgStyle === 'solid' ? 'accent' : ''}" data-bg="solid" title="全屏纯黑底，彻底替换画面">黑屏底</button>
            <button type="button" class="mini-btn ${style.bgStyle === 'none' ? 'accent' : ''}" data-bg="none" title="无背景框，仅叠文字">无底</button>
          </div>
          <div class="page-edit-colors" role="group" aria-label="字色">
            <button type="button" class="pe-swatch ${style.color === '#ffffff' ? 'active' : ''}" data-color="#ffffff" style="background:#ffffff" title="纯白"></button>
            <button type="button" class="pe-swatch ${style.color === '#ffe6a3' ? 'active' : ''}" data-color="#ffe6a3" style="background:#ffe6a3" title="暖金"></button>
            <button type="button" class="pe-swatch ${style.color === '#b8dcff' ? 'active' : ''}" data-color="#b8dcff" style="background:#b8dcff" title="冰蓝"></button>
            <button type="button" class="pe-swatch ${style.color === '#141418' ? 'active' : ''}" data-color="#141418" style="background:#141418" title="墨黑（浅底用）"></button>
          </div>
        </div>
        <div class="page-edit-layout">
          <textarea class="page-edit-ta" id="page-edit-ta" placeholder="${esc(placeholder || '')}">${esc(value || '')}</textarea>
          <div class="page-edit-preview-wrap">
            <div class="page-edit-preview-hd">大屏 16:9 实时预览</div>
            <div class="page-edit-preview-stage" id="pe-preview"></div>
          </div>
        </div>
        <div class="sp-modal-actions page-edit-actions">
          ${canClear ? `<button type="button" class="btn danger" data-role="clear">${esc(clearLabel || '清除修改')}</button>` : ''}
          <span class="grow"></span>
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn primary" data-role="ok">保存 <kbd>Ctrl+↵</kbd></button>
        </div>
      </div>`;

    let done = false;
    const finish = (val: ModalResult) => {
      if (done) return;
      done = true;
      activeCloser = null;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };
    activeCloser = finish;

    const ta = mask.querySelector<HTMLTextAreaElement>('#page-edit-ta');
    const previewStage = mask.querySelector<HTMLElement>('#pe-preview');
    const scaleInp = mask.querySelector<HTMLInputElement>('#pe-scale');
    const scaleVal = mask.querySelector('#pe-scale-val');

    const paintPreview = () => {
      if (!previewStage) return;
      const txt = ta?.value || '';
      if (!txt.trim()) {
        previewStage.innerHTML = '<div class="empty-tip" style="margin:auto;font-size:12px">输入文字后实时预览大屏效果</div>';
        return;
      }
      previewStage.innerHTML = '';
      const ov = overlayFromOverride({ pageText: txt, ...style });
      if (ov) mountTextOverlay(previewStage, ov);
    };

    scaleInp?.addEventListener('input', () => {
      style.fontScale = +scaleInp.value || 1.0;
      if (scaleVal) scaleVal.textContent = `${Math.round(style.fontScale * 100)}%`;
      paintPreview();
    });
    mask.querySelectorAll<HTMLElement>('[data-align]').forEach((b) => {
      b.addEventListener('click', () => {
        style.align = b.dataset.align as Required<Style>['align'];
        mask.querySelectorAll<HTMLElement>('[data-align]').forEach((x) => x.classList.toggle('accent', x === b));
        paintPreview();
      });
    });
    mask.querySelectorAll<HTMLElement>('[data-bg]').forEach((b) => {
      b.addEventListener('click', () => {
        style.bgStyle = b.dataset.bg as Required<Style>['bgStyle'];
        mask.querySelectorAll<HTMLElement>('[data-bg]').forEach((x) => x.classList.toggle('accent', x === b));
        paintPreview();
      });
    });
    mask.querySelectorAll<HTMLElement>('[data-color]').forEach((b) => {
      b.addEventListener('click', () => {
        style.color = b.dataset.color!;
        mask.querySelectorAll<HTMLElement>('[data-color]').forEach((x) => x.classList.toggle('active', x === b));
        paintPreview();
      });
    });
    ta?.addEventListener('input', paintPreview);

    mask.querySelector('[data-role="ok"]')?.addEventListener('click', () => {
      const result = onSave?.(ta?.value ?? '', { ...style });
      finish(result ?? { ok: true });
    });
    mask.querySelector('[data-role="cancel"]')?.addEventListener('click', () => finish(null));
    mask.querySelector('[data-role="clear"]')?.addEventListener('click', async () => {
      const ok = await onClear?.();
      if (ok) finish({ cleared: true });
    });
    mask.addEventListener('click', (e) => {
      if (e.target === mask) finish(null);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(null);
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const result = onSave?.(ta?.value ?? '', { ...style });
        finish(result ?? { ok: true });
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    paintPreview();
    requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(ta.value.length, ta.value.length);
    });
  });
}

function openFieldsModal({ title, hint, fields }: {title: string; hint: string; fields: Field[]}) {
  if (activeCloser) activeCloser(null);

  return new Promise<Values | null>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask page-edit-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');

    const fieldsHtml = fields.map((f) => {
      if (f.multiline) {
        return `<label class="page-edit-field">
          <span>${esc(f.label)}</span>
          <textarea class="page-edit-ta" data-key="${esc(f.key)}" rows="${f.rows || 8}">${esc(f.value || '')}</textarea>
        </label>`;
      }
      if (Array.isArray(f.options) && f.options.length) {
        const optsHtml = f.options.map((o) => {
          const val = typeof o === 'string' ? o : o.value;
          const lab = typeof o === 'string' ? o : (o.label || o.value);
          const sel = String(val) === String(f.value || '') ? ' selected' : '';
          return `<option value="${esc(val)}"${sel}>${esc(lab)}</option>`;
        }).join('');
        return `<label class="page-edit-field">
          <span>${esc(f.label)}</span>
          <select class="sp-modal-input" data-key="${esc(f.key)}">${optsHtml}</select>
        </label>`;
      }
      return `<label class="page-edit-field">
        <span>${esc(f.label)}</span>
        <input type="text" class="sp-modal-input" data-key="${esc(f.key)}" value="${esc(f.value || '')}" />
      </label>`;
    }).join('');

    mask.innerHTML = `
      <div class="sp-modal-card page-edit-card">
        <div class="sp-modal-title">${esc(title)}</div>
        <div class="sp-modal-msg page-edit-hint">${esc(hint || '')}</div>
        <div class="page-edit-fields">${fieldsHtml}</div>
        <div class="sp-modal-actions">
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn primary" data-role="ok">保存</button>
        </div>
      </div>`;

    let done = false;
    const finish = (val: Values | null) => {
      if (done) return;
      done = true;
      activeCloser = null;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };
    activeCloser = finish;

    const read = () => {
      const out: Values = {};
      mask.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('[data-key]').forEach((el) => {
        out[el.dataset.key!] = el.value;
      });
      return out;
    };

    mask.querySelector('[data-role="ok"]')?.addEventListener('click', () => finish(read()));
    mask.querySelector('[data-role="cancel"]')?.addEventListener('click', () => finish(null));
    mask.addEventListener('click', (e) => {
      if (e.target === mask) finish(null);
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(null);
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(read());
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    requestAnimationFrame(() => {
      mask.querySelector<HTMLElement>('[data-key]')?.focus();
    });
  });
}

/** 供 PPT 模块快速打开当前页编辑 */
export async function editPptPage(path: string, pageIndex: number, getSlide: Slide | (() => Slide | Promise<Slide>)) {
  return openPageEditor({
    kind: 'ppt',
    path,
    page: pageIndex,
    loadText: async () => {
      const ov = getOverride(mediaPageKey(path, pageIndex));
      if (ov?.pageText != null) return String(ov.pageText);
      const slide = typeof getSlide === 'function' ? await getSlide() : getSlide;
      return slideToPageText(slide);
    },
  });
}

export { applySlideOverride, slideToPageText, mediaPageKey };
