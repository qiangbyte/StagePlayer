//! 实时声压级：A/C/Z 并行计权 + Fast/Slow + RTA 频谱

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Sample, SampleFormat, StreamConfig};
use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex};
use serde::Serialize;
use std::collections::VecDeque;
use std::f64::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

const FFT_SIZE: usize = 4096;
const SPEC_BINS: usize = 72; // 对数频带数，推前端体积可控

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SplInputDevice {
    pub index: usize,
    pub name: String,
    pub is_default: bool,
    pub max_channels: u16,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SplTick {
    pub dbfs_a: f32,
    pub dbfs_c: f32,
    pub dbfs_z: f32,
    pub spl_a: f32,
    pub spl_c: f32,
    pub spl_z: f32,
    pub peak_dbfs: f32,
    pub peak_spl: f32,
    pub response: String,
    pub sample_rate: u32,
    pub overload: bool,
    /// 对数频带中心频率 Hz
    pub freqs: Vec<f32>,
    /// 各频带电平 dBFS（未加 calOffset；前端加 offset 显示 dB SPL）
    pub spectrum: Vec<f32>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Response {
    Fast = 0,
    Slow = 1,
}

struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn new(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) -> Self {
        Self {
            b0,
            b1,
            b2,
            a1,
            a2,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }

    /// 单位圆上频率 f 处的复响应幅值平方 |H(e^{jw})|^2
    fn mag_sq_at(&self, w: f64) -> f64 {
        let cw = w.cos();
        let sw = w.sin();
        let c2w = (2.0 * w).cos();
        let s2w = (2.0 * w).sin();
        let nr = self.b0 + self.b1 * cw + self.b2 * c2w;
        let ni = -self.b1 * sw - self.b2 * s2w;
        let dr = 1.0 + self.a1 * cw + self.a2 * c2w;
        let di = -self.a1 * sw - self.a2 * s2w;
        (nr * nr + ni * ni) / (dr * dr + di * di).max(1e-30)
    }
}

/// IEC 61672 双线性变换动态生成任意采样率的 A / C 计权二阶节并在 1kHz 归一到 0dB
fn design_ac_weights(sr: f64) -> (Vec<Biquad>, Vec<Biquad>) {
    let fs = sr.max(8000.0);
    let c = 2.0 * fs;
    let w1 = 2.0 * PI * 20.598997;
    let w2 = 2.0 * PI * 107.65265;
    let w3 = 2.0 * PI * 737.86223;
    let w4 = 2.0 * PI * 12194.217;

    // 1) s^2 / (s + w1)^2
    let d1 = (c + w1).powi(2);
    let hp_w1 = Biquad::new(
        (c * c) / d1,
        (-2.0 * c * c) / d1,
        (c * c) / d1,
        (2.0 * (w1 * w1 - c * c)) / d1,
        ((c - w1).powi(2)) / d1,
    );

    // 2) s^2 / ((s + w2)(s + w3))
    let d2 = (c + w2) * (c + w3);
    let mid_w23 = Biquad::new(
        (c * c) / d2,
        (-2.0 * c * c) / d2,
        (c * c) / d2,
        (2.0 * (w2 * w3 - c * c)) / d2,
        ((c - w2) * (c - w3)) / d2,
    );

    // 3) w4^2 / (s + w4)^2
    let d3 = (c + w4).powi(2);
    let lp_w4 = Biquad::new(
        (w4 * w4) / d3,
        (2.0 * w4 * w4) / d3,
        (w4 * w4) / d3,
        (2.0 * (w4 * w4 - c * c)) / d3,
        ((c - w4).powi(2)) / d3,
    );

    let w_1k = 2.0 * PI * 1000.0 / fs;

    let mut filt_a = vec![
        Biquad::new(hp_w1.b0, hp_w1.b1, hp_w1.b2, hp_w1.a1, hp_w1.a2),
        mid_w23,
        Biquad::new(lp_w4.b0, lp_w4.b1, lp_w4.b2, lp_w4.a1, lp_w4.a2),
    ];
    let gain_a = filt_a.iter().map(|b| b.mag_sq_at(w_1k)).product::<f64>().sqrt().max(1e-12);
    filt_a[0].b0 /= gain_a;
    filt_a[0].b1 /= gain_a;
    filt_a[0].b2 /= gain_a;

    let mut filt_c = vec![hp_w1, lp_w4];
    let gain_c = filt_c.iter().map(|b| b.mag_sq_at(w_1k)).product::<f64>().sqrt().max(1e-12);
    filt_c[0].b0 /= gain_c;
    filt_c[0].b1 /= gain_c;
    filt_c[0].b2 /= gain_c;

    (filt_a, filt_c)
}

fn log_freqs(sr: f32) -> Vec<f32> {
    let f_min = 20.0_f32;
    let f_max = (sr * 0.45).min(20000.0);
    (0..SPEC_BINS)
        .map(|i| {
            let t = i as f32 / (SPEC_BINS - 1) as f32;
            f_min * (f_max / f_min).powf(t)
        })
        .collect()
}

struct SharedMeter {
    running: AtomicBool,
    session_gen: AtomicU64,
    dbfs_a: AtomicU32,
    dbfs_c: AtomicU32,
    dbfs_z: AtomicU32,
    peak_bits: AtomicU32,
    cal_offset_bits: AtomicU32,
    response: AtomicU8,
    sample_rate: AtomicU32,
    overload: AtomicBool,
    freqs: Mutex<Vec<f32>>,
    spectrum: Mutex<Vec<f32>>,
}

impl SharedMeter {
    fn new() -> Self {
        let freqs = log_freqs(48000.0);
        let n = freqs.len();
        Self {
            running: AtomicBool::new(false),
            session_gen: AtomicU64::new(0),
            dbfs_a: AtomicU32::new(f32::to_bits(-120.0)),
            dbfs_c: AtomicU32::new(f32::to_bits(-120.0)),
            dbfs_z: AtomicU32::new(f32::to_bits(-120.0)),
            peak_bits: AtomicU32::new(f32::to_bits(-120.0)),
            cal_offset_bits: AtomicU32::new(f32::to_bits(114.0)),
            response: AtomicU8::new(Response::Fast as u8),
            sample_rate: AtomicU32::new(48000),
            overload: AtomicBool::new(false),
            freqs: Mutex::new(freqs),
            spectrum: Mutex::new(vec![-120.0; n]),
        }
    }

    fn set_f32(slot: &AtomicU32, v: f32) {
        slot.store(v.to_bits(), Ordering::Relaxed);
    }

    fn get_f32(slot: &AtomicU32) -> f32 {
        f32::from_bits(slot.load(Ordering::Relaxed))
    }
}

enum SplCmd {
    Start {
        device_index: Option<usize>,
        channel: u16,
        reply: Sender<Result<(), String>>,
    },
    Stop {
        reply: Sender<()>,
    },
    SetParams {
        response: String,
        cal_offset: f32,
    },
}

pub struct SplHandle {
    tx: Mutex<Sender<SplCmd>>,
    shared: Arc<SharedMeter>,
}

impl SplHandle {
    pub fn new(app: AppHandle) -> Self {
        let (tx, rx) = channel();
        let shared = Arc::new(SharedMeter::new());
        // emit_loop 懒启动：放在首次测量启动时拉起（emit_loop 每秒醒 15 次，
        // 从进程启动就空转没必要）。engine_loop 阻塞收命令零开销，保留常驻
        let shared_eng = Arc::clone(&shared);
        thread::spawn(move || engine_loop(rx, shared_eng, app.clone()));
        SplHandle {
            tx: Mutex::new(tx),
            shared,
        }
    }
}

fn make_tick(shared: &SharedMeter) -> SplTick {
    let offset = SharedMeter::get_f32(&shared.cal_offset_bits);
    let dbfs_a = SharedMeter::get_f32(&shared.dbfs_a);
    let dbfs_c = SharedMeter::get_f32(&shared.dbfs_c);
    let dbfs_z = SharedMeter::get_f32(&shared.dbfs_z);
    let peak = SharedMeter::get_f32(&shared.peak_bits);
    let r = if shared.response.load(Ordering::Relaxed) == 1 {
        "Slow"
    } else {
        "Fast"
    };
    let freqs = shared.freqs.lock().map(|g| g.clone()).unwrap_or_default();
    let spectrum = shared.spectrum.lock().map(|g| g.clone()).unwrap_or_default();
    SplTick {
        dbfs_a,
        dbfs_c,
        dbfs_z,
        spl_a: dbfs_a + offset,
        spl_c: dbfs_c + offset,
        spl_z: dbfs_z + offset,
        peak_dbfs: peak,
        peak_spl: peak + offset,
        response: r.into(),
        sample_rate: shared.sample_rate.load(Ordering::Relaxed),
        overload: shared.overload.load(Ordering::Relaxed),
        freqs,
        spectrum,
    }
}

fn emit_loop(app: AppHandle, shared: Arc<SharedMeter>) {
    loop {
        thread::sleep(Duration::from_millis(66));
        if !shared.running.load(Ordering::Relaxed) {
            continue;
        }
        // 只发主控窗口：输出窗口用不到，每秒 15 次广播是白白序列化
        let _ = app.emit_to("main", "spl:tick", make_tick(&shared));
    }
}

/// 首次测量启动时拉起 emit_loop（Once 保证整个进程只起一次）
fn ensure_emit_loop(app: &AppHandle, shared: &Arc<SharedMeter>, once: &std::sync::Once) {
    once.call_once(|| {
        let app = app.clone();
        let shared = Arc::clone(shared);
        thread::spawn(move || emit_loop(app, shared));
    });
}

fn input_devices(host: &cpal::Host) -> Result<Vec<cpal::Device>, String> {
    Ok(host
        .devices()
        .map_err(|e| e.to_string())?
        .filter(|d| {
            d.supported_input_configs()
                .map(|mut c| c.next().is_some())
                .unwrap_or(false)
        })
        .collect())
}

fn engine_loop(
    rx: std::sync::mpsc::Receiver<SplCmd>,
    shared: Arc<SharedMeter>,
    app: AppHandle,
) {
    let mut _stream: Option<cpal::Stream> = None;
    let emit_once = std::sync::Once::new();

    while let Ok(cmd) = rx.recv() {
        match cmd {
            SplCmd::Stop { reply } => {
                shared.running.store(false, Ordering::Relaxed);
                shared.overload.store(false, Ordering::Relaxed);
                _stream = None;
                let _ = reply.send(());
            }
            SplCmd::SetParams {
                response,
                cal_offset,
            } => {
                let r = if response.eq_ignore_ascii_case("slow") {
                    Response::Slow
                } else {
                    Response::Fast
                };
                shared.response.store(r as u8, Ordering::Relaxed);
                SharedMeter::set_f32(&shared.cal_offset_bits, cal_offset);
            }
            SplCmd::Start {
                device_index,
                channel,
                reply,
            } => {
                ensure_emit_loop(&app, &shared, &emit_once);
                shared.running.store(false, Ordering::Relaxed);
                _stream = None;

                let res = (|| -> Result<cpal::Stream, String> {
                    let host = cpal::default_host();
                    let devices = input_devices(&host)?;
                    let device = match device_index {
                        Some(i) => devices
                            .into_iter()
                            .nth(i)
                            .ok_or_else(|| "输入设备不存在".to_string())?,
                        None => host
                            .default_input_device()
                            .ok_or_else(|| "没有默认输入设备".to_string())?,
                    };

                    let config = device
                        .default_input_config()
                        .map_err(|e| format!("无法读取输入配置: {e}"))?;
                    let sample_format = config.sample_format();
                    let mut stream_config: StreamConfig = config.clone().into();
                    let want_48k = cpal::SampleRate(48000);
                    let can_48k = device
                        .supported_input_configs()
                        .map(|mut configs| {
                            configs.any(|r| {
                                r.min_sample_rate() <= want_48k && r.max_sample_rate() >= want_48k
                            })
                        })
                        .unwrap_or(false);
                    if can_48k {
                        stream_config.sample_rate = want_48k;
                    }
                    let channels = stream_config.channels;
                    let ch = (channel as usize).min(channels.saturating_sub(1) as usize);
                    let sr = stream_config.sample_rate.0;
                    shared.sample_rate.store(sr, Ordering::Relaxed);
                    shared.session_gen.fetch_add(1, Ordering::SeqCst);
                    if let Ok(mut f) = shared.freqs.lock() {
                        *f = log_freqs(sr as f32);
                    }
                    if let Ok(mut s) = shared.spectrum.lock() {
                        s.fill(-120.0);
                    }

                    let shared_cb = Arc::clone(&shared);
                    let err_fn = |e| eprintln!("spl input stream error: {e}");

                    let stream = match sample_format {
                        SampleFormat::F32 => device
                            .build_input_stream(
                                &stream_config,
                                move |data: &[f32], _| {
                                    process_interleaved(data, channels as usize, ch, &shared_cb)
                                },
                                err_fn,
                                None,
                            )
                            .map_err(|e| e.to_string())?,
                        SampleFormat::I16 => device
                            .build_input_stream(
                                &stream_config,
                                move |data: &[i16], _| {
                                    process_interleaved_i16(data, channels as usize, ch, &shared_cb)
                                },
                                err_fn,
                                None,
                            )
                            .map_err(|e| e.to_string())?,
                        SampleFormat::U16 => device
                            .build_input_stream(
                                &stream_config,
                                move |data: &[u16], _| {
                                    process_interleaved_u16(data, channels as usize, ch, &shared_cb)
                                },
                                err_fn,
                                None,
                            )
                            .map_err(|e| e.to_string())?,
                        other => return Err(format!("不支持的采样格式: {other:?}")),
                    };
                    stream.play().map_err(|e| e.to_string())?;
                    shared.running.store(true, Ordering::Relaxed);
                    Ok(stream)
                })();

                match res {
                    Ok(s) => {
                        _stream = Some(s);
                        let _ = reply.send(Ok(()));
                    }
                    Err(e) => {
                        shared.running.store(false, Ordering::Relaxed);
                        let _ = reply.send(Err(e));
                    }
                }
            }
        }
    }
}

struct ProcState {
    session_gen: u64,
    sample_rate: u32,
    filt_a: Vec<Biquad>,
    filt_c: Vec<Biquad>,
    mean_a: f64,
    mean_c: f64,
    mean_z: f64,
    peak: f64,
    response: u8,
    fft_buf: VecDeque<f32>,
    hann: Vec<f32>,
    r2c: Arc<dyn RealToComplex<f32>>,
    mono_buf: Vec<f32>,
    fft_out: Vec<Complex<f32>>,
    band_buf: Vec<f32>,
    freqs: Vec<f32>,
    spectrum_smooth: Vec<f32>,
    f32_scratch: Vec<f32>,
}

impl ProcState {
    fn new() -> Self {
        let mut hann = vec![0.0f32; FFT_SIZE];
        for (i, h) in hann.iter_mut().enumerate() {
            *h = (0.5 * (1.0 - (2.0 * PI * i as f64 / (FFT_SIZE - 1) as f64).cos())) as f32;
        }
        let (filt_a, filt_c) = design_ac_weights(48000.0);
        let mut planner = RealFftPlanner::<f32>::new();
        let r2c = planner.plan_fft_forward(FFT_SIZE);
        let fft_out = r2c.make_output_vec();
        Self {
            session_gen: 0,
            sample_rate: 48000,
            filt_a,
            filt_c,
            mean_a: 0.0,
            mean_c: 0.0,
            mean_z: 0.0,
            peak: 0.0,
            response: 0,
            fft_buf: VecDeque::with_capacity(FFT_SIZE * 2),
            hann,
            r2c,
            mono_buf: vec![0.0f32; FFT_SIZE],
            fft_out,
            band_buf: vec![-120.0f32; SPEC_BINS],
            freqs: log_freqs(48000.0),
            spectrum_smooth: vec![-120.0; SPEC_BINS],
            f32_scratch: Vec::with_capacity(4096),
        }
    }

    fn reset_for_session(&mut self, gen: u64, sr: u32) {
        self.session_gen = gen;
        self.sample_rate = sr;
        let (fa, fc) = design_ac_weights(sr as f64);
        self.filt_a = fa;
        self.filt_c = fc;
        self.mean_a = 0.0;
        self.mean_c = 0.0;
        self.mean_z = 0.0;
        self.peak = 0.0;
        self.fft_buf.clear();
        self.freqs = log_freqs(sr as f32);
        self.spectrum_smooth.fill(-120.0);
    }
}

thread_local! {
    static PROC: std::cell::RefCell<ProcState> = std::cell::RefCell::new(ProcState::new());
}

fn process_interleaved_i16(data: &[i16], channels: usize, channel: usize, shared: &SharedMeter) {
    if channels == 0 || data.is_empty() {
        return;
    }
    PROC.with(|cell| {
        let mut st = cell.borrow_mut();
        st.f32_scratch.clear();
        st.f32_scratch.extend(data.iter().map(|s| (*s).to_sample::<f32>()));
        let mut buf = std::mem::take(&mut st.f32_scratch);
        process_with_state(&mut st, &buf, channels, channel, shared);
        buf.clear();
        st.f32_scratch = buf;
    });
}

fn process_interleaved_u16(data: &[u16], channels: usize, channel: usize, shared: &SharedMeter) {
    if channels == 0 || data.is_empty() {
        return;
    }
    PROC.with(|cell| {
        let mut st = cell.borrow_mut();
        st.f32_scratch.clear();
        st.f32_scratch.extend(data.iter().map(|s| (*s).to_sample::<f32>()));
        let mut buf = std::mem::take(&mut st.f32_scratch);
        process_with_state(&mut st, &buf, channels, channel, shared);
        buf.clear();
        st.f32_scratch = buf;
    });
}

fn process_interleaved(data: &[f32], channels: usize, channel: usize, shared: &SharedMeter) {
    if channels == 0 || data.is_empty() {
        return;
    }
    PROC.with(|cell| {
        let mut st = cell.borrow_mut();
        process_with_state(&mut st, data, channels, channel, shared);
    });
}

fn process_with_state(
    st: &mut ProcState,
    data: &[f32],
    channels: usize,
    channel: usize,
    shared: &SharedMeter,
) {
    let resp = shared.response.load(Ordering::Relaxed);
    let sr_u32 = shared.sample_rate.load(Ordering::Relaxed).max(1);
    let gen = shared.session_gen.load(Ordering::Relaxed);
    if st.session_gen != gen || st.sample_rate != sr_u32 {
        st.reset_for_session(gen, sr_u32);
    }
    let sr = sr_u32 as f64;
    let tau = if resp == 1 { 1.0 } else { 0.125 };
    let alpha = 1.0 - (-1.0 / (tau * sr)).exp();

    if st.response != resp {
        st.response = resp;
    }

    let mut peak = st.peak * 0.995;
    let mut overload = false;
    let frames = data.len() / channels;
    for i in 0..frames {
        let z = data[i * channels + channel] as f64;
        if z.abs() > 0.99 {
            overload = true;
        }
        let a_abs = z.abs();
        if a_abs > peak {
            peak = a_abs;
        }

        let mut xa = z;
        for f in st.filt_a.iter_mut() {
            xa = f.process(xa);
        }
        let mut xc = z;
        for f in st.filt_c.iter_mut() {
            xc = f.process(xc);
        }

        st.mean_a += alpha * (xa * xa - st.mean_a);
        st.mean_c += alpha * (xc * xc - st.mean_c);
        st.mean_z += alpha * (z * z - st.mean_z);

        st.fft_buf.push_back(z as f32);
        if st.fft_buf.len() > FFT_SIZE * 2 {
            st.fft_buf.pop_front();
        }
    }
    st.peak = peak;

    let to_db = |ms: f64| (10.0 * ms.max(1e-20).log10()) as f32;
    SharedMeter::set_f32(&shared.dbfs_a, to_db(st.mean_a).clamp(-120.0, 6.0));
    SharedMeter::set_f32(&shared.dbfs_c, to_db(st.mean_c).clamp(-120.0, 6.0));
    SharedMeter::set_f32(&shared.dbfs_z, to_db(st.mean_z).clamp(-120.0, 6.0));
    SharedMeter::set_f32(
        &shared.peak_bits,
        (20.0 * peak.max(1e-20).log10()) as f32,
    );
    shared.overload.store(overload, Ordering::Relaxed);

    // 攒满一帧做 FFT → 对数频带（全程零堆分配、不阻塞 Mutex）
    if st.fft_buf.len() >= FFT_SIZE {
        let start = st.fft_buf.len() - FFT_SIZE;
        for (i, sample) in st.fft_buf.iter().skip(start).take(FFT_SIZE).enumerate() {
            st.mono_buf[i] = sample * st.hann[i];
        }
        for _ in 0..(FFT_SIZE / 2) {
            st.fft_buf.pop_front();
        }

        if st.r2c.process(&mut st.mono_buf, &mut st.fft_out).is_ok() {
            let n_bins = st.fft_out.len();
            for (bi, &fc) in st.freqs.iter().enumerate() {
                let k = ((fc as f64) * FFT_SIZE as f64 / sr).round() as usize;
                let k = k.min(n_bins.saturating_sub(1)).max(1);
                let lo = k.saturating_sub(1);
                let hi = (k + 1).min(n_bins - 1);
                let mut acc = 0.0f64;
                let mut cnt = 0usize;
                for j in lo..=hi {
                    let c = st.fft_out[j];
                    acc += (c.re as f64).hypot(c.im as f64);
                    cnt += 1;
                }
                let mag = (acc / cnt.max(1) as f64) / (FFT_SIZE as f64);
                st.band_buf[bi] = (20.0 * mag.max(1e-12).log10()) as f32;
            }
            for i in 0..SPEC_BINS {
                st.spectrum_smooth[i] =
                    st.spectrum_smooth[i] * 0.65 + st.band_buf[i] * 0.35;
            }
            if let Ok(mut out) = shared.spectrum.try_lock() {
                out.copy_from_slice(&st.spectrum_smooth);
            }
        }
    }
}

#[tauri::command]
pub async fn spl_list_inputs() -> Result<Vec<SplInputDevice>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let host = cpal::default_host();
        let default_name = host.default_input_device().and_then(|d| d.name().ok());
        let mut out = Vec::new();
        for (i, d) in input_devices(&host)?.into_iter().enumerate() {
            let name = d.name().unwrap_or_else(|_| format!("输入 {i}"));
            let max_channels = d
                .default_input_config()
                .map(|c| c.channels())
                .unwrap_or(1);
            let is_default = default_name.as_ref() == Some(&name);
            out.push(SplInputDevice {
                index: i,
                name,
                is_default,
                max_channels,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn spl_start(
    device_index: Option<usize>,
    channel: Option<u16>,
    h: State<'_, SplHandle>,
) -> Result<(), String> {
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    h.tx.lock()
        .map_err(|_| "spl lock".to_string())?
        .send(SplCmd::Start {
            device_index,
            channel: channel.unwrap_or(0),
            reply: reply_tx,
        })
        .map_err(|_| "spl 引擎未运行".to_string())?;
  // 打开输入流可能很慢（USB 声卡枚举 / 独占模式冲突）：到 blocking 线程里等，
  // 不能在主线程 recv_timeout 卡住所有窗口事件和渲染
  tauri::async_runtime::spawn_blocking(move || {
    reply_rx
      .recv_timeout(Duration::from_secs(5))
      .map_err(|_| "启动超时".to_string())
  })
  .await
  .map_err(|e| e.to_string())??
}

#[tauri::command]
pub async fn spl_stop(h: State<'_, SplHandle>) -> Result<(), String> {
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    h.tx.lock()
        .map_err(|_| "spl lock".to_string())?
        .send(SplCmd::Stop { reply: reply_tx })
        .map_err(|_| "spl 引擎未运行".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let _ = reply_rx.recv_timeout(Duration::from_secs(2));
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn spl_set_params(
    response: String,
    cal_offset: f32,
    h: State<'_, SplHandle>,
) -> Result<(), String> {
    h.tx.lock()
        .map_err(|_| "spl lock".to_string())?
        .send(SplCmd::SetParams {
            response,
            cal_offset,
        })
        .map_err(|_| "spl 引擎未运行".to_string())?;
    Ok(())
}

#[tauri::command]
pub fn spl_get_snapshot(h: State<'_, SplHandle>) -> Result<SplTick, String> {
    Ok(make_tick(&h.shared))
}
