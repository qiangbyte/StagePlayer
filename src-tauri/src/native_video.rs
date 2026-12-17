//! 每条总线独立解码。窗口只拉最新帧；掉线、黑屏、冻结均不改变播放线程。
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Weak},
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Players {
    pub live: Option<Player>,
    pub preview: Option<Player>,
}
pub struct Player {
    frame: u64,
    inner: Arc<Mutex<Transport>>,
}
struct Transport {
    epoch: u64,
    revision: u64,
    t: f64,
    duration: f64,
    volume: f32,
    looping: bool,
    paused: bool,
    ended: bool,
    error: Option<String>,
    serial: u64,
    published_ms: u64,
    jpeg: Vec<u8>,
}

impl Transport {
    fn control(&mut self, source: &Value, action: &str, revision: u64) {
        self.revision = revision;
        self.volume = source["volume"].as_f64().unwrap_or(1.).clamp(0., 1.) as f32;
        self.looping = source["loop"] == true;
        let replay = self.ended && (action == "play" || (action == "loop" && self.looping));
        if matches!(action, "load" | "play" | "pause" | "stop" | "restart") {
            self.paused = source["autoplay"] == false;
        }
        if replay || matches!(action, "load" | "seek" | "restart" | "stop") {
            self.epoch += 1;
            self.ended = false;
            self.error = None;
            self.t = if replay {
                self.paused = false;
                0.
            } else {
                source["startAt"].as_f64().unwrap_or_default().max(0.)
            };
        }
    }
}
impl Player {
    pub fn start(source: &Value, frame: u64, revision: u64, audible: bool) -> Option<Self> {
        let bin = crate::video_compat::ffmpeg_bin()?;
        let path = source["path"].as_str()?.to_owned();
        if !Path::new(&path).is_file() {
            return None;
        }
        let device = source["deviceName"]
            .as_str()
            .filter(|n| !n.is_empty())
            .map(str::to_owned);
        let mut state = Transport {
            epoch: 0,
            revision,
            t: 0.,
            volume: 1.,
            looping: false,
            paused: true,
            ended: false,
            duration: source["duration"].as_f64().unwrap_or_default(),
            error: None,
            serial: 0,
            published_ms: 0,
            jpeg: vec![],
        };
        state.control(source, "load", revision);
        let inner = Arc::new(Mutex::new(state));
        let weak = Arc::downgrade(&inner);
        thread::Builder::new()
            .name("stage-video".into())
            .spawn(move || {
                let mut epoch = 0;
                loop {
                    let Some(shared) = weak.upgrade() else { break };
                    let s = shared.lock();
                    if s.epoch == epoch {
                        drop(s);
                        drop(shared);
                        thread::sleep(Duration::from_millis(30));
                        continue;
                    }
                    epoch = s.epoch;
                    let offset = s.t;
                    drop(s);
                    drop(shared);
                    let result = decode(&bin, &path, offset, epoch, &weak, audible, device.clone());
                    let Some(shared) = weak.upgrade() else { break };
                    let mut s = shared.lock();
                    if s.epoch != epoch {
                        continue;
                    }
                    if let Err(err) = result {
                        s.error = Some(err);
                        s.paused = true;
                    } else if s.looping {
                        s.t = 0.;
                        s.epoch += 1;
                    } else {
                        s.ended = true;
                        s.paused = true;
                        s.duration = s.t;
                    }
                }
            })
            .ok()?;
        Some(Self { frame, inner })
    }
    pub fn control(&self, source: &Value, action: &str, revision: u64) {
        self.inner.lock().control(source, action, revision);
    }
    pub fn stamp(&self, p: &mut Value) {
        let s = self.inner.lock();
        p["startAt"] = json!(s.t);
        p["autoplay"] = json!(!s.paused);
        p["restart"] = json!(false);
    }
}

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn spawn(bin: &Path, path: &str, offset: f64, args: &[&str]) -> Result<Process, String> {
    let mut cmd = Command::new(bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args([
        "-nostdin",
        "-v",
        "error",
        "-ss",
        &offset.to_string(),
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        path,
    ])
    .args(args)
    .arg("pipe:1")
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .spawn()
    .map(Process)
    .map_err(|e| format!("无法启动视频解码：{e}"))
}

fn read_frame(reader: &mut impl BufRead) -> std::io::Result<Option<Vec<u8>>> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        if let Some(len) = line.strip_prefix("Content-length:") {
            let n = len
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=32 * 1024 * 1024).contains(n))
                .ok_or(std::io::ErrorKind::InvalidData)?;
            reader.read_line(&mut line)?;
            let mut data = vec![0; n];
            reader.read_exact(&mut data)?;
            return Ok(Some(data));
        }
    }
}

fn audio_pipe(
    bin: &Path,
    path: &str,
    offset: f64,
    tx: std::sync::mpsc::SyncSender<Vec<i16>>,
) -> Result<Process, String> {
    let mut child = spawn(
        bin,
        path,
        offset,
        &["-vn", "-ac", "2", "-ar", "48000", "-f", "s16le"],
    )?;
    let mut pcm = child.0.stdout.take().unwrap();

    thread::spawn(move || {
        let mut buf = [0; 6400];
        while pcm.read_exact(&mut buf).is_ok() {
            let samples: Vec<i16> = buf
                .chunks_exact(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]]))
                .collect();
            if tx.send(samples).is_err() {
                break;
            }
        }
    });
    Ok(child)
}

fn decode(
    bin: &Path,
    path: &str,
    offset: f64,
    epoch: u64,
    weak: &Weak<Mutex<Transport>>,
    audible: bool,
    device: Option<String>,
) -> Result<(), String> {
    let mut video = spawn(
        bin,
        path,
        offset,
        &["-an", "-vf", "fps=30", "-q:v", "3", "-f", "mpjpeg"],
    )?;
    let mut reader = BufReader::new(video.0.stdout.take().unwrap());
    // 独立管道让无音轨素材也可播放。PCM 预读有上限，暂停时由管道背压阻塞。
    let (tx, rx) = std::sync::mpsc::sync_channel(5);
    let mut _audio = None;
    if audible {
        _audio = Some(audio_pipe(bin, path, offset, tx)?);
    }
    let mut output = None;
    let mut count = 0;
    let mut next = Instant::now();
    loop {
        let jpeg = read_frame(&mut reader).map_err(|e| e.to_string())?;
        loop {
            let Some(shared) = weak.upgrade() else {
                return Ok(());
            };
            let mut s = shared.lock();
            if s.epoch != epoch {
                return Ok(());
            }
            if let Some((_, sink)) = &output {
                let sink: &rodio::Sink = sink;
                sink.set_volume(s.volume);
                if s.paused {
                    sink.pause()
                } else {
                    sink.play()
                }
            }
            if count == 0 || (!s.paused && Instant::now() >= next) {
                if let Some(data) = jpeg {
                    s.jpeg = data;
                    s.published_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64;
                    s.serial += 1;
                } else {
                    drop(s);
                    if !video.0.wait().is_ok_and(|status| status.success()) || count == 0 {
                        return Err("视频解码失败或定位超出片尾".into());
                    }
                    let mut current = shared.lock();
                    if current.epoch == epoch {
                        current.t = offset + count as f64 / 30.;
                    }
                    return Ok(());
                }
                s.t = offset + count as f64 / 30.;
                count += 1;
                if count == 1 || next.elapsed() > Duration::from_millis(100) {
                    next = Instant::now();
                }
                next += Duration::from_secs_f64(1. / 30.);
                break;
            }
            if s.paused {
                next = Instant::now() + Duration::from_secs_f64(1. / 30.);
            }
            drop(s);
            drop(shared);
            thread::sleep(Duration::from_millis(4));
        }
        if audible {
            if let Ok(samples) = rx.recv() {
                if output.is_none() {
                    output = Some(crate::audio::video_sink(device.clone())?);
                    next = Instant::now() + Duration::from_secs_f64(1. / 30.);
                }
                let sink = &output.as_ref().unwrap().1;
                let Some(shared) = weak.upgrade() else {
                    return Ok(());
                };
                let s = shared.lock();
                if s.epoch != epoch {
                    return Ok(());
                }
                sink.set_volume(s.volume);
                if s.paused {
                    sink.pause();
                }
                if sink.len() > 10 {
                    return Err("视频声卡未及时消费音频，请检查输出设备".into());
                }
                sink.append(rodio::buffer::SamplesBuffer::new(2, 48000, samples));
            }
        }
    }
}

#[tauri::command]
pub fn video_frame(
    window: tauri::WebviewWindow,
    stage: tauri::State<'_, crate::stage::Stage>,
    frame: u64,
    preview: bool,
    after: u64,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" && (preview || window.label() != "output") {
        return Err("无权读取预监".into());
    }
    let players = stage.1.lock();
    let player = if preview {
        &players.preview
    } else {
        &players.live
    };
    let p = player
        .as_ref()
        .filter(|p| p.frame == frame)
        .ok_or("视频已切换")?;
    let s = p.inner.lock();
    let mut bytes = json!({
        "revision":s.revision,"serial":s.serial,"publishedMs":s.published_ms,"t":s.t,"d":s.duration,
        "ended":s.ended,"paused":s.paused,"error":s.error
    })
    .to_string()
    .into_bytes();
    bytes.push(b'\n');
    if after != s.serial {
        bytes.extend_from_slice(&s.jpeg);
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait_for(p: &Player, check: impl Fn(&Transport) -> bool) {
        let start = Instant::now();
        loop {
            {
                let s = p.inner.lock();
                assert!(s.error.is_none(), "{:?}", s.error);
                if check(&s) {
                    return;
                }
            }
            assert!(start.elapsed() < Duration::from_secs(6), "等待解码超时");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn mock_video_two_buses_and_reconnect() {
        let Some(bin) = crate::video_compat::ffmpeg_bin() else {
            eprintln!("未安装 FFmpeg，跳过解码测试");
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "stage-video-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("测试.mp4");
        let tone = dir.join("模拟音轨.wav");
        assert!(Command::new(&bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=0.3"
            ])
            .arg(&tone)
            .status()
            .unwrap()
            .success());
        let (tx, rx) = std::sync::mpsc::sync_channel(2);
        let pipe = audio_pipe(&bin, tone.to_str().unwrap(), 0.1, tx).unwrap();
        let block = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(block.len(), 3200);
        assert!(block.iter().any(|v| *v != 0));
        drop(rx);
        drop(pipe);
        std::fs::remove_file(tone).unwrap();
        assert!(Command::new(bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=64x48:rate=30",
                "-t",
                "0.7",
                "-c:v",
                "mpeg4"
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        // 无音轨：覆盖直播管道，绝不打开真实声卡。
        let mut source = json!({"path":path,"autoplay":true,"loop":true,"volume":0.7});
        let live = Player::start(&source, 1, 1, true).unwrap();
        source["autoplay"] = json!(false);
        let pv = Player::start(&source, 2, 2, false).unwrap();
        wait_for(&pv, |s| s.serial > 0);
        source["startAt"] = json!(0.3);
        source["volume"] = json!(0.1);
        pv.control(&source, "seek", 3);
        wait_for(&pv, |s| s.serial > 1);
        wait_for(&live, |s| s.serial > 24);
        assert!(live.inner.lock().published_ms > 0);
        assert_eq!(live.inner.lock().volume, 0.7);
        assert_eq!(pv.inner.lock().t, 0.3);
        assert!(pv.inner.lock().jpeg.starts_with(&[0xff, 0xd8]));
        let mut sync = json!({});
        live.stamp(&mut sync);
        assert_eq!(sync["autoplay"], true);
        live.control(&source, "pause", 4);
        let paused = live.inner.lock().t;
        thread::sleep(Duration::from_millis(100));
        assert_eq!(live.inner.lock().t, paused);
        source["loop"] = json!(false);
        source["autoplay"] = json!(true);
        live.control(&source, "play", 5);
        wait_for(&live, |s| s.ended && s.paused);
        live.control(&source, "play", 6);
        wait_for(&live, |s| !s.ended && s.t > 0. && s.t < 0.5);
        drop(pv);
        drop(live);
        thread::sleep(Duration::from_millis(150));
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
