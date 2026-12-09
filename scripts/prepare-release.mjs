// 准备 CNB Release 上传附件：主推 stage-player.exe（在线原地覆盖更新，保留 data），另附 NSIS 安装包（新电脑首次安装）/ sidecar 与 sha256
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const ver = pkg.version || '0.0.0';
const wantZip = process.argv.includes('--zip');

const exeSrc = path.join(root, 'src-tauri', 'target', 'release', 'stage-player.exe');
if (!fs.existsSync(exeSrc)) {
  console.error('找不到编译产物：', exeSrc);
  console.error('请先运行 npm run build 打包。');
  process.exit(1);
}

const nsisDir = path.join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const setupSrcCandidates = [
  path.join(nsisDir, `演出播放器_${ver}_x64-setup.exe`),
  ...fs.existsSync(nsisDir)
    ? fs.readdirSync(nsisDir)
        .filter((n) => /setup\.exe$/i.test(n))
        .map((n) => path.join(nsisDir, n))
    : [],
];
const setupSrc = setupSrcCandidates.find((p) => fs.existsSync(p)) || null;

const outDir = path.join(root, 'release-upload', `v${ver}`);
fs.mkdirSync(outDir, { recursive: true });

function copyHashed(src, destName) {
  const dst = path.join(outDir, destName);
  fs.copyFileSync(src, dst);
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(dst));
  const shaHex = hash.digest('hex');
  const shaPath = path.join(outDir, `${destName}.sha256`);
  fs.writeFileSync(shaPath, `${shaHex}  ${destName}\n`, 'utf8');
  return { destName, shaHex, size: fs.statSync(dst).size };
}

const files = [];
if (setupSrc) {
  // 稳定英文名，方便在线更新匹配；安装替换模式主推这个
  files.push(copyHashed(setupSrc, 'stage-player-setup.exe'));
} else {
  console.warn('⚠ 未找到 NSIS 安装包，将只上传便携 exe（在线更新会缺少安装替换包）');
}

files.push(copyHashed(exeSrc, 'stage-player.exe'));

const sidecarCandidates = [
  path.join(root, 'src-tauri', 'target', 'release', 'lyric-asr-sidecar.exe'),
  path.join(root, 'src-tauri', 'binaries', 'lyric-asr-sidecar.exe'),
  path.join(root, 'src-tauri', 'binaries', 'lyric-asr-sidecar-x86_64-pc-windows-msvc.exe'),
];
for (const p of sidecarCandidates) {
  if (fs.existsSync(p)) {
    files.push(copyHashed(p, 'lyric-asr-sidecar.exe'));
    break;
  }
}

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
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `Compress-Archive -Path '${outDir}\\*' -DestinationPath '${zipPath}' -Force`],
      { stdio: 'inherit' }
    );
    console.log('  zip:', zipPath);
  } catch (e) {
    console.warn('打包 zip 失败（可忽略）:', e.message || e);
  }
}

console.log(`
发布步骤：
  1) 打开 https://cnb.cool/meilizhou/stagePlayer/-/releases
  2) 新建/更新 Release，Tag 填 v${ver}
  3) 上传目录内文件（在线更新优先使用 stage-player.exe 原地覆盖，不提示卸载、完整保留 data；stage-player-setup.exe 供新电脑首次安装）
  或：set CNB_TOKEN=xxx && npm run release:publish
`);
