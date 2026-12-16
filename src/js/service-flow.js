import { parts, kinds, availableDate, previous, inherited, replacePart, serviceProgress, serviceDateWarning, servicePreparation } from './service-plan.js';
import { invoke, esc, toast, fileName, pickFiles, detectMediaType } from './util.js';
import { ensureLocalMedia } from './media-vault.js';
import { captionReadiness } from './lan-caption.js';
import { on } from './sp-bus.js';
import { batchRows, reviewBatch, inspectLyrics, openProof } from './service-batch.js';
import { draftShelf } from './service-drafts.js';

const $ = id => document.getElementById(id);
const last = {};
export function dropServiceFiles(paths) {
  const mask = $('service-modal');
  if (!mask) return false;
  if (!$('svc-smart').disabled && !document.querySelector('dialog[open]')) mask.batch(paths);
  return true;
}
const shortNames = { worship:'敬拜', creed:'信经', welcome:'欢迎', offering:'奉献' };
let h;
function stageItems(ev) {
  return h.splitAudio() ? ev.items.filter(i=>i.type !== 'audio') : ev.items;
}

function afterSermonPage(items, active) {
  if (active?.servicePart !== 'sermon') return null;
  const index = items.findIndex(i=>i.id===active.id);
  const next = index >= 0 ? items[index+1] : null;
  return next && next.servicePart !== 'sermon' ? next : null;
}
export function reviewServicePart(eventId, key) {
  const ev = h?.current();
  if (!ev?.service || ev.id !== eventId) return toast('当前聚会已改变，请重新自检');
  if (guard()) return toast(guard());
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

export function initServiceFlow(host) {
  h = host;
  $('scene-tabs').onclick = async e => {
    if (guard()) return toast(guard());
    if (e.target.id === 'service-new') return prepare();
    const mode = e.target.dataset.scene;
    if (!mode || !!h.current()?.service === (mode === 'service')) return;
    const list = h.events().filter(ev => !!ev.service === (mode === 'service'));
    const target = list.find(ev => ev.id === last[mode]) || list.at(-1);
    if (target && !(await h.confirmSwitch())) return;
    if (target) h.select(target.id);
    else if (mode === 'service') prepare();
    else $('pg-new').click();
  };
  $('service-strip').onclick = e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'service-check') {
      $('pg-preshow-check-quick').click();
      return;
    }
    if (btn.id === 'service-sync') {
      // 外层 document 点击会关闭设置，原始点击不能再冒泡。
      e.stopPropagation();
      if ($('settings-pop').classList.contains('hidden')) $('btn-settings').click();
      document.querySelector('[data-pop-tab="audio"]')?.click();
      document.querySelector('[data-lan-scene="lan"]')?.click();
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
    if (guard()) return toast(guard());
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
  if (ev) last[mode] = ev.id;
  for (const b of $('scene-tabs').querySelectorAll('[data-scene]')) {
    b.setAttribute('aria-pressed', String(mode === b.dataset.scene));
  }
  const strip = $('service-strip');
  strip.classList.toggle('hidden', !ev?.service);
  if (!ev?.service) return;
  const item = h.active();
  const active = item?.servicePart;
  const stagedId = h.staged().id;
  const staged = stagedId && ev.items.find(i => i.id === stagedId)?.servicePart;
  const counts = parts.map(([key]) => ev.items.filter(i => i.servicePart === key).length);
  const sig = JSON.stringify([ev.id, ev.service.kind, active, staged, h.standby(), counts]);
  const items = stageItems(ev);
  const progress = serviceProgress(items, item?.id);
  const target = afterSermonPage(items, item);
  function paintProgress() {
    $('service-progress').textContent = $('service-progress').title = progress;
    const btn = $('service-continue');
    btn.hidden = !target;
    if (!target) return;
    btn.dataset.target = target.id;
    btn.textContent = h.standby() ? '预选下一项' : '切到下一项';
    btn.title = (target.name || '进入下一项') + ' · Alt+单击仅预选';
  }
  if (strip.dataset.sig === sig) {
    paintProgress();
    return;
  }
  strip.dataset.sig = sig;
  strip.innerHTML = `<button id="service-edit" title="调整${kinds[ev.service.kind]}聚会流程">${kinds[ev.service.kind]}<span> · 调整流程</span></button>
    <output id="service-progress"></output>
    <button id="service-continue" hidden></button>
    <button id="service-check" title="检查聚会流程、证道页序、从机字幕、素材和设备"><span>聚会</span>自检</button>
    <button id="service-sync"></button>
    <div class="svc-steps" role="group" aria-label="聚会环节">${parts.map(([key, title], n) => {
      const count = counts[n];
      const pending = staged === key;
      const action = h.standby() ? '单击预选开头' : '单击播放开头，Alt+单击仅预选';
      const hint = count ? title+' · '+count+' 项 · '+(pending ? '已预选 · ' : '')+action : '筹备'+title;
      return `<button data-part="${key}" class="${active === key ? 'current' : count ? '' : 'missing'}${pending ? ' is-standby' : ''}"
        aria-current="${active === key ? 'step' : 'false'}" title="${hint}" aria-label="${hint}">
        <span>${title}</span><span class="svc-short">${shortNames[key] || title}</span>
        <small>${pending ? '预选' : count || (key==='notice' ? '跳过':'＋')}</small></button>`;
    }).join('')}</div>`;
  paintProgress();
  syncLabel();
  strip.querySelector('.current')?.scrollIntoView({block:'nearest',inline:'nearest'});
}

async function choose(key, assigned) {
  const worship = key === 'worship';
  const files = assigned || await pickFiles(worship ? ['ppt','pptx'] : ['ppt','pptx','pdf','jpg','jpeg','png'],
    worship ? '选择敬拜 PPT，可多选并按顺序提取歌词' : '选择环节文件');
  if (!files.length) return;
  const out = [];
  const seen = new Set();
  const warnings = [];
  const proof = [];
  for (const file of files) {
    const type = detectMediaType(file);
    const path = await ensureLocalMedia(file, type);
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
      proof.push(...inspectLyrics(path,deck,deck.groups));
      for (const song of songs) out.push({id:h.genId(), type:'lyrics', name:song.title, draftSong:song});
    } else {
      const items = await h.buildMediaItems(path, type);
      if (!items.length) throw new Error(fileName(file)+' 无法读取，原环节已保留');
      out.push(...items);
    }
  }
  return {items:out, warnings, proof};
}

function prepare(edit, focusKey) {
  if ($('service-modal')) return;
  const mask = document.createElement('div');
  mask.id = 'service-modal';
  mask.className = 'sp-modal-mask';
  mask.innerHTML = `<div class="sp-modal-card svc-card" tabindex="-1" role="dialog" aria-modal="true" aria-label="${edit ? '调整流程' : '筹备聚会'}">
    <header><strong>${edit ? '调整流程' : '筹备聚会'}</strong>
      <select aria-label="聚会类型">${Object.entries(kinds).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select>
      <input aria-label="聚会日期" type="date">
      <button data-role="cancel" aria-label="关闭" title="关闭并保留选材草稿">✕</button>
    </header>
    <div id="svc-resume" hidden>
      <span></span><button id="svc-restore">恢复草稿</button><button id="svc-discard">丢弃</button>
    </div>
    <div class="svc-tools">
      <div id="svc-progress" role="status"></div><progress id="svc-meter" aria-label="必备环节完成进度"></progress>
      <button id="svc-smart" title="也可以把本周文件一起拖进此窗口">批量识别文件</button>
      <button id="svc-proof-open" hidden></button>
      <button id="svc-filter" aria-pressed="false" title="只列出待添加、文件缺失和通知待核对的环节"></button>
    </div>
    <div class="svc-body">
    <select id="svc-history" aria-label="从历史聚会复用固定环节和通知" hidden></select>
    <p id="svc-source"></p>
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
  const kind = mask.querySelector('select');
  const date = mask.querySelector('input');
  kind.value = (edit || h.current())?.service?.kind || 'sunday';
  date.value = edit?.service.date || availableDate(h.events(), kind.value);
  // 在同一筹备窗口内往返切换时，文件、日期、通知确认分别跟随各自的聚会类型。
  const drafts = new Map();
  const shelf = draftShelf(edit);
  const history = $('svc-history');
  let proof = [], baseId = '', touched = false;
  function baseEvent() {
    const base = baseId && h.events().find(e=>e.id===baseId && e.service?.kind===kind.value && e.service.date<date.value);
    return base || previous(h.events(),kind.value,date.value);
  }
  const originalReview = edit?.service.noticeReviewed ? date.value : '';
  let currentKind = kind.value;
  let changes = new Map(), worshipWarnings = [], reviewedDate = originalReview;
  let onlyPending = focusKey === 'pending';
  const notice = $('svc-notice');
  const filter = $('svc-filter');
  const card = mask.querySelector('.svc-card');
  function keepFocus() {
    const active = document.activeElement;
    if (mask.isConnected && (active === document.body || (card.contains(active) && (active.disabled || !active.getClientRects().length)))) {
      card.focus({preventScroll:true});
    }
  }
  function snapshot() {
    return { date:date.value, changes, worshipWarnings, reviewedDate, source:noticeSource(), proof, baseId, touched };
  }
  function dirty(state) {
    return state.changes.size > 0 || state.reviewedDate !== originalReview || !!state.baseId;
  }
  function rememberDrafts(saved) {
    drafts.set(currentKind, snapshot());
    let retained = false;
    for (const [key,state] of drafts) {
      if (saved && key === currentKind) {
        if (shelf.get(key)?.date === state.date) shelf.delete(key);
      } else if (dirty(state)) {
        shelf.set(key, state);
        retained = true;
      }
    }
    return retained;
  }
  function loadDraft(state) {
    date.value = state?.date ?? availableDate(h.events(), currentKind);
    proof = state?.proof || [];
    baseId = state?.baseId || '';
    touched = !!state?.touched;
    changes = state?.changes || new Map();
    worshipWarnings = state?.worshipWarnings || [];
    reviewedDate = state && state.source === noticeSource() ? state.reviewedDate : '';
    draw();
    mask.querySelector('.svc-body').scrollTop = 0;
  }
  function noticeSource() {
    if (changes.has('notice')) return '';
    if (edit) return edit.service.noticeFrom || '';
    const base = baseEvent();
    return base?.service.noticeFrom || base?.service.date || '';
  }
  const info = $('svc-info');
  function busy(on) {
    for (const b of mask.querySelectorAll('button,select,input')) b.disabled = on || b.hasAttribute('data-empty');
    kind.disabled = date.disabled = !!edit || on;
    keepFocus();
  }
  function draft() {
    const base = baseEvent();
    $('svc-source').textContent = edit ? edit.name : base ? '沿用 '+base.name+' 的固定环节，敬拜和证道需重新添加。' : '首次筹备可分次保存。下次会沿用固定环节和通知。';
    let items = edit ? edit.items : inherited(base,h.genId);
    for (const [key,list] of changes) items = replacePart(items,key,list);
    return items;
  }
  let checkVersion = 0;
  let progress;
  function showPending() {
    const {pending,ready,required} = progress;
    if (!pending.size) onlyPending = false;
    $('svc-progress').textContent = '必备环节 '+ready+' / '+required;
    $('svc-meter').max = required;
    $('svc-meter').value = ready;
    filter.textContent = onlyPending ? '显示全部 · 待办 '+pending.size : '只看待办 '+pending.size;
    filter.setAttribute('aria-pressed', String(onlyPending));
    filter.disabled = !pending.size;
    filter.toggleAttribute('data-empty', !pending.size);
    for (const row of $('svc-list').querySelectorAll('.svc-row')) {
      const key = row.dataset.key;
      const task = pending.get(key);
      row.hidden = onlyPending && !task;
      row.classList.toggle('todo', !!task);
      row.querySelector('.svc-status').textContent = task || row.dataset.state;
    }
    notice.hidden = !notice.dataset.source || (onlyPending && !pending.has('notice'));
  }
  async function checkFiles(items, summary) {
    const version = ++checkVersion;
    const paths = [...new Set(items.map(i => i.path).filter(Boolean))];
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
    progress = servicePreparation(items, notice.dataset.review === 'yes', new Set(missing));
    showPending();
    for (const row of mask.querySelectorAll('.svc-row')) {
      const lost = items.filter(i => i.servicePart === row.dataset.key && i.path && !ok.has(i.path));
      if (!lost.length) continue;
      const label = row.querySelector('.svc-name');
      label.textContent = '文件缺失 · ' + fileName(lost[0].path);
      label.title = [...new Set(lost.map(i => i.path))].join('\n');
      label.style.color = 'var(--c-ff5d6c)';
    }
    info.textContent = missing.length + ' 个文件缺失 · 请替换后再投屏，可先保存';
  }
  function draw() {
    const sources = edit ? [] : h.events().filter(e=>e.service?.kind===kind.value && e.service.date<date.value)
      .sort((a,b)=>b.service.date.localeCompare(a.service.date));
    if (!sources.some(e=>e.id===baseId)) baseId = '';
    history.hidden = !sources.length;
    history.innerHTML = '<option value="">自动沿用最近一场</option>'+sources.map(e=>
      '<option value="'+esc(e.id)+'">复用 '+esc(e.name)+' · '+e.items.length+' 条</option>').join('');
    history.value = baseId;
    const items = draft();
    if (dirty(snapshot())) {
      touched = true;
      shelf.set(currentKind,snapshot());
    } else if (touched) {
      shelf.delete(currentKind);
      touched = false;
    }
    const review = $('svc-proof-open');
    review.hidden = !changes.get('worship')?.length || !proof.length;
    review.textContent = '校对 '+proof.length+' 页 · '+proof.filter(p=>p.reason).length+' 提醒';
    const resume = shelf.get(currentKind);
    $('svc-resume').hidden = !resume || dirty(snapshot());
    if (resume) $('svc-resume').querySelector('span').textContent =
      kinds[currentKind]+' '+resume.date+' · 上次未保存的草稿'+(shelf.localOnly?'（仅本窗口）':'');
    const dateWarning = serviceDateWarning(kind.value,date.value);
    $('svc-date-warning').hidden = !dateWarning;
    $('svc-date-warning').textContent = dateWarning;
    const source = noticeSource();
    const reviewed = !!date.value && reviewedDate === date.value;
    notice.dataset.source = items.some(i=>i.servicePart==='notice') ? source : '';
    notice.dataset.review = notice.dataset.source && !reviewed ? 'yes' : 'no';
    notice.classList.toggle('reviewed',reviewed);
    notice.querySelector('span').textContent = '通知来自 '+source+(reviewed ? ' · 已确认本周沿用' : ' · 请核对本周是否有更新');
    $('svc-review').textContent = reviewed ? '撤销确认' : '确认沿用';
    const warning = $('svc-warnings');
    warning.hidden = !changes.get('worship')?.length || !worshipWarnings.length;
    warning.textContent = worshipWarnings.join('。');
    progress = servicePreparation(items, notice.dataset.review === 'yes');
    $('svc-list').innerHTML = parts.map(([key,title,hint],n) => {
      const group = items.filter(i => i.servicePart === key);
      const count = group.length;
      const worship = key === 'worship';
      let label;
      let countText = '';
      if (!count) {
        label = key === 'notice' ? '本次跳过' : worship ? '选择本周敬拜 PPT' :
          key === 'sermon' ? '选择本周证道文稿' : '选择文件';
      } else if (worship) {
        const names = [];
        const seenSong = new Set();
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
      const state = !count ? '已跳过' : changes.has(key) ? '已选' :
        key === 'notice' && source && reviewed ? '已确认' : edit ? '已添加' : '沿用';
      return `<div class="svc-row ${focusKey===key?'focus':''}" data-key="${key}" data-state="${state}">
        <b>0${n+1}</b><div><strong>${title}</strong><small>${hint}</small></div>
        <span class="svc-status"></span><span class="svc-name" title="${esc(label)}">${esc(label)}</span><small>${countText}</small>
        <button data-import="${key}" aria-label="${count?'替换':'添加'}${title}">${count?'替换':worship?'导入 PPT':'添加'}</button>
        <button data-clear="${key}" title="${changes.has(key)?'撤销本次对'+title+'的改动':key==='notice'?'本周跳过通知':'移除'+title}" ${count||changes.has(key)?'':'disabled data-empty'}>${changes.has(key)?'撤销':key==='notice'?'跳过':'移除'}</button></div>`;
    }).join('');
    $('svc-list').querySelector('[data-key="notice"]').after(notice);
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
  date.onchange = draw;
  history.onchange = () => { baseId=history.value; reviewedDate=''; draw(); };
  function assign(key,selection) {
    changes.set(key,selection.items);
    if (key==='worship') {
      worshipWarnings=selection.warnings;
      proof=selection.proof;
    }
  }
  mask.batch = async paths => {
    if ($('svc-smart').disabled || guard()) return;
    ++checkVersion;
    busy(true);
    try {
      const files = paths || await pickFiles(['ppt','pptx','pdf','png','jpg','jpeg'],'选择本周聚会文件，可多选');
      if (!files.length) return draw();
      info.textContent = '正在核对日期和重复文件…';
      const rows = await batchRows(files,kind.value,date.value);
      const groups = await reviewBatch(rows,kind.value,date.value,new Set(draft().map(i=>i.servicePart)));
      if (!groups) return draw();
      const selected = new Map();
      for (const [key,list] of groups) {
        info.textContent = '正在读取 '+fileName(list[0]);
        selected.set(key,await choose(key,list));
      }
      for (const [key,selection] of selected) assign(key,selection);
      onlyPending=false;
      draw();
    } catch(err) {
      info.textContent = '本批未应用 · '+(err.message||err);
    } finally { busy(false); }
  };
  mask.onkeydown = e => {
    if (e.key === 'Tab') {
      const controls = [...card.querySelectorAll('button:enabled,select:enabled,input:enabled')].filter(b => b.getClientRects().length);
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
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.id==='svc-smart') return mask.batch();
    if (btn.id==='svc-proof-open') return openProof(proof);
    if (btn.dataset.role === 'cancel') {
      if (rememberDrafts(false)) toast(shelf.localOnly ? '空间不足 · 草稿仅保留在当前窗口' : '草稿已保存 · 重新打开同一聚会可恢复');
      return mask.remove();
    }
    if (btn === filter) {
      onlyPending = !onlyPending;
      showPending();
      mask.querySelector('.svc-body').scrollTop = 0;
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
    const key = btn.dataset.import || btn.dataset.clear;
    if (btn.dataset.clear) {
      if (changes.has(key)) changes.delete(key);
      else changes.set(key, []);
      draw();
      const undo = mask.querySelector(`[data-clear="${key}"]`);
      if (!undo.disabled && undo.getClientRects().length) undo.focus({preventScroll:true});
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
      if (!edit && h.events().some(e=>e.service?.kind===kind.value && e.service.date===date.value))
        throw new Error('当天已有同类型聚会，请在聚会列表选择该场并调整流程');
      if (!edit && !(await h.confirmSwitch())) return;
      const items = draft();
      const lyrics = items.filter(i=>i.draftSong);
      const lyricsModule = lyrics.length ? await import('./lyrics-show.js') : null;
      if (guard()) throw new Error(guard());
      if (edit && edit !== h.current()) throw new Error('当前场次已改变，请重新打开');
      if (edit && changes.has(h.active()?.servicePart)) throw new Error('请先切离正在播放的环节');
      const name = kinds[kind.value]+'聚会 · '+date.value;
      const service = {...edit?.service, kind:kind.value, date:date.value};
      const source = noticeSource();
      if (source && items.some(i=>i.servicePart==='notice')) {
        service.noticeFrom = source;
        service.noticeReviewed = reviewedDate === date.value;
      } else {
        delete service.noticeFrom;
        delete service.noticeReviewed;
      }
      const commit = (finalItems) => h.commit({...(edit || {id:h.genId(), name}), service, items:finalItems});
      if (lyrics.length) {
        const {saveServiceSongs, expandLyricSongToProgramItems} = lyricsModule;
        saveServiceSongs(lyrics.map(i => ({...i.draftSong, category:name})), songs => {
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
      info.textContent = err.message || String(err);
    } finally {
      busy(false);
    }
  };
  busy(false);
  draw();
  (onlyPending ? mask.querySelector('.svc-row.todo button') : focusKey==='notice' && !notice.hidden ? $('svc-review') :
    mask.querySelector('.focus button') || (edit ? $('svc-save') : kind)).focus();
}

