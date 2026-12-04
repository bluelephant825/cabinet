use std::env;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::config::constant_time_eq;

pub const KB_AUTH_COOKIE: &str = "kb-auth";
const LEGACY_SALT: &str = "cabinet-salt";
const DEFAULT_PBKDF2_ITERATIONS: u32 = 600_000;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusResponse {
    pub enabled: bool,
    pub cookie_name: String,
    pub pbkdf2_iterations: u32,
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthVerifyRequest {
    /// Raw `kb-auth` cookie token value (64-char lowercase hex).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Optional plaintext password to check directly.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthVerifyResponse {
    pub enabled: bool,
    pub valid: bool,
}

/// Pure-Rust SHA-256 (FIPS 180-4) used for PBKDF2-HMAC-SHA256 parity with `src/lib/auth/kb-auth.ts`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity((data.len() + 9 + 63) & !63);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(64 + data.len());
    for b in k_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(data);
    let inner_hash = sha256(&inner);

    let mut outer = [0u8; 96];
    for i in 0..64 {
        outer[i] = k_block[i] ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_hash);
    sha256(&outer)
}

/// PBKDF2-HMAC-SHA256 (RFC 2898) producing a 256-bit (32-byte) key as lowercase hex,
/// byte-for-byte identical to `deriveAuthToken()` in `src/lib/auth/kb-auth.ts`.
pub fn derive_kb_auth_token(password: &str, salt: &str, iterations: u32) -> String {
    let iters = iterations.max(1);
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt.as_bytes());
    salt_block.extend_from_slice(&1u32.to_be_bytes());

    let mut u = hmac_sha256(password.as_bytes(), &salt_block);
    let mut t = u;
    for _ in 1..iters {
        u = hmac_sha256(password.as_bytes(), &u);
        for i in 0..32 {
            t[i] ^= u[i];
        }
    }

    let mut hex = String::with_capacity(64);
    for b in t {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

#[derive(Clone, Default)]
pub struct KbAuthGate {
    memo: Arc<Mutex<Option<(String, String)>>>,
}

impl KbAuthGate {
    pub fn new() -> Self {
        Self::default()
    }

    fn current_params() -> (String, String, u32) {
        let password = env::var("KB_PASSWORD").unwrap_or_default();
        let salt = env::var("CABINET_AUTH_SALT")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| LEGACY_SALT.to_string());
        let iterations = env::var("CABINET_LOGIN_PBKDF2_ITERS")
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_PBKDF2_ITERATIONS);
        (password, salt, iterations)
    }

    pub fn status(&self) -> AuthStatusResponse {
        let (password, _salt, iterations) = Self::current_params();
        AuthStatusResponse {
            enabled: !password.is_empty(),
            cookie_name: KB_AUTH_COOKIE.to_string(),
            pbkdf2_iterations: iterations,
        }
    }

    pub fn expected_token(&self) -> Option<String> {
        let (password, salt, iterations) = Self::current_params();
        if password.is_empty() {
            return None;
        }
        let cache_key = format!("{iterations}:{salt}:{password}");
        {
            let guard = self.memo.lock().unwrap();
            if let Some((ref k, ref tok)) = *guard {
                if *k == cache_key {
                    return Some(tok.clone());
                }
            }
        }
        let derived = derive_kb_auth_token(&password, &salt, iterations);
        *self.memo.lock().unwrap() = Some((cache_key, derived.clone()));
        Some(derived)
    }

    pub fn verify(&self, req: &AuthVerifyRequest) -> AuthVerifyResponse {
        let Some(expected) = self.expected_token() else {
            return AuthVerifyResponse {
                enabled: false,
                valid: true,
            };
        };

        if let Some(ref candidate_token) = req.token {
            let valid = constant_time_eq(candidate_token.trim().as_bytes(), expected.as_bytes());
            return AuthVerifyResponse {
                enabled: true,
                valid,
            };
        }

        if let Some(ref candidate_password) = req.password {
            let (_pwd, salt, iterations) = Self::current_params();
            let derived = derive_kb_auth_token(candidate_password, &salt, iterations);
            let valid = constant_time_eq(derived.as_bytes(), expected.as_bytes());
            return AuthVerifyResponse {
                enabled: true,
                valid,
            };
        }

        AuthVerifyResponse {
            enabled: true,
            valid: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_rfc6070_pbkdf2_hmac_sha256_vectors() {
        // Known PBKDF2-HMAC-SHA256 test vector: password="password", salt="salt", c=1, dkLen=32
        assert_eq!(
            derive_kb_auth_token("password", "salt", 1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        // c=2
        assert_eq!(
            derive_kb_auth_token("password", "salt", 2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        // c=4096
        assert_eq!(
            derive_kb_auth_token("password", "salt", 4096),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }
}
