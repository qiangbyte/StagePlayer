// PPT 幻灯片渲染器：把后端解析的 slide 数据渲染为 HTML
// 优先使用 PowerPoint 导出的整页位图（样式与原稿一致）；
// 无位图时回退到「背景 + 图片 + 文字框」合成（文字不能丢）。

import { convertFileSrc } from './util.js';
import { buildTextOverlayEl } from './page-overrides.js';

/** 后端给的是缓存文件路径（转 asset URL）；落盘失败时仍是 data url */
const imgSrc = (s) => (!s || s.startsWith('data:') ? s : convertFileSrc(s));

const ALIGN_MAP = { l: 'left', ctr: 'center', r: 'right', just: 'justify', dist: 'justify' };

/**
 * 将 slide 渲染进 el（el 应具有 16:9 或按幻灯片比例的容器，并带 .slide-canvas 类）
 * slide.overlay 可选：导入后单页文字修正叠层
 */
export function renderSlide(el, slide) {
  el.classList.add('slide-canvas');
  el.innerHTML = '';

  // 整页位图：视觉与 PowerPoint 一致（字体/形状/版式不丢）
  if (slide?.raster) {
    el.style.background = '#000';
    const img = document.createElement('img');
    img.className = 'slide-raster';
    img.src = imgSrc(slide.raster);
    img.alt = '';
    img.draggable = false;
    // 位图加载失败时回退合成，避免只剩黑屏
    img.onerror = () => {
      try { img.remove(); } catch { /* ignore */ }
      renderSlideComposite(el, slide);
      appendSlideOverlay(el, slide);
    };
    el.appendChild(img);
    appendSlideOverlay(el, slide);
    return;
  }

  renderSlideComposite(el, slide);
  appendSlideOverlay(el, slide);
}

function appendSlideOverlay(el, slide) {
  const ov = slide?.overlay;
  if (!ov?.text) return;
  el.appendChild(buildTextOverlayEl(ov));
}

/** HTML 近似合成：背景 + 图片 + 文字（文字必须保留） */
function renderSlideComposite(el, slide) {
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
      div.style.textAlign = ALIGN_MAP[line.align] || 'left';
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
