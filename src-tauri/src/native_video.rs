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
    pub outgoing: Option<Player>,
    pub rollback: Option<crate::stage::Mixer>,
}
pub struct Player {
    frame: u64,
    inner: Arc<Mutex<Transport>>,
}
#[derive(Default)]
struct Transport {
    decoders: Vec<Weak<Mutex<Child>>>,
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
    device: Option<String>,
    audio_gen: u64,
}

pub struct CancelledDecoders(Vec<Weak<Mutex<Child>>>);

impl Drop for CancelledDecoders {
    fn drop(&mut self) {
        kill_decoders(std::mem::take(&mut self.0));
    }
}

fn kill_decoders(decoders: Vec<Weak<Mutex<Child>>>) {
    for child in decoders.into_iter().filter_map(|weak| weak.upgrade()) {
        let _ = child.lock().kill();
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        kill_decoders(self.take_decoders());
    }
}

impl Transport {
    // 解码线程可能阻塞在 stdout 或 PCM，不能等它读到下一帧才响应换源。
    // 只在锁内取出句柄，真正 kill 放到锁外执行，避免阻塞 video_frame 或 stage_apply。
    fn take_decoders(&mut self) -> Vec<Weak<Mutex<Child>>> {
        self.decoders.drain(..).collect()
    }

    fn control(&mut self, source: &Value, action: &str, revision: u64) -> Vec<Weak<Mutex<Child>>> {
        self.revision = revision;
        self.volume = source["volume"].as_f64().unwrap_or(1.).clamp(0., 1.) as f32;
        self.looping = source["loop"] == true;
        if source.get("deviceName").is_some() || action == "device" {
            let device = source["deviceName"]
                .as_str()
                .filter(|n| !n.is_empty())
                .map(str::to_owned);
            if device != self.device {
                self.device = device;
                self.audio_gen += 1;
            }
        }
        let replay = self.ended && (action == "play" || (action == "loop" && self.looping));
        if matches!(action, "load" | "play" | "pause" | "stop" | "restart") {
            self.paused = source["autoplay"] == false;
        }
        let retry = action == "play" && self.error.is_some();
        if retry || replay || matches!(action, "load" | "seek" | "restart" | "stop") {
            let decoders = self.take_decoders();
            self.epoch += 1;
            self.ended = false;
            self.error = None;
            self.t = if retry {
                self.t
            } else if replay {
                self.paused = false;
                0.
            } else {
                source["startAt"].as_f64().unwrap_or_default().max(0.)
            };
            decoders
        } else {
            Vec::new()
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
        let mut state = Transport {
            decoders: Vec::new(),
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
            device: None,
            audio_gen: 0,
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
                    let result = decode(&bin, &path, offset, epoch, &weak, audible);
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
                        // 仅在未知时长或实际播到更长位置时更新，避免帧率估算偏差把准确容器时长改短。
                        if s.t > 0. && (s.duration <= 0. || s.t > s.duration) {
                            s.duration = s.t;
                        }
                    }
                }
            })
            .ok()?;
        Some(Self { frame, inner })
    }
    #[cfg(test)]
    pub fn control(&self, source: &Value, action: &str, revision: u64) {
        drop(self.control_defer(source, action, revision));
    }
    pub fn control_defer(&self, source: &Value, action: &str, revision: u64) -> CancelledDecoders {
        CancelledDecoders(self.inner.lock().control(source, action, revision))
    }
    pub fn stamp(&self, p: &mut Value) {
        let s = self.inner.lock();
        p["startAt"] = json!(s.t);
        p["autoplay"] = json!(!s.paused);
        p["restart"] = json!(false);
    }
    pub fn startup_failed(&self) -> bool {
        let s = self.inner.lock();
        s.error.is_some() && s.serial == 0
    }
    pub fn has_picture(&self) -> bool {
        self.inner.lock().serial > 0
    }
    pub fn retarget(&mut self, frame: u64) {
        self.frame = frame;
    }
    pub fn frame_id(&self) -> u64 {
        self.frame
    }
    pub fn hush(&self) {
        let mut state = self.inner.lock();
        state.paused = true;
        state.audio_gen += 1;
    }
    #[cfg(test)]
    pub fn fixture(frame: u64, error: Option<&str>, serial: u64) -> Self {
        let mut state = Transport::default();
        state.error = error.map(str::to_owned);
        state.serial = serial;
        Self {
            frame,
            inner: Arc::new(Mutex::new(state)),
        }
    }
}

struct Process(Arc<Mutex<Child>>);
impl Process {
    fn wait_success(&self) -> Result<bool, String> {
        loop {
            if let Some(status) = self.0.lock().try_wait().map_err(|e| e.to_string())? {
                return Ok(status.success());
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        let mut child = self.0.lock();
        let _ = child.kill();
        let _ = child.wait();
    }
}
fn spawn(bin: &Path, path: &str, offset: f64, args: &[&str]) -> Result<Process, String> {
    let mut cmd = Command::new(bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args(["-nostdin", "-v", "error"]);
    // 快跳 + 精确后跳（-ss 放 -i 后做 2s 内精定位），避免视频关键帧与音频帧起点偏移导致口型错位。
    let fine_seek = if offset > 2.5 {
        let coarse = (offset - 2.0).max(0.0);
        cmd.args(["-ss", &format!("{coarse:.3}")]);
        Some(offset - coarse)
    } else if offset > 0.0 {
        Some(offset)
    } else {
        None
    };
    cmd.args(["-protocol_whitelist", "file,pipe", "-i", path]);
    if let Some(fine) = fine_seek {
        cmd.args(["-ss", &format!("{fine:.3}")]);
    }
    cmd.args(args)
        .arg("pipe:1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map(|child| Process(Arc::new(Mutex::new(child))))
        .map_err(|e| format!("无法启动视频解码：{e}"))
}

fn read_frame(reader: &mut impl BufRead) -> std::io::Result<Option<Vec<u8>>> {
    // 限制异常管道的头部长度，避免无换行或无帧时无限累积。
    let mut header = reader.take(8192);
    let mut line = String::new();
    loop {
        line.clear();
        if header.read_line(&mut line)? == 0 {
            if header.limit() == 0 {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            return Ok(None);
        }
        if let Some(len) = line.strip_prefix("Content-length:") {
            let n = len
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=32 * 1024 * 1024).contains(n))
                .ok_or(std::io::ErrorKind::InvalidData)?;
            line.clear();
            header.read_line(&mut line)?;
            if line != "\r\n" && line != "\n" {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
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
    let child = spawn(
        bin,
        path,
        offset,
        &["-vn", "-ac", "2", "-ar", "48000", "-f", "s16le"],
    )?;
    let mut pcm = child.0.lock().stdout.take().ok_or("音频管道不可用")?;

    thread::Builder::new()
        .spawn(move || {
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
        })
        .map_err(|e| format!("启动音频读取失败：{e}"))?;
    Ok(child)
}

fn decode(
    bin: &Path,
    path: &str,
    offset: f64,
    epoch: u64,
    weak: &Weak<Mutex<Transport>>,
    audible: bool,
) -> Result<(), String> {
    // 预监通道限宽降帧降画质，大幅降低 4K 视频软解 CPU 占用；直播通道保持原分辨率 30fps。
    let video_args: &[&str] = if audible {
        &["-an", "-vf", "fps=30", "-q:v", "3", "-f", "mpjpeg"]
    } else {
        &["-an", "-vf", "fps=15,scale='min(960,iw)':-2", "-q:v", "5", "-f", "mpjpeg"]
    };
    let video = spawn(bin, path, offset, video_args)?;
    let fps = if audible { 30. } else { 15. };
    let mut reader = BufReader::new(video.0.lock().stdout.take().ok_or("视频管道不可用")?);
    // 独立管道让无音轨素材也可播放。PCM 预读有上限，暂停时由管道背压阻塞。
    let (tx, rx) = std::sync::mpsc::sync_channel(5);
    let audio = if audible {
        Some(audio_pipe(bin, path, offset, tx)?)
    } else {
        None
    };
    struct AudioDropGuard {
        rx: Option<std::sync::mpsc::Receiver<Vec<i16>>>,
        output: Option<(rodio::OutputStream, rodio::Sink)>,
    }
    impl Drop for AudioDropGuard {
        fn drop(&mut self) {
            // 先停 Sink 再拆 OutputStream，避免暂停态下销毁 WASAPI 流卡顿；
            // 先丢 rx 让 audio_pipe 线程立刻从 tx.send 退出并关闭管道读端。
            if let Some((_, sink)) = self.output.as_ref() {
                sink.stop();
            }
            self.output.take();
            self.rx.take();
        }
    }
    let mut audio_guard = AudioDropGuard {
        rx: Some(rx),
        output: None,
    };
    let mut audio_gen = weak.upgrade().map(|s| s.lock().audio_gen).unwrap_or(0);
    {
        let Some(shared) = weak.upgrade() else {
            return Ok(());
        };
        let mut s = shared.lock();
        if s.epoch != epoch {
            return Ok(());
        }
        s.decoders.clear();
        s.decoders.push(Arc::downgrade(&video.0));
        if let Some(pipe) = &audio {
            s.decoders.push(Arc::downgrade(&pipe.0));
        }
    }
    let mut count = 0;
    let mut next = Instant::now();
    let mut high_water_since: Option<Instant> = None;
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
            if let Some((_, sink)) = &audio_guard.output {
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
                    drop(shared);
                    if !video.wait_success()? || count == 0 {
                        return Err("视频解码失败或定位超出片尾".into());
                    }
                    let Some(shared) = weak.upgrade() else {
                        return Ok(());
                    };
                    let mut current = shared.lock();
                    if current.epoch == epoch {
                        current.t = offset + count as f64 / fps;
                    }
                    return Ok(());
                }
                s.t = offset + count as f64 / fps;
                count += 1;
                if count == 1 || next.elapsed() > Duration::from_millis(100) {
                    next = Instant::now();
                }
                next += Duration::from_secs_f64(1. / fps);
                break;
            }
            if s.paused {
                next = Instant::now() + Duration::from_secs_f64(1. / fps);
            }
            drop(s);
            drop(shared);
            thread::sleep(Duration::from_millis(4));
        }
        if audible {
            let samples = loop {
                let Some(rx) = audio_guard.rx.as_ref() else {
                    break None;
                };
                match rx.recv_timeout(Duration::from_millis(40)) {
                    Ok(samples) => break Some(samples),
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break None,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        let Some(shared) = weak.upgrade() else {
                            return Ok(());
                        };
                        if shared.lock().epoch != epoch {
                            return Ok(());
                        }
                    }
                }
            };
            if let Some(samples) = samples {
                let Some(shared) = weak.upgrade() else {
                    return Ok(());
                };
                if shared.lock().epoch != epoch {
                    return Ok(());
                }
                drop(shared);
                let (gen, device) = {
                    let Some(shared) = weak.upgrade() else {
                        return Ok(());
                    };
                    let s = shared.lock();
                    (s.audio_gen, s.device.clone())
                };
                if gen != audio_gen {
                    audio_guard.output.take();
                    audio_gen = gen;
                }
                if audio_guard.output.is_none() {
                    audio_guard.output = Some(crate::audio::video_sink(device)?);
                    next = Instant::now() + Duration::from_secs_f64(1. / 30.);
                }
                let (_, sink) = audio_guard.output.as_ref().ok_or("视频声卡不可用")?;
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
                let qlen = sink.len();
                if qlen >= 4 {
                    // 柔性时钟背压：用声卡实际消费节奏微调视频帧节拍，吸收长视频晶振频偏，避免误停。
                    let extra_ms = ((qlen - 3) as u64).min(8) * 3;
                    next += Duration::from_millis(extra_ms);
                }
                if qlen > 16 {
                    let since = high_water_since.get_or_insert_with(Instant::now);
                    if since.elapsed() > Duration::from_secs(3) {
                        return Err("视频声卡未及时消费音频，请检查输出设备".into());
                    }
                } else {
                    high_water_since = None;
                }
                sink.append(rodio::buffer::SamplesBuffer::new(2, 48000, samples));
            }
        }
    }
}

#[tauri::command]
pub async fn video_frame(
    window: tauri::WebviewWindow,
    stage: tauri::State<'_, crate::stage::Stage>,
    frame: u64,
    preview: bool,
    after: u64,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" && (preview || window.label() != "output") {
        return Err("无权读取预监".into());
    }
    if !preview {
        crate::stage::settle_live_decode(&window, frame)?;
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
    fn stalled_decoder_fixture() {
        if std::env::var_os("SP_STALLED_DECODER").is_some() {
            thread::sleep(Duration::from_secs(30));
        }
    }

    #[test]
    fn blocked_decoders_are_interrupted_on_seek_and_drop() {
        for seek in [true, false] {
            let child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "native_video::tests::stalled_decoder_fixture"])
                .env("SP_STALLED_DECODER", "1")
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let process = Process(Arc::new(Mutex::new(child)));
            let mut state = Transport::default();
            state.decoders.push(Arc::downgrade(&process.0));
            if seek {
                kill_decoders(state.control(&json!({"startAt":3}), "seek", 1));
            } else {
                drop(state);
            }
            let start = Instant::now();
            loop {
                if let Some(status) = process.0.lock().try_wait().unwrap() {
                    assert!(!status.success());
                    break;
                }
                assert!(start.elapsed() < Duration::from_secs(3));
                thread::sleep(Duration::from_millis(10));
            }
        }
    }

    #[test]
    fn play_after_decoder_error_retries_only_on_request() {
        let mut state = Transport::default();
        state.error = Some("素材丢失".into());
        state.t = 3.;
        state.paused = true;
        state.control(&json!({}), "play", 1);
        assert_eq!((state.epoch, state.t, state.paused), (1, 3., false));
        assert!(state.error.is_none());
        state.control(&json!({}), "play", 2);
        assert_eq!(state.epoch, 1);
    }

    #[test]
    fn decoder_pipe_rejects_unbounded_and_truncated_headers() {
        assert!(read_frame(&mut &vec![b'x'; 8193][..]).is_err());
        assert!(read_frame(&mut &b"Content-length: 1\r\nx"[..]).is_err());
        let mut frames = &b"Content-length: 1\r\n\r\nxContent-length: 1\n\ny"[..];
        assert_eq!(read_frame(&mut frames).unwrap().unwrap(), b"x");
        assert_eq!(read_frame(&mut frames).unwrap().unwrap(), b"y");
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

    #[test]
    fn audible_video_restart_pause_double_g_restart_does_not_hang() {
        let Some(bin) = crate::video_compat::ffmpeg_bin() else {
            eprintln!("未安装 FFmpeg，跳过解码测试");
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "stage-video-repro-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("av.mp4");
        assert!(Command::new(&bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=160x90:rate=30:duration=4",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=4",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());

        let mut source = json!({"path": path, "autoplay": true, "loop": false, "volume": 0.0, "startAt": 0});
        let live = Player::start(&source, 1, 1, true).unwrap();
        wait_for(&live, |s| s.serial > 8);

        for (i, gap_ms) in [120u64, 50, 10, 0, 180].into_iter().enumerate() {
            let base = (i as u64) * 10 + 10;
            // 重新播放
            source["startAt"] = json!(0);
            source["autoplay"] = json!(true);
            let before_restart = live.inner.lock().serial;
            live.control(&source, "restart", base + 1);
            wait_for(&live, |s| s.serial > before_restart + 5);

            // 暂停
            source["autoplay"] = json!(false);
            live.control(&source, "pause", base + 2);
            thread::sleep(Duration::from_millis(250));

            // gg 重新播放：第一下 G -> play，紧接着第二下 G -> restart
            source["autoplay"] = json!(true);
            live.control(&source, "play", base + 3);
            if gap_ms > 0 {
                thread::sleep(Duration::from_millis(gap_ms));
            }
            source["startAt"] = json!(0);
            source["autoplay"] = json!(true);
            let before_gg = live.inner.lock().serial;
            live.control(&source, "restart", base + 4);
            wait_for(&live, |s| s.serial > before_gg + 8 && !s.paused && s.t > 0.1);
        }

        drop(live);
        thread::sleep(Duration::from_millis(150));
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn preview_clock_follows_fifteen_fps_media_time() {
        let Some(bin) = crate::video_compat::ffmpeg_bin() else {
            eprintln!("未安装 FFmpeg，跳过解码测试");
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "stage-preview-clock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("preview.mp4");
        assert!(Command::new(bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=64x48:rate=30",
                "-t",
                "3",
                "-c:v",
                "mpeg4"
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let source = json!({"path":path,"autoplay":true,"loop":false,"volume":0.0});
        let pv = Player::start(&source, 2, 2, false).unwrap();
        wait_for(&pv, |s| s.serial > 0);
        let started = Instant::now();
        thread::sleep(Duration::from_millis(1200));
        let t = pv.inner.lock().t;
        let wall = started.elapsed().as_secs_f64();
        drop(pv);
        thread::sleep(Duration::from_millis(150));
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
        assert!(
            t > wall * 0.6 && t < wall * 1.4,
            "预监时钟偏离墙钟：t={t:.3} wall={wall:.3}"
        );
    }

    #[test]
    fn device_change_keeps_video_decoder_running() {
        let Some(bin) = crate::video_compat::ffmpeg_bin() else {
            eprintln!("未安装 FFmpeg，跳过解码测试");
            return;
        };
        let dir = std::env::temp_dir().join(format!(
            "stage-video-device-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("av.mp4");
        assert!(Command::new(&bin)
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:size=160x90:rate=30:duration=4",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=4",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let mut source = json!({"path": path, "autoplay": true, "loop": false, "volume": 0.0, "startAt": 0});
        let live = Player::start(&source, 1, 1, true).unwrap();
        wait_for(&live, |s| s.serial > 6);
        let (serial, epoch) = {
            let s = live.inner.lock();
            (s.serial, s.epoch)
        };
        source["deviceName"] = json!("stage-video-missing-device");
        live.control(&source, "device", 2);
        assert_eq!(live.inner.lock().audio_gen, 1);
        // 无效声卡名会回退或失败，但解码世代不能因此重开。
        let started = Instant::now();
        loop {
            let s = live.inner.lock();
            if s.serial > serial + 4 && s.epoch == epoch {
                break;
            }
            if s.error.is_some() {
                break;
            }
            drop(s);
            assert!(started.elapsed() < Duration::from_secs(3));
            thread::sleep(Duration::from_millis(20));
        }
        {
            let s = live.inner.lock();
            assert_eq!(s.epoch, epoch);
            assert!(s.error.is_none(), "{:?}", s.error);
            assert!(s.serial > serial, "换声卡后画面停住了");
        }
        drop(live);
        thread::sleep(Duration::from_millis(150));
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }
}
