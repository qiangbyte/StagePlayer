use base64::Engine as _;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

/// 用户通过保存对话框亲自选过的路径；写文件类命令只允许写这些路径
#[derive(Default)]
pub struct ApprovedSavePaths(Mutex<HashSet<PathBuf>>);

impl ApprovedSavePaths {
    fn approve(&self, p: PathBuf) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).insert(p);
    }

    /// 校验目标路径来自保存对话框，防止前端被注入后写任意文件
    pub fn check(&self, p: &str) -> Result<(), String> {
        let ok = self
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&PathBuf::from(p));
        if ok {
            Ok(())
        } else {
            Err("保存路径未经用户确认".into())
        }
    }
}

fn sanitize_save_name(default_name: &str) -> String {
    let safe_default: String = default_name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = safe_default.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        "export".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 保存文件对话框（返回所选路径，取消返回 None）
#[tauri::command]
pub async fn pick_save_path(
    app: AppHandle,
    approved: State<'_, ApprovedSavePaths>,
    default_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let file_name = sanitize_save_name(&default_name);
    let mut builder = app
        .dialog()
        .file()
        .set_title("保存文件")
        .set_file_name(&file_name);
    if !extensions.is_empty() {
        let exts: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        builder = builder.add_filter("文件", &exts);
    }
    // 用 tokio::sync::oneshot 异步等待回调，绝不阻塞 Tokio 工作线程长达 10 分钟
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.save_file(move |f| {
        let _ = tx.send(f);
    });
    // 对话框可以合法开很久（用户慢慢浏览目录），给足 10 分钟；
    // 回调因插件 / 窗口异常不触发时不至于永久挂起
    let picked = tokio::time::timeout(std::time::Duration::from_secs(600), rx)
        .await
        .map_err(|_| "保存对话框超时关闭".to_string())?
        .map_err(|_| "保存对话框异常关闭".to_string())?;
    let picked = picked.map(|f| f.to_string());
    if let Some(p) = &picked {
        approved.approve(PathBuf::from(p));
    }
    Ok(picked)
}

/// 复制文件（用于导出 AI 分离缓存的伴奏）
/// 仅允许：源在伴奏缓存目录内，目标是用户在保存对话框里选的路径
#[tauri::command]
pub async fn copy_file(
    app: AppHandle,
    approved: State<'_, ApprovedSavePaths>,
    src: String,
    dst: String,
) -> Result<u64, String> {
    approved.check(&dst)?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("stem-instrumental");
    tauri::async_runtime::spawn_blocking(move || {
        let cache = std::fs::canonicalize(&cache_dir).map_err(|e| e.to_string())?;
        let src_c = std::fs::canonicalize(&src).map_err(|e| e.to_string())?;
        if !src_c.starts_with(&cache) {
            return Err("只能导出伴奏缓存文件".into());
        }
        std::fs::copy(&src_c, &dst).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 写文本文件（导出节目单）：目标必须是保存对话框里选的路径
#[tauri::command]
pub async fn write_text_file(
    approved: State<'_, ApprovedSavePaths>,
    path: String,
    text: String,
) -> Result<(), String> {
    approved.check(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&path, text.as_bytes()).map_err(|e| format!("写入失败: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 读节目单导出文件（只允许 .json，最大 50MB，禁止读取应用配置目录内的敏感文件）
#[tauri::command]
pub async fn read_show_file(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = std::path::Path::new(&path);
        if !p.extension().is_some_and(|e| e.eq_ignore_ascii_case("json")) {
            return Err("只能导入 .json 节目单文件".into());
        }
        let target_key = normalize_media_key(p);
        if let Ok(ad) = app.path().app_data_dir() {
            let ad_key = normalize_media_key(&ad);
            if !ad_key.is_empty() && target_key.starts_with(&ad_key) {
                return Err("不允许读取应用配置目录中的文件".into());
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(parent) = exe.parent() {
                let data_key = normalize_media_key(&parent.join("data"));
                if !data_key.is_empty() && target_key.starts_with(&data_key) {
                    return Err("不允许读取应用数据目录中的文件".into());
                }
            }
        }
        let len = std::fs::metadata(p).map_err(|e| e.to_string())?.len();
        if len > 50 * 1024 * 1024 {
            return Err("文件过大".into());
        }
        let bytes = std::fs::read(p).map_err(|e| format!("读取失败: {e}"))?;
        match std::str::from_utf8(&bytes) {
            Ok(s) => Ok(s.to_string()),
            // 记事本存成 ANSI/GBK 的节目单也能导入（与文稿导入同款回退）
            Err(_) => Ok(encoding_rs::GBK.decode(&bytes).0.into_owned()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 返回其中实际存在的文件（保持原顺序）；用于找歌词、检查导入节目单的媒体是否在本机
#[tauri::command]
pub async fn existing_files(paths: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .filter(|p| std::path::Path::new(p).is_file())
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[path = "media_compare.rs"]
mod media_compare;

/// 批量筹备先比对原件，不复制用户尚未确认的附件。
#[tauri::command]
pub async fn service_file_digest(path: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || {
    use sha2::{Digest, Sha256};
    let file = std::path::Path::new(&path);
    let ext = file.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(ext.as_str(), "ppt" | "pptx" | "pdf" | "jpg" | "jpeg" | "png") || !file.is_file() {
      return Err("请选择聚会文稿或图片".to_owned());
    }
    let mut input = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    std::io::copy(&mut input, &mut hash).map_err(|e| e.to_string())?;
    Ok(format!("{:x}", hash.finalize()))
  }).await.map_err(|e| e.to_string())?
}

/// 把外部文件复制进应用数据目录 media/{kind}/，避免源文件被误删后播不了。
/// 已在本库里的路径直接返回；同名文件内容相同时才复用。
#[tauri::command]
pub async fn import_media(app: AppHandle, path: String, kind: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || import_media_blocking(&app, &path, &kind))
    .await
    .map_err(|e| e.to_string())?
}

fn import_media_blocking(app: &AppHandle, path: &str, kind: &str) -> Result<String, String> {
  use sha2::{Digest, Sha256};
  use std::fs;
  use std::io::Read;
  use std::path::PathBuf;

  let kind = kind.trim().to_ascii_lowercase();
  let kind = match kind.as_str() {
    "audio" | "video" | "ppt" | "pdf" | "image" | "lyrics" | "other" | "doc-version" => kind,
    _ => "other".into(),
  };
  let src = PathBuf::from(path.trim().trim_matches('"'));
  if !src.is_file() {
    return Err(format!("找不到文件：{}", src.display()));
  }
  // 图片/视频背景：进程序根 data/image|video（与 PerfectCast 同布局）
  // 其它类型仍进 AppData/media
  let media_root = if kind == "image" || kind == "video" {
    portable_data_dir(app)?
  } else {
    app
      .path()
      .app_data_dir()
      .map_err(|e| e.to_string())?
      .join("media")
  };
  let canon_src = fs::canonicalize(&src).unwrap_or_else(|_| src.clone());
  // 已经在素材库里：不再复制
  if let Ok(root) = fs::canonicalize(&media_root) {
    if canon_src.starts_with(&root) && (kind != "doc-version" || canon_src.starts_with(root.join("doc-version"))) {
      return Ok(canon_src.to_string_lossy().into_owned());
    }
  }
  // 也认 AppData/media（旧导入）
  if let Ok(ad) = app.path().app_data_dir() {
    if let Ok(root) = fs::canonicalize(ad.join("media")) {
      if kind != "doc-version" && canon_src.starts_with(&root) {
        return Ok(canon_src.to_string_lossy().into_owned());
      }
    }
  }
  let meta = fs::metadata(&src).map_err(|e| format!("读取文件信息失败：{e}"))?;
  // 按内容指纹（大小 + 头尾各 64KB 哈希）去重：同一文件换目录/换 U 盘再次导入不重复占磁盘
  let fingerprint = |p: &std::path::Path| -> Option<(u64, String)> {
    use std::io::{Seek, SeekFrom};
    let m = fs::metadata(p).ok()?;
    let len = m.len();
    let mut hasher = Sha256::new();
    hasher.update(len.to_le_bytes());
    let mut f = fs::File::open(p).ok()?;
    let mut head = vec![0u8; (64 * 1024usize).min(len as usize)];
    if !head.is_empty() {
      let n = f.read(&mut head).ok()?;
      hasher.update(&head[..n]);
    }
    if len > 64 * 1024 {
      let tail_len = (64 * 1024u64).min(len - 64 * 1024) as usize;
      if f.seek(SeekFrom::End(-(tail_len as i64))).is_ok() {
        let mut tail = vec![0u8; tail_len];
        if let Ok(n) = f.read(&mut tail) {
          hasher.update(&tail[..n]);
        }
      }
    }
    Some((len, format!("{:x}", hasher.finalize())))
  };
  let (src_len, key) = fingerprint(&src).ok_or_else(|| "读取源文件失败".to_string())?;
  let short = &key[..16];
  let raw_name = src
    .file_name()
    .map(|n| n.to_string_lossy().into_owned())
    .unwrap_or_else(|| "file".into());
  let safe: String = raw_name
    .chars()
    .map(|c| match c {
      '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
      c if c.is_control() => '_',
      c => c,
    })
    .collect();
  let safe = if safe.trim().is_empty() { "file".into() } else { safe };
  let dir = media_root.join(&kind);
  fs::create_dir_all(&dir).map_err(|e| format!("创建素材目录失败：{e}"))?;

  // 兼容旧版带 16 位哈希前缀的已存文件：若内容相同直接复用
  let legacy = dir.join(format!("{short}_{safe}"));
  if legacy.is_file() && media_compare::same_content(&src, &legacy).unwrap_or(false) {
    return Ok(legacy.to_string_lossy().into_owned());
  }

  // 新规则：直接保留原文件名；同名同内容去重复用，同名不同内容在末尾加 _1、_2… 顺延
  let (stem, ext) = match safe.rfind('.') {
    Some(dot) if dot > 0 && dot + 1 < safe.len() => (&safe[..dot], Some(&safe[dot + 1..])),
    _ => (safe.as_str(), None),
  };
  let mut dest = dir.join(&safe);
  let mut seq: u32 = 0;
  loop {
    if !dest.exists() {
      break;
    }
    if dest.is_file() {
      if let Some((dlen, dkey)) = fingerprint(&dest) {
        if dlen == src_len && dkey == key && media_compare::same_content(&src, &dest).unwrap_or(false) {
          return Ok(dest.to_string_lossy().into_owned());
        }
      }
    }
    seq += 1;
    let next_name = match ext {
      Some(e) => format!("{stem}_{seq}.{e}"),
      None => format!("{stem}_{seq}"),
    };
    dest = dir.join(next_name);
    if seq > 9999 {
      dest = dir.join(format!("{stem}_{short}.{}", ext.unwrap_or("bin")));
      break;
    }
  }
  let _ = meta;
  // 大文件边读边写到临时文件再原子改名，避免中断留下半截损坏素材
  let tmp = dir.join(format!(".{short}_{seq}.part"));
  let copy_res = (|| -> Result<(), String> {
    use std::io::Write;
    let mut from = fs::File::open(&src).map_err(|e| format!("打开源文件失败：{e}"))?;
    let mut to = fs::File::create(&tmp).map_err(|e| format!("写入应用库失败：{e}"))?;
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
      let n = from.read(&mut buf).map_err(|e| format!("读取源文件失败：{e}"))?;
      if n == 0 {
        break;
      }
      to.write_all(&buf[..n]).map_err(|e| format!("写入应用库失败：{e}"))?;
    }
    to.flush().map_err(|e| format!("写入应用库失败：{e}"))?;
    Ok(())
  })();
  if let Err(e) = copy_res {
    let _ = fs::remove_file(&tmp);
    return Err(e);
  }
  if dest.exists() {
    let _ = fs::remove_file(&dest);
  }
  fs::rename(&tmp, &dest).map_err(|e| {
    let _ = fs::remove_file(&tmp);
    format!("写入应用库失败：{e}")
  })?;
  Ok(dest.to_string_lossy().into_owned())
}

/// 应用素材库根目录（%APPDATA%/…/media），方便设置页提示
#[tauri::command]
pub fn media_library_dir(app: AppHandle) -> Result<String, String> {
  let dir = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?
    .join("media");
  std::fs::create_dir_all(&dir).ok();
  std::fs::create_dir_all(dir.join("image")).ok();
  std::fs::create_dir_all(dir.join("video")).ok();
  Ok(dir.to_string_lossy().into_owned())
}

/// 程序根目录旁的便携 data/（与 PerfectCast 一致：data/image、data/video）
/// 复用 store::portable_dir() 的 OnceLock 缓存，消除并发 .sp_write_probe 冲突导致素材分裂
pub fn portable_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
  if let Some(dir) = crate::store::portable_dir() {
    std::fs::create_dir_all(dir.join("image")).ok();
    std::fs::create_dir_all(dir.join("video")).ok();
    return Ok(dir);
  }
  let dir = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?
    .join("data");
  std::fs::create_dir_all(&dir).map_err(|e| format!("创建 data 目录失败：{e}"))?;
  std::fs::create_dir_all(dir.join("image")).ok();
  std::fs::create_dir_all(dir.join("video")).ok();
  Ok(dir)
}

/// 背景素材根目录：程序目录/data（内含 image、video）
#[tauri::command]
pub fn bg_assets_dir(app: AppHandle) -> Result<String, String> {
  let dir = portable_data_dir(&app)?;
  Ok(dir.to_string_lossy().into_owned())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaFileItem {
  pub path: String,
  pub name: String,
  pub kind: String,
  pub size: u64,
  pub updated_at: u64,
}

/// 列出程序 data/{kind}/ 下的背景素材（image | video），兼容旧版 AppData/media/{kind}
#[tauri::command]
pub async fn list_media_files(app: AppHandle, kind: String) -> Result<Vec<MediaFileItem>, String> {
  tauri::async_runtime::spawn_blocking(move || list_media_files_sync(&app, &kind))
    .await
    .map_err(|e| e.to_string())?
}

fn list_media_files_sync(app: &AppHandle, kind: &str) -> Result<Vec<MediaFileItem>, String> {
  use std::collections::HashSet;
  use std::fs;
  use std::time::SystemTime;

  let kind = kind.trim().to_ascii_lowercase();
  let kind = match kind.as_str() {
    "image" | "video" => kind,
    _ => return Err("kind 仅支持 image / video".into()),
  };

  let mut dirs = Vec::new();
  // 主目录：程序根/data/image|video（打包后与 PerfectCast 相同布局）
  if let Ok(data) = portable_data_dir(app) {
    dirs.push(data.join(&kind));
  }
  // 兼容：以前写进 AppData/media 的素材也继续能选
  if let Ok(ad) = app.path().app_data_dir() {
    dirs.push(ad.join("media").join(&kind));
  }

  let mut out = Vec::new();
  let mut seen = HashSet::new();
  for dir in dirs {
    fs::create_dir_all(&dir).ok();
    let Ok(entries) = fs::read_dir(&dir) else { continue };
    for ent in entries.flatten() {
      let path = ent.path();
      if !path.is_file() {
        continue;
      }
      let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
      if name.ends_with(".part") || name.starts_with('.') {
        continue;
      }
      let key = normalize_media_key(&path);
      if !seen.insert(key) {
        continue;
      }
      let meta = ent.metadata().ok();
      let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
      let updated_at = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
      out.push(MediaFileItem {
        path: path.to_string_lossy().into_owned(),
        name,
        kind: kind.clone(),
        size,
        updated_at,
      });
    }
  }
  out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.name.cmp(&b.name)));
  Ok(out)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaLibraryStats {
  pub dir: String,
  pub file_count: u32,
  pub total_bytes: u64,
  pub orphan_count: u32,
  pub orphan_bytes: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCleanupResult {
  pub removed_count: u32,
  pub freed_bytes: u64,
}

fn normalize_media_key(p: &std::path::Path) -> String {
  let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
  let mut s = canon.to_string_lossy().into_owned();
  if let Some(rest) = s.strip_prefix(r"\\?\") {
    s = rest.to_string();
  }
  #[cfg(windows)]
  {
    s = s.replace('/', "\\").to_ascii_lowercase();
  }
  s
}

fn scan_media_library(
  media_root: &std::path::Path,
  keep_paths: &[String],
) -> (u32, u64, Vec<(std::path::PathBuf, u64)>) {
  use std::collections::HashSet;
  use std::time::SystemTime;

  let mut keep: HashSet<String> = HashSet::with_capacity(keep_paths.len());
  for raw in keep_paths {
    let trimmed = raw.trim();
    if !trimmed.is_empty() {
      keep.insert(normalize_media_key(std::path::Path::new(trimmed)));
    }
  }

  let now = SystemTime::now();
  let mut total_count = 0u32;
  let mut total_bytes = 0u64;
  let mut orphans: Vec<(std::path::PathBuf, u64)> = Vec::new();
  let mut stack = vec![media_root.to_path_buf()];

  while let Some(dir) = stack.pop() {
    let Ok(rd) = std::fs::read_dir(&dir) else {
      continue;
    };
    for entry in rd.flatten() {
      let path = entry.path();
      if path.is_dir() {
        stack.push(path);
        continue;
      }
      if !path.is_file() {
        continue;
      }
      let Ok(meta) = entry.metadata() else {
        continue;
      };
      let len = meta.len();
      total_count = total_count.saturating_add(1);
      total_bytes = total_bytes.saturating_add(len);

      let is_part = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("part"));
      if is_part {
        continue;
      }
      // 保留 120 秒内新建/导入的文件，防止误删刚导入或正在操作中的文件
      let recent = meta
        .modified()
        .ok()
        .and_then(|m| now.duration_since(m).ok())
        .is_some_and(|d| d.as_secs() < 120);
      if recent {
        continue;
      }
      if !keep.contains(&normalize_media_key(&path)) {
        orphans.push((path, len));
      }
    }
  }

  (total_count, total_bytes, orphans)
}

fn media_vault_roots(app: &AppHandle) -> Result<Vec<PathBuf>, String> {
  let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
  let media = base.join("media");
  std::fs::create_dir_all(&media).ok();
  let mut roots = vec![media];
  for extra in ["pect", "audio-library", "show-packs"] {
    let dir = base.join(extra);
    if dir.is_dir() {
      roots.push(dir);
    }
  }
  Ok(roots)
}

/// 统计应用素材库（media / pect / audio-library）空间占用与可清理的未引用孤儿文件数量/体积
#[tauri::command]
pub async fn media_library_stats(
  app: AppHandle,
  keep_paths: Vec<String>,
) -> Result<MediaLibraryStats, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let roots = media_vault_roots(&app)?;
    let main_dir = roots[0].to_string_lossy().into_owned();
    let mut file_count = 0u32;
    let mut total_bytes = 0u64;
    let mut orphan_count = 0u32;
    let mut orphan_bytes = 0u64;
    for root in &roots {
      let (fc, tb, orphans) = scan_media_library(root, &keep_paths);
      file_count = file_count.saturating_add(fc);
      total_bytes = total_bytes.saturating_add(tb);
      orphan_count = orphan_count.saturating_add(orphans.len() as u32);
      orphan_bytes = orphan_bytes.saturating_add(orphans.iter().map(|(_, len)| *len).sum::<u64>());
    }
    Ok(MediaLibraryStats {
      dir: main_dir,
      file_count,
      total_bytes,
      orphan_count,
      orphan_bytes,
    })
  })
  .await
  .map_err(|e| format!("统计任务失败：{e}"))?
}

/// 清理应用素材库（media / pect / audio-library）中未被任何曲库、文稿库或节目单引用的孤儿副本
#[tauri::command]
pub async fn media_library_cleanup(
  app: AppHandle,
  keep_paths: Vec<String>,
) -> Result<MediaCleanupResult, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let roots = media_vault_roots(&app)?;
    let mut removed_count = 0u32;
    let mut freed_bytes = 0u64;
    for root in &roots {
      if !root.is_dir() {
        continue;
      }
      let (_, _, orphans) = scan_media_library(root, &keep_paths);
      for (path, len) in orphans {
        if std::fs::remove_file(&path).is_ok() {
          removed_count = removed_count.saturating_add(1);
          freed_bytes = freed_bytes.saturating_add(len);
        }
      }
    }
    Ok(MediaCleanupResult {
      removed_count,
      freed_bytes,
    })
  })
  .await
  .map_err(|e| format!("清理任务失败：{e}"))?
}

/// 原生生成图片缩略图（最长边 320px 的 JPEG dataURL）
/// 在 Rust 侧解码，避免 WebView 渲染进程解码高清原图导致 OOM；失败返回 None
#[tauri::command]
pub async fn make_image_thumb(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let opened = image::ImageReader::open(&path)
            .ok()
            .and_then(|r| r.with_guessed_format().ok());
        let img = match opened.and_then(|r| r.decode().ok()) {
            Some(img) => img,
            None => return Ok(None),
        };
        Ok(jpeg_data_url(&img.thumbnail(320, 320)))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn jpeg_data_url(img: &image::DynamicImage) -> Option<String> {
    let mut buf = std::io::Cursor::new(Vec::new());
    // JPEG 不支持透明通道，统一转 RGB
    image::DynamicImage::ImageRgb8(img.to_rgb8())
        .write_to(&mut buf, image::ImageFormat::Jpeg)
        .ok()?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(buf.get_ref());
    Some(format!("data:image/jpeg;base64,{b64}"))
}

/// 视频缩略图：取 Windows 资源管理器同款系统缩略图（不打包 ffmpeg，安装包不增大）
/// 系统无该格式解码器时返回 None，前端回退到 <video> 截帧
#[tauri::command]
pub async fn make_video_thumb(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(shell_thumb(&path).and_then(|img| jpeg_data_url(&img.thumbnail(320, 320))))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(not(windows))]
fn shell_thumb(_path: &str) -> Option<image::DynamicImage> {
    None
}

#[cfg(windows)]
fn shell_thumb(path: &str) -> Option<image::DynamicImage> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{DeleteObject, HGDIOBJ};
    use windows::Win32::System::Com::IBindCtx;
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF, SIIGBF_BIGGERSIZEOK,
        SIIGBF_THUMBNAILONLY,
    };
    unsafe {
        // 线程池线程可能已经初始化 COM；只对本次成功取得的初始化引用做配对释放。
        let _com = ShellComGuard::initialize();
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(&HSTRING::from(path), None::<&IBindCtx>).ok()?;
        let flags = SIIGBF(SIIGBF_THUMBNAILONLY.0 | SIIGBF_BIGGERSIZEOK.0);
        let hbm = factory.GetImage(SIZE { cx: 320, cy: 320 }, flags).ok()?;
        let img = bitmap_to_image(hbm);
        let _ = DeleteObject(HGDIOBJ(hbm.0));
        img
    }
}

#[cfg(windows)]
struct ShellComGuard(bool);

#[cfg(windows)]
impl ShellComGuard {
    unsafe fn initialize() -> Self {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
        Self(CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok())
    }
}

#[cfg(windows)]
impl Drop for ShellComGuard {
    fn drop(&mut self) {
        if self.0 {
            unsafe { windows::Win32::System::Com::CoUninitialize() };
        }
    }
}

#[cfg(windows)]
unsafe fn bitmap_to_image(
    hbm: windows::Win32::Graphics::Gdi::HBITMAP,
) -> Option<image::DynamicImage> {
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, GetDIBits, GetObjectW, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    };
    let mut bm = BITMAP::default();
    let got = GetObjectW(
        HGDIOBJ(hbm.0),
        std::mem::size_of::<BITMAP>() as i32,
        Some(&mut bm as *mut BITMAP as *mut core::ffi::c_void),
    );
    if got == 0 || bm.bmWidth <= 0 || bm.bmHeight == 0 {
        return None;
    }
    let (w, h) = (bm.bmWidth, bm.bmHeight.abs());
    let mut bi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // 负值 = 自上而下行序
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bgra = vec![0u8; (w * h * 4) as usize];
    let hdc = CreateCompatibleDC(None);
    let lines = GetDIBits(
        hdc,
        hbm,
        0,
        h as u32,
        Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
        &mut bi,
        DIB_RGB_COLORS,
    );
    let _ = DeleteDC(hdc);
    if lines == 0 {
        return None;
    }
    let rgb: Vec<u8> = bgra.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0]]).collect();
    image::RgbImage::from_raw(w as u32, h as u32, rgb).map(image::DynamicImage::ImageRgb8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approved_save_paths_enforces_user_confirmation() {
        let store = ApprovedSavePaths::default();
        assert!(store.check("C:/tmp/unapproved.json").is_err());
        store.approve(PathBuf::from("C:/tmp/approved.json"));
        assert!(store.check("C:/tmp/approved.json").is_ok());
        assert!(store.check("C:/tmp/other.json").is_err());
    }

    #[test]
    fn sanitize_save_name_cleans_illegal_chars_and_fallbacks() {
        assert_eq!(sanitize_save_name("2026/12/23:主日*记录?.txt"), "2026_12_23_主日_记录_.txt");
        assert_eq!(sanitize_save_name("  show...  "), "show");
        assert_eq!(sanitize_save_name("   ...  "), "export");
        assert_eq!(sanitize_save_name("a\nb\tc.txt"), "a_b_c.txt");
    }
}
