// 旧版节目行可能缺少字段。保留其他模块存入的扩展数据。
export type SongBackground = Partial<NonNullable<import('./render.js').LyricShow['bg']>> & {
  _prevColor?: string;
  relinkedFrom?: string;
};
export interface StoredItem {
  planSec?: number | null;
  duration?: number;
  _walkSec?: number;
  _startedAt?: number | null;
  startAt?: number;
  fadeIn?: number;
  fadeOut?: number;
  loop?: string | boolean;
  vocalCancel?: boolean;
  sectionIndex?: number;
  sectionLabel?: string;
  totalSections?: number;
  cue?: Record<string, unknown>;
  cueTime?: string;
  cueDate?: string;
  cueFired?: boolean;
  _cueRetryAt?: number;
  songId?: string;
  text?: string;
  customText?: boolean;
  lyricTheme?: {
    gradient?:string; dim?:number; mode?:'line'|'line2'|'page';
    style?:Pick<NonNullable<import('./render.js').LyricShow['style']>,
      'scale'|'font'|'anim'|'textColor'|'letterSpacing'|'lineHeight'|'valign'|'textFx'|'showLabel'|'showTitle'>;
  };
  bg?: SongBackground;
  fontScale?: number | null;
  coverScale?: number | null;
  packedLyricBg?: boolean;
  id?: string | number;
  type?: 'blank' | 'bible' | 'ppt' | 'pdf' | 'audio' | 'video' | 'image' | 'lyrics';
  path?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  accent?: string;
  bgPreset?: string;
  bgImage?: string;
  readingLayout?: 'verse' | 'passage';
  fontPercent?: number;
  versionLabel?: string;
  passageRef?: string;
  bookName?: string;
  bookShort?: string;
  refFull?: string;
  theme?: string;
  page?: number;
  pages?: number;
  responseGroup?: string;
  responseTitle?: string;
  note?: string;
  chapterTitle?: string;
  chapterColor?:string;
  skipped?:boolean;
  body?: string;
  _bodyRef?: string;
  blankKind?: string;
  lyricIndex?: number | null;
  ref?: string;
  sn?: number | string;
  chapter?: number | string;
  verseFrom?: number | string;
  verseTo?: number | string;
  rangeFrom?: number | string;
  rangeTo?: number | string;
  pageIndex?: number | string;
  pageTotal?: number | string;
  draftSong?: import('./lyrics-show.js').Draft & {pages?: number};
  servicePart?: string;
  legacyWelcome?: boolean;
  [key: string]: unknown;
}
export interface ProgramItem extends StoredItem {
  path: string;
  name: string;
}
export interface StoredEvent {
  lobby?: Partial<ReturnType<typeof import('./program-lobby.js').defaultLobby>>;
  audioMode?: string;
  splitAv?: boolean;
  planEnabled?: boolean;
  id?: string;
  name?: string;
  service?: {
    kind: string;
    kindName?: string;
    date?: string;
    session?: string;
    parts?: import('./service-plan.js').Part[];
    noticeFrom?: string;
    noticeReviewed?: boolean;
    prayerInitialized?: boolean;
    skippedDefaults?: string[];
    [key: string]: unknown;
  };
  items?: StoredItem[];
  [key: string]: unknown;
}
export interface ProgramEvent extends StoredEvent {
  name: string;
  items: ProgramItem[];
}

// 节目单数据：条目规范化、兼容旧版外置正文

import { fileName, lsGet } from './util.js';
import { kinds } from './service-plan.js';
import { defaultPrayer } from './service-prayer.js';

/** 仅读取旧版明确引用的歌词 */
export const LS_BODIES = 'sp.program.bodies';

export function bodyStore(): Record<string, unknown> {
  const m = lsGet(LS_BODIES, {});
  return m && typeof m === 'object' ? m as Record<string, unknown> : {};
}

function hydrateBlankBody(it: ProgramItem) {
  if (!it || (it.type !== 'blank' && it.type !== 'bible')) return it;
  if (it.body) return it;
  const bodies = bodyStore();
  const body = (it._bodyRef ? bodies[it._bodyRef] : undefined) ?? bodies[String(it.id)];
  if (typeof body === 'string') {
    it.body = body;
    delete it._bodyRef;
  }
  return it;
}

export function normalizeItem(it: StoredItem): ProgramItem;
export function normalizeItem(it: StoredItem | null): ProgramItem | null;
export function normalizeItem(it: StoredItem | null): ProgramItem | null {
  if (!it || typeof it !== 'object') return null;
  if (it.type === 'blank') {
    const blankKind = ['lyric','prayer'].includes(it.blankKind!) ? it.blankKind : 'title';
    const title = (it.title || '').trim() || (blankKind === 'title' ? '歌曲名称' : '歌词');
    const name = (it.name != null && String(it.name))
      || (blankKind === 'lyric'
        ? `${title} · 歌词${it.lyricIndex != null ? ` ${it.lyricIndex}` : ''}`
        : `${title} · 歌名`);
    const item: ProgramItem = {
      ...it,
      type: 'blank',
      blankKind,
      title,
      subtitle: it.subtitle || '',
      body: it.body || '',
      accent: it.accent || '#e8c56a',
      bgPreset: it.bgPreset || 'auto',
      bgImage: it.bgImage || '',
      path: it.path || '',
      name,
      note: it.note || '',
    };
    return hydrateBlankBody(item);
  }
  if (it.type === 'bible') {
    const ref = (it.ref || '').trim() || '圣经';
    const item: ProgramItem = {
      ...it,
      type: 'bible',
      sn: +it.sn! || 0,
      bookName: it.bookName || '',
      bookShort: it.bookShort || '',
      chapter: +it.chapter! || 1,
      verseFrom: +it.verseFrom! || 1,
      verseTo: +it.verseTo! || +it.verseFrom! || 1,
      rangeFrom: +it.rangeFrom! || +it.verseFrom! || 1,
      rangeTo: +it.rangeTo! || +it.verseTo! || 1,
      ref,
      refFull: it.refFull || ref,
      body: it.body || '',
      theme: it.theme || 'gradient',
      accent: it.accent || '',
      pageIndex: +it.pageIndex! || 1,
      pageTotal: +it.pageTotal! || 1,
      path: '',
      name: (it.name != null && String(it.name)) || ref,
      note: it.note || '',
    };
    return hydrateBlankBody(item);
  }
  const path = it.path || '';
  const name = (it.name != null && String(it.name))
    || (path ? fileName(path).replace(/\.[^.]+$/, '') : '')
    || '未命名';
  return { ...it, path, name, note: it.note || '' };
}

export function normalizeEvents(list: StoredEvent[] | null | undefined): ProgramEvent[] {
  if (!Array.isArray(list)) return [];
  return list.map((ev): ProgramEvent | null => {
    if (!ev || typeof ev !== 'object') return null;
    const items = Array.isArray(ev.items)
      ? ev.items.map(normalizeItem).filter(Boolean) as ProgramItem[]
      : [];
    // 内置流程沿用 creed 键，只更改归属，不重建页或调整历史顺序。
    let service = ev.service;
    if (Object.hasOwn(kinds, service?.kind!)) {
      for (const item of items) {
        if (item.servicePart === 'welcome') {
          item.servicePart = 'creed';
          item.legacyWelcome = true;
        }
      }
      // 只补一次旧场次的空环节。自备文稿和后续手动删除均保留。
      if (!service!.prayerInitialized) {
        if (!items.some(i => i.servicePart === 'prayer')) items.push(defaultPrayer('prayer-'+ev.id));
        service = {...service!,prayerInitialized:true};
      }
    }
    return { ...ev, ...(service && {service}), name: ev.name || '未命名演出', items };
  }).filter(Boolean) as ProgramEvent[];
}

export function countItems(list: StoredEvent[] | null | undefined) {
  return (Array.isArray(list) ? list : []).reduce((n, e) => n + (e.items?.length || 0), 0);
}
