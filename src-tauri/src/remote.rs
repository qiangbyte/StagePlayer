//! 手机远程控制：局域网 HTTP + WebSocket 服务。
//! 手机浏览器打开控制页（内嵌进二进制）→ 输 6 位配对码 → WebSocket → 白名单分发 → 主控执行。
//! 安全：仅局域网、配对码防误连（错 5 次锁 30s）、单客户端、指令白名单、屏蔽会弹对话框的键。

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State as WsState,
    },
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use fast_qr::convert::svg::SvgBuilder;
use fast_qr::QRBuilder;
use parking_lot::Mutex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Listener, Manager, State};

const REMOTE_HTML: &str = include_str!("remote.html");
const DEFAULT_PORT: u16 = 8787;
/// 这些键在主控会触发 window.confirm / 关窗流程，大屏前没人能点，一律屏蔽
const BLOCKED_KEYS: &[&str] = &["escape", "x", "X", "f5"];
/// 动作白名单（remote-main.js 直调的演出动作）
const ALLOWED_ACTIONS: &[&str] = &[
    "toggleBlack", "clearOutput", "prev", "next", "play", "switchModule",
];
const ALLOWED_MODULES: &[&str] = &["audio", "video", "program"];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub running: bool,
    pub addr: String,
    pub code: String,
    pub qr_svg: String,
    pub client_connected: bool,
    pub ip_candidates: Vec<String>,
}

struct Shared {
    code: String,
    addr: Mutex<String>,
    client: AtomicBool,
    fail_count: AtomicU32,
    locked_until: AtomicI64,
    /// 状态回推通道（主控 sp-remote-state → 手机）
    out_tx: Mutex<Option<tokio::sync::mpsc::UnboundedSender<String>>>,
}

impl Shared {
    fn status_payload(&self, client_connected: bool) -> serde_json::Value {
        serde_json::json!({
            "running": true,
            "addr": *self.addr.lock(),
            "code": self.code,
            "clientConnected": client_connected,
        })
    }
}

pub struct RemoteState {
    shared: Arc<Mutex<Option<Arc<Shared>>>>,
    shutdown_tx: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    server: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    running: AtomicBool,
}

impl RemoteState {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Mutex::new(None)),
            shutdown_tx: Mutex::new(None),
            server: Mutex::new(None),
            running: AtomicBool::new(false),
        }
    }

    fn idle_status(&self) -> RemoteStatus {
        RemoteStatus {
            running: false,
            addr: String::new(),
            code: String::new(),
            qr_svg: String::new(),
            client_connected: false,
            ip_candidates: ip_candidates(),
        }
    }
}

fn gen_code() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(nanos.to_le_bytes());
    h.update(std::process::id().to_le_bytes());
    let d = h.finalize();
    let n = u64::from_le_bytes(d[0..8].try_into().unwrap());
    format!("{:06}", n % 1_000_000)
}

/// 主候选 = 默认路由的本机地址（UDP connect 不发数据）；附带本机回环供同机测试
fn ip_candidates() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        if s.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = s.local_addr() {
                out.push(addr.ip().to_string());
            }
        }
    }
    out.push("127.0.0.1".into());
    out
}

fn qr_svg(text: &str) -> String {
    QRBuilder::new(text)
        .build()
        .map(|qr| SvgBuilder::default().to_str(&qr))
        .unwrap_or_default()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tauri::command]
pub async fn remote_start(app: AppHandle, st: State<'_, RemoteState>) -> Result<RemoteStatus, String> {
    if st.running.load(Ordering::SeqCst) {
        let (addr, code, connected) = {
            let g = st.shared.lock();
            match g.as_ref() {
                Some(s) => (s.addr.lock().clone(), s.code.clone(), s.client.load(Ordering::SeqCst)),
                None => (String::new(), String::new(), false),
            }
        };
        return Ok(status_snapshot(&addr, &code, connected));
    }
    let code = gen_code();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let shared = Arc::new(Shared {
        code: code.clone(),
        addr: Mutex::new(String::new()),
        client: AtomicBool::new(false),
        fail_count: AtomicU32::new(0),
        locked_until: AtomicI64::new(0),
        out_tx: Mutex::new(None),
    });

    let server_app = app.clone();
    let server_shared = Arc::clone(&shared);
    let handle = tauri::async_runtime::spawn(async move {
        run_server(server_app, server_shared, shutdown_rx).await;
    });

    // 主控状态回推：sp-remote-state（JSON 字符串）→ 原样转发给手机
    let listen_shared = Arc::clone(&shared);
    app.listen("sp-remote-state", move |ev| {
        if let Some(tx) = listen_shared.out_tx.lock().as_ref() {
            let _ = tx.send(ev.payload().to_string());
        }
    });

    *st.shutdown_tx.lock() = Some(shutdown_tx);
    *st.server.lock() = Some(handle);
    *st.shared.lock() = Some(Arc::clone(&shared));
    st.running.store(true, Ordering::SeqCst);

    // 等服务真正监听上、地址写好再返回（最多 ~3s）
    for _ in 0..30 {
        if !shared.addr.lock().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let addr = shared.addr.lock().clone();
    Ok(status_snapshot(&addr, &code, shared.client.load(Ordering::SeqCst)))
}

#[tauri::command]
pub fn remote_stop(st: State<'_, RemoteState>) -> Result<(), String> {
    if !st.running.swap(false, Ordering::SeqCst) {
        return Ok(());
    }
    if let Some(tx) = st.shutdown_tx.lock().take() {
        let _ = tx.send(true);
    }
    if let Some(h) = st.server.lock().take() {
        h.abort();
    }
    st.shared.lock().take();
    Ok(())
}

#[tauri::command]
pub fn remote_status(st: State<'_, RemoteState>) -> RemoteStatus {
    if !st.running.load(Ordering::SeqCst) {
        return st.idle_status();
    }
    let guard = st.shared.lock();
    let Some(shared) = guard.as_ref() else { return st.idle_status() };
    let addr = shared.addr.lock().clone();
    let code = shared.code.clone();
    let connected = shared.client.load(Ordering::SeqCst);
    drop(guard);
    status_snapshot(&addr, &code, connected)
}

fn status_snapshot(addr: &str, code: &str, connected: bool) -> RemoteStatus {
    let full = if addr.is_empty() { String::new() } else { format!("http://{addr}/") };
    let qr = if full.is_empty() { String::new() } else { qr_svg(&full) };
    RemoteStatus {
        running: true,
        addr: full,
        code: code.to_string(),
        qr_svg: qr,
        client_connected: connected,
        ip_candidates: ip_candidates(),
    }
}

async fn run_server(app: AppHandle, shared: Arc<Shared>, mut shutdown_rx: tokio::sync::watch::Receiver<bool>) {
    // 端口被占自动 +1 重试
    let mut listener = None;
    let mut port = DEFAULT_PORT;
    for _ in 0..10 {
        match tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
            Ok(l) => {
                listener = Some(l);
                break;
            }
            Err(_) => port += 1,
        }
    }
    let Some(listener) = listener else { return };

    let ip = ip_candidates().first().cloned().unwrap_or_default();
    let addr = if ip.is_empty() {
        listener.local_addr().map(|a| a.to_string()).unwrap_or_default()
    } else {
        format!("{ip}:{port}")
    };
    *shared.addr.lock() = addr;

    let st = AppState { shared, app };
    let routes = Router::new()
        .route("/", get(control_page))
        .route("/ws", get(ws_upgrade))
        .with_state(st);
    let _ = axum::serve(listener, routes)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.wait_for(|v| *v).await;
        })
        .await;
}

#[derive(Clone)]
struct AppState {
    shared: Arc<Shared>,
    app: AppHandle,
}

async fn control_page() -> Html<&'static str> {
    Html(REMOTE_HTML)
}

async fn ws_upgrade(
    ws: WebSocketUpgrade,
    Query(params): Query<HashMap<String, String>>,
    WsState(st): WsState<AppState>,
) -> Response {
    let now = now_ms();
    if now < st.shared.locked_until.load(Ordering::SeqCst) {
        return (axum::http::StatusCode::TOO_MANY_REQUESTS, "配对失败次数过多，请稍后再试").into_response();
    }
    let code = params.get("code").map(|s| s.as_str()).unwrap_or("");
    if code != st.shared.code {
        let fails = st.shared.fail_count.fetch_add(1, Ordering::SeqCst) + 1;
        if fails >= 5 {
            st.shared.locked_until.store(now + 30_000, Ordering::SeqCst);
            st.shared.fail_count.store(0, Ordering::SeqCst);
        }
        return (axum::http::StatusCode::UNAUTHORIZED, "配对码不正确").into_response();
    }
    st.shared.fail_count.store(0, Ordering::SeqCst);
    // 单客户端：占位失败说明已有连接
    if st.shared.client.swap(true, Ordering::SeqCst) {
        return (axum::http::StatusCode::CONFLICT, "已有设备连接，请先断开旧设备").into_response();
    }
    ws.on_upgrade(move |socket| ws_loop(socket, st))
}

async fn ws_loop(mut socket: WebSocket, st: AppState) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    *st.shared.out_tx.lock() = Some(tx);
    let _ = st.app.emit("sp-remote-status", serde_json::json!({ "clientConnected": true }));

    loop {
        tokio::select! {
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Text(txt))) => handle_msg(&st.app, st.shared.as_ref(), &txt),
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            Some(out) = rx.recv() => {
                if socket.send(Message::text(out)).await.is_err() {
                    break;
                }
            }
            else => break,
        }
    }
    *st.shared.out_tx.lock() = None;
    st.shared.client.store(false, Ordering::SeqCst);
    let _ = st.app.emit("sp-remote-status", serde_json::json!({ "clientConnected": false }));
}

fn handle_msg(app: &AppHandle, shared: &Shared, raw: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else { return };
    match v.get("type").and_then(|x| x.as_str()) {
        Some("key") => {
            let key = v.get("key").and_then(|x| x.as_str()).unwrap_or("");
            if key.is_empty() || BLOCKED_KEYS.contains(&key) {
                return;
            }
            let shift = v.get("shift").and_then(|x| x.as_bool()).unwrap_or(false);
            let payload = serde_json::json!({ "key": key, "shiftKey": shift });
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("output:key", payload);
            }
        }
        Some("action") => {
            let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
            if !ALLOWED_ACTIONS.contains(&name) {
                return;
            }
            let mut payload = serde_json::json!({ "name": name });
            if name == "switchModule" {
                let m = v.get("module").and_then(|x| x.as_str()).unwrap_or("");
                if !ALLOWED_MODULES.contains(&m) {
                    return;
                }
                payload["module"] = serde_json::json!(m);
            }
            let _ = app.emit("remote:cmd", payload);
        }
        Some("ping") => {
            if let Some(tx) = shared.out_tx.lock().as_ref() {
                let _ = tx.send(r#"{"type":"pong"}"#.to_string());
            }
        }
        _ => {}
    }
}
