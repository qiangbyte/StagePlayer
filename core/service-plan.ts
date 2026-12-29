import type { ProgramEvent, StoredEvent, StoredItem } from './program-store.js';

export type Part = [key: string, title: string, hint: string];
interface Template { id: string; name: string; parts: Part[] }
type Writer = (key: string, templates: Template[]) => void;
interface Check {
  level: 'warn' | 'ok';
  title: string;
  detail: string;
  action?: 'prepare-missing' | 'review-notice';
  actionLabel?: string;
  itemId?: StoredItem['id'];
}

export const parts: Part[] = [
  ['worship', '敬拜诗歌', '每周 · PPT 转歌词'],
  ['creed', '使徒信经 · 欢迎新人', '固定 · 合用一份文稿'],
  ['sermon', '证道', '每周 · 翻页笔'],
  ['offering', '乐意奉献', '固定'],
  ['notice', '通知', '可沿用或跳过'],
  ['prayer', '主祷文', '固定'],
];
export const kinds = { sunday: '主日', sabbath: '安息日' };
export const LS_SERVICE_TEMPLATES = 'sp.service.templates';

export function isWorshipPart(key: string | undefined) {
  return key === 'worship' || String(key || '').startsWith('worship_');
}
export function isSermonPart(key: string | undefined) {
  return key === 'sermon' || String(key || '').startsWith('sermon_');
}

function sanitizeParts(list: unknown) {
  if (!Array.isArray(list)) return [];
  const out: Part[] = [];
  const seen = new Set<string>();
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const key = String(row[0] || '').trim();
    const title = String(row[1] || '').trim();
    const hint = String(row[2] || '固定').trim();
    if (!key || !title || seen.has(key)) continue;
    seen.add(key);
    out.push([key, title, hint]);
  }
  return out;
}

function readStoredTemplates() {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return [];
    const raw = ls.getItem(LS_SERVICE_TEMPLATES);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((t: Partial<Template> | null) => ({
        id: String(t?.id || '').trim(),
        name: String(t?.name || '').trim(),
        parts: sanitizeParts(t?.parts),
      }))
      .filter((t) => t.id && !Object.hasOwn(kinds, t.id) && t.name && t.parts.length);
  } catch {
    return [];
  }
}

let customTemplates = readStoredTemplates();

export function getCustomTemplates(): Template[] {
  return customTemplates.map((t) => ({ ...t, parts: t.parts.map((p) => [...p]) }));
}

export function getServiceKinds() {
  const map: Record<string, string> = { ...kinds };
  for (const t of customTemplates) map[t.id] = t.name;
  return map;
}

export function kindLabel(kind: string, fallbackName = '') {
  return getServiceKinds()[kind] || String(fallbackName || '').trim() || '聚会';
}

export function normalizeSession(session?: string) {
  const label = String(session || '').trim();
  // 只规范独立的堂次编号，保留「第二堂排练」等自定义名称。
  const match = /^第?([一二三四1-4])堂$/.exec(label.normalize('NFKC').replace(/\s/g, ''));
  if (!match) return label;
  return '第' + ('一二三四'[Number(match[1]) - 1] || match[1]) + '堂';
}

export function formatServiceName(kind: string, date: string, session = '', fallbackName = '') {
  const kName = kindLabel(kind, fallbackName);
  const base = kName + (kName.endsWith('会') || kName.endsWith('聚会') ? ' · ' : '聚会 · ') + date;
  const s = normalizeSession(session);
  return s ? `${base} · ${s}` : base;
}

export function sameDayServices<T extends StoredEvent>(events: T[], kind: string, date: string, excludeId = '') {
  return (events || []).filter((e) => e.id !== excludeId && e.service?.kind === kind && e.service.date === date);
}

export function hasDuplicateService(events: StoredEvent[], kind: string, date: string, session = '', excludeId = '') {
  const s = normalizeSession(session);
  return sameDayServices(events, kind, date, excludeId).some((e) => normalizeSession(e.service?.session) === s);
}

export function suggestNextSession(events: StoredEvent[], kind: string, date: string, excludeId = '') {
  const existing = sameDayServices(events, kind, date, excludeId);
  if (!existing.length) return '';
  const used = new Set(existing.map((e) => normalizeSession(e.service?.session)));
  const candidates = ['第二堂', '第三堂', '第四堂', '第一堂', '上午场', '下午场', '晚场'];
  for (const c of candidates) {
    if (!used.has(c)) return c;
  }
  let n = existing.length + 1;
  while (used.has(`第${n}场`)) n++;
  return `第${n}场`;
}

export function partsForKind(kind?: string, evParts?: Part[]) {
  if (Object.hasOwn(kinds, kind!)) return parts;
  const snap = sanitizeParts(evParts);
  if (snap.length) return snap;
  const tpl = customTemplates.find((t) => t.id === kind);
  return tpl ? tpl.parts : parts;
}

export function partLabel(key?: string, kind?: string, evParts?: Part[]) {
  if (!key) return '';
  const hit = partsForKind(kind, evParts).find(([id]) => id === key);
  if (hit) return hit[1];
  for (const t of customTemplates) {
    const m = t.parts.find(([id]) => id === key);
    if (m) return m[1];
  }
  return parts.find(([id]) => id === key)?.[1] || '';
}

export function saveCustomTemplate(tpl: Partial<Template>, writeFn?: Writer): Template {
  const name = String(tpl?.name || '').trim();
  const cleanParts = sanitizeParts(tpl?.parts);
  if (!name) throw new Error('请填写模板名称');
  if (!cleanParts.length) throw new Error('至少保留一个环节');
  let id = String(tpl?.id || '').trim();
  if (!id || Object.hasOwn(kinds, id)) {
    id = 'tpl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  }
  const entry = { id, name, parts: cleanParts };
  const idx = customTemplates.findIndex((t) => t.id === id);
  if (idx >= 0) customTemplates[idx] = entry;
  else customTemplates.push(entry);
  if (typeof writeFn === 'function') {
    writeFn(LS_SERVICE_TEMPLATES, customTemplates);
  } else {
    try { globalThis.localStorage?.setItem(LS_SERVICE_TEMPLATES, JSON.stringify(customTemplates)); } catch { /* ignore */ }
  }
  return { ...entry, parts: entry.parts.map((p) => [...p]) };
}

export function deleteCustomTemplate(id: string, writeFn?: Writer) {
  const idx = customTemplates.findIndex((t) => t.id === id);
  if (idx < 0) return false;
  customTemplates.splice(idx, 1);
  if (typeof writeFn === 'function') {
    writeFn(LS_SERVICE_TEMPLATES, customTemplates);
  } else {
    try { globalThis.localStorage?.setItem(LS_SERVICE_TEMPLATES, JSON.stringify(customTemplates)); } catch { /* ignore */ }
  }
  return true;
}

export function serviceDateWarning(kind: string, date?: string) {
  if (!date || !Object.hasOwn(kinds, kind)) return '';
  const day = new Date(date+'T12:00:00').getDay();
  const expected = kind === 'sabbath' ? 6 : 0;
  if (!Number.isInteger(day) || day === expected) return '';
  const days = '日一二三四五六';
  return `${date} 是星期${days[day]}，${kinds[kind as keyof typeof kinds]}通常在星期${days[expected]}。请核对日期，特殊安排可照常保存。`;
}

export function nextDate(kind: string, today = new Date()) {
  const d = new Date(today);
  if (Object.hasOwn(kinds, kind)) {
    d.setDate(d.getDate() + ((kind === 'sabbath' ? 6 : 0) - d.getDay() + 7) % 7);
  }
  return [d.getFullYear(), d.getMonth()+1, d.getDate()].map(n => String(n).padStart(2,'0')).join('-');
}

export function availableDate(events: StoredEvent[], kind: string, today = new Date()) {
  const start = new Date(today);
  const step = Object.hasOwn(kinds, kind) ? 7 : 1;
  let date = nextDate(kind, start);
  while (events.some(e => e.service?.kind === kind && e.service.date === date)) {
    start.setDate(start.getDate() + step);
    date = nextDate(kind, start);
  }
  return date;
}

export function previous(events: ProgramEvent[], kind: string, date: string): ProgramEvent | undefined {
  return events.filter(e => e.service?.kind === kind && e.service.date! < date)
    .sort((a,b) => b.service!.date!.localeCompare(a.service!.date!))[0];
}

export function inherited(ev: ProgramEvent | undefined, genId: () => string, partList?: Part[]) {
  const list = sanitizeParts(partList).length ? partList! : partsForKind(ev?.service?.kind, ev?.service?.parts);
  return list.flatMap(([key]) => {
    if (isWorshipPart(key) || isSermonPart(key)) return [];
    return (ev?.items || []).filter(i => i.servicePart === key).map(item => {
      const {cueTime, cueDate, cueFired, cue, _walkSec, _startedAt, _bodyRef, ...copy} = structuredClone(item);
      return {...copy, id: genId()};
    });
  });
}

// 新建聚会可倒排日期。两份固定文稿分别找来源，不能连带复用未来的通知。
export function fixedPartSources(events: ProgramEvent[], kind: string, date: string, base?: ProgramEvent) {
  const sources = new Map<string, ProgramEvent>();
  if (!Object.hasOwn(kinds, kind)) return sources;
  const candidates = events.filter((e) => e.service?.kind && Object.hasOwn(kinds, e.service.kind))
    .reverse().sort((a, b) => {
      const x = a.service!, y = b.service!;
      const xd = x.date || '', yd = y.date || '';
      // 同类型优先，其次同日或最近的过去场次，再找最近的后续场次。
      return Number(y.kind === kind) - Number(x.kind === kind)
        || Number(xd > date) - Number(yd > date)
        || (xd > date ? xd.localeCompare(yd) : yd.localeCompare(xd));
    });
  if (base?.service?.kind === kind) candidates.unshift(base);
  for (const key of ['creed', 'offering']) {
    const source = candidates.find((e) => e.items?.some((i) => i.servicePart === key));
    if (source) sources.set(key, source);
  }
  return sources;
}

// 旧版草稿可以只修改信经或欢迎。合并时保留另一半的原页和顺序。
export function mergeCreedDraft(changes: ReadonlyMap<string, StoredItem[]>, baseItems: StoredItem[]) {
  const combined = new Map(changes);
  const pages = baseItems.filter(i => i.servicePart === 'creed');
  const creed = combined.get('creed') ?? pages.filter(i => !i.legacyWelcome);
  const welcome = combined.get('welcome') ?? pages.filter(i => i.legacyWelcome);
  combined.delete('welcome');
  combined.set('creed', [...creed, ...welcome]);
  return combined;
}

// 只动指定环节，保留手工插入的其他节目和顺序。
export function replacePart<T extends StoredItem>(items: T[], key: string, incoming: T[], partList = parts) {
  const list = sanitizeParts(partList).length ? partList : parts;
  const rank = (k?: string) => {
    const i = list.findIndex(([id]) => id === k);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  let at = items.findIndex(i => i.servicePart === key);
  if (at < 0) at = items.findIndex(i => rank(i.servicePart) > rank(key));
  const kept = items.filter(i => i.servicePart !== key);
  kept.splice(at < 0 ? kept.length : at, 0, ...incoming.map(i => ({...i, servicePart:key})));
  return kept;
}

export function sermonBoundary(ev: ProgramEvent | null, idx: number, next: number) {
  if (!ev?.service) return false;
  const curKey = ev.items[idx]?.servicePart;
  return isSermonPart(curKey) && ev.items[next]?.servicePart !== curKey;
}

// 按节目单实际顺序找下一环节。临时插入的回应诗歌没有 servicePart，也要给出提示。
export function serviceProgress(items: StoredItem[], activeId: StoredItem['id'] | null, partList = parts) {
  const list = sanitizeParts(partList).length ? partList : parts;
  const index = items.findIndex(i => i.id === activeId);
  const key = items[index]?.servicePart;
  const title = (item?: StoredItem) => item?.responseGroup ? '回应诗歌 · '+(item.responseTitle || item.name || '未命名') :
    list.find(([id]) => id === item?.servicePart)?.[1] || partLabel(item?.servicePart) || item?.name || '临时节目';
  if (index < 0) return items.length ? '待开始 · '+title(items[0]) : '待筹备';
  let start = index, end = index;
  const response = items[index].responseGroup;
  const same = (item?: StoredItem) => response ? item?.responseGroup === response : key && item?.servicePart === key;
  while (same(items[start-1])) start--;
  while (same(items[end+1])) end++;
  const next = items[end+1];
  const page = (index-start+1)+'/'+(end-start+1);
  const mode = isSermonPart(key) ? (index === end ? '末页锁定' : '翻页保护') : '';
  return [title(items[index])+' '+page, mode, next ? '接下来 '+title(next) : '最后环节'].filter(Boolean).join(' · ');
}

// 通知可跳过，沿用时需要核对。缺失文件按环节计数，不按 PPT 页数累加。
export function servicePreparation(items: StoredItem[], reviewNotice: boolean, lostPaths = new Set<string>(), partList = parts) {
  const list = sanitizeParts(partList).length ? partList : parts;
  const required = list.filter(([key]) => key !== 'notice').length;
  const present = new Set(items.map(item => item.servicePart));
  const lost = new Set(items.filter(item => item.path && lostPaths.has(item.path)).map(item => item.servicePart));
  const pending = new Map<string, '文件缺失' | '待核对' | '待添加'>();
  let ready = 0;
  for (const [key] of list) {
    if (lost.has(key)) pending.set(key, '文件缺失');
    else if (key === 'notice') {
      if (reviewNotice && present.has(key)) pending.set(key, '待核对');
    } else if (!present.has(key)) pending.set(key, '待添加');
    else ready++;
  }
  return { required, ready, pending };
}

export function serviceChecks(ev: StoredEvent | null) {
  if (!ev?.service) return [];
  const items = ev.items || [];
  const list = partsForKind(ev.service.kind, ev.service.parts);
  const hasNoticePart = list.some(([id]) => id === 'notice');
  const missing = list.filter(([id]) => id !== 'notice' && !items.some(i => i.servicePart === id));
  const notice = items.some(i => i.servicePart === 'notice');
  const hasWorshipOrSermon = list.some(([id]) => isWorshipPart(id) || isSermonPart(id));
  const rows: Check[] = [{
    level:missing.length ? 'warn':'ok',
    ...(missing.length && { action:'prepare-missing', actionLabel:'补齐环节' }),
    title:missing.length ? '聚会流程待补充' : '聚会流程齐全',
    detail:(missing.length ? '待添加 '+missing.map(p=>p[1]).join('、')+'。' : (hasWorshipOrSermon ? '固定环节及本周敬拜、证道均已安排。' : '全部流程环节均已安排。'))+
      (hasNoticePart && !notice ? '本次跳过通知。' : ''),
  }];
  const warning = serviceDateWarning(ev.service.kind, ev.service.date);
  if (warning) rows.push({level:'warn', title:'聚会日期待核对', detail:warning});
  if (notice && ev.service.noticeFrom) {
    const checked = ev.service.noticeReviewed === true;
    rows.push({
      level:checked ? 'ok' : 'warn',
      title:checked ? '已确认沿用通知' : '上次通知待确认',
      detail:'通知来自 '+ev.service.noticeFrom+'。'+(checked ? '本周已确认继续使用。' : '可在「调整流程」确认沿用、替换或跳过。'),
      ...(!checked && { action:'review-notice', actionLabel:'核对通知' }),
    });
  }
  const sermonKeys = [...new Set(items.filter(i => isSermonPart(i.servicePart)).map(i => i.servicePart))];
  for (const sKey of sermonKeys) {
    const sermon = items.filter(i => i.servicePart === sKey);
    if (!sermon.length) continue;
    const sName = partLabel(sKey, ev.service.kind, ev.service.parts) || '证道';
    const first = items.indexOf(sermon[0]);
    const separated = items.slice(first, first + sermon.length).some(i => i.servicePart !== sKey);
    const problems = [];
    if (separated) problems.push(`${sName}被其他节目隔开，翻页笔会在中途停止。`);
    for (let n = 0; n < sermon.length; n++) {
      const it = sermon[n];
      if (!['ppt', 'pdf'].includes(it.type!)) {
        problems.push('含非 PPT/PDF 节目，请确认翻页顺序。');
        break;
      }
      const prev = sermon[n - 1], next = sermon[n + 1];
      const expected = prev && prev.path === it.path ? prev.page! + 1 : 0;
      if (it.page !== expected || (it.pages && (!next || it.path !== next.path) && it.page + 1 !== it.pages)) {
        problems.push(`${sName}页码有跳页或缺页，请核对文稿。`);
        break;
      }
    }
    rows.push({
      level: problems.length ? 'warn' : 'ok',
      title: `${sName}翻页保护 · ${sermon.length} 项`,
      detail: problems.join('') || `页序连续，PageUp / PageDown 限${sName}内翻页。开场前请试按翻页笔。`,
      itemId: sermon[0].id,
    });
  }
  return rows;
}

/** 临时加歌按加入顺序排在证道后，整首保留，不改变后面固定环节的位置。 */
export function afterSermonIndex(ev: StoredEvent | null) {
  if (!ev?.service || !Array.isArray(ev.items)) return -1;
  let last = -1;
  for (let i = 0; i < ev.items.length; i++) {
    if (isSermonPart(ev.items[i]?.servicePart)) last = i;
  }
  if (last < 0) return -1;
  while (ev.items[last+1]?.responseGroup) last++;
  return last + 1;
}
