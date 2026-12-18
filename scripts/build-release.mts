// Windows 将运行库放在程序旁，避免依赖开发机 PATH 或要求管理员安装运行库。
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {buildPaths, crtNames, portableFiles, fileHashes, inspectSongs, recordBuild} from './release-files.mts';

const root = process.cwd();
const {releaseDir, exe, setup} = buildPaths(root);
const tauri = (...args: string[]) => execFileSync(process.execPath, [
  path.join(root,'node_modules/@tauri-apps/cli/tauri.js'), ...args
], {stdio:'inherit'});
const args = process.argv.slice(2);
const withSongs = args.includes('--with-songs');
if (withSongs && !process.env.STAGEPLAYER_SONGS_PATH) {
  process.env.STAGEPLAYER_SONGS_PATH = path.resolve('data/score-library/songs.db');
}
const songs = process.env.STAGEPLAYER_SONGS_PATH;
if (songs) {
  process.env.STAGEPLAYER_SONGS_PATH = path.resolve(songs);
  if (!fs.existsSync(songs)) throw Error('找不到待内嵌的离线诗歌库 ' + songs);
}

function findCrt() {
  const candidates: string[] = [];
  const add = (dir: string) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (/^Microsoft\.VC\d+\.CRT$/i.test(name)) candidates.push(path.join(dir,name));
    }
  };
  if (process.env.VCToolsRedistDir) add(path.join(process.env.VCToolsRedistDir,'x64'));
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)',
    'Microsoft Visual Studio/Installer/vswhere.exe');
  if (fs.existsSync(vswhere)) {
    const installs = execFileSync(vswhere,['-products','*','-property','installationPath','-utf8'],{encoding:'utf8'});
    for (const install of installs.trim().split(/\r?\n/).filter(Boolean)) {
      const base = path.join(install,'VC/Redist/MSVC');
      if (!fs.existsSync(base)) continue;
      for (const v of fs.readdirSync(base).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))) {
        add(path.join(base,v,'x64'));
      }
    }
  }
  const names = crtNames;
  const dir = candidates.find(d => names.every(n => fs.existsSync(path.join(d,n))));
  if (!dir) throw Error('未找到 Visual Studio x64 可再发行运行库，请检查 VCToolsRedistDir。');
  return names.map(name=>path.join(dir,name));
}

async function bundleWindows() {
  const config: {version: string; bundle: {resources: string[]}} = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json','utf8'));
  const resources = Object.fromEntries(config.bundle.resources.map(name=>[name,name]));
  const stage = 'src-tauri/binaries/runtime';
  fs.mkdirSync(stage,{recursive:true});
  for (const src of [...findCrt(),path.join(releaseDir,'DirectML.dll')]) {
    const name = path.basename(src);
    if (!fs.statSync(src).size) throw Error('运行库为空 ' + src);
    fs.copyFileSync(src,path.join(stage,name));
    resources['binaries/runtime/'+name] = name;
  }
  const file = path.resolve(stage,'nsis-runtime.json');
  fs.writeFileSync(file,JSON.stringify({bundle:{resources}}));
  const songInfo = songs ? await inspectSongs(songs,exe) : null;
  if (songInfo) console.log('已核对内置诗歌库',songInfo.count ?? '未统计','首');
  else console.warn('当前为普通版，未指定内置诗歌库。需要离线歌词请用 npm run build:songs。');
  const productVersion = execFileSync('powershell.exe',['-NoProfile','-Command',
    '(Get-Item -LiteralPath $env:STAGE_RELEASE_EXE).VersionInfo.ProductVersion'],
    {encoding:'utf8',env:{...process.env,STAGE_RELEASE_EXE:exe}}).trim();
  if (productVersion.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1') !== config.version) {
    throw Error('主程序版本与安装包版本不符 ' + productVersion);
  }
  const files = portableFiles(root);
  const before = fileHashes(files);
  tauri('bundle','--bundles','nsis','--ci','--config',file);
  if (JSON.stringify(fileHashes(files)) !== JSON.stringify(before) || !fs.existsSync(setup)) throw Error('打包过程中文件改变或安装包缺失。');
  recordBuild(root, songInfo, before);
}

const options = args.filter(a=>!['--with-songs','--bundle-only'].includes(a));
if (process.platform !== 'win32') tauri('build',...options);
else {
  if (!args.includes('--bundle-only')) tauri('build','--no-bundle',...options);
  await bundleWindows();
}
