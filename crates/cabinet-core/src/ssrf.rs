use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SsrfCheckResult {
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub resolved_ips: Vec<String>,
}

/// True for loopback, private, link-local, CGNAT, benchmarking, documentation,
/// multicast, and reserved/non-public IPv4 or IPv6 addresses.
/// Mirrors `src/lib/net/ssrf-guard.ts`.
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    if a == 0 || a == 10 || a == 127 {
        return true; // this-host / RFC1918 / loopback
    }
    if a == 169 && b == 254 {
        return true; // link-local / cloud metadata (169.254.169.254)
    }
    if a == 172 && (16..=31).contains(&b) {
        return true; // RFC1918
    }
    if a == 192 && b == 168 {
        return true; // RFC1918
    }
    if a == 100 && (64..=127).contains(&b) {
        return true; // CGNAT (100.64.0.0/10)
    }
    if a == 198 && (b == 18 || b == 19) {
        return true; // benchmarking (198.18.0.0/15)
    }
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return true; // IETF protocol assignments / TEST-NET-1
    }
    if a == 198 && b == 51 && c == 100 {
        return true; // TEST-NET-2
    }
    if a == 203 && b == 0 && c == 113 {
        return true; // TEST-NET-3
    }
    if a == 192 && b == 88 && c == 99 {
        return true; // 6to4 relay anycast
    }
    if a >= 224 {
        return true; // multicast (224/4) + reserved (240/4) + broadcast
    }
    false
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return true;
    }
    if let Some(mapped_v4) = ip.to_ipv4_mapped() {
        return is_private_v4(mapped_v4);
    }
    let segs = ip.segments();
    // Link-local fe80::/10
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    // Unique local fc00::/7 (fc00:: / fd00::)
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Documentation 2001:db8::/32
    if segs[0] == 0x2001 && segs[1] == 0x0db8 {
        return true;
    }
    false
}

/// Static URL validation (scheme + host + literal IP check) without DNS I/O.
pub fn validate_public_http_url(raw_url: &str) -> CoreResult<(String, u16)> {
    let trimmed = raw_url.trim();
    let (default_port, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (443u16, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (80u16, r)
    } else {
        return Err(CoreError::InvalidPath("invalid-protocol".into()));
    };

    // Strip path/query/fragment to isolate authority.
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim();
    if authority.is_empty() {
        return Err(CoreError::InvalidPath("invalid-url".into()));
    }
    // Reject embedded credentials (`user:pass@host`) to avoid authority confusion.
    if authority.contains('@') {
        return Err(CoreError::InvalidPath("credentials-not-allowed".into()));
    }

    let (host, port) = if let Some(bracket_rest) = authority.strip_prefix('[') {
        let Some((ipv6_host, after)) = bracket_rest.split_once(']') else {
            return Err(CoreError::InvalidPath("invalid-url".into()));
        };
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| CoreError::InvalidPath("invalid-port".into()))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err(CoreError::InvalidPath("invalid-url".into()));
        };
        (ipv6_host.to_string(), port)
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        let port = port_str
            .parse::<u16>()
            .map_err(|_| CoreError::InvalidPath("invalid-port".into()))?;
        (h.to_string(), port)
    } else {
        (authority.to_string(), default_port)
    };

    if host.is_empty() {
        return Err(CoreError::InvalidPath("invalid-url".into()));
    }
    let host_lower = host.to_lowercase();
    if host_lower == "localhost" || host_lower.ends_with(".localhost") {
        return Err(CoreError::PathTraversal("private-address".into()));
    }
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        if is_private_ip(ip) {
            return Err(CoreError::PathTraversal("private-address".into()));
        }
    }

    Ok((host, port))
}

/// Resolve DNS for a validated public URL and verify every returned IP address is public.
/// Returns the pinned public IP addresses for safe socket connection.
pub fn resolve_and_validate_public_url(raw_url: &str) -> CoreResult<Vec<IpAddr>> {
    let (host, port) = validate_public_http_url(raw_url)?;
    let addrs = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|_| CoreError::InvalidPath("dns-resolution-failed".into()))?;
    let mut pinned = Vec::new();
    for addr in addrs {
        let ip = addr.ip();
        if is_private_ip(ip) {
            return Err(CoreError::PathTraversal("private-address".into()));
        }
        pinned.push(ip);
    }
    if pinned.is_empty() {
        return Err(CoreError::InvalidPath("dns-resolution-failed".into()));
    }
    Ok(pinned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_private_and_metadata_ips() {
        assert!(is_private_ip("127.0.0.1".parse().unwrap()));
        assert!(is_private_ip("169.254.169.254".parse().unwrap()));
        assert!(is_private_ip("10.0.0.5".parse().unwrap()));
        assert!(is_private_ip("172.16.0.1".parse().unwrap()));
        assert!(is_private_ip("192.168.1.1".parse().unwrap()));
        assert!(is_private_ip("100.64.0.1".parse().unwrap()));
        assert!(is_private_ip("::1".parse().unwrap()));
        assert!(is_private_ip("fe80::1".parse().unwrap()));
        assert!(is_private_ip("fd00::1".parse().unwrap()));
        assert!(is_private_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_private_ip("::ffff:169.254.169.254".parse().unwrap()));

        assert!(!is_private_ip("1.1.1.1".parse().unwrap()));
        assert!(!is_private_ip("8.8.8.8".parse().unwrap()));
        assert!(!is_private_ip("2606:4700:4700::1111".parse().unwrap()));
    }

    #[test]
    fn validates_public_http_urls() {
        assert!(validate_public_http_url("https://example.com/report.pdf").is_ok());
        assert!(validate_public_http_url("file:///etc/passwd").is_err());
        assert!(validate_public_http_url("http://127.0.0.1:3001/health").is_err());
        assert!(validate_public_http_url("http://localhost:3000/").is_err());
        assert!(validate_public_http_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_public_http_url("http://[::1]:8080/").is_err());
        assert!(validate_public_http_url("https://user:pass@example.com/").is_err());
    }
}
