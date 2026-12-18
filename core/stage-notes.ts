interface Note {id: string; text: string; color: string; _dueFlash?: boolean}
import { esc, lsGet, lsSet, toast } from './util.js';

const KEY = 'sp.stage.notes';
const DEFAULT_COLOR = '#ffe08a';
const $ = (id: string) => document.getElementById(id)!;

let notes = loadNotes();

/** Pad 触控导播台：同步读取当前演出备忘 */
export function getStageNotesSnapshot() {
  return notes
    .filter((n) => (n.text || '').trim())
    .map((n) => ({ text: n.text.trim(), color: n.color }));
}

export function getStageNotesCount() {
  return notes.filter((n) => (n.text || '').trim()).length;
}

/** Pad 触控导播台：远程添加一条演出备忘并同步到电脑侧栏 */
export function addStageNoteFromRemote(text: string, color?: string) {
  const t = String(text || '').trim().slice(0, 200);
  if (!t) return false;
  notes.push({
    id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text: t,
    color: validColor(color),
  });
  lsSet(KEY, notes);
  render();
  return true;
}

function validColor(value?: string) {
  return /^#[\da-f]{6}$/i.test(value || '') ? value! : DEFAULT_COLOR;
}

function loadNotes(): Note[] {
  const saved = lsGet(KEY, []) as Note[];
  if (!Array.isArray(saved)) return [];
  return saved.filter((note) => note && typeof note === 'object').map((note, index) => ({
    id: String(note.id || `note-${index}`),
    text: String(note.text || ''),
    color: validColor(note.color),
  }));
}

let saveTimer = 0;
function save() {
  // 输入防抖 400ms：每键落盘会连带 800ms 后的全库快照，长演出期间无谓写盘。
  // 数据只有几 KB，最坏丢最后一次停顿前的几个字（关窗时有 pagehide 兜底）
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => lsSet(KEY, notes), 400);
}
window.addEventListener('pagehide', () => {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = 0;
    lsSet(KEY, notes);
  }
});

function render() {
  const list = $('stage-note-list');
  if (!list) return;
  if (!notes.length) {
    list.innerHTML = '<div class="stage-notes-empty"><svg class="ui-icon" aria-hidden="true"><use href="#ic-notes"/></svg>暂无备忘<span>在这里记录上台时间或流程提醒</span></div>';
    paintCollapsedNotesBtn();
    return;
  }
  list.innerHTML = notes.map((note) => `
    <div class="stage-note-row${note._dueFlash ? ' is-due' : ''}" data-note-id="${esc(note.id)}" style="--note-color:${validColor(note.color)}">
      <input class="stage-note-text" type="text" maxlength="120" value="${esc(note.text)}" placeholder="例如：19:30 演员上台" aria-label="演出备忘内容">
      <input class="stage-note-color" type="color" value="${validColor(note.color)}" title="设置这行文字颜色" aria-label="设置文字颜色">
      <button class="stage-note-delete" type="button" title="删除这行" aria-label="删除这行">×</button>
    </div>`).join('');
  paintCollapsedNotesBtn();
}

function addNote(afterId: string | null = null) {
  const note = { id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, text: '', color: DEFAULT_COLOR };
  const index = notes.findIndex((item) => item.id === afterId);
  notes.splice(index < 0 ? notes.length : index + 1, 0, note);
  save();
  render();
  const input = [...($('stage-note-list')?.querySelectorAll<HTMLElement>('.stage-note-row') || [])]
    .find((row) => row.dataset.noteId === note.id)?.querySelector<HTMLElement>('.stage-note-text');
  input?.focus();
}

function paintCollapsedNotesBtn() {
  let btn = $('preview-notes-pill') as HTMLButtonElement;
  const head = document.querySelector<HTMLElement>('#preview .preview-head');
  if (!head) return;
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'preview-notes-pill';
    btn.className = 'mini-btn preview-notes-pill';
    btn.title = '演出备忘（预览折叠时仍可打开）';
    head.insertBefore(btn, $('preview-toggle') || null);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const app = $('app');
      if (app?.classList.contains('preview-collapsed')) {
        $('preview-toggle')?.click();
      }
      setTimeout(() => {
        $('stage-notes')?.scrollIntoView({ block: 'nearest' });
        if (!notes.length) $('stage-note-add')?.click();
      }, 80);
    });
  }
  const n = getStageNotesCount();
  const due = notes.some((note) => note._dueFlash);
  btn.textContent = due ? '备忘到点' : (n > 0 ? `备忘 ${n}` : '备忘');
  btn.classList.toggle('has-notes', n > 0);
  btn.classList.toggle('is-due', due);
}

/** 解析行首 HH:MM / H:MM，到点 ±30s 提醒一次 */
const noteDueFired = new Set<string>();
function tickNoteDueTimes() {
  const now = new Date();
  const minsNow = now.getHours() * 60 + now.getMinutes();
  const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  let anyDue = false;
  for (const note of notes) {
    const m = String(note.text || '').trim().match(/^(\d{1,2}):(\d{2})\b/);
    if (!m) {
      note._dueFlash = false;
      continue;
    }
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh > 23 || mm > 59) {
      note._dueFlash = false;
      continue;
    }
    const target = hh * 60 + mm;
    const diff = Math.abs(minsNow - target);
    // 跨午夜：23:59 vs 00:01
    const wrap = Math.min(diff, 24 * 60 - diff);
    const fireKey = `${dayKey}|${note.id}|${m[1]}:${m[2]}`;
    if (wrap === 0) { // 同一分钟内
      note._dueFlash = true;
      anyDue = true;
      if (!noteDueFired.has(fireKey)) {
        noteDueFired.add(fireKey);
        const body = String(note.text || '').trim().slice(0, 48);
        toast(`备忘到点：${body}`, 5000);
      }
    } else if (wrap <= 1) {
      note._dueFlash = true;
      anyDue = true;
    } else {
      note._dueFlash = false;
    }
  }
  // 到点高亮行（不整表重绘，避免打断输入）
  for (const row of document.querySelectorAll<HTMLElement>('.stage-note-row[data-note-id]') || []) {
    const note = notes.find((n) => n.id === row.dataset.noteId);
    row.classList.toggle('is-due', !!note?._dueFlash);
  }
  if (anyDue || $('preview-notes-pill')?.classList.contains('is-due')) paintCollapsedNotesBtn();
}

export function initStageNotes() {
  const root = $('stage-notes');
  const list = $('stage-note-list');
  if (!root || !list) return;
  render();
  paintCollapsedNotesBtn();
  setInterval(tickNoteDueTimes, 15000);
  tickNoteDueTimes();

  document.addEventListener('sp:focus-stage-notes', () => {
    const app = $('app');
    if (app?.classList.contains('preview-collapsed')) {
      $('preview-toggle')?.click();
    }
    root.classList.remove('hidden');
    setTimeout(() => {
      root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      if (!notes.length) $('stage-note-add')?.click();
      else list.querySelector<HTMLElement>('.stage-note-text')?.focus();
    }, 80);
  });

  $('stage-note-add')?.addEventListener('click', () => addNote());
  list.addEventListener('input', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('.stage-note-row');
    const note = notes.find((item) => item.id === row?.dataset.noteId);
    if (!note) return;
    if ((event.target as HTMLElement).matches('.stage-note-text')) {
      note.text = (event.target as HTMLInputElement).value;
    } else if ((event.target as HTMLElement).matches('.stage-note-color')) {
      note.color = validColor((event.target as HTMLInputElement).value);
      row!.style.setProperty('--note-color', note.color);
      row!.querySelector<HTMLElement>('.stage-note-text')?.style.setProperty('color', note.color);
    } else {
      return;
    }
    save();
    paintCollapsedNotesBtn();
  });
  list.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>('.stage-note-delete');
    if (!button) return;
    const row = button.closest<HTMLElement>('.stage-note-row');
    notes = notes.filter((item) => item.id !== row?.dataset.noteId);
    save();
    render();
  });
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !(event.target as HTMLElement).matches('.stage-note-text')) return;
    event.preventDefault();
    addNote((event.target as HTMLElement).closest<HTMLElement>('.stage-note-row')?.dataset.noteId);
  });
}
