//! 局域网双机联动（LAN Sync）：
//! - 主控机（A 机）：启动局域网 axum HTTP + WebSocket 服务（端口 19830~19840）+ UDP 广播发现（19829）
//!   * 毫秒级广播当前画面（output:set）与黑屏状态（output:black）给所有已连接从机
//!   * 暴露白名单 `/media/:token` 给镜像从机直接拉取图片/视频
//!   * 暴露 `/pack/latest` 供从机一键拉取 `.spshow` 整场演出包（免 U 盘拷贝，导入端按哈希去重）
//! - 从机（B 机）：UDP 自动发现局域网主控机（也可手填 IP:端口），原生 WebSocket 实时跟随（支持「直播绿幕字幕跟随」与「主备镜像跟随」），并可一键拉取整场包。

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State as WsState,
    },
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{broadcast, oneshot};
use tokio_util::io::ReaderStream;

const LAN_PORT_START: u16 = 19830;
const LAN_PORT_END: u16 = 19840;
const UDP_DISCOVER_PORT: u16 = 19829;
const BEACON_MAGIC: &str = "STAGEPLAYER_LAN_V1";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanSyncStatus {
    pub running: bool,
    pub ip: String,
    /// 本机可用局域网 IP 候选（已过滤虚拟网卡 / 未连通网卡），便于核对扫错网卡
    pub ip_candidates: Vec<String>,
    pub port: u16,
    pub pin: String,
    pub name: String,
    pub clients: usize,
    pub has_pack: bool,
    pub pack_name: String,
    pub pack_size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeer {
    pub name: String,
    pub ip: String,
    pub port: u16,
    pub has_pin: bool,
    pub version: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPackInfo {
    pub name: String,
    pub size: u64,
    pub pack_id: String,
}

#[derive(Clone)]
struct ServerCtx {
    app: AppHandle,
    pin: String,
    name: String,
    tx: broadcast::Sender<String>,
    clients: Arc<AtomicUsize>,
    last_output: Arc<Mutex<Option<String>>>,
    last_black: Arc<AtomicBool>,
    media_map: Arc<Mutex<HashMap<String, PathBuf>>>,
    pack_slot: Arc<Mutex<Option<(PathBuf, String, u64, String)>>>,
}

struct ActiveServer {
    ip: String,
    port: u16,
    pin: String,
    name: String,
    ctx: ServerCtx,
    stop_tx: Option<oneshot::Sender<()>>,
}

pub struct LanSyncState {
    inner: Mutex<Option<ActiveServer>>,
}

impl LanSyncState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

fn default_host_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "主控电脑".to_string())
}

fn detect_lan_ip() -> String {
    // 复用 remote.rs 的真实物理网卡枚举（跳过 Hyper-V/WSL/虚拟机与代理假 IP，断网纯内网也可用）
    crate::remote::ip_candidates()
        .into_iter()
        .next()
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

fn lan_ip_candidates() -> Vec<String> {
    crate::remote::ip_candidates()
        .into_iter()
        .filter(|ip| ip != "127.0.0.1")
        .collect()
}

fn build_status(guard: &Option<ActiveServer>) -> LanSyncStatus {
    let candidates = lan_ip_candidates();
    match guard {
        Some(srv) => {
            let (has_pack, pack_name, pack_size) = match srv.ctx.pack_slot.lock().as_ref() {
                Some((_, n, sz, _)) => (true, n.clone(), *sz),
                None => (false, String::new(), 0),
            };
            LanSyncStatus {
                running: true,
                ip: srv.ip.clone(),
                ip_candidates: candidates,
                port: srv.port,
                pin: srv.pin.clone(),
                name: srv.name.clone(),
                clients: srv.ctx.clients.load(Ordering::Relaxed),
                has_pack,
                pack_name,
                pack_size,
            }
        }
        None => LanSyncStatus {
            running: false,
            ip: candidates.first().cloned().unwrap_or_else(|| "127.0.0.1".into()),
            ip_candidates: candidates,
            port: 0,
            pin: String::new(),
            name: default_host_name(),
            clients: 0,
            has_pack: false,
            pack_name: String::new(),
            pack_size: 0,
        },
    }
}

#[derive(Deserialize)]
struct AuthQuery {
    #[serde(default)]
    pin: String,
}

fn check_pin(expected: &str, got: &str) -> bool {
    expected.is_empty() || expected == got.trim()
}

async fn handle_ping(WsState(ctx): WsState<ServerCtx>) -> impl IntoResponse {
    let body = serde_json::json!({
        "ok": true,
        "name": ctx.name,
        "version": env!("CARGO_PKG_VERSION"),
        "hasPin": !ctx.pin.is_empty(),
        "clients": ctx.clients.load(Ordering::Relaxed),
    })
    .to_string();
    ([(header::CONTENT_TYPE, "application/json")], body)
}

async fn handle_ws(
    ws: WebSocketUpgrade,
    Query(q): Query<AuthQuery>,
    WsState(ctx): WsState<ServerCtx>,
) -> impl IntoResponse {
    if !check_pin(&ctx.pin, &q.pin) {
        return (StatusCode::UNAUTHORIZED, "配对码错误").into_response();
    }
    ws.on_upgrade(move |socket| serve_ws_client(socket, ctx))
}

// 仅接收当前字幕和排版，不把从机传来的任意输出指令或文件路径转发给主控。
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CaptionReport {
    seq: u64,
    state: String,
    open: bool,
    lines: Vec<String>,
    section: String,
    layout: String,
    font: String,
    color: String,
    scale: f32,
    spacing: f32,
    bottom: f32,
    boxed: bool,
}

fn parse_caption_report(text: &str) -> Option<CaptionReport> {
    if text.len() > 16384 {
        return None;
    }
    let report: CaptionReport = serde_json::from_str(text.strip_prefix("caption:")?).ok()?;
    if report.lines.len() > 64
        || !matches!(
            report.state.as_str(),
            "live" | "empty" | "black" | "clear" | "paused" | "mirror" | "frozen" | "local" | "large"
        )
    {
        return None;
    }
    Some(report)
}

async fn send_ws_msg(socket: &mut WebSocket, msg: Message) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(5), socket.send(msg)).await,
        Ok(Ok(()))
    )
}

async fn serve_ws_client(mut socket: WebSocket, ctx: ServerCtx) {
    static NEXT_CLIENT: AtomicUsize = AtomicUsize::new(1);
    let client = NEXT_CLIENT.fetch_add(1, Ordering::Relaxed);
    let mut last_report: Option<Instant> = None;
    let count = ctx.clients.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = ctx.app.emit("lan-sync:clients", count);
    crate::logger::info("lan-sync", format!("ws client connected, total={count}"));

    // 先订阅广播通道再读取初始快照，防止刚连上时漏掉临界帧
    let mut rx = ctx.tx.subscribe();

    // 刚连上立即补发欢迎 + 最新画面 + 黑屏态 + 最新同步包通知
    let hello = serde_json::json!({
        "type": "hello",
        "name": ctx.name,
        "version": env!("CARGO_PKG_VERSION"),
        "black": ctx.last_black.load(Ordering::Relaxed),
    })
    .to_string();
    let mut alive = send_ws_msg(&mut socket, Message::Text(hello.into())).await;

    let initial_out = ctx.last_output.lock().clone();
    if alive {
        if let Some(msg) = initial_out {
            let stale_video = stale_video_snapshot(&msg);
            if !stale_video {
                alive = send_ws_msg(&mut socket, Message::Text(msg.into())).await;
            }
        }
    }
    let _ = ctx.app.emit("lan-sync:refresh", ());

    let pack_notice = ctx.pack_slot.lock().as_ref().map(|(_, name, size, id)| {
        serde_json::json!({
            "type": "pack-ready",
            "name": name,
            "size": size,
            "packId": id,
        })
        .to_string()
    });
    if alive {
        if let Some(msg) = pack_notice {
            alive = send_ws_msg(&mut socket, Message::Text(msg.into())).await;
        }
    }

    // 从机每 4s 发一次 ping；超过 25s 无任何消息/Pong 判定半开死链，及时清理幽灵从机
    const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(25);
    let mut last_rx = tokio::time::Instant::now();
    let mut keepalive = tokio::time::interval(Duration::from_secs(10));
    keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    while alive {
        tokio::select! {
            _ = keepalive.tick() => {
                if last_rx.elapsed() >= HEARTBEAT_TIMEOUT {
                    crate::logger::warn("lan-sync", "ws client heartbeat timeout, closing stale peer");
                    break;
                }
                if !send_ws_msg(&mut socket, Message::Ping(Vec::new().into())).await {
                    break;
                }
            }
            recv = rx.recv() => {
                match recv {
                    Ok(txt) => {
                        if !send_ws_msg(&mut socket, Message::Text(txt.into())).await {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        crate::logger::warn("lan-sync", format!("ws client lagged skipped={skipped}, resending latest"));
                        let latest = ctx.last_output.lock().clone();
                        if let Some(msg) = latest {
                            let stale_video = stale_video_snapshot(&msg);
                            if !stale_video
                                && !send_ws_msg(&mut socket, Message::Text(msg.into())).await
                            {
                                break;
                            }
                        }
                        let black = serde_json::json!({
                            "type": "black",
                            "black": ctx.last_black.load(Ordering::Relaxed),
                        })
                        .to_string();
                        if !send_ws_msg(&mut socket, Message::Text(black.into())).await {
                            break;
                        }
                        let _ = ctx.app.emit("lan-sync:refresh", ());
                    }
                    Err(_) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        last_rx = tokio::time::Instant::now();
                        if !send_ws_msg(&mut socket, Message::Pong(p)).await {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        last_rx = tokio::time::Instant::now();
                    }
                    Some(Ok(Message::Text(t))) => {
                        last_rx = tokio::time::Instant::now();
                        if t.as_str() == "ping" {
                            if !send_ws_msg(&mut socket, Message::Text("pong".into())).await {
                                break;
                            }
                        } else if t.as_str() == "sync" {
                            let _ = ctx.app.emit("lan-sync:refresh", ());
                        } else if last_report.is_none_or(|at| at.elapsed() >= Duration::from_millis(20)) {
                            if let Some(report) = parse_caption_report(t.as_str()) {
                                last_report = Some(Instant::now());
                                let _ = ctx.app.emit_to("main", "lan-sync:caption", serde_json::json!({
                                    "client": client, "report": report
                                }));
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {
                        last_rx = tokio::time::Instant::now();
                    }
                }
            }
        }
    }

    let _ = ctx.app.emit_to("main", "lan-sync:caption", serde_json::json!({"client": client, "report": null}));
    let left = ctx.clients.fetch_sub(1, Ordering::Relaxed).saturating_sub(1);
    let _ = ctx.app.emit("lan-sync:clients", left);
    crate::logger::info("lan-sync", format!("ws client disconnected, remaining={left}"));
}

fn mime_for_path(p: &std::path::Path) -> &'static str {
    match p
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        _ => "application/octet-stream",
    }
}

async fn handle_media(
    AxumPath(token): AxumPath<String>,
    Query(q): Query<AuthQuery>,
    headers: HeaderMap,
    WsState(ctx): WsState<ServerCtx>,
) -> impl IntoResponse {
    if !check_pin(&ctx.pin, &q.pin) {
        return (StatusCode::UNAUTHORIZED, "配对码错误").into_response();
    }
    let path = match ctx.media_map.lock().get(&token).cloned() {
        Some(p) => p,
        None => return (StatusCode::NOT_FOUND, "素材未注册").into_response(),
    };
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    crate::media_server::ranged_file_response(&path, mime_for_path(&path), range).await
}

async fn handle_pack_latest(
    Query(q): Query<AuthQuery>,
    WsState(ctx): WsState<ServerCtx>,
) -> impl IntoResponse {
    if !check_pin(&ctx.pin, &q.pin) {
        return (StatusCode::UNAUTHORIZED, "配对码错误").into_response();
    }
    let slot = ctx.pack_slot.lock().clone();
    let Some((path, _name, size, _id)) = slot else {
        return (StatusCode::NOT_FOUND, "主控尚未推送整场包").into_response();
    };
    let file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "同步包文件已失效").into_response(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        "application/octet-stream".parse().unwrap(),
    );
    headers.insert(header::CONTENT_LENGTH, size.to_string().parse().unwrap());
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*".parse().unwrap());
    let stream = ReaderStream::new(file);
    let body = axum::body::Body::from_stream(stream);
    (StatusCode::OK, headers, body).into_response()
}

#[tauri::command]
pub async fn lan_sync_start_master(
    app: AppHandle,
    st: State<'_, LanSyncState>,
    pin: Option<String>,
    name: Option<String>,
) -> Result<LanSyncStatus, String> {
    // 若已运行则先关闭旧实例
    {
        let mut guard = st.inner.lock();
        if let Some(mut old) = guard.take() {
            if let Some(tx) = old.stop_tx.take() {
                let _ = tx.send(());
            }
        }
    }

    let clean_pin = pin.unwrap_or_default().trim().to_string();
    let host_name = name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_host_name);
    let ip = detect_lan_ip();

    let mut listener = None;
    let mut bound_port = 0u16;
    for port in LAN_PORT_START..=LAN_PORT_END {
        if let Ok(l) = tokio::net::TcpListener::bind(("0.0.0.0", port)).await {
            bound_port = port;
            listener = Some(l);
            break;
        }
    }
    let listener = listener.ok_or_else(|| "局域网同步端口 19830–19840 全部被占用".to_string())?;

    let (tx, _) = broadcast::channel::<String>(256);
    let ctx = ServerCtx {
        app,
        pin: clean_pin.clone(),
        name: host_name.clone(),
        tx,
        clients: Arc::new(AtomicUsize::new(0)),
        last_output: Arc::new(Mutex::new(None)),
        last_black: Arc::new(AtomicBool::new(false)),
        media_map: Arc::new(Mutex::new(HashMap::new())),
        pack_slot: Arc::new(Mutex::new(None)),
    };

    let router = Router::new()
        .route("/ping", get(handle_ping))
        .route("/ws", get(handle_ws))
        .route("/media/{token}", get(handle_media))
        .route("/pack/latest", get(handle_pack_latest))
        .with_state(ctx.clone());

    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    let beacon_stop = Arc::new(AtomicBool::new(false));
    let beacon_flag = beacon_stop.clone();

    // 1. 启动 HTTP + WebSocket 服务
    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = stop_rx.await;
                beacon_flag.store(true, Ordering::Relaxed);
            })
            .await;
    });

    // 2. UDP 广播信标：每秒宣告；多网卡时按每张卡各自 IP 绑定发送，避免扫到断开网卡的旧静态 IP
    let beacon_ips = {
        let mut ips = lan_ip_candidates();
        if !ips.iter().any(|x| x == &ip) {
            ips.insert(0, ip.clone());
        }
        if ips.is_empty() {
            ips.push(ip.clone());
        }
        ips
    };
    let beacon_name = host_name.clone();
    let beacon_has_pin = !clean_pin.is_empty();
    tokio::spawn(async move {
        let dest = SocketAddr::new(IpAddr::V4(Ipv4Addr::BROADCAST), UDP_DISCOVER_PORT);
        while !beacon_stop.load(Ordering::Relaxed) {
            for adv_ip in &beacon_ips {
                let payload = serde_json::json!({
                    "magic": BEACON_MAGIC,
                    "name": beacon_name,
                    "ip": adv_ip,
                    "port": bound_port,
                    "hasPin": beacon_has_pin,
                    "version": env!("CARGO_PKG_VERSION"),
                })
                .to_string();
                let bind_addr = format!("{adv_ip}:0");
                if let Ok(sock) = UdpSocket::bind(&bind_addr) {
                    let _ = sock.set_broadcast(true);
                    let _ = sock.send_to(payload.as_bytes(), dest);
                } else if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
                    // 绑定具体网卡失败时退回通配，仍发一遍
                    let _ = sock.set_broadcast(true);
                    let _ = sock.send_to(payload.as_bytes(), dest);
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });

    let mut guard = st.inner.lock();
    crate::logger::info(
        "lan-sync",
        format!("master started ip={ip} port={bound_port} name={host_name} has_pin={}", !clean_pin.is_empty()),
    );
    *guard = Some(ActiveServer {
        ip,
        port: bound_port,
        pin: clean_pin,
        name: host_name,
        ctx,
        stop_tx: Some(stop_tx),
    });
    Ok(build_status(&guard))
}

#[tauri::command]
pub fn lan_sync_stop_master(st: State<'_, LanSyncState>) -> LanSyncStatus {
    let mut guard = st.inner.lock();
    if let Some(mut old) = guard.take() {
        crate::logger::info("lan-sync", format!("master stopped port={}", old.port));
        if let Some(tx) = old.stop_tx.take() {
            let _ = tx.send(());
        }
    }
    build_status(&guard)
}

#[tauri::command]
pub fn lan_sync_status(st: State<'_, LanSyncState>) -> LanSyncStatus {
    let guard = st.inner.lock();
    build_status(&guard)
}

fn stale_video_snapshot(msg: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(msg)
        .ok()
        .and_then(|v| {
            v.get("payload")
                .and_then(|p| p.get("kind"))
                .and_then(|k| k.as_str())
                .map(|k| k == "video")
        })
        .unwrap_or(false)
}

fn set_snapshot_clear(snapshot: &mut Option<String>, cleared: bool) {
    let Some(raw) = snapshot else { return };
    if let Ok(serde_json::Value::Object(mut msg)) = serde_json::from_str(raw) {
        msg.insert("cleared".into(), serde_json::Value::Bool(cleared));
        *raw = serde_json::Value::Object(msg).to_string();
    }
}

#[tauri::command]
pub fn lan_sync_broadcast(
    st: State<'_, LanSyncState>,
    msg_json: String,
    is_output: Option<bool>,
    black: Option<bool>,
    clear_sub: Option<bool>,
) -> Result<usize, String> {
    let guard = st.inner.lock();
    let Some(srv) = guard.as_ref() else {
        return Ok(0);
    };
    if is_output.unwrap_or(false) {
        *srv.ctx.last_output.lock() = Some(msg_json.clone());
    } else if let Some(cleared) = clear_sub {
        set_snapshot_clear(&mut srv.ctx.last_output.lock(), cleared);
    }
    if let Some(b) = black {
        srv.ctx.last_black.store(b, Ordering::Relaxed);
    }
    let _ = srv.ctx.tx.send(msg_json);
    Ok(srv.ctx.clients.load(Ordering::Relaxed))
}

#[tauri::command]
pub fn lan_sync_stage_image(
    st: State<'_, LanSyncState>,
    data_url: String,
) -> Result<String, String> {
    if st.inner.lock().is_none() {
        return Err("主控局域网服务未开启".into());
    }
    let (meta, b64) = data_url
        .split_once(',')
        .ok_or_else(|| "页面图像无效".to_string())?;
    let ext = if meta.contains("image/jpeg") { "jpg" } else { "png" };
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64.trim())
        .map_err(|e| format!("页面图像解码失败：{e}"))?;
    let dir = std::env::temp_dir().join("StagePlayer-LanSync");
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let name = format!("{:x}", hasher.finalize());
    let path = dir.join(format!("page-{}.{}", &name[..16], ext));
    if !path.is_file() {
        fs::write(&path, bytes).map_err(|e| format!("写入页面图像失败：{e}"))?;
    }
    lan_sync_register_media(st, path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn lan_sync_register_media(
    st: State<'_, LanSyncState>,
    path: String,
) -> Result<String, String> {
    let guard = st.inner.lock();
    let srv = guard
        .as_ref()
        .ok_or_else(|| "主控局域网服务未开启".to_string())?;
    let p = PathBuf::from(path.trim());
    if !p.is_file() {
        return Err("素材文件不存在".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(p.to_string_lossy().as_bytes());
    let token = format!("{:x}", hasher.finalize())[..16].to_string();
    {
        let mut map = srv.ctx.media_map.lock();
        map.insert(token.clone(), p);
    }
    let q = if srv.pin.is_empty() {
        String::new()
    } else {
        format!("?pin={}", srv.pin)
    };
    Ok(format!("http://{}:{}/media/{}{}", srv.ip, srv.port, token, q))
}

#[tauri::command]
pub fn lan_sync_stage_pack(
    st: State<'_, LanSyncState>,
    path: String,
    name: String,
) -> Result<LanPackInfo, String> {
    let guard = st.inner.lock();
    let srv = guard
        .as_ref()
        .ok_or_else(|| "主控局域网服务未开启".to_string())?;
    let p = PathBuf::from(path.trim());
    let meta = fs::metadata(&p).map_err(|e| format!("读取同步包失败：{e}"))?;
    let size = meta.len();
    let pack_id = format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    let clean_name = if name.trim().is_empty() {
        "局域网同步演出".to_string()
    } else {
        name.trim().to_string()
    };
    *srv.ctx.pack_slot.lock() = Some((p, clean_name.clone(), size, pack_id.clone()));
    let notice = serde_json::json!({
        "type": "pack-ready",
        "name": clean_name,
        "size": size,
        "packId": pack_id,
    })
    .to_string();
    let _ = srv.ctx.tx.send(notice);
    Ok(LanPackInfo {
        name: clean_name,
        size,
        pack_id,
    })
}

/// 监听局域网 UDP 广播（约 3.5 秒），自动发现同一局域网内的主控机
#[tauri::command]
pub async fn lan_sync_discover() -> Result<Vec<LanPeer>, String> {
    tokio::task::spawn_blocking(|| {
        let sock = UdpSocket::bind(("0.0.0.0", UDP_DISCOVER_PORT))
            .map_err(|e| format!("无法监听局域网发现端口 {UDP_DISCOVER_PORT}：{e}（请关掉本机另一份毅步到位，或检查防火墙 UDP {UDP_DISCOVER_PORT}）"))?;
        let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
        // 主控每秒广播；听 3.5 秒可至少吃到 2～3 帧，避免错过
        let deadline = Instant::now() + Duration::from_millis(3500);
        let mut peers: HashMap<String, LanPeer> = HashMap::new();
        let mut buf = [0u8; 2048];
        while Instant::now() < deadline {
            if let Ok((n, from)) = sock.recv_from(&mut buf) {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&buf[..n]) {
                    if v.get("magic").and_then(|m| m.as_str()) != Some(BEACON_MAGIC) {
                        continue;
                    }
                    let port = v.get("port").and_then(|p| p.as_u64()).unwrap_or(0) as u16;
                    if port == 0 {
                        continue;
                    }
                    // 关键：用 UDP 包实际来源 IP（可达），不要信标里可能写错的断开网卡静态 IP
                    let src_ip = from.ip().to_string();
                    let reported_ip = v
                        .get("ip")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let ip = if src_ip.is_empty() || src_ip == "127.0.0.1" {
                        if reported_ip.is_empty() {
                            continue;
                        }
                        reported_ip
                    } else {
                        src_ip
                    };
                    let key = format!("{ip}:{port}");
                    peers.insert(
                        key,
                        LanPeer {
                            name: v
                                .get("name")
                                .and_then(|s| s.as_str())
                                .unwrap_or("主控电脑")
                                .to_string(),
                            ip,
                            port,
                            has_pin: v.get("hasPin").and_then(|b| b.as_bool()).unwrap_or(false),
                            version: v
                                .get("version")
                                .and_then(|s| s.as_str())
                                .unwrap_or("")
                                .to_string(),
                        },
                    );
                }
            }
        }
        let mut out: Vec<LanPeer> = peers.into_values().collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 从主控机拉取最新 `.spshow` 整场同步包到临时目录，返回本地文件路径供导入
#[tauri::command]
pub async fn lan_sync_pull_pack(
    host: String,
    port: u16,
    pin: Option<String>,
) -> Result<String, String> {
    let clean_host = host.trim().to_string();
    if clean_host.is_empty() || port == 0 {
        return Err("请先连接主控机（地址或端口无效）".into());
    }
    let clean_pin = pin.unwrap_or_default().trim().to_string();
    tokio::task::spawn_blocking(move || {
        let q = if clean_pin.is_empty() {
            String::new()
        } else {
            format!("?pin={clean_pin}")
        };
        let url = format!("http://{clean_host}:{port}/pack/latest{q}");
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(300))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
        let mut resp = client
            .get(&url)
            .send()
            .map_err(|e| format!("连接主控机拉取整场包失败：{e}"))?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err("配对码错误，无法拉取整场包".into());
        }
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err("主控机尚未点击「推送当前整场到从机」".into());
        }
        if !resp.status().is_success() {
            return Err(format!("拉取整场包失败 HTTP {}", resp.status()));
        }
        let dir = std::env::temp_dir().join("StagePlayer-LanSync");
        fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
        // 用时间戳生成独立文件名，避免 Windows 上旧句柄/杀软占用同一文件名导致写入失败
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let dest = dir.join(format!("lan-sync-{ts}.spshow"));
        let mut file = fs::File::create(&dest).map_err(|e| format!("创建本地文件失败：{e}"))?;
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = std::io::Read::read(&mut resp, &mut buf)
                .map_err(|e| format!("传输中断：{e}"))?;
            if n == 0 {
                break;
            }
            file.write_all(&buf[..n])
                .map_err(|e| format!("写入同步包失败：{e}"))?;
        }
        file.flush().map_err(|e| e.to_string())?;
        Ok(dest.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 生成主控机用于局域网同步的临时 `.spshow` 路径
#[tauri::command]
pub fn lan_sync_temp_pack_path() -> Result<String, String> {
    let dir = std::env::temp_dir().join("StagePlayer-LanSync");
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Ok(dir
        .join(format!("master-stage-{ts}.spshow"))
        .to_string_lossy()
        .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_survives_snapshot_replay() {
        let mut snapshot = Some(r#"{"type":"output","seq":8,"payload":{"lines":["甲"]}}"#.into());
        for cleared in [true, false] {
            set_snapshot_clear(&mut snapshot, cleared);
            let msg: serde_json::Value = serde_json::from_str(snapshot.as_ref().unwrap()).unwrap();
            assert_eq!(msg["cleared"], cleared);
            assert_eq!(msg["seq"], 8);
            assert_eq!(msg["payload"]["lines"][0], "甲");
        }
    }

    #[test]
    fn caption_return_is_bounded_and_read_only() {
        let msg = r##"caption:{"seq":4,"state":"live","open":true,"lines":["甲","乙"],"section":"verse","layout":"pair","font":"fzchs","color":"#ffffff","scale":1,"spacing":0,"bottom":4.5,"boxed":false}"##;
        assert_eq!(parse_caption_report(msg).unwrap().lines.len(), 2);
        assert!(parse_caption_report(&msg.replace("live", "output")).is_none());
        assert!(parse_caption_report(&msg.replace("甲", &"甲".repeat(6000))).is_none());
        assert!(parse_caption_report(&msg.replace("{", r#"{"path":"x","#)).is_none());
        assert!(parse_caption_report("sync").is_none());
    }

    #[test]
    fn lagged_video_snapshot_is_stale() {
        assert!(stale_video_snapshot(
            r#"{"type":"output","payload":{"kind":"video","startAt":0}}"#
        ));
        assert!(!stale_video_snapshot(
            r#"{"type":"output","payload":{"kind":"ppt"}}"#
        ));
    }

    #[test]
    fn pin_check_works() {
        assert!(check_pin("", ""));
        assert!(check_pin("", "1234"));
        assert!(check_pin("2580", "2580"));
        assert!(check_pin("2580", " 2580 "));
        assert!(!check_pin("2580", "0000"));
        assert!(!check_pin("2580", ""));
    }
}
