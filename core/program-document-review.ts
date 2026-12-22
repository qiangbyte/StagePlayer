import {alignPages, pageMatches, type PagePlan} from './program-document.js';
import type {ProgramEvent, ProgramItem} from './program-store.js';
import type {Progress} from './import-progress.js';

type DocType = 'pdf' | 'ppt';
export interface ReviewRequest {
  oldPath: string; newPath: string; newType: DocType; newPages: number;
  progress: Progress; labels?: () => Promise<string[]>; review?: Promise<PagePlan | null>;
}

async function labels(type: DocType, path: string) {
  try {
    return type === 'pdf' ? await (await import('./pdf.js')).pdfPageLabels(path)
      : await (await import('./ppt.js')).pptPageLabels(path);
  } catch { return []; }
}

export async function reviewReplacement(shows: ProgramEvent[], matches: (it: ProgramItem) => boolean, request: ReviewRequest) {
  const {oldPath, newPath, newPages, newType, progress} = request;
  const runs: {show: ProgramEvent; rows: ProgramItem[]; gaps: Map<number, string>}[] = [];
  let custom = false;
  for (const show of shows) {
    const parts = new Map<string | undefined, number[]>();
    show.items.forEach((it, i) => {
      if (!matches(it)) return;
      const indices = parts.get(it.servicePart) || [];
      indices.push(i);
      parts.set(it.servicePart, indices);
    });
    for (const indices of parts.values()) {
      const count = show.items[indices[0]].pages || 0;
      if (!count || indices.length % count || indices.some((idx, i) => show.items[idx].page !== i % count)) {
        custom = true;
        continue;
      }
      for (let start = 0; start < indices.length; start += count) {
        const ids = indices.slice(start, start + count);
        const gaps = new Map<number, string>();
        ids.forEach((idx, i) => {
          if (i && idx > ids[i - 1] + 1) {
            gaps.set(i, show.items.slice(ids[i - 1] + 1, idx).map(it => it.name || it.type).join(' → '));
          }
        });
        if (gaps.size) runs.push({show, rows: ids.map(i => show.items[i]), gaps});
      }
    }
  }
  const plan: PagePlan = new Map();
  if (!runs.length && !custom) return plan;
  const oldType = runs[0]?.rows[0].type as DocType;
  progress.stage('正在核对穿插节目和新旧页面…');
  const [before, after] = runs.length && oldPath !== newPath ? await Promise.all([
    labels(oldType, oldPath), request.labels?.().catch(() => []) ?? labels(newType, newPath),
  ]) : [[], []];
  return progress.ask(() => new Promise<PagePlan | null>(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'doc-review';
    dialog.setAttribute('aria-label', '核对穿插位置');
    dialog.innerHTML = `<form>
      <h2>核对穿插位置</h2>
      <p>歌曲、视频按原顺序保留。请核对它们在新版哪一页之后播放，填 0 表示放在首页前。没有文字匹配时，请手动核对页码。</p>
      <section></section>
      <footer><button type="button" class="btn">取消</button><button class="btn accent" type="submit">确认替换</button></footer>
    </form>`;
    const section = dialog.querySelector('section')!;
    const apply: (() => boolean)[] = [];
    if (custom) {
      const warning = document.createElement('p');
      warning.textContent = '有文稿未选全页或调整过页序，无法自动对齐。这些文稿将按原页码替换，新增页放在末尾。';
      section.append(warning);
    }
    for (const {show, rows, gaps} of runs) {
      const pairs = before.length === rows.length && after.length === newPages ? pageMatches(before, after) : new Map<number, number>();
      const auto = alignPages(rows.length, newPages, pairs);
      const heading = document.createElement('strong');
      heading.textContent = show.name + '　' + rows.length + ' → ' + newPages + ' 页';
      section.append(heading);
      const controls = new Map<number, HTMLInputElement>();
      for (const [cut, name] of gaps) {
        const row = document.createElement('label');
        row.innerHTML = `<span></span><b>新版第 <input type="number" required min="0" step="1"> 页后</b><small></small>`;
        row.querySelector('span')!.textContent = name;
        const input = row.querySelector('input')!;
        input.max = String(newPages);
        input.value = String(auto[cut - 1].end);
        const refresh = () => {
          const n = input.valueAsNumber;
          const status = pairs.get(cut - 1) === n - 1 ? '文字匹配' : '请核对';
          const title = (after[n - 1] || '').trim().slice(0, 50);
          const old = (before[cut - 1] || '').trim().slice(0, 50);
          row.querySelector('small')!.textContent = '原第 ' + cut + ' 页后 · ' + status +
            (old && old !== title ? ' · 原文「' + old + '」' : '') + (title ? ' · 新版「' + title + '」' : '');
          controls.forEach(el => el.setCustomValidity(''));
        };
        input.oninput = refresh;
        controls.set(cut, input);
        refresh();
        section.append(row);
      }
      apply.push(() => {
        const cuts = new Map<number, number>();
        let last = 0;
        for (const [cut, input] of controls) {
          if (input.valueAsNumber < last) {
            input.setCustomValidity('页码不能小于上一段，以免改变节目顺序');
            input.reportValidity();
            return false;
          }
          cuts.set(cut, last = input.valueAsNumber);
        }
        alignPages(rows.length, newPages, pairs, cuts).forEach((slot, i) => plan.set(rows[i], slot));
        return true;
      });
    }
    dialog.querySelector('button')!.onclick = () => dialog.close();
    dialog.querySelector('form')!.onsubmit = e => {
      e.preventDefault();
      if (apply.every(fn => fn())) dialog.close('apply');
    };
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'apply' ? plan : null);
    };
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('button')!.focus();
  }));
}
