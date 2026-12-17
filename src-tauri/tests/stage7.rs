// Only start the real binary in worker mode. No Tauri, devices or show data.
#[path = "../src/worker_ipc.rs"]
#[allow(dead_code)]
mod ipc;
use serde_json::{json, Value};
use std::{
    process::Command,
    time::{Duration, Instant},
};
const TIMEOUT: Duration = Duration::from_secs(5);

fn worker() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_stage-player"));
    cmd.arg(ipc::FLAG);
    cmd
}

fn notice() -> Value {
    let plugin: Value =
        serde_json::from_str(include_str!("../../examples/plugins/notice.json")).unwrap();
    json!({"op":"notice","plugin":plugin,"draft":" 手机静音 "})
}

#[test]
fn process_failure_fixture() {
    match std::env::var("SP_FIXTURE").as_deref() {
        Ok("exit") => std::process::exit(19),
        Ok("hang") => std::thread::sleep(Duration::from_secs(30)),
        _ => {}
    }
}

fn fixture(mode: &str) -> Command {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "process_failure_fixture", "--quiet"])
        .env("SP_FIXTURE", mode);
    cmd
}

#[test]
fn missing_worker_pipes_are_reaped_without_panic() {
    use std::process::Stdio;
    for input in [false, true] {
        let child = fixture("hang")
            .stdin(if input { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let now = Instant::now();
        let err = ipc::exchange(child, vec![], now + TIMEOUT).unwrap_err();
        assert!(err.to_string().contains("管道不可用"));
        assert!(now.elapsed() < TIMEOUT);
    }
}

#[test]
fn crash_reconnects_to_fresh_plugin_host() {
    let mut count = 0;
    let data = ipc::call(
        || {
            count += 1;
            if count == 1 {
                fixture("exit")
            } else {
                worker()
            }
        },
        &notice(),
        TIMEOUT,
    )
    .unwrap();
    assert_eq!(count, 2);
    assert_eq!(data, "温馨提示：请将手机调至静音".as_bytes());
}

#[test]
fn blocked_pipe_times_out_then_next_call_works() {
    let now = Instant::now();
    let mut count = 0;
    let err = ipc::call(
        || {
            count += 1;
            fixture("hang")
        },
        &"x".repeat(120000),
        Duration::from_millis(300),
    )
    .unwrap_err();
    assert!(err.contains("超时"), "{err}");
    assert_eq!(count, 1);
    assert!(now.elapsed() < TIMEOUT);
    assert!(ipc::call(worker, &notice(), TIMEOUT).is_ok());
}

#[test]
fn worker_rechecks_grants_without_retry() {
    let mut job = notice();
    job["plugin"]["permissions"] = json!([]);
    let mut count = 0;
    assert!(ipc::call(
        || {
            count += 1;
            worker()
        },
        &job,
        TIMEOUT
    )
    .unwrap_err()
    .contains("权限"));
    assert_eq!(count, 1);
}

#[test]
fn wave_roundtrip_over_pipe() {
    let path = std::env::temp_dir().join(format!("舞台-{}.wav", std::process::id()));
    let mut file = hound::WavWriter::create(
        &path,
        hound::WavSpec {
            channels: 1,
            sample_rate: 44100,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )
    .unwrap();
    for i in 0..44100 {
        file.write_sample((i % 512) as i16).unwrap();
    }
    file.finalize().unwrap();
    let job = json!({"op":"wave","path":path});
    let data = ipc::call(worker, &job, TIMEOUT);
    std::fs::remove_file(path).unwrap();
    let data = data.unwrap();
    assert_eq!(f64::from_le_bytes(data[..8].try_into().unwrap()), 1.);
    assert_eq!(data.len(), 24 + 900 * 4 + 11 * 30);
    assert!(ipc::call(worker, &job, TIMEOUT).is_err());
}

#[test]
fn repeated_crash_stops_after_one_retry() {
    let mut launches = 0;
    let result = ipc::call(
        || {
            launches += 1;
            fixture("exit")
        },
        &notice(),
        TIMEOUT,
    );
    assert!(result.is_err());
    assert_eq!(launches, 2);
}
