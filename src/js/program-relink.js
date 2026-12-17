// 只修改当前演出的引用。歌词库由多场演出共享，不在这里替换其背景。
const fileKey = path => path.split(/[\\/]/).pop().toLowerCase();
const folder = path => path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
const pathKey = path => path.replace(/\\/g, '/').toLowerCase();
const originalName = path => path.slice(folder(path).length).replace(/^[\da-f]{16}_/i, '');

// 背景只跟随同一份原素材。歌词库主动换图、换视频或改成绿幕后，以新设置为准。
export function programLyricBg(item, song) {
  if (!song) return item?.bg;
  const bg = song.bg;
  const local = item?.bg;
  // 临时切绿幕不会丢掉主屏图片或视频的本场路径。
  const source = bg?.mode === 'chroma' ? song.origBg : bg;
  const mode = source?.mode;
  if ((mode === 'image' || mode === 'video') && local?.[mode] &&
      local.relinkedFrom && local.relinkedFrom === source[mode]) {
    return { ...bg, [mode]: local[mode], relinkedFrom: local.relinkedFrom };
  }
  return bg;
}

export function showFileRefs(event, songs = []) {
  const library = new Map(songs.map(s => [s.id, s]));
  const refs = new Map();
  function add(obj, field, label, path = obj?.[field], extra) {
    if (!path || /^(https?:|data:|blob:)/i.test(path)) return;
    if (!refs.has(path)) refs.set(path, []);
    refs.get(path).push({ id: field === 'bgImage' && obj === event.lobby ? null : obj.id,
      field, type: obj.type, page: obj.page, pages: obj.pages, label, ...extra });
  }
  add(event?.lobby, 'bgImage', '候场');
  event?.items?.forEach((item, i) => {
    if (item.type === 'blank') add(item, 'bgImage', '#' + (i + 1));
    if (item.type === 'lyrics') {
      const song = library.get(item.songId);
      const bg = programLyricBg(item, song);
      const mode = bg?.mode;
      if ((mode === 'image' || mode === 'video') && bg[mode]) {
        add(item, 'bg', '#' + (i + 1), bg[mode], {
          mode, songId: item.songId, source: song?.bg?.[mode], previous: item.bg && { ...item.bg },
        });
      }
    }
    if (['image','audio','video','ppt','pdf'].includes(item.type)) add(item, 'path', '#' + (i + 1));
  });
  return refs;
}

export function matchShowFiles(refs, paths) {
  const selected = new Map();
  const ambiguous = new Set();
  for (const path of new Set(paths)) {
    const key = fileKey(path);
    if (selected.has(key)) ambiguous.add(key);
    selected.set(key, path);
  }
  const seen = new Set();
  const originals = new Set();
  const conflicts = new Set();
  for (const path of refs.keys()) {
    const key = fileKey(path);
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
    const original = originalName(path).toLowerCase();
    if (originals.has(original)) conflicts.add(original);
    originals.add(original);
  }
  return Array.from(refs, ([from, links]) => {
    const key = fileKey(from);
    const original = originalName(from).toLowerCase();
    const legacy = !selected.has(key) && key !== original;
    const to = selected.get(legacy ? original : key);
    const conflict = ambiguous.has(key) || (legacy && (conflicts.has(original) || ambiguous.has(original)));
    const reason = conflict ? '存在多个同名文件，请逐条重选' : !to ? '未选到同名文件' :
      pathKey(from) === pathKey(to) ? '原路径未改变，请重新自检' : '';
    return { from, to, links, reason, conflict, suggested: legacy ? '旧版文件名' : '' };
  });
}

// 只从手选同名文件推导目录对应关系，不遍历磁盘，也不把推测结果继续用作依据。
export async function findShowFiles(refs, paths, existing) {
  const matches = matchShowFiles(refs, paths);
  const folders = new Map();
  for (const m of matches) {
    if (m.reason || m.suggested) continue;
    const old = pathKey(folder(m.from));
    const dest = folder(m.to);
    if (!old || !dest) continue;
    const prev = folders.get(old);
    folders.set(old, prev === undefined || pathKey(prev) === pathKey(dest) ? dest : '');
  }
  const candidates = new Map();
  for (const m of matches) {
    const dest = folders.get(pathKey(folder(m.from)));
    if (!dest || m.to || m.conflict) continue;
    const name = originalName(m.from);
    if (!name || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) continue;
    if (pathKey(dest + name) !== pathKey(m.from)) candidates.set(dest + name, m);
  }
  if (candidates.size) {
    const available = new Set(await existing([...candidates.keys()]));
    for (const [to, m] of candidates) {
      if (available.has(to)) {
        m.to = to;
        m.reason = '';
        m.suggested = m.suggested ? '同目录 · 旧版文件名' : '同目录发现';
      }
    }
  }
  return matches;
}

export function checkPageCount(links, count) {
  if (!Number.isInteger(count) || count < 1) return '无法读取页数';
  if (links.some(r => r.page != null && (!Number.isInteger(r.page) || r.page < 0 || r.page >= count))) {
    return '新文稿只有 ' + count + ' 页，所需页码不存在';
  }
  const changed = links.find(r => r.pages > 0 && r.pages !== count);
  return changed ? '页数不符，原文稿 ' + changed.pages + ' 页，新文稿 ' + count + ' 页' : '';
}

// 全部核对后再统一写入，防止文件选择期间改场、重新排序或编辑造成误替换。
export function resolveShowChanges(event, matches, undo = false, songs = []) {
  const items = new Map(event.items.map(item => [item.id, item]));
  const library = new Map(songs.map(s => [s.id, s]));
  const changes = [];
  const refs = undo ? null : showFileRefs(event, songs);
  for (const { from, to, links, reason } of matches) {
    if (refs && JSON.stringify(refs.get(from)) !== JSON.stringify(links)) {
      throw new Error('节目顺序或引用已变动，请重新自检');
    }
    for (const link of links) {
      const obj = link.id === null ? event.lobby : items.get(link.id);
      if (reason || !to || !obj || obj.type !== link.type || obj.page !== link.page || obj.pages !== link.pages) {
        throw new Error('节目已变动，未修改路径，请重新自检');
      }
      if (link.field === 'bg' && obj.type === 'lyrics') {
        const song = library.get(obj.songId);
        const bg = programLyricBg(obj, song);
        if (obj.songId !== link.songId || song?.bg?.[link.mode] !== link.source ||
            bg?.mode !== link.mode || bg[link.mode] !== (undo ? to : from)) {
          throw new Error('歌词背景已变动，请重新自检');
        }
        const value = { ...bg, [link.mode]: to };
        if (link.source) value.relinkedFrom = link.source;
        changes.push({ obj, field: 'bg', value: undo ? link.previous : value });
        continue;
      }
      if (obj[link.field] !== (undo ? to : from)) throw new Error('素材路径已变动，请重新自检');
      changes.push({ obj, field: link.field, value: undo ? from : to });
    }
  }
  return changes;
}
