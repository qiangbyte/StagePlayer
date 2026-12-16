export const parts = [
  ['worship', '敬拜诗歌', '每周 · PPT 转歌词'],
  ['creed', '使徒信经', '固定 · 宣告'],
  ['welcome', '欢迎新人', '固定'],
  ['sermon', '证道', '每周 · 翻页笔'],
  ['offering', '乐意奉献', '固定'],
  ['notice', '通知', '可沿用或跳过'],
  ['prayer', '主祷文', '固定'],
];
export const kinds = { sunday: '主日', sabbath: '安息日' };

export function serviceDateWarning(kind, date) {
  if (!date || !Object.hasOwn(kinds, kind)) return '';
  const day = new Date(date+'T12:00:00').getDay();
  const expected = kind === 'sabbath' ? 6 : 0;
  if (!Number.isInteger(day) || day === expected) return '';
  const days = '日一二三四五六';
  return `${date} 是星期${days[day]}，${kinds[kind]}通常在星期${days[expected]}。请核对日期，特殊安排可照常保存。`;
}

export function nextDate(kind, today = new Date()) {
  const d = new Date(today);
  d.setDate(d.getDate() + ((kind === 'sabbath' ? 6 : 0) - d.getDay() + 7) % 7);
  return [d.getFullYear(), d.getMonth()+1, d.getDate()].map(n => String(n).padStart(2,'0')).join('-');
}

export function availableDate(events, kind, today = new Date()) {
  const start = new Date(today);
  let date = nextDate(kind, start);
  while (events.some(e => e.service?.kind === kind && e.service.date === date)) {
    start.setDate(start.getDate() + 7);
    date = nextDate(kind, start);
  }
  return date;
}

export function previous(events, kind, date) {
  return events.filter(e => e.service?.kind === kind && e.service.date < date)
    .sort((a,b) => b.service.date.localeCompare(a.service.date))[0];
}

export function inherited(ev, genId) {
  return parts.flatMap(([key]) => {
    if (key === 'worship' || key === 'sermon') return [];
    return (ev?.items || []).filter(i => i.servicePart === key).map(item => {
      const {cueTime, cueDate, cueFired, cue, _walkSec, _startedAt, _bodyRef, ...copy} = structuredClone(item);
      return {...copy, id: genId()};
    });
  });
}

// 只动指定环节，保留手工插入的其他节目和顺序。
export function replacePart(items, key, incoming) {
  const rank = k => parts.findIndex(([id]) => id === k);
  let at = items.findIndex(i => i.servicePart === key);
  if (at < 0) at = items.findIndex(i => rank(i.servicePart) > rank(key));
  const kept = items.filter(i => i.servicePart !== key);
  kept.splice(at < 0 ? kept.length : at, 0, ...incoming.map(i => ({...i, servicePart:key})));
  return kept;
}

export function sermonBoundary(ev, idx, next) {
  return !!ev?.service && ev.items[idx]?.servicePart === 'sermon' && ev.items[next]?.servicePart !== 'sermon';
}

// 按节目单实际顺序找下一环节。临时插入的回应诗歌没有 servicePart，也要给出提示。
export function serviceProgress(items, activeId) {
  const index = items.findIndex(i => i.id === activeId);
  const key = items[index]?.servicePart;
  const title = item => item?.responseGroup ? '回应诗歌 · '+(item.responseTitle || item.name || '未命名') :
    parts.find(([id]) => id === item?.servicePart)?.[1] || item?.name || '临时节目';
  if (index < 0) return items.length ? '待开始 · '+title(items[0]) : '待筹备';
  let start = index, end = index;
  const response = items[index].responseGroup;
  const same = item => response ? item?.responseGroup === response : key && item?.servicePart === key;
  while (same(items[start-1])) start--;
  while (same(items[end+1])) end++;
  const next = items[end+1];
  const page = (index-start+1)+'/'+(end-start+1);
  const mode = key === 'sermon' ? (index === end ? '末页锁定' : '翻页保护') : '';
  return [title(items[index])+' '+page, mode, next ? '接下来 '+title(next) : '最后环节'].filter(Boolean).join(' · ');
}

// 通知可跳过，沿用时需要核对。缺失文件按环节计数，不按 PPT 页数累加。
export function servicePreparation(items, reviewNotice, lostPaths = new Set()) {
  const required = parts.filter(([key]) => key !== 'notice').length;
  const present = new Set(items.map(item => item.servicePart));
  const lost = new Set(items.filter(item => item.path && lostPaths.has(item.path)).map(item => item.servicePart));
  const pending = new Map();
  let ready = 0;
  for (const [key] of parts) {
    if (lost.has(key)) pending.set(key, '文件缺失');
    else if (key === 'notice') {
      if (reviewNotice && present.has(key)) pending.set(key, '待核对');
    } else if (!present.has(key)) pending.set(key, '待添加');
    else ready++;
  }
  return { required, ready, pending };
}

export function serviceChecks(ev) {
  if (!ev?.service) return [];
  const items = ev.items || [];
  const missing = parts.filter(([id]) => id !== 'notice' && !items.some(i => i.servicePart === id));
  const notice = items.some(i => i.servicePart === 'notice');
  const rows = [{
    level:missing.length ? 'warn':'ok',
    ...(missing.length && { action:'prepare-missing', actionLabel:'补齐环节' }),
    title:missing.length ? '聚会流程待补充' : '聚会流程齐全',
    detail:(missing.length ? '待添加 '+missing.map(p=>p[1]).join('、')+'。' : '固定环节及本周敬拜、证道均已安排。')+
      (notice ? '' : '本次跳过通知。'),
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
  const sermon = items.filter(i => i.servicePart === 'sermon');
  if (!sermon.length) return rows;
  const first = items.indexOf(sermon[0]);
  const separated = items.slice(first,first+sermon.length).some(i=>i.servicePart!=='sermon');
  const problems = [];
  if (separated) problems.push('证道被其他节目隔开，翻页笔会在中途停止。');
  for (let n=0; n<sermon.length; n++) {
    const it = sermon[n];
    if (!['ppt','pdf'].includes(it.type)) {
      problems.push('含非 PPT/PDF 节目，请确认翻页顺序。');
      break;
    }
    const prev = sermon[n-1], next = sermon[n+1];
    const expected = prev && prev.path === it.path ? prev.page + 1 : 0;
    if (it.page !== expected || (it.pages && (!next || it.path!==next.path) && it.page+1!==it.pages)) {
      problems.push('证道页码有跳页或缺页，请核对文稿。');
      break;
    }
  }
  rows.push({level:problems.length?'warn':'ok',title:'证道翻页保护 · '+sermon.length+' 项',
    detail:problems.join('') || '页序连续，PageUp / PageDown 限证道内翻页。开场前请试按翻页笔。',
    itemId:sermon[0].id});
  return rows;
}

/** 临时加歌按加入顺序排在证道后，整首保留，不改变后面固定环节的位置。 */
export function afterSermonIndex(ev) {
  if (!ev?.service || !Array.isArray(ev.items)) return -1;
  let last = -1;
  for (let i = 0; i < ev.items.length; i++) {
    if (ev.items[i]?.servicePart === 'sermon') last = i;
  }
  if (last < 0) return -1;
  while (ev.items[last+1]?.responseGroup) last++;
  return last + 1;
}
