import type {Slide} from './render.js';
type SlideElement = HTMLElement & {_slideSeq?: number};
// PPT 幻灯片渲染器：把后端解析的 slide 数据渲染为 HTML
// 优先使用 PowerPoint 导出的整页位图（样式与原稿一致）；
// 无位图时回退到「背景 + 图片 + 文字框」合成（文字不能丢）。

import { convertFileSrc } from './util.js';
import { buildTextOverlayEl } from './page-overrides.js';

/** 后端给的是缓存文件路径（转 asset URL）；落盘失败时仍是 data url */
const imgSrc = (s: string) => (!s || s.startsWith('data:') ? s : convertFileSrc(s));

const ALIGN_MAP: Record<string, string> = { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' };

/**
 * 将 slide 渲染进 el（el 应具有 16:9 或按幻灯片比例的容器，并带 .slide-canvas 类）
 * slide.overlay 可选：导入后单页文字修正叠层
 */
export function renderSlide(el: SlideElement, slide: Slide) {
  el.classList.add('slide-canvas');
  const seq = (el._slideSeq = (el._slideSeq || 0) + 1);

  // 整页位图：双缓冲无缝切换（先在内存解码新页，解码完再原子替换，彻底消除翻页黑闪）
  if (slide?.raster) {
    const nextUrl = imgSrc(slide.raster);
    const curImg = el.querySelector<HTMLImageElement>(':scope > img.slide-raster');
    if (curImg && curImg.dataset.rawSrc === nextUrl) {
      el.querySelectorAll(':scope > .page-text-overlay').forEach((n) => n.remove());
      appendSlideOverlay(el, slide);
      return;
    }
    el.style.background = '#000';
    const nextImg = document.createElement('img');
    nextImg.className = 'slide-raster';
    nextImg.alt = '';
    nextImg.draggable = false;
    nextImg.dataset.rawSrc = nextUrl;

    const commit = () => {
      if (el._slideSeq !== seq) return;
      el.replaceChildren(nextImg);
      appendSlideOverlay(el, slide);
    };
    const fallback = () => {
      if (el._slideSeq !== seq) return;
      renderSlideComposite(el, slide);
      appendSlideOverlay(el, slide);
    };

    // 已有上一页画面：等新图解码完再原子替换，翻页零黑闪
    if (curImg) {
      nextImg.src = nextUrl;
      if (typeof nextImg.decode === 'function') {
        nextImg.decode().then(commit).catch(() => {
          if (nextImg.complete && nextImg.naturalWidth > 0) commit();
          else fallback();
        });
      } else {
        nextImg.onload = commit;
        nextImg.onerror = fallback;
      }
      return;
    }

    // 首屏无旧图：直接挂载
    nextImg.onerror = fallback;
    nextImg.src = nextUrl;
    el.replaceChildren(nextImg);
    appendSlideOverlay(el, slide);
    return;
  }

  el.innerHTML = '';
  renderSlideComposite(el, slide);
  appendSlideOverlay(el, slide);
}

function appendSlideOverlay(el: SlideElement, slide: Slide) {
  const ov = slide?.overlay;
  if (!ov?.text) return;
  el.appendChild(buildTextOverlayEl(ov));
}

/** HTML 近似合成：背景 + 图片 + 文字（文字必须保留） */
function renderSlideComposite(el: SlideElement, slide: Slide) {
  el.innerHTML = '';
  el.style.background = slide?.bg_color || '#FFFFFF';

  if (slide?.background) {
    const bg = document.createElement('img');
    bg.className = 'slide-bg';
    bg.src = imgSrc(slide.background);
    bg.draggable = false;
    el.appendChild(bg);
  }

  for (const pic of slide?.pictures || []) {
    const box = document.createElement('div');
    box.className = 'slide-pic';
    box.style.left = pic.x + '%';
    box.style.top = pic.y + '%';
    box.style.width = pic.w + '%';
    box.style.height = pic.h + '%';
    const img = document.createElement('img');
    img.src = imgSrc(pic.src);
    img.draggable = false;
    box.appendChild(img);
    el.appendChild(box);
  }

  for (const tb of slide?.text_boxes || []) {
    const box = document.createElement('div');
    box.className = 'slide-tb';
    box.style.left = tb.x + '%';
    box.style.top = tb.y + '%';
    box.style.width = tb.w + '%';
    box.style.height = tb.h + '%';
    box.style.display = 'flex';
    box.style.flexDirection = 'column';
    box.style.justifyContent = 'flex-start';
    for (const line of tb.lines || []) {
      const div = document.createElement('div');
      div.className = 'slide-line';
      div.textContent = line.text;
      div.style.textAlign = ALIGN_MAP[line.align!] || 'left';
      if (line.size) div.style.fontSize = line.size.toFixed(3) + 'cqh';
      if (line.color) div.style.color = line.color;
      if (line.bold) div.style.fontWeight = '700';
      box.appendChild(div);
    }
    el.appendChild(box);
  }
}

/** 创建一个保持比例的幻灯片画布容器（ratio = 宽/高，默认 16:9） */
export function makeSlideCanvas(ratio = 16 / 9) {
  const el = document.createElement('div');
  el.className = 'slide-canvas';
  el.style.aspectRatio = String(ratio);
  return el;
}
