use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutputDeviceInfo {
    pub device_id: String,
    pub label: String,
    pub is_default: bool,
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use tracing::{info, warn};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, PROPERTYKEY, WAIT_OBJECT_0};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioClient, IAudioRenderClient, IMMDevice, IMMDeviceEnumerator,
        IMMNotificationClient, MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, DEVICE_STATE_ACTIVE, WAVEFORMATEX,
        WAVE_FORMAT_PCM,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::System::Threading::{
        AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
        WaitForSingleObject,
    };
    use windows_core::{implement, w, GUID, PCWSTR, PWSTR};
    use super::AudioOutputDeviceInfo;

    // PKEY_Device_FriendlyName = {a45c254e-df1c-4efd-8020-67d146a850e0}, 14
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };

    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;

    pub fn enumerate_output_devices() -> Vec<AudioOutputDeviceInfo> {
        let mut out = Vec::new();
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            let need_uninit = hr.is_ok();
            let enumerator: Result<IMMDeviceEnumerator, _> =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL);
            if let Ok(en) = enumerator {
                let default_id = en
                    .GetDefaultAudioEndpoint(eRender, eConsole)
                    .ok()
                    .and_then(|d| device_id_string(&d));

                if let Ok(col) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                    let count = col.GetCount().unwrap_or(0);
                    for i in 0..count {
                        if let Ok(dev) = col.Item(i) {
                            if let Some(id) = device_id_string(&dev) {
                                let label = device_friendly_name(&dev)
                                    .unwrap_or_else(|| "Audio Output".to_string());
                                let is_default = default_id.as_deref() == Some(id.as_str());
                                out.push(AudioOutputDeviceInfo {
                                    device_id: id,
                                    label,
                                    is_default,
                                });
                            }
                        }
                    }
                }
            }
            if need_uninit {
                CoUninitialize();
            }
        }
        let _ = WAVE_FORMAT_PCM;
        out
    }

    unsafe fn device_id_string(dev: &IMMDevice) -> Option<String> {
        let pwstr: PWSTR = unsafe { dev.GetId().ok()? };
        let s = unsafe { pwstr.to_string().ok() };
        unsafe { CoTaskMemFree(Some(pwstr.0 as *const c_void)) };
        s
    }

    unsafe fn device_friendly_name(dev: &IMMDevice) -> Option<String> {
        let store = unsafe { dev.OpenPropertyStore(STGM_READ).ok()? };
        let val = unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME).ok()? };
        let pwstr = unsafe { PropVariantToStringAlloc(&val).ok()? };
        let s = unsafe { pwstr.to_string().ok() };
        unsafe { CoTaskMemFree(Some(pwstr.0 as *const c_void)) };
        s
    }

    #[implement(IMMNotificationClient)]
    pub struct DeviceChangeNotifier {
        callback: Arc<dyn Fn() + Send + Sync>,
    }

    impl windows::Win32::Media::Audio::IMMNotificationClient_Impl for DeviceChangeNotifier_Impl {
        fn OnDeviceStateChanged(&self, _pwstrdeviceid: &PCWSTR, _dwnewstate: windows::Win32::Media::Audio::DEVICE_STATE) -> windows::core::Result<()> {
            (self.callback)();
            Ok(())
        }
        fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            (self.callback)();
            Ok(())
        }
        fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
            (self.callback)();
            Ok(())
        }
        fn OnDefaultDeviceChanged(&self, flow: windows::Win32::Media::Audio::EDataFlow, _role: windows::Win32::Media::Audio::ERole, _pwstrdefaultdeviceid: &PCWSTR) -> windows::core::Result<()> {
            if flow == eRender {
                (self.callback)();
            }
            Ok(())
        }
        fn OnPropertyValueChanged(&self, _pwstrdeviceid: &PCWSTR, _key: &PROPERTYKEY) -> windows_core::Result<()> {
            Ok(())
        }
    }

    pub struct WasapiOutputHandle {
        stop: Arc<AtomicBool>,
        join: Option<JoinHandle<()>>,
        pub active_device_id: String,
    }

    impl WasapiOutputHandle {
        pub fn stop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(j) = self.join.take() {
                let _ = j.join();
            }
        }
    }

    impl Drop for WasapiOutputHandle {
        fn drop(&mut self) {
            self.stop();
        }
    }

    /// Starts an event-driven 48 kHz stereo `f32` WASAPI shared-mode render thread
    /// registered with Windows MMCSS `"Pro Audio"` for dropout-free gaming playback.
    pub fn start_wasapi_render(
        requested_device_id: String,
        mut render_fn: Box<dyn FnMut(&mut [f32]) + Send>,
        on_device_event: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<WasapiOutputHandle, String> {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = stop.clone();
        let req_id = requested_device_id.clone();

        let join = thread::Builder::new()
            .name("spotibai-wasapi".into())
            .spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);

                // Register with Windows MMCSS "Pro Audio" scheduler
                let mut task_idx = 0u32;
                let mmcss_handle = AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task_idx).ok();

                let enumerator: IMMDeviceEnumerator = match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                    Ok(e) => e,
                    Err(e) => {
                        warn!("MMDeviceEnumerator failed: {e}");
                        if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                        CoUninitialize();
                        return;
                    }
                };

                let notifier: IMMNotificationClient = DeviceChangeNotifier { callback: on_device_event }.into();
                let _ = enumerator.RegisterEndpointNotificationCallback(&notifier);

                let device_res: windows::core::Result<IMMDevice> = if req_id != "default" && !req_id.is_empty() {
                    let wide: Vec<u16> = req_id.encode_utf16().chain(Some(0)).collect();
                    enumerator
                        .GetDevice(PCWSTR(wide.as_ptr()))
                        .or_else(|_| enumerator.GetDefaultAudioEndpoint(eRender, eConsole))
                } else {
                    enumerator.GetDefaultAudioEndpoint(eRender, eConsole)
                };
                let device: IMMDevice = match device_res {
                    Ok(d) => d,
                    Err(e) => {
                        warn!("GetDefaultAudioEndpoint failed: {e}");
                        let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                        if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                        CoUninitialize();
                        return;
                    }
                };

                let audio_client: IAudioClient = match device.Activate(CLSCTX_ALL, None) {
                    Ok(c) => c,
                    Err(e) => {
                        warn!("IAudioClient Activate failed: {e}");
                        let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                        if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                        CoUninitialize();
                        return;
                    }
                };

                let wfx = WAVEFORMATEX {
                    wFormatTag: WAVE_FORMAT_IEEE_FLOAT_TAG,
                    nChannels: 2,
                    nSamplesPerSec: 48_000,
                    nAvgBytesPerSec: 48_000 * 2 * 4,
                    nBlockAlign: 8,
                    wBitsPerSample: 32,
                    cbSize: 0,
                };

                // 30 ms shared-mode buffer (low latency + immune to game alt-tab jitter)
                let hns_buffer_duration: i64 = 300_000;
                let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK
                    | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                    | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                if let Err(e) = audio_client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, hns_buffer_duration, 0, &wfx, None) {
                    warn!("IAudioClient Initialize failed: {e}");
                    let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                    if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                    CoUninitialize();
                    return;
                }

                let event: HANDLE = match CreateEventW(None, false, false, None) {
                    Ok(ev) => ev,
                    Err(e) => {
                        warn!("CreateEventW failed: {e}");
                        let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                        if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                        CoUninitialize();
                        return;
                    }
                };
                let _ = audio_client.SetEventHandle(event);
                let buffer_frames = audio_client.GetBufferSize().unwrap_or(1440);
                let render_client: IAudioRenderClient = match audio_client.GetService() {
                    Ok(rc) => rc,
                    Err(e) => {
                        warn!("IAudioRenderClient GetService failed: {e}");
                        let _ = CloseHandle(event);
                        let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                        if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                        CoUninitialize();
                        return;
                    }
                };

                // Zero initial buffer before Start()
                if let Ok(ptr) = render_client.GetBuffer(buffer_frames) {
                    let slice = std::slice::from_raw_parts_mut(ptr as *mut f32, buffer_frames as usize * 2);
                    slice.fill(0.0);
                    let _ = render_client.ReleaseBuffer(buffer_frames, 0);
                }

                let _ = audio_client.Start();
                info!("WASAPI render thread started (48 kHz f32 stereo, buffer={buffer_frames} frames, MMCSS=Pro Audio)");

                // Strictly lock-free, allocation-free render loop!
                while !stop_clone.load(Ordering::Acquire) {
                    let wait = WaitForSingleObject(event, 100);
                    if wait != WAIT_OBJECT_0 {
                        continue;
                    }
                    let padding = audio_client.GetCurrentPadding().unwrap_or(0);
                    let avail = buffer_frames.saturating_sub(padding);
                    if avail == 0 {
                        continue;
                    }
                    if let Ok(ptr) = render_client.GetBuffer(avail) {
                        let out_slice = std::slice::from_raw_parts_mut(ptr as *mut f32, avail as usize * 2);
                        render_fn(out_slice);
                        let _ = render_client.ReleaseBuffer(avail, 0);
                    }
                }

                let _ = audio_client.Stop();
                let _ = CloseHandle(event);
                let _ = enumerator.UnregisterEndpointNotificationCallback(&notifier);
                if let Some(h) = mmcss_handle { let _ = AvRevertMmThreadCharacteristics(h); }
                CoUninitialize();
                let _ = Duration::from_millis(0);
            })
            .map_err(|e| format!("spawn WASAPI thread failed: {e}"))?;

        Ok(WasapiOutputHandle {
            stop,
            join: Some(join),
            active_device_id: requested_device_id,
        })
    }
}

#[cfg(not(windows))]
mod imp {
    use std::sync::Arc;
    use super::AudioOutputDeviceInfo;
    pub fn enumerate_output_devices() -> Vec<AudioOutputDeviceInfo> { Vec::new() }
    pub struct WasapiOutputHandle { pub active_device_id: String }
    impl WasapiOutputHandle { pub fn stop(&mut self) {} }
    pub fn start_wasapi_render(
        requested_device_id: String,
        _render_fn: Box<dyn FnMut(&mut [f32]) + Send>,
        _on_device_event: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<WasapiOutputHandle, String> {
        Ok(WasapiOutputHandle { active_device_id: requested_device_id })
    }
}

pub use imp::{enumerate_output_devices, start_wasapi_render, WasapiOutputHandle};
