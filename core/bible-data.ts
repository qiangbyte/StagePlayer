export interface Book {
  sn: number; name: string; short: string; nt: boolean; chapters: number; kind: number; py?: string;
}
export interface BibleData {
  id: string; name: string; shortLabel: string;
  books: Book[]; v: Record<number, Record<string, Record<string, string>>>;
}
export interface Version {
  id: string; name: string; shortLabel: string; lang: string; bookCount: number; path: string; builtin: boolean;
}

// 多版本圣经数据：内置和合本 + 本地 SQLite 译本（CUVS/CUVT/CCBS/ESV/KJV/日/法/西/希腊等）
// 支持主译本切换 + 可选第二对照译本（双语同屏）

import { invoke, lsGet, lsSet, pickFiles } from './util.js';

const LS_VER = 'sp.bible.version';
const LS_VER2 = 'sp.bible.version2';
const BUILTIN_ID = 'CUV_BUILTIN';

let versionsList: Version[] | null = null;
let versionsPromise: Promise<Version[]> | null = null;
/** versionId -> { id, name, shortLabel, books, v } */
const versionCache = new Map<string, BibleData>();
const loadingPromises = new Map<string, Promise<BibleData>>();

let currentVersionId = String(lsGet(LS_VER, '') || '');
let secondVersionId = String(lsGet(LS_VER2, '') || '');
let data: BibleData | null = null;
let secondData: BibleData | null = null;

/** 常见中英文别名 → 书卷 sn */
const ALIAS: Record<string, number> = {
  创世记: 1, 创: 1, 創世記: 1, 創: 1, 创世纪: 1, Genesis: 1, Gen: 1,
  出埃及记: 2, 出: 2, 出埃及記: 2, Exodus: 2, Exo: 2, Ex: 2,
  利未记: 3, 利: 3, 利未記: 3, Leviticus: 3, Lev: 3,
  民数记: 4, 民: 4, 民數記: 4, Numbers: 4, Num: 4,
  申命记: 5, 申: 5, 申命記: 5, Deuteronomy: 5, Deut: 5, Deu: 5,
  约书亚记: 6, 书: 6, 约书亚: 6, 約書亞記: 6, 書: 6, Joshua: 6, Jos: 6, Josh: 6,
  士师记: 7, 士: 7, 士師記: 7, Judges: 7, Jdg: 7, Judg: 7,
  路得记: 8, 得: 8, 路得記: 8, Ruth: 8, Rut: 8,
  撒母耳记上: 9, 撒上: 9, 撒母耳記上: 9, '1Samuel': 9, '1Sam': 9,
  撒母耳记下: 10, 撒下: 10, 撒母耳記下: 10, '2Samuel': 10, '2Sam': 10,
  列王纪上: 11, 王上: 11, 列王紀上: 11, '1Kings': 11, '1Ki': 11,
  列王纪下: 12, 王下: 12, 列王紀下: 12, '2Kings': 12, '2Ki': 12,
  历代志上: 13, 代上: 13, 歷代志上: 13, '1Chronicles': 13, '1Ch': 13,
  历代志下: 14, 代下: 14, 歷代志下: 14, '2Chronicles': 14, '2Ch': 14,
  以斯拉记: 15, 拉: 15, 以斯拉記: 15, Ezra: 15, Ezr: 15,
  尼希米记: 16, 尼: 16, 尼希米記: 16, Nehemiah: 16, Neh: 16,
  以斯帖记: 17, 斯: 17, 以斯帖記: 17, Esther: 17, Est: 17,
  约伯记: 18, 伯: 18, 約伯記: 18, Job: 18,
  诗篇: 19, 诗: 19, 詩篇: 19, 詩: 19, Psalms: 19, Psalm: 19, Psa: 19, Ps: 19,
  箴言: 20, 箴: 20, Proverbs: 20, Pro: 20, Prov: 20,
  传道书: 21, 传: 21, 傳道書: 21, 傳: 21, Ecclesiastes: 21, Ecc: 21,
  雅歌: 22, 歌: 22, SongofSolomon: 22, Song: 22, Sng: 22,
  以赛亚书: 23, 赛: 23, 以赛亚: 23, 以賽亞書: 23, 賽: 23, Isaiah: 23, Isa: 23,
  耶利米书: 24, 耶: 24, 耶利米: 24, 耶利米書: 24, Jeremiah: 24, Jer: 24,
  耶利米哀歌: 25, 哀: 25, Lamentations: 25, Lam: 25,
  以西结书: 26, 结: 26, 以西结: 26, 以西結書: 26, 結: 26, Ezekiel: 26, Eze: 26, Ezk: 26,
  但以理书: 27, 但: 27, 但以理: 27, 但以理書: 27, Daniel: 27, Dan: 27,
  何西阿书: 28, 何: 28, 何西阿書: 28, Hosea: 28, Hos: 28,
  约珥书: 29, 珥: 29, 約珥書: 29, Joel: 29, Jol: 29,
  阿摩司书: 30, 摩: 30, 阿摩司書: 30, Amos: 30, Amo: 30,
  俄巴底亚书: 31, 俄: 31, 俄巴底亞書: 31, Obadiah: 31, Oba: 31,
  约拿书: 32, 拿: 32, 約拿書: 32, Jonah: 32, Jon: 32,
  弥迦书: 33, 弥: 33, 彌迦書: 33, 彌: 33, Micah: 33, Mic: 33,
  那鸿书: 34, 鸿: 34, 那鴻書: 34, 鴻: 34, Nahum: 34, Nah: 34,
  哈巴谷书: 35, 哈: 35, 哈巴谷書: 35, Habakkuk: 35, Hab: 35,
  西番雅书: 36, 番: 36, 西番雅書: 36, Zephaniah: 36, Zep: 36,
  哈该书: 37, 该: 37, 哈該書: 37, 該: 37, Haggai: 37, Hag: 37,
  撒迦利亚书: 38, 亚: 38, 撒迦利亞書: 38, 亞: 38, Zechariah: 38, Zec: 38,
  玛拉基书: 39, 玛: 39, 瑪拉基書: 39, 瑪: 39, Malachi: 39, Mal: 39,
  马太福音: 40, 太: 40, 马太: 40, 馬太福音: 40, Matthew: 40, Mat: 40, Matt: 40,
  马可福音: 41, 可: 41, 马可: 41, 馬可福音: 41, Mark: 41, Mar: 41, Mrk: 41,
  路加福音: 42, 路: 42, 路加: 42, Luke: 42, Luk: 42,
  约翰福音: 43, 约: 43, 约翰: 43, 約翰福音: 43, 約: 43, John: 43, Joh: 43, Jhn: 43,
  使徒行传: 44, 徒: 44, 使徒行傳: 44, Acts: 44, Act: 44,
  罗马书: 45, 罗: 45, 罗马: 45, 羅馬書: 45, 羅: 45, Romans: 45, Rom: 45,
  哥林多前书: 46, 林前: 46, 哥林多前書: 46, '1Corinthians': 46, '1Cor': 46,
  哥林多后书: 47, 林后: 47, 哥林多後書: 47, 林後: 47, '2Corinthians': 47, '2Cor': 47,
  加拉太书: 48, 加: 48, 加拉太書: 48, Galatians: 48, Gal: 48,
  以弗所书: 49, 弗: 49, 以弗所: 49, 以弗所書: 49, Ephesians: 49, Eph: 49,
  腓立比书: 50, 腓: 50, 腓立比: 50, 腓立比書: 50, Philippians: 50, Php: 50, Phil: 50,
  歌罗西书: 51, 西: 51, 歌罗西: 51, 歌羅西書: 51, Colossians: 51, Col: 51,
  帖撒罗尼迦前书: 52, 帖前: 52, 帖撒羅尼迦前書: 52, '1Thessalonians': 52, '1Th': 52,
  帖撒罗尼迦后书: 53, 帖后: 53, 帖撒羅尼迦後書: 53, 帖後: 53, '2Thessalonians': 53, '2Th': 53,
  提摩太前书: 54, 提前: 54, 提摩太前書: 54, '1Timothy': 54, '1Ti': 54, '1Tim': 54,
  提摩太后书: 55, 提后: 55, 提摩太後書: 55, 提後: 55, '2Timothy': 55, '2Ti': 55, '2Tim': 55,
  提多书: 56, 多: 56, 提多書: 56, Titus: 56, Tit: 56,
  腓利门书: 57, 门: 57, 腓利門書: 57, 門: 57, Philemon: 57, Phm: 57,
  希伯来书: 58, 来: 58, 希伯来: 58, 希伯來書: 58, 來: 58, Hebrews: 58, Heb: 58,
  雅各书: 59, 雅: 59, 雅各: 59, 雅各書: 59, James: 59, Jas: 59, Jam: 59,
  彼得前书: 60, 彼前: 60, 彼得前書: 60, '1Peter': 60, '1Pe': 60, '1Pet': 60,
  彼得后书: 61, 彼后: 61, 彼得後書: 61, 彼後: 61, '2Peter': 61, '2Pe': 61, '2Pet': 61,
  约翰壹书: 62, 约壹: 62, 约翰一书: 62, 约一: 62, 約翰壹書: 62, 約壹: 62, 約翰一書: 62, '1John': 62, '1Jn': 62,
  约翰贰书: 63, 约贰: 63, 约翰二书: 63, 约二: 63, 約翰貳書: 63, 約貳: 63, 約翰二書: 63, '2John': 63, '2Jn': 63,
  约翰叁书: 64, 约叁: 64, 约翰三书: 64, 约三: 64, 約翰參書: 64, 約參: 64, 約翰三書: 64, '3John': 64, '3Jn': 64,
  犹大书: 65, 犹: 65, 猶大書: 65, 猶: 65, Jude: 65, Jud: 65,
  启示录: 66, 启: 66, 启示: 66, 啟示錄: 66, 啟: 66, Revelation: 66, Rev: 66,
};

function registerAliasesFrom(d: BibleData) {
  for (const b of d?.books || []) {
    if (b.short) {
      ALIAS[b.short] = b.sn;
      ALIAS[String(b.short).toUpperCase()] = b.sn;
    }
    if (b.name) {
      ALIAS[b.name] = b.sn;
      ALIAS[String(b.name).replace(/\s+/g, '')] = b.sn;
      ALIAS[String(b.name).replace(/\s+/g, '').toUpperCase()] = b.sn;
    }
    if (b.py) ALIAS[String(b.py).toUpperCase()] = b.sn;
  }
}

export async function listBibleVersions({ refresh = false } = {}) {
  if (!refresh && versionsList) return versionsList;
  if (!refresh && versionsPromise) return versionsPromise;
  versionsPromise = invoke('bible_list_versions')
    .then((list) => {
      if (Array.isArray(list) && list.length) {
        versionsList = list;
        return list;
      }
      versionsList = [{
        id: BUILTIN_ID, name: '和合本（内置简体）', shortLabel: '和合本',
        lang: 'zh-Hans', bookCount: 66, path: '', builtin: true,
      }];
      return versionsList;
    })
    .catch(() => {
      versionsList = [{
        id: BUILTIN_ID, name: '和合本（内置简体）', shortLabel: '和合本',
        lang: 'zh-Hans', bookCount: 66, path: '', builtin: true,
      }];
      return versionsList;
    })
    .finally(() => {
      versionsPromise = null;
    });
  return versionsPromise;
}

async function loadVersionPayload(versionId: string) {
  const id = String(versionId || BUILTIN_ID);
  if (versionCache.has(id)) return versionCache.get(id)!;
  if (loadingPromises.has(id)) return loadingPromises.get(id)!;

  const p = (async () => {
    let payload;
    if (id === BUILTIN_ID) {
      const r = await fetch(new URL('../data/bible-cuv.json', import.meta.url));
      if (!r.ok) throw new Error('无法加载内置圣经数据');
      const raw = await r.json() as Pick<BibleData, 'books' | 'v'>;
      payload = {
        id: BUILTIN_ID,
        name: '和合本（内置简体）',
        shortLabel: '和合本',
        books: raw.books || [],
        v: raw.v || {},
      };
    } else {
      payload = await invoke('bible_load_version', { versionId: id });
    }
    registerAliasesFrom(payload);
    versionCache.set(id, payload);
    return payload;
  })().finally(() => {
    loadingPromises.delete(id);
  });

  loadingPromises.set(id, p);
  return p;
}

export async function ensureBible(versionId: string | null = null) {
  const list = await listBibleVersions();
  let targetId = versionId || currentVersionId;
  if (!targetId || !list.some((v) => v.id === targetId)) {
    targetId = (list.find((v) => v.id === 'CUVS') || list[0])?.id || BUILTIN_ID;
  }
  currentVersionId = targetId;
  data = await loadVersionPayload(targetId);

  // 若开启了第二对照译本，同步懒加载
  if (secondVersionId && secondVersionId !== targetId && list.some((v) => v.id === secondVersionId)) {
    try {
      secondData = await loadVersionPayload(secondVersionId);
    } catch {
      secondData = null;
    }
  } else {
    secondData = null;
  }
  return data;
}

export async function setBibleVersion(versionId: string) {
  const id = String(versionId || '').trim();
  if (!id) return data;
  currentVersionId = id;
  lsSet(LS_VER, id);
  const d = await ensureBible(id);
  document.dispatchEvent(new CustomEvent('sp:bible-version-changed', {
    detail: { versionId: currentVersionId, secondVersionId },
  }));
  return d;
}

export async function setSecondBibleVersion(versionId: string) {
  const id = String(versionId || '').trim();
  secondVersionId = id === currentVersionId ? '' : id;
  lsSet(LS_VER2, secondVersionId);
  if (secondVersionId) {
    try {
      secondData = await loadVersionPayload(secondVersionId);
    } catch {
      secondData = null;
    }
  } else {
    secondData = null;
  }
  document.dispatchEvent(new CustomEvent('sp:bible-version-changed', {
    detail: { versionId: currentVersionId, secondVersionId },
  }));
  return secondData;
}

export function getCurrentBibleVersionId() {
  return currentVersionId || BUILTIN_ID;
}

export function getSecondBibleVersionId() {
  return secondVersionId || '';
}

export function getCurrentBibleVersionInfo() {
  const id = getCurrentBibleVersionId();
  return (versionsList || []).find((v) => v.id === id)
    || (data ? { id: data.id, name: data.name, shortLabel: data.shortLabel } : { id: BUILTIN_ID, name: '和合本', shortLabel: '和合本' });
}

export function getSecondBibleVersionInfo() {
  if (!secondVersionId || !secondData) return null;
  return (versionsList || []).find((v) => v.id === secondVersionId)
    || { id: secondData.id, name: secondData.name, shortLabel: secondData.shortLabel };
}

export async function importBibleDbFiles() {
  const files = await pickFiles(
    [{ name: '圣经 SQLite 数据库 (.db)', extensions: ['db'] }],
    '选择要导入的圣经译本 .db 文件（可多选）',
  );
  if (!files?.length) return 0;
  const n = await invoke('bible_import_db_files', { paths: files });
  if (n > 0) {
    await listBibleVersions({ refresh: true });
    document.dispatchEvent(new CustomEvent('sp:bible-version-changed', {
      detail: { versionId: currentVersionId, secondVersionId, refreshed: true },
    }));
  }
  return n;
}

export function getBooks() {
  return data?.books || [];
}

export function getBook(sn: number) {
  return (data?.books || []).find((b) => b.sn === +sn) || null;
}

export function chapterCount(sn: number) {
  const book = getBook(sn);
  if (!book) return 0;
  const chMap = data?.v?.[sn];
  if (!chMap) return book.chapters || 0;
  return Math.max(book.chapters || 0, ...Object.keys(chMap).map(Number));
}

export function verseCount(sn: number, ch: number) {
  const map = data?.v?.[sn]?.[ch];
  if (!map) return 0;
  return Math.max(0, ...Object.keys(map).map(Number));
}

export function getVerse(sn: number, ch: number, vs: number) {
  return data?.v?.[sn]?.[ch]?.[vs] || '';
}

export function getSecondVerse(sn: number, ch: number, vs: number) {
  return secondData?.v?.[sn]?.[ch]?.[vs] || '';
}

export function getVerses(sn: number, ch: number, from: number, to: number) {
  const start = Math.min(+from, +to);
  const end = Math.max(+from, +to);
  const list = [];
  for (let n = start; n <= end; n++) {
    const text = getVerse(sn, ch, n);
    if (text) list.push({ n, text });
  }
  return list;
}

export function getSecondVerses(sn: number, ch: number, from: number, to: number) {
  if (!secondData) return [];
  const start = Math.min(+from, +to);
  const end = Math.max(+from, +to);
  const list = [];
  for (let n = start; n <= end; n++) {
    const text = getSecondVerse(sn, ch, n);
    if (text) list.push({ n, text });
  }
  return list;
}

export function resolveBookName(name: string) {
  const key = String(name || '').trim().replace(/\s+/g, '');
  if (!key) return null;
  if (ALIAS[key] != null) return getBook(ALIAS[key]);
  const upper = key.toUpperCase();
  if (ALIAS[upper] != null) return getBook(ALIAS[upper]);
  const lower = key.toLowerCase();
  for (const [k, sn] of Object.entries(ALIAS)) {
    if (k.toLowerCase() === lower) return getBook(sn);
  }
  // 模糊：全称包含
  const hit = (data?.books || []).find((b) => b.name === key || b.short === key
    || b.name.toLowerCase().includes(lower) || lower.includes(b.name.toLowerCase()));
  return hit || null;
}

/**
 * 解析经文引用：约3:16 / 约翰福音 3:16-18 / 诗23:1 / John 3:16
 * @returns {{ book, chapter, from, to } | null}
 */
export function parseReference(input: string) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  // 书名 + 章:节[-节]
  const m = raw.match(/^(.+?)\s*(\d+)\s*[:：]\s*(\d+)(?:\s*[-–—~～]\s*(\d+))?$/);
  if (!m) return null;
  const book = resolveBookName(m[1]);
  if (!book) return null;
  const chapter = +m[2];
  const from = +m[3];
  const to = m[4] != null ? +m[4] : from;
  if (!chapter || !from) return null;
  return { book, chapter, from, to };
}

/** 关键字搜索（限量，避免卡顿） */
export function searchKeyword(q: string, limit = 40) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle || !data?.v) return [];
  const hits = [];
  for (const book of data.books) {
    const chMap = data.v[book.sn];
    if (!chMap) continue;
    for (const ch of Object.keys(chMap)) {
      const vsMap = chMap[ch];
      for (const vs of Object.keys(vsMap)) {
        const text = vsMap[vs];
        if (text && text.toLowerCase().includes(needle)) {
          hits.push({
            sn: book.sn,
            bookName: book.name,
            short: book.short,
            chapter: +ch,
            verse: +vs,
            text,
          });
          if (hits.length >= limit) return hits;
        }
      }
    }
  }
  return hits;
}

export function formatRef(book: Book | null, chapter: number, from: number, to: number = from) {
  const name = book?.short || book?.name || '';
  if (from === to) return `${name}${chapter}:${from}`;
  return `${name}${chapter}:${from}-${to}`;
}

export function formatRefFull(book: Partial<Book> | null, chapter: number | string, from: number | string, to: number | string = from) {
  const name = book?.name || book?.short || '';
  if (from === to) return `${name} ${chapter}:${from}`;
  return `${name} ${chapter}:${from}-${to}`;
}
