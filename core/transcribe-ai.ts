interface Finding {quote?: string; text?: string; context?: string; suggestion?: string; reason?: string}
import type {AiHost, Summary, Issue, Chunk} from './transcribe-types.js';
// 转写 AI：总结 / 精修 / 校对引擎（从 transcribe.js 拆出）

import { toast, invoke } from './util.js';
import { emitBus } from './sp-bus.js';

const PROOF_PROMPT = '你是中文语音转写校对助手。下面是一小段语音识别文稿（行首的 [mm:ss] 是时间点，不是正文）。'
  + '只找有上下文依据的明显错别字、同音误识、人名/术语/经文名称错误、断句错误；不要润色正常表达，没有问题就返回空数组。'
  + '每条问题的 quote 必须是文稿里原样存在的一小段连续文字（2–20 字，不要含时间点和换行），context 是包含 quote 的原样上下文（前后各约 15 字）。'
  + '无法确定时 suggestion 写“请听原音核实”，不要猜。只返回 JSON，不要任何解释：'
  + '{"issues":[{"quote":"…","context":"…","suggestion":"建议改法","reason":"依据上下文的简短理由"}]}';
const PROOF_CHUNK_CHARS = 1000;

const RECOMMEND_PROMPT = '你是中文语音转写校对助手。下面给出一段语音识别文稿里被标为“疑点”的位置：前文、疑点原文、后文，'
  + '以及此前已被用户否决的建议。请结合上下文重新判断，给出最多 3 个更合理的“替换疑点原文”的写法（按可能性从高到低，只写替换后的那几个字，不要带前后文）。'
  + '人名、术语、经文名称要符合通行写法；拿不准就少给，不要硬凑。若你认为疑点原文其实没有问题，ok 设为 true，candidates 为空数组。'
  + '只返回 JSON，不要任何解释：{"ok":false,"candidates":[{"text":"替换后的文字","reason":"简短理由"}]}';

let summarizing = false;
let busyKind = '';
let auxiliaryAi: {text: string; onDelta?: (length: number) => void} | null = null;

let h: AiHost = {
  $: ((id: string) => document.getElementById(id)!) as import('./transcribe-types.js').Lookup,
  toast,
  invoke,
  uiConfirm: async () => false,
  getRunning: () => false,
  getRecords: () => [],
  cur: () => null,
  newRecord: () => null,
  readEditorInto: () => {},
  persist: async () => {},
  paintTabs: () => {},
  paintButtons: () => {},
  paintList: () => {},
  setSummary: () => {},
  appendSummary: () => {},
  stripStamps: (t: string) => String(t || '').trim(),
  loadKeyState: async () => {},
  getAiState: () => null,
  ensureKey: async () => false,
  curVendor: () => 'deepseek',
  curSum: () => null,
  newSum: () => null,
  dateStr: () => '',
  pad2: (n: number) => String(n),
  fmtTs: (s: number) => String(s),
  VENDOR_LABEL: {},
  SUMS_MAX: 3,
  HISTORY_MAX: 8,
  lsSet: () => {},
  LS_PRESET: '',
  LS_PROMPT: 'sp.transcribe.prompt',
  fbBegin: () => {},
  fbSet: () => {},
  fbDelta: () => {},
  fbChars: () => {},
  fbEnd: () => {},
  fbIsActive: () => false,
  fbPeek: () => ({ stage: '', pct: 0 }),
  setProofCancel: () => {},
  getProofCancel: () => false,
  setProofFollow: () => {},
  getProofIssues: () => [],
  setProofIssues: () => {},
  getProofDrafts: () => new Map<number,string>(),
  setProofNote: () => {},
  setProofComplete: () => {},
  getProofResume: () => 0,
  setProofResume: () => {},
  setProofChunks: () => {},
  getProofScan: () => null,
  setProofScan: () => {},
  getProofTextSnapshot: () => '',
  setProofTextSnapshot: () => {},
  incProofSeq: () => 1,
  shiftProofState: () => {},
  renderProofread: () => {},
  schedulePersist: () => {},
};

export function bindAiHost(host: AiHost) {
  h = { ...h, ...host };
}

export function getSummarizing() {
  return summarizing;
}

export function getBusyKind() {
  return busyKind;
}

export function isProofing() {
  return summarizing && busyKind === 'proofread';
}

function emitAiBusy() {
  emitBus('sp:transcribe-ai-busy', {
    busy: summarizing,
    kinds: summarizing && busyKind ? [busyKind] : [],
  });
}

function setAiBusy(on: boolean, kind = '') {
  summarizing = on;
  busyKind = on ? kind : '';
  emitAiBusy();
}

function pushHistory(sum: Summary, text: string, note: string) {
  const max = h.HISTORY_MAX || 8;
  sum.history = [...(sum.history || []), { text, note: note || '', at: Date.now() }].slice(-max);
}

export function stopAi() {
  h.setProofCancel(true);
  h.invoke('ai_cancel').catch(() => {});
}

export async function runAuxAi(text: string, instruction: string, vendor: string, onDelta: (length: number) => void) {
  auxiliaryAi = { text: '', onDelta };
  const own = !summarizing;
  if (own) {
    setAiBusy(true, 'aux');
    h.paintButtons();
  }
  try {
    return await h.invoke('ai_summarize', { text, prompt: instruction, vendor });
  } finally {
    auxiliaryAi = null;
    if (own) {
      setAiBusy(false);
      h.paintButtons();
    }
  }
}

export function splitProofChunks(text: string, target = PROOF_CHUNK_CHARS) {
  const spans = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + target);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end - 1);
      if (nl >= start + target * 0.4) {
        end = nl + 1;
      } else {
        const nextNl = text.indexOf('\n', end);
        if (nextNl >= 0 && nextNl - start <= target * 1.5) {
          end = nextNl + 1;
        } else {
          const m = text.slice(start + Math.floor(target * 0.5), end).match(/[\s\S]*[。！？；!?;]/);
          if (m) end = start + Math.floor(target * 0.5) + m[0].length;
        }
      }
    }
    spans.push({ start, end });
    start = end;
  }
  if (spans.length > 1 && text.slice(spans[spans.length - 1].start).trim().length < 40) {
    const last = spans.pop()!;
    spans[spans.length - 1].end = last.end;
  }
  return spans.map((c) => ({ ...c, text: text.slice(c.start, c.end) })).filter((c) => c.text.trim().length >= 20);
}

export function parseProofItems(raw: string) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const tryParse = (t: string) => { try { return JSON.parse(t) as Finding[] | {issues?: Finding[]}; } catch { return undefined; } };
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  let obj = a >= 0 && b > a ? tryParse(s.slice(a, b + 1)) : undefined;
  if (obj === undefined) {
    const x = s.indexOf('[');
    const y = s.lastIndexOf(']');
    obj = x >= 0 && y > x ? tryParse(s.slice(x, y + 1)) : undefined;
  }
  if (Array.isArray(obj)) return obj;
  if (obj && Array.isArray(obj.issues)) return obj.issues;
  return null;
}

export function locateProofItem(chunk: Chunk, item: Finding) {
  const quote = typeof item?.quote === 'string' ? item.quote : item?.text;
  if (typeof quote !== 'string' || quote.trim().length < 2 || /^[\s\d:\[\]]+$/.test(quote)) return null;
  const context = typeof item.context === 'string' ? item.context : '';
  let at = -1;
  if (context.includes(quote)) {
    const c = chunk.text.indexOf(context);
    if (c >= 0) at = c + context.indexOf(quote);
  }
  if (at < 0 || chunk.text.slice(at, at + quote.length) !== quote) at = chunk.text.indexOf(quote);
  if (at < 0) return null;
  const suggestion = String(item.suggestion || '请听原音核实').trim();
  if (suggestion === quote) return null;
  return {
    start: chunk.start + at,
    end: chunk.start + at + quote.length,
    text: quote,
    suggestion,
    reason: String(item.reason || '').trim(),
  };
}

export async function summarize(addVendor = '') {
  if (h.getRunning() || summarizing) return;
  const text = h.stripStamps(h.$('tr-text').value);
  if (text.length < 20) return h.toast('转写文字太少，先转写或粘贴要总结的内容');
  await h.loadKeyState();
  const aiState = h.getAiState();
  const vendor = addVendor || aiState?.provider || 'deepseek';
  if (!(await h.ensureKey(vendor))) return;
  const label = aiState?.[vendor as import('./ai-settings.js').Vendor]?.label || h.VENDOR_LABEL[vendor] || 'AI';
  if (text.length > 28000) {
    const approxParts = Math.max(2, Math.ceil(text.length / 14000));
    const loc = aiState?.local;
    const localOn = loc && loc.mode && loc.mode !== 'off';
    const okLong = await h.uiConfirm(
      `文稿约 ${Math.round(text.length / 1000)} 千字，将分约 ${approxParts} 段提炼（带前文关联），`
      + (text.length > 80000 ? '必要时再组内合并，' : '')
      + (localOn
        ? `分段走本地「${loc.model}」，终稿走 ${label}（原文不整本上传云端）。`
        : `全程调用 ${label}，费用较高；可在设置里改「长文预处理」用本地蒸馏。`)
      + `\n\n长书建议模板选「长书 / 长文」。继续？`,
      { title: '长文分段总结确认', okText: '继续总结' },
    );
    if (!okLong) return;
  }

  const r = h.cur() || h.newRecord('')!;
  h.readEditorInto(r);
  if (addVendor && r.sums.length >= h.SUMS_MAX) return h.toast(`最多同时保留 ${h.SUMS_MAX} 份总结，请先删除一份`);

  const stamp = `${h.dateStr(r.createdAt)} ${h.pad2(new Date(r.createdAt).getHours())}:${h.pad2(new Date(r.createdAt).getMinutes())}:${h.pad2(new Date(r.createdAt).getSeconds())}`;
  const prompt = `${h.$('tr-prompt').value.trim()}\n\n本次记录时间：${stamp}`;

  const prevActive = r.active;
  let target;
  let created = false;
  if (addVendor || !h.curSum(r)) {
    target = h.newSum(vendor)!;
    r.sums.push(target);
    r.active = r.sums.length - 1;
    created = true;
  } else {
    target = h.curSum(r)!;
  }
  const prev = target.text;

  h.setSummary('');
  setAiBusy(true, 'summary');
  h.paintTabs();
  h.paintButtons();
  emitBus('sp:transcribe-ai-progress', { kind: 'summary', phase: 'start', vendor, addVendor: !!addVendor });
  h.fbBegin(`连接 ${label}…`, Math.min(6000, Math.max(1500, Math.round(text.length * 0.22))));
  let ok = false;
  try {
    const full = await h.invoke('ai_summarize', { text, prompt, vendor });
    h.setSummary(full);
    ok = true;
    h.toast(addVendor ? `${label} 的总结已加入，可点「放大」并排对比` : '总结完成');
    setTimeout(() => { if (h.fbIsActive()) h.fbEnd('done', '完成'); }, 3000);
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (msg !== '已取消') h.toast('总结失败：' + msg, 9000);
    h.fbEnd('error', msg === '已取消' ? '已停止' : msg);
    emitBus('sp:transcribe-ai-progress', { kind: 'summary', phase: 'error', message: msg });
  } finally {
    setAiBusy(false);
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      const got = h.$('tr-summary').value;
      if (!ok && !got.trim()) {
        if (created) {
          rec.sums = rec.sums.filter((s) => s.id !== target.id);
          rec.active = Math.min(prevActive, Math.max(0, rec.sums.length - 1));
          h.setSummary(h.curSum(rec)?.text || '');
        } else {
          target.text = prev;
          h.setSummary(prev);
        }
      } else {
        if (ok && !created && prev.trim() && prev !== got) pushHistory(target, prev, '');
        target.text = got;
        const st = aiState?.[vendor as import('./ai-settings.js').Vendor];
        target.vendor = vendor;
        target.label = h.VENDOR_LABEL[vendor] || st?.label || vendor;
        target.model = st?.model || st?.defaultModel || '';
        target.at = Date.now();
      }
      rec.updatedAt = Date.now();
      await h.persist();
    }
    h.paintTabs();
    h.paintButtons();
    h.paintList();
    if (ok) emitBus('sp:transcribe-ai-progress', { kind: 'summary', phase: 'done', vendor });
  }
}

export async function refine() {
  if (h.getRunning() || summarizing) return;
  const r = h.cur()!;
  const sum = h.curSum(r);
  const before = h.$('tr-summary').value;
  if (!sum || before.trim().length < 20) return h.toast('还没有总结，请先点「AI 总结」');
  const instruction = h.$('tr-refine-input').value.trim();
  if (!instruction) return h.toast('先写明哪里有问题、想怎么改（也可以点上面的快捷项）');
  await h.loadKeyState();
  const aiState = h.getAiState();
  const vendor = sum.vendor || aiState?.provider || 'deepseek';
  if (!(await h.ensureKey(vendor))) return;
  const label = aiState?.[vendor as import('./ai-settings.js').Vendor]?.label || h.VENDOR_LABEL[vendor] || 'AI';
  const text = h.stripStamps(h.$('tr-text').value);

  h.setSummary('');
  setAiBusy(true, 'refine');
  h.paintTabs();
  h.paintButtons();
  emitBus('sp:transcribe-ai-progress', { kind: 'refine', phase: 'start', vendor });
  h.fbBegin(`连接 ${label}…`, Math.min(8000, Math.max(800, Math.round(before.length * 1.05))));
  let ok = false;
  try {
    const full = await h.invoke('ai_refine', { text, summary: before, instruction, vendor });
    h.setSummary(full);
    ok = true;
    h.toast('精修完成；不满意可点「撤销」回到上一版');
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (msg !== '已取消') h.toast('精修失败：' + msg, 9000);
    h.fbEnd('error', msg === '已取消' ? '已停止' : msg);
    h.setSummary(before);
    emitBus('sp:transcribe-ai-progress', { kind: 'refine', phase: 'error', message: msg });
  } finally {
    setAiBusy(false);
    const rec = h.getRecords().find((x) => x.id === r.id);
    if (rec) {
      if (ok) {
        pushHistory(sum, before, instruction);
        h.$('tr-refine-input').value = '';
      }
      sum.text = h.$('tr-summary').value;
      rec.updatedAt = Date.now();
      await h.persist();
    }
    h.paintTabs();
    h.paintButtons();
    h.paintList();
    if (ok) emitBus('sp:transcribe-ai-progress', { kind: 'refine', phase: 'done', vendor });
  }
}

export function undoRefine() {
  if (h.getRunning() || summarizing) return;
  const r = h.cur()!;
  const sum = h.curSum(r);
  if (!sum?.history?.length) return h.toast('没有可撤销的版本');
  const hist = sum.history.pop()!;
  h.setSummary(hist.text);
  if (hist.note) h.$('tr-refine-input').value = hist.note;
  sum.text = hist.text;
  r.updatedAt = Date.now();
  h.persist();
  h.paintButtons();
  h.paintList();
  h.toast(hist.note ? '已撤销；上次的修改意见已放回输入框，可调整后重试' : '已回到上一版总结');
}

export function onSummaryEvent(p: import('./util.js').Incoming['sp-summary']) {
  if (!p) return;
  if (auxiliaryAi) {
    if (p.kind === 'delta') {
      auxiliaryAi.text += p.text || '';
      auxiliaryAi.onDelta?.(auxiliaryAi.text.length);
    }
    return;
  }
  if (!summarizing) return;
  const peek = h.fbPeek();
  switch (p.kind) {
    case 'delta':
      h.appendSummary(p.text || '');
      h.fbDelta((p.text || '').length);
      break;
    case 'start':
      h.fbSet({ stage: p.message || peek.stage });
      break;
    case 'progress':
      h.fbSet({ stage: p.message || peek.stage, pct: Math.max(peek.pct, p.percent || 0), waiting: true });
      emitBus('sp:transcribe-ai-progress', { kind: busyKind || 'summary', phase: 'progress', message: p.message, percent: p.percent });
      break;
    case 'done':
      h.fbEnd('done', p.message || '完成');
      break;
    case 'error':
      h.fbEnd('error', p.message || '失败');
      break;
    case 'cancelled':
      h.fbEnd('error', '已停止');
      break;
    default:
      break;
  }
}

export async function proofreadTranscript() {
  if (h.getRunning() || summarizing) return;
  const ta = h.$('tr-text');
  const text = ta.value;
  if (text.trim().length < 20) return h.toast('转写内容太短，无法校对');
  await h.loadKeyState();
  const aiState = h.getAiState();
  const vendor = h.curVendor();
  if (!(await h.ensureKey(vendor))) return;
  const label = aiState?.[vendor as import('./ai-settings.js').Vendor]?.label || h.VENDOR_LABEL[vendor] || 'AI';

  let proofIssues = h.getProofIssues();
  let proofResume = h.getProofResume();
  let from = 0;
  if (proofResume > 0 && proofResume < text.length - 20) {
    const pct = Math.round((proofResume / text.length) * 100);
    if (await h.uiConfirm(`上次校对在约 ${pct}% 处中断了（已标出 ${proofIssues.length} 处）。\n\n选择“从中断处继续”保留已有进度；选择“重新校对”从头开始。`, { title: '继续上次校对', okText: '从中断处继续', cancelText: '重新校对' })) from = proofResume;
  }
  if (!from && proofIssues.length && !(await h.uiConfirm(`重新校对会清掉当前还没处理的 ${proofIssues.length} 处疑点。继续？`, { title: '重新校对确认', okText: '清空并重校', danger: true }))) return;
  const chunks = splitProofChunks(text.slice(from)).map((c) => ({ start: c.start + from, end: c.end + from }));
  const total = chunks.length;
  if (!total) return h.toast('没有可校对的内容');
  if (total > 60 && !(await h.uiConfirm(`文稿较长，将分 ${total} 段依次调用 ${label}，耗时和费用都会增加。继续？`, { title: '长文校对确认', okText: '继续校对' }))) return;

  h.setProofCancel(false);
  h.setProofFollow(true);
  if (!from) {
    proofIssues = [];
    h.getProofDrafts().clear();
    h.setProofIssues(proofIssues);
  }
  h.setProofNote('');
  h.setProofComplete(false);
  h.setProofResume(from);
  h.setProofChunks(chunks);
  h.setProofTextSnapshot(text);
  setAiBusy(true, 'proofread');
  h.paintButtons();
  emitBus('sp:transcribe-ai-progress', { kind: 'proofread', phase: 'start', vendor, total });
  h.fbBegin(`${label} 校对 1/${total} 段`);
  const costs = [];
  let checked = 0;
  let foundCount = 0;
  let unparsed = 0;
  let failure = '';
  try {
    for (let c = 0; c < total; c++) {
      proofIssues = h.getProofIssues();
      if (h.getProofCancel()) break;
      const chunk = chunks[c];
      const sent = ta.value.slice(chunk.start, chunk.end);
      if (sent.trim().length < 20) { checked = c + 1; continue; }
      const avg = costs.length ? costs.reduce((x, y) => x + y, 0) / costs.length : 0;
      const eta = avg ? ` · 约剩 ${h.fmtTs(avg * (total - c))}` : '';
      h.setProofScan(chunk);
      h.setProofNote(`正在检查第 ${c + 1}/${total} 段${eta}`);
      h.fbSet({
        stage: `${label} 校对 ${c + 1}/${total} 段`,
        step: `已发现 ${foundCount} 处${eta}`,
        pct: (c / total) * 100,
        waiting: true,
      });
      emitBus('sp:transcribe-ai-progress', { kind: 'proofread', phase: 'chunk', index: c + 1, total, foundCount });
      h.renderProofread(true);
      const t0 = Date.now();
      let raw;
      try {
        raw = await runAuxAi(sent, PROOF_PROMPT, vendor, (n) => {
          h.fbSet({ waiting: false, pct: ((c + Math.min(0.9, n / 500)) / total) * 100 });
        });
      } catch (err) {
        if (h.getProofCancel() || String((err as Error)?.message || err) === '已取消') break;
        throw err;
      }
      costs.push((Date.now() - t0) / 1000);
      const items = parseProofItems(raw);
      if (!items) {
        unparsed++;
      } else {
        const now = { start: chunk.start, end: chunk.end, text: ta.value.slice(chunk.start, chunk.end) };
        proofIssues = h.getProofIssues();
        for (const item of items.slice(0, 15)) {
          const issue = locateProofItem(now, item) as Issue | null;
          if (issue && !proofIssues.some((x) => issue.start < x.end && issue.end > x.start)) {
            issue.id = h.incProofSeq();
            proofIssues.push(issue);
            foundCount++;
          }
        }
        proofIssues.sort((a, b) => a.start - b.start);
        h.setProofIssues(proofIssues);
      }
      checked = c + 1;
      h.setProofResume(chunk.end);
      h.renderProofread();
      h.schedulePersist();
    }
  } catch (err) {
    failure = String((err as Error)?.message || err);
    h.toast('校对失败：' + failure, 8000);
  } finally {
    proofIssues = h.getProofIssues();
    h.setProofScan(null);
    h.setProofChunks([]);
    setAiBusy(false);
    const stopped = h.getProofCancel();
    const tail = unparsed ? ` · ${unparsed} 段结果无法解析` : '';
    const note = failure
      ? `中断于第 ${checked + 1} 段：${failure}`
      : stopped
        ? `已停止，检查了 ${checked}/${total} 段，共发现 ${foundCount} 处${tail}`
        : `已检查全部 ${total} 段，共发现 ${foundCount} 处${tail}`;
    h.setProofNote(note);
    h.setProofComplete(!failure && !stopped);
    if (!failure && !stopped) h.setProofResume(0);
    h.paintButtons();
    h.renderProofread();
    h.schedulePersist();
    if (failure) h.fbEnd('error', `校对中断：${failure}`, (checked / total) * 100);
    else if (stopped) h.fbEnd('error', `已停止 · 检查 ${checked}/${total} 段 · 发现 ${foundCount} 处`, (checked / total) * 100);
    else {
      h.fbEnd('done', `校对完成 · ${total} 段 · ${foundCount ? `发现 ${foundCount} 处` : '没有发现明显疑点'}`);
      h.toast(foundCount ? `校对完成：发现 ${foundCount} 处，请在下方逐条确认` : '校对完成，没有找到明显疑点');
    }
    emitBus('sp:transcribe-ai-progress', {
      kind: 'proofread',
      phase: failure ? 'error' : stopped ? 'cancelled' : 'done',
      checked,
      total,
      foundCount,
    });
  }
}

export function applyProofIssue(index: number, replacement: string) {
  const proofIssues = h.getProofIssues();
  const issue = proofIssues[index];
  if (!issue) return;
  const editor = h.$('tr-text');
  const current = editor.value;
  if (current.slice(issue.start, issue.end) !== issue.text) return h.toast('这处原文已变化，请重新运行校对');
  const delta = replacement.length - issue.text.length;
  editor.value = current.slice(0, issue.start) + replacement + current.slice(issue.end);
  h.getProofDrafts().delete(issue.id);
  h.shiftProofState(issue.start, issue.end, delta);
  h.setProofTextSnapshot(editor.value);
  h.schedulePersist();
  h.renderProofread();
  h.toast(`已改为「${replacement}」；其他同词位置保持不变`);
}

export async function recommendProofIssue(issue: Issue) {
  if (h.getRunning() || summarizing) return h.toast('AI 正在处理别的任务，等它结束后再点');
  await h.loadKeyState();
  const aiState = h.getAiState();
  const vendor = h.curVendor();
  if (!(await h.ensureKey(vendor))) return;
  const text = h.$('tr-text').value;
  if (text.slice(issue.start, issue.end) !== issue.text) return h.toast('这处原文已变化，请重新运行校对');
  const label = aiState?.[vendor as import('./ai-settings.js').Vendor]?.label || h.VENDOR_LABEL[vendor] || 'AI';
  const id = issue.id;
  const find = () => h.getProofIssues().find((x) => x.id === id);
  const rejected = [...new Set([issue.suggestion, ...(issue.cands || []).map((c) => c.text)].filter((s) => s && s !== '请听原音核实'))];
  const user = [
    `前文：${text.slice(Math.max(0, issue.start - 120), issue.start)}`,
    `疑点原文：「${issue.text}」`,
    `后文：${text.slice(issue.end, issue.end + 120)}`,
    issue.reason ? `之前标为疑点的理由：${issue.reason}` : '',
    rejected.length ? `已被否决的建议：${rejected.map((s) => `「${s}」`).join('、')}` : '',
  ].filter(Boolean).join('\n');
  issue.loading = true;
  issue.ok = false;
  emitBus('sp:transcribe-ai-progress', { kind: 'proofread-recommend', phase: 'start', issueId: id });
  h.fbBegin(`${label} 正在推荐改法…`);
  const task = runAuxAi(user, RECOMMEND_PROMPT, vendor, () => h.fbSet({ waiting: false, pct: 60 }));
  h.renderProofread();
  try {
    const raw = await task;
    const s = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    let obj: {ok?: boolean; candidates?: (string | {text: string; reason?: string})[]} | null = null;
    try { obj = a >= 0 && b > a ? JSON.parse(s.slice(a, b + 1)) : null; } catch { obj = null; }
    if (!obj) throw new Error('AI 返回的格式无法解析，请再点一次');
    const seen = new Set(rejected.concat([issue.text]));
    const cands = [];
    for (const c of Array.isArray(obj.candidates) ? obj.candidates : []) {
      const t = String(typeof c === 'string' ? c : c?.text || '').trim();
      if (!t || t.length > 80 || seen.has(t)) continue;
      seen.add(t);
      cands.push({ text: t, reason: String((c as {reason?: string})?.reason || '').trim() });
      if (cands.length >= 3) break;
    }
    const it = find();
    if (it) {
      it.cands = cands;
      it.ok = !cands.length && obj.ok === true;
    }
    h.fbEnd('done', cands.length ? `已推荐 ${cands.length} 种改法` : obj.ok === true ? 'AI 认为原文没问题' : 'AI 没有更好的建议');
    if (!cands.length && obj.ok !== true) h.toast('AI 没有给出新的改法，可以听原音后自己填，或忽略这条');
    emitBus('sp:transcribe-ai-progress', { kind: 'proofread-recommend', phase: 'done', issueId: id, count: cands.length });
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    h.fbEnd('error', msg === '已取消' ? '已停止' : msg);
    if (msg !== '已取消') h.toast('推荐失败：' + msg, 7000);
    emitBus('sp:transcribe-ai-progress', { kind: 'proofread-recommend', phase: 'error', message: msg });
  } finally {
    const it = find();
    if (it) it.loading = false;
    h.renderProofread();
    h.schedulePersist();
  }
}

export async function improvePrompt() {
  if (h.getRunning() || summarizing) return;
  const original = h.$('tr-prompt').value.trim();
  if (original.length < 20) return h.toast('提示词太短，请先写清楚用途和要求');
  await h.loadKeyState();
  const vendor = h.curVendor();
  if (!(await h.ensureKey(vendor))) return;
  emitBus('sp:transcribe-ai-progress', { kind: 'improve-prompt', phase: 'start' });
  h.fbBegin('AI 正在改进提示词…', Math.max(300, Math.round(original.length * 1.3)));
  try {
    const improved = (await runAuxAi(original, '请改进下面这段 AI 提示词，让任务目标、输出结构、事实边界和格式要求更清楚、可执行。保留原意，只输出改进后的完整提示词，不要解释。', vendor, (n) => h.fbChars(n))).trim();
    h.fbEnd('done', '提示词已改进');
    if (!improved) return h.toast('AI 没有返回改进后的提示词');
    if (await h.uiConfirm('AI 已生成改进版。确定替换当前提示词吗？原版不会被覆盖，可先取消并另存。', { title: '应用改进版提示词', okText: '替换提示词' })) {
      h.$('tr-prompt').value = improved;
      h.$('tr-preset').value = 'custom';
      h.lsSet(h.LS_PRESET, 'custom');
      h.lsSet(h.LS_PROMPT, improved);
      h.toast('提示词已更新；需要长期保留请点“保存为提示词”');
    }
    emitBus('sp:transcribe-ai-progress', { kind: 'improve-prompt', phase: 'done' });
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    h.fbEnd('error', msg === '已取消' ? '已停止' : msg);
    if (msg !== '已取消') h.toast('提示词改进失败：' + msg, 7000);
    emitBus('sp:transcribe-ai-progress', { kind: 'improve-prompt', phase: 'error', message: msg });
  }
}

export { PROOF_PROMPT, PROOF_CHUNK_CHARS, RECOMMEND_PROMPT };