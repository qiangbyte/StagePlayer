//! 单一演播状态。仅主控可提交操作，观众窗口只接收 PGM 和遮罩，绝不下发未切出的 PVW。
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

#[derive(Default)]
pub struct Stage(pub Mutex<Mixer>, pub Mutex<crate::native_video::Players>);

#[derive(Serialize, Clone)]
pub struct Mixer {
    revision: u64,
    frame: u64,
    selection_revision: u64,
    preview_revision: u64,
    preview: Value,
    program: Value,
    manual: bool,
    frozen: bool,
    black: bool,
    pending: bool,
    pub audio_preview: Option<crate::audio::AudioState>,
    audio_live: Option<crate::audio::AudioState>,
    video_revision: u64,
    preview_video_revision: u64,
}

impl Default for Mixer {
    fn default() -> Self {
        let clear = json!({"kind":"clear"});
        Self {
            revision: 0,
            frame: 0,
            selection_revision: 0,
            preview_revision: 0,
            preview: clear.clone(),
            program: clear,
            manual: false,
            frozen: false,
            black: false,
            pending: false,
            audio_preview: None,
            audio_live: None,
            video_revision: 0,
            preview_video_revision: 0,
        }
    }
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Change {
    preview: Option<Value>,
    frozen: Option<bool>,
    manual: Option<bool>,
    black: Option<bool>,
    take: Option<String>,
    #[serde(rename = "previewRevision")]
    preview_revision: Option<u64>,
    toggle: Option<String>,
    video: Option<Video>,
    audio: Option<crate::audio::Edit>,
    sync: bool,
    discard: bool,
    // 只能校准当前直播视频的时间和播放状态，不能替换片源。
    clock: Option<Clock>,
}

#[derive(Deserialize)]
struct Clock {
    frame: u64,
    path: String,
    t: f64,
    playing: bool,
    volume: Option<f64>,
    #[serde(rename = "loop")]
    looping: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Video {
    #[serde(skip_serializing)]
    bus: String,
    #[serde(skip_serializing)]
    position: Option<f64>,
    path: String,
    action: String,
    #[serde(default)]
    value: Value,
}

impl Video {
    fn update(&self, target: &mut Value) -> Result<(), String> {
        if target["kind"] != "video" || target["path"] != self.path {
            return Err("视频源已切换".into());
        }
        match self.action.as_str() {
            "play" => target["autoplay"] = json!(true),
            "pause" => target["autoplay"] = json!(false),
            "stop" => {
                target["autoplay"] = json!(false);
                target["startAt"] = json!(0);
            }
            "restart" => {
                target["startAt"] = json!(0);
                target["autoplay"] = json!(true);
            }
            "seek" if self.value.as_f64().is_some_and(|t| t >= 0.) => {
                target["startAt"] = self.value.clone()
            }
            "volume"
                if self
                    .value
                    .as_f64()
                    .is_some_and(|v| (0.0..=1.0).contains(&v)) =>
            {
                target["volume"] = self.value.clone()
            }
            "device" if self.value.is_string() => target["deviceName"] = self.value.clone(),
            "loop" if self.value.is_boolean() => target["loop"] = self.value.clone(),
            _ => return Err("无效的视频操作".into()),
        }
        target["restart"] = json!(false);
        Ok(())
    }
}

impl Mixer {
    fn apply(&mut self, mut change: Change) -> Result<Option<Value>, String> {
        match change.toggle.as_deref() {
            Some("black") => change.black = Some(!self.black),
            Some("frozen") => change.frozen = Some(!self.frozen),
            Some("manual") => change.manual = Some(!self.manual),
            None => (),
            _ => return Err("未知的切换操作".into()),
        }
        if let Some(edit) = change.audio {
            let preview =
                self.manual || self.pending || self.frozen || self.audio_preview.is_some();
            if edit.bus != if preview { "pvw" } else { "pgm" } {
                return Err("音频控制目标已变化".into());
            }
            let mut audio = self
                .audio_preview
                .clone()
                .or_else(|| self.audio_live.clone())
                .ok_or("音频引擎未就绪")?;
            audio.edit(&edit, self.revision + 1)?;
            self.revision += 1;
            if preview {
                self.preview_revision = self.revision;
                self.audio_preview = Some(audio);
            } else {
                self.audio_live = Some(audio);
            }
            return Ok(None);
        }
        if let Some(video) = change.video {
            if video.action == "device" && self.program["nativeFrame"].is_null() {
                return Err("视频设备已变化".into());
            }
            let preview_only = self.manual || self.pending;
            if video.bus != if preview_only { "pvw" } else { "pgm" } {
                return Err("视频控制目标已变化".into());
            }
            if self.frozen && !preview_only {
                return Err("冻结期间不能控制直播视频".into());
            }
            video.update(&mut self.preview)?;
            self.revision += 1;
            if preview_only {
                self.preview_revision = self.revision;
                self.preview_video_revision = self.revision;
                // 同片源第一次暂停或调整音量时，沿用现有播放位置。
                if !self.pending && !matches!(video.action.as_str(), "seek" | "restart" | "stop") {
                    if let Some(t) = video.position {
                        self.preview["startAt"] = json!(t.max(0.0));
                    }
                }
                self.pending = true;
                return Ok(None);
            }
            video.update(&mut self.program)?;
            self.video_revision = self.revision;
            return Ok(Some(
                json!({"__stage":{"revision":self.revision,"frame":self.frame,
                "black":self.black,"frozen":self.frozen,"video":video}}),
            ));
        }
        let staged = self.pending || self.audio_preview.is_some();
        // 自动模式由主控把切出意图与换页或解冻原子提交。单独的 PVW 永不发布。
        let auto = change.take.as_deref() == Some("auto");
        if auto {
            change.take = None;
        }
        if change
            .preview
            .as_ref()
            .is_some_and(|p| !p["kind"].is_string())
            || !matches!(change.take.as_deref(), None | Some("smooth" | "none"))
            || (change.discard && (!staged || change.take.is_some() || change.preview.is_some()))
        {
            return Err("无效的画面操作".into());
        }
        if change.take.is_some() && (self.frozen || !staged) {
            return Err("请先解除冻结并准备预监画面".into());
        }
        if change.manual == Some(false) && staged && self.manual {
            return Err("预监内容尚未切出".into());
        }
        // 校时只作用于重连信封或撤回后的预监副本，不能改写已切出的快照。
        let mut restored = (change.sync || change.discard).then(|| self.program.clone());
        if let (Some(clock), Some(pgm)) = (change.clock, restored.as_mut()) {
            if clock.frame == self.frame && pgm["kind"] == "video" && pgm["path"] == clock.path {
                pgm["startAt"] = json!(clock.t.max(0.0));
                pgm["autoplay"] = json!(clock.playing);
                pgm["restart"] = json!(false);
                if let Some(volume) = clock.volume {
                    pgm["volume"] = json!(volume);
                }
                if let Some(looping) = clock.looping {
                    pgm["loop"] = json!(looping);
                }
            }
        }
        let resume = self.frozen && change.frozen == Some(false);
        if let Some(on) = change.frozen {
            self.frozen = on;
        }
        if let Some(on) = change.manual {
            self.manual = on;
        }
        if let Some(on) = change.black {
            self.black = on;
        }
        let audio_take = change.take.is_some()
            || (auto && !self.manual && !self.frozen && (resume || change.preview.is_some()));
        if change.discard || audio_take {
            if let Some(mut audio) = self.audio_preview.take() {
                self.preview_revision = self.revision + 1;
                if audio_take {
                    audio.session = self.revision + 1;
                    self.audio_live = Some(audio);
                }
            }
        }
        if !self.pending && (change.discard || change.take.is_some()) {
            self.revision += 1;
            return Ok(None);
        }
        if change.discard || change.preview.is_some() {
            self.preview_revision = self.revision + 1;
            self.selection_revision = self.preview_revision;
        }
        if change.discard {
            self.preview = restored.take().unwrap();
            self.pending = false;
        }
        let pushed = change.preview.is_some();
        if let Some(preview) = change.preview {
            self.preview = preview;
            self.pending = true;
        }
        let publish = change.take.is_some()
            || (auto && !self.manual && !self.frozen && (pushed || (resume && self.pending)));
        if publish {
            self.program = self.preview.clone();
            self.pending = false;
            self.frame += 1;
            self.video_revision = self.revision + 1;
        }
        self.revision += 1;
        if !publish && !change.sync && change.black.is_none() && change.frozen.is_none() {
            return Ok(None);
        }
        let mut message = if change.sync {
            restored.unwrap()
        } else if publish {
            self.program.clone()
        } else {
            json!({})
        };
        message["__stage"] = json!({"revision":self.revision,"frame":self.frame,
            "black":self.black,"frozen":self.frozen,"transition":change.take});
        Ok(Some(message))
    }
}

pub fn settle_live_decode(window: &tauri::WebviewWindow, frame: u64) -> Result<(), String> {
    let state = window.state::<Stage>();
    let mut dropped = None;
    let mut restored = None;
    {
        let mut mixer = state.0.lock();
        let mut players = state.1.lock();
        if players
            .live
            .as_ref()
            .is_some_and(|p| p.frame_id() == frame && p.startup_failed())
        {
            dropped = rollback_failed_live(&mut mixer, &mut players, frame);
            if dropped.is_some() {
                restored = Some(mixer.clone());
            }
        } else if players
            .live
            .as_ref()
            .is_some_and(|p| p.frame_id() == frame && p.has_picture())
        {
            dropped = players.outgoing.take();
            players.rollback = None;
        }
    }
    drop(dropped);
    let Some(mixer) = restored else {
        return Ok(());
    };
    let mut message = mixer.program.clone();
    message["__stage"] = json!({
        "revision": mixer.revision,
        "frame": mixer.frame,
        "black": mixer.black,
        "frozen": mixer.frozen,
    });
    if let Some(output) = window.get_webview_window("output") {
        let _ = output.emit_to("output", "output:set", message);
    }
    let _ = window.emit_to("main", "stage:recover", ());
    Err("视频解码失败，已保留当前画面".into())
}

fn rollback_failed_live(
    mixer: &mut Mixer,
    players: &mut crate::native_video::Players,
    frame: u64,
) -> Option<crate::native_video::Player> {
    let prev = players.rollback.take()?;
    let bad = players.live.take()?;
    let revision = mixer.revision + 1;
    let keep_frame = mixer.frame;
    *mixer = prev;
    mixer.revision = revision;
    mixer.frame = keep_frame;
    if let Some(mut old) = players.outgoing.take() {
        old.retarget(frame);
        if mixer.program["kind"] == "video" {
            mixer.program["nativeFrame"] = json!(frame);
            mixer.program["nativePreview"] = json!(false);
            old.stamp(&mut mixer.program);
        }
        players.live = Some(old);
    }
    Some(bad)
}

#[tauri::command]
pub async fn stage_read(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Stage>,
) -> Result<Mixer, String> {
    if window.label() != "main" {
        return Err("仅主控可读取预监".into());
    }
    Ok(state.0.lock().clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    id: String,
    expected_revision: u64,
    issued_at: u64,
    change: Change,
}

#[derive(Serialize, Clone)]
pub struct Receipt {
    id: String,
    state: Mixer,
    error: Option<String>,
    output: bool,
    delivery_error: Option<String>,
}

impl Mixer {
    // 校验、提交和输出排序共用同一把锁。拒绝后返回权威快照，不自动重放。
    fn dispatch(&mut self, request: Request, now: u64) -> (Receipt, Option<Value>) {
        let c = &request.change;
        let auto = c.take.as_deref() == Some("auto");
        let release = c.frozen == Some(false) || c.toggle.as_deref() == Some("frozen");
        let count = [
            c.manual.is_some(),
            c.black.is_some(),
            c.frozen.is_some(),
            c.toggle.is_some(),
            c.take.is_some() && !auto,
            c.preview.is_some(),
            c.sync,
            c.discard,
            c.video.is_some(),
            c.audio.is_some(),
        ]
        .into_iter()
        .filter(|v| *v)
        .count();
        let result = if request.expected_revision != self.revision {
            Err("画面版本已变化".into())
        } else if now.saturating_sub(request.issued_at) > 3000
            || request.issued_at > now.saturating_add(500)
        {
            Err("画面指令已过期".into())
        } else if ((c.take.is_some() && !auto)
            || (auto
                && release
                && self.frozen
                && (self.pending || self.audio_preview.is_some())
                && !self.manual)
            || c.discard
            || c.video.is_some()
            || c.audio.is_some())
            && c.preview_revision != Some(self.preview_revision)
        {
            Err("预监画面已变化".into())
        } else if count != 1
            || (auto && c.preview.is_none() && !release)
            || request.id.is_empty()
            || (c.clock.is_some() && !c.sync && !c.discard && c.take.is_none()
                && c.frozen != Some(false) && c.toggle.as_deref() != Some("frozen"))
        {
            Err("无效的画面指令".into())
        } else {
            self.apply(request.change)
        };
        let (error, message) = match result {
            Ok(message) => (None, message),
            Err(error) => (Some(error), None),
        };
        (
            Receipt {
                id: request.id,
                state: self.clone(),
                error,
                output: false,
                delivery_error: None,
            },
            message,
        )
    }
}

#[tauri::command]
pub async fn stage_apply(
    window: tauri::WebviewWindow,
    request: Request,
) -> Result<Receipt, String> {
    if window.label() != "main" {
        return Err("仅主控可调度画面".into());
    }
    tauri::async_runtime::spawn_blocking(move || apply_command(window, request))
        .await
        .map_err(|e| e.to_string())?
}

fn apply_command(window: tauri::WebviewWindow, request: Request) -> Result<Receipt, String> {
    let state = window.state::<Stage>();
    let issued_at = request.issued_at;
    let mut mixer = state.0.lock();
    let engine = window.state::<crate::audio::AudioHandle>();
    let action = request.change.audio.as_ref().map(|a| a.action.clone());
    let discard = request.change.discard;
    if (action.is_some() && mixer.audio_preview.is_none())
        || (discard && mixer.audio_preview.is_some())
    {
        match engine.snapshot() {
            Ok(st) => mixer.audio_live = Some(st),
            Err(err) => {
                return Ok(Receipt {
                    id: request.id,
                    state: mixer.clone(),
                    output: false,
                    delivery_error: None,
                    error: Some(err),
                });
            }
        }
    }
    let before = mixer.clone();
    if let Some(p) = mixer.audio_preview.as_mut() {
        p.tick();
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let video = request.change.video.as_ref().map(|v| v.action.clone());
    let taking = (request.change.take.is_some()
        || request.change.frozen == Some(false)
        || request.change.toggle.as_deref() == Some("frozen"))
        && request.change.preview.is_none();
    if taking && mixer.pending {
        if let Some(player) = &state.1.lock().preview {
            player.stamp(&mut mixer.preview);
        } else if let Some(clock) = request.change.clock.as_ref() {
            if mixer.preview["kind"] == "video" && mixer.preview["path"] == clock.path {
                mixer.preview["startAt"] = json!(clock.t.max(0.0));
                mixer.preview["autoplay"] = json!(clock.playing);
                mixer.preview["restart"] = json!(false);
            }
        }
    }
    let (mut receipt, mut message) = mixer.dispatch(request, now);
    if receipt.error.is_some() {
        *mixer = before;
        receipt.state = mixer.clone();
        return Ok(receipt);
    }

    let mut deferred_kill = Vec::new();
    let mut dropped_players = Vec::new();
    {
        if let Some(p) = mixer.audio_preview.as_mut() {
            if before.audio_preview.is_none() || action.as_deref() == Some("play") {
                if let Err(error) = p.prepare_preview() {
                    *mixer = before;
                    receipt.error = Some(error);
                    receipt.state = mixer.clone();
                    return Ok(receipt);
                }
            }
        }
        let promoted = before.audio_preview.is_some() && mixer.audio_preview.is_none() && !discard;
        if mixer.audio_preview.is_none() && (promoted || action.is_some()) {
            let target = mixer.audio_live.as_ref().unwrap();
            let operation = if promoted {
                if target.exists {
                    "play"
                } else {
                    "stop"
                }
            } else {
                action.as_deref().unwrap()
            };
            match engine.execute(target, operation) {
                Ok(st) => mixer.audio_live = Some(st),
                Err(err) => {
                    *mixer = before;
                    receipt.error = Some(err);
                    receipt.state = mixer.clone();
                    return Ok(receipt);
                }
            }
        }
        let mut players = state.1.lock();
        use crate::native_video::Player;
        let rev = mixer.revision;
        if mixer.frame != before.frame {
            let next = if mixer.program["kind"] == "video" {
                Player::start(&mixer.program, mixer.frame, rev, true)
            } else {
                None
            };
            // 有 FFmpeg 却打不开新文件时，不要拆掉正在播的直播画面。
            let missing = mixer.program["kind"] == "video"
                && next.is_none()
                && crate::video_compat::ffmpeg_bin().is_some()
                && mixer.program["path"]
                    .as_str()
                    .map(|p| !std::path::Path::new(p).is_file())
                    .unwrap_or(true);
            if missing {
                drop(players);
                *mixer = before;
                receipt.error = Some("视频文件不存在，已保留当前画面".into());
                receipt.state = mixer.clone();
                return Ok(receipt);
            }
            if let Some(old) = players.outgoing.take() {
                dropped_players.push(old);
            }
            players.rollback = None;
            if mixer.program["kind"] == "video" && next.is_some() {
                players.outgoing = players.live.take();
                if let Some(old) = players.outgoing.as_ref() {
                    old.hush();
                }
                players.live = next;
                players.rollback = Some(before.clone());
            } else if let Some(old) = std::mem::replace(&mut players.live, next) {
                dropped_players.push(old);
            }
        } else if let (Some(action), Some(p)) = (&video, &players.live) {
            if !mixer.pending {
                deferred_kill.push(p.control_defer(&mixer.program, action, rev));
            }
        }
        if mixer.pending {
            if mixer.selection_revision != before.selection_revision || !before.pending {
                let next = if mixer.preview["kind"] == "video" {
                    Player::start(&mixer.preview, mixer.selection_revision, rev, false)
                } else {
                    None
                };
                if let Some(old) = std::mem::replace(&mut players.preview, next) {
                    dropped_players.push(old);
                }
            } else if let (Some(action), Some(p)) = (&video, &players.preview) {
                deferred_kill.push(p.control_defer(&mixer.preview, action, rev));
            }
        } else if let Some(old) = players.preview.take() {
            dropped_players.push(old);
        }
        if mixer.program["kind"] == "video" {
            mixer.program["nativePreview"] = json!(false);
            mixer.program["nativeFrame"] = if players.live.is_some() {
                json!(mixer.frame)
            } else {
                Value::Null
            };
        }
        if mixer.preview["kind"] == "video" {
            mixer.preview["nativeFrame"] = if mixer.pending {
                if players.preview.is_some() {
                    json!(mixer.selection_revision)
                } else {
                    Value::Null
                }
            } else {
                mixer.program["nativeFrame"].clone()
            };
            mixer.preview["nativePreview"] = json!(mixer.pending);
            if discard {
                if let Some(p) = &players.live {
                    p.stamp(&mut mixer.preview);
                }
            }
        }
        if let Some(msg) = message.as_mut() {
            if msg["kind"] == "video" {
                msg["nativeFrame"] = mixer.program["nativeFrame"].clone();
                msg["nativePreview"] = json!(false);
                if let Some(p) = &players.live {
                    p.stamp(msg);
                }
            }
        }
        receipt.state = mixer.clone();
    }
    // 先释放 Stage.0 / Stage.1 锁，再终止旧解码子进程与派发跨窗事件，
    // 彻底避免与主线程 WebView2 IPC 形成锁等待或假死。
    drop(mixer);
    drop(deferred_kill);
    drop(dropped_players);
    if let (Some(mut message), Some(output)) = (message, window.get_webview_window("output")) {
        message["__stage"]["issuedAt"] = json!(issued_at);
        match output.emit_to("output", "output:set", message) {
            Ok(()) => receipt.output = true,
            Err(e) => receipt.delivery_error = Some(e.to_string()),
        }
    }
    if receipt.error.is_none() {
        // invoke 同时返回快照，事件丢失时仍可恢复。
        let _ = window.emit_to("main", "stage:state", &receipt);
    }
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn apply(m: &mut Mixer, value: Value) -> Option<Value> {
        m.apply(serde_json::from_value(value).unwrap()).unwrap()
    }
    #[test]
    fn frozen_reconnect_never_leaks_preview() {
        let mut m = Mixer::default();
        apply(
            &mut m,
            json!({"take":"auto","preview":{"kind":"blank","title":"A"}}),
        );
        apply(&mut m, json!({"frozen":true}));
        assert!(apply(&mut m, json!({"preview":{"kind":"blank","title":"B"}})).is_none());
        apply(&mut m, json!({"black":true}));
        let msg = apply(&mut m, json!({"sync":true})).unwrap();
        assert_eq!(msg["title"], "A");
        assert_eq!(msg["__stage"]["black"], true);
        assert_eq!(msg["__stage"]["frozen"], true);
        assert_eq!(
            apply(&mut m, json!({"frozen":false,"take":"auto"})).unwrap()["title"],
            "B"
        );
    }
    #[test]
    fn discard_and_clock_preserve_live_source() {
        let mut m = Mixer::default();
        apply(
            &mut m,
            json!({"take":"auto","preview":{"kind":"video","path":"A"}}),
        );
        apply(
            &mut m,
            json!({"manual":true,"preview":{"kind":"video","path":"B"}}),
        );
        let msg = apply(
            &mut m,
            json!({"sync":true,"clock":{"frame":1,"path":"B","playing":true,"t":98}}),
        )
        .unwrap();
        assert_eq!(msg["path"], "A");
        assert!(msg.get("startAt").is_none());
        apply(
            &mut m,
            json!({"discard":true,"clock":{"frame":1,"path":"A","playing":false,"t":12.5,"loop":true}}),
        );
        assert!(m.program.get("startAt").is_none());
        assert_eq!(m.preview["startAt"], 12.5);
        assert_eq!(m.preview["autoplay"], false);
        assert_eq!(m.preview["loop"], true);
        assert!(!m.pending);
        assert!(m
            .apply(Change {
                preview: Some(json!(42)),
                ..Default::default()
            })
            .is_err());
        assert_eq!(m.frame, 1);
    }
    #[test]
    fn manual_requires_take_even_after_unfreeze() {
        let mut m = Mixer::default();
        apply(&mut m, json!({"manual":true}));
        apply(&mut m, json!({"preview":{"kind":"image","path":"B"}}));
        apply(&mut m, json!({"frozen":true}));
        assert!(m
            .apply(Change {
                take: Some("none".into()),
                ..Default::default()
            })
            .is_err());
        apply(&mut m, json!({"frozen":false}));
        assert_eq!(m.program["kind"], "clear");
        assert!(m
            .apply(Change {
                manual: Some(false),
                ..Default::default()
            })
            .is_err());
        let msg = apply(&mut m, json!({"take":"smooth"})).unwrap();
        assert_eq!(msg["path"], "B");
        assert_eq!(msg["__stage"]["transition"], "smooth");
        assert!(!m.pending);
    }

    fn request(revision: u64, change: Value) -> Request {
        serde_json::from_value(json!({"id":"test","issuedAt":10000,
            "expectedRevision":revision,"change":change}))
        .unwrap()
    }

    #[test]
    fn rejected_commands_return_snapshot_without_mutation() {
        let mut m = Mixer::default();
        let (ok, msg) = m.dispatch(request(0, json!({"toggle":"black"})), 13000);
        assert_eq!(ok.id, "test");
        assert!(ok.error.is_none() && msg.unwrap()["__stage"]["black"] == true);
        for (version, now, change) in [
            (0, 10000, json!({"toggle":"black"})),
            (1, 13001, json!({"toggle":"black"})),
            (1, 9499, json!({"toggle":"black"})),
            (1, 10000, json!({"black":false,"frozen":true})),
            (1, 10000, json!({"preview":42})),
            (1, 10000, json!({})),
        ] {
            let (ack, msg) = m.dispatch(request(version, change), now);
            assert!(ack.error.is_some() && msg.is_none());
            assert_eq!(
                serde_json::to_value(ack.state).unwrap(),
                serde_json::to_value(&ok.state).unwrap()
            );
        }
    }

    #[test]
    fn preview_and_masks_never_publish_without_a_take() {
        let mut m = Mixer::default();
        for change in [
            json!({"preview":{"kind":"blank","body":"private"}}),
            json!({"frozen":true}),
            json!({"black":true}),
            json!({"frozen":false}),
            json!({"sync":true}),
        ] {
            let (ack, msg) = m.dispatch(request(m.revision, change), 10000);
            assert!(ack.error.is_none());
            assert_eq!(m.frame, 0);
            assert_eq!(m.program["kind"], "clear");
            assert!(!msg.is_some_and(|v| v.to_string().contains("private")));
        }
        let (ack, msg) = m.dispatch(
            request(m.revision, json!({"take":"none","previewRevision":1})),
            10000,
        );
        assert!(ack.error.is_none());
        assert_eq!(msg.unwrap()["__stage"]["black"], true);
        assert_eq!(m.program["body"], "private");
        assert_eq!(m.frame, 1);
    }

    #[test]
    fn editing_same_video_in_manual_mode_never_controls_live() {
        let mut m = Mixer::default();
        let (_, msg) = m.dispatch(
            request(
                0,
                json!({"preview":{"kind":"video","path":"A","startAt":6},"take":"auto"}),
            ),
            10000,
        );
        assert!(msg.is_some());
        let live = m.program.clone();
        apply(&mut m, json!({"manual":true}));
        let wrong_bus =
            json!({"previewRevision":1,"video":{"bus":"pgm","path":"A","action":"pause"}});
        let (ack, msg) = m.dispatch(request(m.revision, wrong_bus), 10000);
        assert!(ack.error.is_some() && msg.is_none() && !m.pending);
        for (action, value) in [
            ("seek", json!(90)),
            ("pause", Value::Null),
            ("volume", json!(0.1)),
        ] {
            let (ack, msg) = m.dispatch(
                request(
                    m.revision,
                    json!({"previewRevision":m.preview_revision,
                        "video":{"bus":"pvw","path":"A","action":action,"value":value}}),
                ),
                10000,
            );
            assert!(ack.error.is_none() && msg.is_none() && m.pending);
            assert_eq!(m.program, live);
        }
        assert_eq!(m.preview["startAt"], 90);
        assert_eq!(m.selection_revision, 1);
        let (ack, msg) = m.dispatch(
            request(m.revision, json!({"take":"none","previewRevision":1})),
            10000,
        );
        assert!(ack.error.is_some() && msg.is_none() && m.pending);
        let sync = apply(
            &mut m,
            json!({"sync":true,"clock":{"frame":0,"path":"A","t":90,"playing":false}}),
        )
        .unwrap();
        assert_eq!(sync["startAt"], 6);
        assert!(sync.get("volume").is_none());
        let (_, msg) = m.dispatch(
            request(
                m.revision,
                json!({"discard":true,"previewRevision":m.preview_revision}),
            ),
            10000,
        );
        assert!(msg.is_none() && !m.pending);
        assert_eq!(m.preview, live);
        assert_eq!(m.frame, 1);
    }

    #[test]
    fn stale_auto_release_cannot_publish_newer_selection() {
        let mut m = Mixer::default();
        apply(&mut m, json!({"frozen":true}));
        apply(&mut m, json!({"preview":{"kind":"blank"},"take":"auto"}));
        let (ack, msg) = m.dispatch(
            request(2, json!({"frozen":false,"take":"auto","previewRevision":0})),
            10000,
        );
        assert!(ack.error.is_some() && msg.is_none() && m.frozen && m.pending);
        let (ack, msg) = m.dispatch(
            request(2, json!({"discard":true,"previewRevision":2})),
            10000,
        );
        assert!(ack.error.is_none() && msg.is_none() && m.frozen && !m.pending);
        assert_eq!(m.frame, 0);
    }

    #[test]
    fn queued_take_cannot_publish_replaced_preview() {
        let mut m = Mixer::default();
        for change in [
            json!({"toggle":"manual"}),
            json!({"preview":{"kind":"blank","title":"A"}}),
            json!({"preview":{"kind":"blank","title":"B"}}),
        ] {
            let (ack, msg) = m.dispatch(request(m.revision, change), 10000);
            assert!(ack.error.is_none() && msg.is_none());
        }
        for change in [
            json!({"take":"none","previewRevision":2}),
            json!({"discard":true,"previewRevision":2}),
            json!({"take":"none"}),
        ] {
            assert!(m.dispatch(request(3, change), 10000).0.error.is_some());
            assert_eq!(m.frame, 0);
        }
        let (ack, msg) = m.dispatch(
            request(3, json!({"take":"smooth","previewRevision":3})),
            10000,
        );
        assert_eq!(ack.state.frame, 1);
        assert_eq!(msg.unwrap()["title"], "B");
    }

    #[test]
    fn video_controls_are_bound_to_selection_and_freeze() {
        let mut m = Mixer::default();
        apply(
            &mut m,
            json!({"take":"auto","preview":{"kind":"video","path":"A"}}),
        );
        let seek = |revision| json!({"previewRevision":revision,"video":{"bus":"pgm","path":"A","action":"seek","value":12}});
        let (_, msg) = m.dispatch(request(1, seek(1)), 10000);
        assert_eq!(msg.unwrap()["__stage"]["video"]["action"], "seek");
        assert_eq!(m.program["startAt"], 12);
        apply(&mut m, json!({"frozen":true}));
        assert!(m.dispatch(request(3, seek(1)), 10000).0.error.is_some());
        apply(
            &mut m,
            json!({"take":"auto","preview":{"kind":"video","path":"A"}}),
        );
        assert!(m.dispatch(request(4, seek(1)), 10000).0.error.is_some());
        let (ack, msg) = m.dispatch(
            request(
                4,
                json!({"previewRevision":4,"video":{"bus":"pvw","path":"A","action":"volume","value":0.4}}),
            ),
            10000,
        );
        assert!(ack.error.is_none() && msg.is_none());
        assert!(m.program.get("volume").is_none());
        assert_eq!(
            apply(&mut m, json!({"frozen":false,"take":"auto"})).unwrap()["volume"],
            0.4
        );
    }

    #[test]
    fn audio_preview_take_discard_and_stale_session() {
        let mut m = Mixer {
            audio_live: Some(crate::audio::simulated()),
            ..Default::default()
        };
        apply(&mut m, json!({"manual":true}));
        let edit = |m: &mut Mixer, a: Value| {
            m.dispatch(
                request(
                    m.revision,
                    json!({"previewRevision":m.preview_revision,"audio":a}),
                ),
                10000,
            )
            .0
        };
        for audio in [
            json!({"bus":"pvw","session":1,"action":"seek","t":35}),
            json!({"bus":"pvw","session":1,"action":"set_volume","v":0.2}),
            json!({"bus":"pvw","session":1,"action":"pause"}),
        ] {
            assert!(edit(&mut m, audio).error.is_none());
        }
        let live = m.audio_live.as_ref().unwrap();
        assert!(live.playing && live.position == 3. && live.volume == 0.8);
        let pv = m.audio_preview.as_ref().unwrap();
        assert!(pv.paused && pv.position == 35. && pv.volume == 0.2);
        assert!(apply(&mut m, json!({"sync":true}))
            .unwrap()
            .get("audio_preview")
            .is_none());
        apply(&mut m, json!({"discard":true}));
        assert!(m.audio_preview.is_none());
        let play = json!({"bus":"pvw","session":1,"action":"play","path":"mock.wav"});
        assert!(edit(&mut m, play).error.is_none());
        let rev = m.revision;
        assert!(
            edit(&mut m, json!({"bus":"pvw","session":1,"action":"stop"}))
                .error
                .is_some()
        );
        assert_eq!(m.revision, rev);
        apply(&mut m, json!({"take":"none"}));
        assert_eq!(m.frame, 0);
        assert_eq!(m.audio_live.as_ref().unwrap().session, m.revision);
        assert!(m.audio_preview.is_none());
    }

    #[test]
    fn take_accepts_preview_clock() {
        let mut m = Mixer::default();
        apply(
            &mut m,
            json!({"manual":true,"preview":{"kind":"video","path":"A","startAt":0}}),
        );
        let (ack, msg) = m.dispatch(
            request(
                m.revision,
                json!({"take":"none","previewRevision":m.preview_revision,
                    "clock":{"frame":0,"path":"A","playing":true,"t":12.5}}),
            ),
            10000,
        );
        assert!(ack.error.is_none(), "{:?}", ack.error);
        assert_eq!(msg.unwrap()["path"], "A");
    }

    #[test]
    fn decode_failure_before_first_frame_restores_the_previous_video() {
        let mut mixer = Mixer::default();
        apply(
            &mut mixer,
            json!({"preview":{"kind":"video","path":"A.mp4","startAt":4}}),
        );
        apply(&mut mixer, json!({"take":"none"}));
        let before = mixer.clone();
        let frame_a = mixer.frame;
        apply(
            &mut mixer,
            json!({"preview":{"kind":"video","path":"B.mp4","startAt":0}}),
        );
        apply(&mut mixer, json!({"take":"none"}));
        let frame_b = mixer.frame;
        let revision_b = mixer.revision;
        let mut players = crate::native_video::Players::default();
        players.outgoing = Some(crate::native_video::Player::fixture(frame_a, None, 1));
        players.live = Some(crate::native_video::Player::fixture(frame_b, Some("坏文件"), 0));
        players.rollback = Some(before);
        let bad = rollback_failed_live(&mut mixer, &mut players, frame_b);
        assert!(bad.is_some());
        assert_eq!(mixer.program["path"], "A.mp4");
        assert_eq!(mixer.frame, frame_b);
        assert_eq!(mixer.revision, revision_b + 1);
        assert_eq!(players.live.as_ref().map(|p| p.startup_failed()), Some(false));
        assert_eq!(players.live.as_ref().map(|p| p.frame_id()), Some(frame_b));
        assert!(players.outgoing.is_none());
    }

    #[test]
    fn decode_failure_before_first_frame_restores_the_previous_non_video() {
        let mut mixer = Mixer::default();
        apply(
            &mut mixer,
            json!({"preview":{"kind":"ppt","path":"A.pptx"},"take":"auto"}),
        );
        let before = mixer.clone();
        apply(
            &mut mixer,
            json!({"preview":{"kind":"video","path":"B.mp4","startAt":0},"take":"auto"}),
        );
        let frame_b = mixer.frame;
        let revision_b = mixer.revision;
        let mut players = crate::native_video::Players::default();
        players.live = Some(crate::native_video::Player::fixture(frame_b, Some("坏文件"), 0));
        players.rollback = Some(before);
        let bad = rollback_failed_live(&mut mixer, &mut players, frame_b);
        assert!(bad.is_some());
        assert_eq!(mixer.program["kind"], "ppt");
        assert_eq!(mixer.frame, frame_b);
        assert_eq!(mixer.revision, revision_b + 1);
        assert!(players.live.is_none());
    }
}
