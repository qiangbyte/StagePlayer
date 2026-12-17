// 一次请求独占一对管道。主线程保留 Child 的控制权，收发阻塞也能终止。
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

pub const FLAG: &str = "--stage-worker-v1";
pub const MAX_BODY: usize = 32 * 1024 * 1024;
const MAX_JSON: usize = 128 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    version: u8,
    bytes: usize,
    error: Option<String>,
}

fn read_json<T: serde::de::DeserializeOwned>(r: &mut impl Read) -> io::Result<T> {
    let mut size = [0; 4];
    r.read_exact(&mut size)?;
    let n = u32::from_le_bytes(size) as usize;
    if n > MAX_JSON {
        return Err(io::Error::other("消息过长"));
    }
    let mut data = vec![0; n];
    r.read_exact(&mut data)?;
    Ok(serde_json::from_slice(&data)?)
}

fn write_json(w: &mut impl Write, data: &impl Serialize) -> io::Result<()> {
    let bytes = serde_json::to_vec(data)?;
    if bytes.len() > MAX_JSON {
        return Err(io::Error::other("消息过长"));
    }
    w.write_all(&(bytes.len() as u32).to_le_bytes())?;
    w.write_all(&bytes)
}

pub fn serve<T: serde::de::DeserializeOwned>(
    handle: impl FnOnce(T) -> Result<Vec<u8>, String>,
) -> io::Result<()> {
    let request = read_json(&mut io::stdin().lock())?;
    // 父进程持有写端直到子进程退出。主控被强制关闭时也能中断长音频分析。
    thread::Builder::new().spawn(|| {
        let _ = io::stdin().lock().read(&mut [0]);
        std::process::exit(3);
    })?;
    let (data, error) = match handle(request) {
        Ok(data) if data.len() <= MAX_BODY => (data, None),
        Ok(_) => (vec![], Some("分析结果过长".into())),
        Err(e) => (vec![], Some(e)),
    };
    let mut out = io::stdout().lock();
    write_json(
        &mut out,
        &Header {
            version: 1,
            bytes: data.len(),
            error,
        },
    )?;
    out.write_all(&data)?;
    out.flush()
}

// 内层为业务错误，不重试。外层为断管、协议错误、异常退出或超时。
type Reply = io::Result<Result<Vec<u8>, String>>;

fn receive(mut input: impl Read) -> Reply {
    let h: Header = read_json(&mut input)?;
    if h.version != 1 || h.bytes > MAX_BODY || (h.error.is_some() && h.bytes != 0) {
        return Err(io::Error::other("工作进程响应无效"));
    }
    let mut body = vec![0; h.bytes];
    input.read_exact(&mut body)?;
    if input.read(&mut [0])? != 0 {
        return Err(io::Error::other("响应有多余数据"));
    }
    Ok(match h.error {
        Some(e) => Err(e),
        None => Ok(body),
    })
}

fn attempt(mut cmd: Command, request: Vec<u8>, timeout: Duration) -> Reply {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let deadline = Instant::now() + timeout;
    let child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    exchange(child, request, deadline)
}

pub(super) fn exchange(
    mut child: std::process::Child,
    request: Vec<u8>,
    deadline: Instant,
) -> Reply {
    let result = (|| {
        let mut writer = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("工作进程输入管道不可用"))?;
        let reader = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("工作进程输出管道不可用"))?;
        let (tx, rx) = mpsc::channel();
        thread::Builder::new().spawn(move || {
            let reply = writer.write_all(&request).and_then(|_| receive(reader));
            drop(writer);
            let _ = tx.send(reply);
        })?;
        let reply = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "工作进程超时或断开"))??;
        loop {
            if let Some(status) = child.try_wait()? {
                if status.success() {
                    return Ok(reply);
                }
                return Err(io::Error::other(format!("工作进程异常退出 {status}")));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "工作进程退出超时"));
            }
            thread::sleep(Duration::from_millis(5));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

pub fn call(
    mut launch: impl FnMut() -> Command,
    request: &impl Serialize,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    write_json(&mut bytes, request).map_err(|e| e.to_string())?;
    for i in 0..2 {
        match attempt(launch(), bytes.clone(), timeout) {
            Ok(reply) => return reply,
            Err(e) if i == 0 && e.kind() != io::ErrorKind::TimedOut => {
                thread::sleep(Duration::from_millis(100))
            }
            Err(e) => return Err(format!("工作进程不可用：{e}")),
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_incompatible_truncated_oversized_and_trailing_frames() {
        for (version, bytes) in [(2, 1), (1, 2), (1, MAX_BODY + 1), (1, 0)] {
            let mut frame = vec![];
            write_json(
                &mut frame,
                &Header {
                    version,
                    bytes,
                    error: None,
                },
            )
            .unwrap();
            frame.push(1);
            assert!(receive(&frame[..]).is_err());
        }
        let mut data = &u32::MAX.to_le_bytes()[..];
        assert!(read_json::<Header>(&mut data).is_err());
    }
}
