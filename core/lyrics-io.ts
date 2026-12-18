import type {LibrarySong} from './lyrics-show.js';

interface ExportContext {
  batchMode?: boolean;
  songs: LibrarySong[];
  selectedIds: Set<string>;
  allCategories(): string[];
  songCategory(song: LibrarySong): string;
}
interface Pack {
  format: string; version: number; exportedAt: string;
  songs: ReturnType<typeof cleanSong>[];
}
type SavedSong = Partial<Pack['songs'][number]>;
type LegacyPack = SavedSong[] & {songs?: never; format?: never};

// 歌词库导出 / 导入：全部、按分类、勾选

import { esc, invoke, toast, pickFiles } from './util.js';
import { runImport } from './import-progress.js';

const FORMAT = 'stageplayer-lyrics';
const VERSION = 1;

function safeFileName(s: string) {
  return String(s || '歌词库').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || '歌词库';
}

function cleanSong(s: LibrarySong) {
  return {
    title: s.title || '未命名',
    lyricist: s.lyricist || '',
    singer: s.singer || '',
    text: s.text || '',
    category: s.category || '未分类',
    bg: s.bg || null,
    origBg: s.origBg || null,
    layout: s.layout || null,
    order: s.order || null,
    hymnal: s.hymnal || '',
    source: s.source || '',
    score: s.score || null,
    cues: Array.isArray(s.cues) ? s.cues : [],
    updatedAt: s.updatedAt || Date.now(),
  };
}

async function writeJson(doc: Pack, defName: string) {
  const path = await invoke('pick_save_path', {
    defaultName: `${safeFileName(defName)}.json`,
    extensions: ['json'],
  }).catch((err) => {
    toast('打开保存对话框失败：' + err);
    return null;
  });
  if (!path) return false;
  await invoke('write_text_file', { path, text: JSON.stringify(doc, null, 2) });
  toast(`已导出 ${doc.songs.length} 首 → ${path}`);
  return true;
}

/**
 * @param {{
 *   songs: array,
 *   selectedIds: Set<string>,
 *   allCategories: () => string[],
 *   songCategory: (s) => string,
 *   batchMode: boolean,
 * }} ctx
 */
export function openLyricsExportDialog(ctx: ExportContext) {
  return new Promise<number | null>((resolve) => {
    const cats = ctx.allCategories();
    const selectedN = ctx.selectedIds?.size || 0;
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.innerHTML = `
      <div class="sp-modal-card lyrics-export-card">
        <div class="sp-modal-title">导出歌词库</div>
        <div class="lyrics-export-hint muted">可导出全部、按分类，或只导出勾选的歌（JSON，可再导入）</div>
        <div class="lyrics-export-modes">
          <label class="lyrics-export-mode"><input type="radio" name="ly-ex-mode" value="all" checked /> 全部（${ctx.songs.length} 首）</label>
          <label class="lyrics-export-mode"><input type="radio" name="ly-ex-mode" value="cat" /> 按分类选择</label>
          <label class="lyrics-export-mode"><input type="radio" name="ly-ex-mode" value="sel" ${selectedN ? '' : 'disabled'} /> 已勾选（${selectedN} 首）</label>
        </div>
        <div class="lyrics-export-cats hidden" id="ly-ex-cats">
          ${cats.map((c) => {
            const n = ctx.songs.filter((s) => ctx.songCategory(s) === c).length;
            return `<label class="lyrics-export-cat"><input type="checkbox" value="${esc(c)}" checked /> ${esc(c)} <span class="muted">(${n})</span></label>`;
          }).join('') || '<div class="empty-tip">暂无分类</div>'}
        </div>
        <div class="lyrics-export-status muted" id="ly-ex-status"></div>
        <div class="sp-modal-actions">
          <button type="button" class="btn" data-role="cancel">取消</button>
          <button type="button" class="btn primary" data-role="ok">导出</button>
        </div>
      </div>`;

    let done = false;
    const catsBox = mask.querySelector<HTMLElement>('#ly-ex-cats')!;
    const status = mask.querySelector('#ly-ex-status')!;
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(v);
    };

    const modeOf = () => mask.querySelector<HTMLInputElement>('input[name="ly-ex-mode"]:checked')?.value || 'all';

    const paintMode = () => {
      const m = modeOf();
      catsBox.classList.toggle('hidden', m !== 'cat');
      if (m === 'sel' && !selectedN) {
        status.textContent = '请先点「批量」勾选要导出的歌';
      } else if (m === 'cat') {
        status.textContent = '勾选要导出的分类（可多选）';
      } else {
        status.textContent = m === 'all' ? `将导出全部 ${ctx.songs.length} 首` : `将导出已勾选 ${selectedN} 首`;
      }
    };

    mask.querySelectorAll<HTMLInputElement>('input[name="ly-ex-mode"]').forEach((el) => {
      el.addEventListener('change', paintMode);
    });

    let writing = false;
    const okBtn = mask.querySelector<HTMLButtonElement>('[data-role="ok"]')!;
    mask.querySelector('[data-role="cancel"]')!.addEventListener('click', () => {
      if (writing) return;
      finish(null);
    });
    okBtn.addEventListener('click', async () => {
      if (writing) return;
      const m = modeOf();
      let list: LibrarySong[] = [];
      let label = '歌词库';
      if (m === 'all') {
        list = [...ctx.songs];
        label = '歌词库全部';
      } else if (m === 'sel') {
        list = ctx.songs.filter((s) => ctx.selectedIds.has(s.id));
        if (!list.length) {
          status.textContent = '还没有勾选歌曲，请先点「批量」勾选';
          return;
        }
        label = `歌词库选中${list.length}首`;
      } else {
        const picked = [...catsBox.querySelectorAll<HTMLInputElement>('input[type=checkbox]:checked')].map((x) => x.value);
        if (!picked.length) {
          status.textContent = '请至少勾选一个分类';
          return;
        }
        const set = new Set(picked);
        list = ctx.songs.filter((s) => set.has(ctx.songCategory(s)));
        label = picked.length === 1 ? picked[0] : `歌词库_${picked.length}类`;
      }
      if (!list.length) {
        status.textContent = '没有可导出的歌';
        return;
      }
      const doc = {
        format: FORMAT,
        version: VERSION,
        exportedAt: new Date().toISOString(),
        songs: list.map(cleanSong),
      };
      writing = true;
      okBtn.disabled = true;
      try {
        const ok = await writeJson(doc, label);
        if (ok) finish(list.length);
      } catch (err) {
        status.textContent = '导出失败：' + ((err as Error)?.message || err);
      } finally {
        writing = false;
        okBtn.disabled = false;
      }
    });

    mask.addEventListener('click', (e) => {
      if (e.target === mask) finish(null);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        finish(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(mask);
    paintMode();
  });
}

/**
 * 导入歌词包 JSON → 返回歌曲列表（不含 id）
 * @returns {Promise<object[]|null>}
 */
export async function importLyricsPackFile() {
  const files = await pickFiles(
    [{ name: '歌词库 JSON', extensions: ['json'] }],
    '导入歌词库',
  );
  if (!files?.[0]) return null;
  return runImport('正在导入歌词库',[files[0]],() => readLyricsPack(files[0]));
}

async function readLyricsPack(path: string) {
  let raw;
  try {
    raw = await invoke('read_show_file', { path });
  } catch (err) {
    // read_show_file 只允许 json；失败时提示
    toast('读取失败：' + ((err as Error)?.message || err), 6000);
    return null;
  }
  let doc: LegacyPack | {format?: string; songs?: SavedSong[]} | null;
  try {
    doc = JSON.parse(raw);
  } catch {
    toast('不是有效的 JSON 文件', 5000);
    return null;
  }
  if (doc?.format && doc.format !== FORMAT) {
    toast('这不是歌词库导出文件', 5000);
    return null;
  }
  const list = Array.isArray(doc?.songs) ? doc.songs : (Array.isArray(doc) ? doc : []);
  const songs = list
    .filter((s) => s && (s.text || s.title))
    .map((s) => ({
      title: s.title || '未命名',
      lyricist: s.lyricist || '',
      singer: s.singer || '',
      text: s.text || '',
      category: s.category || '未分类',
      bg: s.bg || null,
      origBg: s.origBg || null,
      layout: s.layout || null,
      order: s.order || null,
      hymnal: s.hymnal || '',
      source: s.source || 'import',
      score: s.score || null,
      cues: Array.isArray(s.cues) ? s.cues : [],
    }));
  if (!songs.length) {
    toast('文件里没有歌词', 5000);
    return null;
  }
  return songs;
}
