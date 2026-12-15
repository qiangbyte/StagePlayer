import { parts, kinds, availableDate, previous, inherited, replacePart } from './service-plan.js';
import { invoke, esc, toast, fileName, pickFiles, detectMediaType } from './util.js';
import { ensureLocalMedia } from './media-vault.js';

const $ = id => document.getElementById(id);
const last = {};
let h;
function guard() {
  if (document.body.classList.contains('live-locked')) return '现场已锁定';
  if (h.loading()) return '节目加载中，请稍后再试';
}

function syncLabel() {
  const pill = $('btn-lan-pill');
  const btn = $('service-sync');
  if (!btn) return;
  const master = pill?.classList.contains('is-master');
  const connected = master && !pill.classList.contains('is-waiting');
  btn.textContent = connected ? pill.textContent.split(' · 码')[0] : master ? '等待从机连接' : '从机设置';
  btn.classList.toggle('connected', connected);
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
    const key = btn.dataset.part;
    const item = key && ev.items.find(i => i.servicePart === key);
    if (item) { btn.blur(); return h.jump(item); }
    if (guard()) return toast(guard());
    prepare(ev, key);
  };
  if ($('btn-lan-pill')) new MutationObserver(syncLabel).observe($('btn-lan-pill'), {
    childList:true, attributes:true, attributeFilter:['class']
  });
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
  const active = h.active()?.servicePart;
  const counts = parts.map(([key]) => ev.items.filter(i => i.servicePart === key).length);
  const sig = JSON.stringify([ev.id, ev.service.kind, active, counts]);
  if (strip.dataset.sig === sig) return;
  strip.dataset.sig = sig;
  strip.innerHTML = `<button id="service-edit">${kinds[ev.service.kind]} · 调整流程</button>
    <div class="svc-steps">${parts.map(([key, title], n) =>
      `<button data-part="${key}" class="${active === key ? 'current' : counts[n] ? '' : 'missing'}"
        title="${counts[n] ? '切到'+title+'开头' : '筹备'+title}">${n+1} ${title}<small>${counts[n] || (key==='notice' ? '跳过':'＋')}</small></button>`
    ).join('')}</div>
    ${active === 'sermon' ? '<span>翻页限证道 · 点环节继续</span>' : active === 'worship' ? '<span>↑↓ 翻歌词 · Enter 下一项</span>' : ''}
    <button id="service-sync" title="主控同步歌词，请在从机选择绿幕字幕"></button>`;
  syncLabel();
  strip.querySelector('.current')?.scrollIntoView({block:'nearest',inline:'nearest'});
}

async function choose(key) {
  const worship = key === 'worship';
  const files = await pickFiles(worship ? ['ppt','pptx'] : ['ppt','pptx','pdf','jpg','jpeg','png'],
    worship ? '选择敬拜 PPT，可多选并按顺序提取歌词' : '选择环节文件');
  if (!files.length) return;
  const out = [];
  const seen = new Set();
  const warnings = [];
  for (const file of files) {
    const type = detectMediaType(file);
    const path = await ensureLocalMedia(file, type);
    if (worship) {
      const {readPptLyrics} = await import('./ppt-lyrics-import.js');
      const deck = await readPptLyrics(path, {seen, originalPath:file});
      if (!deck) {
        warnings.push(fileName(file) + ' 重复，已跳过');
        continue;
      }
      if (deck.emptyPages.length) {
        warnings.push(fileName(file) + ' 第 ' + deck.emptyPages.join('、') + ' 页无可提取文字');
      }
      const {songs} = deck;
      for (const song of songs) out.push({id:h.genId(), type:'lyrics', name:song.title, draftSong:song});
    } else {
      const items = await h.buildMediaItems(path, type);
      if (!items.length) throw new Error(fileName(file)+' 无法读取，原环节已保留');
      out.push(...items);
    }
  }
  return {items:out, warnings};
}

function prepare(edit, focusKey) {
  if ($('service-modal')) return;
  const mask = document.createElement('div');
  mask.id = 'service-modal';
  mask.className = 'sp-modal-mask';
  mask.innerHTML = `<div class="sp-modal-card svc-card" role="dialog" aria-modal="true" aria-label="筹备聚会">
    <header><strong>${edit ? '调整流程' : '筹备聚会'}</strong>
      <select aria-label="聚会类型">${Object.entries(kinds).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select>
      <input aria-label="聚会日期" type="date">
      <button data-role="cancel" aria-label="关闭">✕</button>
    </header>
    <p id="svc-source"></p><div id="svc-list"></div>
    <p id="svc-warnings" role="status" hidden></p>
    <p>敬拜 PPT 将提取为歌词，纯图片页会跳过。请在从机设置绿幕字幕。证道翻页到末页停留。</p>
    <footer><span id="svc-info" role="status"></span><button id="svc-save">${edit ? '保存调整' : '创建聚会'}</button></footer>
    </div>`;
  document.body.append(mask);
  const kind = mask.querySelector('select');
  const date = mask.querySelector('input');
  kind.value = (edit || h.current())?.service?.kind || 'sunday';
  date.value = edit?.service.date || availableDate(h.events(), kind.value);
  const changes = new Map();
  let worshipWarnings = [];
  const info = $('svc-info');
  function busy(on) {
    for (const b of mask.querySelectorAll('button,select,input')) b.disabled = on || b.hasAttribute('data-empty');
    kind.disabled = date.disabled = !!edit || on;
  }
  function draft() {
    const base = previous(h.events(),kind.value,date.value);
    $('svc-source').textContent = edit ? edit.name : base ? '固定环节和通知沿用 '+base.name+'，本次调整不影响原场次。' : '首次筹备可分次保存。下次会沿用固定环节和通知。';
    let items = edit ? edit.items : inherited(base,h.genId);
    for (const [key,list] of changes) items = replacePart(items,key,list);
    return items;
  }
  let checkVersion = 0;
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
    for (const row of mask.querySelectorAll('.svc-row')) {
      const lost = items.filter(i => i.servicePart === row.dataset.key && i.path && !ok.has(i.path));
      if (!lost.length) continue;
      const label = row.querySelector('span');
      label.textContent = '文件缺失 · ' + fileName(lost[0].path);
      label.title = [...new Set(lost.map(i => i.path))].join('\n');
      label.style.color = 'var(--c-ff5d6c)';
    }
    info.textContent = missing.length + ' 个文件缺失 · 请替换后再投屏，可先保存';
  }
  function draw() {
    const items = draft();
    const warning = $('svc-warnings');
    warning.hidden = !changes.get('worship')?.length || !worshipWarnings.length;
    warning.textContent = worshipWarnings.join('。');
    let missing = 0;
    $('svc-list').innerHTML = parts.map(([key,title,hint],n) => {
      const group = items.filter(i => i.servicePart === key);
      const count = group.length;
      const worship = key === 'worship';
      if (!count && key !== 'notice') missing++;
      const label = count ? (worship ? group.map(i=>i.name).join('、') : fileName(group[0].path || group[0].name))
        : key === 'notice' ? '本次跳过' : '待添加';
      return `<div class="svc-row ${focusKey===key?'focus':''}" data-key="${key}">
        <b>0${n+1}</b><div><strong>${title}</strong><small>${hint}</small></div>
        <span title="${esc(label)}">${esc(label)}</span><small>${count ? count+(worship?' 项':' 页') : ''}</small>
        <button data-import="${key}">${count?'替换':worship?'导入 PPT':'添加'}</button>
        <button data-clear="${key}" ${count||changes.has(key)?'':'disabled data-empty'}>${changes.has(key)?'撤销':key==='notice'?'跳过':'移除'}</button></div>`;
    }).join('');
    checkFiles(items, missing ? missing+' 个环节待添加 · 可先保存' : '必备环节已添加，文件检查通过');
  }
  kind.onchange = () => { date.value = availableDate(h.events(), kind.value); draw(); };
  date.onchange = draw;
  mask.onclick = async e => {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.dataset.role === 'cancel') return mask.remove();
    const key = btn.dataset.import || btn.dataset.clear;
    if (btn.dataset.clear) {
      if (changes.has(key)) changes.delete(key);
      else changes.set(key, []);
      return draw();
    }
    ++checkVersion;
    busy(true);
    try {
      if (key) {
        info.textContent = '正在读取文件…';
        const selection = await choose(key);
        if (selection) {
          changes.set(key, selection.items);
          if (key === 'worship') worshipWarnings = selection.warnings;
        }
        draw();
        return;
      }
      if (!date.value) throw new Error('请填写聚会日期');
      if (!edit && h.events().some(e=>e.service?.kind===kind.value && e.service.date===date.value))
        throw new Error('当天已有同类型聚会，请在聚会列表选择该场并调整流程');
      if (!edit && !(await h.confirmSwitch())) return;
      const {saveServiceSongs} = await import('./lyrics-show.js');
      if (guard()) throw new Error(guard());
      if (edit && edit !== h.current()) throw new Error('当前场次已改变，请重新打开');
      if (edit && changes.has(h.active()?.servicePart)) throw new Error('请先切离正在播放的环节');
      const name = kinds[kind.value]+'聚会 · '+date.value;
      const items = draft();
      const lyrics = items.filter(i=>i.draftSong);
      const commit = () => h.commit(edit ? {...edit, items} : {id:h.genId(), name, service:{kind:kind.value,date:date.value}, items});
      if (lyrics.length) {
        saveServiceSongs(lyrics.map(i => ({...i.draftSong, category:name})), songs => {
          lyrics.forEach((i,n) => {
            const s = songs[n];
            Object.assign(i,{songId:s.id, text:s.text, bg:s.bg, path:'', note:''});
            delete i.draftSong;
          });
          commit();
        });
      } else commit();
      mask.remove();
      toast('已保存聚会 · 点击流程栏选择环节');
    } catch (err) {
      info.textContent = err.message || String(err);
    } finally {
      busy(false);
    }
  };
  busy(false);
  draw();
  (mask.querySelector('.focus button') || (edit ? $('svc-save') : kind)).focus();
}

