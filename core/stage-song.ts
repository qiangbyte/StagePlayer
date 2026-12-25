import type {Draft, LibrarySong} from './lyrics-show.js';
import type {SongHit} from './util.js';
type Result = (LibrarySong & {name?: never; authorName?: never; preview?: never; composer?: string}) |
  (SongHit & {title?: never; singer?: never; lyricist?: never; composer?: never; category?: never; text?: never});
type Picked = {draft: LibrarySong; offline: false; id: string} | {draft: Draft; offline: true; id: number};
import { esc, invoke } from './util.js';
import { songSheet } from './lyrics-layout.js';
import { defaultLshowBg } from './lyrics-show-render.js';
import { guardRepeatClick } from './program-card-actions.js';

function normSongQuery(s: string) {
  return String(s || '')
    .toLowerCase()
    .replace(/祢/g, '你')
    .replace(/[祂牠]/g, '他')
    .replace(/惟/g, '唯')
    .replace(/[\s　·•.,，。！？!?:：;；、\-—_()（）\[\]【】《》]+/g, '');
}

const credits = (s: Result | (Draft & {composer?: string})) => [...new Set([s.singer, s.lyricist, s.composer, s.category].filter(Boolean))].join(' · ');

// 搜索与读歌分开计数。旧查询不能覆盖列表，读歌返回时也不能自行投屏。
export function openStageSong(songs: LibrarySong[], play: (pick: Picked, save: boolean, index: number, before: boolean) => void,
  position?: {labels: string[]; index: number}) {
  if (document.getElementById('room-song')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'director-sheet svc-dialog';
  dialog.id = 'room-song';
  dialog.setAttribute('aria-labelledby','room-song-heading');
  dialog.innerHTML = `
    <header><strong id="room-song-heading">${position ? '插入歌词' : '临时诗歌'}</strong><span>${position ? '只调整节目单，不播放' : '先核对歌词，再插播'}</span>
      <button type="button" class="mini-btn" data-close>取消 Esc</button></header>
    ${position ? `<div class="room-song-bar song-position">
      <label for="song-anchor">插入位置</label>
      <select id="song-anchor"></select>
      <select id="song-side" aria-label="插入方向"><option value="after">之后</option><option value="before">之前</option></select>
    </div>` : ''}
    <div class="room-song-bar">
      <input type="search" placeholder="搜歌名、作者或一句歌词" aria-label="${position ? '搜索歌词' : '搜索临时诗歌'}" autocomplete="off">
      <span>↑ ↓ 选歌　Enter 查看</span>
    </div>
    <div class="room-song-body">
      <section aria-label="搜索结果"><div data-local></div><div data-db></div></section>
      <article aria-label="歌词预览">
        <div class="room-song-summary"><strong></strong><small></small></div>
        <div class="room-song-lyrics" tabindex="0"></div>
      </article>
    </div>
    <footer>
      <label class="room-song-save" hidden><input type="checkbox" id="room-song-keep" checked> 同时存入歌词库</label>
      <span role="status"></span>
      <button type="button" id="room-song-play" class="mini-btn primary" aria-keyshortcuts="Control+Enter" disabled>${position ? '插入歌词' : '插播这首'}　Ctrl+Enter</button>
    </footer>`;
  const get = (selector: string) => dialog.querySelector<HTMLElement>(selector)!;
  const input = get('[type=search]') as HTMLInputElement & {oncompositionstart: () => void; oncompositionend: () => void}, list = get('section'), local = get('[data-local]'), db = get('[data-db]');
  const preview = get('.room-song-lyrics'), status = get('[role=status]'), take = get('#room-song-play') as HTMLButtonElement;
  const keep = get('#room-song-keep') as HTMLInputElement;
  const anchor = dialog.querySelector<HTMLSelectElement>('#song-anchor');
  const side = dialog.querySelector<HTMLSelectElement>('#song-side');
  if (position && anchor && side) {
    position.labels.forEach((label,i) => anchor.add(new Option(`#${i+1}　${label}`,String(i))));
    anchor.selectedIndex = position.index;
    if (!position.labels.length) {
      anchor.add(new Option('节目单开头'));
      anchor.disabled = true;
      side.hidden = true;
    }
  }
  let timer: number, queryId = 0, loadId = 0, selected: HTMLButtonElement | null, ready: Picked | null, composing = false;
  const catalog = new WeakMap<LibrarySong, {title: string; author: string}>();
  const candidates = new WeakMap<HTMLButtonElement, {song: Result; offline: boolean}>();

  function reset() {
    ++loadId;
    ready = null;
    take.disabled = true;
    if (selected) {
      selected.setAttribute('aria-pressed','false');
      selected.querySelector<HTMLElement>('.room-song-tag')!.textContent = '查看';
    }
    selected = null;
    get('.room-song-save').hidden = true;
    get('article strong').textContent = '歌词预览';
    get('article small').textContent = '';
    preview.textContent = '在左侧选一首诗歌查看全文';
    status.textContent = '选歌不影响当前画面';
  }

  async function choose(btn: HTMLButtonElement) {
    const {song, offline} = candidates.get(btn)!;
    reset();
    const seq = loadId;
    selected = btn;
    btn.setAttribute('aria-pressed','true');
    btn.querySelector<HTMLElement>('.room-song-tag')!.textContent = '已选';
    btn.scrollIntoView({block:'nearest'});
    get('article strong').textContent = song.title || song.name || '未命名';
    preview.textContent = '正在读取歌词…';
    status.textContent = '读取中';
    const valid = () => dialog.open && seq === loadId;
    try {
      let draft: Draft = song as LibrarySong;
      if (offline) {
        const [detail, {normalizeDbSongText}] = await Promise.all([
          invoke('songdb_get',{songId:song.id as number}), import('./song-db-ui.js')
        ]);
        if (!valid()) return;
        const norm = normalizeDbSongText(detail);
        if (!norm.body) throw new Error('没有歌词正文');
        draft = {title:norm.title || song.name!, text:norm.text,
          singer:norm.singer || detail.authorName || song.authorName || '', lyricist:norm.lyricist || '',
          bg:defaultLshowBg(), category:'临时诗歌', source:'songdb'};
      }
      const sheet = songSheet(draft);
      if (!sheet.lines.length) throw new Error('没有歌词正文');
      get('article strong').textContent = draft.title || '未命名';
      get('article small').textContent = [offline ? '离线诗歌库' : '我的歌词', credits(draft)].filter(Boolean).join(' · ');
      preview.innerHTML = sheet.sections.map((sec,i) => `<div><small>${i+1}　${esc(sec.name || (sec as {label?: string}).label || '歌词')}</small><p>${esc(sheet.lines.slice(sec.start,sec.end).join('\n'))}</p></div>`).join('');
      preview.scrollTop = 0;
      get('.room-song-save').hidden = !offline;
      status.textContent = `共 ${sheet.sections.length} 段 · ${position ? '按顺序整首插入' : '从开头插播'}`;
      ready = {draft, offline, id:song.id} as Picked;
      take.disabled = false;
    } catch (err) {
      if (!valid()) return;
      preview.textContent = '读取失败，重新点选可重试。\n' + ((err as Error)?.message || err);
      status.textContent = '未切换画面';
    }
  }

  function results(box: HTMLElement, items: Result[], offline: boolean, title: string) {
    box.replaceChildren();
    if (!items.length) return;
    const hd = document.createElement('div');
    hd.className = 'room-song-sec';
    hd.textContent = title;
    box.append(hd);
    const append = (start: number) => {
      for (const song of items.slice(start,start+30)) {
        const btn = document.createElement('button');
        const info = offline ? [song.authorName,song.preview].filter(Boolean).join(' · ') :
          credits(song) || String(song.text || '').replace(/\[[^\]]*\]/g,'').trim().slice(0,64);
        btn.type = 'button';
        btn.setAttribute('aria-pressed','false');
        btn.innerHTML = `<div><strong>${esc(song.title || song.name || '未命名')}</strong><small>${esc(info)}</small></div><span class="room-song-tag">查看</span>`;
        candidates.set(btn, {song,offline});
        btn.onclick = () => choose(btn);
        box.append(btn);
      }
      if (items.length <= start+30) return;
      const more = document.createElement('button');
      more.textContent = '查看更多';
      more.onclick = () => { more.remove(); append(start+30); };
      box.append(more);
    };
    append(0);
  }

  async function search(raw: string, key: string, seq: number) {
    const valid = () => seq === queryId && dialog.open;
    const names = [], authors = [], bodies = [];
    // 大歌词库分批查正文，输入变化时停止上一轮。
    let since = performance.now();
    for (const song of songs) {
      let entry = catalog.get(song);
      if (!entry) {
        entry = {title:normSongQuery(song.title), author:normSongQuery(credits(song))};
        catalog.set(song,entry);
      }
      if (entry.title.includes(key)) names.push(song);
      else if (entry.author.includes(key)) authors.push(song);
      else if (normSongQuery(song.text).includes(key)) bodies.push(song);
      if (performance.now() - since > 8) {
        await new Promise(resolve => setTimeout(resolve,0));
        if (!valid()) return;
        since = performance.now();
      }
    }
    const found = [...names,...authors,...bodies];
    results(local,found,false,`我的歌词（${found.length}）`);
    db.textContent = '正在检索离线诗歌库…';
    try {
      const items = await invoke('songdb_search',{query:raw,lang:0,searchLyrics:true,limit:36});
      if (!valid()) return;
      if (items?.length) {
        results(db,items,true,`离线诗歌库（${items.length}）`);
        return;
      }
      const st = await invoke('songdb_status');
      if (!valid()) return;
      db.textContent = st?.available === false ? '未安装离线诗歌库，仍可搜索已保存的歌词。' :
        found.length ? '离线诗歌库没有其他匹配' : '未找到匹配的诗歌，试试更短的歌词';
    } catch {
      if (!valid()) return;
      db.textContent = '离线诗歌库读取失败';
      const retry = document.createElement('button');
      retry.textContent = '重新搜索';
      retry.onclick = schedule;
      db.append(retry);
    }
  }

  function schedule() {
    const seq = ++queryId;
    clearTimeout(timer);
    reset();
    list.scrollTop = 0;
    db.replaceChildren();
    local.replaceChildren();
    if (composing) return;
    const raw = input.value.trim(), key = normSongQuery(raw);
    if (!key) {
      if (raw) local.textContent = '请输入歌名或歌词';
      else if (!songs.length) local.textContent = '输入关键词搜索离线诗歌库';
      else results(local,songs,false,`我的歌词（${songs.length}）`);
      return;
    }
    local.textContent = '正在搜索…';
    timer = setTimeout(() => search(raw,key,seq),180);
  }

  input.oncompositionstart = () => { composing = true; schedule(); };
  input.oncompositionend = () => { composing = false; schedule(); };
  input.oninput = schedule;
  dialog.onkeydown = e => {
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!e.repeat) take.click();
      return;
    }
    if (e.target !== input || !['ArrowUp','ArrowDown','Enter'].includes(e.key)) return;
    e.preventDefault();
    const rows = [...list.querySelectorAll('button')].filter(btn => candidates.has(btn));
    if (!rows.length || e.repeat) return;
    const index = rows.indexOf(selected!);
    const pos = e.key === 'ArrowUp' ? (index <= 0 ? rows.length-1 : index-1) :
      e.key === 'ArrowDown' ? (index+1)%rows.length : Math.max(0,index);
    if (rows[pos] !== selected || !ready) choose(rows[pos]);
  };
  const close = (e: MouseEvent) => {
    guardRepeatClick(e);
    dialog.close();
  };
  take.onclick = e => {
    if (!ready || !dialog.open || take.disabled || composing) return;
    take.disabled = true;
    try {
      play(ready, keep.checked, anchor?.selectedIndex ?? -1, side?.value === 'before');
      close(e);
    } catch (err) {
      status.textContent = (err as Error)?.message || String(err);
      take.disabled = false;
    }
  };
  get('[data-close]').onclick = close;
  dialog.onclose = () => { clearTimeout(timer); ++queryId; ++loadId; dialog.remove(); };
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  schedule();
}
