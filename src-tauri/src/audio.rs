use rodio::{OutputStream, OutputStreamHandle, Sink, Source};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

use cpal::traits::{DeviceTrait, HostTrait};

use crate::audio_decode::SymFileSource;

/// 一阶低通状态（可串联成更陡的滚降）
#[derive(Clone, Copy, Default)]
struct OnePoleLp {
    a: f32,
    z: f32,
}

impl OnePoleLp {
    fn new(fc: f32, sr: f32) -> Self {
        let a = 1.0 - (-2.0 * std::f32::consts::PI * fc / sr.max(1.0)).exp();
        Self {
            a: a.clamp(0.0005, 0.5),
            z: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        self.z += self.a * (x - self.z);
        self.z
    }

    fn reset(&mut self) {
        self.z = 0.0;
    }
}

/// 立体声消人声闸门：始终包一层，运行时用 AtomicBool 无缝开关（不重开解码）。
///
/// 强力三刀：
/// 1) 中置只保留 ~95Hz 以下低音（人声带中置全部丢掉）
/// 2) 伴奏走侧链 (L−R)，有人声时按包络压侧链（打掉混响/叠轨泄漏）
/// 3) 再减一刀中置人声带，收残留
struct VocalCancelGate<S> {
    input: S,
    channels: u16,
    pending: Option<f32>,
    enabled: Arc<AtomicBool>,
    bass_lp: [OnePoleLp; 4],
    vocal_hp: [OnePoleLp; 3],
    vocal_lp: [OnePoleLp; 3],
    /// 侧链里人声频段（宽声像人声/混响）
    side_hp: [OnePoleLp; 2],
    side_lp: [OnePoleLp; 2],
    env: f32,
    env_atk: f32,
    env_rel: f32,
}

impl<S> VocalCancelGate<S>
where
    S: Source<Item = f32>,
{
    fn new(input: S, enabled: Arc<AtomicBool>) -> Self {
        let channels = input.channels();
        let sr = input.sample_rate().max(1) as f32;
        // 包络：起音快、释放稍慢，跟人声句切
        let env_atk = 1.0 - (-1.0 / (0.003 * sr)).exp();
        let env_rel = 1.0 - (-1.0 / (0.12 * sr)).exp();
        Self {
            input,
            channels,
            pending: None,
            enabled,
            bass_lp: [
                OnePoleLp::new(95.0, sr),
                OnePoleLp::new(95.0, sr),
                OnePoleLp::new(95.0, sr),
                OnePoleLp::new(95.0, sr),
            ],
            vocal_hp: [
                OnePoleLp::new(110.0, sr),
                OnePoleLp::new(110.0, sr),
                OnePoleLp::new(110.0, sr),
            ],
            vocal_lp: [
                OnePoleLp::new(7500.0, sr),
                OnePoleLp::new(7500.0, sr),
                OnePoleLp::new(7500.0, sr),
            ],
            side_hp: [OnePoleLp::new(250.0, sr), OnePoleLp::new(250.0, sr)],
            side_lp: [OnePoleLp::new(5000.0, sr), OnePoleLp::new(5000.0, sr)],
            env: 0.0,
            env_atk: env_atk.clamp(0.01, 0.5),
            env_rel: env_rel.clamp(0.0001, 0.05),
        }
    }

    #[inline]
    fn steep_lp(filt: &mut [OnePoleLp], x: f32) -> f32 {
        let mut y = x;
        for f in filt.iter_mut() {
            y = f.process(y);
        }
        y
    }

    #[inline]
    fn steep_hp(filt: &mut [OnePoleLp], x: f32) -> f32 {
        x - Self::steep_lp(filt, x)
    }

    #[inline]
    fn bandpass(hp: &mut [OnePoleLp], lp: &mut [OnePoleLp], x: f32) -> f32 {
        Self::steep_lp(lp, Self::steep_hp(hp, x))
    }
}

impl<S> Iterator for VocalCancelGate<S>
where
    S: Source<Item = f32>,
{
    type Item = f32;

    fn next(&mut self) -> Option<Self::Item> {
        if self.channels < 2 {
            return self.input.next();
        }
        if let Some(s) = self.pending.take() {
            return Some(s);
        }
        let l = self.input.next()?;
        let r = self.input.next().unwrap_or(l);
        if self.enabled.load(Ordering::Relaxed) {
            let mid = (l + r) * 0.5;
            let side = (l - r) * 0.5;

            let bass = Self::steep_lp(&mut self.bass_lp, mid);
            let vocal = Self::bandpass(&mut self.vocal_hp, &mut self.vocal_lp, mid);

            // 人声包络 → 有唱时强压侧链（混响/和声常在侧链）
            let v = vocal.abs();
            if v > self.env {
                self.env += self.env_atk * (v - self.env);
            } else {
                self.env += self.env_rel * (v - self.env);
            }
            // env 约 0~0.4 常见；放大后钳位
            let vocal_amt = (self.env * 5.0).clamp(0.0, 1.0);
            // 有人声时侧链可压到 12%，句间恢复
            let duck = 0.12 + 0.88 * (1.0 - vocal_amt);

            // 侧链再拆：人声频段跟包络强压；其它频段只轻压，保住吉他/键盘声像
            let side_v = Self::bandpass(&mut self.side_hp, &mut self.side_lp, side);
            let side_else = side - side_v;
            let side_out = side_else * (0.55 + 0.80 * duck) + side_v * (0.05 + 0.40 * duck);

            // 中置人声不进总线；再减一刀收残留
            let out_l = (bass * 1.7 + side_out * 1.25 - vocal * 1.0).clamp(-1.0, 1.0);
            let out_r = (bass * 1.7 - side_out * 1.25 - vocal * 1.0).clamp(-1.0, 1.0);
            self.pending = Some(out_r);
            Some(out_l)
        } else {
            let mid = (l + r) * 0.5;
            let side = (l - r) * 0.5;
            let _ = Self::steep_lp(&mut self.bass_lp, mid);
            let _ = Self::bandpass(&mut self.vocal_hp, &mut self.vocal_lp, mid);
            let _ = Self::bandpass(&mut self.side_hp, &mut self.side_lp, side);
            self.env *= 0.995;
            self.pending = Some(r);
            Some(l)
        }
    }
}

impl<S> Source for VocalCancelGate<S>
where
    S: Source<Item = f32>,
{
    fn current_frame_len(&self) -> Option<usize> {
        self.input.current_frame_len()
    }

    fn channels(&self) -> u16 {
        self.channels.max(1)
    }

    fn sample_rate(&self) -> u32 {
        self.input.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.input.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        self.pending = None;
        self.env = 0.0;
        for f in &mut self.bass_lp {
            f.reset();
        }
        for f in &mut self.vocal_hp {
            f.reset();
        }
        for f in &mut self.vocal_lp {
            f.reset();
        }
        for f in &mut self.side_hp {
            f.reset();
        }
        for f in &mut self.side_lp {
            f.reset();
        }
        self.input.try_seek(pos)
    }
}

/// 枚举当前主机的输出设备（过滤掉纯输入设备）
fn output_devices(host: &cpal::Host) -> Result<Vec<cpal::Device>, String> {
    Ok(host
        .devices()
        .map_err(|e| e.to_string())?
        .filter(|d| {
            d.supported_output_configs()
                .map(|mut f| f.next().is_some())
                .unwrap_or(false)
        })
        .collect())
}

#[derive(Serialize, Clone)]
pub struct AudioDeviceInfo {
    pub index: usize,
    pub name: String,
    pub is_default: bool,
}

#[derive(Serialize, Clone)]
pub struct AudioState {
    #[serde(skip)]
    preview_clock: Option<(std::time::Instant, Option<f64>)>,
    pub repeat_at: Option<f64>,
    pub session: u64,
    pub volume: f32,
    #[serde(skip)]
    device: DeviceReq,
    pub exists: bool,
    pub playing: bool,
    pub paused: bool,
    pub position: f64,
    /// 当前已加载的音频路径（用于前端判断 resume 还是切歌重播）
    pub path: Option<String>,
    pub vocal_cancel: bool,
}

/// 播放结束事件：带上结束的是哪首，前端据此忽略「刚手动换歌、旧歌才报结束」的迟到事件
#[derive(Serialize, Clone)]
struct EndedPayload {
    session: u64,
    path: Option<String>,
}

/// 声卡选择：优先按名称（插拔 USB 声卡后序号会变），旧版只存了序号时按序号
#[derive(Clone, PartialEq, Default)]
struct DeviceReq {
    name: Option<String>,
    index: Option<usize>,
}

enum AudioCmd {
    Repeat(Option<f64>),
    Play {
        repeat_at: Option<f64>,
        session: u64,
        path: String,
        device: DeviceReq,
        start_at: Option<f64>,
        vocal_cancel: bool,
        /// 起播目标音量（渐起时传 0，避免先按旧音量响一下）
        volume: Option<f32>,
        /// 打开后停在暂停状态（暂停中换声卡 / 切伴奏不漏声）
        start_paused: bool,
        reply: Sender<Result<(), String>>,
    },
    Pause,
    Resume,
    Stop(u64),
    Volume(f32),
    Seek {
        t: f64,
        reply: Sender<Result<(), String>>,
    },
    SetVocalCancel(bool),
    State {
        reply: Sender<AudioState>,
    },
}

/// 音频控制句柄（管理到 Tauri 全局状态）
pub struct AudioHandle {
    tx: Mutex<Sender<AudioCmd>>,
    /// 用户音量（f32 bits）。音频线程 panic 重启后据此恢复音量，而不是重置回 100%
    #[allow(dead_code)]
    volume: Arc<AtomicU32>,
}

impl AudioHandle {
    pub fn new(app: AppHandle) -> Self {
        let (tx, rx) = channel();
        let volume = Arc::new(AtomicU32::new(1.0f32.to_bits()));
        let volume_thread = Arc::clone(&volume);
        std::thread::spawn(move || {
            // 音频线程守护：解码/设备异常导致 panic 时重启循环，而不是让整个演出程序退出。
            // 连续 panic 按次退避（200ms → 最长 2s），避免“崩→重启→崩”固定节奏空转；
            // 结束事件只发第一次，避免前端把每次重启都当成“放完了切下一首”
            let mut panics: u32 = 0;
            loop {
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    run_loop(&rx, &app, &volume_thread)
                }));
                match r {
                    Ok(()) => break, // 通道关闭，正常退出
                    Err(_) => {
                        panics += 1;
                        if panics == 1 {
                            let _ = app.emit("sp-audio-error", "音频引擎异常，已重启");
                        }
                        std::thread::sleep(Duration::from_millis(200 * u64::from(panics.min(10))));
                    }
                }
            }
        });
        AudioHandle {
            tx: Mutex::new(tx),
            volume,
        }
    }

    /// 发送命令；锁中毒时仍取出 Sender（Sender 本身无可破坏的状态）
    fn send(&self, cmd: AudioCmd) -> Result<(), String> {
        self.tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .send(cmd)
            .map_err(|e| e.to_string())
    }
}

/// 解析当前请求实际会落到的物理设备名（用于检测 USB/HDMI 拔出或系统默认设备切换）
fn resolve_target_device_name(dev: &DeviceReq) -> Option<String> {
    let host = cpal::default_host();
    if let Some(name) = &dev.name {
        if let Ok(list) = output_devices(&host) {
            if list
                .into_iter()
                .any(|d| d.name().map(|n| n == *name).unwrap_or(false))
            {
                return Some(name.clone());
            }
        }
    } else if let Some(idx) = dev.index {
        if let Ok(list) = output_devices(&host) {
            if let Some(d) = list.into_iter().nth(idx) {
                if let Ok(n) = d.name() {
                    return Some(n);
                }
            }
        }
    }
    host.default_output_device().and_then(|d| d.name().ok())
}

/// 打开输出设备。返回 (stream, handle, 是否回落到了系统默认, 实际打开的设备名)。
/// 指定的声卡找不到 / 打不开时回落默认设备，而不是整场放不出声。
fn open_stream(
    dev: &DeviceReq,
) -> Result<(OutputStream, OutputStreamHandle, bool, Option<String>), String> {
    let host = cpal::default_host();
    let wanted = dev.name.is_some() || dev.index.is_some();
    if wanted {
        let found = output_devices(&host).ok().and_then(|list| match &dev.name {
            Some(name) => list
                .into_iter()
                .find(|d| d.name().map(|n| n == *name).unwrap_or(false)),
            None => dev.index.and_then(|i| list.into_iter().nth(i)),
        });
        if let Some(d) = found {
            let actual = d.name().ok();
            if let Ok((s, h)) = OutputStream::try_from_device(&d) {
                return Ok((s, h, false, actual));
            }
        }
    }
    let def_name = host.default_output_device().and_then(|d| d.name().ok());
    let (s, h) = OutputStream::try_default().map_err(|e| format!("无法打开默认音频设备: {e}"))?;
    Ok((s, h, wanted, def_name))
}

type Decoded = rodio::source::SamplesConverter<SymFileSource, f32>;

/// 打开并定位音源（不碰输出设备）。失败时给中文原因，正在放的歌不受影响。
/// 关键：先原生 seek，再包消人声闸门（避免仅伴奏时逐采样跳还做中置消除）。
/// 解码走 SymFileSource（File + byte_len），可播微信/网易云常见的「moov 在尾」m4a。
fn open_source(path: &str, target_sec: f64) -> Result<(Decoded, f64), String> {
    let mut decoder = SymFileSource::open(path)?;

    // 非有限值（inf/NaN）或离谱大的目标位置会让 Duration::from_secs_f64 panic，
    // 直接把音频线程炸重启、演出中断；这里统一拦下
    let target = if target_sec.is_finite() {
        target_sec.max(0.0).min(86_400.0)
    } else {
        0.0
    };
    let mut offset = 0.0;
    let mut need_skip = false;
    if target > 0.05 {
        if decoder.try_seek(Duration::from_secs_f64(target)).is_ok() {
            offset = target;
        } else {
            need_skip = true;
        }
    }

    let mut decoded = decoder.convert_samples::<f32>();
    // 兜底逐采样跳：必须在消人声闸门之前，否则仅伴奏会把每个丢弃采样都算一遍
    if need_skip {
        let sr = decoded.sample_rate().max(1) as f64;
        let ch = decoded.channels().max(1) as f64;
        let left = (target * sr * ch).round() as usize;
        let _ = (&mut decoded).take(left).count();
        offset = target;
    }
    Ok((decoded, offset))
}

/// 建 Sink 并挂上音源；音量从 0 起，由调用方决定渐起或保持暂停
fn make_sink(
    h: &OutputStreamHandle,
    src: Decoded,
    vocal_cancel: bool,
) -> Result<(Sink, Arc<AtomicBool>), String> {
    let flag = Arc::new(AtomicBool::new(vocal_cancel));
    let gated = VocalCancelGate::new(src, Arc::clone(&flag));
    let sk = Sink::try_new(h).map_err(|e| format!("无法创建播放通道: {e}"))?;
    sk.set_volume(0.0);
    sk.append(gated);
    Ok((sk, flag))
}

/// 防咔哒的短渐变时长
const FADE_MS: u64 = 40;

/// 渐变音量（阻塞音频线程几十毫秒）。rodio 每 5ms 读一次音量，按 5ms 一档走
fn ramp(sk: &Sink, from: f32, to: f32, ms: u64) {
    let n = (ms / 5).max(1);
    for i in 1..=n {
        let v = from + (to - from) * (i as f32 / n as f32);
        sk.set_volume(v.clamp(0.0, 1.0));
        std::thread::sleep(Duration::from_millis(5));
    }
    sk.set_volume(to.clamp(0.0, 1.0));
}

/// 正在出声时先渐弱到 0 再暂停 / 丢弃 / 跳转，避免硬切的爆音
fn fade_out(sk: &Sink) {
    if sk.is_paused() || sk.empty() || sk.volume() <= 0.0001 {
        sk.set_volume(0.0);
        return;
    }
    ramp(sk, sk.volume(), 0.0, FADE_MS);
    // 等最后一档 0 音量被音频回调读到
    std::thread::sleep(Duration::from_millis(12));
}

/// 音频专用线程：持有 OutputStream（非 Send/Sync，必须驻留单线程）
fn run_loop(rx: &std::sync::mpsc::Receiver<AudioCmd>, app: &AppHandle, vol_store: &AtomicU32) {
    let mut session = 0;
    let mut repeat_at: Option<f64> = None;
    let mut stream: Option<OutputStream> = None;
    let mut handle: Option<OutputStreamHandle> = None;
    let mut bound_device: Option<DeviceReq> = None;
    let mut bound_actual_name: Option<String> = None;
    let mut sink: Option<Sink> = None;
    let mut current_path: Option<String> = None;
    let mut vocal_flag: Option<Arc<AtomicBool>> = None;
    // 重启时从共享状态恢复用户音量（拦截 NaN / Inf）
    let raw_init_vol = f32::from_bits(vol_store.load(Ordering::Relaxed));
    let mut last_volume = if raw_init_vol.is_finite() {
        raw_init_vol.clamp(0.0, 1.0)
    } else {
        1.0
    };
    // 解码器预定位后，Sink 内部计时从 0 起，需加上此前缀偏移
    let mut position_offset: f64 = 0.0;

    loop {
        // 检测播放结束
        let ended = sink
            .as_ref()
            .map(|s| !s.is_paused() && s.empty())
            .unwrap_or(false);
        if ended {
            // 原生单曲循环沿用同一会话。播完即停和列表续播仍由前端按节目单决定。
            if let (Some(at), Some(path), Some(h)) =
                (repeat_at, current_path.as_deref(), handle.as_ref())
            {
                let cancel = vocal_flag
                    .as_ref()
                    .is_some_and(|f| f.load(Ordering::Relaxed));
                let replay = open_source(path, at).and_then(|(src, offset)| {
                    let (sk, flag) = make_sink(h, src, cancel)?;
                    position_offset = offset;
                    vocal_flag = Some(flag);
                    sk.set_volume(last_volume);
                    sk.play();
                    sink = Some(sk);
                    Ok(())
                });
                if replay.is_err() {
                    let _ = app.emit("sp-audio-error", "单曲循环无法重新打开音频");
                    repeat_at = None;
                    sink = None;
                    current_path = None;
                    vocal_flag = None;
                }
            } else {
                repeat_at = None;
                sink = None;
                let path = current_path.take();
                vocal_flag = None;
                position_offset = 0.0;
                // 保留输出流，下一首起播更快
                let _ = app.emit("sp-audio-ended", EndedPayload { path, session });
            }
        }

        let cmd = match rx.recv_timeout(Duration::from_millis(if repeat_at.is_some() {
            25
        } else {
            200
        })) {
            Ok(c) => c,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };

        match cmd {
            AudioCmd::Repeat(at) => repeat_at = at,
            AudioCmd::Play {
                repeat_at: next_repeat,
                session: next_session,
                path,
                device,
                start_at,
                vocal_cancel,
                volume,
                start_paused,
                reply,
            } => {
                // 单条命令 catch_unwind：解码器 panic 时仍回传错误，避免前端收到
                // 「receiving on a closed channel」；外层 run_loop 仍会重启引擎。
                let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let at = start_at.unwrap_or(0.0).max(0.0);
                    // 先把新文件打开、定位好：文件丢失 / 格式不支持时，正在放的歌继续放
                    let (src, mut offset) = open_source(&path, at)?;
                    if let Some(v) = volume {
                        if v.is_finite() {
                            last_volume = v.clamp(0.0, 1.0);
                            vol_store.store(last_volume.to_bits(), Ordering::Relaxed);
                        }
                    }
                    if let Some(old) = sink.take() {
                        fade_out(&old);
                    }
                    current_path = None;
                    vocal_flag = None;
                    position_offset = 0.0;
                    // 同声卡复用 OutputStream，但先检查目标物理设备是否被拔出或系统默认设备已热切
                    let expected_actual = resolve_target_device_name(&device);
                    let device_changed = bound_device.as_ref() != Some(&device)
                        || (expected_actual.is_some() && bound_actual_name != expected_actual);
                    if handle.is_none() || device_changed {
                        handle = None;
                        stream = None;
                        let (s, h, fell_back, actual_name) = open_stream(&device)?;
                        stream = Some(s);
                        handle = Some(h);
                        bound_device = Some(device.clone());
                        bound_actual_name = actual_name;
                        if fell_back {
                            let label = device
                                .name
                                .clone()
                                .or(device.index.map(|i| format!("第 {} 个声卡", i + 1)))
                                .unwrap_or_default();
                            let _ = app.emit("sp-audio-device-fallback", label);
                        }
                    }
                    let mut built = handle
                        .as_ref()
                        .ok_or_else(|| "音频输出未就绪".to_string())
                        .and_then(|h| make_sink(h, src, vocal_cancel));
                    if built.is_err() {
                        // 旧输出流句柄可能因热插拔/睡眠失效：重开输出流再试一次
                        handle = None;
                        stream = None;
                        let (s, h, fell_back, actual_name) = open_stream(&device)?;
                        stream = Some(s);
                        handle = Some(h);
                        bound_device = Some(device.clone());
                        bound_actual_name = actual_name;
                        if fell_back {
                            let label = device
                                .name
                                .clone()
                                .or(device.index.map(|i| format!("第 {} 个声卡", i + 1)))
                                .unwrap_or_default();
                            let _ = app.emit("sp-audio-device-fallback", label);
                        }
                        let (src2, offset2) = open_source(&path, at)?;
                        offset = offset2;
                        built = make_sink(handle.as_ref().unwrap(), src2, vocal_cancel);
                    }
                    let (sk, flag) = built?;
                    if start_paused {
                        sk.pause();
                    } else {
                        sk.play();
                        ramp(&sk, 0.0, last_volume, FADE_MS);
                    }
                    sink = Some(sk);
                    session = next_session;
                    repeat_at = next_repeat;
                    current_path = Some(path);
                    vocal_flag = Some(flag);
                    position_offset = offset;
                    Ok(())
                }))
                .unwrap_or_else(|_| {
                    // panic 时上面可能已 take 掉 sink：清干净，让下次播放重建
                    sink = None;
                    current_path = None;
                    vocal_flag = None;
                    position_offset = 0.0;
                    Err("音频引擎异常，已自动恢复，请再点一次播放".into())
                });
                let _ = reply.send(res);
            }
            AudioCmd::Pause => {
                if let Some(sk) = sink.as_ref() {
                    fade_out(sk);
                    sk.pause();
                }
            }
            AudioCmd::Resume => {
                if let Some(sk) = sink.as_ref() {
                    if sk.is_paused() {
                        sk.set_volume(0.0);
                        sk.play();
                        ramp(sk, 0.0, last_volume, FADE_MS);
                    } else {
                        sk.set_volume(last_volume);
                    }
                }
            }
            AudioCmd::Stop(id) => {
                session = id;
                repeat_at = None;
                if let Some(old) = sink.take() {
                    fade_out(&old);
                }
                current_path = None;
                vocal_flag = None;
                position_offset = 0.0;
                // 保留 stream/handle，下次播放更顺
            }
            AudioCmd::Volume(v) => {
                if !v.is_finite() {
                    continue;
                }
                last_volume = v.clamp(0.0, 1.0);
                vol_store.store(last_volume.to_bits(), Ordering::Relaxed);
                // 暂停中保持 0，续播时再渐起到目标
                if let Some(sk) = sink.as_ref() {
                    if !sk.is_paused() {
                        sk.set_volume(last_volume);
                    }
                }
            }
            AudioCmd::Seek { t, reply } => {
                let target = if t.is_finite() { t.max(0.0) } else { 0.0 };
                let path = current_path.clone();
                let cancel = vocal_flag
                    .as_ref()
                    .map(|f| f.load(Ordering::Relaxed))
                    .unwrap_or(false);
                let was_paused = sink.as_ref().map(|s| s.is_paused()).unwrap_or(false);
                let res = if let Some(path) = path {
                    // 设备被拔出/默认声卡切换后，rodio::Sink::try_seek 会因回调停止而永久死锁，
                    // 先检查当前绑定的物理设备是否仍在，不在则直接走重开设备路径
                    let dev_req = bound_device.clone().unwrap_or_default();
                    let cur_actual = resolve_target_device_name(&dev_req);
                    let device_stale = cur_actual.is_some() && bound_actual_name != cur_actual;
                    // 跳转前渐弱，跳完再渐起，避免爆破音
                    if !device_stale {
                        if let Some(sk) = sink.as_ref() {
                            fade_out(sk);
                        }
                    }
                    // 1) 原地 try_seek（Symphonia 通常数毫秒）
                    let mut ok = false;
                    if !device_stale {
                        if let Some(sk) = sink.as_ref() {
                            if sk.try_seek(Duration::from_secs_f64(target)).is_ok() {
                                position_offset = 0.0;
                                if !was_paused {
                                    ramp(sk, 0.0, last_volume, FADE_MS);
                                }
                                ok = true;
                            }
                        }
                    }
                    if ok {
                        Ok(())
                    } else {
                        // 2) 重开：Decoder 先 seek 再包消人声（仅伴奏不再拖慢跳转）
                        match open_source(&path, target) {
                            Err(e) => {
                                // 文件读不了：原 sink 还在就恢复音量继续放
                                if !device_stale {
                                    if let Some(sk) = sink.as_ref() {
                                        if !was_paused {
                                            ramp(sk, 0.0, last_volume, FADE_MS);
                                        }
                                    }
                                }
                                Err(e)
                            }
                            Ok((src, offset)) => {
                                sink = None;
                                if device_stale {
                                    handle = None;
                                    stream = None;
                                }
                                let mut built = handle
                                    .as_ref()
                                    .ok_or_else(|| "音频输出未就绪".to_string())
                                    .and_then(|h| make_sink(h, src, cancel));
                                if built.is_err() {
                                    // 设备句柄失效：重开设备后再试一次
                                    built = open_stream(&dev_req).and_then(
                                        |(s, h, fell_back, actual_name)| {
                                            stream = Some(s);
                                            handle = Some(h);
                                            bound_actual_name = actual_name;
                                            if fell_back {
                                                let label = dev_req
                                                    .name
                                                    .clone()
                                                    .or(dev_req
                                                        .index
                                                        .map(|i| format!("第 {} 个声卡", i + 1)))
                                                    .unwrap_or_default();
                                                let _ = app.emit("sp-audio-device-fallback", label);
                                            }
                                            let (src2, _) = open_source(&path, target)?;
                                            make_sink(handle.as_ref().unwrap(), src2, cancel)
                                        },
                                    );
                                }
                                match built {
                                    Ok((sk, flag)) => {
                                        if was_paused {
                                            sk.pause();
                                        } else {
                                            sk.play();
                                            ramp(&sk, 0.0, last_volume, FADE_MS);
                                        }
                                        sink = Some(sk);
                                        vocal_flag = Some(flag);
                                        position_offset = offset;
                                        Ok(())
                                    }
                                    Err(e) => {
                                        current_path = None;
                                        vocal_flag = None;
                                        Err(e)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    Err("没有正在播放的音频".into())
                };
                let _ = reply.send(res);
            }
            AudioCmd::SetVocalCancel(on) => {
                if let Some(flag) = vocal_flag.as_ref() {
                    flag.store(on, Ordering::Relaxed);
                }
            }
            AudioCmd::State { reply } => {
                let vocal_cancel = vocal_flag
                    .as_ref()
                    .map(|f| f.load(Ordering::Relaxed))
                    .unwrap_or(false);
                let st = match sink.as_ref() {
                    Some(sk) => AudioState {
                        preview_clock: None,
                        repeat_at,
                        session,
                        volume: last_volume,
                        device: bound_device.clone().unwrap_or_default(),
                        exists: true,
                        playing: !sk.empty() && !sk.is_paused(),
                        paused: sk.is_paused(),
                        position: sk.get_pos().as_secs_f64() + position_offset,
                        path: current_path.clone(),
                        vocal_cancel,
                    },
                    None => AudioState {
                        preview_clock: None,
                        repeat_at,
                        session,
                        volume: last_volume,
                        device: bound_device.clone().unwrap_or_default(),
                        exists: false,
                        playing: false,
                        paused: false,
                        position: 0.0,
                        path: None,
                        vocal_cancel: false,
                    },
                };
                let _ = reply.send(st);
            }
        }
    }
}

/// 枚举系统音频输出设备（声卡）；放到阻塞线程池避免 WASAPI/蓝牙枚举卡住 tokio worker
#[tauri::command]
pub async fn list_audio_output_devices() -> Result<Vec<AudioDeviceInfo>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let host = cpal::default_host();
        let default_name = host.default_output_device().and_then(|d| d.name().ok());
        let mut devices = Vec::new();
        for (i, d) in output_devices(&host)?.into_iter().enumerate() {
            let name = d.name().unwrap_or_else(|_| format!("设备 {}", i + 1));
            let is_default = default_name.as_ref().map(|n| *n == name).unwrap_or(false);
            devices.push(AudioDeviceInfo {
                index: i,
                name,
                is_default,
            });
        }
        Ok(devices)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 静音预监保存待切出的起点和参数，绝不向直播 Sink 发送试听操作。
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    pub bus: String,
    pub action: String,
    pub session: u64,
    path: Option<String>,
    device_name: Option<String>,
    device_index: Option<usize>,
    start_at: Option<f64>,
    vocal_cancel: Option<bool>,
    volume: Option<f32>,
    paused: Option<bool>,
    v: Option<f32>,
    t: Option<f64>,
    on: Option<bool>,
    repeat_at: Option<f64>,
}

impl AudioState {
    // 预监只读音轨元数据，用单调时钟走时，不打开第二个扬声器或驱动节目单续播。
    pub fn prepare_preview(&mut self) -> Result<(), String> {
        let duration = match self.path.as_deref() {
            Some(path) => SymFileSource::open(path)?
                .total_duration()
                .map(|d| d.as_secs_f64()),
            None => None,
        };
        self.preview_clock = Some((std::time::Instant::now(), duration));
        Ok(())
    }

    pub fn tick(&mut self) {
        let Some((at, duration)) = &mut self.preview_clock else {
            return;
        };
        let now = std::time::Instant::now();
        if self.playing {
            self.position += now.duration_since(*at).as_secs_f64();
            if let Some(end) = *duration {
                if self.position >= end {
                    if let Some(start) = self.repeat_at.filter(|t| *t < end) {
                        self.position = start + (self.position - end) % (end - start);
                    } else {
                        self.position = end;
                        self.paused = true;
                        self.playing = false;
                    }
                }
            }
        }
        *at = now;
    }

    pub fn edit(&mut self, e: &Edit, revision: u64) -> Result<(), String> {
        if e.session != self.session {
            return Err("音频已切换".into());
        }
        let position = |t: Option<f64>| {
            t.filter(|v| (0.0..=86400.0).contains(v))
                .ok_or("音频位置无效")
        };
        let volume = |v: Option<f32>| v.filter(|v| (0.0..=1.0).contains(v)).ok_or("音量无效");
        match e.action.as_str() {
            "play" => {
                let path = e
                    .path
                    .as_ref()
                    .filter(|s| !s.is_empty())
                    .ok_or("缺少音频路径")?;
                self.repeat_at = e.repeat_at.map(|t| position(Some(t))).transpose()?;
                self.position = position(e.start_at.or(Some(0.)))?;
                self.volume = volume(e.volume.or(Some(self.volume)))?;
                self.device = DeviceReq {
                    name: e.device_name.clone().filter(|n| !n.is_empty()),
                    index: e.device_index,
                };
                self.path = Some(path.clone());
                self.exists = true;
                self.paused = e.paused.unwrap_or(false);
                self.vocal_cancel = e.vocal_cancel.unwrap_or(false);
                self.session = revision;
            }
            "stop" => {
                self.repeat_at = None;
                self.path = None;
                self.position = 0.;
                self.exists = false;
                self.paused = false;
                self.session = revision;
            }
            "repeat" if self.exists => {
                self.repeat_at = e.repeat_at.map(|t| position(Some(t))).transpose()?
            }
            "set_volume" => self.volume = volume(e.v)?,
            "seek" if self.exists => self.position = position(e.t)?,
            "pause" | "resume" if self.exists => self.paused = e.action == "pause",
            "set_vocal_cancel" if self.exists => self.vocal_cancel = e.on.ok_or("缺少伴奏开关")?,
            _ => return Err("音频未加载或操作无效".into()),
        }
        self.playing = self.exists && !self.paused;
        Ok(())
    }
}

impl AudioHandle {
    pub fn snapshot(&self) -> Result<AudioState, String> {
        let (reply, rx) = channel();
        self.send(AudioCmd::State { reply })?;
        rx.recv_timeout(Duration::from_secs(7))
            .map_err(|_| "音频引擎响应超时".into())
    }

    // 由 stage 在 blocking 线程串行调用。查询作为队列屏障，收到后才确认执行。
    pub fn execute(&self, state: &AudioState, action: &str) -> Result<AudioState, String> {
        let (reply, rx) = channel();
        match action {
            "play" => {
                self.send(AudioCmd::Play {
                    repeat_at: state.repeat_at,
                    session: state.session,
                    path: state.path.clone().ok_or("音频路径为空")?,
                    device: state.device.clone(),
                    start_at: Some(state.position),
                    vocal_cancel: state.vocal_cancel,
                    volume: Some(state.volume),
                    start_paused: state.paused,
                    reply,
                })?;
                rx.recv_timeout(Duration::from_secs(7))
                    .map_err(|_| "音频加载响应超时")??;
            }
            "seek" => {
                self.send(AudioCmd::Seek {
                    t: state.position,
                    reply,
                })?;
                rx.recv_timeout(Duration::from_secs(7))
                    .map_err(|_| "音频定位响应超时")??;
            }
            "pause" => self.send(AudioCmd::Pause)?,
            "resume" => self.send(AudioCmd::Resume)?,
            "stop" => {
                self.send(AudioCmd::Stop(state.session))?;
                // 切出空轨时也要提交预监推子。先停旧轨，避免改变淡出音量。
                self.send(AudioCmd::Volume(state.volume))?;
            }
            "repeat" => self.send(AudioCmd::Repeat(state.repeat_at))?,
            "set_volume" => self.send(AudioCmd::Volume(state.volume))?,
            "set_vocal_cancel" => self.send(AudioCmd::SetVocalCancel(state.vocal_cancel))?,
            _ => return Err("无效音频操作".into()),
        }
        self.snapshot()
    }
}

#[tauri::command]
pub async fn audio_state(
    window: tauri::WebviewWindow,
    h: State<'_, AudioHandle>,
    stage: State<'_, crate::stage::Stage>,
) -> Result<AudioState, String> {
    if window.label() != "main" {
        return Err("仅主控可读音频".into());
    }
    if let Some(mut preview) = stage.0.lock().audio_preview.clone() {
        preview.tick();
        return Ok(preview);
    }
    let (reply, rx) = channel();
    h.send(AudioCmd::State { reply })?;
    tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

pub fn video_sink(name: Option<String>) -> Result<(OutputStream, Sink), String> {
    let (stream, handle, _, _) = open_stream(&DeviceReq { name, index: None })?;
    let sink = Sink::try_new(&handle).map_err(|e| e.to_string())?;
    Ok((stream, sink))
}

#[cfg(test)]
pub(crate) fn simulated() -> AudioState {
    AudioState {
        preview_clock: None,
        repeat_at: None,
        session: 1,
        volume: 0.8,
        device: DeviceReq::default(),
        exists: true,
        playing: true,
        paused: false,
        position: 3.0,
        path: Some("mock.wav".into()),
        vocal_cancel: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stopped_preview_commits_volume_before_snapshot() {
        let (tx, rx) = channel();
        let engine = AudioHandle {
            tx: Mutex::new(tx),
            volume: Arc::new(AtomicU32::new(1.0f32.to_bits())),
        };
        let worker = std::thread::spawn(move || {
            assert!(matches!(rx.recv().unwrap(), AudioCmd::Stop(2)));
            let AudioCmd::Volume(v) = rx.recv().unwrap() else {
                panic!()
            };
            let AudioCmd::State { reply } = rx.recv().unwrap() else {
                panic!()
            };
            let mut snapshot = simulated();
            snapshot.volume = v;
            reply.send(snapshot).unwrap();
        });
        let mut state = simulated();
        for edit in [
            serde_json::json!({"session":1,"bus":"pvw","action":"stop"}),
            serde_json::json!({"session":2,"bus":"pvw","action":"set_volume","v":0.2}),
        ] {
            state
                .edit(&serde_json::from_value(edit).unwrap(), 2)
                .unwrap();
        }
        assert!(!state.exists);
        assert_eq!(engine.execute(&state, "stop").unwrap().volume, 0.2);
        worker.join().unwrap();
    }

    #[test]
    fn silent_preview_loops_pauses_and_ends() {
        let mut st = simulated();
        st.preview_clock = Some((std::time::Instant::now() - Duration::from_secs(3), Some(5.)));
        st.repeat_at = Some(1.);
        st.tick();
        assert!((2.0..2.5).contains(&st.position));
        st.repeat_at = None;
        st.preview_clock = Some((std::time::Instant::now() - Duration::from_secs(4), Some(5.)));
        st.tick();
        assert!(st.paused && !st.playing && st.position == 5.);
    }
    #[test]
    fn synthetic_wav_seek_and_repeat_without_output_device() {
        let samples = 16000u32;
        let path = std::env::temp_dir().join(format!(
            "stage-audio-{}-{}.wav",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut wav = b"RIFF".to_vec();
        wav.extend((36 + samples * 2).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16u32.to_le_bytes());
        wav.extend([1, 0, 1, 0]);
        wav.extend(8000u32.to_le_bytes());
        wav.extend(16000u32.to_le_bytes());
        wav.extend([2, 0, 16, 0]);
        wav.extend(b"data");
        wav.extend((samples * 2).to_le_bytes());
        for i in 0..samples {
            wav.extend((if i < 8000 { 1000i16 } else { -1000i16 }).to_le_bytes());
        }
        let mut file = std::fs::File::create_new(&path).unwrap();
        std::io::Write::write_all(&mut file, &wav).unwrap();
        drop(file);
        let read = |t| {
            open_source(path.to_str().unwrap(), t)
                .unwrap()
                .0
                .next()
                .unwrap()
        };
        assert!(read(0.) > 0.);
        assert!(read(1.4) < 0.);
        assert!(read(0.) > 0.);
        std::fs::remove_file(path).unwrap();
    }
}
