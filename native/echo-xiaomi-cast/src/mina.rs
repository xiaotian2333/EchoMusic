//! MiNA（micoapi）云端接口：设备列表、ubus 调用与鉴权失效自动续期。

use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{CONTENT_TYPE, COOKIE, USER_AGENT};
use reqwest::Url;
use serde_json::{json, Value};
use tokio::sync::{Mutex, OwnedMutexGuard};

use crate::auth::{
    exchange_pass_token, random_alphanumeric, strip_mi_json, value_as_string, MINA_BASE, UA_MIHOME,
};
use crate::types::{XiaomiCredentials, XiaomiDeviceInfo, XiaomiPlayStatus};
use crate::AppState;

struct MinaFailure {
    message: String,
    retry_auth: bool,
}

impl MinaFailure {
    fn into_string(self) -> String {
        if self.retry_auth {
            format!("AUTH_EXPIRED: {}", self.message)
        } else {
            self.message
        }
    }
}

async fn do_mina_request(
    client: &reqwest::Client,
    credentials: &XiaomiCredentials,
    path: &str,
    form: Option<&[(String, String)]>,
) -> Result<Value, MinaFailure> {
    let mut url = Url::parse(&format!("{MINA_BASE}{path}")).map_err(|e| MinaFailure {
        message: format!("接口地址非法: {e}"),
        retry_auth: false,
    })?;
    let request_id = format!("app_ios_{}", random_alphanumeric(30));
    url.query_pairs_mut().append_pair("requestId", &request_id);

    let cookie = format!(
        "userId={}; serviceToken={}",
        credentials.user_id, credentials.service_token
    );
    let mut builder = match form {
        None => client.get(url.clone()),
        Some(fields) => {
            let mut pairs: Vec<(String, String)> = fields.to_vec();
            pairs.push(("requestId".to_string(), request_id));
            let body = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
                .finish();
            client
                .post(url.clone())
                .header(
                    CONTENT_TYPE,
                    "application/x-www-form-urlencoded; charset=utf-8",
                )
                .body(body)
        }
    };
    builder = builder
        .header(USER_AGENT, UA_MIHOME)
        .header(COOKIE, cookie)
        .timeout(Duration::from_secs(20));

    let resp = builder.send().await.map_err(|e| MinaFailure {
        message: format!("小米云请求网络异常: {e}"),
        retry_auth: false,
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| MinaFailure {
        message: format!("读取小米云响应失败: {e}"),
        retry_auth: false,
    })?;
    // micoapi 偶尔对失效 serviceToken 或风控请求返回 200 + 登录页 HTML：按鉴权失败自动续期一次。
    if is_html_response(&text) {
        return Err(MinaFailure {
            message: "小米云返回登录页 HTML，准备自动续期 serviceToken".to_string(),
            retry_auth: true,
        });
    }
    let slice = strip_mi_json(&text).map_err(|message| MinaFailure {
        message,
        retry_auth: false,
    })?;
    let json: Value = serde_json::from_str(slice).map_err(|e| MinaFailure {
        message: format!("小米云响应 JSON 解析失败: {e}"),
        retry_auth: false,
    })?;
    let code = json
        .get("code")
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()))
        .unwrap_or(-1);
    let message = value_as_string(json.get("message"));
    if status == 401 || code == 401 {
        return Err(MinaFailure {
            message: format!("小米云鉴权失败 (HTTP {status}, code={code})"),
            retry_auth: true,
        });
    }
    if code != 0 {
        let auth_hint = message.to_ascii_lowercase().contains("auth");
        let desc = if message.is_empty() {
            value_as_string(json.get("description"))
        } else {
            message
        };
        return Err(MinaFailure {
            message: format!("小米云接口返回错误 code={code}: {desc}"),
            retry_auth: auth_hint,
        });
    }
    Ok(json)
}

pub async fn mina_request(
    state: &AppState,
    path: &str,
    form: Option<Vec<(String, String)>>,
) -> Result<Value, String> {
    let credentials = state
        .session
        .lock()
        .map_err(|_| "会话锁已损坏".to_string())?
        .clone()
        .ok_or_else(|| "尚未登录小米账号".to_string())?;

    match do_mina_request(&state.http, &credentials, path, form.as_deref()).await {
        Ok(json) => Ok(json),
        Err(failure) if failure.retry_auth => {
            if credentials.pass_token.trim().is_empty() {
                return Err(failure.into_string());
            }
            // serviceToken 失效：用已保存的 passToken 自动续期一次后重试。
            let refreshed = exchange_pass_token(
                &state.http,
                &credentials.user_id,
                &credentials.pass_token,
                &credentials.device_id,
                &credentials.c_user_id,
                Default::default(),
            )
            .await;
            match refreshed {
                Ok((new_creds, _)) => {
                    if let Ok(mut slot) = state.session.lock() {
                        *slot = Some(new_creds.clone());
                    }
                    state
                        .credentials_version
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if let Ok(mut times) = state.login_guard.lock() {
                        times.clear();
                    }
                    do_mina_request(&state.http, &new_creds, path, form.as_deref())
                        .await
                        .map_err(MinaFailure::into_string)
                }
                Err(err) => Err(format!(
                    "AUTH_EXPIRED: 小米 serviceToken 失效且 passToken 续期失败（{}）",
                    err.chars().take(120).collect::<String>()
                )),
            }
        }
        Err(failure) => Err(failure.into_string()),
    }
}

pub fn device_result_ok(json: &Value) -> bool {
    let Some(data) = json.get("data") else {
        return true;
    };
    let parsed_owned;
    let data_obj = match data {
        Value::Object(_) => data,
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(v) => {
                parsed_owned = v;
                &parsed_owned
            }
            Err(_) => return true,
        },
        _ => return true,
    };
    if let Some(code_value) = data_obj.get("code") {
        let code = code_value
            .as_i64()
            .or_else(|| code_value.as_str()?.trim().parse::<i64>().ok());
        if let Some(c) = code {
            return c == 0;
        }
    }
    true
}

pub async fn acquire_device_lock(state: &AppState, device_id: &str) -> OwnedMutexGuard<()> {
    let lock = {
        let mut map = state
            .ubus_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.entry(device_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

pub async fn ubus_unlocked(
    state: &AppState,
    device_id: &str,
    method: &str,
    path: &str,
    message: Value,
) -> Result<Value, String> {
    let body =
        serde_json::to_string(&message).map_err(|e| format!("ubus message 序列化失败: {e}"))?;
    mina_request(
        state,
        "/remote/ubus",
        Some(vec![
            ("deviceId".to_string(), device_id.to_string()),
            ("message".to_string(), body),
            ("method".to_string(), method.to_string()),
            ("path".to_string(), path.to_string()),
        ]),
    )
    .await
}

pub async fn list_devices(state: &AppState) -> Result<Vec<XiaomiDeviceInfo>, String> {
    let json = mina_request(state, "/admin/v2/device_list?master=0", None).await?;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(items) = json.get("data").and_then(Value::as_array) {
        for item in items {
            let device_id = value_as_string(item.get("deviceID"));
            if device_id.is_empty() || !seen.insert(device_id.clone()) {
                continue;
            }
            let model = value_as_string(item.get("model"));
            let mut name = value_as_string(item.get("name"));
            if name.trim().is_empty() {
                name = if model.is_empty() {
                    "小爱音箱".to_string()
                } else {
                    model.clone()
                };
            }
            out.push(XiaomiDeviceInfo {
                device_id,
                miot_did: value_as_string(item.get("miotDID")),
                name,
                hardware: value_as_string(item.get("hardware")),
                model,
            });
        }
    }
    Ok(out)
}

pub async fn play_operation_unlocked(
    state: &AppState,
    device_id: &str,
    action: &str,
) -> Result<Value, String> {
    ubus_unlocked(
        state,
        device_id,
        "player_play_operation",
        "mediaplayer",
        json!({ "action": action, "media": "app_ios" }),
    )
    .await
}

pub async fn set_volume_unlocked(
    state: &AppState,
    device_id: &str,
    volume: u32,
) -> Result<Value, String> {
    ubus_unlocked(
        state,
        device_id,
        "player_set_volume",
        "mediaplayer",
        json!({ "volume": volume.min(100), "media": "app_ios" }),
    )
    .await
}

fn opt_f64(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

pub fn parse_play_status_json(json: &Value) -> Option<XiaomiPlayStatus> {
    if !device_result_ok(json) {
        return None;
    }
    let data = json.get("data")?;
    let info_owned;
    let info = match data.get("info") {
        Some(Value::String(s)) if !s.trim().is_empty() => match serde_json::from_str::<Value>(s) {
            Ok(v) => {
                info_owned = v;
                &info_owned
            }
            Err(_) => return None,
        },
        Some(Value::Object(_)) => data.get("info")?,
        _ if data.is_object() => data,
        _ => return None,
    };
    let status = info
        .get("status")
        .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<i64>().ok()))
        .unwrap_or(-1) as i32;
    let volume = opt_f64(info.get("volume"));

    // songloft / xiaomusic 实测：play_song_detail.position 单位是毫秒且比顶层 position 更可靠。
    let detail = info.get("play_song_detail");
    let detail_pos_ms = opt_f64(detail.and_then(|d| d.get("position"))).filter(|p| *p >= 0.0);
    let (position_sec, position_reported) = if let Some(ms) = detail_pos_ms {
        (ms / 1000.0, true)
    } else {
        let sec = opt_f64(info.get("position")).filter(|p| *p >= 0.0);
        let fallback = opt_f64(info.get("play_time")).filter(|p| *p >= 0.0);
        match (sec, fallback) {
            (Some(s), _) if s > 0.0 => (s, true),
            (None, Some(t)) if t > 0.0 => (t, true),
            (Some(s), _) => (s, false),
            _ => (0.0, false),
        }
    };
    let duration_sec = opt_f64(detail.and_then(|d| d.get("duration")))
        .filter(|d| *d > 0.0)
        .map(|d| d / 1000.0)
        .unwrap_or(0.0);
    Some(XiaomiPlayStatus {
        status,
        volume,
        position_sec,
        duration_sec,
        position_reported,
    })
}

pub async fn get_play_status_unlocked(
    state: &AppState,
    device_id: &str,
) -> Result<XiaomiPlayStatus, String> {
    let json = ubus_unlocked(
        state,
        device_id,
        "player_get_play_status",
        "mediaplayer",
        json!({ "media": "app_ios" }),
    )
    .await?;
    parse_play_status_json(&json).ok_or_else(|| "解析音箱播放状态失败".to_string())
}

pub async fn get_play_status(
    state: &AppState,
    device_id: &str,
) -> Result<XiaomiPlayStatus, String> {
    let _guard = acquire_device_lock(state, device_id).await;
    get_play_status_unlocked(state, device_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn play_status_prefers_detail_ms_and_handles_position_zero() {
        let raw = json!({
            "code": 0,
            "data": {
                "info": "{\"status\":1,\"volume\":36,\"position\":88,\"play_song_detail\":{\"position\":12500,\"duration\":185000}}"
            }
        });
        let st = parse_play_status_json(&raw).unwrap();
        assert_eq!(st.status, 1);
        assert_eq!(st.volume, Some(36.0));
        assert!((st.position_sec - 12.5).abs() < 1e-6);
        assert!(st.position_reported);
        assert!((st.duration_sec - 185.0).abs() < 1e-6);

        // 部分固件流式 URL 顶层 position 恒为 0，不应误判为可信位置。
        let zero_raw = json!({
            "code": 0,
            "data": { "info": "{\"status\":1,\"volume\":30,\"position\":0}" }
        });
        let zero_st = parse_play_status_json(&zero_raw).unwrap();
        assert_eq!(zero_st.position_sec, 0.0);
        assert!(!zero_st.position_reported);
    }

    #[test]
    fn device_result_checks_inner_ubus_code() {
        assert!(device_result_ok(
            &json!({ "code": 0, "data": { "code": 0 } })
        ));
        assert!(!device_result_ok(
            &json!({ "code": 0, "data": { "code": -2 } })
        ));
        assert!(!device_result_ok(
            &json!({ "code": 0, "data": "{\"code\":5}" })
        ));
        assert!(device_result_ok(&json!({ "code": 0, "data": {} })));
    }
}

fn is_html_response(text: &str) -> bool {
    let t = text.trim_start().to_ascii_lowercase();
    t.starts_with("<!doctype") || t.starts_with("<html")
}

#[test]
fn html_response_detector_matches_login_pages_only() {
    assert!(is_html_response("  <!doctype html><html></html>"));
    assert!(is_html_response("<HTML><body>login</body></HTML>"));
    assert!(!is_html_response("&&&START&&&{\"code\":0}"));
}
