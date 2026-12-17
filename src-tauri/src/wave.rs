// 波形 + 频谱数据：Rust 侧流式解码，一次产出
//   peaks（900 柱画波形）+ band 表（每 ~93ms 窗：28 段频谱 + RMS/峰值，供电平表查表）
// 不再回传全曲低采样率 mono——3 小时素材 mono ≈ 476MB（Rust 峰值翻倍），band 表只要 3.5MB。
// 结果按（路径+修改时间+大小）落盘缓存，二次进入同一首直接命中。
// band 计算公式与前端 audio-meters.js 完全一致（含 16kHz 超奈奎斯特频点的行为），
// 电平表视觉不变；engineVol 的 dB 偏移仍在前端叠加。

use rodio::Source;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use tauri::Manager;

use crate::audio_decode::SymFileSource;

/// 波形柱数（与前端绘制一致）
const PEAKS: usize = 900;
/// 频谱分析用单声道目标采样率
const MONO_SR: u32 = 11025;
/// 频谱窗长（与前端 FFT_N 一致）：11025Hz 下 ≈93ms
const WINDOW: usize = 1024;
/// 每窗字节数：28 段 band(u8) + rmsDb(i8) + peakDb(i8)
const ROW_BYTES: usize = 30;
/// band 量化参数（与前端 (db + 58) / 52 一致，vol=1 基准）
const BAND_DB_MIN: f32 = -58.0;
const BAND_DB_SPAN: f32 = 52.0;
/// 缓存保留份数
const CACHE_KEEP: usize = 60;

/// 返回二进制：
/// [f64 duration][u32 sample_rate][u32 mono_sr][u32 n_peaks][u32 n_windows]
/// [f32 × 900 peaks][u8 × n_windows × 30]
#[tauri::command]
pub async fn audio_wave(app: tauri::AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || build(&app, &path))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("wave"))
}

/// 缓存键：路径 + mtime 秒 + 大小（文件一改 key 变，天然失效）
fn cache_key(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取音频信息: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(path.as_bytes());
    h.update(format!("|{mtime}|{}", meta.len()).as_bytes());
    let d = h.finalize();
    Ok(d[..16].iter().map(|b| format!("{b:02x}")).collect())
}

fn load_cache(dir: &PathBuf, key: &str) -> Option<Vec<u8>> {
    std::fs::read(dir.join(format!("{key}.bin"))).ok()
}

fn store_cache(dir: &PathBuf, key: &str, data: &[u8]) {
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let part = dir.join(format!("{key}.bin.part"));
    let full = dir.join(format!("{key}.bin"));
    if std::fs::write(&part, data).is_ok() {
        let _ = std::fs::rename(&part, &full);
    }
    // 按 mtime 保留最近 CACHE_KEEP 份
    let mut files: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "bin"))
        .filter_map(|e| {
            let t = e.metadata().ok()?.modified().ok()?;
            Some((t, e.path()))
        })
        .collect();
    if files.len() > CACHE_KEEP {
        files.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, p) in files.into_iter().skip(CACHE_KEEP) {
            let _ = std::fs::remove_file(p);
        }
    }
}

fn build(app: &tauri::AppHandle, path: &str) -> Result<Vec<u8>, String> {
    let key = cache_key(path)?;
    let dir = cache_dir(app)?;
    if let Some(hit) = load_cache(&dir, &key) {
        return Ok(hit);
    }

    let out = crate::worker::Job::Wave { path: path.to_owned() }.run()?;
    let header = 24 + PEAKS * 4;
    if out.len() < header
        || u32::from_le_bytes(out[16..20].try_into().unwrap()) as usize != PEAKS
        || (out.len() - header) % ROW_BYTES != 0
        || (out.len() - header) / ROW_BYTES != u32::from_le_bytes(out[20..24].try_into().unwrap()) as usize
    {
        return Err("波形数据无效".into());
    }
    store_cache(&dir, &key, &out);
    Ok(out)
}

pub(crate) fn decode(path: &str) -> Result<Vec<u8>, String> {
    let decoder = SymFileSource::open(path).map_err(|e| format!("无法解码: {e}"))?;
    let channels = decoder.channels().max(1) as usize;
    let sr = decoder.sample_rate().max(1);
    let dec = (sr / MONO_SR).max(1) as usize;

    // 流式：mono 逐样本进 1024 窗，满窗算一次频谱行；同步更新 hop 峰值（最后归并成 900 柱）
    let mut window = Vec::with_capacity(WINDOW);
    let mut hops: Vec<f32> = Vec::new();
    let mut rows: Vec<u8> = Vec::new();
    let mut hop_max = 0.0f32;
    let mut frames: u64 = 0;
    let mut acc = 0.0f32;
    let mut ch = 0usize;
    for s in decoder {
        acc += s as f32 / 32768.0;
        ch += 1;
        if ch < channels {
            continue;
        }
        if frames % dec as u64 == 0 {
            let v = acc / channels as f32;
            window.push(v);
            hop_max = hop_max.max(v.abs());
            if window.len() == WINDOW {
                emit_row(&window, sr / dec as u32, &mut rows);
                if rows.len() > crate::worker_ipc::MAX_BODY - 4096 {
                    return Err("音频过长，已跳过波形分析".into());
                }
                hops.push(hop_max);
                window.clear();
                hop_max = 0.0;
            }
        }
        frames += 1;
        acc = 0.0;
        ch = 0;
    }
    if frames == 0 {
        return Err("音频为空".into());
    }
    if !window.is_empty() {
        window.resize(WINDOW, 0.0); // 与前端 mono 越界补 0 的行为一致
        emit_row(&window, sr / dec as u32, &mut rows);
        hops.push(hop_max);
    }

    // hop 峰值归并成 900 柱（max-of-max）
    let hops_len = hops.len().max(1);
    let peaks: Vec<f32> = (0..PEAKS)
        .map(|i| {
            let start = (i * hops_len / PEAKS).min(hops_len);
            let end = (((i + 1) * hops_len) / PEAKS).max(start + 1).min(hops_len);
            let m = hops[start..end].iter().fold(0.0f32, |m, v| m.max(*v));
            (m * 1.4).min(1.0)
        })
        .collect();

    let duration = frames as f64 / sr as f64;
    let mono_sr = sr / dec as u32;
    let n_windows = rows.len() / ROW_BYTES;

    let mut out = Vec::with_capacity(24 + peaks.len() * 4 + rows.len());
    out.extend_from_slice(&duration.to_le_bytes());
    out.extend_from_slice(&sr.to_le_bytes());
    out.extend_from_slice(&mono_sr.to_le_bytes());
    out.extend_from_slice(&(peaks.len() as u32).to_le_bytes());
    out.extend_from_slice(&(n_windows as u32).to_le_bytes());
    for v in &peaks {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&rows);

    Ok(out)
}

/// 一个 1024 窗 → 30 字节：28 段 band(u8, vol=1 基准) + rmsDb(i8) + peakDb(i8)
fn emit_row(window: &[f32], mono_sr: u32, rows: &mut Vec<u8>) {
    let mut sum = 0.0f32;
    let mut peak = 0.0f32;
    for &x in window {
        sum += x * x;
        let a = x.abs();
        peak = peak.max(a);
    }
    let rms = (sum / window.len().max(1) as f32).sqrt();
    let rms_db = (20.0 * (rms + 1e-12).log10()).clamp(-120.0, 0.0);
    let peak_db = (20.0 * (peak + 1e-12).log10()).clamp(-120.0, 0.0);
    rows.push(rms_db as i8 as u8);
    rows.push(peak_db as i8 as u8);
    for b in 0..28 {
        let f = 50.0 * (16000.0f32 / 50.0).powf(b as f32 / 27.0);
        let mag = goertzel(window, mono_sr, f);
        let db = 20.0 * (mag + 1e-9).log10();
        let q = (((db - BAND_DB_MIN) / BAND_DB_SPAN).clamp(0.0, 1.0) * 255.0).round() as u8;
        rows.push(q);
    }
}

fn goertzel(data: &[f32], sr: u32, freq: f32) -> f32 {
    let n = data.len();
    if n == 0 || sr == 0 {
        return 0.0;
    }
    let k = ((n as f32 * freq) / sr as f32).round() as usize;
    let w = 2.0 * std::f32::consts::PI * (k as f32) / n as f32;
    let coeff = 2.0 * w.cos();
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    for &x in data {
        let s = x + coeff * s1 - s2;
        s2 = s1;
        s1 = s;
    }
    (s1 * s1 + s2 * s2 - coeff * s1 * s2)
        .max(0.0)
        .sqrt()
        / (n as f32 / 2.0)
}
