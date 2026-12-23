/**
 * 静态契约校验：防止前后端边界静默失配。
 * 1. lib.rs generate_handler! ⇄ permissions/app.toml commands.allow 双向一致
 * 2. core/ 与 ui/ 中静态 invoke('cmd') 均已注册且授权
 * 3. 前端不误用 Tauri listen() 监听前端 DOM 事件 (sp:*)
 * 4. package.json / tauri.conf.json / Cargo.toml 版本号一致
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const errors: string[] = [];

function walk(dir: string, exts: string[]): string[] {
  const full = path.join(root, dir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) out.push(...walk(path.relative(root, p), exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(p);
  }
  return out;
}

// 1. 解析 lib.rs generate_handler!
const libRs = fs.readFileSync(path.join(root, 'src-tauri/src/lib.rs'), 'utf8');
const handlerMatch = libRs.match(/generate_handler!\[([\s\S]*?)\]/);
if (!handlerMatch) {
  errors.push('未在 src-tauri/src/lib.rs 找到 generate_handler![...]');
}
const handlers = (handlerMatch?.[1] || '')
  .split(',')
  .map((s) => s.replace(/\/\/.*$/gm, '').trim())
  .filter(Boolean)
  .map((s) => s.split('::').pop()!);
const handlerSet = new Set(handlers);

// 2. 解析 permissions/app.toml 主权限块
const permToml = fs.readFileSync(path.join(root, 'src-tauri/permissions/app.toml'), 'utf8');
const allowMatches = [...permToml.matchAll(/commands\.allow\s*=\s*\[([\s\S]*?)\]/g)];
if (!allowMatches.length) {
  errors.push('未在 src-tauri/permissions/app.toml 找到 commands.allow');
}
const mainAllowed = [...(allowMatches[0]?.[1] || '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const allowedSet = new Set(mainAllowed);

const missingInPerm = handlers.filter((h) => !allowedSet.has(h));
const extraInPerm = mainAllowed.filter((a) => !handlerSet.has(a));
if (missingInPerm.length) {
  errors.push(`lib.rs 已注册但 permissions/app.toml 漏配的命令: ${missingInPerm.join(', ')}`);
}
if (extraInPerm.length) {
  errors.push(`permissions/app.toml 存在但 lib.rs 未注册的命令: ${extraInPerm.join(', ')}`);
}

// 3. 扫描前端静态 invoke() 与 Tauri listen('sp:...')
const frontendFiles = [...walk('core', ['.ts']), ...walk('ui', ['.ts', '.vue'])];
const rustFiles = walk('src-tauri/src', ['.rs']);
const rustEvents = new Set<string>();
for (const rf of rustFiles) {
  const txt = fs.readFileSync(rf, 'utf8');
  for (const m of txt.matchAll(/\.emit(?:_to)?\([^,]*,\s*"([^"]+)"/g)) rustEvents.add(m[1]);
  for (const m of txt.matchAll(/\.emit\(\s*"([^"]+)"/g)) rustEvents.add(m[1]);
}

for (const file of frontendFiles) {
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const txt = fs.readFileSync(file, 'utf8');
  for (const m of txt.matchAll(/\binvoke(?:<[^>]+>)?\(\s*['"]([a-z0-9_]+)['"]/g)) {
    const cmd = m[1];
    if (!handlerSet.has(cmd)) {
      errors.push(`${rel}: invoke('${cmd}') 未在 src-tauri/src/lib.rs 注册`);
    } else if (!allowedSet.has(cmd)) {
      errors.push(`${rel}: invoke('${cmd}') 未在 src-tauri/permissions/app.toml 授权`);
    }
  }
  for (const m of txt.matchAll(/\blisten(?:<[^>]+>)?\(\s*['"](sp:[^'"]+)['"]/g)) {
    const ev = m[1];
    if (!rustEvents.has(ev)) {
      errors.push(`${rel}: 对前端 DOM 事件 '${ev}' 误用了 Tauri listen()（Rust 未 emit 该事件，应改用 document.addEventListener 或 sp-bus on()）`);
    }
  }
}

// 4. 校验三处版本号一致
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
const tauriConf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8')) as { version: string };
const cargoToml = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8');
const cargoVer = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1] || '';
if (pkg.version !== tauriConf.version || pkg.version !== cargoVer) {
  errors.push(`版本号不一致: package.json=${pkg.version}, tauri.conf.json=${tauriConf.version}, Cargo.toml=${cargoVer}`);
}

if (errors.length) {
  console.error('✗ Tauri 前后端契约校验失败：');
  for (const err of errors) console.error('  -', err);
  process.exit(1);
}

console.log(`✓ Tauri 契约校验通过（${handlers.length} 条命令 / 权限一致 / 事件边界无误 / 版本 v${pkg.version}）`);
