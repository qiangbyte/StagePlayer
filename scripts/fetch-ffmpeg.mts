#!/usr/bin/env node
/**
 * 下载便携 ffmpeg.exe 到 src-tauri/binaries/ffmpeg.exe（供 video_compat 与演前自检使用）
 *
 * 默认源：BtbN builds（GPL shared essentials）。
 * 也可手动把 ffmpeg.exe 放进：
 *   - 程序安装目录 / binaries/ffmpeg.exe
 *   - 或设置环境变量 FFMPEG_PATH
 */
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'src-tauri', 'binaries');
const zipPath = path.join(outDir, '_ffmpeg-download.zip');
const outExe = path.join(outDir, 'ffmpeg.exe');

// BtbN essentials build（体积相对小）；如失效请手动放置 ffmpeg.exe
const URL =
  process.env.FFMPEG_ZIP_URL ||
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl-shared.zip';

function get(url: string, redirects = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'StagePlayer-ffmpeg-fetch' } }, (res) => {
        if (res.statusCode != null && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 8) {
          res.resume();
          resolve(get(res.headers.location, redirects + 1));
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} ${url}`));
          res.resume();
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      })
      .on('error', reject);
  });
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (fs.existsSync(outExe) && !process.argv.includes('--force')) {
    console.log('已存在', outExe);
    console.log('如需重下：node scripts/fetch-ffmpeg.mjs --force');
    return;
  }
  console.log('下载 ffmpeg…');
  console.log(URL);
  const buf = await get(URL);
  fs.writeFileSync(zipPath, buf);
  console.log(`已下载 ${(buf.length / 1024 / 1024).toFixed(1)} MB，正在解压…`);

  const extractDir = path.join(outDir, '_ffmpeg_extract');
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${extractDir}' -Force`],
    { stdio: 'inherit' },
  );

  // 在解压目录里找 ffmpeg.exe
  function findExe(dir: string): string | null {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        const hit = findExe(p);
        if (hit) return hit;
      } else if (name.toLowerCase() === 'ffmpeg.exe') {
        return p;
      }
    }
    return null;
  }
  const found = findExe(extractDir);
  if (!found) throw new Error('解压包内未找到 ffmpeg.exe');
  fs.copyFileSync(found, outExe);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.rmSync(zipPath, { force: true });
  console.log('✓ 已安装到', outExe);
  console.log('打包后请确保 release 目录 binaries/ffmpeg.exe 可被程序找到（或设 FFMPEG_PATH）。');
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message || e : e);
  process.exit(1);
});
