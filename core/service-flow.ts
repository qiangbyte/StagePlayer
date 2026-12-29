import type {ProgramEvent, ProgramItem, StoredItem} from './program-store.js';
import type {ServiceHost} from './program.js';
import type {Proof} from './service-batch.js';
import type {Draft} from './service-drafts.js';
interface Mask extends HTMLDivElement {batch(paths?: string[]): Promise<void>}
interface Selection {items: StoredItem[]; warnings: string[]; proof: Proof[]}
import {
  kinds, getServiceKinds, kindLabel, partsForKind, isWorshipPart, isSermonPart, mergeCreedDraft,
  nextDate, availableDate, previous, inherited, fixedPartSources, replacePart, serviceProgress, serviceDateWarning, servicePreparation,
  normalizeSession, formatServiceName, sameDayServices, hasDuplicateService, suggestNextSession,
} from './service-plan.js';
import { invoke, esc, toast, fileName, pickFiles, detectMediaType } from './util.js';
import { ensureLocalMedia } from './media-vault.js';
import { runImport, documentPhase } from './import-progress.js';
import { captionReadiness } from './lan-caption.js';
import { on } from './sp-bus.js';
import { batchRows, reviewBatch, inspectLyrics, openProof } from './service-batch.js';
import { draftShelf } from './service-drafts.js';
import {loadFixedDecks,fillFixedDecks} from './service-defaults.js';
import { defaultPrayer, previewPrayer } from './service-prayer.js';
import { openSongListBuilder } from './service-songlist.js';
import { openServiceTemplateManager } from './service-templates-ui.js';

const $ = (id: string) => document.getElementById(id)!;
const last: Record<string, string> = {};
export function dropServiceFiles(paths: string[]) {
  const mask = $('service-modal') as Mask;
  if (!mask) return false;
  if (!($('svc-smart') as HTMLInputElement).disabled && !document.querySelector<HTMLElement>('dialog[open]')) mask.batch(paths);
  return true;
}
const shortNames: Record<string,string> = { worship:'敬拜', creed:'信经', welcome:'欢迎', offering:'奉献' };
let h: ServiceHost;
function stageItems(ev: ProgramEvent) {
  return h.splitAudio() ? ev.items.filter(i=>i.type !== 'audio') : ev.items;
}

function afterSermonPage(items: ProgramItem[], active: ProgramItem | null) {
  if (!isSermonPart(active?.servicePart)) return null;
  const index = items.findIndex(i=>i.id===active!.id);
  const next = index >= 0 ? items[index+1] : null;
  return next && next.servicePart !== active!.servicePart ? next : null;
}
export function reviewServicePart(eventId: string, key: 'notice' | 'pending') {
  const ev = h?.current();
  if (!ev?.service || ev.id !== eventId) return toast('当前聚会已改变，请重新自检');
  if (guard()) return toast(guard()!);
  prepare(ev, key);
}
function guard() {
  if (document.body.classList.contains('live-locked')) return '现场已锁定';
  if (h.loading()) return '节目加载中，请稍后再试';
}

function syncLabel() {
  const btn = $('service-sync');
  if (!btn) return;
  const {running,clients,ready} = captionReadiness();
  btn.textContent = clients ? '字幕就绪 '+ready+'/'+clients : running ? '等待从机连接' : '从机设置';
  btn.classList.toggle('connected', !!clients && ready === clients);
  btn.classList.toggle('attention', !!clients && ready !== clients);
  btn.title = clients ? '已跟随并打开输出窗的绿幕从机数 / 连接数。点击打开从机设置' : '主控同步歌词，请在从机选择绿幕字幕';
}

export function initServiceFlow(host: ServiceHost) {
  h = host;
  $('scene-tabs').onclick = async e => {
    if (guard()) return toast(guard()!);
    if ((e.target as HTMLElement).id === 'service-new') return prepare();
    const mode = (e.target as HTMLElement).dataset.scene;
    if (!mode || !!h.current()?.service === (mode === 'service')) return;
    const list = h.events().filter(ev => !!ev.service === (mode === 'service'));
    const target = list.find(ev => ev.id === last[mode]) || list.at(-1);
    if (target && !(await h.confirmSwitch())) return;
    if (target) h.select(target.id!);
    else if (mode === 'service') prepare();
    else $('pg-new').click();
  };
  $('service-strip').onclick = e => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn) return;
    if (btn.id === 'service-check') {
      $('pg-preshow-check-quick').click();
      return;
    }
    if (btn.id === 'service-sync') {
      // 外层 document 点击会关闭设置，原始点击不能再冒泡。
      e.stopPropagation();
      if ($('settings-pop').classList.contains('hidden')) $('btn-settings').click();
      document.querySelector<HTMLElement>('[data-pop-tab="audio"]')?.click();
      document.querySelector<HTMLElement>('[data-lan-scene="lan"]')?.click();
      return;
    }
    const ev = h.current();
    if (!ev?.service) return;
    if (btn.id === 'service-continue') {
      btn.blur();
      if (h.loading()) return toast('节目加载中，请稍后再试');
      const target = afterSermonPage(stageItems(ev), h.active());
      if (!target || target.id !== btn.dataset.target) return paintService();
      return h.jump(target, e.altKey);
    }
    const key = btn.dataset.part;
    const item = key && ev.items.find(i => i.servicePart === key);
    if (item) { btn.blur(); return h.jump(item, e.altKey); }
    if (guard()) return toast(guard()!);
    prepare(ev, key);
  };
  on('sp:caption-readiness', syncLabel);
  document.addEventListener('sp:standby-changed', paintService);
  $('pg-standby-mode').addEventListener('click', () => queueMicrotask(paintService));
  paintService();
}

export function paintService() {
  if (!h) return;
  const ev = h.current();
  const mode = ev?.service ? 'service' : 'activity';
  if (ev) last[mode] = ev.id!;
  for (const b of $('scene-tabs').querySelectorAll<HTMLElement>('[data-scene]')) {
    b.setAttribute('aria-pressed', String(mode === b.dataset.scene));
  }
  const strip = $('service-strip');
  strip.classList.toggle('hidden', !ev?.service);
  if (!ev?.service) return;
  const activeParts = partsForKind(ev.service!.kind, ev.service!.parts);
  const kName = kindLabel(ev.service!.kind, ev.service!.kindName);
  const sessionTag = normalizeSession(ev.service!.session);
  const editLabel = sessionTag ? `${kName} · ${sessionTag}` : kName;
  const item = h.active();
  const active = item?.servicePart;
  const stagedId = h.staged().id;
  const staged = stagedId && ev.items.find(i => i.id === stagedId)?.servicePart;
  const counts = activeParts.map(([key]) => ev.items.filter(i => i.servicePart === key).length);
  const sig = JSON.stringify([ev.id, ev.service!.kind, editLabel, activeParts.map(p => p[0] + p[1]), active, staged, h.standby(), counts]);
  const items = stageItems(ev);
  const progress = serviceProgress(items, item?.id, activeParts);
  const target = afterSermonPage(items, item);
  function paintProgress() {
    $('service-progress').textContent = $('service-progress').title = progress;
    const btn = $('service-continue');
    btn.hidden = !target;
    if (!target) return;
    btn.dataset.target = target.id as string;
    btn.textContent = h.standby() ? '预选下一项' : '切到下一项';
    btn.title = (target.name || '进入下一项') + ' · Alt+单击仅预选';
  }
  if (strip.dataset.sig === sig) {
    paintProgress();
    return;
  }
  strip.dataset.sig = sig;
  strip.innerHTML = `<button id="service-edit" title="调整${esc(editLabel)}聚会流程">${esc(editLabel)}<span> · 调整流程</span></button>
    <output id="service-progress"></output>
    <button id="service-continue" hidden></button>
    <button id="service-check" title="检查聚会流程、证道页序、从机字幕、素材和设备"><span>聚会</span>自检</button>
    <button id="service-sync"></button>
    <div class="svc-steps" role="group" aria-label="聚会环节">${activeParts.map(([key, title], n) => {
      const count = counts[n];
      const pending = staged === key;
      const action = h.standby() ? '单击预选开头' : '单击播放开头，Alt+单击仅预选';
      const hint = count ? title+' · '+count+' 项 · '+(pending ? '已预选 · ' : '')+action : '筹备'+title;
      const combined = key==='creed' && Object.hasOwn(kinds,ev.service!.kind);
      return `<button data-part="${esc(key)}" class="${active === key ? 'current' : count ? '' : 'missing'}${pending ? ' is-standby' : ''}${combined ? ' svc-combined' : ''}"
        aria-current="${active === key ? 'step' : 'false'}" title="${esc(hint)}" aria-label="${esc(hint)}">
        <span>${esc(title)}</span><span class="svc-short">${esc(combined ? '信经·欢迎' : shortNames[key] || title)}</span>
        <small>${pending ? '预选' : count || (key==='notice' ? '跳过':'＋')}</small></button>`;
    }).join('')}</div>`;
  paintProgress();
  syncLabel();
  strip.querySelector<HTMLElement>('.current')?.scrollIntoView({block:'nearest',inline:'nearest'});
}

async function choose(key: string, assigned?: string[], progress?: import('./import-progress.js').Progress, offset = 0): Promise<Selection | null | undefined> {
  const worship = isWorshipPart(key);
  const files = assigned || await pickFiles(worship ? ['ppt','pptx'] : ['ppt','pptx','pdf','jpg','jpeg','png'],
    worship ? '选择敬拜 PPT，可多选并按顺序提取歌词' : '选择环节文件');
  if (!files.length) return;
  if (!progress) {
    return runImport(worship ? '正在导入敬拜歌词' : '正在导入聚会素材',files,p => choose(key,files,p));
  }
  const out = [];
  const seen = new Set<string>();
  const seenMedia = new Set<string>();
  const warnings = [];
  const proof = [];
  for (const [index,file] of files.entries()) {
    progress.file(offset+index,'正在复制到素材库…');
    const ext = fileName(file).split('.').pop()?.toLowerCase() || '';
    const detected = detectMediaType(file);
    const type = detected || (worship && ext === 'ppt' ? 'ppt' : null);
    if (!type) {
      throw new Error(ext === 'ppt'
        ? `${fileName(file)} 是旧版 .ppt 格式，当前环节仅支持 .pptx / .pdf，请先另存为 .pptx`
        : `暂不支持该文件格式：${fileName(file)}`);
    }
    const path = await ensureLocalMedia(file, type);
    progress.stage(worship ? '正在识别诗歌与经文…' : documentPhase(type));
    if (worship) {
      const {readPptLyrics} = await import('./ppt-lyrics-import.js');
      const deck = await readPptLyrics(path, {seen, originalPath:file, proof:true});
      if (!deck) {
        warnings.push(fileName(file) + ' 重复，已跳过');
        continue;
      }
      if (deck.emptyPages.length) {
        warnings.push(fileName(file) + ' 第 ' + deck.emptyPages.join('、') + ' 页无可提取文字');
      }
      const {songs} = deck;
      proof.push(...inspectLyrics(path,deck as Required<typeof deck>,deck.groups!));
      for (const song of songs) out.push({id:h.genId(), type:'lyrics' as const, name:song.title, draftSong:song});
    } else {
      const mediaKey = path.replace(/\\/g, '/').toLowerCase();
      if (seenMedia.has(mediaKey)) {
        warnings.push(fileName(file) + ' 重复，已跳过');
        continue;
      }
      seenMedia.add(mediaKey);
      const items = await h.buildMediaItems(path, type);
      if (!items.length) throw new Error(fileName(file)+' 无法读取，原环节已保留');
      out.push(...items);
    }
  }
  return {items:out, warnings, proof};
}

function prepare(edit?: ProgramEvent | null, focusKey?: string) {
  if ($('service-modal')) return;
  const mask = document.createElement('div') as Mask;
  mask.id = 'service-modal';
  mask.className = 'sp-modal-mask';
  mask.innerHTML = `<div class="sp-modal-card svc-card" tabindex="-1" role="dialog" aria-modal="true" aria-label="${edit ? '调整流程' : '筹备聚会'}">
    <header><strong>${edit ? '调整流程' : '筹备聚会'}</strong>
      <select id="svc-kind" aria-label="聚会类型"></select>
      ${edit ? '' : '<button type="button" id="svc-tpl-mgr" class="svc-tpl-btn" title="新建或编辑自定义聚会流程模板（如周三祷告会、圣诞特会）">＋ 模板</button>'}
      <input id="svc-date" aria-label="聚会日期" type="date">
      <input id="svc-session" class="svc-session-inp" type="text" list="svc-session-opts" maxlength="12" placeholder="场次（如第一堂）" title="同一天办多场时填写，如：第一堂、第二堂、上午场、下午场" />
      <datalist id="svc-session-opts">
        <option value="第一堂"></option>
        <option value="第二堂"></option>
        <option value="第三堂"></option>
        <option value="上午场"></option>
        <option value="下午场"></option>
        <option value="晚场"></option>
      </datalist>
      <button data-role="cancel" aria-label="关闭" title="关闭并保留选材草稿">✕</button>
    </header>
    <div id="svc-resume" hidden>
      <span></span><button id="svc-restore">恢复草稿</button><button id="svc-discard">丢弃</button>
    </div>
    <div class="svc-tools">
      <div id="svc-progress" role="status"></div><progress id="svc-meter" aria-label="必备环节完成进度"></progress>
      <button id="svc-songlist" title="直接粘贴微信歌单，自动匹配 8.5 万首诗歌库 + 经文并填入敬拜环节">粘贴歌单</button>
      <button id="svc-smart" title="也可以把本周文件一起拖进此窗口">批量识别文件</button>
      <button id="svc-proof-open" hidden></button>
      <button id="svc-filter" aria-pressed="false" title="只列出待添加、文件缺失和通知待核对的环节"></button>
    </div>
    <div class="svc-body">
    <select id="svc-history" aria-label="从历史聚会复用固定环节和通知" hidden></select>
    <p id="svc-source"></p>
    <div id="svc-sameday-bar" class="svc-sameday-bar" hidden></div>
    <p id="svc-date-warning" role="status" hidden></p>
    <div id="svc-list"></div>
    <div id="svc-notice" hidden>
      <span></span><button type="button" id="svc-review"></button>
    </div>
    <p id="svc-warnings" role="status" hidden></p>
    <p>敬拜 PPT 将提取为歌词，纯图片页会跳过。请在从机设置绿幕字幕。证道翻页到末页停留。</p>
    </div>
    <footer><span id="svc-info" role="status"></span><button id="svc-save" aria-keyshortcuts="Control+Enter" title="Ctrl+Enter 保存">${edit ? '保存调整' : '创建聚会'}<kbd>Ctrl ↵</kbd></button></footer>
    </div>`;
  document.body.append(mask);
  const kind = mask.querySelector<HTMLSelectElement>('#svc-kind')!;
  const date = mask.querySelector<HTMLInputElement>('#svc-date')!;
  const session = mask.querySelector<HTMLInputElement>('#svc-session')!;
  const refillKinds = (prefer?: string) => {
    const allKinds = getServiceKinds();
    if (edit?.service?.kind && !Object.hasOwn(allKinds, edit.service!.kind)) {
      allKinds[edit.service!.kind] = edit.service!.kindName || kindLabel(edit.service!.kind);
    }
    kind.innerHTML = Object.entries(allKinds).map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('');
    if (prefer && Object.hasOwn(allKinds, prefer)) kind.value = prefer;
    else if (!Object.hasOwn(allKinds, kind.value)) kind.value = 'sunday';
  };
  const initKind = (edit || h.current())?.service?.kind || 'sunday';
  refillKinds(initKind);
  date.value = edit?.service!.date || availableDate(h.events(), kind.value);
  session.value = normalizeSession(edit?.service?.session);
  let sessionEdited = !!edit;
  const activeParts = () => partsForKind(kind.value, edit?.service?.parts);
  const worshipPartKey = () => activeParts().find(([k]) => isWorshipPart(k))?.[0] || '';
  // 在同一筹备窗口内往返切换时，文件、日期、通知确认分别跟随各自的聚会类型。
  const drafts = new Map<string,Draft>();
  const shelf = draftShelf(edit);
  let defaults=new Map<string,ProgramItem[]>();
  const skippedDefaults=Array.isArray(edit?.service?.skippedDefaults)?edit.service.skippedDefaults:[];
  const prayer = defaultPrayer(h.genId());
  const history = $('svc-history') as HTMLSelectElement;
  let proofByPart = new Map<string,Proof[]>(), warningsByPart = new Map<string,string[]>(), baseId = '', touched = false;
  const allProofs = () => [...proofByPart.entries()].filter(([k]) => changes.get(k)?.length).flatMap(([, arr]) => arr);
  const allWorshipWarnings = () => [...warningsByPart.entries()].filter(([k]) => changes.get(k)?.length).flatMap(([, arr]) => arr);
  function reuseCandidates() {
    const evs = h.events();
    const order = new Map(evs.map((e, i) => [e.id, i]));
    return evs
      .filter((e) => e.id !== edit?.id && e.service?.kind === kind.value && e.service!.date! <= date.value)
      .sort((a, b) => b.service!.date!.localeCompare(a.service!.date!) || (order.get(b.id)! - order.get(a.id)!));
  }
  function baseEvent() {
    const list = reuseCandidates();
    const base = baseId && list.find((e) => e.id === baseId);
    return base || list[0] || previous(h.events(), kind.value, date.value);
  }
  const originalReview = edit?.service!.noticeReviewed ? date.value : '';
  const originalSession = normalizeSession(edit?.service?.session);
  let currentKind = kind.value;
  let changes = new Map<string,StoredItem[]>(), reviewedDate = originalReview;
  let onlyPending = focusKey === 'pending';
  const notice = $('svc-notice');
  const filter = $('svc-filter') as HTMLButtonElement;
  const card = mask.querySelector<HTMLElement>('.svc-card')!;
  function keepFocus() {
    const active = document.activeElement as HTMLButtonElement;
    if (mask.isConnected && (active === document.body || (card.contains(active) && (active.disabled || !active.getClientRects().length)))) {
      card.focus({preventScroll:true});
    }
  }
  function snapshot() {
    return {
      date: date.value,
      combinedCreed: true,
      session: normalizeSession(session.value),
      changes,
      worshipWarnings: [...warningsByPart],
      reviewedDate,
      source: noticeSource(),
      proof: [...proofByPart],
      baseId,
      touched,
    };
  }
  function dirty(state: Draft) {
    return state.changes.size > 0 || state.reviewedDate !== originalReview || !!state.baseId
      || (!!edit && state.session !== originalSession);
  }
  function rememberDrafts(saved: boolean) {
    drafts.set(currentKind, snapshot());
    let retained = false;
    for (const [key,state] of drafts) {
      if (saved && key === currentKind) {
        const stored = shelf.get(key);
        if (stored && stored.date === state.date && normalizeSession(stored.session) === state.session) {
          shelf.delete(key);
        }
      } else if (dirty(state)) {
        shelf.set(key, state);
        retained = true;
      }
    }
    return retained;
  }
  function loadDraft(state?: Draft) {
    date.value = state?.date ?? availableDate(h.events(), currentKind);
    session.value = state?.session ?? '';
    sessionEdited = !!state?.session;
    const rawProof: [string, Proof[]][] | Proof[] = state?.proof || [];
    proofByPart = new Map<string,Proof[]>(Array.isArray(rawProof[0]) ? rawProof as [string, Proof[]][] : (rawProof.length ? [['worship', rawProof as Proof[]]] : []));
    const rawWarn: [string, string[]][] | string[] = state?.worshipWarnings || [];
    warningsByPart = new Map<string,string[]>(Array.isArray(rawWarn[0]) ? rawWarn as [string, string[]][] : (rawWarn.length ? [['worship', rawWarn as string[]]] : []));
    baseId = state?.baseId || '';
    touched = !!state?.touched;
    changes = state?.changes || new Map();
    if (!state?.combinedCreed && Object.hasOwn(kinds,currentKind) && (changes.has('welcome') || changes.has('creed'))) {
      changes = mergeCreedDraft(changes, edit?.items ?? inherited(baseEvent(),h.genId,activeParts()));
    }
    reviewedDate = state && state.source === noticeSource() ? state.reviewedDate! : '';
    draw();
    mask.querySelector<HTMLElement>('.svc-body')!.scrollTop = 0;
  }
  function noticeSource() {
    if (changes.has('notice')) return '';
    if (edit) return edit.service!.noticeFrom || '';
    const base = baseEvent();
    if (!base) return '';
    if (base.service!.noticeFrom) return base.service!.noticeFrom;
    const bs = normalizeSession(base.service!.session);
    return bs && base.service!.date === date.value ? `${base.service!.date} · ${bs}` : (base.service!.date || '');
  }
  const info = $('svc-info');
  let fixedSources: Map<string, ProgramEvent> = new Map();
  function busy(on: boolean) {
    for (const b of mask.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>('button,select,input')) b.disabled = on || b.hasAttribute('data-empty');
    kind.disabled = date.disabled = !!edit || on;
    session.disabled = on;
    keepFocus();
  }
  function draft() {
    const base = baseEvent();
    const list = activeParts();
    const validKeys = new Set(list.map(([k]) => k));
    const hasDynamic = list.some(([k]) => isWorshipPart(k) || isSermonPart(k));
    fixedSources = edit ? new Map() : fixedPartSources(h.events(), kind.value, date.value, base);
    $('svc-source').textContent = edit ? edit.name : Object.hasOwn(kinds,kind.value)
      ? '信经与欢迎、乐意奉献保存后自动沿用，可随时替换。敬拜和证道每周单独添加。'
      : base ? `沿用 ${base.name} 的固定环节${hasDynamic ? '，敬拜和证道需重新添加。' : '。'}`
      : '首次筹备可分次保存。下次会沿用固定环节和通知。';
    let items: StoredItem[] = edit ? edit.items : inherited(base,h.genId,list);
    for (const [key, source] of fixedSources) {
      if (source === base || changes.has(key) || !validKeys.has(key)) continue;
      const pages = inherited(source, h.genId, list.filter(([k]) => k === key));
      items = replacePart(items, key, pages, list);
    }
    if (!edit && Object.hasOwn(kinds,kind.value) && !items.some(i=>i.servicePart==='prayer')) {
      items = replacePart(items,'prayer',[prayer],list);
    }
    if(Object.hasOwn(kinds,kind.value))items=fillFixedDecks(items,list,defaults,skippedDefaults);
    for (const [key,rowList] of changes) {
      if (validKeys.has(key)) items = replacePart(items,key,rowList,list);
    }
    return items;
  }
  let checkVersion = 0;
  let progress: ReturnType<typeof servicePreparation>;
  function showPending() {
    const {pending,ready,required} = progress;
    if (!pending.size) onlyPending = false;
    $('svc-progress').textContent = '必备环节 '+ready+' / '+required;
    ($('svc-meter') as HTMLProgressElement).max = required;
    ($('svc-meter') as HTMLProgressElement).value = ready;
    filter.textContent = onlyPending ? '显示全部 · 待办 '+pending.size : '只看待办 '+pending.size;
    filter.setAttribute('aria-pressed', String(onlyPending));
    filter.disabled = !pending.size;
    filter.toggleAttribute('data-empty', !pending.size);
    for (const row of $('svc-list').querySelectorAll<HTMLElement>('.svc-row')) {
      const key = row.dataset.key!;
      const task = pending.get(key);
      row.hidden = onlyPending && !task;
      row.classList.toggle('todo', !!task);
      row.querySelector<HTMLElement>('.svc-status')!.textContent = task || row.dataset.state!;
    }
    notice.hidden = !notice.dataset.source || (onlyPending && !pending.has('notice'));
  }
  async function checkFiles(items: StoredItem[], summary: string) {
    const version = ++checkVersion;
    const paths = [...new Set(items.map(i => i.path!).filter(Boolean))];
    info.textContent = summary;
    if (!paths.length) return;
    info.textContent = '正在检查文件…';
    const found = await invoke('existing_files', {paths}).catch(() => null);
    if (!mask.isConnected || version !== checkVersion) return;
    if (!Array.isArray(found)) {
      info.textContent = '无法检查文件，请在演前自检中确认';
      return;
    }
    const ok = new Set(found);
    const missing = paths.filter(path => !ok.has(path));
    if (!missing.length) { info.textContent = summary; return; }
    progress = servicePreparation(items, notice.dataset.review === 'yes', new Set(missing), activeParts());
    showPending();
    for (const row of mask.querySelectorAll<HTMLElement>('.svc-row')) {
      const lost = items.filter(i => i.servicePart === row.dataset.key && i.path && !ok.has(i.path));
      if (!lost.length) continue;
      const label = row.querySelector<HTMLElement>('.svc-name')!;
      label.textContent = '文件缺失 · ' + fileName(lost[0].path!);
      label.title = [...new Set(lost.map(i => i.path))].join('\n');
      label.style.color = 'var(--c-ff5d6c)';
    }
    info.textContent = missing.length + ' 个文件缺失 · 请替换后再投屏，可先保存';
  }
  function draw() {
    const sources = edit ? [] : reuseCandidates();
    if (!sources.some(e=>e.id===baseId)) baseId = '';
    history.hidden = !sources.length;
    history.innerHTML = '<option value="">自动沿用最近一场</option>'+sources.map(e=>
      '<option value="'+esc(e.id)+'">复用 '+esc(e.name)+' · '+e.items.length+' 条</option>').join('');
    history.value = baseId;
    const sameDayBar = $('svc-sameday-bar');
    if (sameDayBar) {
      if (edit) {
        sameDayBar.hidden = true;
      } else {
        const nearest = nextDate(kind.value);
        const onNearest = sameDayServices(h.events(), kind.value, nearest);
        const onSelected = sameDayServices(h.events(), kind.value, date.value);
        if (onSelected.length) {
          sameDayBar.hidden = false;
          sameDayBar.innerHTML = `<span>${esc(date.value)} 已有 ${onSelected.length} 场（${esc(onSelected.map(e => normalizeSession(e.service?.session) || '默认场').join('、'))}），可设「场次」同日再建一场，并自动复用固定环节</span>`;
        } else if (onNearest.length && date.value !== nearest) {
          const nextSug = suggestNextSession(h.events(), kind.value, nearest);
          sameDayBar.hidden = false;
          sameDayBar.innerHTML = `<span>${esc(nearest)} 已有 ${onNearest.length} 场</span><button type="button" id="svc-add-sameday" data-date="${esc(nearest)}" data-session="${esc(nextSug)}">＋ 在 ${esc(nearest)} 加一场（${esc(nextSug)}）</button>`;
        } else {
          sameDayBar.hidden = true;
        }
      }
    }
    const items = draft();
    if (dirty(snapshot())) {
      touched = true;
      shelf.set(currentKind,snapshot());
    } else if (touched) {
      shelf.delete(currentKind);
      touched = false;
    }
    const list = activeParts();
    const wKey = worshipPartKey();
    const songlistBtn = $('svc-songlist');
    if (songlistBtn) songlistBtn.hidden = !wKey;
    const proofsNow = allProofs();
    const review = $('svc-proof-open');
    review.hidden = !proofsNow.length;
    review.textContent = '校对 '+proofsNow.length+' 页 · '+proofsNow.filter(p=>p.reason).length+' 提醒';
    const resume = shelf.get(currentKind);
    $('svc-resume').hidden = !resume || dirty(snapshot());
    if (resume) $('svc-resume').querySelector('span')!.textContent =
      kindLabel(currentKind, edit?.service?.kindName)+' '+resume.date+(resume.session ? ' · '+resume.session : '')+' · 上次未保存的草稿'+(shelf.localOnly?'（仅本窗口）':'');
    const dateWarning = serviceDateWarning(kind.value,date.value);
    $('svc-date-warning').hidden = !dateWarning;
    $('svc-date-warning').textContent = dateWarning;
    const source = noticeSource();
    const reviewed = !!date.value && reviewedDate === date.value;
    notice.dataset.source = items.some(i=>i.servicePart==='notice') ? source : '';
    notice.dataset.review = notice.dataset.source && !reviewed ? 'yes' : 'no';
    notice.classList.toggle('reviewed',reviewed);
    notice.querySelector('span')!.textContent = '通知来自 '+source+(reviewed ? ' · 已确认本周沿用' : ' · 请核对本周是否有更新');
    $('svc-review').textContent = reviewed ? '撤销确认' : '确认沿用';
    const warnNow = allWorshipWarnings();
    const warning = $('svc-warnings');
    warning.hidden = !warnNow.length;
    warning.textContent = warnNow.join('。');
    progress = servicePreparation(items, notice.dataset.review === 'yes', new Set(), list);
    $('svc-list').innerHTML = list.map(([key,title,hint],n) => {
      const group = items.filter(i => i.servicePart === key);
      const count = group.length;
      const worship = isWorshipPart(key);
      const sermon = isSermonPart(key);
      let label;
      let countText = '';
      if (!count) {
        label = key === 'notice' ? '本次跳过' : worship ? '选择敬拜 PPT 或点上方「粘贴歌单」' :
          sermon ? '选择本周证道文稿' : '选择文件';
      } else if (worship) {
        const names = [];
        const seenSong = new Set<StoredItem['id']>();
        let pages = 0;
        for (const it of group) {
          const songKey = it.draftSong ? `draft:${it.id}` : (it.songId || it.id);
          if (!seenSong.has(songKey)) {
            seenSong.add(songKey);
            const base = it.draftSong?.title
              || String(it.name || '歌词').replace(/\s*·\s*(歌名|歌名页|T\s*封面|T\s*歌名页|第\d+段|V\d*\s*主歌|C\d*\s*副歌|经文\s*\d*).*$/i, '');
            names.push(base);
          }
          if (it.draftSong) {
            const p = Math.max(1, Number(it.draftSong.pages) || 1);
            pages += it.draftSong.source === 'ppt-bible' ? p : (p + 1);
          } else {
            pages += 1;
          }
        }
        label = names.join('、');
        countText = `${names.length} 项 · ${pages} 页`;
      } else {
        label = [...new Set(group.map(i=>fileName(i.path || i.name || '未命名')))].join('、');
        countText = `${count} 页`;
      }
      const prayerRow = key==='prayer' && Object.hasOwn(kinds,kind.value);
      const builtin = prayerRow && count===1 && group[0].blankKind==='prayer';
      const defaultPages=Object.hasOwn(kinds,kind.value)&&defaults.get(key);
      const usingDefault=defaultPages&&count&&group[0].path===defaultPages[0].path;
      const fixed = !usingDefault&&!changes.has(key) && fixedSources.get(key);
      if (fixed) label += ' · 来自 ' + (fixed.name || fixed.service?.date || '');
      const state = usingDefault?'默认':builtin ? '内置' : !count ? '已跳过' : changes.has(key) ? '已选' :
        fixed ? '自动沿用' :
        key === 'notice' && source && reviewed ? '已确认' : edit ? '已添加' : '沿用';
      const combined = key==='creed' && Object.hasOwn(kinds,kind.value);
      return `<div class="svc-row ${focusKey===key?'focus':''}${combined?' svc-combined':''}" data-key="${esc(key)}" data-state="${state}">
        <b>${String(n+1).padStart(2,'0')}</b><div><strong>${esc(title)}</strong><small>${esc(hint)}</small></div>
        <span class="svc-status"></span>${builtin
          ? '<button id="svc-prayer-view" title="仅预览，不切换大屏">太6:9-13 · 查看主祷文</button>'
          : `<span class="svc-name" title="${esc(label)}">${esc(label)}</span>`}<small>${countText}</small>
        <button data-import="${esc(key)}" aria-label="${count?'替换':'添加'}${esc(title)}">${count?'替换':worship?'导入 PPT':'添加'}</button>
        ${defaultPages&&!count&&!changes.has(key)?`<button data-default="${esc(key)}">用默认</button>`:prayerRow && !changes.has(key)
          ? (builtin ? '<span></span>' : '<button id="svc-prayer-reset" title="恢复内置主祷文">默认</button>')
          : `<button data-clear="${esc(key)}" title="${changes.has(key)?'撤销本次对'+esc(title)+'的改动':key==='notice'?'本周跳过通知':'移除'+esc(title)}" ${count||changes.has(key)?'':'disabled data-empty'}>${changes.has(key)?'撤销':key==='notice'?'跳过':'移除'}</button>`}</div>`;
    }).join('');
    const noticeRow = $('svc-list').querySelector<HTMLElement>('[data-key="notice"]');
    if (noticeRow) noticeRow.after(notice);
    else notice.hidden = true;
    showPending();
    const missing = progress.required - progress.ready;
    const pendingText = [missing ? missing+' 个必备环节待添加' : '', progress.pending.has('notice') ? '通知待核对' : ''].filter(Boolean);
    checkFiles(items, pendingText.length ? pendingText.join(' · ')+' · 可先保存' : '必备环节已添加，文件检查通过');
  }
  kind.onchange = () => {
    drafts.set(currentKind, snapshot());
    currentKind = kind.value;
    loadDraft(drafts.get(currentKind));
  };
  date.onchange = () => {
    if (!edit) {
      const existing = sameDayServices(h.events(), kind.value, date.value);
      if (existing.length && (!sessionEdited || hasDuplicateService(h.events(), kind.value, date.value, session.value))) {
        session.value = suggestNextSession(h.events(), kind.value, date.value);
      } else if (!existing.length && !sessionEdited) {
        session.value = '';
      }
    }
    draw();
  };
  session.oninput = () => {
    sessionEdited = true;
  };
  session.onchange = draw;
  history.onchange = () => { baseId=history.value; reviewedDate=''; draw(); };
  function assign(key: string, selection: Selection) {
    changes.set(key,selection.items);
    if (isWorshipPart(key)) {
      if (selection.warnings?.length) warningsByPart.set(key, selection.warnings);
      else warningsByPart.delete(key);
      if (selection.proof?.length) proofByPart.set(key, selection.proof);
      else proofByPart.delete(key);
    }
  }
  mask.batch = async paths => {
    if (($('svc-smart') as HTMLInputElement).disabled || guard()) return;
    ++checkVersion;
    busy(true);
    try {
      const files = paths || await pickFiles(['ppt','pptx','pdf','png','jpg','jpeg'],'选择本周聚会文件，可多选');
      if (!files.length) return draw();
      info.textContent = '正在核对日期和重复文件…';
      const list = activeParts();
      const rows = await runImport('正在核对本周文件',files,p => batchRows(files,kind.value,date.value,list,p));
      if (!rows) return draw();
      const groups = await reviewBatch(rows,kind.value,date.value,new Set(draft().map(i=>i.servicePart!)),list);
      if (!groups) return draw();
      const selected = await runImport('正在导入聚会素材',[...groups.values()].flat(),async progress => {
        const selections = new Map<string, Selection>();
        let offset = 0;
        for (const [key,paths] of groups) {
          selections.set(key,(await choose(key,paths,progress,offset))!);
          offset += paths.length;
        }
        return selections;
      });
      if (!selected) return draw();
      for (const [key,selection] of selected) assign(key,selection);
      onlyPending=false;
      draw();
    } catch(err) {
      info.textContent = '本批未应用 · '+((err as Error).message||err);
    } finally { busy(false); }
  };
  mask.onkeydown = e => {
    if (e.key === 'Tab') {
      const controls = [...card.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>('button:enabled,select:enabled,input:enabled')].filter(b => b.getClientRects().length);
      const edge = e.shiftKey ? controls[0] : controls.at(-1);
      if (e.target === card || e.target === edge) {
        e.preventDefault();
        (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }
      return;
    }
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) $('svc-save').click();
  };
  mask.onclick = async e => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn || btn.disabled) return;
    if (btn.id==='svc-add-sameday') {
      date.value = btn.dataset.date || date.value;
      session.value = btn.dataset.session || suggestNextSession(h.events(), kind.value, date.value);
      sessionEdited = true;
      baseId = '';
      draw();
      session.focus();
      session.select();
      return;
    }
    if (btn.id==='svc-smart') return mask.batch();
    if(btn.dataset.default&&defaults.has(btn.dataset.default)){
      changes.set(btn.dataset.default,defaults.get(btn.dataset.default)!);
      draw();return;
    }
    if (btn.id==='svc-prayer-view') return previewPrayer();
    if (btn.id==='svc-prayer-reset') {
      changes.set('prayer',[prayer]);
      draw();
      $('svc-prayer-view')?.focus();
      return;
    }
    if (btn.id==='svc-songlist') {
      const wKey = worshipPartKey();
      if (!wKey) return toast('当前流程模板没有敬拜环节');
      const { getLibrarySongsSnapshot } = await import('./lyrics-show.js');
      const catName = formatServiceName(kind.value, date.value || '', normalizeSession(session.value), edit?.service?.kindName);
      const songs = await openSongListBuilder({
        title: '粘贴歌单 · 批量生成敬拜环节',
        category: catName.trim(),
        confirmLabel: '填入敬拜环节',
        libSongs: getLibrarySongsSnapshot(),
      });
      if (!songs?.length) return;
      const items = songs.map((song) => ({ id: h.genId(), type: 'lyrics' as const, name: song.title, draftSong: song }));
      assign(wKey, { items, warnings: [], proof: [] });
      onlyPending = false;
      draw();
      toast(`已将 ${songs.length} 项诗歌/经文填入敬拜环节`);
      return;
    }
    if (btn.id==='svc-tpl-mgr') {
      const res = await openServiceTemplateManager(kind.value);
      if (res?.changed) {
        drafts.set(currentKind, snapshot());
        refillKinds(res.selectedId || kind.value);
        currentKind = kind.value;
        const nextDraft = drafts.get(currentKind);
        if (nextDraft) {
          const validKeys = new Set(activeParts().map(([k]) => k));
          for (const k of [...nextDraft.changes.keys()]) {
            if (!validKeys.has(k)) nextDraft.changes.delete(k);
          }
        }
        loadDraft(nextDraft);
      }
      return;
    }
    if (btn.id==='svc-proof-open') return openProof(allProofs());
    if (btn.dataset.role === 'cancel') {
      if (rememberDrafts(false)) toast(shelf.localOnly ? '空间不足 · 草稿仅保留在当前窗口' : '草稿已保存 · 重新打开同一聚会可恢复');
      return mask.remove();
    }
    if (btn === filter) {
      onlyPending = !onlyPending;
      showPending();
      mask.querySelector<HTMLElement>('.svc-body')!.scrollTop = 0;
      return;
    }
    if (btn.id === 'svc-restore' || btn.id === 'svc-discard') {
      const state = shelf.get(currentKind);
      if (btn.id === 'svc-discard') shelf.delete(currentKind);
      $('svc-resume').hidden = true;
      if (btn.id === 'svc-restore' && state) loadDraft(state);
      card.focus({preventScroll:true});
      return;
    }
    if (btn.id === 'svc-review') {
      reviewedDate = reviewedDate === date.value ? '' : date.value;
      draw();
      if (!notice.hidden) $('svc-review').focus({preventScroll:true});
      else keepFocus();
      return;
    }
    const key = btn.dataset.import || btn.dataset.clear!;
    if (btn.dataset.clear) {
      if (changes.has(key)) changes.delete(key);
      else changes.set(key, []);
      draw();
      const undo = mask.querySelector<HTMLButtonElement>(`[data-clear="${key}"]`);
      if (undo && !undo.disabled && undo.getClientRects().length) undo.focus({preventScroll:true});
      else keepFocus();
      return;
    }
    ++checkVersion;
    busy(true);
    try {
      if (key) {
        info.textContent = '正在读取文件…';
        const selection = await choose(key);
        if (selection) assign(key,selection);
        draw();
        return;
      }
      if (!date.value) throw new Error('请填写聚会日期');
      const sessVal = normalizeSession(session.value);
      if (hasDuplicateService(h.events(), kind.value, date.value, sessVal, edit?.id || '')) {
        throw new Error(sessVal
          ? `当天已有「${sessVal}」，请改用其他场次名（如「第二堂」「下午场」）`
          : '当天已有同类型聚会，请在上方「场次」填写区分（如「第二堂」「下午场」）');
      }
      if (!edit && !(await h.confirmSwitch())) return;
      const items = draft();
      const lyrics = items.filter(i=>i.draftSong);
      const lyricsModule = lyrics.length ? await import('./lyrics-show.js') : null;
      if (guard()) throw new Error(guard());
      if (edit && edit !== h.current()) throw new Error('当前场次已改变，请重新打开');
      if (edit && changes.has(h.active()?.servicePart!)) throw new Error('请先切离正在播放的环节');
      const kName = kindLabel(kind.value, edit?.service?.kindName);
      const name = formatServiceName(kind.value, date.value, sessVal, edit?.service?.kindName);
      const service: NonNullable<ProgramEvent['service']> = { ...edit?.service, kind: kind.value, date: date.value };
      if (sessVal) service.session = sessVal;
      else delete service.session;
      if (!Object.hasOwn(kinds, kind.value)) {
        service.kindName = kName;
        service.parts = activeParts().map((p) => [...p]);
      } else {
        delete service.kindName;
        delete service.parts;
        service.prayerInitialized = true;
        service.skippedDefaults=['creed','offering'].filter(k=>changes.has(k)?!changes.get(k)?.length:skippedDefaults.includes(k));
      }
      const source = noticeSource();
      if (source && items.some(i=>i.servicePart==='notice')) {
        service.noticeFrom = source;
        service.noticeReviewed = reviewedDate === date.value;
      } else {
        delete service.noticeFrom;
        delete service.noticeReviewed;
      }
      const nextEventName = edit
        ? (edit.name === formatServiceName(edit.service!.kind, edit.service!.date!, edit.service!.session, edit.service!.kindName) ? name : edit.name)
        : name;
      const commit = (finalItems: StoredItem[]) => h.commit({...(edit as (ProgramEvent & {id: string}) | null || {id:h.genId()}), name: nextEventName, service, items:finalItems as ProgramItem[]});
      if (lyrics.length) {
        const {saveServiceSongs, expandLyricSongToProgramItems} = lyricsModule!;
        saveServiceSongs(lyrics.map(i => ({...i.draftSong!, category:name})), songs => {
          const songByDraft = new Map(lyrics.map((i, n) => [i, songs[n]]));
          const expanded = [];
          for (const it of items) {
            const s = songByDraft.get(it);
            if (!s) {
              expanded.push(it);
              continue;
            }
            const extra = it.servicePart ? { servicePart: it.servicePart } : {};
            expanded.push(...expandLyricSongToProgramItems(s, h.genId, extra));
          }
          commit(expanded);
        });
      } else commit(items);
      const retained = rememberDrafts(true);
      mask.remove();
      toast(retained ? '已保存聚会 · 另一类型的草稿已暂存' : '已保存聚会 · 点击流程栏选择环节');
    } catch (err) {
      info.textContent = (err as Error).message || String(err);
    } finally {
      busy(false);
    }
  };
  draw();
  busy(true);
  info.textContent='正在检查聚会默认文稿…';
  void loadFixedDecks(h.buildMediaItems).then(decks=>{
    if(!mask.isConnected)return;
    defaults=decks;
    busy(false);
    draw();
  });
  (onlyPending ? mask.querySelector<HTMLElement>('.svc-row.todo button') : focusKey==='notice' && !notice.hidden ? $('svc-review') :
    mask.querySelector<HTMLElement>('.focus button') || (edit ? $('svc-save') : kind))!.focus();
}

