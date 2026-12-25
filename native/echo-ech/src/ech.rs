//! 无账号态的 ECH HTTPS POST 传输：不经过 API 拦截器、重定向或传输层自动重试。
//! TLS 由 rustls + aws-lc-rs 终结并强制启用 ECH，证书使用系统根证书库校验。
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::header::{HeaderName, HeaderValue};
use rustls::{
    ClientConfig, PeerIncompatible,
    client::{EchConfig, EchMode},
    crypto::aws_lc_rs,
};
use rustls_platform_verifier::BuilderVerifierExt;
use std::{
    collections::HashMap,
    error::Error,
    net::{IpAddr, SocketAddr},
    time::{Duration, Instant},
};
use url::Url;

pub const LIMIT: usize = 1024 * 1024;

pub struct PostInput {
    pub url: String,
    pub timeout_ms: u32,
    pub config_base64: String,
    pub body: Vec<u8>,
    pub headers: HashMap<String, String>,
    /// 按顺序尝试的代理 URL；空字符串表示 DIRECT 直连。
    pub proxy_urls: Vec<String>,
    /// DIRECT 时使用的目标域名解析结果（来自 DoH），避免污染的系统 DNS 覆盖 SNI 路由。
    pub resolve_ips: Vec<String>,
    /// DIRECT 所需的 DoH 解析已明确失败；直连候选直接失败并交由后续代理候选。
    pub direct_resolve_failed: bool,
}

pub struct PostOutput {
    pub status: u16,
    pub body: Vec<u8>,
    pub headers: HashMap<String, String>,
    pub error: Option<String>,
}

// 内部失败分类决定是否允许切换下一个代理候选：
// 只有连接建立阶段失败（含连接超时与直连解析失败）才允许换路，
// 请求一旦可能已交付对端（响应读取中断、总超时）绝不换路重发。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailureKind {
    Connect,
    Timeout,
    Transport,
    Read,
    Rejected,
    Limit,
    Invalid,
    Config,
}

impl FailureKind {
    fn can_failover(self) -> bool {
        matches!(self, Self::Connect)
    }

    // 对外保持与参考实现一致的最小诊断码集合，不泄露内部细节。
    fn public_code(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Read => "read",
            Self::Limit => "limit",
            Self::Rejected => "rejected",
            Self::Invalid => "invalid",
            Self::Config => "config",
            Self::Connect | Self::Transport => "transport",
        }
    }
}

fn failure_output(kind: FailureKind) -> PostOutput {
    PostOutput {
        status: 0,
        body: Vec::new(),
        headers: HashMap::new(),
        error: Some(kind.public_code().to_string()),
    }
}

// 只有认证过的 TLS 在 HTTP 之前明确拒绝 ECH 才允许重新查询 DNS 配置。
// 超时、普通断开或 HTTP 失败绝不据此重放请求。
fn rejected(mut err: &(dyn Error + 'static)) -> bool {
    loop {
        if matches!(
            err.downcast_ref::<rustls::Error>(),
            Some(rustls::Error::PeerIncompatible(
                PeerIncompatible::ServerRejectedEncryptedClientHello(_)
            ))
        ) {
            return true;
        }
        if let Some(inner) = err
            .downcast_ref::<std::io::Error>()
            .and_then(|e| e.get_ref())
        {
            err = inner;
        } else if let Some(inner) = err.source() {
            err = inner;
        } else {
            return false;
        }
    }
}

fn parse_config(list: Vec<u8>) -> Result<EchConfig, FailureKind> {
    EchConfig::new(list.into(), aws_lc_rs::hpke::ALL_SUPPORTED_SUITES).map_err(|_| FailureKind::Config)
}

pub fn config_supported(list: &[u8]) -> bool {
    !list.is_empty() && list.len() <= u16::MAX as usize && parse_config(list.to_vec()).is_ok()
}

fn build_tls(config_base64: &str) -> Result<ClientConfig, FailureKind> {
    let list = STANDARD.decode(config_base64).map_err(|_| FailureKind::Config)?;
    let ech = parse_config(list)?;
    let mut tls = ClientConfig::builder_with_provider(aws_lc_rs::default_provider().into())
        .with_ech(EchMode::Enable(ech))
        .map_err(|_| FailureKind::Config)?
        .with_platform_verifier()
        .map_err(|_| FailureKind::Config)?
        .with_no_client_auth();
    // ECH 传输固定使用 HTTP/1.1，避免 h2 协商与 ECH 配置口径不一致。
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(tls)
}

fn validate_url(raw: &str) -> Result<Url, FailureKind> {
    let url = Url::parse(raw).map_err(|_| FailureKind::Invalid)?;
    if url.scheme() != "https"
        || url.domain().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(FailureKind::Invalid);
    }
    Ok(url)
}

fn build_post(
    client: &reqwest::Client,
    url: Url,
    body: Vec<u8>,
    headers: &HashMap<String, String>,
) -> Result<reqwest::Request, FailureKind> {
    let mut request = client.post(url).body(body);
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host" || lower == "content-length" {
            continue;
        }
        let header_name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| FailureKind::Invalid)?;
        let header_value = HeaderValue::from_str(value).map_err(|_| FailureKind::Invalid)?;
        request = request.header(header_name, header_value);
    }
    request.build().map_err(|_| FailureKind::Invalid)
}

async fn send_once(
    tls: &ClientConfig,
    url: Url,
    body: &[u8],
    headers: &HashMap<String, String>,
    proxy_url: &str,
    resolve_addrs: &[SocketAddr],
    deadline: Instant,
) -> Result<PostOutput, FailureKind> {
    let now = Instant::now();
    if deadline <= now {
        return Err(FailureKind::Timeout);
    }
    let remaining = deadline - now;
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .tls_backend_preconfigured(tls.clone())
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(remaining)
        .timeout(remaining);
    if !proxy_url.is_empty() {
        let proxy = reqwest::Proxy::all(proxy_url).map_err(|_| FailureKind::Invalid)?;
        builder = builder.proxy(proxy);
    } else if !resolve_addrs.is_empty() {
        if let Some(host) = url.domain() {
            builder = builder.resolve_to_addrs(host, resolve_addrs);
        }
    }
    let client = builder.build().map_err(|_| FailureKind::Transport)?;
    let request = build_post(&client, url, body.to_vec(), headers)?;
    let response = client.execute(request).await.map_err(|e| {
        if e.is_connect() && rejected(&e) {
            FailureKind::Rejected
        } else if e.is_connect() {
            FailureKind::Connect
        } else if e.is_timeout() {
            FailureKind::Timeout
        } else {
            FailureKind::Transport
        }
    })?;

    let status = response.status().as_u16();
    let mut response_headers = HashMap::new();
    for (name, value) in response.headers().iter() {
        if let Ok(text) = value.to_str() {
            response_headers.insert(name.as_str().to_string(), text.to_string());
        }
    }
    let mut data = Vec::new();
    let mut stream = response;
    while let Some(chunk) = stream.chunk().await.map_err(|_| FailureKind::Read)? {
        if data.len() + chunk.len() > LIMIT {
            return Err(FailureKind::Limit);
        }
        data.extend_from_slice(&chunk);
    }
    Ok(PostOutput {
        status,
        body: data,
        headers: response_headers,
        error: None,
    })
}

pub async fn execute_post(input: PostInput) -> PostOutput {
    if input.timeout_ms == 0
        || input.timeout_ms > 30_000
        || input.config_base64.len() > 90_000
        || input.body.len() > LIMIT
    {
        return failure_output(FailureKind::Invalid);
    }
    let url = match validate_url(&input.url) {
        Ok(url) => url,
        Err(kind) => return failure_output(kind),
    };
    let tls = match build_tls(&input.config_base64) {
        Ok(tls) => tls,
        Err(kind) => return failure_output(kind),
    };
    let resolve_addrs: Vec<SocketAddr> = input
        .resolve_ips
        .iter()
        .filter_map(|ip| ip.parse::<IpAddr>().ok())
        .map(|ip| SocketAddr::new(ip, 443))
        .collect();

    let deadline = Instant::now() + Duration::from_millis(u64::from(input.timeout_ms));
    let candidates = if input.proxy_urls.is_empty() {
        vec![String::new()]
    } else {
        input.proxy_urls.clone()
    };
    let mut last_kind = FailureKind::Connect;
    for proxy_url in candidates {
        let now = Instant::now();
        if now >= deadline {
            last_kind = FailureKind::Timeout;
            break;
        }
        if proxy_url.is_empty() && input.direct_resolve_failed {
            last_kind = FailureKind::Connect;
            continue;
        }
        match send_once(
            &tls,
            url.clone(),
            &input.body,
            &input.headers,
            &proxy_url,
            &resolve_addrs,
            deadline,
        )
        .await
        {
            Ok(output) => return output,
            Err(kind) => {
                last_kind = kind;
                if !kind.can_failover() {
                    return failure_output(kind);
                }
            }
        }
    }
    failure_output(last_kind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unusable_dns_candidates_cannot_win() {
        let unknown = [0u8, 5, 0xff, 0xff, 0, 1, 0];
        assert!(!config_supported(&[]));
        assert!(!config_supported(&unknown));
        assert!(!config_supported(&unknown[..1]));
    }

    #[tokio::test]
    async fn request_preserves_content_type_and_opaque_body() {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = Url::parse("https://example.invalid/").unwrap();
        let body = vec![0, 255, 0, 128];
        for value in [
            None,
            Some("application/json"),
            Some("text/plain; charset=utf-8"),
            Some("application/octet-stream"),
        ] {
            let mut headers = HashMap::new();
            if let Some(value) = value {
                headers.insert("Content-Type".to_string(), value.to_string());
            }
            let request = build_post(&client, url.clone(), body.clone(), &headers).unwrap();
            assert_eq!(
                request
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .map(|v| v.to_str().unwrap()),
                value
            );
            assert_eq!(request.body().unwrap().as_bytes(), Some(body.as_slice()));
        }
        let mut invalid = HashMap::new();
        invalid.insert("X-Test".to_string(), "invalid\r\nX-Foo: value".to_string());
        assert!(build_post(&client, url, body, &invalid).is_err());
    }

    #[test]
    fn only_explicit_ech_rejection_permits_refresh() {
        let rejection = rustls::Error::PeerIncompatible(
            PeerIncompatible::ServerRejectedEncryptedClientHello(None),
        );
        assert!(rejected(&std::io::Error::other(rejection)));
        assert!(!rejected(&std::io::Error::from(
            std::io::ErrorKind::UnexpectedEof
        )));
        assert!(!rejected(&rustls::Error::General("rejected".into())));
    }

    #[test]
    fn non_443_or_non_https_urls_are_rejected() {
        assert!(validate_url("https://example.com/path").is_ok());
        assert!(validate_url("https://example.com:443/path").is_ok());
        assert!(validate_url("https://example.com:8443/path").is_err());
        assert!(validate_url("http://example.com/path").is_err());
        assert!(validate_url("https://user:pass@example.com/").is_err());
        assert!(validate_url("https://127.0.0.1/").is_err());
        assert!(validate_url("https://example.com/#frag").is_err());
    }
}
