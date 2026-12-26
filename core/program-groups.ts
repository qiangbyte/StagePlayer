import type { ProgramItem as Item } from './program-store.js';
import { fileName } from './util.js';
import { getDisplayName } from './media-library.js';
export interface Group {
  groupKey: string | null; type: Item['type']; start: number; end: number; count: number;
  ids: Item['id'][]; icon: string; typeCls: string; title: string; eventId?: string; row?: HTMLElement;
  firstPage: number; lastPage: number; docPages: number;
}
/** 清理本地缓存路径里的 16 位哈希前缀，让目录名更干净直观 */
function cleanOutlineTitle(raw: string) {
  const s = String(raw || '').trim();
  if (!s) return '未命名';
  return s.replace(/^[0-9a-f]{12,24}_/i, '').trim() || s;
}

/**
 * 把节目单扁平条目按「连续同来源」聚合成左侧节目目录：
 * - 连续同 path 的 PPT/PDF 页 → 合并为 1 条（显示文稿名 + N页）
 * - 连续同 songId 的歌词段 → 合并为 1 条（显示歌名 + N段）
 * - 音频 / 视频 / 图片 / 圣经 / 空白页 → 独立 1 条
 */
export function buildProgramOutline(items: Item[]) {
  const groups: Group[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    let groupKey = null;
    if ((it.type === 'ppt' || it.type === 'pdf') && it.path) {
      groupKey = `${it.type}:${it.path}`;
    } else if (it.type === 'lyrics' && it.songId) {
      groupKey = `lyrics:${it.songId}`;
    }

    const prev = groups[groups.length - 1];
    const last = items[i-1];
    const contiguous = it.type === 'lyrics'
      ? it.sectionIndex == null || last?.sectionIndex == null || it.sectionIndex === last.sectionIndex + 1
      : it.page != null && prev && it.page === prev.lastPage + 1;
    if (!it.chapterTitle && groupKey && prev && prev.groupKey === groupKey && contiguous && last?.servicePart === it.servicePart) {
      prev.end = i + 1;
      prev.count += 1;
      prev.ids.push(it.id);
      if (it.type === 'ppt' || it.type === 'pdf') {
        prev.lastPage = it.page ?? prev.lastPage;
        prev.docPages = Math.max(prev.docPages || 0, Number(it.pages) || 0);
      }
      continue;
    }

    let icon = '•';
    let typeCls = '';
    let title = '';
    if (it.type === 'ppt') {
      icon = 'P';
      typeCls = 't-ppt';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PPT');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'pdf') {
      icon = 'PDF';
      typeCls = 't-pdf';
      const base = it.path ? getDisplayName(it.path, fileName(it.path).replace(/\.[^.]+$/, '')) : (it.name || 'PDF');
      title = cleanOutlineTitle(base);
    } else if (it.type === 'lyrics') {
      const isBibleSec = /^经文/.test(String(it.sectionLabel || '')) || /^\s*\[经文/m.test(String(it.text || ''));
      icon = isBibleSec ? '经' : '词';
      typeCls = isBibleSec ? 't-bible' : 't-lyrics';
      const rawName = String(it.name || '歌词').replace(/\s*·\s*(歌名|歌名页|T\s*封面|T\s*歌名页|第\d+段|V\d*\s*主歌|C\d*\s*副歌|经文\s*\d*).*$/i, '');
      title = cleanOutlineTitle(rawName || it.name || '歌词');
    } else if (it.type === 'video') {
      icon = '▶';
      typeCls = 't-video';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '视频'));
    } else if (it.type === 'audio') {
      icon = '♪';
      typeCls = 't-audio';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '音乐'));
    } else if (it.type === 'image') {
      icon = '图';
      typeCls = 't-image';
      title = cleanOutlineTitle(it.name || (it.path ? fileName(it.path).replace(/\.[^.]+$/, '') : '图片'));
    } else if (it.type === 'bible') {
      icon = '经';
      typeCls = 't-bible';
      title = String(it.name || it.ref || '经文').trim();
    } else {
      icon = '页';
      typeCls = 't-blank';
      title = String(it.name || '空白页').trim();
    }

    groups.push({
      groupKey,
      type: it.type,
      start: i,
      end: i + 1,
      count: 1,
      ids: [it.id],
      icon,
      typeCls,
      title: it.chapterTitle || title,
      firstPage: it.page ?? 0,
      lastPage: it.page ?? 0,
      docPages: Number(it.pages) || 0,
    });
  }
  // 同一份文稿被穿插节目分开时，按出场顺序标示各段，原页码独立显示。
  const sources=new Map<string, Group[]>();
  for(const g of groups) {
    if(!g.groupKey || (g.type!=='pdf' && g.type!=='ppt')) continue;
    const parts=sources.get(g.groupKey) || [];
    parts.push(g);
    sources.set(g.groupKey,parts);
  }
  for(const parts of sources.values()) {
    if(parts.length>1) parts.forEach((g,i)=>{
      if(!items[g.start].chapterTitle) g.title=`${i+1}/${parts.length} 段 · ${g.title}`;
    });
  }
  return groups;
}

export function groupRange(g: Group) {
  if (g.type==='pdf' || g.type==='ppt') {
    return '第 '+(g.firstPage+1)+(g.count>1?'–'+(g.lastPage+1):'')+' 页';
  }
  return '#'+(g.start+1)+(g.count>1?'–'+g.end:'');
}
