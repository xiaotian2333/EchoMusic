mod ech;

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};
use tokio::sync::oneshot;

// 运行期可取消的 ECH 请求表：key 由主进程生成，取消即中止 TLS/HTTP future 并关闭连接。
static CANCELLATIONS: LazyLock<Mutex<HashMap<u32, oneshot::Sender<()>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[napi(object)]
pub struct EchPostInput {
    pub id: u32,
    pub url: String,
    pub timeout_ms: u32,
    pub config_base64: String,
    pub body: Buffer,
    pub headers: Option<HashMap<String, String>>,
    pub proxy_urls: Option<Vec<String>>,
    pub resolve_ips: Option<Vec<String>>,
    pub direct_resolve_failed: Option<bool>,
}

#[napi(object)]
pub struct EchPostOutput {
    pub status: u32,
    pub body: Buffer,
    pub headers: HashMap<String, String>,
    pub error: Option<String>,
}

/// 校验 DNS HTTPS 记录中的 ECHConfigList 是否能被当前 rustls/HPKE 套件接受。
#[napi]
pub fn ech_config_supported(config: Buffer) -> bool {
    ech::config_supported(&config)
}

/// 执行强制 ECH 的 HTTPS POST；HTTP 状态大于 0 表示收到服务端响应，否则 error 为诊断码。
#[napi]
pub async fn ech_post(input: EchPostInput) -> EchPostOutput {
    let (tx, mut rx) = oneshot::channel::<()>();
    if let Ok(mut table) = CANCELLATIONS.lock() {
        table.insert(input.id, tx);
    } else {
        return EchPostOutput {
            status: 0,
            body: Buffer::from(Vec::new()),
            headers: HashMap::new(),
            error: Some("transport".to_string()),
        };
    }

    let body = input.body.to_vec();
    let request = ech::PostInput {
        url: input.url,
        timeout_ms: input.timeout_ms,
        config_base64: input.config_base64,
        body: body.clone(),
        headers: input.headers.unwrap_or_default(),
        proxy_urls: input.proxy_urls.unwrap_or_default(),
        resolve_ips: input.resolve_ips.unwrap_or_default(),
        direct_resolve_failed: input.direct_resolve_failed.unwrap_or(false),
    };
    // body 长度上限校验在解析前完成，避免超限负载继续参与任务。
    let output = if body.len() > ech::LIMIT {
        ech::PostOutput {
            status: 0,
            body: Vec::new(),
            headers: HashMap::new(),
            error: Some("limit".to_string()),
        }
    } else {
        tokio::select! {
            _ = &mut rx => ech::PostOutput {
                status: 0,
                body: Vec::new(),
                headers: HashMap::new(),
                error: Some("cancelled".to_string()),
            },
            result = ech::execute_post(request) => result,
        }
    };
    if let Ok(mut table) = CANCELLATIONS.lock() {
        table.remove(&input.id);
    }
    EchPostOutput {
        status: u32::from(output.status),
        body: Buffer::from(output.body),
        headers: output.headers,
        error: output.error,
    }
}

/// 取消指定编号的在途 ECH 请求；返回是否找到并触发了在途任务。
#[napi]
pub fn cancel_ech_post(id: u32) -> bool {
    let sender = CANCELLATIONS.lock().ok().and_then(|mut table| table.remove(&id));
    if let Some(tx) = sender {
        let _ = tx.send(());
        return true;
    }
    false
}
