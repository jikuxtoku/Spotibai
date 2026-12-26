use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;
use reqwest::Client;

pub const CHROME_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub const VISIONOS_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

/// Shared IPv4-first HTTP/2 pooled client matching Node's `dns.setDefaultResultOrder('ipv4first')`
/// so YouTube InnerTube IP-signed `googlevideo.com` URLs never fail with HTTP 403 over IPv6.
pub fn build_ipv4_http_client(timeout: Duration) -> Client {
    Client::builder()
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .pool_max_idle_per_host(4)
        .pool_idle_timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(5))
        .timeout(timeout)
        .tcp_nodelay(true)
        .user_agent(CHROME_UA)
        .build()
        .unwrap_or_else(|_| Client::new())
}
