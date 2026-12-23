use crate::{plugins::Manifest, wave, worker_ipc};
use serde::{Deserialize, Serialize};
use std::{process::Command, time::Duration};

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Job {
    Wave {
        path: String,
    },
    Notice {
        plugin: Manifest,
        draft: Option<String>,
    },
}

pub fn start_if_worker() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(worker_ipc::FLAG)) {
        return false;
    }
    if worker_ipc::serve(|job| match job {
        Job::Wave { path } => wave::decode(&path),
        Job::Notice { plugin, draft } => plugin.render(draft).map(String::into_bytes),
    })
    .is_err()
    {
        std::process::exit(2);
    }
    true
}

impl Job {
    pub fn run(self) -> Result<Vec<u8>, String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        // 两类任务各自限流，长音频不能占满通知插件的名额。
        use tokio::sync::Semaphore;
        static WAVES: Semaphore = Semaphore::const_new(2);
        static PLUGINS: Semaphore = Semaphore::const_new(2);
        let (pool, secs) = match self {
            Self::Wave { .. } => (&WAVES, 180),
            Self::Notice { .. } => (&PLUGINS, 3),
        };
        let _permit = pool.try_acquire().map_err(|_| "工作进程繁忙，请稍后重试")?;
        worker_ipc::call(
            || {
                let mut cmd = Command::new(&exe);
                cmd.arg(worker_ipc::FLAG);
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                cmd
            },
            &self,
            Duration::from_secs(secs),
        )
    }
}
