// Windows 系统总音量（默认播放设备）：键盘 Fn+音量键调的就是它。
// 音乐页显示一条「系统」音量条跟着走，也能直接拖它改系统音量。

use serde::Serialize;

#[derive(Serialize, Clone)]
pub struct SystemVolume {
    /// 0~1
    pub volume: f32,
    pub muted: bool,
}

#[cfg(windows)]
mod imp {
    use super::SystemVolume;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eConsole, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    /// Every successful COM initialization must be paired on the same thread.
    /// If the thread already uses STA (e.g. Shell thumbnail COM), RPC_E_CHANGED_MODE
    /// means COM is already active on this thread, so we must NOT call CoUninitialize.
    struct ComApartment {
        need_uninit: bool,
    }

    impl ComApartment {
        fn initialize() -> Result<Self, String> {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                return Ok(Self { need_uninit: true });
            }
            if hr == RPC_E_CHANGED_MODE {
                return Ok(Self { need_uninit: false });
            }
            Err(format!("无法初始化系统音量接口: {hr:?}"))
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            if self.need_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    /// 每次现取默认设备：用户在系统里换了默认声卡也能跟上
    fn endpoint() -> Result<IAudioEndpointVolume, String> {
        unsafe {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("无法读取系统音量: {e}"))?;
            let dev = en
                .GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("没有默认播放设备: {e}"))?;
            dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
                .map_err(|e| format!("无法读取系统音量: {e}"))
        }
    }

    fn read(ep: &IAudioEndpointVolume) -> Result<SystemVolume, String> {
        unsafe {
            let volume = ep.GetMasterVolumeLevelScalar().map_err(|e| e.to_string())?;
            let muted = ep.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            Ok(SystemVolume { volume, muted })
        }
    }

    pub fn get() -> Result<SystemVolume, String> {
        let _com = ComApartment::initialize()?;
        let ep = endpoint()?;
        read(&ep)
    }

    pub fn set(v: f32) -> Result<SystemVolume, String> {
        let _com = ComApartment::initialize()?;
        let ep = endpoint()?;
        unsafe {
            ep.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null())
                .map_err(|e| format!("无法设置系统音量: {e}"))?;
            // 拖系统音量 / 顶栏「系统静音」恢复时顺带取消静音，避免「条上有音量但现场无声」
            let _ = ep.SetMute(false, std::ptr::null());
        }
        read(&ep)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::SystemVolume;
    pub fn get() -> Result<SystemVolume, String> {
        Err("仅支持 Windows".into())
    }
    pub fn set(_v: f32) -> Result<SystemVolume, String> {
        Err("仅支持 Windows".into())
    }
}

/// 读 Windows 系统音量（默认播放设备）
#[tauri::command]
pub async fn system_volume_get() -> Result<SystemVolume, String> {
    tauri::async_runtime::spawn_blocking(imp::get)
        .await
        .map_err(|e| e.to_string())?
}

/// 设 Windows 系统音量（0~1）
#[tauri::command]
pub async fn system_volume_set(v: f32) -> Result<SystemVolume, String> {
    tauri::async_runtime::spawn_blocking(move || imp::set(v))
        .await
        .map_err(|e| e.to_string())?
}
