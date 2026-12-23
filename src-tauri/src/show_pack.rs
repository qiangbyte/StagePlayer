//! 整场演出打包导出 / 导入（.spshow ZIP 包）：
//! 内含 show.json（节目单 + 经文/空白页/歌词/开场页配置）+ media/（音视频、图片、PPT、PDF、背景图/视频）。
//! 彩排机打包成单个 .spshow 文件，拷到现场电脑一键导入即可直接开演，不再出现换机缺文件。

use crate::fileio::ApprovedSavePaths;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const FORMAT: &str = "stageplayer-show-pack";
const VERSION: u32 = 1;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowPackImportResult {
  pub event: Value,
  pub imported_files: u32,
  pub missing_files: u32,
}

fn unix_now() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|d| d.as_secs())
    .unwrap_or(0)
}

fn sanitize_file_name(name: &str) -> String {
  let clean: String = name
    .chars()
    .map(|c| match c {
      '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
      c if c.is_control() => '_',
      c => c,
    })
    .collect();
  let clean = clean.trim_matches(|c: char| c == ' ' || c == '.').to_string();
  if clean.is_empty() {
    return "media.bin".into();
  }
  if clean.chars().count() <= 56 {
    return clean;
  }
  if let Some(dot) = clean.rfind('.') {
    let ext = &clean[dot..];
    if ext.len() <= 16 && !ext.contains(' ') {
      let stem: String = clean[..dot].chars().take(40).collect();
      let stem = stem.trim_end_matches(|c: char| c == ' ' || c == '.');
      if !stem.is_empty() {
        return format!("{stem}{ext}");
      }
    }
  }
  clean
    .chars()
    .take(56)
    .collect::<String>()
    .trim_end_matches(|c: char| c == ' ' || c == '.')
    .to_string()
}

fn already_compressed(name: &str) -> bool {
  let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
  matches!(
    ext.as_str(),
    "mp3"
      | "mp2"
      | "mp1"
      | "aac"
      | "m4a"
      | "m4b"
      | "ogg"
      | "opus"
      | "wma"
      | "flac"
      | "aiff"
      | "aif"
      | "caf"
      | "ac3"
      | "amr"
      | "mp4"
      | "m4v"
      | "mov"
      | "mkv"
      | "webm"
      | "avi"
      | "wmv"
      | "flv"
      | "ts"
      | "m2ts"
      | "mpg"
      | "mpeg"
      | "3gp"
      | "jpg"
      | "jpeg"
      | "png"
      | "webp"
      | "gif"
      | "pdf"
      | "pptx"
      | "zip"
  )
}

fn zip_write_file(zip: &mut ZipWriter<File>, name: &str, path: &Path) -> Result<(), String> {
  let method = if already_compressed(name) {
    CompressionMethod::Stored
  } else {
    CompressionMethod::Deflated
  };
  let opts = SimpleFileOptions::default().compression_method(method);
  zip
    .start_file(name, opts)
    .map_err(|e| format!("zip 写入 {name}: {e}"))?;
  let mut f = File::open(path).map_err(|e| format!("打开 {} 失败: {e}", path.display()))?;
  let mut buf = vec![0u8; 256 * 1024];
  loop {
    let n = f.read(&mut buf).map_err(|e| e.to_string())?;
    if n == 0 {
      break;
    }
    zip.write_all(&buf[..n]).map_err(|e| e.to_string())?;
  }
  Ok(())
}

/// 打包单个文件路径：已打包过的同一源文件直接复用包内相对路径
fn pack_one_path(
  zip: &mut ZipWriter<File>,
  packed_map: &mut HashMap<String, String>,
  counter: &mut u32,
  missing: &mut u32,
  raw_path: &str,
) -> Result<Option<String>, String> {
  let p = raw_path.trim();
  if p.is_empty() {
    return Ok(None);
  }
  if let Some(rel) = packed_map.get(p) {
    return Ok(Some(rel.clone()));
  }
  let src = Path::new(p);
  if !src.is_file() {
    *missing = missing.saturating_add(1);
    return Ok(None);
  }
  *counter = counter.saturating_add(1);
  let fname = src
    .file_name()
    .map(|n| n.to_string_lossy().into_owned())
    .unwrap_or_else(|| format!("file_{}.bin", *counter));
  let rel = format!("media/{:04}_{}", *counter, sanitize_file_name(&fname));
  zip_write_file(zip, &rel, src)?;
  packed_map.insert(p.to_string(), rel.clone());
  Ok(Some(rel))
}

fn rewrite_field_for_export(
  obj: &mut serde_json::Map<String, Value>,
  key: &str,
  zip: &mut ZipWriter<File>,
  packed_map: &mut HashMap<String, String>,
  counter: &mut u32,
  missing: &mut u32,
) -> Result<(), String> {
  let Some(raw) = obj.get(key).and_then(|v| v.as_str()).map(|s| s.to_string()) else {
    return Ok(());
  };
  if let Some(rel) = pack_one_path(zip, packed_map, counter, missing, &raw)? {
    obj.insert(key.to_string(), Value::String(rel));
  }
  Ok(())
}

#[tauri::command]
pub async fn show_pack_export(
  approved: State<'_, ApprovedSavePaths>,
  dest: String,
  event: Value,
) -> Result<String, String> {
  approved.check(&dest)?;
  tauri::async_runtime::spawn_blocking(move || export_blocking(&dest, event))
    .await
    .map_err(|e| e.to_string())?
}

fn export_blocking(dest: &str, mut event: Value) -> Result<String, String> {
  let dest_path = PathBuf::from(dest);
  if let Some(parent) = dest_path.parent() {
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
  }
  let tmp = dest_path.with_extension("spshow.partial");
  let _ = fs::remove_file(&tmp);

  let write_res = (|| -> Result<(u32, u32), String> {
    let file = File::create(&tmp).map_err(|e| format!("无法创建打包文件: {e}"))?;
    let mut zip = ZipWriter::new(file);
    let mut packed_map: HashMap<String, String> = HashMap::new();
    let mut counter = 0u32;
    let mut missing = 0u32;

    if let Some(ev_obj) = event.as_object_mut() {
      if let Some(lobby) = ev_obj.get_mut("lobby").and_then(|v| v.as_object_mut()) {
        rewrite_field_for_export(
          lobby,
          "bgImage",
          &mut zip,
          &mut packed_map,
          &mut counter,
          &mut missing,
        )?;
      }
      if let Some(items) = ev_obj.get_mut("items").and_then(|v| v.as_array_mut()) {
        for it in items.iter_mut() {
          if let Some(obj) = it.as_object_mut() {
            rewrite_field_for_export(obj, "path", &mut zip, &mut packed_map, &mut counter, &mut missing)?;
            rewrite_field_for_export(obj, "bgImage", &mut zip, &mut packed_map, &mut counter, &mut missing)?;
            if let Some(bg) = obj.get_mut("bg").and_then(|v| v.as_object_mut()) {
              rewrite_field_for_export(bg, "image", &mut zip, &mut packed_map, &mut counter, &mut missing)?;
              rewrite_field_for_export(bg, "video", &mut zip, &mut packed_map, &mut counter, &mut missing)?;
            }
          }
        }
      }
    }

    let manifest = json!({
      "format": FORMAT,
      "version": VERSION,
      "exportedAt": unix_now(),
      "event": event,
      "stats": { "files": counter, "missing": missing },
    });
    let manifest_s = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip
      .start_file("show.json", opts)
      .map_err(|e| format!("写入 show.json 失败: {e}"))?;
    zip
      .write_all(manifest_s.as_bytes())
      .map_err(|e| format!("写入 show.json 失败: {e}"))?;
    zip.finish().map_err(|e| format!("完成打包失败: {e}"))?;
    Ok((counter, missing))
  })();

  let (files, missing) = match write_res {
    Ok(v) => v,
    Err(e) => {
      let _ = fs::remove_file(&tmp);
      return Err(e);
    }
  };

  let _ = fs::remove_file(&dest_path);
  if let Err(_rename_err) = fs::rename(&tmp, &dest_path) {
    // 跨盘符或 Windows 文件短暂占用时回退 copy + remove
    fs::copy(&tmp, &dest_path).map_err(|e| {
      let _ = fs::remove_file(&tmp);
      format!("保存失败: {e}")
    })?;
    let _ = fs::remove_file(&tmp);
  }
  Ok(if missing > 0 {
    format!("已打包 {files} 个素材（{missing} 个源文件缺失）")
  } else {
    format!("已打包 {files} 个素材文件")
  })
}

fn is_safe_media_rel(rel: &str) -> bool {
  if !rel.starts_with("media/") {
    return false;
  }
  !Path::new(rel).components().any(|c| {
    matches!(
      c,
      std::path::Component::ParentDir
        | std::path::Component::RootDir
        | std::path::Component::Prefix(_)
    )
  })
}

fn rewrite_field_for_import(
  obj: &mut serde_json::Map<String, Value>,
  key: &str,
  root: &Path,
  imported: &mut u32,
  missing: &mut u32,
) {
  let Some(raw) = obj.get(key).and_then(|v| v.as_str()).map(|s| s.to_string()) else {
    return;
  };
  let rel = raw.replace('\\', "/");
  if !rel.starts_with("media/") {
    return;
  }
  if !is_safe_media_rel(&rel) {
    *missing = missing.saturating_add(1);
    return;
  }
  let target = root.join(&rel);
  if target.is_file() {
    obj.insert(key.to_string(), Value::String(target.to_string_lossy().into_owned()));
    *imported = imported.saturating_add(1);
  } else {
    *missing = missing.saturating_add(1);
  }
}

#[tauri::command]
pub async fn show_pack_import(app: AppHandle, path: String) -> Result<ShowPackImportResult, String> {
  tauri::async_runtime::spawn_blocking(move || import_blocking(&app, &path))
    .await
    .map_err(|e| e.to_string())?
}

fn import_blocking(app: &AppHandle, path: &str) -> Result<ShowPackImportResult, String> {
  const MAX_MANIFEST_BYTES: u64 = 32 * 1024 * 1024;
  const MAX_ENTRY_BYTES: u64 = 1024 * 1024 * 1024; // 单文件最大 1GB（高清视频）
  const MAX_TOTAL_BYTES: u64 = 8 * 1024 * 1024 * 1024;

  let p = Path::new(path);
  let ext_ok = p
    .extension()
    .is_some_and(|e| e.eq_ignore_ascii_case("spshow") || e.eq_ignore_ascii_case("zip"));
  if !ext_ok {
    return Err("请选择 .spshow 演出打包文件".into());
  }

  let file = File::open(p).map_err(|e| format!("打不开文件: {e}"))?;
  let mut zip = ZipArchive::new(file).map_err(|_| "不是有效的 .spshow 打包文件".to_string())?;

  let mut manifest_s = String::new();
  {
    let entry = zip
      .by_name("show.json")
      .map_err(|_| "打包内缺少 show.json".to_string())?;
    if entry.size() > MAX_MANIFEST_BYTES {
      return Err("show.json 过大".into());
    }
    entry
      .take(MAX_MANIFEST_BYTES + 1)
      .read_to_string(&mut manifest_s)
      .map_err(|e| format!("读取 show.json 失败: {e}"))?;
    if manifest_s.len() as u64 > MAX_MANIFEST_BYTES {
      return Err("show.json 过大".into());
    }
  }
  let manifest: Value =
    serde_json::from_str(&manifest_s).map_err(|e| format!("show.json 无效: {e}"))?;
  if manifest.get("format").and_then(|x| x.as_str()) != Some(FORMAT) {
    return Err("不是毅步到位导出的 .spshow 整场包".into());
  }
  let mut event = manifest
    .get("event")
    .cloned()
    .ok_or_else(|| "打包内缺少演出数据".to_string())?;

  let pack_id = format!("pack-{}", unix_now());
  let root = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?
    .join("show-packs")
    .join(&pack_id);
  fs::create_dir_all(root.join("media")).map_err(|e| e.to_string())?;

  let mut total_extracted = 0u64;
  for i in 0..zip.len() {
    let entry = zip.by_index(i).map_err(|e| e.to_string())?;
    if entry.is_dir() {
      continue;
    }
    let Some(rel) = entry.enclosed_name().map(|x| x.to_path_buf()) else {
      continue;
    };
    let rel_s = rel.to_string_lossy().replace('\\', "/");
    if !rel_s.starts_with("media/") {
      continue;
    }
    if entry.size() > MAX_ENTRY_BYTES {
      return Err(format!("单个素材超过 1GB 限制：{rel_s}"));
    }
    let out = root.join(&rel);
    if let Some(parent) = out.parent() {
      fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut w = File::create(&out).map_err(|e| format!("写入素材失败: {e}"))?;
    let mut limited = entry.take(MAX_ENTRY_BYTES + 1);
    let copied = std::io::copy(&mut limited, &mut w).map_err(|e| format!("解压素材失败: {e}"))?;
    if copied > MAX_ENTRY_BYTES {
      let _ = fs::remove_file(&out);
      return Err(format!("素材解压超限：{rel_s}"));
    }
    total_extracted = total_extracted.saturating_add(copied);
    if total_extracted > MAX_TOTAL_BYTES {
      return Err("整场包解压总大小超过 8GB 限制".into());
    }
  }

  let mut imported_files = 0u32;
  let mut missing_files = 0u32;
  if let Some(ev_obj) = event.as_object_mut() {
    if let Some(lobby) = ev_obj.get_mut("lobby").and_then(|v| v.as_object_mut()) {
      rewrite_field_for_import(lobby, "bgImage", &root, &mut imported_files, &mut missing_files);
    }
    if let Some(items) = ev_obj.get_mut("items").and_then(|v| v.as_array_mut()) {
      for it in items.iter_mut() {
        if let Some(obj) = it.as_object_mut() {
          rewrite_field_for_import(obj, "path", &root, &mut imported_files, &mut missing_files);
          rewrite_field_for_import(obj, "bgImage", &root, &mut imported_files, &mut missing_files);
          if let Some(bg) = obj.get_mut("bg").and_then(|v| v.as_object_mut()) {
            rewrite_field_for_import(bg, "image", &root, &mut imported_files, &mut missing_files);
            rewrite_field_for_import(bg, "video", &root, &mut imported_files, &mut missing_files);
          }
        }
      }
    }
  }

  Ok(ShowPackImportResult {
    event,
    imported_files,
    missing_files,
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn sanitizes_pack_filenames_and_checks_compression() {
    assert_eq!(sanitize_file_name("a/b:c*d?.mp4"), "a_b_c_d_.mp4");
    assert_eq!(sanitize_file_name("   ...  "), "media.bin");
    let long = format!("{}.pptx", "敬拜诗歌".repeat(20));
    let safe = sanitize_file_name(&long);
    assert!(safe.ends_with(".pptx"));
    assert!(safe.chars().count() <= 56);
    assert!(already_compressed("video.MP4"));
    assert!(already_compressed("slides.pdf"));
    assert!(!already_compressed("audio.wav"));
    assert!(!already_compressed("notes.txt"));
  }

  #[test]
  fn rewrite_field_blocks_path_traversal_and_resolves_media() {
    let dir = std::env::temp_dir().join(format!("sp-showpack-test-{}", unix_now()));
    let media_dir = dir.join("media");
    fs::create_dir_all(&media_dir).unwrap();
    let sample = media_dir.join("0001_song.mp3");
    fs::write(&sample, b"ok").unwrap();
    let outside = dir.join("secret.txt");
    fs::write(&outside, b"secret").unwrap();

    let mut obj = serde_json::Map::new();
    obj.insert("path".into(), Value::String("media/0001_song.mp3".into()));
    obj.insert("evil".into(), Value::String("media/../secret.txt".into()));
    obj.insert("gone".into(), Value::String("media/missing.mp3".into()));
    obj.insert("other".into(), Value::String("D:/local/keep.mp3".into()));

    let mut imported = 0;
    let mut missing = 0;
    rewrite_field_for_import(&mut obj, "path", &dir, &mut imported, &mut missing);
    rewrite_field_for_import(&mut obj, "evil", &dir, &mut imported, &mut missing);
    rewrite_field_for_import(&mut obj, "gone", &dir, &mut imported, &mut missing);
    rewrite_field_for_import(&mut obj, "other", &dir, &mut imported, &mut missing);

    assert_eq!(imported, 1);
    assert_eq!(missing, 2);
    assert_eq!(Path::new(obj["path"].as_str().unwrap()), sample.as_path());
    assert_eq!(obj["evil"].as_str().unwrap(), "media/../secret.txt");
    assert_eq!(obj["other"].as_str().unwrap(), "D:/local/keep.mp3");

    let _ = fs::remove_dir_all(&dir);
  }
}
