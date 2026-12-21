//! 在线更新模块：默认对接 CNB (`https://cnb.cool/meilizhou/stagePlayer`) Releases（兼容 Gitee）
//! 原地覆盖更新模式：下载新版 `stage-player.exe` → 校验 PE 头与 SHA-256 → 退出当前进程 → 原地替换旧 exe（保留同目录 data 与备份回滚）→ 原目录自动重启
//!
//! 工作流：
//! 1. 请求 releases/latest（公开仓 API 401 时回退解析网页）
//! 2. 优先匹配 `stage-player.exe`（原地覆盖，不提示卸载，原目录 data 完整保留），找不到时再回退 `stage-player-setup.exe`
//! 3. 下载到当前程序同目录 `.new` 并校验后，启动隐藏替换脚本等待旧进程退出、原地替换并重启

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const UA: &str = "StagePlayer-Updater/1.0";
const MIN_EXE_BYTES: u64 = 3 * 1024 * 1024; // 主程序约十几 MB；过小多半是 404/HTML
const DEFAULT_REPO: &str = "https://cnb.cool/meilizhou/stagePlayer";
const PRIMARY_EXE_ASSET: &str = "stage-player.exe";
const SETUP_ASSET: &str = "stage-player-setup.exe";

fn is_setup_asset(name: &str) -> bool {
    let l = name.trim().to_ascii_lowercase();
    l.contains("setup") || l.contains("installer")
}

/// 启动时顺手清理上次原地更新留下的 `.old` 备份与临时助手文件
fn cleanup_old_backup() {
    if let Ok(cur_exe) = std::env::current_exe() {
        let old = PathBuf::from(format!("{}.old", cur_exe.display()));
        if old.exists() {
            let _ = fs::remove_file(&old);
        }
        let leftover_new = PathBuf::from(format!("{}.new", cur_exe.display()));
        if leftover_new.exists() {
            let _ = fs::remove_file(&leftover_new);
        }
    }
    let tmp_dir = std::env::temp_dir().join("StagePlayer-Update");
    if let Ok(rd) = fs::read_dir(&tmp_dir) {
        for e in rd.flatten() {
            let p = e.path();
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                if name.starts_with("stage-player-updater-")
                    || name.starts_with("apply-update-")
                {
                    let _ = fs::remove_file(p);
                }
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfig {
    /// 仓库地址（默认 https://cnb.cool/meilizhou/stagePlayer，兼容 Gitee 链接）
    #[serde(default = "default_repo", alias = "giteeRepo")]
    pub repo_url: String,
    /// 可选：私有仓库访问令牌（公开仓库留空）
    #[serde(default, alias = "giteeToken")]
    pub token: String,
    /// 是否启动时自动静默检查
    #[serde(default = "default_auto_check")]
    pub auto_check: bool,
}

fn default_repo() -> String {
    DEFAULT_REPO.to_string()
}

fn default_auto_check() -> bool {
    true
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self {
            repo_url: default_repo(),
            token: String::new(),
            auto_check: true,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfigView {
    pub current_version: String,
    pub repo_url: String,
    pub has_token: bool,
    pub auto_check: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub notes: String,
    pub published_at: String,
    pub download_url: String,
    pub asset_name: String,
    pub sha256_url: Option<String>,
    pub page_url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    phase: String, // "downloading" | "verifying" | "applying"
    downloaded: u64,
    total: u64,
    percent: f64,
    message: String,
}

#[derive(Deserialize)]
struct ReleaseResp {
    tag_name: Option<String>,
    name: Option<String>,
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    assets: Option<Vec<ReleaseAsset>>,
}

#[derive(Deserialize)]
struct ReleaseAsset {
    name: Option<String>,
    #[serde(default)]
    browser_download_url: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RepoHost {
    Cnb,
    Gitee,
}

fn parse_repo(raw: &str) -> Result<(RepoHost, String, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok((
            RepoHost::Cnb,
            "meilizhou/stagePlayer".to_string(),
            DEFAULT_REPO.to_string(),
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    let (host, rest) = if lower.starts_with("https://gitee.com/")
        || lower.starts_with("http://gitee.com/")
        || lower.starts_with("gitee.com/")
    {
        let r = trimmed
            .trim_start_matches("https://gitee.com/")
            .trim_start_matches("http://gitee.com/")
            .trim_start_matches("gitee.com/");
        (RepoHost::Gitee, r)
    } else if lower.starts_with("https://cnb.cool/")
        || lower.starts_with("http://cnb.cool/")
        || lower.starts_with("cnb.cool/")
    {
        let r = trimmed
            .trim_start_matches("https://cnb.cool/")
            .trim_start_matches("http://cnb.cool/")
            .trim_start_matches("cnb.cool/");
        (RepoHost::Cnb, r)
    } else {
        (RepoHost::Cnb, trimmed)
    };

    let slug = rest
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .trim_matches('/');
    let parts: Vec<&str> = slug.split('/').filter(|p| !p.is_empty()).collect();
    // CNB 支持多级组织路径（如 org/sub/repo），至少需要 2 段
    if parts.len() < 2 {
        return Err("仓库格式应为「https://cnb.cool/组织/仓库名」或「组织/仓库名」".into());
    }
    for seg in &parts {
        if !seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
        {
            return Err("仓库路径包含非法字符".into());
        }
    }
    let norm_slug = parts.join("/");
    let canonical = match host {
        RepoHost::Cnb => format!("https://cnb.cool/{norm_slug}"),
        RepoHost::Gitee => format!("https://gitee.com/{norm_slug}"),
    };
    Ok((host, norm_slug, canonical))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取配置目录：{e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    Ok(dir.join("updater-config.json"))
}

fn read_config(app: &AppHandle) -> UpdateConfig {
    let Ok(p) = config_path(app) else {
        return UpdateConfig::default();
    };
    let mut cfg = fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<UpdateConfig>(&s).ok())
        .unwrap_or_default();
    if cfg.repo_url.trim().is_empty() {
        cfg.repo_url = default_repo();
    }
    cfg
}

fn write_config(app: &AppHandle, cfg: &UpdateConfig) -> Result<(), String> {
    let p = config_path(app)?;
    let txt = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(p, txt).map_err(|e| format!("保存更新配置失败：{e}"))
}

/// 解析语义化版本（忽略前导 v/V 和预发布后缀），用于严格大小比较
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let s = raw.trim().trim_start_matches(['v', 'V']);
    let core = s.split(['-', '+']).next().unwrap_or(s);
    let mut it = core.split('.');
    let major = it.next()?.parse::<u64>().ok()?;
    let minor = it.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = it.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

fn http_client(timeout_secs: u64) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(15))
        .user_agent(UA)
        .build()
        .map_err(|e| e.to_string())
}

fn validate_allowed_url(url: &str) -> Result<(), String> {
    let lower = url.trim().to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return Err("更新下载地址必须使用 HTTPS".into());
    }
    let ok = lower.starts_with("https://cnb.cool/")
        || lower.starts_with("https://api.cnb.cool/")
        || lower.starts_with("https://api.cnb.build/")
        || lower.contains(".cnb.cool/")
        || lower.starts_with("https://gitee.com/")
        || lower.starts_with("https://foruda.gitee.com/")
        || lower.contains(".gitee.com/");
    if !ok {
        return Err("仅允许从 CNB (cnb.cool) 或 Gitee 官方域名下载更新包".into());
    }
    Ok(())
}

fn resolve_asset_url(
    host: RepoHost,
    slug: &str,
    raw_tag: &str,
    asset: &ReleaseAsset,
) -> String {
    if let Some(u) = asset
        .browser_download_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if u.starts_with("https://") || u.starts_with("http://") {
            return u.to_string();
        }
        if u.starts_with('/') {
            return match host {
                RepoHost::Cnb => format!("https://cnb.cool{u}"),
                RepoHost::Gitee => format!("https://gitee.com{u}"),
            };
        }
    }
    if let Some(p) = asset
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if p.starts_with("https://") {
            return p.to_string();
        }
        if p.starts_with('/') {
            return match host {
                RepoHost::Cnb => format!("https://cnb.cool{p}"),
                RepoHost::Gitee => format!("https://gitee.com{p}"),
            };
        }
    }
    if let Some(u) = asset
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| s.starts_with("https://"))
    {
        return u.to_string();
    }
    let name = asset.name.as_deref().unwrap_or("").trim();
    if name.is_empty() {
        return String::new();
    }
    match host {
        RepoHost::Cnb => format!("https://cnb.cool/{slug}/-/releases/download/{raw_tag}/{name}"),
        RepoHost::Gitee => format!("https://gitee.com/{slug}/releases/download/{raw_tag}/{name}"),
    }
}

#[tauri::command]
pub fn updater_get_config(app: AppHandle) -> UpdateConfigView {
    cleanup_old_backup();
    let cfg = read_config(&app);
    UpdateConfigView {
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        repo_url: cfg.repo_url,
        has_token: !cfg.token.trim().is_empty(),
        auto_check: cfg.auto_check,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveUpdateConfigInput {
    #[serde(alias = "giteeRepo")]
    pub repo_url: String,
    #[serde(alias = "giteeToken")]
    pub token: Option<String>,
    pub clear_token: Option<bool>,
    pub auto_check: Option<bool>,
}

#[tauri::command]
pub fn updater_save_config(
    app: AppHandle,
    input: SaveUpdateConfigInput,
) -> Result<UpdateConfigView, String> {
    let mut cfg = read_config(&app);
    let (_, _, canonical) = parse_repo(&input.repo_url)?;
    cfg.repo_url = canonical;
    if input.clear_token.unwrap_or(false) {
        cfg.token.clear();
    } else if let Some(tok) = input.token {
        let t = tok.trim();
        if !t.is_empty() {
            cfg.token = t.to_string();
        }
    }
    if let Some(ac) = input.auto_check {
        cfg.auto_check = ac;
    }
    write_config(&app, &cfg)?;
    Ok(UpdateConfigView {
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        repo_url: cfg.repo_url,
        has_token: !cfg.token.trim().is_empty(),
        auto_check: cfg.auto_check,
    })
}

fn cnb_download_url(slug: &str, raw_tag: &str, name: &str) -> String {
    format!("https://cnb.cool/{slug}/-/releases/download/{raw_tag}/{name}")
}

/// 探测远程文件是否存在：优先 HEAD，若对象存储签名拒绝 HEAD（403/405）则回退 Range GET
fn remote_asset_exists(client: &reqwest::blocking::Client, url: &str) -> bool {
    if let Ok(r) = client.head(url).send() {
        if r.status().is_success() {
            return true;
        }
    }
    client
        .get(url)
        .header("Range", "bytes=0-0")
        .send()
        .map(|r| r.status().is_success() || r.status().as_u16() == 206)
        .unwrap_or(false)
}

/// CNB OpenAPI 对公开仓也可能要求登录；网页 Releases 可匿名读取。
fn check_cnb_via_html(
    client: &reqwest::blocking::Client,
    slug: &str,
    current: &str,
) -> Result<UpdateCheckResult, String> {
    let page = format!("https://cnb.cool/{slug}/-/releases");
    crate::logger::info("updater", format!("check_cnb_via_html page={page}"));
    let resp = client
        .get(&page)
        .header("Accept", "text/html")
        .send()
        .map_err(|e| format!("连接 CNB Releases 页面失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("打开 CNB Releases 页面失败 HTTP {}", resp.status()));
    }
    let html = resp.text().map_err(|e| e.to_string())?;
    // 取页面中第一个 /-/releases/tag/vX.Y.Z
    let raw_tag = html
        .split("/-/releases/tag/")
        .nth(1)
        .map(|rest| {
            rest.split(|c: char| c == '"' || c == '\'' || c == ' ' || c == '<' || c == '?' || c == '#')
                .next()
                .unwrap_or("")
                .trim()
                .to_string()
        })
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "CNB Releases 页面未找到任何版本（请先发布 Release）".to_string())?;

    let latest = raw_tag.trim().trim_start_matches(['v', 'V']).to_string();
    // 优先主程序 stage-player.exe（原地覆盖更新，不卸载不重装，完整保留同目录 data）
    let mut asset_name = PRIMARY_EXE_ASSET.to_string();
    let mut download_url = cnb_download_url(slug, &raw_tag, &asset_name);
    if !remote_asset_exists(client, &download_url) {
        asset_name = SETUP_ASSET.to_string();
        download_url = cnb_download_url(slug, &raw_tag, &asset_name);
    }
    let sha_url = cnb_download_url(slug, &raw_tag, &format!("{asset_name}.sha256"));
    let sha256_url = if remote_asset_exists(client, &sha_url) {
        Some(sha_url)
    } else {
        None
    };
    crate::logger::info(
        "updater",
        format!(
            "check_cnb_via_html resolved latest={latest} asset={asset_name} has_sha={}",
            sha256_url.is_some()
        ),
    );

    Ok(UpdateCheckResult {
        has_update: is_newer_version(current, &latest),
        current_version: current.to_string(),
        latest_version: latest,
        release_name: raw_tag.clone(),
        notes: String::new(),
        published_at: String::new(),
        download_url,
        asset_name,
        sha256_url,
        page_url: format!("https://cnb.cool/{slug}/-/releases/tag/{raw_tag}"),
    })
}

fn check_update_sync(cfg: &UpdateConfig) -> Result<UpdateCheckResult, String> {
    let (host, slug, _) = parse_repo(&cfg.repo_url)?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    let client = http_client(20)?;
    let token = cfg.token.trim();

    let resp = match host {
        RepoHost::Cnb => {
            let url = format!("https://api.cnb.cool/{slug}/-/releases/latest");
            // CNB OpenAPI 要求 Accept: application/vnd.cnb.api+json
            let mut req = client
                .get(&url)
                .header("Accept", "application/vnd.cnb.api+json");
            if !token.is_empty() {
                req = req.header("Authorization", format!("Bearer {token}"));
            }
            req.send()
                .map_err(|e| format!("连接 CNB 检查更新失败：{e}"))?
        }
        RepoHost::Gitee => {
            let mut url = format!("https://gitee.com/api/v5/repos/{slug}/releases/latest");
            if !token.is_empty() {
                url.push_str("?access_token=");
                url.push_str(token);
            }
            client
                .get(&url)
                .header("Accept", "application/json")
                .send()
                .map_err(|e| format!("连接 Gitee 检查更新失败：{e}"))?
        }
    };

    let status = resp.status();
    // CNB：API 需登录时，公开仓回退到网页解析（附件下载本身可匿名）
    if host == RepoHost::Cnb && (status.as_u16() == 401 || status.as_u16() == 403) {
        if token.is_empty() {
            return check_cnb_via_html(&client, &slug, &current);
        }
        // 有 Token 仍 401/403：再试网页；网页也失败则回报 Token 问题
        match check_cnb_via_html(&client, &slug, &current) {
            Ok(v) => return Ok(v),
            Err(_) => {
                return Err(
                    "Access Token 无效或无 Releases 读权限，请重新生成并勾选 repo-release 权限"
                        .into(),
                );
            }
        }
    }
    if status.as_u16() == 404 {
        if host == RepoHost::Cnb {
            // 有时 latest 404，网页仍可能有列表
            if let Ok(v) = check_cnb_via_html(&client, &slug, &current) {
                return Ok(v);
            }
        }
        return Err("仓库尚未发布任何 Release（请先上传 vX.Y.Z 安装包；私有仓库还需填写 Token）".into());
    }
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return Err(if token.is_empty() {
            "仓库为私有：请在设置中填写 Access Token".into()
        } else {
            "Access Token 无效或权限不足".into()
        });
    }
    if !status.is_success() {
        return Err(format!("检查更新接口返回状态码 {status}"));
    }

    let rel: ReleaseResp = resp
        .json()
        .map_err(|e| format!("解析 Release 信息失败：{e}"))?;

    let raw_tag = rel.tag_name.unwrap_or_default();
    let latest = raw_tag.trim().trim_start_matches(['v', 'V']).to_string();
    if latest.is_empty() {
        return Err("最新 Release 缺少版本号 tag_name".into());
    }

    let assets = rel.assets.unwrap_or_default();
    // 原地覆盖优先：stage-player.exe（不提示卸载、完整保留原目录 data）；找不到再退回 setup 安装包
    let exe_asset = assets
        .iter()
        .find(|a| {
            let n = a.name.as_deref().unwrap_or("").to_ascii_lowercase();
            n == PRIMARY_EXE_ASSET || n == "stage-player-win-x64.exe"
        })
        .or_else(|| {
            assets.iter().find(|a| {
                let n = a.name.as_deref().unwrap_or("").to_ascii_lowercase();
                n.ends_with(".exe")
                    && !n.contains("sidecar")
                    && !n.contains("uninstall")
                    && !is_setup_asset(&n)
            })
        })
        .or_else(|| {
            assets.iter().find(|a| {
                let n = a.name.as_deref().unwrap_or("").to_ascii_lowercase();
                n == SETUP_ASSET || n == "stageplayer-setup.exe" || n.ends_with("-setup.exe") || n.ends_with("_setup.exe")
            })
        })
        .or_else(|| {
            assets.iter().find(|a| {
                let n = a.name.as_deref().unwrap_or("").to_ascii_lowercase();
                n.ends_with(".exe") && !n.contains("sidecar") && !n.contains("uninstall")
            })
        });

    let (asset_name, download_url) = match exe_asset {
        Some(a) => (
            a.name.clone().unwrap_or_else(|| PRIMARY_EXE_ASSET.into()),
            resolve_asset_url(host, &slug, &raw_tag, a),
        ),
        None if host == RepoHost::Cnb => (
            PRIMARY_EXE_ASSET.into(),
            cnb_download_url(&slug, &raw_tag, PRIMARY_EXE_ASSET),
        ),
        None => (String::new(), String::new()),
    };

    let asset_l = asset_name.to_ascii_lowercase();
    let sha_asset = assets.iter().find(|a| {
        let n = a.name.as_deref().unwrap_or("").to_ascii_lowercase();
        n == format!("{asset_l}.sha256") || n == format!("{asset_name}.sha256").to_ascii_lowercase()
    });
    let sha256_url = sha_asset
        .map(|a| resolve_asset_url(host, &slug, &raw_tag, a))
        .filter(|u| !u.is_empty())
        .or_else(|| {
            if host == RepoHost::Cnb && !asset_name.is_empty() {
                Some(cnb_download_url(&slug, &raw_tag, &format!("{asset_name}.sha256")))
            } else {
                None
            }
        });

    let page_url = match host {
        RepoHost::Cnb => format!("https://cnb.cool/{slug}/-/releases/tag/{raw_tag}"),
        RepoHost::Gitee => format!("https://gitee.com/{slug}/releases/tag/{raw_tag}"),
    };

    Ok(UpdateCheckResult {
        has_update: is_newer_version(&current, &latest),
        current_version: current,
        latest_version: latest,
        release_name: rel.name.unwrap_or_else(|| raw_tag.clone()),
        notes: rel.body.unwrap_or_default().trim().to_string(),
        published_at: rel.published_at.or(rel.created_at).unwrap_or_default(),
        download_url,
        asset_name,
        sha256_url,
        page_url,
    })
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> Result<UpdateCheckResult, String> {
    let cfg = read_config(&app);
    crate::logger::info("updater", format!("updater_check repo={}", cfg.repo_url));
    let res = tauri::async_runtime::spawn_blocking(move || check_update_sync(&cfg))
        .await
        .map_err(|e| e.to_string())?;
    match &res {
        Ok(r) => crate::logger::info(
            "updater",
            format!(
                "updater_check ok current={} latest={} has_update={} asset={}",
                r.current_version, r.latest_version, r.has_update, r.asset_name
            ),
        ),
        Err(e) => crate::logger::warn("updater", format!("updater_check err={e}")),
    }
    res
}

fn emit_progress(app: &AppHandle, phase: &str, downloaded: u64, total: u64, message: &str) {
    let percent = if total > 0 {
        ((downloaded as f64 / total as f64) * 100.0).min(100.0)
    } else {
        0.0
    };
    let _ = app.emit(
        "sp-update-progress",
        UpdateProgress {
            phase: phase.to_string(),
            downloaded,
            total,
            percent,
            message: message.to_string(),
        },
    );
}

fn build_authed_get(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
) -> reqwest::blocking::RequestBuilder {
    let lower = url.to_ascii_lowercase();
    if token.is_empty() {
        return client.get(url);
    }
    if lower.contains("gitee.com") {
        let mut full = url.to_string();
        if !full.contains("access_token=") {
            full.push(if full.contains('?') { '&' } else { '?' });
            full.push_str("access_token=");
            full.push_str(token);
        }
        client.get(full)
    } else {
        client
            .get(url)
            .header("Authorization", format!("Bearer {token}"))
    }
}

fn fetch_expected_sha256(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
) -> Result<String, String> {
    validate_allowed_url(url)?;
    let resp = build_authed_get(client, url, token)
        .send()
        .map_err(|e| format!("下载校验文件失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("校验文件下载失败 HTTP {}", resp.status()));
    }
    let txt = resp.text().map_err(|e| e.to_string())?;
    let hex = txt
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if hex.len() != 64 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("SHA-256 校验文件格式无效".into());
    }
    Ok(hex)
}

fn download_and_verify(
    app: &AppHandle,
    download_url: &str,
    sha256_url: Option<&str>,
    token: &str,
    target_new: &Path,
) -> Result<(), String> {
    validate_allowed_url(download_url)?;
    let client = http_client(300)?;

    emit_progress(app, "downloading", 0, 0, "正在连接仓库下载新版本…");
    let mut resp = build_authed_get(&client, download_url, token)
        .send()
        .map_err(|e| format!("下载新版本失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载新版本失败 HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);

    let mut file = fs::File::create(target_new)
        .map_err(|e| format!("无法在程序目录创建更新临时文件（请确认有写权限）：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut downloaded: u64 = 0;
    let mut first_two = [0u8; 2];
    let mut head_filled = 0usize;
    let mut last_emit = Instant::now();

    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("下载中断：{e}"))?;
        if n == 0 {
            break;
        }
        if head_filled < 2 {
            let take = (2 - head_filled).min(n);
            first_two[head_filled..head_filled + take].copy_from_slice(&buf[..take]);
            head_filled += take;
        }
        file.write_all(&buf[..n])
            .map_err(|e| format!("写入更新文件失败：{e}"))?;
        hasher.update(&buf[..n]);
        downloaded += n as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            emit_progress(app, "downloading", downloaded, total, "正在下载新版本…");
            last_emit = Instant::now();
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);

    emit_progress(app, "verifying", downloaded, total.max(downloaded), "正在校验安装包完整性…");

    // 1. 体积与 PE 头校验（防下载到 HTML 登录页/404 页）
    if downloaded < MIN_EXE_BYTES || &first_two != b"MZ" {
        let _ = fs::remove_file(target_new);
        return Err("下载的文件不是有效的安装包（可能附件名不对、私有仓未填 Token，或网络被拦截）".into());
    }

    // 2. 可选 SHA-256 校验
    if let Some(sha_url) = sha256_url {
        if !sha_url.trim().is_empty() {
            let expected = fetch_expected_sha256(&client, sha_url, token)?;
            let actual = format!("{:x}", hasher.finalize());
            if actual != expected {
                let _ = fs::remove_file(target_new);
                let exp_short: String = expected.chars().take(8).collect();
                let act_short: String = actual.chars().take(8).collect();
                let mb = downloaded as f64 / (1024.0 * 1024.0);
                return Err(format!(
                    "SHA-256 校验不匹配（已下载 {mb:.2} MB，期望 {exp_short}… / 实际 {act_short}…），已中止更新以保护现有程序"
                ));
            }
        }
    }

    Ok(())
}

/// 向 updater.log 写一行带本地时间戳的日志（优先写到 data/logs/updater.log，失败回退 %TEMP%）
fn append_updater_log(log_path: &Path, msg: &str) {
    let line = format!("[{}] [updater] {}\r\n", crate::logger::format_timestamp(), msg);
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        let _ = f.write_all(line.as_bytes());
        let _ = f.flush();
        return;
    }
    let fallback = std::env::temp_dir()
        .join("StagePlayer-Update")
        .join("apply-update.log");
    if let Some(p) = fallback.parent() {
        let _ = fs::create_dir_all(p);
    }
    if let Ok(mut f) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&fallback)
    {
        let _ = f.write_all(line.as_bytes());
        let _ = f.flush();
    }
}

/// 探测目录是否可写
fn is_dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".sp_upd_probe_{}", std::process::id()));
    let ok = fs::write(&probe, b"ok").is_ok();
    let _ = fs::remove_file(&probe);
    ok
}

/// 等旧进程完全退出（Windows 原生 OpenProcess + WaitForSingleObject；超时后强制结束）
#[cfg(windows)]
fn wait_or_terminate_pid(pid: u32, log_path: &Path) {
    use std::ffi::c_void;

    const SYNCHRONIZE: u32 = 0x0010_0000;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;

    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn TerminateProcess(handle: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    if pid == 0 {
        return;
    }
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if h.is_null() {
            append_updater_log(log_path, &format!("pid={pid} already exited (OpenProcess null)"));
            return;
        }
        append_updater_log(log_path, &format!("waiting for old pid={pid} to exit (up to 8s)…"));
        let res = WaitForSingleObject(h, 8_000);
        CloseHandle(h);
        if res == WAIT_OBJECT_0 {
            append_updater_log(log_path, &format!("old pid={pid} exited cleanly"));
            return;
        }
        if res == WAIT_TIMEOUT {
            append_updater_log(log_path, &format!("old pid={pid} still alive after 8s, terminating…"));
            let ht = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, 0, pid);
            if !ht.is_null() {
                let ok = TerminateProcess(ht, 0);
                let w2 = WaitForSingleObject(ht, 5_000);
                CloseHandle(ht);
                append_updater_log(
                    log_path,
                    &format!("TerminateProcess ok={ok} wait={w2:#x}"),
                );
            }
        } else {
            append_updater_log(log_path, &format!("WaitForSingleObject returned {res:#x}"));
        }
    }
}

/// 原子替换目标 exe（带重试与回滚），全程使用原生 UTF-16 文件 API，天然兼容任意中文路径
fn perform_file_swap(
    cur_exe: &Path,
    new_exe: &Path,
    min_bytes: u64,
    log_path: &Path,
) -> Result<(), String> {
    let expected_size = fs::metadata(new_exe)
        .map_err(|e| format!("读取新版文件失败：{e}"))?
        .len();
    if expected_size < min_bytes {
        return Err(format!("新版文件体积异常（{expected_size} < {min_bytes}）"));
    }

    let old_exe = PathBuf::from(format!("{}.old", cur_exe.display()));
    let mut last_err = String::new();

    for attempt in 1..=25 {
        if old_exe.exists() {
            let _ = fs::remove_file(&old_exe);
        }

        // 1) 把旧 exe 挪为 .old（同卷 rename 原子操作）
        let moved_old = if cur_exe.exists() {
            match fs::rename(cur_exe, &old_exe) {
                Ok(()) => true,
                Err(e) => {
                    last_err = format!("rename cur->old failed: {e}");
                    append_updater_log(log_path, &format!("try {attempt}/25 {last_err}"));
                    std::thread::sleep(Duration::from_millis(400));
                    continue;
                }
            }
        } else {
            false
        };

        // 2) 拷贝新 exe 到原路径并校验体积
        match fs::copy(new_exe, cur_exe) {
            Ok(copied) if copied == expected_size => {
                append_updater_log(
                    log_path,
                    &format!("try {attempt}/25 swap ok! copied={copied} bytes"),
                );
                return Ok(());
            }
            Ok(copied) => {
                last_err = format!("copy size mismatch: copied={copied} expected={expected_size}");
                let _ = fs::remove_file(cur_exe);
            }
            Err(e) => {
                last_err = format!("copy new->cur failed: {e}");
            }
        }

        append_updater_log(log_path, &format!("try {attempt}/25 {last_err}, rolling back…"));
        if moved_old && !cur_exe.exists() && old_exe.exists() {
            let _ = fs::rename(&old_exe, cur_exe);
        }
        std::thread::sleep(Duration::from_millis(400));
    }

    // 最后兜底：若目标仍在，尝试直接覆盖写
    if let Ok(copied) = fs::copy(new_exe, cur_exe) {
        if copied == expected_size {
            append_updater_log(
                log_path,
                &format!("fallback direct copy ok! copied={copied} bytes"),
            );
            return Ok(());
        }
    }

    Err(format!("多次重试仍无法替换程序文件：{last_err}"))
}

/// 入口钩子：当以 `--apply-update` 参数启动时，作为独立更新助手执行原地替换与重启，不启动 Tauri/单实例锁
pub fn maybe_run_update_helper() -> bool {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if !args.iter().any(|a| a == "--apply-update") {
        return false;
    }

    let mut pid: u32 = 0;
    let mut cur_exe: Option<PathBuf> = None;
    let mut new_exe: Option<PathBuf> = None;
    let mut log_path: Option<PathBuf> = None;

    let mut i = 1;
    while i < args.len() {
        let key = args[i].to_string_lossy();
        if key == "--pid" && i + 1 < args.len() {
            pid = args[i + 1].to_string_lossy().parse::<u32>().unwrap_or(0);
            i += 2;
        } else if key == "--cur" && i + 1 < args.len() {
            cur_exe = Some(PathBuf::from(&args[i + 1]));
            i += 2;
        } else if key == "--new" && i + 1 < args.len() {
            new_exe = Some(PathBuf::from(&args[i + 1]));
            i += 2;
        } else if key == "--log" && i + 1 < args.len() {
            log_path = Some(PathBuf::from(&args[i + 1]));
            i += 2;
        } else {
            i += 1;
        }
    }

    let log_file = log_path.unwrap_or_else(|| {
        std::env::temp_dir()
            .join("StagePlayer-Update")
            .join("apply-update.log")
    });
    append_updater_log(
        &log_file,
        &format!(
            "==== helper start helper_pid={} target_pid={} cur={:?} new={:?}",
            std::process::id(),
            pid,
            cur_exe,
            new_exe
        ),
    );

    let (Some(cur), Some(new_p)) = (cur_exe, new_exe) else {
        append_updater_log(&log_file, "ERROR: missing --cur or --new argument");
        return true;
    };

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        wait_or_terminate_pid(pid, &log_file);
        // 留短暂窗口让 Windows / WebView2 / 杀软释放文件句柄
        std::thread::sleep(Duration::from_millis(350));

        let swapped = match perform_file_swap(&cur, &new_p, MIN_EXE_BYTES, &log_file) {
            Ok(()) => true,
            Err(e) => {
                append_updater_log(&log_file, &format!("SWAP FAILED: {e}"));
                false
            }
        };

        let cur_dir = cur
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| std::env::temp_dir());
        let launch_target = if cur.exists() {
            &cur
        } else if new_p.exists() {
            &new_p
        } else {
            append_updater_log(&log_file, "FATAL: neither cur nor new exe exists to launch");
            return true;
        };

        append_updater_log(
            &log_file,
            &format!(
                "relaunching {:?} in {:?} (swapped={swapped})",
                launch_target, cur_dir
            ),
        );
        match Command::new(launch_target)
            .current_dir(&cur_dir)
            .creation_flags(CREATE_NEW_PROCESS_GROUP)
            .spawn()
        {
            Ok(child) => {
                append_updater_log(&log_file, &format!("relaunch ok new_pid={}", child.id()));
            }
            Err(e) => {
                append_updater_log(&log_file, &format!("relaunch FAILED: {e}"));
            }
        }

        std::thread::sleep(Duration::from_secs(2));
        if swapped {
            let old_exe = PathBuf::from(format!("{}.old", cur.display()));
            let _ = fs::remove_file(&old_exe);
            let _ = fs::remove_file(&new_p);
        }
        append_updater_log(&log_file, "==== helper done");
    }

    true
}

#[cfg(windows)]
fn quote_win_arg(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in s.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[cfg(windows)]
fn spawn_helper_elevated(helper_exe: &Path, args: &[String]) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;

    let verb: Vec<u16> = "runas\0".encode_utf16().collect();
    let file: Vec<u16> = helper_exe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let param_str = args
        .iter()
        .map(|a| quote_win_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let params: Vec<u16> = param_str
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    let h = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR(params.as_ptr()),
            PCWSTR::null(),
            windows::Win32::UI::WindowsAndMessaging::SHOW_WINDOW_CMD(0),
        )
    };
    if (h.0 as isize) <= 32 {
        return Err(format!(
            "请求管理员权限失败（代码 {}），请右键以管理员身份运行或把软件移到非 Program Files 目录",
            h.0 as isize
        ));
    }
    Ok(())
}

/// 启动原生 Rust 更新助手（不依赖 cmd/PowerShell/短路径），支持任意中文安装路径与 UAC 提权回退
#[cfg(windows)]
fn launch_inplace_swap_and_restart(cur_exe: &Path, new_exe: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    let pid = std::process::id();
    let cur_dir = cur_exe
        .parent()
        .ok_or_else(|| "无法获取当前程序所在目录".to_string())?;

    let helper_dir = std::env::temp_dir().join("StagePlayer-Update");
    fs::create_dir_all(&helper_dir).map_err(|e| format!("无法创建更新目录：{e}"))?;
    let helper_exe = helper_dir.join(format!("stage-player-updater-{pid}.exe"));
    fs::copy(cur_exe, &helper_exe).map_err(|e| format!("无法准备更新助手：{e}"))?;

    let log_path = crate::logger::updater_log_path();
    append_updater_log(
        &log_path,
        &format!(
            "prepare pid={pid} cur={} new={} helper={}",
            cur_exe.display(),
            new_exe.display(),
            helper_exe.display()
        ),
    );

    let args = vec![
        "--apply-update".to_string(),
        "--pid".to_string(),
        pid.to_string(),
        "--cur".to_string(),
        cur_exe.to_string_lossy().into_owned(),
        "--new".to_string(),
        new_exe.to_string_lossy().into_owned(),
        "--log".to_string(),
        log_path.to_string_lossy().into_owned(),
    ];

    if is_dir_writable(cur_dir) {
        let child = Command::new(&helper_exe)
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .map_err(|e| format!("无法启动更新助手：{e}"))?;
        let msg = format!(
            "spawned updater helper pid={} (writable dir)",
            child.id()
        );
        crate::logger::info("updater", &msg);
        append_updater_log(&log_path, &msg);
    } else {
        let msg = format!(
            "install dir {:?} is not writable, requesting UAC elevation for helper",
            cur_dir
        );
        crate::logger::warn("updater", &msg);
        append_updater_log(&log_path, &msg);
        spawn_helper_elevated(&helper_exe, &args)?;
    }

    Ok(())
}

#[cfg(windows)]
fn launch_installer_and_quit_prep(setup_path: &Path, target_dir: Option<&Path>) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    let mut cmd = Command::new(setup_path);
    // 静默安装；NSIS 要求 /D= 必须是最后一个参数且不带引号（含空格路径不能走 arg 自动加引号）
    cmd.arg("/S");
    if let Some(dir) = target_dir {
        cmd.raw_arg(format!("/D={}", dir.display()));
    }
    let child = cmd
        .creation_flags(CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map_err(|e| format!("无法启动安装程序：{e}"))?;
    crate::logger::info(
        "updater",
        format!("spawned setup installer pid={} path={}", child.id(), setup_path.display()),
    );
    Ok(())
}

#[cfg(not(windows))]
fn launch_inplace_swap_and_restart(_cur_exe: &Path, _new_exe: &Path) -> Result<(), String> {
    Err("原地更新仅支持 Windows".into())
}

#[cfg(not(windows))]
fn launch_installer_and_quit_prep(_setup_path: &Path, _target_dir: Option<&Path>) -> Result<(), String> {
    Err("安装更新仅支持 Windows".into())
}

fn update_download_path(asset_name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("StagePlayer-Update");
    let _ = fs::create_dir_all(&dir);
    let name = {
        let n = asset_name.trim();
        if n.is_empty() || n.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
            PRIMARY_EXE_ASSET.to_string()
        } else {
            n.to_string()
        }
    };
    dir.join(name)
}

/// 下载新版程序 → 校验 → 原地覆盖当前 exe（完整保留同目录 data）→ 自动重启
/// 若 Release 仅附带 setup 安装包，则回退到向导模式并指向原目录
#[tauri::command]
pub async fn updater_download_and_apply(
    app: AppHandle,
    download_url: String,
    sha256_url: Option<String>,
    asset_name: Option<String>,
) -> Result<(), String> {
    if download_url.trim().is_empty() {
        return Err("该 Release 未附带更新文件，请先上传 stage-player.exe 后再更新".into());
    }
    let name = asset_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(PRIMARY_EXE_ASSET)
        .to_string();

    let cur_exe = std::env::current_exe()
        .map_err(|e| format!("无法获取当前程序路径：{e}"))?;
    let is_setup = is_setup_asset(&name);

    crate::logger::info(
        "updater",
        format!(
            "download_and_apply start asset={name} is_setup={is_setup} cur_exe={} url={download_url}",
            cur_exe.display()
        ),
    );

    let target = if is_setup {
        update_download_path(&name)
    } else {
        update_download_path("stage-player-incoming.exe")
    };

    let cfg = read_config(&app);
    let token = cfg.token.trim().to_string();
    let app_dl = app.clone();
    let target_dl = target.clone();
    let dl_url = download_url.clone();
    let sha_url = sha256_url.clone();

    let dl_res = tauri::async_runtime::spawn_blocking(move || {
        download_and_verify(&app_dl, &dl_url, sha_url.as_deref(), &token, &target_dl)
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Err(e) = dl_res {
        crate::logger::error("updater", format!("download_and_verify failed: {e}"));
        return Err(e);
    }
    crate::logger::info(
        "updater",
        format!("download_and_verify ok target={}", target.display()),
    );

    if is_setup {
        emit_progress(
            &app,
            "applying",
            100,
            100,
            "校验通过，正在打开安装向导并退出当前程序…",
        );
        if let Err(e) = launch_installer_and_quit_prep(&target, cur_exe.parent()) {
            crate::logger::error("updater", format!("launch_installer failed: {e}"));
            return Err(e);
        }
    } else {
        emit_progress(
            &app,
            "applying",
            100,
            100,
            "校验通过，正在原地覆盖更新并自动重启（data 数据完整保留）…",
        );
        if let Err(e) = launch_inplace_swap_and_restart(&cur_exe, &target) {
            crate::logger::error("updater", format!("launch_inplace_swap failed: {e}"));
            return Err(e);
        }
    }

    // 必须硬退出：app.exit 可能被主窗口 CloseRequested 拦截，表现为「下载完不关不重启」
    crate::logger::info("updater", "destroying output window and scheduling hard exit(0)");
    crate::output::destroy_output(&app);
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(400));
        std::process::exit(0);
    });
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn migrate_legacy_shortcuts_async() {
    std::thread::spawn(|| {
        let Ok(cur_exe) = std::env::current_exe() else { return };
        let Some(cur_str) = cur_exe.to_str().map(|s| s.to_string()) else { return };

        let mut dirs: Vec<PathBuf> = Vec::new();
        if let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
            dirs.push(profile.join("Desktop"));
            dirs.push(profile.join("OneDrive").join("Desktop"));
        }
        if let Some(pub_dir) = std::env::var_os("PUBLIC").map(PathBuf::from) {
            dirs.push(pub_dir.join("Desktop"));
        }
        if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
            let p = appdata.join("Microsoft").join("Windows").join("Start Menu").join("Programs");
            dirs.push(p.join("演出播放器"));
            dirs.push(p);
        }
        if let Some(progdata) = std::env::var_os("ProgramData").map(PathBuf::from) {
            let p = progdata.join("Microsoft").join("Windows").join("Start Menu").join("Programs");
            dirs.push(p.join("演出播放器"));
            dirs.push(p);
        }

        let has_legacy = dirs.iter().any(|d| d.join("演出播放器.lnk").exists());
        if !has_legacy {
            return;
        }

        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$exe = [Environment]::GetEnvironmentVariable('SP_CURRENT_EXE')
if (-not $exe) { exit 0 }
$exeNorm = [IO.Path]::GetFullPath($exe).TrimEnd('\')
$shell = New-Object -ComObject WScript.Shell
$dirs = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) '演出播放器'),
  [Environment]::GetFolderPath('CommonPrograms'),
  (Join-Path ([Environment]::GetFolderPath('CommonPrograms')) '演出播放器')
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
$changed = $false
foreach ($d in $dirs) {
  $oldLnk = Join-Path $d '演出播放器.lnk'
  if (-not (Test-Path $oldLnk)) { continue }
  $sc = $shell.CreateShortcut($oldLnk)
  if (-not $sc.TargetPath) { continue }
  $targetNorm = [IO.Path]::GetFullPath($sc.TargetPath).TrimEnd('\')
  if ($targetNorm -ine $exeNorm) { continue }
  $newLnk = Join-Path $d '毅步到位.lnk'
  if (Test-Path $newLnk) {
    Remove-Item -LiteralPath $oldLnk -Force
  } else {
    Rename-Item -LiteralPath $oldLnk -NewName '毅步到位.lnk' -Force
  }
  $changed = $true
}
if ($changed) {
  $code = '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, int uFlags, IntPtr dwItem1, IntPtr dwItem2);'
  Add-Type -MemberDefinition $code -Name 'ShNotify' -Namespace 'SP' -ErrorAction SilentlyContinue
  [SP.ShNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
}
"#;
        let _ = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script])
            .env("SP_CURRENT_EXE", cur_str)
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    });
}

#[cfg(not(target_os = "windows"))]
pub fn migrate_legacy_shortcuts_async() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_compare_works() {
        assert!(is_newer_version("0.1.53", "0.1.54"));
        assert!(is_newer_version("0.1.53", "v0.1.100"));
        assert!(is_newer_version("0.1.53", "V0.2.0"));
        assert!(!is_newer_version("0.1.53", "0.1.53"));
        assert!(!is_newer_version("0.1.54", "0.1.53"));
        assert!(!is_newer_version("1.0.0", "0.9.99"));
    }

    #[test]
    fn repo_parse_supports_cnb_and_gitee() {
        let (h, slug, url) = parse_repo("https://cnb.cool/meilizhou/stagePlayer").unwrap();
        assert_eq!(h, RepoHost::Cnb);
        assert_eq!(slug, "meilizhou/stagePlayer");
        assert_eq!(url, "https://cnb.cool/meilizhou/stagePlayer");

        let (h2, slug2, url2) = parse_repo("https://gitee.com/mlzt/stage-player.git").unwrap();
        assert_eq!(h2, RepoHost::Gitee);
        assert_eq!(slug2, "mlzt/stage-player");
        assert_eq!(url2, "https://gitee.com/mlzt/stage-player");

        assert!(parse_repo("only-one-part").is_err());
    }

    #[test]
    fn perform_file_swap_works_with_chinese_path() {
        let base = std::env::temp_dir().join(format!(
            "StagePlayer测试中文路径_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let cur = base.join("stage-player.exe");
        let incoming = base.join("stage-player-incoming.exe");
        let log = base.join("updater.log");
        fs::write(&cur, b"MZ_OLD_VERSION_CONTENT").unwrap();
        fs::write(&incoming, b"MZ_NEW_VERSION_CONTENT_LONGER").unwrap();

        perform_file_swap(&cur, &incoming, 4, &log).unwrap();
        assert_eq!(fs::read(&cur).unwrap(), b"MZ_NEW_VERSION_CONTENT_LONGER");
        assert!(base.join("stage-player.exe.old").exists());
        assert!(fs::read_to_string(&log).unwrap().contains("swap ok"));

        let _ = fs::remove_dir_all(&base);
    }
}
