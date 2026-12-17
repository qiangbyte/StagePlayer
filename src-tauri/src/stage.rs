//! 单一演播状态。仅主控可提交操作，观众窗口只接收 PGM 和遮罩，绝不下发未切出的 PVW。
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};

#[derive(Default)]
pub struct Stage(pub Mutex<Mixer>);

#[derive(Serialize, Clone)]
pub struct Mixer {
    revision: u64,
    frame: u64,
    preview_revision: u64,
    preview: Value,
    program: Value,
    manual: bool,
    frozen: bool,
    black: bool,
    pending: bool,
}

impl Default for Mixer {
    fn default() -> Self {
        let clear = json!({"kind":"clear"});
        Self {
            revision: 0,
            frame: 0,
            preview_revision: 0,
            preview: clear.clone(),
            program: clear,
            manual: false,
            frozen: false,
            black: false,
            pending: false,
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
    sync: bool,
    discard: bool,
    // 只能校准当前直播视频的时间和播放状态，不能替换片源。
    clock: Option<Clock>,
}

#[derive(Deserialize)]
struct Clock {
    frame: Option<u64>,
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
            "pause" | "stop" => target["autoplay"] = json!(false),
            "restart" => {
                target["startAt"] = json!(0);
                target["autoplay"] = json!(true);
            }
            "seek" if self.value.as_f64().is_some_and(|t| t >= 0.) => {
                target["startAt"] = self.value.clone()
            }
            "volume" if self.value.is_number() => target["volume"] = self.value.clone(),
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
        if let Some(video) = change.video {
            if self.frozen && !self.pending {
                return Err("冻结期间不能控制直播视频".into());
            }
            video.update(&mut self.preview)?;
            self.revision += 1;
            if self.pending {
                return Ok(None);
            }
            self.program = self.preview.clone();
            return Ok(Some(
                json!({"__stage":{"revision":self.revision,"frame":self.frame,
                "black":self.black,"frozen":self.frozen,"video":video}}),
            ));
        }
        if change
            .preview
            .as_ref()
            .is_some_and(|p| !p["kind"].is_string())
            || !matches!(change.take.as_deref(), None | Some("smooth" | "none"))
            || (change.discard
                && (!self.manual || change.take.is_some() || change.preview.is_some()))
        {
            return Err("无效的画面操作".into());
        }
        if change.take.is_some() && (self.frozen || !self.manual || !self.pending) {
            return Err("请先解除冻结并进入预监模式".into());
        }
        if change.manual == Some(false) && self.pending && self.manual {
            return Err("预监内容尚未切出".into());
        }
        if let Some(clock) = change.clock {
            if clock.frame.is_none_or(|f| f == self.frame)
                && self.program["kind"] == "video"
                && self.program["path"] == clock.path
            {
                self.program["startAt"] = json!(clock.t.max(0.0));
                self.program["autoplay"] = json!(clock.playing);
                self.program["restart"] = json!(false);
                if let Some(volume) = clock.volume {
                    self.program["volume"] = json!(volume);
                }
                if let Some(looping) = clock.looping {
                    self.program["loop"] = json!(looping);
                }
            }
        }
        if !self.pending && self.program["kind"] == "video" {
            self.preview = self.program.clone();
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
        if change.discard || change.preview.is_some() {
            self.preview_revision = self.revision + 1;
        }
        if change.discard {
            self.preview = self.program.clone();
            self.pending = false;
        }
        let pushed = change.preview.is_some();
        if let Some(preview) = change.preview {
            self.preview = preview;
            self.pending = true;
        }
        let publish = change.take.is_some()
            || (!self.manual && !self.frozen && (pushed || (resume && self.pending)));
        if publish {
            self.program = self.preview.clone();
            self.pending = false;
            self.frame += 1;
        }
        self.revision += 1;
        if !publish && !change.sync && change.black.is_none() && change.frozen.is_none() {
            return Ok(None);
        }
        let mut message = if publish || change.sync {
            self.program.clone()
        } else {
            json!({})
        };
        message["__stage"] = json!({"revision":self.revision,"frame":self.frame,
            "black":self.black,"frozen":self.frozen,"transition":change.take});
        Ok(Some(message))
    }
}

#[tauri::command]
pub fn stage_read(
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
        let count = [
            c.manual.is_some(),
            c.black.is_some(),
            c.frozen.is_some(),
            c.toggle.is_some(),
            c.take.is_some(),
            c.preview.is_some(),
            c.sync,
            c.discard,
            c.video.is_some(),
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
        } else if (c.take.is_some() || c.discard || c.video.is_some())
            && c.preview_revision != Some(self.preview_revision)
        {
            Err("预监画面已变化".into())
        } else if count != 1
            || request.id.is_empty()
            || (c.clock.is_some() && !c.sync && !c.discard)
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
pub fn stage_apply(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Stage>,
    request: Request,
) -> Result<Receipt, String> {
    if window.label() != "main" {
        return Err("仅主控可调度画面".into());
    }
    let mut mixer = state.0.lock();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    let (mut receipt, message) = mixer.dispatch(request, now);
    if let (Some(message), Some(output)) = (message, window.get_webview_window("output")) {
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
        apply(&mut m, json!({"preview":{"kind":"blank","title":"A"}}));
        apply(&mut m, json!({"frozen":true}));
        assert!(apply(&mut m, json!({"preview":{"kind":"blank","title":"B"}})).is_none());
        apply(&mut m, json!({"black":true}));
        let msg = apply(&mut m, json!({"sync":true})).unwrap();
        assert_eq!(msg["title"], "A");
        assert_eq!(msg["__stage"]["black"], true);
        assert_eq!(msg["__stage"]["frozen"], true);
        assert_eq!(
            apply(&mut m, json!({"frozen":false})).unwrap()["title"],
            "B"
        );
    }
    #[test]
    fn discard_and_clock_preserve_live_source() {
        let mut m = Mixer::default();
        apply(&mut m, json!({"preview":{"kind":"video","path":"A"}}));
        apply(
            &mut m,
            json!({"manual":true,"preview":{"kind":"video","path":"B"}}),
        );
        let msg = apply(
            &mut m,
            json!({"sync":true,"clock":{"path":"B","playing":true,"t":98}}),
        )
        .unwrap();
        assert_eq!(msg["path"], "A");
        assert!(msg.get("startAt").is_none());
        apply(
            &mut m,
            json!({"discard":true,"clock":{"path":"A","playing":false,"t":12.5,"loop":true}}),
        );
        assert_eq!(m.preview, m.program);
        assert_eq!(m.program["startAt"], 12.5);
        assert_eq!(m.program["autoplay"], false);
        assert_eq!(m.program["loop"], true);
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
        apply(&mut m, json!({"preview":{"kind":"video","path":"A"}}));
        let seek = |revision| json!({"previewRevision":revision,"video":{"path":"A","action":"seek","value":12}});
        let (_, msg) = m.dispatch(request(1, seek(1)), 10000);
        assert_eq!(msg.unwrap()["__stage"]["video"]["action"], "seek");
        assert_eq!(m.program["startAt"], 12);
        apply(&mut m, json!({"frozen":true}));
        assert!(m.dispatch(request(3, seek(1)), 10000).0.error.is_some());
        apply(&mut m, json!({"preview":{"kind":"video","path":"A"}}));
        assert!(m.dispatch(request(4, seek(1)), 10000).0.error.is_some());
        let (ack, msg) = m.dispatch(
            request(
                4,
                json!({"previewRevision":4,"video":{"path":"A","action":"volume","value":0.4}}),
            ),
            10000,
        );
        assert!(ack.error.is_none() && msg.is_none());
        assert!(m.program.get("volume").is_none());
        assert_eq!(
            apply(&mut m, json!({"frozen":false})).unwrap()["volume"],
            0.4
        );
    }
}
