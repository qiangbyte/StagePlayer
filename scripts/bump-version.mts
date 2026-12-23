#!/usr/bin/env node
/**
 * 版本号单一来源：同步 package.json / src-tauri/Cargo.toml / tauri.conf.json / index.html 显示 / README.md
 *
 * 用法：
 *   node scripts/bump-version.mjs 0.1.57
 *   node scripts/bump-version.mjs patch|minor|major
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const arg = String(process.argv[2] || '').trim();
if (!arg) {
  console.error('用法: node scripts/bump-version.mjs <x.y.z|patch|minor|major>');
  process.exit(1);
}

const pkgPath = path.join(root, 'package.json');
const cargoPath = path.join(root, 'src-tauri', 'Cargo.toml');
const cargoLockPath = path.join(root, 'src-tauri', 'Cargo.lock');
const tauriPath = path.join(root, 'src-tauri', 'tauri.conf.json');
const htmlPath = path.join(root, 'src', 'index.html');
const readmePath = path.join(root, 'README.md');

const pkg: {version: string} = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const cur = String(pkg.version || '0.0.0');
const parts = cur.split('.').map((n) => parseInt(n, 10) || 0);
while (parts.length < 3) parts.push(0);

function nextVersion(spec: string) {
  if (/^\d+\.\d+\.\d+$/.test(spec)) return spec;
  const [a, b, c] = parts;
  if (spec === 'patch') return `${a}.${b}.${c + 1}`;
  if (spec === 'minor') return `${a}.${b + 1}.0`;
  if (spec === 'major') return `${a + 1}.0.0`;
  throw new Error(`无效版本参数：${spec}`);
}

const ver = nextVersion(arg);

pkg.version = ver;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
const lockPath = path.join(root, 'package-lock.json');
if (fs.existsSync(lockPath)) {
  const lock: {version: string; packages?: Record<string, {version: string}>} = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.version = ver;
  if (lock.packages?.['']) lock.packages[''].version = ver;
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
}

let cargo = fs.readFileSync(cargoPath, 'utf8');
cargo = cargo.replace(/^version\s*=\s*"[^"]+"/m, `version = "${ver}"`);
fs.writeFileSync(cargoPath, cargo, 'utf8');

if (fs.existsSync(cargoLockPath)) {
  const cargoLock = fs.readFileSync(cargoLockPath, 'utf8');
  const updatedLock = cargoLock.replace(
    /(\[\[package\]\]\r?\nname = "stage-player"\r?\nversion = ")[^"]+(")/,
    `$1${ver}$2`,
  );
  if (updatedLock !== cargoLock) {
    fs.writeFileSync(cargoLockPath, updatedLock, 'utf8');
  }
}

const tauri: {version: string} = JSON.parse(fs.readFileSync(tauriPath, 'utf8'));
tauri.version = ver;
fs.writeFileSync(tauriPath, `${JSON.stringify(tauri, null, 2)}\n`, 'utf8');

if (fs.existsSync(htmlPath)) {
  let html = fs.readFileSync(htmlPath, 'utf8');
  html = html.replace(
    /(<b id="upd-cur-ver"[^>]*>)v[\d.]+(<\/b>)/,
    `$1v${ver}$2`,
  );
  fs.writeFileSync(htmlPath, html, 'utf8');
}

if (fs.existsSync(readmePath)) {
  let readme = fs.readFileSync(readmePath, 'utf8');
  readme = readme.replace(/^(- 当前版本：)[\d.]+/m, `$1${ver}`);
  fs.writeFileSync(readmePath, readme, 'utf8');
}

console.log(`✓ 版本已统一为 ${ver}`);
console.log('  - package.json');
console.log('  - src-tauri/Cargo.toml');
console.log('  - src-tauri/Cargo.lock');
console.log('  - src-tauri/tauri.conf.json');
console.log('  - src/index.html (upd-cur-ver)');
console.log('  - README.md (当前版本)');
