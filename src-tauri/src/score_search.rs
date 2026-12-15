//! 搜歌谱（第三方 hymnal API）→ 拉歌谱图 → 视觉 AI 抽歌词（ChatGPT），本地 OCR 降级。
//! 版本（诗本）不同，同一歌名可能有多份歌谱；由前端选中后再生成歌词。

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::llm;
use crate::ocr;

const SEARCH_URL: &str = "https://hzjh.hangzhouchurch.com/api/npc/paryRoom/searchSong";
const UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreHit {
  pub title: String,
  pub img: String,
  pub hymnal: String,
  /// 上游接口自带的现成歌词（部分条目有，前端可一键套用或作参考）
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub word: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreLyrics {
  pub title: String,
  pub hymnal: String,
  /// 作词（首页用）
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub lyricist: Option<String>,
  /// 原唱（首页用）
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub singer: Option<String>,
  pub text: String,
  pub raw_lines: Vec<String>,
  pub img: String,
  /// 原谱 data URL，弹窗里对照编辑用（不依赖外链）
  pub image_data_url: String,
  /// ai | ocr
  pub source: String,
  /// 本地缓存的原谱路径（media/scores/…）
  pub score_path: Option<String>,
  /// 预留：谱随歌词/PPT 切换的 cue 列表（本阶段空）
  pub cues: Vec<serde_json::Value>,
  /// AI 失败降级 OCR 时的说明
  pub warning: Option<String>,
}

fn prepend_cover_page(title: &str, lyricist: &str, singer: &str, body: &str) -> String {
  let t = body.trim();
  let already = t.lines().next().map(|l| {
    let s = l.trim();
    s.eq_ignore_ascii_case("[封面]")
      || s.eq_ignore_ascii_case("[首页]")
      || s.eq_ignore_ascii_case("[Title]")
      || s.eq_ignore_ascii_case("[Cover]")
      || s.eq_ignore_ascii_case("[T]")
  }).unwrap_or(false);
  if already {
    return t.to_string();
  }
  let mut lines = vec!["[封面]".to_string()];
  let name = title.trim();
  lines.push(if name.is_empty() { "未命名".into() } else { name.into() });
  let ly = lyricist.trim();
  let sg = singer.trim();
  if !ly.is_empty() {
    lines.push(format!("作词：{ly}"));
  }
  if !sg.is_empty() {
    lines.push(format!("原唱：{sg}"));
  }
  let cover = lines.join("\n");
  if t.is_empty() {
    cover
  } else {
    format!("{cover}\n\n{t}")
  }
}

#[derive(Deserialize)]
struct ApiResp {
  code: i64,
  msg: Option<String>,
  data: Option<Vec<ApiItem>>,
}

#[derive(Deserialize)]
struct ApiItem {
  title: Option<String>,
  img: Option<String>,
  #[serde(default)]
  auth: Option<String>,
  #[serde(default)]
  word: Option<String>,
}

fn http_client(timeout_secs: u64) -> Result<reqwest::blocking::Client, String> {
  reqwest::blocking::Client::builder()
    .timeout(Duration::from_secs(timeout_secs))
    .connect_timeout(Duration::from_secs(15))
    .user_agent(UA)
    .build()
    .map_err(|e| e.to_string())
}

fn normalize_key(keyword: &str) -> String {
  keyword
    .trim()
    .replace(['《', '》'], "")
    .chars()
    .filter(|c| !c.is_control())
    .collect::<String>()
    .trim()
    .to_string()
}

/// 搜索带歌谱图的诗歌（按诗本版本返回多条）
#[tauri::command]
pub async fn search_song_scores(keyword: String) -> Result<Vec<ScoreHit>, String> {
  let key = normalize_key(&keyword);
  if key.is_empty() {
    return Ok(vec![]);
  }
  tauri::async_runtime::spawn_blocking(move || search_song_scores_sync(&key))
    .await
    .map_err(|e| e.to_string())?
}

fn clean_match_str(s: &str) -> String {
  s.chars()
    .filter(|c| !c.is_whitespace() && !"《》「」『』（）()【】[]·•-—_,.，。！？!?".contains(*c))
    .flat_map(|c| c.to_lowercase())
    .collect()
}

fn score_hit_rank(key_norm: &str, h: &ScoreHit) -> i32 {
  let title_norm = clean_match_str(&h.title);
  let mut score = 0i32;
  if !key_norm.is_empty() && !title_norm.is_empty() {
    if title_norm == key_norm {
      score += 120;
    } else if title_norm.starts_with(key_norm) {
      score += 75;
    } else if title_norm.contains(key_norm) {
      score += 40;
    }
    let extra = title_norm.chars().count().saturating_sub(key_norm.chars().count()) as i32;
    score -= extra.min(24);
  }
  if !h.hymnal.is_empty() {
    score += 8;
  }
  if h.word.as_deref().map(|w| w.trim().chars().count() >= 12).unwrap_or(false) {
    score += 14;
  }
  score
}

fn search_song_scores_sync(key: &str) -> Result<Vec<ScoreHit>, String> {
  if let Ok(local) = crate::score_library::search_local(key) {
    if !local.is_empty() {
      return Ok(local);
    }
  }
  let client = http_client(30)?;
  let url = format!("{SEARCH_URL}?key={}", urlencoding_encode(key));
  let body = serde_json::json!({ "key": key });
  let res = client
    .post(&url)
    .header("Content-Type", "application/json")
    .header("Accept", "application/json, text/plain, */*")
    .header("Origin", "https://live.meilizhou.live")
    .header("Referer", "https://live.meilizhou.live/")
    .json(&body)
    .send()
    .map_err(|e| format!("搜歌谱失败：{e}"))?;
  if !res.status().is_success() {
    return Err(format!("搜歌谱 HTTP {}", res.status()));
  }
  let json: ApiResp = res
    .json()
    .map_err(|e| format!("搜歌谱解析失败：{e}"))?;
  if json.code != 200 {
    return Err(json.msg.unwrap_or_else(|| format!("upstream error {}", json.code)));
  }
  let mut out = Vec::new();
  let mut seen = std::collections::HashSet::new();
  for item in json.data.unwrap_or_default() {
    let img = item.img.unwrap_or_default().trim().to_string();
    if img.is_empty() {
      continue;
    }
    if !seen.insert(img.clone()) {
      continue;
    }
    let word = item.word.map(|w| w.trim().to_string()).filter(|w| !w.is_empty());
    out.push(ScoreHit {
      title: item.title.unwrap_or_default().trim().to_string(),
      img,
      hymnal: item.auth.unwrap_or_default().trim().to_string(),
      word,
    });
  }
  let key_norm = clean_match_str(key);
  out.sort_by(|a, b| score_hit_rank(&key_norm, b).cmp(&score_hit_rank(&key_norm, a)));
  Ok(out)
}

/// 极简 URL 查询编码（中文歌名）
fn urlencoding_encode(s: &str) -> String {
  let mut out = String::with_capacity(s.len() * 3);
  for b in s.as_bytes() {
    match *b {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
      _ => out.push_str(&format!("%{b:02X}")),
    }
  }
  out
}

/// 下载或读取歌谱原图并转为 PNG Base64，供前端直接写入系统剪贴板（微信/Word/PPT Ctrl+V 粘贴）
#[tauri::command]
pub async fn score_fetch_png_base64(img: String) -> Result<String, String> {
  let img = img.trim().to_string();
  if img.is_empty() {
    return Err("缺少歌谱图地址".into());
  }
  tauri::async_runtime::spawn_blocking(move || {
    use base64::Engine as _;
    let bytes = download_image(&img)?;
    // 若本身就是 PNG 直接编码，否则解码重编码为标准 PNG（剪贴板 ClipboardItem 仅标准支持 image/png）
    let png_bytes = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
      bytes
    } else {
      let decoded = image::load_from_memory(&bytes)
        .map_err(|e| format!("歌谱图片解码失败：{e}"))?;
      let mut out = std::io::Cursor::new(Vec::new());
      decoded
        .write_to(&mut out, image::ImageFormat::Png)
        .map_err(|e| format!("转换 PNG 失败：{e}"))?;
      out.into_inner()
    };
    Ok(base64::engine::general_purpose::STANDARD.encode(&png_bytes))
  })
  .await
  .map_err(|e| e.to_string())?
}

/// 将歌谱原图另存到用户选择的路径（需经保存对话框授权）
#[tauri::command]
pub async fn score_save_image(
  approved: tauri::State<'_, crate::fileio::ApprovedSavePaths>,
  img: String,
  dest_path: String,
) -> Result<String, String> {
  approved.check(&dest_path)?;
  let img = img.trim().to_string();
  if img.is_empty() {
    return Err("缺少歌谱图地址".into());
  }
  tauri::async_runtime::spawn_blocking(move || {
    let bytes = download_image(&img)?;
    let p = std::path::PathBuf::from(&dest_path);
    if let Some(parent) = p.parent() {
      std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    std::fs::write(&p, &bytes).map_err(|e| format!("保存歌谱图片失败：{e}"))?;
    Ok(p.to_string_lossy().into_owned())
  })
  .await
  .map_err(|e| e.to_string())?
}

/// 选中某张歌谱图 → 下载 → 本地 OCR 清洗（降级路径）
#[tauri::command]
pub async fn score_image_to_lyrics(
  app: AppHandle,
  img: String,
  title: Option<String>,
  hymnal: Option<String>,
) -> Result<ScoreLyrics, String> {
  let img = img.trim().to_string();
  if img.is_empty() {
    return Err("缺少歌谱图地址".into());
  }
  let title = title.unwrap_or_default();
  let hymnal = hymnal.unwrap_or_default();
  tauri::async_runtime::spawn_blocking(move || {
    score_image_to_lyrics_ocr_sync(&app, &img, &title, &hymnal)
  })
  .await
  .map_err(|e| e.to_string())?
}

/// 主路径：下载原谱 → ChatGPT 视觉识词；失败再降级本地 OCR
#[tauri::command]
pub async fn score_image_to_lyrics_ai(
  app: AppHandle,
  img: String,
  title: Option<String>,
  hymnal: Option<String>,
) -> Result<ScoreLyrics, String> {
  let img = img.trim().to_string();
  if img.is_empty() {
    return Err("缺少歌谱图地址".into());
  }
  let title = title.unwrap_or_default();
  let hymnal = hymnal.unwrap_or_default();
  tauri::async_runtime::spawn_blocking(move || {
    score_image_to_lyrics_ai_sync(&app, &img, &title, &hymnal)
  })
  .await
  .map_err(|e| e.to_string())?
}

fn score_image_to_lyrics_ai_sync(
  app: &AppHandle,
  img: &str,
  title: &str,
  hymnal: &str,
) -> Result<ScoreLyrics, String> {
  let bytes = download_image(img)?;
  let score_path = cache_score_image(app, &bytes, title, hymnal).ok();
  let vision_bytes = shrink_for_vision(&bytes).unwrap_or_else(|_| bytes.clone());
  let image_data_url = bytes_to_data_url(&vision_bytes);
  // 对照预览仍用原图（更清晰）
  let preview_data_url = bytes_to_data_url(&bytes);

  match llm::extract_score_lyrics_vision(app, &image_data_url, title, hymnal) {
    Ok(vision) => {
      let final_title = vision
        .title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| title.trim().to_string());
      let final_hymnal = vision
        .artist
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| hymnal.trim().to_string());
      let lyricist = vision
        .lyricist
        .filter(|t| !t.trim().is_empty());
      let singer = vision
        .singer
        .filter(|t| !t.trim().is_empty());
      // 简谱投屏暂未开放：跳过第二遍「抄简谱」，识谱大约快一倍
      Ok(ScoreLyrics {
        title: final_title,
        hymnal: final_hymnal,
        lyricist,
        singer,
        text: vision.text,
        raw_lines: vec![],
        img: img.to_string(),
        image_data_url: preview_data_url,
        source: "ai".into(),
        score_path,
        cues: vec![],
        warning: None,
      })
    }
    Err(ai_err) => match score_image_to_lyrics_ocr_from_bytes(app, &bytes, img, title, hymnal) {
      Ok(mut ocr) => {
        ocr.score_path = score_path.or(ocr.score_path);
        if ocr.image_data_url.is_empty() {
          ocr.image_data_url = preview_data_url;
        }
        // OCR 降级也尽量套上 [主歌]，方便投屏分页
        if !ocr.text.contains('[') && !ocr.text.trim().is_empty() {
          ocr.text = format!("[V]\n{}", ocr.text.trim());
        }
        ocr.text = prepend_cover_page(title, "", "", &ocr.text);
        ocr.warning = Some(format!("AI 识谱未成功（{ai_err}），已用本地 OCR 草稿，请仔细对照"));
        Ok(ocr)
      }
      Err(ocr_err) => Err(format!("AI 识谱失败：{ai_err}；本地 OCR 也失败：{ocr_err}")),
    },
  }
}

fn score_image_to_lyrics_ocr_sync(
  app: &AppHandle,
  img: &str,
  title: &str,
  hymnal: &str,
) -> Result<ScoreLyrics, String> {
  let bytes = download_image(img)?;
  score_image_to_lyrics_ocr_from_bytes(app, &bytes, img, title, hymnal)
}

fn score_image_to_lyrics_ocr_from_bytes(
  app: &AppHandle,
  bytes: &[u8],
  img: &str,
  title: &str,
  hymnal: &str,
) -> Result<ScoreLyrics, String> {
  let score_path = cache_score_image(app, bytes, title, hymnal).ok();
  let image_data_url = bytes_to_data_url(bytes);

  let ocr_bytes = upscale_for_ocr(bytes).unwrap_or_else(|_| bytes.to_vec());

  #[cfg(windows)]
  let raw_lines = {
    match ocr::ocr_words_for_score(&ocr_bytes) {
      Ok(words) if !words.is_empty() => lyric_rows_from_words(&words),
      _ => ocr_lines_blocking(&ocr_bytes).unwrap_or_default(),
    }
  };
  #[cfg(not(windows))]
  let raw_lines: Vec<String> = {
    let _ = ocr_bytes;
    return Err("当前平台暂不支持歌谱 OCR".into());
  };

  let mut text = clean_score_ocr_lines(&raw_lines, title);
  if !text.contains('[') && !text.trim().is_empty() {
    text = format!("[V]\n{}", text.trim());
  }
  text = prepend_cover_page(title, "", "", &text);
  Ok(ScoreLyrics {
    title: title.trim().to_string(),
    hymnal: hymnal.trim().to_string(),
    lyricist: None,
    singer: None,
    text,
    raw_lines,
    img: img.to_string(),
    image_data_url,
    source: "ocr".into(),
    score_path,
    cues: vec![],
    warning: None,
  })
}

/// 缓存原谱到应用库 media/scores/
fn cache_score_image(
  app: &AppHandle,
  bytes: &[u8],
  title: &str,
  hymnal: &str,
) -> Result<String, String> {
  use sha2::{Digest, Sha256};
  use std::fs;
  use std::path::PathBuf;

  let mut hasher = Sha256::new();
  hasher.update(bytes);
  let key = format!("{:x}", hasher.finalize());
  let short = &key[..16];

  let ext = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
    "png"
  } else if bytes.len() > 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
    "jpg"
  } else {
    "img"
  };

  let label = {
    let raw = format!(
      "{}_{}",
      title.trim().chars().take(24).collect::<String>(),
      hymnal.trim().chars().take(16).collect::<String>()
    );
    let safe: String = raw
      .chars()
      .map(|c| match c {
        '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
        c if c.is_control() || c.is_whitespace() => '_',
        c => c,
      })
      .collect();
    if safe.trim_matches('_').is_empty() {
      "score".into()
    } else {
      safe
    }
  };

  let dir: PathBuf = app
    .path()
    .app_data_dir()
    .map_err(|e| e.to_string())?
    .join("media")
    .join("scores");
  fs::create_dir_all(&dir).map_err(|e| format!("创建歌谱缓存目录失败：{e}"))?;
  let dest = dir.join(format!("{short}_{label}.{ext}"));
  if !dest.is_file() {
    fs::write(&dest, bytes).map_err(|e| format!("写入歌谱缓存失败：{e}"))?;
  }
  Ok(dest.to_string_lossy().into_owned())
}

/// 视觉请求：长边压到 ≤2048，转 JPEG 控制体积
fn shrink_for_vision(bytes: &[u8]) -> Result<Vec<u8>, String> {
  use image::imageops::FilterType;
  use std::io::Cursor;

  let img = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
  let (w, h) = (img.width(), img.height());
  let long = w.max(h);
  let resized = if long > 2048 {
    let scale = 2048.0 / long as f32;
    let nw = ((w as f32) * scale).round().max(1.0) as u32;
    let nh = ((h as f32) * scale).round().max(1.0) as u32;
    img.resize_exact(nw, nh, FilterType::Triangle)
  } else {
    img
  };
  let mut out = Cursor::new(Vec::new());
  resized
    .write_to(&mut out, image::ImageFormat::Jpeg)
    .map_err(|e| e.to_string())?;
  Ok(out.into_inner())
}

fn bytes_to_data_url(bytes: &[u8]) -> String {
  use base64::Engine as _;
  let mime = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
    "image/png"
  } else if bytes.len() > 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
    "image/jpeg"
  } else if bytes.starts_with(b"GIF") {
    "image/gif"
  } else if bytes.starts_with(b"RIFF") {
    "image/webp"
  } else {
    "image/jpeg"
  };
  format!(
    "data:{mime};base64,{}",
    base64::engine::general_purpose::STANDARD.encode(bytes)
  )
}

/// 长边不足 1600 时放大到约 2×，提高 Windows OCR 对小字的命中
fn upscale_for_ocr(bytes: &[u8]) -> Result<Vec<u8>, String> {
  use image::imageops::FilterType;
  use std::io::Cursor;

  let img = image::load_from_memory(bytes).map_err(|e| e.to_string())?;
  let (w, h) = (img.width(), img.height());
  let long = w.max(h);
  if long >= 1600 {
    return Ok(bytes.to_vec());
  }
  let scale = (1600.0 / long as f32).clamp(1.25, 2.5);
  let nw = ((w as f32) * scale).round().max(1.0) as u32;
  let nh = ((h as f32) * scale).round().max(1.0) as u32;
  let resized = img.resize_exact(nw, nh, FilterType::CatmullRom);
  let mut out = Cursor::new(Vec::new());
  resized
    .write_to(&mut out, image::ImageFormat::Png)
    .map_err(|e| e.to_string())?;
  Ok(out.into_inner())
}

/// 按字框 Y 聚类成行，丢掉简谱数字行，只保留歌词字（从左到右）
fn lyric_rows_from_words(words: &[ocr::OcrWordBox]) -> Vec<String> {
  if words.is_empty() {
    return vec![];
  }
  let mut sorted = words.to_vec();
  sorted.sort_by(|a, b| {
    a.y
      .partial_cmp(&b.y)
      .unwrap_or(std::cmp::Ordering::Equal)
      .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
  });

  let heights: Vec<f64> = sorted.iter().map(|w| w.h.max(1.0)).collect();
  let mut hs = heights.clone();
  hs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let med_h = hs[hs.len() / 2].max(8.0);
  let y_tol = med_h * 0.65;

  let mut rows: Vec<Vec<ocr::OcrWordBox>> = Vec::new();
  for w in sorted {
    if let Some(last) = rows.last_mut() {
      let row_y = last.iter().map(|x| x.y).sum::<f64>() / last.len() as f64;
      if (w.y - row_y).abs() <= y_tol {
        last.push(w);
        continue;
      }
    }
    rows.push(vec![w]);
  }

  let mut out = Vec::new();
  for mut row in rows {
    row.sort_by(|a, b| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal));
    let joined: String = row.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
    // 整行几乎是简谱 → 丢
    if is_mostly_music_line(&joined) {
      continue;
    }
    // 只抽汉字与歌词标点，按 x 序拼（去掉夹在中间的音高数字）
    let mut line = String::new();
    for w in &row {
      let t = w.text.trim();
      if t.is_empty() || is_music_token(t) {
        continue;
      }
      let keep: String = t
        .chars()
        .filter(|c| is_cjk(*c) || is_lyric_punct(*c))
        .collect();
      if keep.is_empty() {
        continue;
      }
      line.push_str(&keep);
    }
    let line = line.replace('袍', "祂");
    let line = strip_rhythm_yi(&line);
    if cjk_count(&line) >= 1 {
      out.push(line);
    }
  }
  out
}

fn download_image(url: &str) -> Result<Vec<u8>, String> {
  let u = url.trim();
  if u.is_empty() {
    return Err("缺少歌谱图地址".into());
  }
  // 本地原谱：再编辑时用 media/scores 路径，不必再下外网
  if let Some(path) = local_score_path(u) {
    let bytes = std::fs::read(&path).map_err(|e| format!("读取本地原谱失败：{e}"))?;
    if bytes.len() < 64 {
      return Err("本地原谱太小或已损坏".into());
    }
    if bytes.len() > 12 * 1024 * 1024 {
      return Err("本地原谱过大".into());
    }
    return Ok(bytes);
  }
  let lower = u.to_ascii_lowercase();
  if !(lower.starts_with("http://") || lower.starts_with("https://")) {
    return Err("仅支持 http/https 歌谱地址".into());
  }
  // 防止 SSRF 访问本机/回环服务
  if let Ok(parsed) = reqwest::Url::parse(u) {
    if let Some(host) = parsed.host_str() {
      let h = host.to_ascii_lowercase();
      if h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "0.0.0.0" || h.starts_with("169.254.") {
        return Err("不允许从本机地址下载歌谱".into());
      }
    }
  }
  let client = http_client(45)?;
  // 歌谱 CDN 路径含中文，reqwest 对非 ASCII URL 需先编码
  let encoded = encode_url_path(u)?;
  let res = client
    .get(&encoded)
    .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8")
    .header("Referer", "https://live.meilizhou.live/")
    .send()
    .map_err(|e| format!("下载歌谱失败：{e}"))?;
  if !res.status().is_success() {
    return Err(format!("下载歌谱 HTTP {}", res.status()));
  }
  if res.content_length().is_some_and(|n| n > 12 * 1024 * 1024) {
    return Err("歌谱图过大".into());
  }
  let bytes = res
    .bytes()
    .map_err(|e| format!("读取歌谱图失败：{e}"))?;
  if bytes.len() < 64 {
    return Err("歌谱图太小，可能下载失败".into());
  }
  if bytes.len() > 12 * 1024 * 1024 {
    return Err("歌谱图过大".into());
  }
  Ok(bytes.to_vec())
}

fn local_score_path(s: &str) -> Option<std::path::PathBuf> {
  use std::path::PathBuf;
  let t = s.trim();
  if t.starts_with("data:") || t.contains("://") {
    // file:///C:/...
    if let Some(rest) = t.strip_prefix("file:///") {
      let p = PathBuf::from(rest.replace('/', "\\"));
      return p.is_file().then_some(p);
    }
    if let Some(rest) = t.strip_prefix("file://") {
      let p = PathBuf::from(rest);
      return p.is_file().then_some(p);
    }
    return None;
  }
  let p = PathBuf::from(t);
  p.is_file().then_some(p)
}

fn encode_url_path(url: &str) -> Result<String, String> {
  // 已是百分号编码则原样；否则对 path/query 中非 ASCII 编码
  if !url.chars().any(|c| c > '\u{7f}') {
    return Ok(url.to_string());
  }
  let Some((scheme_sep, rest)) = url.split_once("://") else {
    return Ok(urlencoding_encode(url));
  };
  let (host_path, query) = match rest.split_once('?') {
    Some((p, q)) => (p, Some(q)),
    None => (rest, None),
  };
  let mut parts = host_path.splitn(2, '/');
  let host = parts.next().unwrap_or("");
  let path = parts.next().unwrap_or("");
  let mut out = format!("{scheme_sep}://{host}");
  if !path.is_empty() || host_path.contains('/') {
    out.push('/');
    for (i, seg) in path.split('/').enumerate() {
      if i > 0 {
        out.push('/');
      }
      out.push_str(&urlencoding_encode(seg));
    }
  }
  if let Some(q) = query {
    out.push('?');
    out.push_str(q);
  }
  Ok(out)
}

#[cfg(windows)]
fn ocr_lines_blocking(bytes: &[u8]) -> Result<Vec<String>, String> {
  // 复用 ocr 模块的异步命令路径会绕一圈；这里直接 invoke 同逻辑
  // 通过临时调用公开的 blocking 入口：ocr_image_lines 是 async command。
  // 用 std::panic::catch 包一层，失败信息透出。
  ocr::ocr_lines_for_score(bytes)
}

#[cfg(not(windows))]
fn ocr_lines_blocking(_bytes: &[u8]) -> Result<Vec<String>, String> {
  Err("当前平台暂不支持歌谱 OCR".into())
}

// ---------- 歌谱 OCR → 歌词清洗 ----------

fn is_cjk(c: char) -> bool {
  ('\u{4e00}'..='\u{9fff}').contains(&c)
    || ('\u{3400}'..='\u{4dbf}').contains(&c)
    || ('\u{f900}'..='\u{faff}').contains(&c)
}

fn is_lyric_punct(c: char) -> bool {
  matches!(
    c,
    '，' | '。' | '！' | '？' | '；' | '：' | '、' | '…' | '—' | '–'
      | ',' | '.' | '!' | '?' | ';' | ':' | '"' | '\'' | '“' | '”' | '‘' | '’'
      | '（' | '）' | '(' | ')' | '《' | '》'
  )
}

fn is_music_token(tok: &str) -> bool {
  let t = tok.trim();
  if t.is_empty() {
    return true;
  }
  // 调号 / 拍号：I=D、1=C、3/4、4/4
  if matches_key_sig(t) {
    return true;
  }
  // 纯简谱数字与时值符号
  if t.chars().all(|c| {
    matches!(
      c,
      '0'..='9'
        | '·'
        | '•'
        | '･'
        | '.'
        | '-'
        | '—'
        | '–'
        | '_'
        | '/'
        | '='
        | '|'
        | '#'
        | 'b'
        | '♯'
        | '♭'
        | '′'
        | '\''
        | '″'
        | '"'
        | '('
        | ')'
        | '['
        | ']'
        | '（'
        | '）'
    ) || c.is_ascii_alphabetic()
  }) {
    return true;
  }
  false
}

fn matches_key_sig(t: &str) -> bool {
  let s: String = t.chars().filter(|c| !c.is_whitespace()).collect();
  let lower = s.to_ascii_lowercase();
  // 1=C / I=D / 3/4
  if lower.contains('=') && lower.chars().any(|c| c.is_ascii_alphabetic()) {
    return true;
  }
  if lower.contains('/') {
    let parts: Vec<&str> = lower.split('/').collect();
    if parts.len() == 2
      && parts[0].chars().all(|c| c.is_ascii_digit())
      && parts[1].chars().all(|c| c.is_ascii_digit())
    {
      return true;
    }
  }
  false
}

fn strip_music_keep_lyrics(line: &str) -> String {
  let mut out = String::new();
  // 按空白切；无空白则按字符扫，丢掉孤立简谱数字
  if line.chars().any(|c| c.is_whitespace()) {
    for tok in line.split_whitespace() {
      if is_music_token(tok) {
        continue;
      }
      // 混在 token 里的：过滤掉纯数字字符，保留汉字与标点
      let cleaned: String = tok
        .chars()
        .filter(|c| is_cjk(*c) || is_lyric_punct(*c) || *c == ' ')
        .collect();
      if cleaned.is_empty() {
        continue;
      }
      out.push_str(&cleaned);
    }
  } else {
    let mut buf = String::new();
    for c in line.chars() {
      if is_cjk(c) || is_lyric_punct(c) {
        buf.push(c);
      } else if matches!(c, '0'..='9' | '·' | '•' | '･' | '-' | '=' | '/' | '|' | '#' | 'b' | '♯' | '♭')
        || c.is_ascii_alphabetic()
      {
        // skip music
      } else if c.is_whitespace() {
        // skip
      }
    }
    out.push_str(&buf);
  }
  // 歌谱常见 祂→袍 误识；简谱时值横杠常被认成「一」
  let s = out.replace('袍', "祂");
  let s = strip_rhythm_yi(&s);
  collapse_spaces(&s)
}

/// 去掉简谱时值 OCR 成的孤立「一」（仅剥离两侧为空白/标点或行首孤立项，避免误删「一生/一切/唯一/合一/每一天」）
fn strip_rhythm_yi(s: &str) -> String {
  let chars: Vec<char> = s.chars().collect();
  let mut out = String::with_capacity(s.len());
  for (i, &c) in chars.iter().enumerate() {
    if c == '一' {
      let prev = i.checked_sub(1).and_then(|j| chars.get(j)).copied();
      let next = chars.get(i + 1).copied();
      let prev_sep = prev.map(|p| p.is_whitespace() || is_lyric_punct(p)).unwrap_or(true);
      let next_sep = next.map(|n| n.is_whitespace() || is_lyric_punct(n)).unwrap_or(true);
      if prev_sep && next_sep {
        continue;
      }
    }
    out.push(c);
  }
  out
}

fn collapse_spaces(s: &str) -> String {
  let mut out = String::with_capacity(s.len());
  let mut prev_space = false;
  for c in s.chars() {
    if c.is_whitespace() {
      if !prev_space && !out.is_empty() {
        // 汉字之间的空格直接丢掉（OCR 常把字拆开）
        let last = out.chars().last();
        if last.map(is_cjk).unwrap_or(false) {
          prev_space = false;
          continue;
        }
        out.push(' ');
      }
      prev_space = true;
    } else {
      out.push(c);
      prev_space = false;
    }
  }
  out.trim().to_string()
}

fn cjk_count(s: &str) -> usize {
  s.chars().filter(|c| is_cjk(*c)).count()
}

fn music_char_count(s: &str) -> usize {
  s.chars()
    .filter(|c| {
      matches!(
        c,
        '0'..='9' | '·' | '•' | '･' | '-' | '=' | '/' | '|' | '#' | '♯' | '♭'
      ) || c.is_ascii_alphabetic()
    })
    .count()
}

fn is_mostly_music_line(raw: &str) -> bool {
  let compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
  if compact.is_empty() {
    return true;
  }
  let cjk = cjk_count(&compact);
  let music = music_char_count(&compact);
  if cjk == 0 {
    return true;
  }
  // 调号行夹几个字
  if matches_key_sig(&compact) && cjk <= 2 {
    return true;
  }
  // 简谱行：数字为主
  music * 2 >= compact.chars().count() && cjk < 6
}

fn looks_like_title_line(line: &str, title: &str) -> bool {
  let t = title.trim();
  if t.is_empty() {
    return false;
  }
  let s: String = line.chars().filter(|c| !c.is_whitespace()).collect();
  if s == t {
    return true;
  }
  // 「96恩典」/ 「679.恩典」
  let stripped: String = s
    .chars()
    .filter(|c| is_cjk(*c) || is_lyric_punct(*c))
    .collect();
  stripped == t
    || (stripped.starts_with(t) && stripped.chars().count() <= t.chars().count() + 2)
}

fn ends_with_stop(s: &str) -> bool {
  s.chars()
    .last()
    .map(|c| matches!(c, '。' | '！' | '？' | '；' | '!' | '?' | ';'))
    .unwrap_or(false)
}

fn should_join_broken_line(cur: &str, next: &str) -> bool {
  if ends_with_stop(cur) || verse_start_hint(next) {
    return false;
  }
  // 「…；天」这种：最后一个句读之后只剩 ≤2 个汉字
  let after_punct = match cur.rfind(|c| {
    matches!(c, '，' | '。' | '！' | '？' | '；' | '、' | ',' | '!' | '?' | ';')
  }) {
    Some(i) => {
      let mut it = cur[i..].chars();
      let _ = it.next();
      it.collect::<String>()
    }
    None => cur.to_string(),
  };
  let tail_n = cjk_count(&after_punct);
  // 只粘「句读后残留 1～2 字」的断行（如「…；天」+「上充满…」）
  tail_n > 0 && tail_n <= 2 && cjk_count(next) >= 4
}

/// 简谱歌词常被 OCR 拆成单字/两三字碎片：相邻短行拼回，遇句读或够长再切
fn merge_short_lyric_frags(frags: Vec<String>) -> Vec<String> {
  let mut out: Vec<String> = Vec::new();
  let mut buf = String::new();
  let flush = |buf: &mut String, out: &mut Vec<String>| {
    let t = buf.trim().to_string();
    if cjk_count(&t) >= 2 {
      out.push(t);
    }
    buf.clear();
  };
  for frag in frags {
    let n = cjk_count(&frag);
    if buf.is_empty() {
      buf.push_str(&frag);
      if ends_with_stop(&buf) || n >= 10 {
        flush(&mut buf, &mut out);
      }
      continue;
    }
    let buf_n = cjk_count(&buf);
    // 两边都已是完整短句（≥4 字）→ 不拼，避免「奇妙声音」+「恩典…」粘成一行
    let both_phrase = buf_n >= 4 && n >= 4;
    // 真正的碎片链：任一侧很短才拼
    if !ends_with_stop(&buf) && !both_phrase && (n < 4 || buf_n < 4) {
      buf.push_str(&frag);
      if ends_with_stop(&buf) || cjk_count(&buf) >= 14 {
        flush(&mut buf, &mut out);
      }
      continue;
    }
    flush(&mut buf, &mut out);
    buf.push_str(&frag);
    if ends_with_stop(&buf) || n >= 10 {
      flush(&mut buf, &mut out);
    }
  }
  flush(&mut buf, &mut out);
  out
}

/// 把清洗后的歌词行整理成「空行分段」文本，方便 parseLyricSheet 认副歌
pub fn clean_score_ocr_lines(raw_lines: &[String], title: &str) -> String {
  let mut lyrics: Vec<String> = Vec::new();
  for raw in raw_lines {
    if is_mostly_music_line(raw) {
      continue;
    }
    let cleaned = strip_music_keep_lyrics(raw);
    if cleaned.is_empty() {
      continue;
    }
    if looks_like_title_line(&cleaned, title) {
      continue;
    }
    // 去掉行首诗歌编号「1.」「2、」
    let cleaned = strip_leading_verse_no(&cleaned);
    // 单字碎片先留下，后面 merge；完全非歌词丢掉
    if cleaned.is_empty() || cjk_count(&cleaned) < 1 {
      continue;
    }
    lyrics.push(cleaned);
  }

  // 单字噪声：后面紧跟较长歌词行时，多半是谱面误识（如「叫」），丢掉
  let mut filtered = Vec::new();
  for i in 0..lyrics.len() {
    let cur = &lyrics[i];
    if cjk_count(cur) == 1 && !ends_with_stop(cur) {
      let next_long = lyrics
        .get(i + 1)
        .map(|n| cjk_count(n) >= 4)
        .unwrap_or(false);
      let prev_short = filtered
        .last()
        .map(|p: &String| cjk_count(p) <= 3 && !ends_with_stop(p))
        .unwrap_or(false);
      // 处于短碎片链中则保留（恩/基/典…）；独在长行前则丢
      if next_long && !prev_short {
        continue;
      }
    }
    filtered.push(cur.clone());
  }

  let lyrics = merge_short_lyric_frags(filtered);

  // 若 OCR 没分行、全挤在一两行：按标点再切
  let lyrics = if lyrics.len() <= 2 {
    let joined = lyrics.join("");
    split_by_punct(&joined)
  } else {
    let mut expanded = Vec::new();
    for line in lyrics {
      if cjk_count(&line) >= 18 && line.chars().any(is_lyric_punct) {
        expanded.extend(split_by_punct(&line));
      } else if cjk_count(&line) >= 2 {
        expanded.push(line);
      }
    }
    // 谱面把「…；天」/「上充满…」拆开：上一行未收束且尾字很少 → 与下一行粘回
    let mut joined = Vec::new();
    let mut i = 0;
    while i < expanded.len() {
      let mut cur = expanded[i].clone();
      while i + 1 < expanded.len() && should_join_broken_line(&cur, &expanded[i + 1]) {
        cur.push_str(&expanded[i + 1]);
        i += 1;
      }
      joined.push(cur);
      i += 1;
    }
    joined
  };

  let mut out_lines: Vec<String> = Vec::new();
  for (i, line) in lyrics.iter().enumerate() {
    out_lines.push(line.clone());
    let end_stop = ends_with_stop(line);
    if end_stop {
      if let Some(next) = lyrics.get(i + 1) {
        if verse_start_hint(next) || cjk_count(next) <= 12 {
          out_lines.push(String::new());
        }
      }
    }
  }
  while out_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
    out_lines.pop();
  }
  out_lines.join("\n")
}

fn strip_leading_verse_no(s: &str) -> String {
  let mut chars = s.chars().peekable();
  let mut i = 0;
  let mut digit = false;
  while let Some(c) = chars.next() {
    if c.is_ascii_digit() {
      digit = true;
      i += c.len_utf8();
      continue;
    }
    if digit && matches!(c, '.' | '、' | '．' | ')' | '）' | '-') {
      i += c.len_utf8();
      if let Some(n @ (' ' | '\u{3000}')) = chars.peek().copied() {
        i += n.len_utf8();
        chars.next();
      }
      return s[i..].trim().to_string();
    }
    break;
  }
  s.to_string()
}

fn verse_start_hint(s: &str) -> bool {
  let t = s.trim_start();
  t.starts_with('第')
    || t.starts_with("副歌")
    || t.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
}

fn split_by_punct(s: &str) -> Vec<String> {
  let mut out = Vec::new();
  let mut buf = String::new();
  for c in s.chars() {
    buf.push(c);
    if matches!(c, '。' | '！' | '？' | '；' | '!' | '?' | ';') {
      let t = buf.trim().to_string();
      if cjk_count(&t) >= 2 {
        out.push(t);
      }
      buf.clear();
    } else if c == '，' || c == ',' {
      // 逗号：够长再切，避免碎成单字
      if cjk_count(&buf) >= 8 {
        let t = buf.trim().to_string();
        out.push(t);
        buf.clear();
      }
    }
  }
  let t = buf.trim().to_string();
  if cjk_count(&t) >= 2 {
    out.push(t);
  }
  out
}
