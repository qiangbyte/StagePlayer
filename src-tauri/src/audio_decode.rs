//! 基于 Symphonia 的音频解码，用 `File` 作为 MediaSource 并正确上报 `byte_len`。
//!
//! rodio 自带的 `ReadSeekSource` 永远返回 `byte_len = None`，导致微信/网易云等
//! 「moov 原子在文件末尾」的常见 m4a/aac 打不开。这里与转写模块同一策略。

use rodio::Source;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::Duration;
use symphonia::core::audio::{AudioBufferRef, SampleBuffer, SignalSpec};
use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{self, Time};

const MAX_DECODE_RETRIES: usize = 3;

struct SizedFile {
    inner: File,
    len: u64,
}

impl MediaSource for SizedFile {
    fn is_seekable(&self) -> bool {
        true
    }
    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

impl Read for SizedFile {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.inner.read(buf)
    }
}

impl Seek for SizedFile {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

/// 交错 i16 样本流，可交给 rodio Sink / convert_samples。
pub struct SymFileSource {
    decoder: Box<dyn Decoder>,
    format: Box<dyn FormatReader>,
    track_id: u32,
    current_frame_offset: usize,
    total_duration: Option<Time>,
    buffer: SampleBuffer<i16>,
    spec: SignalSpec,
}

impl SymFileSource {
    pub fn open(path: &str) -> Result<Self, String> {
        let name = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path);
        let file = File::open(path).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("文件不存在或已被移动：{name}"),
            std::io::ErrorKind::PermissionDenied => format!("没有权限读取：{name}"),
            _ => format!("无法打开文件「{name}」：{e}"),
        })?;
        let len = file
            .metadata()
            .map(|m| m.len())
            .map_err(|e| format!("无法读取音频信息「{name}」：{e}"))?;
        let ext = Path::new(path)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());

        let mss = MediaSourceStream::new(Box::new(SizedFile { inner: file, len }), Default::default());
        let mut hint = Hint::new();
        if let Some(ref e) = ext {
            hint.with_extension(e);
        }
        let format_opts = FormatOptions {
            enable_gapless: true,
            ..Default::default()
        };
        let probed = symphonia::default::get_probe()
            .format(&hint, mss, &format_opts, &MetadataOptions::default())
            .map_err(|e| {
                format!("格式不支持或文件已损坏：{name}（支持 mp3/wav/flac/ogg/m4a/aac/aiff/alac 等；{e}）")
            })?;

        // 优先选带采样率的音轨（避免误选到空轨 / 封面图轨）
        let track = probed
            .format
            .tracks()
            .iter()
            .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .max_by_key(|t| {
                let rate = t.codec_params.sample_rate.unwrap_or(0);
                let ch = t.codec_params.channels.map(|c| c.count()).unwrap_or(0);
                (rate > 0) as u8 * 2 + (ch > 0) as u8
            })
            .ok_or_else(|| format!("未找到可解码音轨：{name}"))?
            .clone();
        let track_id = track.id;
        let mut decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &DecoderOptions::default())
            .map_err(|e| format!("无法创建解码器「{name}」：{e}"))?;

        let total_duration = track
            .codec_params
            .time_base
            .zip(track.codec_params.n_frames)
            .map(|(base, frames)| base.calc_time(frames));

        let mut format = probed.format;
        let mut decode_errors = 0usize;
        let decoded = loop {
            let packet = match format.next_packet() {
                Ok(p) => p,
                Err(SymError::IoError(_)) => {
                    return Err(format!("文件没有可播放的音频数据：{name}"));
                }
                Err(SymError::ResetRequired) => {
                    decoder.reset();
                    continue;
                }
                Err(e) => return Err(format!("读取音轨失败「{name}」：{e}")),
            };
            if packet.track_id() != track_id {
                continue;
            }
            match decoder.decode(&packet) {
                Ok(d) => break d,
                Err(SymError::DecodeError(_)) => {
                    decode_errors += 1;
                    if decode_errors > MAX_DECODE_RETRIES {
                        return Err(format!("解码失败「{name}」"));
                    }
                }
                Err(SymError::ResetRequired) => decoder.reset(),
                Err(e) => return Err(format!("解码失败「{name}」：{e}")),
            }
        };
        let spec = *decoded.spec();
        if spec.rate == 0 || spec.channels.count() == 0 {
            return Err(format!("音频参数无效（采样率/声道为 0）：{name}"));
        }
        let buffer = buffer_from(decoded, &spec)?;
        Ok(Self {
            decoder,
            format,
            track_id,
            current_frame_offset: 0,
            total_duration,
            buffer,
            spec,
        })
    }
}

fn seek_err(e: impl std::fmt::Display) -> rodio::source::SeekError {
    rodio::source::SeekError::Other(Box::new(std::io::Error::other(e.to_string())))
}

fn buffer_from(decoded: AudioBufferRef<'_>, spec: &SignalSpec) -> Result<SampleBuffer<i16>, String> {
    let frames = decoded.capacity().max(1) as u64;
    let duration = units::Duration::from(frames);
    let mut buffer = SampleBuffer::<i16>::new(duration, *spec);
    buffer.copy_interleaved_ref(decoded);
    Ok(buffer)
}

fn skip_back_a_tiny_bit(Time { mut seconds, mut frac }: Time) -> Time {
    frac -= 0.0001;
    if frac < 0.0 {
        if seconds == 0 {
            return Time { seconds: 0, frac: 0.0 };
        }
        seconds -= 1;
        frac += 1.0;
    }
    Time { seconds, frac }
}

impl Source for SymFileSource {
    #[inline]
    fn current_frame_len(&self) -> Option<usize> {
        Some(self.buffer.samples().len().saturating_sub(self.current_frame_offset))
    }

    #[inline]
    fn channels(&self) -> u16 {
        self.spec.channels.count() as u16
    }

    #[inline]
    fn sample_rate(&self) -> u32 {
        self.spec.rate
    }

    #[inline]
    fn total_duration(&self) -> Option<Duration> {
        self.total_duration.map(|Time { seconds, frac }| {
            let nanos = (frac * 1_000_000_000.0).round().clamp(0.0, 999_999_999.0) as u32;
            Duration::new(seconds, nanos)
        })
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), rodio::source::SeekError> {
        let seek_beyond_end = self
            .total_duration()
            .is_some_and(|dur| dur.saturating_sub(pos).as_millis() < 1);

        let time = if seek_beyond_end {
            let t = self.total_duration.expect("guarded");
            skip_back_a_tiny_bit(t)
        } else {
            pos.as_secs_f64().into()
        };

        let to_skip = self.current_frame_offset % self.channels().max(1) as usize;
        let seek_res = self
            .format
            .seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(self.track_id) })
            .map_err(seek_err)?;
        // 每次 seek 后必须重置解码器内部缓存（MP3 bit reservoir / AAC MDCT），防爆音与解码错
        self.decoder.reset();

        // 细化到目标时间戳附近的包
        let mut samples_to_pass = seek_res.required_ts.saturating_sub(seek_res.actual_ts);
        let packet = loop {
            let candidate = self.format.next_packet().map_err(seek_err)?;
            if candidate.track_id() != self.track_id {
                continue;
            }
            if candidate.dur() > samples_to_pass {
                break candidate;
            }
            samples_to_pass -= candidate.dur();
        };

        let mut decoded = self.decoder.decode(&packet);
        for _ in 0..MAX_DECODE_RETRIES {
            match &decoded {
                Ok(_) => break,
                Err(SymError::ResetRequired) => {
                    self.decoder.reset();
                    let p = loop {
                        let cand = self.format.next_packet().map_err(seek_err)?;
                        if cand.track_id() == self.track_id {
                            break cand;
                        }
                    };
                    decoded = self.decoder.decode(&p);
                }
                Err(_) => {
                    let p = loop {
                        let cand = self.format.next_packet().map_err(seek_err)?;
                        if cand.track_id() == self.track_id {
                            break cand;
                        }
                    };
                    decoded = self.decoder.decode(&p);
                }
            }
        }
        let decoded = decoded.map_err(seek_err)?;
        decoded.spec().clone_into(&mut self.spec);
        self.buffer = buffer_from(decoded, &self.spec).map_err(seek_err)?;
        let ch = self.channels().max(1) as usize;
        let max_aligned = (self.buffer.len() / ch) * ch;
        self.current_frame_offset = (samples_to_pass as usize).saturating_mul(ch) + to_skip;
        if self.current_frame_offset > max_aligned {
            self.current_frame_offset = max_aligned.saturating_sub(ch) + to_skip.min(ch.saturating_sub(1));
            if self.current_frame_offset > self.buffer.len() {
                self.current_frame_offset = self.buffer.len();
            }
        }
        Ok(())
    }
}

impl Iterator for SymFileSource {
    type Item = i16;

    #[inline]
    fn next(&mut self) -> Option<i16> {
        loop {
            if self.current_frame_offset < self.buffer.len() {
                let sample = *self.buffer.samples().get(self.current_frame_offset)?;
                self.current_frame_offset += 1;
                return Some(sample);
            }
            let packet = loop {
                let p = self.format.next_packet().ok()?;
                if p.track_id() == self.track_id {
                    break p;
                }
            };
            let mut decoded = self.decoder.decode(&packet);
            for _ in 0..MAX_DECODE_RETRIES {
                match &decoded {
                    Ok(_) => break,
                    Err(SymError::ResetRequired) => {
                        self.decoder.reset();
                        let p = loop {
                            let cand = self.format.next_packet().ok()?;
                            if cand.track_id() == self.track_id {
                                break cand;
                            }
                        };
                        decoded = self.decoder.decode(&p);
                    }
                    Err(_) => {
                        let p = loop {
                            let cand = self.format.next_packet().ok()?;
                            if cand.track_id() == self.track_id {
                                break cand;
                            }
                        };
                        decoded = self.decoder.decode(&p);
                    }
                }
            }
            let decoded = decoded.ok()?;
            decoded.spec().clone_into(&mut self.spec);
            self.buffer = buffer_from(decoded, &self.spec).ok()?;
            self.current_frame_offset = 0;
            // 空帧：继续读下一包，不要把播放判成结束
        }
    }
}
