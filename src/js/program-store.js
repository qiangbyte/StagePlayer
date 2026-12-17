// 节目单数据：条目规范化、长正文外置存储

import { fileName, lsGet } from './util.js';
import { kinds } from './service-plan.js';
import { defaultPrayer } from './service-prayer.js';

/** 空白页大段歌词外置，避免撑爆 localStorage */
export const LS_BODIES = 'sp.program.bodies';

export function bodyStore() {
  const m = lsGet(LS_BODIES, {});
  return m && typeof m === 'object' ? m : {};
}

function hydrateBlankBody(it) {
  if (!it || (it.type !== 'blank' && it.type !== 'bible')) return it;
  if (it.body) return it;
  const bodies = bodyStore();
  const ref = it._bodyRef || it.id;
  if (ref && bodies[ref]) it.body = bodies[ref];
  return it;
}

export function normalizeItem(it) {
  if (!it || typeof it !== 'object') return null;
  if (it.type === 'blank') {
    const blankKind = ['lyric','prayer'].includes(it.blankKind) ? it.blankKind : 'title';
    const title = (it.title || '').trim() || (blankKind === 'title' ? '歌曲名称' : '歌词');
    const name = (it.name != null && String(it.name))
      || (blankKind === 'lyric'
        ? `${title} · 歌词${it.lyricIndex != null ? ` ${it.lyricIndex}` : ''}`
        : `${title} · 歌名`);
    const item = {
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
    const item = {
      ...it,
      type: 'bible',
      sn: +it.sn || 0,
      bookName: it.bookName || '',
      bookShort: it.bookShort || '',
      chapter: +it.chapter || 1,
      verseFrom: +it.verseFrom || 1,
      verseTo: +it.verseTo || +it.verseFrom || 1,
      rangeFrom: +it.rangeFrom || +it.verseFrom || 1,
      rangeTo: +it.rangeTo || +it.verseTo || 1,
      ref,
      refFull: it.refFull || ref,
      body: it.body || '',
      theme: it.theme || 'gradient',
      accent: it.accent || '',
      pageIndex: +it.pageIndex || 1,
      pageTotal: +it.pageTotal || 1,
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

export function normalizeEvents(list) {
  if (!Array.isArray(list)) return [];
  return list.map((ev) => {
    if (!ev || typeof ev !== 'object') return null;
    const items = Array.isArray(ev.items)
      ? ev.items.map(normalizeItem).filter(Boolean)
      : [];
    // 内置流程沿用 creed 键，只更改归属，不重建页或调整历史顺序。
    let service = ev.service;
    if (Object.hasOwn(kinds, service?.kind)) {
      for (const item of items) {
        if (item.servicePart === 'welcome') {
          item.servicePart = 'creed';
          item.legacyWelcome = true;
        }
      }
      // 只补一次旧场次的空环节。自备文稿和后续手动删除均保留。
      if (!service.prayerInitialized) {
        if (!items.some(i => i.servicePart === 'prayer')) items.push(defaultPrayer('prayer-'+ev.id));
        service = {...service,prayerInitialized:true};
      }
    }
    return { ...ev, ...(service && {service}), name: ev.name || '未命名演出', items };
  }).filter(Boolean);
}

export function countItems(list) {
  return (Array.isArray(list) ? list : []).reduce((n, e) => n + (e.items?.length || 0), 0);
}
