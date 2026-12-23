use crate::{audio_decode::SymFileSource, video_compat::ffmpeg_bin};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::File, io::Read, path::Path, process::Command};

#[tauri::command]
pub async fn probe_audio_start(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut source = SymFileSource::open(&path)?;
        source
            .next()
            .map(|_| ())
            .ok_or_else(|| "无法解码首个音频采样".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn levels(log: &str) -> Result<(f64, f64), String> {
    let i = log.rfind("\"input_i\"").ok_or("未检测到可测量的音轨")?;
    let start = log[..i].rfind('{').ok_or("响度报告不完整")?;
    let end = log[i..].find('}').ok_or("响度报告不完整")? + i;
    let data: serde_json::Value =
        serde_json::from_str(&log[start..=end]).map_err(|e| e.to_string())?;
    let value = |key: &str| {
        data[key]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .ok_or_else(|| "静音或音轨过短，未调整".to_string())
    };
    Ok((value("input_i")?, value("input_tp")?))
}

#[tauri::command]
pub async fn measure_track(path: String) -> Result<(f64, f64), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !Path::new(&path).is_file() {
            return Err("找不到本地素材".to_string());
        }
        let mut cmd = Command::new(ffmpeg_bin().ok_or("缺少 FFmpeg，无法测量响度")?);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let output = cmd
            .args([
                "-hide_banner",
                "-nostdin",
                "-nostats",
                "-xerror",
                "-threads",
                "1",
                "-protocol_whitelist",
                "file",
                "-i",
                &path,
                "-map",
                "0:a:0",
                "-vn",
                "-af",
                "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
                "-f",
                "null",
                "-",
            ])
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err("无音轨或解码失败".to_string());
        }
        levels(&String::from_utf8_lossy(&output.stderr))
    })
    .await
    .map_err(|e| e.to_string())?
}

// 只校验当前节目的同尺寸文件，不移动或删除任何素材。
#[tauri::command]
pub async fn duplicate_media(paths: Vec<String>) -> Result<Vec<Vec<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut seen = std::collections::HashSet::<String>::new();
        let mut sizes = HashMap::<u64, Vec<String>>::new();
        for path in paths {
            if !seen.insert(path.clone()) {
                continue;
            }
            if let Ok(meta) = std::fs::metadata(&path) {
                if meta.is_file() {
                    sizes.entry(meta.len()).or_default().push(path);
                }
            }
        }
        let mut groups = HashMap::<_, Vec<String>>::new();
        let mut buf = vec![0; 256 * 1024];
        for list in sizes.into_values().filter(|v| v.len() > 1) {
            for path in list {
                let Ok(mut file) = File::open(&path) else {
                    continue;
                };
                let mut hash = Sha256::new();
                let mut failed = false;
                loop {
                    match file.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => hash.update(&buf[..n]),
                        Err(_) => {
                            failed = true;
                            break;
                        }
                    }
                }
                if !failed {
                    groups.entry(hash.finalize()).or_default().push(path);
                }
            }
        }
        Ok(groups.into_values().filter(|v| v.len() > 1).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn measures_generated_audio_and_finds_copies() {
        let Some(bin) = ffmpeg_bin() else { return };
        let folder = std::env::temp_dir().join(format!(
            "stage-analysis-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join("响度.wav").to_string_lossy().into_owned();
        let copy = folder.join("copy.wav").to_string_lossy().into_owned();
        assert!(Command::new(bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                &path
            ])
            .status()
            .unwrap()
            .success());
        std::fs::copy(&path, &copy).unwrap();
        tauri::async_runtime::block_on(async {
            probe_audio_start(path.clone()).await.unwrap();
            let (lufs, peak) = measure_track(path.clone()).await.unwrap();
            assert!((-24.0..-18.0).contains(&lufs));
            assert!((-19.0..-17.0).contains(&peak));
            let groups = duplicate_media(vec![path.clone(), copy.clone()])
                .await
                .unwrap();
            assert_eq!(groups.len(), 1);
            assert_eq!(groups[0].len(), 2);
        });
        std::fs::remove_file(path).unwrap();
        std::fs::remove_file(copy).unwrap();
        std::fs::remove_dir(folder).unwrap();
    }

    #[test]
    fn parses_input_only() {
        assert_eq!(
            levels(r#"prefix {"input_i":"-18.1","input_tp":"-2.4","output_i":"-16"}"#).unwrap(),
            (-18.1, -2.4)
        );
        assert!(levels(r#"{"input_i":"-inf","input_tp":"-inf"}"#).is_err());
    }
}
