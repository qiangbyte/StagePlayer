#!/usr/bin/env node
/**
 * 将 release-upload/v{version}/ 发布到 CNB Releases。
 *
 * 正确上传流程（CNB OpenAPI）：
 *   1) POST /{repo}/-/releases                 创建 Release
 *   2) POST /{repo}/-/releases/{id}/asset-upload-url
 *   3) multipart POST 到返回的 upload_url（asset.cnb.cool，约 30s 内开始）
 *   4) POST verify_url（Accept 必须为 vnd.cnb.api+json）
 *
 * 用法：
 *   set CNB_TOKEN=你的个人访问令牌
 *   npm run release:publish
 *
 * 可选：CNB_REPO / CNB_TAG / CNB_NAME / DRY_RUN=1
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./release-files.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pkg: {version: string} = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const version = String(pkg.version || "").trim();
const repo = (process.env.CNB_REPO || "meilizhou/stagePlayer").replace(/^\/+|\/+$/g, "");
const tag = (process.env.CNB_TAG || `v${version}`).trim();
const name = (process.env.CNB_NAME || tag).trim();
const token = (process.env.CNB_TOKEN || process.env.CNB_ACCESS_TOKEN || "").trim();
const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const uploadDir = path.join(root, "release-upload", tag);

const ACCEPT = "application/vnd.cnb.api+json";
const API = "https://api.cnb.cool";

type ReleaseId = string | number;
interface Release {
  id?: ReleaseId;
  release_id?: ReleaseId;
  number?: ReleaseId;
  tag_name?: string;
  tag?: string;
}
interface Upload {
  upload_url?: string;
  uploadUrl?: string;
  verify_url?: string;
  verifyUrl?: string;
}

function die(msg: string): never {
  console.error(`\n[publish-cnb] ${msg}\n`);
  process.exit(1);
}

async function api<T>(method: 'GET' | 'POST', urlPath: string, { body }: {body?: Record<string, unknown>} = {}): Promise<T | null> {
  const headers: Record<string, string> = { Accept: ACCEPT };
  if (token) headers.Authorization = `Bearer ${token}`;
  let bodyInit;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyInit = JSON.stringify(body);
  }
  const res = await fetch(`${API}${urlPath}`, { method, headers, body: bodyInit });
  const text = await res.text();
  let json: T | null = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    const detail = json ? JSON.stringify(json) : text.slice(0, 500);
    throw new Error(`${method} ${urlPath} → HTTP ${res.status}: ${detail || res.statusText}`);
  }
  return json;
}

function listAssets() {
  if (!fs.existsSync(uploadDir)) {
    die(`找不到目录 ${uploadDir}，请先执行 npm run release:prep`);
  }
  const names = ['stage-player.exe', 'stage-player-setup.exe', 'lyric-asr-sidecar.exe'];
  if (fs.existsSync(path.join(uploadDir,'ffmpeg.exe'))) names.push('ffmpeg.exe');
  for (const name of names) {
    const file = path.join(uploadDir,name);
    if (!fs.existsSync(file) || !fs.existsSync(file+'.sha256') ||
        fs.readFileSync(file+'.sha256','utf8').trim() !== sha256(file)+'  '+name) {
      die('文件缺失或校验失败，请重新准备发布文件 ' + name);
    }
  }
  const files = names.flatMap(name=>[name,name+'.sha256']);
  // 主程序优先，校验文件随后
  const rank = (n: string) => {
    if (n === "stage-player.exe") return 0;
    if (n.endsWith(".exe")) return 1;
    if (n.endsWith(".sha256")) return 2;
    return 3;
  };
  return files
    .map((n) => ({
      name: n,
      path: path.join(uploadDir, n),
      size: fs.statSync(path.join(uploadDir, n)).size,
    }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

async function findReleaseByTag() {
  try {
    const latest = await api<Release>("GET", `/${repo}/-/releases/latest`);
    if (latest && String(latest.tag_name || latest.tag || "") === tag) return latest;
  } catch {
    /* ignore */
  }
  try {
    const list = await api<Release[] | {releases?: Release[]; data?: Release[]}>("GET", `/${repo}/-/releases?page=1&page_size=50`);
    const arr = Array.isArray(list) ? list : list?.releases || list?.data || [];
    return arr.find((r) => String(r.tag_name || r.tag || "") === tag) || null;
  } catch {
    return null;
  }
}

function releaseIdOf(rel: Release | null) {
  return rel?.id ?? rel?.release_id ?? rel?.number ?? null;
}

async function createRelease() {
  const target = (process.env.CNB_BRANCH || "main").trim();
  const body = {
    tag_name: tag,
    name,
    target_commitish: target,
    body: [
      `StagePlayer ${tag}`,
      "",
      "- 安装包（推荐）：`stage-player-setup.exe`",
      "- 便携主程序：`stage-player.exe`",
      "- 可选：`lyric-asr-sidecar.exe`",
      "",
      "在线更新：下载安装包 → 退出旧程序 → 安装向导替换（用户数据保留）。",
    ].join("\n"),
    draft: false,
    prerelease: false,
    // CNB 要求 string，不是 bool
    make_latest: "true",
  };
  console.log(`[publish-cnb] 创建 Release ${tag} …`);
  if (dryRun) {
    console.log("[publish-cnb] DRY_RUN 跳过创建", body);
    return { id: "dry-run", tag_name: tag };
  }
  return api<Release>("POST", `/${repo}/-/releases`, { body });
}

async function uploadAsset(releaseId: ReleaseId, file: ReturnType<typeof listAssets>[number]) {
  console.log(`[publish-cnb] 上传 ${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB) …`);
  if (dryRun) {
    console.log("[publish-cnb] DRY_RUN 跳过上传", file.path);
    return;
  }

  // 1) 申请上传地址（链接约 30 秒有效，拿到后立刻开传）
  const info = await api<Upload>("POST", `/${repo}/-/releases/${encodeURIComponent(String(releaseId))}/asset-upload-url`, {
    body: {
      asset_name: file.name,
      overwrite: true,
      size: file.size,
    },
  });
  const uploadUrl = info?.upload_url || info?.uploadUrl;
  const verifyUrl = info?.verify_url || info?.verifyUrl;
  if (!uploadUrl) {
    throw new Error(`未返回 upload_url：${JSON.stringify(info)}`);
  }

  // 2) multipart 直传 asset.cnb.cool（流式，避免先整文件进内存再超时）
  const form = new FormData();
  const buf = fs.readFileSync(file.path);
  form.append("file", new Blob([buf]), file.name);
  const upRes = await fetch(uploadUrl, { method: "POST", body: form });
  if (!(upRes.status === 204 || upRes.status === 200 || upRes.ok)) {
    const t = await upRes.text();
    throw new Error(`直传失败 HTTP ${upRes.status}: ${t.slice(0, 300)}`);
  }

  // 3) 确认上传
  if (verifyUrl) {
    const vHeaders: Record<string, string> = { Accept: ACCEPT };
    if (token) vHeaders.Authorization = `Bearer ${token}`;
    const vRes = await fetch(verifyUrl, { method: "POST", headers: vHeaders });
    if (!vRes.ok) {
      const t = await vRes.text();
      throw new Error(`确认上传失败 HTTP ${vRes.status}: ${t.slice(0, 300)}`);
    }
  }
  console.log(`[publish-cnb] ✓ ${file.name}`);
}

async function main() {
  console.log(`[publish-cnb] repo=${repo} tag=${tag} version=${version}`);
  if (!token && !dryRun) {
    die(
      [
        "未设置 CNB_TOKEN。仓库网页虽公开，但 OpenAPI（创建/上传 Release）仍需登录令牌。",
        "请到 https://cnb.cool 右上角 → 设置 → 访问令牌，新建 Token（勾选 repo-code:rw）。",
        "然后执行：",
        "  set CNB_TOKEN=你的令牌",
        "  npm run release:publish",
      ].join("\n")
    );
  }
  const assets = listAssets();
  console.log(`[publish-cnb] 待上传 ${assets.length} 个文件：`);
  for (const a of assets) console.log(`  - ${a.name}`);

  if (dryRun) return console.log('[publish-cnb] 本地校验通过，未连接发布服务');
  let release = await findReleaseByTag();
  if (!release) {
    release = await createRelease();
  } else {
    console.log(`[publish-cnb] 已存在 Release ${tag}，将覆盖同名资源`);
  }
  const releaseId = releaseIdOf(release) ?? tag;
  for (const file of assets) {
    await uploadAsset(releaseId, file);
  }
  await verifyCdnAssets(assets);
  console.log(`\n[publish-cnb] 完成：https://cnb.cool/${repo}/-/releases/tag/${tag}`);
  console.log("[publish-cnb] 用户端：设置 → 在线更新 → 立即检查更新\n");
}

/** 上传后回查公开下载链接体积与主程序校验文件，防 CDN 残留旧包或 CI 并发覆盖 */
async function verifyCdnAssets(assets: ReturnType<typeof listAssets>) {
  const base = `https://cnb.cool/${repo}/-/releases/download/${encodeURIComponent(tag)}`;
  const checks = assets.filter((a) => a.name === 'stage-player.exe' || a.name === 'stage-player-setup.exe');
  for (const a of checks) {
    const res = await fetch(`${base}/${encodeURIComponent(a.name)}`, { method: 'HEAD' });
    if (!res.ok) {
      throw new Error(`CDN 校验失败：${a.name} HTTP ${res.status}`);
    }
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len !== a.size) {
      throw new Error(`CDN 体积不匹配：${a.name} 远端=${len} 本地=${a.size}（可能存在并发覆盖或旧缓存，请重新上传）`);
    }
    const shaRes = await fetch(`${base}/${encodeURIComponent(a.name + '.sha256')}`);
    if (!shaRes.ok) {
      throw new Error(`CDN 校验文件读取失败：${a.name}.sha256 HTTP ${shaRes.status}`);
    }
    const remoteSha = (await shaRes.text()).trim();
    const localSha = fs.readFileSync(a.path + '.sha256', 'utf8').trim();
    if (remoteSha !== localSha) {
      throw new Error(`CDN 校验值不匹配：${a.name}.sha256 远端=${remoteSha} 本地=${localSha}`);
    }
    console.log(`[publish-cnb] ✓ CDN 校验一致 ${a.name} (${a.size} bytes)`);
  }
}

main().catch((e: unknown) => die(e instanceof Error ? e.stack || e.message : String(e)));
