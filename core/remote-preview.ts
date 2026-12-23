// 仅采集主控输出舞台。Pad 收到 JPEG，不接触桌面、主控备注或源文件路径。
import { invoke } from './util.js';
import { getCurrentOutput, isOutputBlack, isPreviewPending, isOutputFrozen } from './output-main.js';

const properties = `display position left top width height box-sizing min-width min-height max-width max-height
  margin padding border border-radius box-shadow opacity color background-color background-size background-position
  background-repeat background-clip filter transform transform-origin overflow clip-path object-fit object-position
  font-family font-size font-weight font-style font-variant line-height letter-spacing word-spacing white-space
  text-align text-indent text-transform text-decoration text-shadow paint-order -webkit-text-stroke -webkit-text-fill-color
  word-break overflow-wrap writing-mode vertical-align flex-direction flex-wrap align-items align-self align-content
  justify-content gap flex grid-template-columns grid-template-rows grid-column grid-row z-index visibility`.split(/\s+/);
const sources = new Map<string, Promise<string>>();
let revision = 1;
let running = false;
let busy = false;
let timer: number | undefined;
let lastFrame = '';
let lastSent = 0;
let settle = 0;
let captureCanvas: HTMLCanvasElement | null = null;

export function previewRevision() { return revision; }

function sizeSurface(c: HTMLCanvasElement, w: number, h: number) {
  const scale = Math.min(720 / w, 540 / h);
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  if (c.width !== nw) c.width = nw;
  if (c.height !== nh) c.height = nh;
  return c;
}

function surface(w: number, h: number) {
  return sizeSurface(document.createElement('canvas'), w, h);
}

function releaseCanvas(c: HTMLCanvasElement | null) {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

async function decoded(url: string) {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = url;
  await image.decode();
  return image;
}

async function inlineImage(url: string) {
  if (!url || url.startsWith('data:image/')) return url;
  if (sources.has(url)) return sources.get(url)!;
  const work = (async () => {
    const img = await decoded(url);
    const c = surface(img.naturalWidth, img.naturalHeight);
    try {
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/png');
    } finally {
      releaseCanvas(c);
    }
  })();
  if (sources.size >= 10) sources.delete(sources.keys().next().value!);
  sources.set(url, work);
  try { return await work; }
  catch (err) { sources.delete(url); throw err; }
}

function drawFit(c: HTMLCanvasElement, source: HTMLVideoElement | HTMLImageElement, fit: string) {
  const w = (source as HTMLVideoElement).videoWidth || (source as HTMLImageElement).naturalWidth;
  const h = (source as HTMLVideoElement).videoHeight || (source as HTMLImageElement).naturalHeight;
  if (!w || !h) throw new Error('画面仍在加载');
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  const scale = (fit === 'cover' ? Math.max : Math.min)(c.width / w, c.height / h);
  const dw = fit === 'fill' ? c.width : w * scale;
  const dh = fit === 'fill' ? c.height : h * scale;
  ctx.drawImage(source, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
}

// 固化浏览器已经计算好的排版、渐变和变换。所有资源在本机内嵌后再栅格化。
async function stageImage(stage: HTMLElement, width: number, height: number) {
  const jobs: Promise<void>[] = [];
  function copy(node: Node): Node | null {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode((node as Text).data);
    if (node.nodeType !== Node.ELEMENT_NODE || (node as Element).matches('script,style,iframe,object,embed')) return null;
    const css = getComputedStyle(node as Element);
    if (css.display === 'none' || css.visibility === 'hidden') return null;
    const out = document.createElement((node as Element).matches('img,canvas,video') ? 'img' : 'div');
    for (const prop of properties) out.style.setProperty(prop, css.getPropertyValue(prop));
    if (node === stage) {
      Object.assign(out.style, { position:'relative', left:'0', top:'0', width:width+'px', height:height+'px',
        opacity:'1', transform:'none', margin:'0', overflow:'hidden' });
    } else if (css.position === 'absolute') {
      out.style.left = (node as HTMLElement).offsetLeft - (parseFloat(css.marginLeft) || 0) + 'px';
      out.style.top = (node as HTMLElement).offsetTop - (parseFloat(css.marginTop) || 0) + 'px';
    }
    const bg = css.backgroundImage;
    if (bg && bg !== 'none') {
      const urls = [...bg.matchAll(/url\("([^"]+)"\)/g)];
      if (!urls.length) out.style.backgroundImage = bg;
      else jobs.push((async () => {
        let value = bg;
        for (const match of urls) value = value.replace(match[0], 'url("' + await inlineImage(match[1]) + '")');
        out.style.backgroundImage = value;
      })());
    }
    if ((node as Element).matches('img')) {
      jobs.push(inlineImage((node as HTMLImageElement).currentSrc || (node as HTMLImageElement).src).then(src => { (out as HTMLImageElement).src = src; }));
    } else if ((node as Element).matches('canvas')) {
      (out as HTMLImageElement).src = (node as HTMLCanvasElement).toDataURL();
    } else if ((node as Element).matches('video')) {
      const c = surface(width, height);
      try {
        drawFit(c, node as HTMLVideoElement, css.objectFit);
        (out as HTMLImageElement).src = c.toDataURL('image/jpeg', .8);
      } finally {
        releaseCanvas(c);
      }
    } else {
      for (const child of node.childNodes) {
        const clone = copy(child);
        if (clone) out.appendChild(clone);
      }
    }
    return out;
  }
  const root = copy(stage);
  if (!root) return null;
  await Promise.all(jobs);
  const body = new XMLSerializer().serializeToString(root);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${body}</foreignObject></svg>`;
  return decoded('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
}

export async function captureStage(stage: HTMLElement) {
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return '';
  captureCanvas ||= document.createElement('canvas');
  const c = sizeSurface(captureCanvas, w, h);
  const video = stage.querySelector<HTMLVideoElement>('video.out-preview-video');
  const img = stage.querySelector<HTMLImageElement>('img.out-fit, img.slide-raster');
  if (video) {
    if (video.readyState < 2) return '';
    drawFit(c, video, getComputedStyle(video).objectFit);
  } else if (img && !stage.querySelector('.page-text-overlay')) {
    if (!img.complete || !img.naturalWidth) return '';
    const fit = stage.classList.contains('fit-stretch') ? 'fill' :
      stage.classList.contains('fit-cover') ? 'cover' : 'contain';
    const source = img.src.startsWith('data:') ? img : await decoded(await inlineImage(img.currentSrc || img.src));
    drawFit(c, source, fit);
  } else {
    const image = await stageImage(stage,w,h);
    if (!image) return '';
    c.getContext('2d')!.drawImage(image,0,0,c.width,c.height);
  }
  return c.toDataURL('image/jpeg', .81);
}

function schedule(ms: number) {
  clearTimeout(timer);
  if (running) timer = setTimeout(publish, ms);
}

async function publish() {
  if (!running || busy) return;
  const rev = revision;
  const stage = document.getElementById('preview-stage');
  const kind = getCurrentOutput()?.kind;
  const motion = kind === 'video';
  const periodic = motion || ['lobby', 'countdown', 'audio'].includes(kind || '');
  let delay = motion ? 250 : periodic ? 900 : 4000;
  let idleStatic = false;
  busy = true;
  try {
    if (!stage || isOutputBlack() || isPreviewPending() || isOutputFrozen() || !kind || kind === 'clear' || kind === 'black') {
      idleStatic = !periodic;
      return;
    }
    if (stage.querySelector('.out-video-poster.is-low-spec')) {
      idleStatic = !periodic;
      return;
    }
    const frame = await captureStage(stage);
    if (!running || rev !== revision || isOutputBlack()) return;
    if (!frame) { delay = 350; return; }
    if (frame !== lastFrame || (periodic && Date.now() - lastSent > 8000)) {
      await invoke('remote_publish_preview', { revision: rev, frame });
      lastFrame = frame;
      lastSent = Date.now();
    }
    if (!periodic && settle <= 0 && lastFrame) {
      // 静态画面已稳定落盘到 Rust watch 通道，停止空转栅格化直到下一次画面变化
      idleStatic = true;
    }
  } catch (err) {
    delay = 1200;
    if (!lastFrame) console.debug('[Pad] 预览暂不可用', err);
  } finally {
    busy = false;
    if (settle > 0) { settle--; delay = Math.min(delay, 360); }
    if (rev !== revision) schedule(50);
    else if (!idleStatic) schedule(delay);
  }
}

export function refreshRemotePreview() {
  revision++;
  lastFrame = '';
  settle = 2;
  schedule(100);
}

export function enableRemotePreview(enabled: boolean) {
  if (running === enabled) return;
  running = enabled;
  document.documentElement.toggleAttribute('data-pad-preview', enabled);
  if (!enabled) {
    clearTimeout(timer);
    sources.clear();
    releaseCanvas(captureCanvas);
    captureCanvas = null;
  }
  refreshRemotePreview();
}
