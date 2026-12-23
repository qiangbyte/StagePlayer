//! 手机远程控制：局域网 HTTP + WebSocket 服务。
//! 手机浏览器打开控制页（内嵌进二进制）→ 输 6 位配对码 → WebSocket → 白名单分发 → 主控执行。
//! 安全：仅局域网、配对码防误连（错 5 次锁 30s）、单客户端、指令白名单、屏蔽会弹对话框的键。

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State as WsState,
    },
    http::{header, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use base64::Engine as _;
use fast_qr::convert::svg::SvgBuilder;
use fast_qr::QRBuilder;
use parking_lot::Mutex;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, EventId, Listener, Manager, State};

const REMOTE_HTML: &str = include_str!("remote.html");
const DEFAULT_PORT: u16 = 8787;
/// 这些键在主控会触发 window.confirm / 关窗流程，大屏前没人能点，一律屏蔽
const BLOCKED_KEYS: &[&str] = &["escape", "x", "X", "f5"];
/// 动作白名单（remote-main.js 直调的演出动作，含 Pad 触控导播台指令）
const ALLOWED_ACTIONS: &[&str] = &[
    "toggleBlack",
    "toggleFreeze",
    "toggleEmergency",
    "clearOutput",
    "prev",
    "next",
    "play",
    "switchModule",
    "jumpProgram",
    "cueProgram",
    "takeProgram",
    "cancelProgram",
    "jumpLyricLine",
    "jumpLyricSection",
    "jumpPage",
    "playMedia",
    "setVolume",
    "nudgeVolume",
    "seekMedia",
    "selectEvent",
    "selectLyricSong",
    "selectPptDoc",
    "selectPdfDoc",
    "addStageNote",
];
const ALLOWED_MODULES: &[&str] = &["program", "lyrics", "audio", "video", "ppt", "pdf"];
const MAX_CLIENTS: usize = 12;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub running: bool,
    pub addr: String,
    pub code: String,
    pub qr_svg: String,
    pub client_connected: bool,
    pub client_count: usize,
    pub ip_candidates: Vec<String>,
}

struct BoundedCache<V> {
    cap: usize,
    order: VecDeque<String>,
    map: HashMap<String, V>,
}

impl<V> BoundedCache<V> {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }
    fn get(&self, key: &str) -> Option<&V> {
        self.map.get(key)
    }
    fn insert(&mut self, key: String, val: V) {
        if self.map.contains_key(&key) {
            self.map.insert(key, val);
            return;
        }
        while self.map.len() >= self.cap {
            let Some(oldest) = self.order.pop_front() else {
                self.map.clear();
                break;
            };
            self.map.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.map.insert(key, val);
    }
    fn clear(&mut self) {
        self.order.clear();
        self.map.clear();
    }
}

struct Shared {
    id: u64,
    code: String,
    addr: Mutex<String>,
    fail_count: AtomicU32,
    locked_until: AtomicI64,
    next_client_id: AtomicU64,
    /// 多设备连接表（有界通道，仅用于点对点 hello/pong，避免慢连接堆积）
    clients: Mutex<HashMap<u64, tokio::sync::mpsc::Sender<String>>>,
    /// 最新广播状态（watch 语义：零积压，新连入和慢连接自动拿到最新一帧）
    state: tokio::sync::watch::Sender<String>,
    /// Pad 缩略图白名单：key → 磁盘图片路径（PPT 原稿位图 / 图片文件，FIFO 淘汰）
    thumb_files: Mutex<BoundedCache<PathBuf>>,
    // 慢连接只读取最新帧，避免在控制消息队列中积压图片。
    preview: tokio::sync::watch::Sender<String>,
    /// Pad 缩略图内存缓存：key → (mime, Bytes)（PDF / 视频截帧，FIFO 淘汰 + 零拷贝响应）
    thumb_data: Mutex<BoundedCache<(String, Bytes)>>,
}

impl Shared {
    fn client_count(&self) -> usize {
        self.clients.lock().len()
    }

    fn broadcast(&self, msg: &str) {
        let _ = self.state.send(msg.to_string());
    }
}

pub struct RemoteState {
    shared: Arc<Mutex<Option<Arc<Shared>>>>,
    shutdown_tx: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    server: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    listener_id: Mutex<Option<EventId>>,
    next_id: AtomicU64,
    running: AtomicBool,
}

impl RemoteState {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Mutex::new(None)),
            shutdown_tx: Mutex::new(None),
            server: Mutex::new(None),
            listener_id: Mutex::new(None),
            next_id: AtomicU64::new(1),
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
            client_count: 0,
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
/// Clash / Surge 等透明代理常用的 Fake-IP 段，不能拿来给手机扫码连局域网。
fn is_fake_or_unusable_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() {
        return true;
    }
    // 169.254/16 APIPA
    if o[0] == 169 && o[1] == 254 {
        return true;
    }
    // 198.18.0.0/15（RFC 2544 / Clash Fake-IP 默认池）
    if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
        return true;
    }
    false
}

fn prefer_lan_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() && !is_fake_or_unusable_v4(ip)
}

fn push_ip(out: &mut Vec<String>, ip: IpAddr) {
    let IpAddr::V4(v4) = ip else { return };
    if is_fake_or_unusable_v4(v4) {
        return;
    }
    let s = v4.to_string();
    if !out.iter().any(|x| x == &s) {
        out.push(s);
    }
}

/// 枚举本机网卡 IPv4（跳过虚拟/假 IP），失败时再退回 UDP 探测。
#[cfg(windows)]
fn list_adapter_ipv4() -> Vec<Ipv4Addr> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, AF_UNSPEC, SOCKADDR_IN};

    // ERROR_BUFFER_OVERFLOW = 111，第一次调用来拿缓冲大小
    const ERROR_BUFFER_OVERFLOW: u32 = 111;
    const ERROR_SUCCESS: u32 = 0;

    unsafe {
        let mut size: u32 = 0;
        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
        let family = AF_UNSPEC.0 as u32;
        let first = GetAdaptersAddresses(family, flags, None, None, &mut size);
        if first != ERROR_BUFFER_OVERFLOW || size == 0 {
            return Vec::new();
        }
        let mut buf = vec![0u8; size as usize];
        let head = buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
        if GetAdaptersAddresses(family, flags, None, Some(head), &mut size) != ERROR_SUCCESS {
            return Vec::new();
        }
        use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;

        let mut out = Vec::new();
        let mut cur = head;
        while !cur.is_null() {
            let adapter = &*cur;
            // 未连通网卡（已拔网线但仍留着静态 IP）绝不能当局域网地址
            if adapter.OperStatus != IfOperStatusUp {
                cur = adapter.Next;
                continue;
            }
            // 跳过 Hyper-V / WSL / 虚拟机网卡，避免扫到主机虚拟交换机地址
            let desc = wide_to_string(adapter.Description);
            let friendly = wide_to_string(adapter.FriendlyName);
            let blob = format!("{desc} {friendly}").to_ascii_lowercase();
            let virtual_nic = [
                "hyper-v",
                "vethernet",
                "wsl",
                "virtualbox",
                "vmware",
                "tailscale",
                "bluetooth",
                "loopback",
                "vpn",
                "tap-windows",
                "wireguard",
                "clash",
                "meta",
            ]
            .iter()
            .any(|k| blob.contains(k));
            if virtual_nic {
                cur = adapter.Next;
                continue;
            }
            let mut uni = adapter.FirstUnicastAddress;
            while !uni.is_null() {
                let ua = &*uni;
                if !ua.Address.lpSockaddr.is_null() {
                    let sa = ua.Address.lpSockaddr;
                    if (*sa).sa_family == AF_INET {
                        let sin = *(sa as *const SOCKADDR_IN);
                        // Windows IN_ADDR.S_addr 是网络字节序
                        let raw = sin.sin_addr.S_un.S_addr;
                        let addr = Ipv4Addr::from(u32::from_be(raw));
                        if prefer_lan_v4(addr) || !is_fake_or_unusable_v4(addr) {
                            out.push(addr);
                        }
                    }
                }
                uni = ua.Next;
            }
            cur = adapter.Next;
        }
        // 常见家用/公司局域网优先于其他私网段
        out.sort_by_key(|ip| {
            let o = ip.octets();
            if o[0] == 192 && o[1] == 168 {
                0u8
            } else if o[0] == 10 {
                1
            } else if o[0] == 172 && (16..=31).contains(&o[1]) {
                2
            } else if ip.is_private() {
                3
            } else {
                4
            }
        });
        out.dedup();
        out
    }
}

#[cfg(windows)]
fn wide_to_string(ptr: windows::core::PWSTR) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { ptr.to_string().unwrap_or_default() }
}

#[cfg(not(windows))]
fn list_adapter_ipv4() -> Vec<Ipv4Addr> {
    Vec::new()
}

fn probe_outbound_ipv4() -> Option<Ipv4Addr> {
    // UDP connect 不发包，只问系统「走哪张网卡出去」——优先真实默认路由
    for dest in ["192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80", "1.1.1.1:80", "8.8.8.8:80"] {
        if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
            if s.connect(dest).is_ok() {
                if let Ok(addr) = s.local_addr() {
                    if let IpAddr::V4(v4) = addr.ip() {
                        if prefer_lan_v4(v4) {
                            return Some(v4);
                        }
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn ip_candidates() -> Vec<String> {
    let mut out = Vec::new();
    // 默认路由出口 IP 放第一（多网卡时最可能是手机/从机所在局域网）
    if let Some(primary) = probe_outbound_ipv4() {
        push_ip(&mut out, IpAddr::V4(primary));
    }
    for ip in list_adapter_ipv4() {
        push_ip(&mut out, IpAddr::V4(ip));
    }
    // 枚举仍为空时再用 UDP 探测兜底
    if out.is_empty() {
        for dest in ["192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80", "8.8.8.8:80"] {
            if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
                if s.connect(dest).is_ok() {
                    if let Ok(addr) = s.local_addr() {
                        push_ip(&mut out, addr.ip());
                    }
                }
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
        let (addr, code, count) = {
            let g = st.shared.lock();
            match g.as_ref() {
                Some(s) => (s.addr.lock().clone(), s.code.clone(), s.client_count()),
                None => (String::new(), String::new(), 0),
            }
        };
        return Ok(status_snapshot(&addr, &code, count));
    }
    let code = gen_code();
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let session_id = st.next_id.fetch_add(1, Ordering::SeqCst);
    let shared = Arc::new(Shared {
        id: session_id,
        code: code.clone(),
        addr: Mutex::new(String::new()),
        fail_count: AtomicU32::new(0),
        locked_until: AtomicI64::new(0),
        next_client_id: AtomicU64::new(1),
        clients: Mutex::new(HashMap::new()),
        state: tokio::sync::watch::channel(String::new()).0,
        thumb_files: Mutex::new(BoundedCache::new(2000)),
        preview: tokio::sync::watch::channel(String::new()).0,
        thumb_data: Mutex::new(BoundedCache::new(400)),
    });

    let server_app = app.clone();
    let server_shared = Arc::clone(&shared);
    let server_shutdown = shutdown_rx.clone();
    let handle = tauri::async_runtime::spawn(async move {
        run_server(server_app, server_shared, server_shutdown).await;
    });

    // 主控状态回推：sp-remote-state（JSON 字符串）→ 广播给所有已连手机/Pad
    if let Some(old_id) = st.listener_id.lock().take() {
        app.unlisten(old_id);
    }
    let listen_shared = Arc::clone(&shared);
    let lid = app.listen("sp-remote-state", move |ev| {
        listen_shared.broadcast(ev.payload());
    });

    *st.listener_id.lock() = Some(lid);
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
    Ok(status_snapshot(&addr, &code, shared.client_count()))
}

#[tauri::command]
pub fn remote_stop(app: AppHandle, st: State<'_, RemoteState>) -> Result<(), String> {
    if !st.running.swap(false, Ordering::SeqCst) {
        return Ok(());
    }
    if let Some(id) = st.listener_id.lock().take() {
        app.unlisten(id);
    }
    if let Some(shared) = st.shared.lock().take() {
        shared.clients.lock().clear();
        shared.thumb_files.lock().clear();
        shared.thumb_data.lock().clear();
    }
    if let Some(tx) = st.shutdown_tx.lock().take() {
        let _ = tx.send(true);
    }
    if let Some(h) = st.server.lock().take() {
        h.abort();
    }
    let _ = app.emit(
        "sp-remote-status",
        serde_json::json!({ "running": false, "clientConnected": false, "clientCount": 0 }),
    );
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
    let count = shared.client_count();
    drop(guard);
    status_snapshot(&addr, &code, count)
}

#[tauri::command]
pub fn remote_publish_preview(st: State<'_, RemoteState>, revision: u64, frame: String) {
    if frame.len() > 1024 * 1024 || !frame.starts_with("data:image/jpeg;base64,") {
        return;
    }
    let Some(shared) = st.shared.lock().clone() else { return };
    if shared.preview.receiver_count() == 0 {
        return;
    }
    let message = serde_json::json!({ "type": "preview", "revision": revision, "frame": frame });
    let _ = shared.preview.send(message.to_string());
}

#[tauri::command]
pub fn remote_register_thumb_files(
    st: State<'_, RemoteState>,
    entries: Vec<(String, String)>,
) -> Result<(), String> {
    let guard = st.shared.lock();
    let Some(shared) = guard.as_ref() else { return Ok(()) };
    let mut map = shared.thumb_files.lock();
    for (key, path) in entries {
        if key.is_empty() || path.is_empty() {
            continue;
        }
        map.insert(key, PathBuf::from(path));
    }
    Ok(())
}

#[tauri::command]
pub async fn remote_register_thumb_data(
    app: AppHandle,
    entries: Vec<(String, String)>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<RemoteState>();
        let guard = st.shared.lock();
        let Some(shared) = guard.as_ref() else { return Ok(()) };
        let mut map = shared.thumb_data.lock();
        for (key, data_url) in entries {
            if key.is_empty() || !data_url.starts_with("data:") {
                continue;
            }
            let Some((head, b64)) = data_url.split_once(";base64,") else { continue };
            let mime = head.trim_start_matches("data:").trim();
            if !mime.starts_with("image/") {
                continue;
            }
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else { continue };
            if bytes.len() > 2 * 1024 * 1024 {
                continue;
            }
            map.insert(key, (mime.to_string(), Bytes::from(bytes)));
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn mime_from_path(p: &std::path::Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

async fn serve_thumb(
    AxumPath(key): AxumPath<String>,
    Query(params): Query<HashMap<String, String>>,
    WsState(st): WsState<AppState>,
) -> Response {
    let code = params.get("code").map(|s| s.as_str()).unwrap_or("");
    if code != st.shared.code {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    if let Some((mime, bytes)) = st.shared.thumb_data.lock().get(&key).cloned() {
        return (
            [
                (header::CONTENT_TYPE, mime),
                (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
            ],
            bytes,
        )
            .into_response();
    }
    let path = st.shared.thumb_files.lock().get(&key).cloned();
    let Some(path) = path else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let Ok(bytes) = tokio::fs::read(&path).await else {
        return (StatusCode::NOT_FOUND, "read failed").into_response();
    };
    let mime = mime_from_path(&path).to_string();
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CACHE_CONTROL, "public, max-age=3600".to_string()),
        ],
        bytes,
    )
        .into_response()
}

fn qr_pair_url(full: &str, code: &str) -> String {
    if full.is_empty() {
        String::new()
    } else if code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()) {
        // 用 URL fragment 传配对码：不会发往服务端日志/代理，扫码打开即自动填码直连
        format!("{full}#code={code}")
    } else {
        full.to_string()
    }
}

fn status_snapshot(addr: &str, code: &str, client_count: usize) -> RemoteStatus {
    let full = if addr.is_empty() { String::new() } else { format!("http://{addr}/") };
    let qr_target = qr_pair_url(&full, code);
    let qr = if qr_target.is_empty() { String::new() } else { qr_svg(&qr_target) };
    RemoteStatus {
        running: true,
        addr: full,
        code: code.to_string(),
        qr_svg: qr,
        client_connected: client_count > 0,
        client_count,
        ip_candidates: ip_candidates(),
    }
}

async fn run_server(app: AppHandle, shared: Arc<Shared>, shutdown_rx: tokio::sync::watch::Receiver<bool>) {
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

    let st = AppState {
        shared,
        app,
        shutdown_rx: shutdown_rx.clone(),
    };
    let routes = Router::new()
        .route("/", get(control_page))
        .route("/remote-page.js", get(control_script))
        .route("/manifest.webmanifest", get(control_manifest))
        .route("/icon.svg", get(control_icon))
        .route("/ws", get(ws_upgrade))
        .route("/thumb/{key}", get(serve_thumb))
        .with_state(st);
    let mut stop_rx = shutdown_rx;
    let _ = axum::serve(listener, routes)
        .with_graceful_shutdown(async move {
            let _ = stop_rx.wait_for(|v| *v).await;
        })
        .await;
}

#[derive(Clone)]
struct AppState {
    shared: Arc<Shared>,
    app: AppHandle,
    shutdown_rx: tokio::sync::watch::Receiver<bool>,
}

async fn control_script() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        include_str!("../../src/js/remote-page.js"),
    )
}

async fn control_page() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Html(REMOTE_HTML),
    )
}

async fn control_manifest() -> impl IntoResponse {
    const MANIFEST: &str = r##"{
  "name": "毅步到位 无线导播台",
  "short_name": "毅步到位",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#0f1015",
  "theme_color": "#0f1015",
  "icons": [
    { "src": "/icon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any maskable" }
  ]
}"##;
    (
        [
            (header::CONTENT_TYPE, "application/manifest+json; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=3600"),
        ],
        MANIFEST,
    )
}

async fn control_icon() -> impl IntoResponse {
    const ICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#3a6fe8"/><stop offset="100%" stop-color="#22c3ee"/></linearGradient></defs>
  <rect width="128" height="128" rx="28" fill="url(#g)"/>
  <polygon points="48,34 94,64 48,94" fill="#ffffff"/>
</svg>"##;
    (
        [
            (header::CONTENT_TYPE, "image/svg+xml; charset=utf-8"),
            (header::CACHE_CONTROL, "public, max-age=86400"),
        ],
        ICON,
    )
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
    {
        let mut map = st.shared.clients.lock();
        map.retain(|_, tx| !tx.is_closed());
        if map.len() >= MAX_CLIENTS {
            return (axum::http::StatusCode::CONFLICT, "连接设备数已达上限（最多 12 台）").into_response();
        }
    }
    ws.on_upgrade(move |socket| ws_loop(socket, st))
}

async fn send_text_with_timeout(socket: &mut WebSocket, text: String, secs: u64) -> bool {
    matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(secs),
            socket.send(Message::text(text)),
        )
        .await,
        Ok(Ok(()))
    )
}

async fn ws_loop(mut socket: WebSocket, mut st: AppState) {
    let mut state_rx = st.shared.state.subscribe();
    let mut preview = st.shared.preview.subscribe();
    let cid = st.shared.next_client_id.fetch_add(1, Ordering::SeqCst);
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(16);
    let _ = tx.try_send(serde_json::json!({ "type": "hello", "clientId": cid }).to_string());
    let initial_state = state_rx.borrow_and_update().clone();
    if !initial_state.is_empty() {
        let _ = tx.try_send(initial_state);
    }
    let count = {
        let mut map = st.shared.clients.lock();
        map.insert(cid, tx.clone());
        map.len()
    };
    let _ = st.app.emit(
        "sp-remote-status",
        serde_json::json!({ "running": true, "clientConnected": count > 0, "clientCount": count }),
    );

    // 手机/Pad 每 5s 发一次 ping；超过 20s 没收到任何消息则判定半开断线
    const HEARTBEAT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
    let mut last_rx = tokio::time::Instant::now();
    let mut watchdog = tokio::time::interval(std::time::Duration::from_secs(5));
    watchdog.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Text(txt))) => {
                        last_rx = tokio::time::Instant::now();
                        handle_msg(&st.app, &tx, &txt, cid);
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {
                        last_rx = tokio::time::Instant::now();
                    }
                    Some(Err(_)) => break,
                }
            }
            Some(out) = rx.recv() => {
                if !send_text_with_timeout(&mut socket, out, 5).await {
                    break;
                }
            }
            Ok(()) = state_rx.changed() => {
                let snapshot = state_rx.borrow_and_update().clone();
                if !snapshot.is_empty() && !send_text_with_timeout(&mut socket, snapshot, 5).await {
                    break;
                }
            }
            Ok(()) = preview.changed() => {
                let frame = preview.borrow_and_update().clone();
                if !frame.is_empty() && !send_text_with_timeout(&mut socket, frame, 3).await {
                    break;
                }
            }
            _ = watchdog.tick() => {
                if last_rx.elapsed() >= HEARTBEAT_TIMEOUT {
                    break;
                }
            }
            changed = st.shutdown_rx.changed() => {
                if changed.is_err() || *st.shutdown_rx.borrow() {
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(1),
                        socket.send(Message::Close(None)),
                    )
                    .await;
                    break;
                }
            }
        }
    }
    let remaining = {
        let mut map = st.shared.clients.lock();
        map.remove(&cid);
        map.len()
    };
    // 只有当前会话仍是活跃会话时才广播断线，防止旧会话覆写新会话状态
    let rs = st.app.state::<RemoteState>();
    let still_mine = rs
        .shared
        .lock()
        .as_ref()
        .is_some_and(|cur| cur.id == st.shared.id);
    if still_mine {
        let _ = st.app.emit(
            "sp-remote-status",
            serde_json::json!({ "running": true, "clientConnected": remaining > 0, "clientCount": remaining }),
        );
    }
}

fn handle_msg(app: &AppHandle, tx: &tokio::sync::mpsc::Sender<String>, raw: &str, cid: u64) {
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
            let mut payload = serde_json::json!({ "name": name, "clientId": cid });
            if name == "switchModule" {
                let m = v.get("module").and_then(|x| x.as_str()).unwrap_or("");
                if !ALLOWED_MODULES.contains(&m) {
                    return;
                }
                payload["module"] = serde_json::json!(m);
            } else if matches!(name, "cueProgram" | "takeProgram" | "cancelProgram") {
                let Some(id) = v.get("id").and_then(|x| x.as_str()) else { return };
                let Some(event) = v.get("eventId").and_then(|x| x.as_str()) else { return };
                let Some(version) = v.get("version").and_then(|x| x.as_u64()) else { return };
                payload["id"] = serde_json::json!(id);
                payload["eventId"] = serde_json::json!(event);
                payload["version"] = serde_json::json!(version);
            } else if name == "jumpProgram" {
                if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                    payload["id"] = serde_json::json!(id);
                } else if let Some(idx) = v.get("index").and_then(|x| x.as_u64()) {
                    payload["index"] = serde_json::json!(idx);
                } else {
                    return;
                }
            } else if name == "jumpLyricLine" || name == "jumpLyricSection" || name == "jumpPage" {
                let Some(idx) = v.get("index").and_then(|x| x.as_u64()) else { return };
                payload["index"] = serde_json::json!(idx);
            } else if name == "playMedia" {
                let Some(path) = v.get("path").and_then(|x| x.as_str()) else { return };
                let kind = v.get("kind").and_then(|x| x.as_str()).unwrap_or("audio");
                if kind != "audio" && kind != "video" {
                    return;
                }
                payload["path"] = serde_json::json!(path);
                payload["kind"] = serde_json::json!(kind);
            } else if name == "setVolume" || name == "seekMedia" {
                let Some(val) = v.get("value").and_then(|x| x.as_f64()) else { return };
                if !val.is_finite() {
                    return;
                }
                payload["value"] = serde_json::json!(val);
            } else if name == "nudgeVolume" {
                let Some(delta) = v.get("delta").and_then(|x| x.as_f64()) else { return };
                if !delta.is_finite() {
                    return;
                }
                payload["delta"] = serde_json::json!(delta);
            } else if name == "selectEvent" || name == "selectLyricSong" {
                let Some(id) = v.get("id").and_then(|x| x.as_str()) else { return };
                payload["id"] = serde_json::json!(id);
            } else if name == "selectPptDoc" || name == "selectPdfDoc" {
                let Some(idx) = v.get("index").and_then(|x| x.as_u64()) else { return };
                payload["index"] = serde_json::json!(idx);
            } else if name == "addStageNote" {
                let text = v.get("text").and_then(|x| x.as_str()).unwrap_or("").trim();
                if text.is_empty() || text.chars().count() > 200 {
                    return;
                }
                payload["text"] = serde_json::json!(text);
                if let Some(color) = v.get("color").and_then(|x| x.as_str()) {
                    payload["color"] = serde_json::json!(color);
                }
            }
            let _ = app.emit("remote:cmd", payload);
        }
        Some("ping") => {
            let _ = tx.try_send(r#"{"type":"pong"}"#.to_string());
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_cache_evicts_oldest_and_updates_in_place() {
        let mut cache = BoundedCache::new(2);
        cache.insert("a".into(), 1);
        cache.insert("b".into(), 2);
        cache.insert("a".into(), 10); // 更新不应挤掉 b
        assert_eq!(cache.get("a"), Some(&10));
        assert_eq!(cache.get("b"), Some(&2));
        cache.insert("c".into(), 3); // 淘汰最早的 a
        assert_eq!(cache.get("a"), None);
        assert_eq!(cache.get("b"), Some(&2));
        assert_eq!(cache.get("c"), Some(&3));
        cache.clear();
        assert_eq!(cache.get("b"), None);
    }

    #[test]
    fn gen_code_produces_six_digits_and_mime_maps_images() {
        let code = gen_code();
        assert_eq!(code.len(), 6);
        assert!(code.chars().all(|c| c.is_ascii_digit()));
        assert_eq!(mime_from_path(std::path::Path::new("a.PNG")), "image/png");
        assert_eq!(mime_from_path(std::path::Path::new("b.jpeg")), "image/jpeg");
        assert_eq!(mime_from_path(std::path::Path::new("c.bin")), "application/octet-stream");
    }

    #[test]
    fn qr_pair_url_embeds_six_digit_code_in_fragment() {
        assert_eq!(qr_pair_url("http://192.168.1.5:8787/", "123456"), "http://192.168.1.5:8787/#code=123456");
        assert_eq!(qr_pair_url("http://192.168.1.5:8787/", ""), "http://192.168.1.5:8787/");
        assert_eq!(qr_pair_url("", "123456"), "");
    }

    #[test]
    fn security_lists_protect_dangerous_keys_and_allow_core_actions() {
        assert!(BLOCKED_KEYS.contains(&"escape"));
        assert!(BLOCKED_KEYS.contains(&"f5"));
        assert!(ALLOWED_ACTIONS.contains(&"toggleBlack"));
        assert!(ALLOWED_ACTIONS.contains(&"next"));
        assert!(ALLOWED_MODULES.contains(&"program"));
    }
}
