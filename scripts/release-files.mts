import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

type Files = Record<string, string>;
type Songs = {sha256: string; bytes: number; count?: number};
type Manifest = {version: string; hashes: Files; songs: Songs | null; portable: Files};

export const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const crtNames = ['msvcp140.dll','msvcp140_1.dll','vcruntime140.dll','vcruntime140_1.dll'];

// 免安装包与安装包使用同一份运行库清单。只收录明确指定的程序文件。
export function portableFiles(root: string) {
  const {exe,sidecar} = buildPaths(root);
  const config: {version: string; productName: string; bundle: {resources: string[]}} = JSON.parse(fs.readFileSync(path.join(root,'src-tauri/tauri.conf.json'),'utf8'));
  const files: Files = {'stage-player.exe':exe,'lyric-asr-sidecar.exe':sidecar};
  for (const name of [...crtNames,'DirectML.dll']) {
    files[name] = path.join(root,'src-tauri/binaries/runtime',name);
  }
  for (const name of config.bundle.resources) {
    if (!/^resources\/(?:[\w-]+\/)*[\w-]+\.[\w-]+$/.test(name)) throw Error('请核对资源路径 ' + name);
    files[name] = path.join(root,'src-tauri',name);
  }
  return files;
}

export function fileHashes(files: Files) {
  return Object.fromEntries(Object.entries(files).map(([name,file])=>[name,sha256(file)]));
}

export async function inspectSongs(file: string, exe: string) {
  const db = fs.readFileSync(file);
  if (!db.subarray(0,16).equals(Buffer.from('SQLite format 3\0')) || !fs.readFileSync(exe).includes(db)) {
    throw Error('主程序没有内置指定的 SQLite 诗歌库，请重新编译。');
  }
  const info: Songs = {sha256:crypto.createHash('sha256').update(db).digest('hex'),bytes:db.length};
  const sqlite = await import('node:sqlite').catch(()=>null);
  if (sqlite) {
    const con = new sqlite.DatabaseSync(file,{readOnly:true});
    try {
      if (con.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Error('离线诗歌库损坏');
      const count = con.prepare(`
        SELECT COUNT(DISTINCT s.id) AS n FROM song_info s
        JOIN song_content c ON c.songId=s.id
        LEFT JOIN song_author_info a ON a.id=s.authorId
        WHERE length(s.name)>0 AND length(c.content)>0
      `).get()?.n;
      if (typeof count === 'number') info.count = count;
      if (!info.count) throw Error('离线诗歌库没有可用歌词');
    } finally { con.close(); }
  } else console.warn('当前 Node 不支持 SQLite，已核对内嵌文件，未检查歌词内容。');
  return info;
}

export function buildPaths(root: string) {
  const {version}: {version: string} = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const config: {version: string; productName: string; bundle: {resources: string[]}} = JSON.parse(fs.readFileSync(path.join(root,'src-tauri/tauri.conf.json'),'utf8'));
  if (version !== config.version) throw Error('项目版本与安装包版本不符');
  const releaseDir = path.resolve(root,process.env.CARGO_TARGET_DIR || 'src-tauri/target','release');
  return {
    version, releaseDir,
    exe:path.join(releaseDir,'stage-player.exe'),
    setup:path.join(releaseDir,'bundle/nsis',config.productName+'_'+version+'_x64-setup.exe'),
    sidecar:path.join(root,'src-tauri/binaries/lyric-asr-sidecar-x86_64-pc-windows-msvc.exe'),
    manifest:path.join(releaseDir,'stage-release.json')
  };
}

const keys = ['exe','setup','sidecar'] as const;
export function recordBuild(root: string, songs: Songs | null, portable: Files) {
  const paths = buildPaths(root);
  const hashes = Object.fromEntries(keys.map(key=>[key,sha256(paths[key])]));
  fs.writeFileSync(paths.manifest, JSON.stringify({version:paths.version,hashes,songs,portable},null,2));
}

export function verifiedBuild(root: string, {requireSongs=false,portable=false}={}) {
  const paths: ReturnType<typeof buildPaths> & {files?: Files; portable?: Files; songs?: Songs | null} = buildPaths(root);
  if (!fs.existsSync(paths.manifest)) throw Error('未找到配套打包记录，请先运行 npm run build 或 npm run build:songs。');
  const info: Manifest = JSON.parse(fs.readFileSync(paths.manifest,'utf8'));
  for (const key of keys) {
    if (info.version !== paths.version || !fs.existsSync(paths[key]) || info.hashes[key] !== sha256(paths[key])) {
      throw Error('发布文件缺失或与本次打包记录不符，请重新打包 ' + paths[key]);
    }
  }
  if (requireSongs && !info.songs?.sha256) throw Error('本次构建没有验证内置诗歌库，请运行 npm run build:songs。');
  if (portable) {
    paths.files = portableFiles(root);
    for (const [name,file] of Object.entries(paths.files)) {
      if (!fs.existsSync(file) || info.portable?.[name] !== sha256(file)) throw Error('免安装包文件缺失或已变动，请重新打包 ' + name);
    }
    if (Object.keys(info.portable).length !== Object.keys(paths.files).length) throw Error('资源清单已变动，请重新打包');
    paths.portable = info.portable;
  }
  paths.songs = info.songs;
  return paths;
}
