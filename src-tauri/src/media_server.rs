//! 本地媒体 HTTP 服务：只监听 127.0.0.1，给视频播放/预览提供带 Range 的流式读取。
//! 替代 asset: 协议——浏览器的媒体栈对 HTTP Range 的缓冲与拖动响应远优于自定义协议
//!（播放卡顿、拖进度迟钝的主因之一）。随机端口 + 随机 token 防本机其它进程/网页猜测；
//! 生命周期 = 进程内 OnceLock 懒启动，随进程退出。

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use base64::Engine as _;
use parking_lot::Mutex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio_util::io::ReaderStream;

#[derive(Clone)]
struct MediaSrv {
    port: u16,
    token: String,
}

static SERVER: Mutex<Option<MediaSrv>> = Mutex::new(None);

/// 返回可直接用于 <video>/<audio> 的地址：http://127.0.0.1:{port}/m/{token}?p={base64url(path)}
#[tauri::command]
pub async fn media_url(path: String) -> Result<String, String> {
    // 初始化不跨 await 持锁（并发首调时后到者让位，避免起两个服务）
    if SERVER.lock().is_none() {
        let srv = start_server().await?;
        let mut guard = SERVER.lock();
        if guard.is_none() {
            *guard = Some(srv);
        }
    }
    let srv = SERVER.lock().as_ref().unwrap().clone();
    let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(path.as_bytes());
    Ok(format!("http://127.0.0.1:{}/m/{}?p={}", srv.port, srv.token, enc))
}

async fn start_server() -> Result<MediaSrv, String> {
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
        let mut h = Sha256::new();
        h.update(nanos.to_le_bytes());
        h.update(std::process::id().to_le_bytes());
        let d = h.finalize();
        d[..8].iter().map(|b| format!("{b:02x}")).collect()
    };

    let state = Arc::new(token.clone());
    let routes = Router::new()
        .route("/m/{token}", get(serve_media))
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
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        _ => "application/octet-stream",
    }
}

async fn serve_media(
    State(token): State<Arc<String>>,
    Path(route_token): Path<String>,
    headers: HeaderMap,
    Query(q): Query<MediaQuery>,
) -> Response {
    if route_token != *token {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = String::from_utf8(
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(q.p.as_bytes())
            .unwrap_or_default(),
    )
    .unwrap_or_default();
    let Ok(meta) = std::fs::metadata(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !meta.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let total = meta.len();
    let mime = mime_by_ext(&path);

    // Range 解析：bytes=start- / bytes=start-end；不支持多段
    let (status, start, end_cap) = match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        Some(v) if v.starts_with("bytes=") => {
            let spec = &v["bytes=".len()..];
            let mut it = spec.splitn(2, '-');
            let start_s = it.next().unwrap_or("").trim();
            let end_s = it.next().unwrap_or("").trim();
            let (s, e) = if start_s.is_empty() {
                // bytes=-N：最后 N 字节
                let n: u64 = end_s.parse().unwrap_or(0);
                (total.saturating_sub(n), total.saturating_sub(1))
            } else {
                let s: u64 = start_s.parse().unwrap_or(0);
                let e: u64 = if end_s.is_empty() {
                    total.saturating_sub(1)
                } else {
                    end_s.parse().unwrap_or(total.saturating_sub(1)).min(total.saturating_sub(1))
                };
                (s.min(total.saturating_sub(1)), e)
            };
            if s > total.saturating_sub(1) {
                return (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                )
                    .into_response();
            }
            (StatusCode::PARTIAL_CONTENT, s, e)
        }
        _ => (StatusCode::OK, 0, total.saturating_sub(1)),
    };
    let end = end_cap.min(total.saturating_sub(1));
    let len = end - start + 1;

    let mut headers_out = HeaderMap::new();
    headers_out.insert(header::CONTENT_TYPE, mime.parse().unwrap());
    headers_out.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    headers_out.insert(
        header::CONTENT_RANGE,
        format!("bytes {start}-{end}/{total}").parse().unwrap(),
    );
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
                Ok(_) => left -= n as u64,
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

fn _path_buf_unused(p: PathBuf) {}
