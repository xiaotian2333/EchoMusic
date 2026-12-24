//! echo-xiaomi-cast —— EchoMusic 小米音箱云端投放原生模块。
//!
//! 原理对齐 XiaoaiCast-Pro（MIT）与 songloft-plugin-miot（Apache-2.0）：
//! - 扫码（mijia）或 passToken 登录换取 `micoapi` 的 serviceToken；
//! - 通过 MiNA `/admin/v2/device_list` 拉取账号下的小爱音箱；
//! - 通过 `/remote/ubus` 下发 `player_play_url` / `player_play_music` 让音箱自己去拉取音频 URL，
//!   不做本机 PCM 解码与重编码；播放控制、暂停核验、音量与状态回查同样走 ubus。
//!
//! 凭据仅保存在内存并由主进程用系统 safeStorage 加密后落盘，本模块不写明文凭据文件、不打印 token。

#![deny(unsafe_code)]

mod auth;
mod catalog;
mod control;
mod mina;
mod qr;
mod types;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;
use tokio::sync::Mutex as AsyncMutex;

use crate::types::{
    XiaomiCredentials, XiaomiDeviceInfo, XiaomiLoginResult, XiaomiPauseResult, XiaomiPlayOptions,
    XiaomiPlayResult, XiaomiPlayStatus, XiaomiQrPoll, XiaomiQrStart,
};

pub(crate) struct AppState {
    pub http: reqwest::Client,
    pub session: Mutex<Option<XiaomiCredentials>>,
    pub credentials_version: AtomicU64,
    /// 自动续期 single-flight 互斥锁：同一时刻只允许一个请求执行 passToken 换票。
    pub refresh_lock: AsyncMutex<()>,
    /// 登录失败时间戳（ms），用于 5 次/5 分钟限速窗口，防小米风控。
    pub login_guard: Mutex<Vec<f64>>,
    pub qr_sessions: AsyncMutex<HashMap<String, qr::QrSession>>,
    pub music_api_failed: AsyncMutex<HashSet<String>>,
    pub ubus_locks: Mutex<HashMap<String, std::sync::Arc<AsyncMutex<()>>>>,
}

impl AppState {
    fn new() -> napi::Result<Self> {
        Ok(Self {
            http: auth::build_http_client().map_err(Error::from_reason)?,
            session: Mutex::new(None),
            credentials_version: AtomicU64::new(0),
            refresh_lock: AsyncMutex::new(()),
            login_guard: Mutex::new(Vec::new()),
            qr_sessions: AsyncMutex::new(HashMap::new()),
            music_api_failed: AsyncMutex::new(HashSet::new()),
            ubus_locks: Mutex::new(HashMap::new()),
        })
    }
}

fn state() -> &'static AppState {
    static STATE: OnceLock<AppState> = OnceLock::new();
    STATE.get_or_init(|| AppState::new().expect("初始化 echo-xiaomi-cast HTTP 客户端失败"))
}

fn lock_seconds(state: &AppState) -> u32 {
    state
        .login_guard
        .lock()
        .map(|times| auth::remaining_lock_seconds(&times, auth::now_ms()))
        .unwrap_or(0)
}

#[napi]
pub fn register_log_handler(
    callback: ThreadsafeFunction<echo_native_log::NativeLogEntry>,
) -> Result<()> {
    echo_native_log::set_log_handler(callback)
}

#[napi]
pub async fn start_qr_login() -> Result<XiaomiQrStart> {
    qr::start_qr_login(state()).await.map_err(|err| {
        echo_native_log::error(format!("小米二维码获取失败: {err}"));
        Error::from_reason(err)
    })
}

#[napi]
pub async fn poll_qr_login(session_id: String) -> XiaomiQrPoll {
    qr::poll_qr_login(state(), &session_id).await
}

#[napi]
pub async fn cancel_qr_login(session_id: String) {
    qr::cancel_qr_login(state(), &session_id).await;
}

#[napi]
pub async fn login_with_pass_token(user_id: String, pass_token: String) -> XiaomiLoginResult {
    let app = state();
    let remain = lock_seconds(app);
    if remain > 0 {
        return XiaomiLoginResult {
            ok: false,
            error: Some(format!("登录失败次数过多，请 {remain} 秒后重试")),
            credentials: None,
            lock_remaining_sec: remain,
        };
    }
    let uid = user_id.trim().to_string();
    let ptk = pass_token.trim().to_string();
    let device_id = auth::pass_token_device_id(&uid);
    match auth::exchange_pass_token(&app.http, &uid, &ptk, &device_id, "", Default::default()).await
    {
        Ok((credentials, _)) => {
            if let Ok(mut slot) = app.session.lock() {
                *slot = Some(credentials.clone());
            }
            app.credentials_version.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut times) = app.login_guard.lock() {
                times.clear();
            }
            echo_native_log::info("小米音箱 passToken 登录成功");
            XiaomiLoginResult {
                ok: true,
                error: None,
                credentials: Some(credentials),
                lock_remaining_sec: 0,
            }
        }
        Err(err) => {
            if let Ok(mut times) = app.login_guard.lock() {
                let now = auth::now_ms();
                times.retain(|t| *t > now - auth::LOGIN_WINDOW_MS);
                times.push(now);
            }
            let remain = lock_seconds(app);
            echo_native_log::warn(format!("小米 passToken 登录失败: {err}"));
            XiaomiLoginResult {
                ok: false,
                error: Some(err),
                credentials: None,
                lock_remaining_sec: remain,
            }
        }
    }
}

/// 主进程启动时恢复 safeStorage 解密后的 serviceToken 凭据。
#[napi]
pub fn set_session_credentials(credentials: XiaomiCredentials) -> Result<()> {
    if credentials.user_id.trim().is_empty() || credentials.service_token.trim().is_empty() {
        return Err(Error::from_reason("凭据缺少 userId 或 serviceToken"));
    }
    let mut slot = state()
        .session
        .lock()
        .map_err(|_| Error::from_reason("会话锁已损坏"))?;
    *slot = Some(credentials);
    state().credentials_version.fetch_add(1, Ordering::SeqCst);
    Ok(())
}

/// 导出当前内存中的最新凭据（自动续期后供主进程重新加密保存）。
#[napi]
pub fn get_session_credentials() -> Option<XiaomiCredentials> {
    state().session.lock().ok().and_then(|slot| slot.clone())
}

#[napi]
pub fn credentials_version() -> f64 {
    state().credentials_version.load(Ordering::SeqCst) as f64
}

#[napi]
pub fn has_session_credentials() -> bool {
    state()
        .session
        .lock()
        .map(|slot| slot.is_some())
        .unwrap_or(false)
}

#[napi]
pub async fn clear_session() {
    let app = state();
    if let Ok(mut slot) = app.session.lock() {
        *slot = None;
    }
    app.credentials_version.fetch_add(1, Ordering::SeqCst);
    app.music_api_failed.lock().await.clear();
    app.qr_sessions.lock().await.clear();
}

#[napi]
pub async fn list_devices() -> Result<Vec<XiaomiDeviceInfo>> {
    mina::list_devices(state())
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn play_url(
    device_id: String,
    url: String,
    options: XiaomiPlayOptions,
) -> XiaomiPlayResult {
    control::play_url(state(), &device_id, &url, &options).await
}

#[napi]
pub async fn pause(device_id: String) -> Result<XiaomiPauseResult> {
    control::pause(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn resume(device_id: String) -> Result<()> {
    control::resume(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn stop(device_id: String) -> Result<()> {
    control::stop(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn stop_fast(device_id: String) {
    control::stop_fast(state(), &device_id).await;
}

#[napi]
pub async fn set_volume(device_id: String, volume: u32) -> Result<()> {
    control::set_volume(state(), &device_id, volume)
        .await
        .map_err(Error::from_reason)
}

#[napi]
pub async fn get_play_status(device_id: String) -> Result<XiaomiPlayStatus> {
    mina::get_play_status(state(), &device_id)
        .await
        .map_err(Error::from_reason)
}
