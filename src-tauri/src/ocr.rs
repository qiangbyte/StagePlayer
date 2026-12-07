//! 本地图片 OCR：Windows.Media.Ocr（系统自带，离线、不走 API）。
//! 用于 PDF 扫描页：前端渲成图后把 PNG 送来识别。

use serde::Serialize;
use tauri::AppHandle;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrStatus {
  pub ready: bool,
  pub engine: String,
  pub message: String,
}

#[tauri::command]
pub fn ocr_status() -> OcrStatus {
  #[cfg(windows)]
  {
    match win_probe() {
      Ok(lang) => OcrStatus {
        ready: true,
        engine: "windows-media-ocr".into(),
        message: format!("系统 OCR 就绪（{lang}）"),
      },
      Err(e) => OcrStatus {
        ready: false,
        engine: "windows-media-ocr".into(),
        message: e,
      },
    }
  }
  #[cfg(not(windows))]
  {
    OcrStatus {
      ready: false,
      engine: "none".into(),
      message: "当前系统暂未接入 OCR 引擎；带文字层的 PDF 仍可直接抽取".into(),
    }
  }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWordBox {
  pub text: String,
  pub x: f64,
  pub y: f64,
  pub w: f64,
  pub h: f64,
}

/// 供歌谱模块同步调用：按行 OCR（不走 IPC）
#[cfg(windows)]
pub fn ocr_lines_for_score(bytes: &[u8]) -> Result<Vec<String>, String> {
  win_ocr_line_list(bytes)
}

#[cfg(not(windows))]
pub fn ocr_lines_for_score(_bytes: &[u8]) -> Result<Vec<String>, String> {
  Err("当前平台暂不支持本地 OCR".into())
}

/// 带坐标的字框（用来把简谱数字行和歌词行按位置拆开）
#[cfg(windows)]
pub fn ocr_words_for_score(bytes: &[u8]) -> Result<Vec<OcrWordBox>, String> {
  win_ocr_word_list(bytes)
}

#[cfg(not(windows))]
pub fn ocr_words_for_score(_bytes: &[u8]) -> Result<Vec<OcrWordBox>, String> {
  Err("当前平台暂不支持本地 OCR".into())
}

/// 对 PNG/JPEG 字节做 OCR，返回按行拼接的文本。
#[tauri::command]
pub async fn ocr_image(_app: AppHandle, bytes: Vec<u8>) -> Result<String, String> {
  if bytes.is_empty() {
    return Err("空图片".into());
  }
  if bytes.len() > 25 * 1024 * 1024 {
    return Err("图片超过 25MB 限制".into());
  }
  #[cfg(windows)]
  {
    tauri::async_runtime::spawn_blocking(move || win_ocr_bytes(&bytes))
      .await
      .map_err(|e| e.to_string())?
  }
  #[cfg(not(windows))]
  {
    let _ = _app;
    Err("当前平台暂不支持本地 OCR；请使用带可选文字的 PDF".into())
  }
}

#[cfg(windows)]
fn win_probe() -> Result<String, String> {
  use windows::core::HSTRING;
  use windows::Globalization::Language;
  use windows::Media::Ocr::OcrEngine;

  if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
    let lang = engine
      .RecognizerLanguage()
      .ok()
      .and_then(|l| l.DisplayName().ok())
      .map(|s| s.to_string())
      .unwrap_or_else(|| "用户语言".into());
    return Ok(lang);
  }
  for tag in ["zh-Hans", "zh-CN", "zh-Hant", "en-US"] {
    let lang = Language::CreateLanguage(&HSTRING::from(tag))
      .map_err(|e| format!("创建语言 {tag} 失败：{e}"))?;
    if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
      let name = engine
        .RecognizerLanguage()
        .ok()
        .and_then(|l| l.DisplayName().ok())
        .map(|s| s.to_string())
        .unwrap_or_else(|| tag.into());
      return Ok(name);
    }
  }
  Err(
    "未找到可用的系统 OCR 语言包。请到「设置 → 时间和语言 → 语言和区域」安装中文，并勾选「光学字符识别」"
      .into(),
  )
}

#[cfg(windows)]
fn make_engine() -> Result<windows::Media::Ocr::OcrEngine, String> {
  use std::sync::OnceLock;
  use windows::core::HSTRING;
  use windows::Globalization::Language;
  use windows::Media::Ocr::OcrEngine;

  // 引擎创建要加载系统语言模型（单次 50–400ms）：扫描版 PDF 逐页识别时复用，
  // 100 页省 5–40 秒。只缓存成功结果，失败下次重试（语言包可能刚装好）
  static ENGINE: OnceLock<OcrEngine> = OnceLock::new();
  if let Some(e) = ENGINE.get() {
    return Ok(e.clone());
  }
  let engine = (|| {
    if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
      return Ok(engine);
    }
    for tag in ["zh-Hans", "zh-CN", "zh-Hant", "en-US"] {
      if let Ok(lang) = Language::CreateLanguage(&HSTRING::from(tag)) {
        if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
          return Ok(engine);
        }
      }
    }
    Err("无法创建 OCR 引擎。请安装中文语言包并启用「光学字符识别」".to_string())
  })()?;
  let _ = ENGINE.set(engine.clone());
  Ok(engine)
}

#[cfg(windows)]
fn win_ocr_bytes(bytes: &[u8]) -> Result<String, String> {
  let lines = win_ocr_line_list(bytes)?;
  Ok(lines.join("\n").trim().to_string())
}

/// 按 OCR 行返回（歌谱清洗要用：简谱行 / 歌词行分开处理）
#[tauri::command]
pub async fn ocr_image_lines(_app: AppHandle, bytes: Vec<u8>) -> Result<Vec<String>, String> {
  if bytes.is_empty() {
    return Err("空图片".into());
  }
  if bytes.len() > 25 * 1024 * 1024 {
    return Err("图片超过 25MB 限制".into());
  }
  #[cfg(windows)]
  {
    tauri::async_runtime::spawn_blocking(move || win_ocr_line_list(&bytes))
      .await
      .map_err(|e| e.to_string())?
  }
  #[cfg(not(windows))]
  {
    let _ = _app;
    Err("当前平台暂不支持本地 OCR；请使用带可选文字的 PDF".into())
  }
}

#[cfg(windows)]
fn win_ocr_line_list(bytes: &[u8]) -> Result<Vec<String>, String> {
  let bitmap = win_decode_bitmap(bytes)?;
  win_ocr_lines_from_bitmap(&bitmap)
}

#[cfg(windows)]
fn win_decode_bitmap(bytes: &[u8]) -> Result<windows::Graphics::Imaging::SoftwareBitmap, String> {
  use windows::Graphics::Imaging::BitmapDecoder;
  use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

  let stream = InMemoryRandomAccessStream::new()
    .map_err(|e| format!("创建内存流失败：{e}"))?;
  let writer = DataWriter::CreateDataWriter(&stream)
    .map_err(|e| format!("创建写入器失败：{e}"))?;
  writer.WriteBytes(bytes).map_err(|e| format!("写入图片：{e}"))?;
  writer
    .StoreAsync()
    .map_err(|e| format!("StoreAsync：{e}"))?
    .join()
    .map_err(|e| format!("写入图片失败：{e}"))?;
  writer
    .FlushAsync()
    .map_err(|e| format!("FlushAsync：{e}"))?
    .join()
    .map_err(|e| format!("FlushAsync 失败：{e}"))?;
  let _ = writer.DetachStream();
  drop(writer);
  stream.Seek(0).map_err(|e| format!("Seek：{e}"))?;
  let decoder = BitmapDecoder::CreateAsync(&stream)
    .map_err(|e| format!("创建解码器：{e}"))?
    .join()
    .map_err(|e| format!("解码失败：{e}"))?;
  decoder
    .GetSoftwareBitmapAsync()
    .map_err(|e| format!("GetSoftwareBitmap：{e}"))?
    .join()
    .map_err(|e| format!("读取位图失败：{e}"))
}

#[cfg(windows)]
fn win_ocr_lines_from_bitmap(
  bitmap: &windows::Graphics::Imaging::SoftwareBitmap,
) -> Result<Vec<String>, String> {
  let engine = make_engine()?;
  let ocr = engine
    .RecognizeAsync(bitmap)
    .map_err(|e| format!("RecognizeAsync：{e}"))?
    .join()
    .map_err(|e| format!("识别失败：{e}"))?;
  let lines = ocr.Lines().map_err(|e| format!("读取行失败：{e}"))?;
  let mut out = Vec::new();
  let n = lines.Size().map_err(|e| format!("行数：{e}"))?;
  for i in 0..n {
    let line = lines.GetAt(i).map_err(|e| format!("取行 {i}：{e}"))?;
    let text = line
      .Text()
      .map_err(|e| format!("行文字：{e}"))?
      .to_string();
    let t = text.trim().to_string();
    if !t.is_empty() {
      out.push(t);
    }
  }
  if out.is_empty() {
    let text = ocr
      .Text()
      .map_err(|e| format!("读取结果失败：{e}"))?
      .to_string();
    for row in text.lines() {
      let t = row.trim();
      if !t.is_empty() {
        out.push(t.to_string());
      }
    }
  }
  Ok(out)
}

#[cfg(windows)]
fn win_ocr_word_list(bytes: &[u8]) -> Result<Vec<OcrWordBox>, String> {
  let bitmap = win_decode_bitmap(bytes)?;
  win_ocr_words_from_bitmap(&bitmap)
}

#[cfg(windows)]
fn win_ocr_words_from_bitmap(
  bitmap: &windows::Graphics::Imaging::SoftwareBitmap,
) -> Result<Vec<OcrWordBox>, String> {
  let engine = make_engine()?;
  let ocr = engine
    .RecognizeAsync(bitmap)
    .map_err(|e| format!("RecognizeAsync：{e}"))?
    .join()
    .map_err(|e| format!("识别失败：{e}"))?;
  let lines = ocr.Lines().map_err(|e| format!("读取行失败：{e}"))?;
  let mut out = Vec::new();
  let n = lines.Size().map_err(|e| format!("行数：{e}"))?;
  for i in 0..n {
    let line = lines.GetAt(i).map_err(|e| format!("取行 {i}：{e}"))?;
    let words = match line.Words() {
      Ok(w) => w,
      Err(_) => {
        // 无 Words 时退回整行，坐标用 0
        let text = line.Text().map_err(|e| format!("行文字：{e}"))?.to_string();
        let t = text.trim().to_string();
        if !t.is_empty() {
          out.push(OcrWordBox {
            text: t,
            x: 0.0,
            y: i as f64 * 20.0,
            w: 100.0,
            h: 18.0,
          });
        }
        continue;
      }
    };
    let wn = words.Size().map_err(|e| format!("字数：{e}"))?;
    for j in 0..wn {
      let word = words.GetAt(j).map_err(|e| format!("取字 {j}：{e}"))?;
      let text = word.Text().map_err(|e| format!("字文字：{e}"))?.to_string();
      let t = text.trim().to_string();
      if t.is_empty() {
        continue;
      }
      let rect = word.BoundingRect().map_err(|e| format!("字框：{e}"))?;
      out.push(OcrWordBox {
        text: t,
        x: rect.X as f64,
        y: rect.Y as f64,
        w: rect.Width as f64,
        h: rect.Height as f64,
      });
    }
  }
  if out.is_empty() {
    let text = ocr
      .Text()
      .map_err(|e| format!("读取结果失败：{e}"))?
      .to_string();
    for (i, row) in text.lines().enumerate() {
      let t = row.trim();
      if !t.is_empty() {
        out.push(OcrWordBox {
          text: t.to_string(),
          x: 0.0,
          y: i as f64 * 20.0,
          w: 100.0,
          h: 18.0,
        });
      }
    }
  }
  Ok(out)
}
