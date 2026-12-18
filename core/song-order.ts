import { esc, toast } from './util.js';
import { parseLyricSheet } from './lyrics-show-render.js';
import { validOrder } from './lyrics-layout.js';

export function editSongOrder(song: import('./lyrics-show.js').LibrarySong, commit: (order: {sections: string[]; sequence: number[]} | null) => boolean) {
  const original = song.text;
  const raw = parseLyricSheet(original);
  const body = raw.sections.map((_,i) => i).filter(i => raw.sections[i].type !== 'cover');
  if (!body.length) return toast('请先添加歌词正文');
  let sequence = [...(validOrder(song,raw) || body)];
  const dialog = document.createElement('dialog');
  dialog.id = 'song-order';
  dialog.className = 'sp-modal-card director-sheet';
  dialog.setAttribute('aria-label', '演唱编排');
  dialog.innerHTML = `<header><h2>演唱编排</h2><span>${esc(song.title)}</span></header>
    <p>点击原稿段落可追加到末尾。封面始终在最前，重复演唱不会复制原稿。已加入节目单的旧卡片请重新核对。</p>
    <div class="order-bank">${body.map((i,n) => `<button class="mini-btn" data-add="${i}" title="${esc(raw.lines[raw.sections[i].start])}">＋ ${esc(raw.sections[i].name)} · ${n+1}</button>`).join('')}</div>
    <div class="director-list"></div>
    <footer><button class="mini-btn" data-reset>原稿顺序</button><span data-count></span>
      <button class="btn" data-cancel>取消</button><button class="btn primary" data-save>保存编排</button></footer>`;
  const $ = (s: string) => dialog.querySelector<HTMLElement>(s)!;
  const list = $('.director-list');
  function paint(at?: number) {
    list.innerHTML = sequence.map((idx, pos) => {
      const sec = raw.sections[idx];
      return `<div class="order-row" data-pos="${pos}">
        <small class="mono">${pos+1}</small><div><strong>${esc(sec.name)}</strong>
        <div>${esc(raw.lines[sec.start])}</div></div>
        <button class="mini-btn" data-op="up" aria-label="上移" ${pos ? '' : 'disabled'}>↑</button>
        <button class="mini-btn" data-op="down" aria-label="下移" ${pos+1 < sequence.length ? '' : 'disabled'}>↓</button>
        <button class="mini-btn" data-op="repeat">重复</button>
        <button class="mini-btn" data-op="remove">移除</button></div>`;
    }).join('');
    $('[data-count]').textContent = sequence.length + ' 段';
    ($('[data-save]') as HTMLButtonElement).disabled = !sequence.length;
    if (at != null) list.children[at]?.scrollIntoView({ block:'nearest' });
  }
  dialog.onclick = e => {
    const b = (e.target as Element).closest('button');
    if (!b) return;
    if (b.hasAttribute('data-cancel')) return dialog.close();
    if (b.hasAttribute('data-reset')) { sequence = [...body]; return paint(0); }
    if (b.hasAttribute('data-save')) {
      if (song.text !== original) {
        $('p').textContent = '原稿已变动，请重新打开编排。';
        return;
      }
      const same = body.length === sequence.length && body.every((id,i) => sequence[i] === id);
      if (commit(same ? null : { sections: raw.sections.map(s => s.name), sequence })) dialog.close();
      return;
    }
    if (b.dataset.add != null) {
      sequence.push(+b.dataset.add);
      return paint(sequence.length-1);
    }
    const pos = +b.closest<HTMLElement>('[data-pos]')!.dataset.pos!;
    if (b.dataset.op === 'remove') sequence.splice(pos,1);
    else if (b.dataset.op === 'repeat') {
      sequence.splice(pos+1,0,sequence[pos]);
      return paint(pos+1);
    } else {
      const dest = pos + (b.dataset.op === 'up' ? -1 : 1);
      sequence.splice(dest,0,...sequence.splice(pos,1));
      return paint(dest);
    }
    paint(pos);
  };
  dialog.onclose = () => dialog.remove();
  document.body.appendChild(dialog);
  paint();
  dialog.showModal();
}
