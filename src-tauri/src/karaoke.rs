// 人声消除导出（Rust 原生流式处理，不受 WebView 内存限制）
// out = (L - R) 侧向信号（消除中置人声）+ 110Hz 以下低频（贝斯）从中间信号混回

use hound::{SampleFormat, WavSpec, WavWriter};
use rodio::Source;
use std::io::BufReader;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

use crate::fileio::ApprovedSavePaths;

/// 导出取消标志（Drop 自复位，防上一次取消污染下一次导出）
pub struct KaraokeState(pub Arc<AtomicBool>);

#[tauri::command]
pub async fn vocal_cancel_export(
    app: AppHandle,
    approved: State<'_, ApprovedSavePaths>,
    cancel: State<'_, KaraokeState>,
    path: String,
    save_path: String,
    duration: f64,
) -> Result<(), String> {
    approved.check(&save_path)?;
    let flag = Arc::clone(&cancel.0);
    flag.store(false, Ordering::SeqCst);
    let save_cleanup = save_path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_export(&app, &path, &save_path, duration, &flag)
    })
    .await
    .map_err(|e| e.to_string())?;
    if result == Err("__cancelled__".to_string()) {
        // 半截文件清掉，别留下打不开的 wav
        let _ = std::fs::remove_file(&save_cleanup);
        return Err("已取消".into());
    }
    result
}

#[tauri::command]
pub fn karaoke_cancel(cancel: State<'_, KaraokeState>) -> Result<(), String> {
    cancel.0.store(true, Ordering::SeqCst);
    Ok(())
}

fn run_export(
    app: &AppHandle,
    path: &str,
    save_path: &str,
    duration: f64,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let file = std::fs::File::open(path).map_err(|e| format!("无法打开音频: {e}"))?;
    let reader = BufReader::new(file);
    let decoder = rodio::Decoder::new(reader).map_err(|e| format!("无法解码该音频格式: {e}"))?;

    let channels = decoder.channels() as usize;
    let sr = decoder.sample_rate();
    if channels != 2 {
        return Err("单声道音频没有左右声道信息，无法消除人声".into());
    }

    let spec = WavSpec {
        channels: 2,
        sample_rate: sr,
        bits_per_sample: 16,
        sample_format: SampleFormat::Int,
    };
    let mut writer =
        WavWriter::create(save_path, spec).map_err(|e| format!("无法创建文件: {e}"))?;

    let alpha = 1.0f32 - (-2.0 * std::f32::consts::PI * 110.0 / sr as f32).exp();
    let mut lp = 0.0f32;
    let mut pending_l: Option<f32> = None;
    let mut frames: u64 = 0;
    let total_frames = if duration > 0.0 { (duration * sr as f64) as u64 } else { 0 };
    let mut last_pct: i64 = -1;
    // 取消检查按采样次数节流（≈1 秒一次）；frames 仍统计完整帧对，供进度百分比
    let mut samples_seen: u64 = 0;
    let cancel_every = (sr as u64 * 2).max(1);

    for sample in decoder {
        samples_seen += 1;
        if samples_seen % cancel_every == 0 && cancel.load(Ordering::SeqCst) {
            return Err("__cancelled__".to_string());
        }
        let r = sample as f32 / 32768.0;
        let l = match pending_l.take() {
            Some(l) => l,
            None => {
                pending_l = Some(r);
                continue;
            }
        };

        let mid = (l + r) * 0.5;
        lp += alpha * (mid - lp);
        let v = ((l - r) * 0.5 + 0.75 * lp) * 0.92;
        let v = v.clamp(-1.0, 1.0);
        let q = (v * 32767.0) as i16;
        writer.write_sample(q).map_err(|e| e.to_string())?;
        writer.write_sample(q).map_err(|e| e.to_string())?;

        if total_frames > 0 && frames % (sr as u64) == 0 {
            let pct = ((frames as f64 / total_frames as f64) * 100.0) as i64;
            if pct != last_pct && pct <= 100 {
                last_pct = pct;
                let _ = app.emit("karaoke-progress", pct);
            }
        }
    }

    writer.finalize().map_err(|e| e.to_string())?;
    let _ = app.emit("karaoke-progress", 100);
    Ok(())
}
