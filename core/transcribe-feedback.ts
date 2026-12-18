// 转写 / AI 总结流式反馈进度条（阶段 + 用时 + 已生成字数 + 等待动画）

/**
 * 创建 AI 流式反馈控制器（从 transcribe.js 拆分）
 * @param {{ fmtTs: (sec:number)=>string, setProgress: (pct:number, text:string, state?:string, waiting?:boolean)=>void }} deps
 */
export function createAiFeedback({ fmtTs, setProgress }: {fmtTs(sec: number): string; setProgress: import('./transcribe-types.js').Progress}) {
  const fb = {
    timer: 0,
    active: false,
    t0: 0,
    waitSince: 0,
    stage: '',
    step: '',
    pct: 0,
    chars: 0,
    expected: 0,
    waiting: true,
  };

  function fbRender() {
    if (!fb.active) return;
    const now = Date.now();
    const parts = [fb.stage];
    if (fb.step) parts.push(fb.step);
    if (fb.chars) parts.push(`已生成 ${fb.chars.toLocaleString()} 字`);
    parts.push(`用时 ${fmtTs((now - fb.t0) / 1000)}`);
    if (fb.waiting && now - fb.waitSince >= 8000) parts.push('模型还在处理，可随时停止');
    setProgress(fb.waiting ? Math.max(fb.pct, 6) : fb.pct, parts.join(' · '), '', fb.waiting);
  }

  function fbBegin(stage: string, expected = 0) {
    clearInterval(fb.timer);
    const now = Date.now();
    Object.assign(fb, {
      active: true, t0: now, waitSince: now, stage, step: '', pct: 2, chars: 0, expected, waiting: true,
    });
    fb.timer = setInterval(fbRender, 500);
    fbRender();
  }

  function fbSet(patch: Partial<typeof fb>) {
    if (!fb.active) return;
    if (patch.waiting && !fb.waiting) fb.waitSince = Date.now();
    Object.assign(fb, patch);
    fbRender();
  }

  function fbChars(total: number) {
    if (!fb.active) return;
    fb.chars = total;
    fb.waiting = false;
    if (fb.expected > 0) {
      fb.pct = Math.max(fb.pct, Math.min(95, 8 + 87 * (1 - Math.exp((-1.6 * fb.chars) / fb.expected))));
    }
    fbRender();
  }

  function fbDelta(n: number) {
    fbChars(fb.chars + n);
  }

  function fbEnd(state: string, text: string, pct?: number) {
    if (!fb.active) return;
    clearInterval(fb.timer);
    fb.active = false;
    const used = fmtTs((Date.now() - fb.t0) / 1000);
    setProgress(pct ?? (state === 'done' ? 100 : 0), `${text} · 用时 ${used}`, state, false);
  }

  function fbIsActive() {
    return fb.active;
  }

  function fbPeek() {
    return { stage: fb.stage, pct: fb.pct };
  }

  return { fbBegin, fbSet, fbDelta, fbChars, fbEnd, fbIsActive, fbPeek };
}
