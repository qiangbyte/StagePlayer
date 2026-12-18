// 准备 CNB Release 上传附件：主推 stage-player.exe（在线原地覆盖更新，保留 data），另附 NSIS 安装包（新电脑首次安装）/ sidecar 与 sha256
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {verifiedBuild} from './release-files.mts';

const root = process.cwd();
const pkg: {version: string} = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = pkg.version || '0.0.0';
const wantZip = process.argv.includes('--zip');

const build = verifiedBuild(root, {requireSongs:process.argv.includes('--require-songs')});
if (build.songs) console.log('已验证内置离线诗歌库',build.songs.count ?? '未统计','首');
else console.warn('注意，本次没有验证内置诗歌库。需要离线歌词请运行 npm run build:songs 后再运行 npm run release:songs。');

const outDir = path.join(root, 'release-upload', `v${ver}`);
fs.mkdirSync(outDir, { recursive: true });

function copyHashed(src: string, destName: string) {
  const dst = path.join(outDir, destName);
  fs.copyFileSync(src, dst);
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(dst));
  const shaHex = hash.digest('hex');
  const shaPath = path.join(outDir, `${destName}.sha256`);
  fs.writeFileSync(shaPath, `${shaHex}  ${destName}\n`, 'utf8');
  return { destName, shaHex, size: fs.statSync(dst).size };
}

const files = [
  copyHashed(build.exe, 'stage-player.exe'),
  copyHashed(build.setup, 'stage-player-setup.exe'),
  copyHashed(build.sidecar, 'lyric-asr-sidecar.exe'),
];

const ffmpegCandidates = [
  path.join(root, 'src-tauri', 'binaries', 'ffmpeg.exe'),
  path.join(root, 'binaries', 'ffmpeg.exe'),
];
for (const p of ffmpegCandidates) {
  if (fs.existsSync(p)) {
    files.push(copyHashed(p, 'ffmpeg.exe'));
    console.log('  （已附带 ffmpeg.exe，部署时请放到程序目录 binaries/）');
    break;
  }
}

console.log('✓ 已生成 CNB Release 上传文件：');
console.log('  目录:', outDir);
files.forEach((f, i) => {
  console.log(`  ${i + 1}) ${f.destName}  (${(f.size / 1024 / 1024).toFixed(2)} MB)  sha256=${f.shaHex}`);
  console.log(`     ${f.destName}.sha256`);
});

if (wantZip) {
  const zipPath = path.join(root, 'release-upload', `stage-player-v${ver}.zip`);
  try {
    const { execFileSync } = await import('node:child_process');
    const paths = files.flatMap(({destName})=>[destName,destName+'.sha256']).map(f=>path.join(outDir,f));
    execFileSync(
      'powershell.exe',
      ['-NoProfile','-Command', '$ErrorActionPreference="Stop"; Compress-Archive -LiteralPath (ConvertFrom-Json $env:SP_ZIP_FILES) -DestinationPath $env:SP_ZIP_PATH -Force'],
      { stdio:'inherit', env:{...process.env, SP_ZIP_FILES:JSON.stringify(paths), SP_ZIP_PATH:zipPath} }
    );
    console.log('  zip:', zipPath);
  } catch (e) {
    console.error('打包 zip 失败', e instanceof Error ? e.message || e : e);
    process.exitCode = 1;
  }
}

console.log(`
发布步骤：
  1) 打开 https://cnb.cool/meilizhou/stagePlayer/-/releases
  2) 新建/更新 Release，Tag 填 v${ver}
  3) 上传目录内文件（在线更新优先使用 stage-player.exe 原地覆盖，不提示卸载、完整保留 data；stage-player-setup.exe 供新电脑首次安装）
  或：set CNB_TOKEN=xxx && npm run release:publish
`);
