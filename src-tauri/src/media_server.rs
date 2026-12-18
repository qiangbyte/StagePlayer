//! 本地媒体 HTTP 服务：只监听 127.0.0.1，给视频播放/预览提供带 Range 的流式读取。
//! 替代 asset: 协议——浏览器的媒体栈对 HTTP Range 的缓冲与拖动响应远优于自定义协议
//!（播放卡顿、拖进度迟钝的主因之一）。随机端口 + 随机 token 防本机其它进程/网页猜测；
//! 生命周期 = 进程内 OnceLock 懒启动，随进程退出。

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use base64::Engine as _;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio::sync::OnceCell;
use tokio_util::io::ReaderStream;

#[derive(Clone)]
struct MediaSrv {
    port: u16,
    token: String,
}

#[derive(Clone)]
struct MediaState {
    token: String,
    blocked_dirs: Vec<PathBuf>,
}

static SERVER: OnceCell<MediaSrv> = OnceCell::const_new();
static TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);

fn normalize_path_key(p: &std::path::Path) -> String {
    let canon = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let mut s = canon.to_string_lossy().into_owned();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    #[cfg(windows)]
    {
        s = s.replace('/', "\\").to_ascii_lowercase();
    }
    s
}

fn is_sensitive_config_file(path: &std::path::Path, blocked_dirs: &[PathBuf]) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    let sensitive_name = lower == "ai.json"
        || lower == "store.json"
        || lower == "stage.db"
        || lower == "stage.db-wal"
        || lower == "stage.db-shm"
        || (lower.starts_with("store-") && lower.ends_with(".json"))
        || (lower.starts_with("stage-v2-") && lower.ends_with(".json"));
    if !sensitive_name {
        return false;
    }
    let key = normalize_path_key(path);
    blocked_dirs.iter().any(|dir| {
        let dk = normalize_path_key(dir);
        if dk.is_empty() {
            return false;
        }
        let sep = if cfg!(windows) { '\\' } else { '/' };
        key == dk || key.starts_with(&format!("{dk}{sep}"))
    })
}

fn cors_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Range, Content-Type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Accept-Ranges, Content-Range, Content-Length"),
    );
}

async fn serve_options() -> Response {
    let mut headers = HeaderMap::new();
    cors_headers(&mut headers);
    (StatusCode::NO_CONTENT, headers).into_response()
}

/// 返回可直接用于 <video>/<audio>/PDF.js 的地址：http://127.0.0.1:{port}/m/{token}?p={base64url(path)}
#[tauri::command]
pub async fn media_url(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let mut blocked = Vec::new();
    if let Ok(d) = app.path().app_data_dir() {
        blocked.push(d);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            blocked.push(parent.join("data"));
        }
    }
    if is_sensitive_config_file(std::path::Path::new(&path), &blocked) {
        return Err("不允许通过媒体服务访问配置文件".into());
    }
    // tokio OnceCell 保证并发首次调用严格只启动一个 Axum 服务，不泄漏多余监听端口
    let srv = SERVER
        .get_or_try_init(|| start_server(blocked))
        .await?;
    let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(path.as_bytes());
    Ok(format!("http://127.0.0.1:{}/m/{}?p={}", srv.port, srv.token, enc))
}

async fn start_server(blocked_dirs: Vec<PathBuf>) -> Result<MediaSrv, String> {
    // tokio 直接绑定（std 监听器转 tokio 需手动 non-blocking，漏了会卡死 accept）
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("媒体服务启动失败: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token: String = {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
        let ptr = (&port as *const u16) as usize;
        let mut h = Sha256::new();
        h.update(nanos.to_le_bytes());
        h.update(std::process::id().to_le_bytes());
        h.update(port.to_le_bytes());
        h.update(seq.to_le_bytes());
        h.update(ptr.to_le_bytes());
        let d = h.finalize();
        d[..16].iter().map(|b| format!("{b:02x}")).collect()
    };

    let state = Arc::new(MediaState {
        token: token.clone(),
        blocked_dirs,
    });
    let routes = Router::new()
        .route("/m/{token}", get(serve_media).options(serve_options))
        .with_state(state);
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, routes).await;
    });
    Ok(MediaSrv { port, token })
}

#[derive(Deserialize)]
struct MediaQuery {
    p: String,
}

fn mime_by_ext(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" | "f4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" | "divx" | "xvid" => "video/x-msvideo",
        "wmv" | "asf" => "video/x-ms-wmv",
        "flv" => "video/x-flv",
        "ts" | "m2ts" | "mts" => "video/mp2t",
        "mpg" | "mpeg" | "mpe" | "vob" => "video/mpeg",
        "3gp" | "3g2" => "video/3gpp",
        "rm" | "rmvb" => "application/vnd.rn-realmedia",
        "mp3" | "mp2" | "mp1" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "m4b" | "aac" => "audio/mp4",
        "aiff" | "aif" | "aifc" => "audio/aiff",
        "caf" => "audio/x-caf",
        "ac3" => "audio/ac3",
        "amr" => "audio/amr",
        "wma" => "audio/x-ms-wma",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

async fn serve_media(
    State(st): State<Arc<MediaState>>,
    Path(route_token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<MediaQuery>,
) -> Response {
    if route_token != st.token {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = String::from_utf8(
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(q.p.as_bytes())
            .unwrap_or_default(),
    )
    .unwrap_or_default();
    if is_sensitive_config_file(std::path::Path::new(&path), &st.blocked_dirs) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(meta) = std::fs::metadata(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !meta.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let total = meta.len();
    let mime = mime_by_ext(&path);
    let range_hdr = headers.get(header::RANGE).and_then(|v| v.to_str().ok());

    if total == 0 {
        if range_hdr.is_some() {
            return (
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, "bytes */0")],
            )
                .into_response();
        }
        let mut headers_out = HeaderMap::new();
        cors_headers(&mut headers_out);
        headers_out.insert(header::CONTENT_TYPE, mime.parse().unwrap());
        headers_out.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
        headers_out.insert(header::CONTENT_LENGTH, "0".parse().unwrap());
        return (StatusCode::OK, headers_out, Body::empty()).into_response();
    }

    // Range 解析：bytes=start- / bytes=start-end / bytes=-N；不支持多段
    let (status, start, end) = match range_hdr {
        Some(v) if v.starts_with("bytes=") => {
            let spec = v["bytes=".len()..].trim();
            let Some((start_s, end_s)) = spec.split_once('-') else {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                )
                    .into_response();
            };
            let start_s = start_s.trim();
            let end_s = end_s.trim();
            let (s, e) = if start_s.is_empty() {
                // bytes=-N：最后 N 字节
                let Ok(n) = end_s.parse::<u64>() else {
                    return (
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                    )
                        .into_response();
                };
                if n == 0 {
                    return (
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                    )
                        .into_response();
                }
                (total.saturating_sub(n), total - 1)
            } else {
                let Ok(s) = start_s.parse::<u64>() else {
                    return (
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                    )
                        .into_response();
                };
                let e = if end_s.is_empty() {
                    total - 1
                } else {
                    let Ok(parsed_end) = end_s.parse::<u64>() else {
                        return (
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                        )
                            .into_response();
                    };
                    parsed_end.min(total - 1)
                };
                (s, e)
            };
            if s >= total || s > e {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                )
                    .into_response();
            }
            (StatusCode::PARTIAL_CONTENT, s, e)
        }
        _ => (StatusCode::OK, 0, total - 1),
    };
    let len = end - start + 1;

    let mut headers_out = HeaderMap::new();
    cors_headers(&mut headers_out);
    headers_out.insert(header::CONTENT_TYPE, mime.parse().unwrap());
    headers_out.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    if status == StatusCode::PARTIAL_CONTENT {
        headers_out.insert(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}").parse().unwrap(),
        );
    }
    headers_out.insert(header::CONTENT_LENGTH, len.to_string().parse().unwrap());

    let file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, format!("读取失败: {e}")).into_response(),
    };
    let mut file = file;
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let stream = ReaderStream::with_capacity(file.take(len), 256 * 1024);
    (status, headers_out, Body::from_stream(stream)).into_response()
}

/// 预热文件（走 OS 文件缓存，供换节目条目时更快起播）：读取前 N 字节后即中止
pub fn warm_file_sync(path: &str, bytes: u64) {
    if let Ok(mut f) = std::fs::File::open(path) {
        let mut buf = vec![0u8; 256 * 1024];
        let mut left = bytes;
        while left > 0 {
            let n = left.min(buf.len() as u64) as usize;
            match std::io::Read::read(&mut f, &mut buf[..n]) {
                Ok(0) | Err(_) => break,
                Ok(read_n) => left -= read_n as u64,
            }
        }
    }
}

#[tauri::command]
pub async fn media_warm(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        warm_file_sync(&path, 2 * 1024 * 1024);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}
