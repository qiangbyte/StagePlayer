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
