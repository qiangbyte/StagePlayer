// 每窗独立采样。按画布像素排版，再等比缩放至 WebView 视口。
export function dimensions(mode, w, h, dpr = 1) {
  const [width, height] = ({
    hd: [1280, 720], full: [1920, 1080], uhd: [3840, 2160],
  })[mode] || [Math.round(w * dpr), Math.round(h * dpr)];
  return {width, height, scale: Math.min(w / width, h / height)};
}

export class Quality {
  reduced = false;
  streak = 0;
  sample(fps, missed, frames) {
    const slow = fps < 24 || (frames + missed >= 12 && missed / (frames + missed) > .25);
    const stable = fps >= 28 && missed <= frames * .1;
    this.streak = (this.reduced ? stable : slow) ? this.streak + 1 : 0;
    if (this.streak >= (this.reduced ? 5 : 2)) {
      this.reduced = !this.reduced;
      this.streak = 0;
    }
    return this.reduced;
  }
}

export function startScreen(role, publish) {
  const scene = document.getElementById('scene');
  const quality = new Quality();
  let mode, size, serial = 0, missed = 0, frames = 0, ticks = 0, latency = null;
  let since = performance.now(), latest = 0;
  let frameDelay = 0, samples = 0;
  let video, previous;
  function resize() {
    if (!innerWidth || !innerHeight) return;
    size = dimensions(mode, innerWidth, innerHeight, devicePixelRatio);
    const {width, height, scale} = size;
    Object.assign(scene.style, {
      width: width + 'px', height: height + 'px',
      transform: `translate(-50%, -50%) scale(${scale})`,
    });
    scene.dataset.pixelRatio = String(scale * devicePixelRatio);
    scene.dispatchEvent(new Event('layout'));
  }
  window.addEventListener('resize', resize);
  resize();
  function tick(now) {
    requestAnimationFrame(tick);
    ticks++;
    const seconds = (now - since) / 1000;
    if (seconds < 1) return;
    if (!document.hidden && size) {
      // 兼容播放与歌词背景走 WebView 媒体管线，使用其累计解码/丢帧计数。
      const media = scene.querySelector('video.out-fit, video.lshow-media');
      const current = media?.getVideoPlaybackQuality?.();
      if (current && video === media && previous) {
        const total = Math.max(0,current.totalVideoFrames - previous.totalVideoFrames);
        const drops = Math.max(0,current.droppedVideoFrames - previous.droppedVideoFrames);
        missed += drops;
        frames += Math.max(0,total - drops);
      }
      video = media;
      previous = current;
      const fps = Math.round(ticks / seconds);
      const reduced = quality.sample(fps, missed, frames);
      if (scene.classList.contains('reduced') !== reduced) {
        scene.classList.toggle('reduced', reduced);
        scene.dispatchEvent(new Event('layout'));
      }
      publish({role, width:size.width, height:size.height, fps, latency, missed,
        frameMs: samples ? Math.round(frameDelay / samples) : null,
        video: Math.round(frames / seconds), reduced, backend:scene.dataset.backend || 'WebView'});
    }
    since = now;
    ticks = frames = missed = frameDelay = samples = 0;
  }
  requestAnimationFrame(tick);
  return {
    configure(value) {
      if (mode !== value) { mode = value; resize(); }
    },
    mark(sent) {
      if (!Number.isFinite(sent)) return;
      const ticket = ++latest;
      requestAnimationFrame(() => {
        if (latest === ticket) latency = Math.max(0, Date.now() - sent);
      });
    },
    frame(value, publishedMs) {
      if (publishedMs > 0) {
        requestAnimationFrame(() => {
          frameDelay += Math.max(0, Date.now() - publishedMs);
          samples++;
        });
      }
      if (serial && value > serial) missed += value - serial - 1;
      serial = value;
      if (value) frames++;
    },
  };
}
