// 单窗口复用一套 GL 资源。字幕变更才重建透明纹理；视频逐帧更新独立纹理。
const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, 1.0-p.y);
  gl_Position = vec4(p*2.0-1.0, 0, 1);
}`;
const fragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D movie, overlay;
uniform vec2 extent;
out vec4 color;
void main() {
  vec2 q = (uv-.5)/extent+.5;
  vec3 base = any(greaterThan(abs(q-.5), vec2(.5))) ? vec3(0) : texture(movie,q).rgb;
  vec4 text = texture(overlay,uv);
  color = vec4(mix(base,text.rgb,text.a),1);
}`;

function pipeline(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl2', {alpha:false, antialias:false, depth:false});
  if (!gl) throw Error('WebGL2 不可用');
  const program = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program)!);
  gl.useProgram(program);
  for (const [i, name] of ['movie','overlay'].entries()) {
    gl.activeTexture(gl.TEXTURE0 + i);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(program, name), i);
  }
  const extent = gl.getUniformLocation(program, 'extent');
  const sizes: {w: number; h: number}[] = [];
  return (image: HTMLImageElement | null, text: HTMLCanvasElement | null, x: number, y: number) => {
    let allocated = false;
    for (const [i, source] of [image,text].entries()) {
      if (!source) continue;
      gl.activeTexture(gl.TEXTURE0 + i);
      const w = (source as HTMLImageElement).naturalWidth || source.width;
      const h = (source as HTMLImageElement).naturalHeight || source.height;
      if (sizes[i]?.w === w && sizes[i]?.h === h) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        sizes[i] = {w,h};
        allocated = true;
      }
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(extent, x, y);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if ((allocated && gl.getError() !== gl.NO_ERROR) || gl.isContextLost()) throw Error('纹理合成失败');
  };
}

function captions(canvas: HTMLCanvasElement, w: number, h: number) {
  const box = document.getElementById('output-captions')!;
  if (box.classList.contains('hidden')) {
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = canvas.height = 1;
    } else {
      canvas.getContext('2d')?.clearRect(0, 0, 1, 1);
    }
    return canvas;
  }
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, w, h);
  const font = Math.min(w*.042, h*.09);
  ctx.font = 'bold ' + font + 'px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'white';
  ctx.shadowColor = 'black';
  ctx.shadowBlur = font*.24;
  const rows = [];
  for (const el of box.querySelectorAll('.out-caption-line')) {
    const alpha = el.classList.contains('is-partial') ? .7 : 1;
    let row = '';
    for (const c of el.textContent) {
      if (row && ctx.measureText(row+c).width > w*.92) {
        rows.push({row,alpha});
        row = '';
      }
      row += c;
    }
    rows.push({row,alpha});
  }
  let y = h*.94;
  for (const {row,alpha} of rows.reverse()) {
    ctx.globalAlpha = alpha;
    ctx.fillText(row, w/2, y);
    y -= font*1.5;
    if (y < h*.38) break;
  }
  return canvas;
}

export function createVideoMix(scene: HTMLElement, stage: HTMLElement) {
  const canvas = document.createElement('canvas');
  const captionCanvas = document.createElement('canvas');
  canvas.className = 'video-mix';
  let draw: ReturnType<typeof pipeline> | undefined, failed = false, image: HTMLImageElement | null;
  function reset() {
    image = null;
    canvas.remove();
    captionCanvas.width = captionCanvas.height = 0;
    delete scene.dataset.backend;
  }
  function fallback(error: unknown) {
    failed = true;
    reset();
    console.warn('回退到 WebView 合成', error);
  }
  function paint(newFrame: boolean, dirty: boolean) {
    if (failed || !image?.isConnected || !image.naturalWidth) return;
    try {
      draw ||= pipeline(canvas);
      const scale = scene.classList.contains('reduced') ? .5 : 1;
      const w = Math.max(1, Math.round(scene.clientWidth * scale));
      const h = Math.max(1, Math.round(scene.clientHeight * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        dirty = true;
      }
      const ratio = image.naturalWidth / image.naturalHeight * h / w;
      const fit = stage.classList.contains('fit-cover') ? Math.max : Math.min;
      const stretch = stage.classList.contains('fit-stretch');
      draw(newFrame ? image : null, dirty ? captions(captionCanvas, w, h) : null,
        stretch ? 1 : fit(1,ratio), stretch ? 1 : fit(1,1/ratio));
      if (!canvas.isConnected) stage.appendChild(canvas);
      scene.dataset.backend = 'WebGL2';
    } catch (err) { fallback(err); }
  }
  canvas.addEventListener('webglcontextlost', fallback);
  scene.addEventListener('layout', () => paint(false,true));
  return {
    reset,
    refresh: () => paint(false,true),
    upload(img: HTMLImageElement) {
      const first = image !== img;
      image = img;
      paint(true,first);
    },
  };
}
