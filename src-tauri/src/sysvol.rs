// 软件当前输出设备的系统音量。
// Windows 可以把某个程序单独送到另一块声卡：系统默认设备的音量键这时管不到软件出声。
// 这里优先跟本进程音频会话所在的设备，没有会话时再跟所选声卡，最后才回落系统默认设备。
// 若软件不在默认设备上，系统音量键改的是默认设备；把这次变化量同步到软件输出设备，声音才会跟着变。

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

#[derive(Serialize, Clone)]
pub struct SystemVolume {
    /// 0~1
    pub volume: f32,
    pub muted: bool,
    /// 实际被控制的输出设备名
    pub device: String,
}

/// 上一次看到的系统默认设备音量，用来把音量键的变化同步到软件输出设备。
static LAST_DEFAULT: Mutex<Option<(f32, bool)>> = Mutex::new(None);
/// 前端最近一次传入的声卡名，后台跟随时沿用。
static WATCH_DEVICE: Mutex<Option<String>> = Mutex::new(None);
static WATCH_ON: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
mod imp {
    use super::{SystemVolume, LAST_DEFAULT};
    use windows::core::Interface;
    use windows::Win32::Devices::Properties::DEVPKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, PROPERTYKEY};
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
        IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
        STGM_READ,
    };
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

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

    fn enumerator() -> Result<IMMDeviceEnumerator, String> {
        unsafe {
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("无法读取系统音量: {e}"))
        }
    }

    fn friendly_name(dev: &IMMDevice) -> Result<String, String> {
        unsafe {
            let store: IPropertyStore = dev
                .OpenPropertyStore(STGM_READ)
                .map_err(|e| format!("无法读取声卡名称: {e}"))?;
            let key = PROPERTYKEY {
                fmtid: DEVPKEY_Device_FriendlyName.fmtid,
                pid: DEVPKEY_Device_FriendlyName.pid,
            };
            let value = store
                .GetValue(&key)
                .map_err(|e| format!("无法读取声卡名称: {e}"))?;
            let pw = PropVariantToStringAlloc(&value)
                .map_err(|e| format!("无法读取声卡名称: {e}"))?;
            let name = pw.to_string().map_err(|e| format!("声卡名称无效: {e}"))?;
            CoTaskMemFree(Some(pw.0 as *const _));
            if name.is_empty() {
                return Err("声卡名称为空".into());
            }
            Ok(name)
        }
    }

    fn endpoint_of(dev: &IMMDevice) -> Result<IAudioEndpointVolume, String> {
        unsafe {
            dev.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None)
                .map_err(|e| format!("无法读取系统音量: {e}"))
        }
    }

    fn default_device(en: &IMMDeviceEnumerator) -> Result<IMMDevice, String> {
        unsafe {
            en.GetDefaultAudioEndpoint(eRender, eConsole)
                .map_err(|e| format!("没有默认播放设备: {e}"))
        }
    }

    fn device_id(dev: &IMMDevice) -> Result<String, String> {
        unsafe {
            let id = dev.GetId().map_err(|e| format!("无法读取声卡: {e}"))?;
            id.to_string().map_err(|e| format!("无法读取声卡: {e}"))
        }
    }

    fn parent_pid(pid: u32) -> Option<u32> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut found = None;
            if Process32FirstW(snap, &mut entry).is_ok() {
                loop {
                    if entry.th32ProcessID == pid {
                        found = Some(entry.th32ParentProcessID);
                        break;
                    }
                    if Process32NextW(snap, &mut entry).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
            found
        }
    }

    /// 主进程，以及 WebView / 输出窗这类子进程，都算本软件出声。
    fn belongs_to_app(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        let me = std::process::id();
        let mut cur = pid;
        for _ in 0..8 {
            if cur == me {
                return true;
            }
            match parent_pid(cur) {
                Some(parent) if parent != 0 && parent != cur => cur = parent,
                _ => return false,
            }
        }
        false
    }

    /// 本进程正在出声的设备。Windows 按应用指定输出时，它可能不是系统默认设备。
    /// 优先正在出声的会话；没有活动会话时，保留最近一次本软件会话所在的设备。
    fn session_device(en: &IMMDeviceEnumerator) -> Result<Option<IMMDevice>, String> {
        let mut inactive = None;
        unsafe {
            let list = en
                .EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)
                .map_err(|e| format!("无法枚举播放设备: {e}"))?;
            let count = list.GetCount().map_err(|e| e.to_string())?;
            for i in 0..count {
                let dev = list.Item(i).map_err(|e| e.to_string())?;
                let mgr: IAudioSessionManager2 = match dev.Activate(CLSCTX_ALL, None) {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                let sessions = match mgr.GetSessionEnumerator() {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let n = sessions.GetCount().unwrap_or(0);
                for s in 0..n {
                    let ctl = match sessions.GetSession(s) {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    let active = ctl.GetState().ok() == Some(AudioSessionStateActive);
                    let ctl2: IAudioSessionControl2 = match ctl.cast() {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    let Some(pid) = ctl2.GetProcessId().ok() else {
                        continue;
                    };
                    if !belongs_to_app(pid) {
                        continue;
                    }
                    if active {
                        return Ok(Some(dev));
                    }
                    if inactive.is_none() {
                        inactive = Some(dev.clone());
                    }
                }
            }
        }
        Ok(inactive)
    }

    fn named_device(en: &IMMDeviceEnumerator, want: &str) -> Result<Option<IMMDevice>, String> {
        let want = want.trim();
        if want.is_empty() {
            return Ok(None);
        }
        unsafe {
            let list = en
                .EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)
                .map_err(|e| format!("无法枚举播放设备: {e}"))?;
            let count = list.GetCount().map_err(|e| e.to_string())?;
            let mut partial = None;
            for i in 0..count {
                let dev = list.Item(i).map_err(|e| e.to_string())?;
                let name = friendly_name(&dev).unwrap_or_default();
                if name == want {
                    return Ok(Some(dev));
                }
                if partial.is_none() && (name.contains(want) || want.contains(&name)) {
                    partial = Some(dev);
                }
            }
            Ok(partial)
        }
    }

    fn target_device(device_name: Option<&str>) -> Result<(IMMDeviceEnumerator, IMMDevice), String> {
        let en = enumerator()?;
        if let Some(dev) = session_device(&en)? {
            return Ok((en, dev));
        }
        if let Some(name) = device_name {
            if let Some(dev) = named_device(&en, name)? {
                return Ok((en, dev));
            }
        }
        let dev = default_device(&en)?;
        Ok((en, dev))
    }

    fn read(ep: &IAudioEndpointVolume) -> Result<(f32, bool), String> {
        unsafe {
            let volume = ep.GetMasterVolumeLevelScalar().map_err(|e| e.to_string())?;
            let muted = ep.GetMute().map(|b| b.as_bool()).unwrap_or(false);
            Ok((volume, muted))
        }
    }

    fn write_volume(ep: &IAudioEndpointVolume, v: f32) -> Result<(), String> {
        unsafe {
            ep.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null())
                .map_err(|e| format!("无法设置系统音量: {e}"))
        }
    }

    fn write_mute(ep: &IAudioEndpointVolume, muted: bool) -> Result<(), String> {
        unsafe {
            ep.SetMute(muted, std::ptr::null())
                .map_err(|e| format!("无法设置系统静音: {e}"))
        }
    }

    /// 软件不在默认设备上时，把系统音量键造成的默认设备变化同步过去。
    fn follow_default(en: &IMMDeviceEnumerator, app: &IMMDevice) -> Result<(), String> {
        let def = default_device(en)?;
        if device_id(&def)? == device_id(app)? {
            return Ok(());
        }
        let def_ep = endpoint_of(&def)?;
        let (def_vol, def_mute) = read(&def_ep)?;
        let mut last = LAST_DEFAULT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((prev_vol, prev_mute)) = *last {
            let app_ep = endpoint_of(app)?;
            if (def_vol - prev_vol).abs() > 0.001 {
                let (app_vol, _) = read(&app_ep)?;
                write_volume(&app_ep, app_vol + (def_vol - prev_vol))?;
            }
            if def_mute != prev_mute {
                write_mute(&app_ep, def_mute)?;
            }
        }
        *last = Some((def_vol, def_mute));
        Ok(())
    }

    fn snapshot(dev: &IMMDevice) -> Result<SystemVolume, String> {
        let ep = endpoint_of(dev)?;
        let (volume, muted) = read(&ep)?;
        Ok(SystemVolume {
            volume,
            muted,
            device: friendly_name(dev).unwrap_or_default(),
        })
    }

    pub fn follow(device_name: Option<String>) -> Result<(), String> {
        let _com = ComApartment::initialize()?;
        let (en, dev) = target_device(device_name.as_deref())?;
        follow_default(&en, &dev)
    }

    pub fn get(device_name: Option<String>) -> Result<SystemVolume, String> {
        let _com = ComApartment::initialize()?;
        let (en, dev) = target_device(device_name.as_deref())?;
        follow_default(&en, &dev)?;
        snapshot(&dev)
    }

    pub fn set(v: f32, device_name: Option<String>) -> Result<SystemVolume, String> {
        let _com = ComApartment::initialize()?;
        let (en, dev) = target_device(device_name.as_deref())?;
        let ep = endpoint_of(&dev)?;
        write_volume(&ep, v)?;
        // 拖系统音量 / 顶栏「系统静音」恢复时顺带取消静音，避免「条上有音量但现场无声」
        let _ = write_mute(&ep, false);
        // 记下当前默认设备音量，避免下一次读取把刚才的拖动又按旧差值改掉
        if let Ok(def) = default_device(&en) {
            if let Ok(def_ep) = endpoint_of(&def) {
                if let Ok(pair) = read(&def_ep) {
                    *LAST_DEFAULT.lock().unwrap_or_else(|e| e.into_inner()) = Some(pair);
                }
            }
        }
        snapshot(&dev)
    }

    #[cfg(test)]
    pub fn default_snapshot() -> Result<(String, f32, bool), String> {
        let _com = ComApartment::initialize()?;
        let en = enumerator()?;
        let dev = default_device(&en)?;
        let ep = endpoint_of(&dev)?;
        let (volume, muted) = read(&ep)?;
        Ok((friendly_name(&dev).unwrap_or_default(), volume, muted))
    }

    #[cfg(test)]
    pub fn set_default_volume(v: f32) -> Result<(), String> {
        let _com = ComApartment::initialize()?;
        let en = enumerator()?;
        let dev = default_device(&en)?;
        let ep = endpoint_of(&dev)?;
        write_volume(&ep, v)
    }
}

#[cfg(not(windows))]
mod imp {
    use super::SystemVolume;
    pub fn follow(_device_name: Option<String>) -> Result<(), String> {
        Ok(())
    }
    pub fn get(_device_name: Option<String>) -> Result<SystemVolume, String> {
        Err("仅支持 Windows".into())
    }
    pub fn set(_v: f32, _device_name: Option<String>) -> Result<SystemVolume, String> {
        Err("仅支持 Windows".into())
    }
}

fn remember_watch(device_name: &Option<String>) {
    *WATCH_DEVICE.lock().unwrap_or_else(|e| e.into_inner()) = device_name.clone();
    if WATCH_ON.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("sysvol-follow".into())
        .spawn(|| loop {
            std::thread::sleep(Duration::from_millis(200));
            let name = WATCH_DEVICE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let _ = imp::follow(name);
        });
}

/// 读软件当前输出设备的系统音量
#[tauri::command]
pub async fn system_volume_get(device_name: Option<String>) -> Result<SystemVolume, String> {
    remember_watch(&device_name);
    tauri::async_runtime::spawn_blocking(move || imp::get(device_name))
        .await
        .map_err(|e| e.to_string())?
}

/// 设软件当前输出设备的系统音量（0~1）
#[tauri::command]
pub async fn system_volume_set(
    v: f32,
    device_name: Option<String>,
) -> Result<SystemVolume, String> {
    remember_watch(&device_name);
    tauri::async_runtime::spawn_blocking(move || imp::set(v, device_name))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    use super::imp;
    use std::time::Duration;

    #[test]
    fn reads_output_device_volume() {
        let st = imp::get(None).expect("应能读取输出设备音量");
        assert!(!st.device.is_empty(), "应返回实际控制的设备名");
        assert!((0.0..=1.0).contains(&st.volume));
    }

    #[test]
    fn follows_this_process_playback_device() {
        use cpal::traits::{DeviceTrait, HostTrait};

        let host = cpal::default_host();
        let default_name = host
            .default_output_device()
            .and_then(|d| d.name().ok())
            .unwrap_or_default();
        let headphone = host.output_devices().ok().and_then(|mut list| {
            list.find(|d| {
                d.name()
                    .map(|n| n.contains("耳机") && n != default_name)
                    .unwrap_or(false)
            })
        });
        let (opened, handle) = if let Some(dev) = headphone.as_ref() {
            let name = dev.name().expect("耳机应有名称");
            let pair = rodio::OutputStream::try_from_device(dev).expect("应能打开耳机");
            (name, pair)
        } else {
            let pair = rodio::OutputStream::try_default().expect("应能打开默认播放设备");
            (default_name.clone(), pair)
        };
        let (_stream, handle) = handle;
        let sink = rodio::Sink::try_new(&handle).expect("应能创建播放");
        sink.set_volume(0.0);
        sink.append(rodio::buffer::SamplesBuffer::new(2, 48_000, vec![0.0f32; 48_000]));
        std::thread::sleep(Duration::from_millis(500));
        let st = imp::get(None).expect("出声后应能读取设备音量");
        assert_eq!(
            st.device, opened,
            "系统音量应跟着本进程实际出声的设备，默认设备是 {default_name}"
        );
        sink.stop();
    }

    #[test]
    fn mirrors_default_volume_keys_onto_playback_device() {
        use cpal::traits::{DeviceTrait, HostTrait};

        let (default_name, default_vol, default_mute) =
            imp::default_snapshot().expect("应能读取默认设备音量");
        if default_mute || default_vol < 0.08 {
            return;
        }
        let host = cpal::default_host();
        let Some(dev) = host.output_devices().ok().and_then(|mut list| {
            list.find(|d| {
                d.name()
                    .map(|n| n.contains("耳机") && n != default_name)
                    .unwrap_or(false)
            })
        }) else {
            return;
        };
        let opened = dev.name().expect("耳机应有名称");
        let (_stream, handle) = rodio::OutputStream::try_from_device(&dev).expect("应能打开耳机");
        let sink = rodio::Sink::try_new(&handle).expect("应能创建播放");
        sink.set_volume(0.0);
        sink.append(rodio::buffer::SamplesBuffer::new(2, 48_000, vec![0.0f32; 96_000]));
        std::thread::sleep(Duration::from_millis(400));

        let before = imp::get(None).expect("应能读取耳机音量");
        assert_eq!(before.device, opened);
        let nudged = (default_vol - 0.04).clamp(0.0, 1.0);
        imp::set_default_volume(nudged).expect("应能改默认设备音量");
        let after = imp::get(None);
        let restored_default = imp::set_default_volume(default_vol);
        let restored_app = imp::set(before.volume, None);
        sink.stop();
        restored_default.expect("应恢复默认设备音量");
        let restored = restored_app.expect("应恢复耳机音量");
        let after = after.expect("默认音量变化后应能同步到耳机");
        assert!(
            (after.volume - (before.volume - 0.04)).abs() < 0.02,
            "默认设备音量键应带动软件出声设备：耳机 {} -> {}，期望约 {}",
            before.volume,
            after.volume,
            before.volume - 0.04
        );
        assert!((restored.volume - before.volume).abs() < 0.02);
    }
}
