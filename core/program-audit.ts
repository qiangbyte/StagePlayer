import type {ProgramItem, ProgramEvent} from './program-store.js';
import type {LibrarySong} from './lyrics-show.js';
interface Label {itemId?: ProgramItem['id']; label?: string}
interface Reference extends Label {role: string; required: boolean}
export interface Issue extends Label {
  level: 'err' | 'warn' | 'ok';
  title: string;
  detail: string;
  type?: ProgramItem['type'];
}
import { songSheet } from './lyrics-layout.js';
import { programLyricBg } from './program-relink.js';

// 节目单中的歌词卡按段保存快照，播放时优先从歌词库读取。按实际播放规则逐项核对。
export function auditProgram(event: (ProgramEvent & {lobby?: {bgImage?: string}}) | null, songs: LibrarySong[]) {
  const items = event?.items || [];
  const files = new Map<string, Reference[]>();
  const issues: Issue[] = [];
  const library = new Map(songs.filter(s => s?.id).map(s => [s.id, s]));
  const sheets = new Map<ProgramItem | LibrarySong, ReturnType<typeof songSheet>>();
  let lyricCount = 0;
  function file(path: string | undefined, role: string, ref: Label | null, required = false) {
    const key = String(path || '').trim();
    if (!key) {
      if (required) issues.push({ ...ref, level: 'err', title: role + '未指定文件', detail: '请重新选择素材。' });
      return;
    }
    if (/^(https?:|data:|blob:)/i.test(key)) return;
    if (!files.has(key)) files.set(key, []);
    files.get(key)!.push({ ...ref, role, required });
  }
  file(event?.lobby?.bgImage, '候场背景', null);
  items.forEach((it, index) => {
    const ref = { itemId: it.id, label: '#' + (index + 1) + ' ' + (it.name || it.title || '未命名') };
    const flag = (level: Issue['level'], title: string, detail: string) => issues.push({ ...ref, type: it.type, level, title, detail });
    if (['audio', 'video', 'image', 'ppt', 'pdf'].includes(it.type!)) {
      file(it.path, '节目素材', ref, true);
      if (['ppt', 'pdf'].includes(it.type!) && it.page != null &&
          (!Number.isInteger(it.page) || it.page < 0 || (it.pages! > 0 && it.page >= it.pages!))) {
        flag('err', '文稿页码超出范围', '请重新选择有效的文稿页。');
      }
    } else if (it.type === 'blank') {
      file(it.bgImage, '页面背景', ref);
    } else if (it.type === 'bible') {
      if (!it.body?.trim()) flag('warn', '经文没有正文', '请确认是否只需显示经文出处。');
    } else if (it.type === 'lyrics') {
      lyricCount++;
      const lib = library.get(it.songId!);
      const source = lib || it;
      const bg = programLyricBg(it, lib);
      if (bg?.mode === 'image' || bg?.mode === 'video') file(bg[bg.mode], '歌词背景', ref);
      if (!sheets.has(source)) sheets.set(source, songSheet(source));
      const sheet = sheets.get(source)!;
      if (!sheet.lines.length) {
        flag('err', '歌词为空', '当前条目无法投出歌词，请补充正文。');
      } else if (!lib && it.songId) {
        flag('warn', '原歌已不在歌词库', '播放时将使用节目单中保存的歌词快照。');
      } else if (lib && Number.isInteger(it.sectionIndex)) {
        const sec = sheet.sections[it.sectionIndex!];
        if (!sec) {
          flag('err', '歌词页已不存在', '原第 ' + (it.sectionIndex! + 1) + ' 页超出当前 ' +
            sheet.sections.length + ' 页的范围，已阻止播放。请重新加入歌曲。');
        } else {
          const saved = String(it.text || '').replace(/^\[封面\]\s*/, '').replace(/\r/g, '').trim();
          const actual = sheet.lines.slice(sec.start, sec.end).join('\n').trim();
          if (saved && saved !== actual) {
            flag('warn', '歌词与节目单快照不同', '实际播放「' + actual.slice(0, 60).replace(/\n/g, ' / ') + '」，请核对分段和顺序。');
          }
        }
      } else if (lib && sheet.sections.every(s => s.type === 'cover')) {
        flag('warn', '歌曲只有封面', '请确认是否缺少歌词正文。');
      }
    } else {
      flag('err', '无法识别的节目类型', String(it.type || '类型为空'));
    }
  });
  return { files, issues, lyricCount };
}

export function missingFiles(files: Map<string, Reference[]>, available: Iterable<string>) {
  const existing = new Set(available);
  const missing: (Issue & Reference & {missingPath: string})[] = [];
  for (const [path, refs] of files) {
    if (existing.has(path)) continue;
    const ref = refs.find(x => x.required) || refs[0];
    missing.push({
      ...ref,
      level: ref.required ? 'err' : 'warn',
      title: ref.role + '缺失' + (refs.length > 1 ? ' · 共 ' + refs.length + ' 处引用' : ''),
      detail: path, missingPath: path,
    });
  }
  return missing;
}
