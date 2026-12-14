use std::io::SeekFrom;
use std::path::Path;

use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::stream;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use cabinet_core::assets::{parse_byte_range, stat_asset};
use cabinet_core::error::CoreError;

use crate::ApiError;

/// Bounded per-stream read buffer (64 KiB) so concurrent large asset downloads
/// scale with active connections rather than file size.
pub const ASSET_STREAM_CHUNK_BYTES: usize = 64 * 1024;

struct FileRangeStreamState {
    file: tokio::fs::File,
    remaining: u64,
    chunk_size: usize,
}

fn bounded_file_body(file: tokio::fs::File, length: u64) -> Body {
    if length == 0 {
        return Body::empty();
    }
    let state = FileRangeStreamState {
        file,
        remaining: length,
        chunk_size: ASSET_STREAM_CHUNK_BYTES,
    };
    let s = stream::unfold(state, |mut st| async move {
        if st.remaining == 0 {
            return None;
        }
        let to_read = (st.remaining as usize).min(st.chunk_size);
        let mut buf = vec![0u8; to_read];
        match st.file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                st.remaining = st.remaining.saturating_sub(n as u64);
                Some((Ok::<Bytes, std::io::Error>(Bytes::from(buf)), st))
            }
            Err(err) => Some((Err(err), FileRangeStreamState { remaining: 0, ..st })),
        }
    });
    Body::from_stream(s)
}

/// Shared asset reader for `/api/assets/{*path}` and `/v1/assets/{*path}`.
/// Preserves auth (enforced by caller), path confinement, conditional `304`,
/// `206` byte ranges (including suffix ranges), `416` errors, ETag, and MIME
/// headers while streaming with bounded memory and backpressure.
pub async fn serve_asset_stream(
    data_dir: &Path,
    asset_path: &str,
    headers: &HeaderMap,
) -> Result<Response, ApiError> {
    let (fs_path, meta) = stat_asset(data_dir, asset_path)?;

    if let (Some(etag), Some(if_none_match)) = (
        meta.etag.as_deref(),
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
    ) {
        if if_none_match.trim() == etag {
            let mut resp_headers = HeaderMap::new();
            if let Ok(val) = HeaderValue::from_str(etag) {
                resp_headers.insert(header::ETAG, val);
            }
            resp_headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static(meta.cache_control),
            );
            return Ok((StatusCode::NOT_MODIFIED, resp_headers).into_response());
        }
    }

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(meta.content_type),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(meta.cache_control),
    );
    resp_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(ref etag) = meta.etag {
        if let Ok(val) = HeaderValue::from_str(etag) {
            resp_headers.insert(header::ETAG, val);
        }
    }

    if let Some(range_raw) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        match parse_byte_range(range_raw, meta.total_size) {
            Ok(Some(range)) => {
                let len = range.end - range.start + 1;
                let mut file = tokio::fs::File::open(&fs_path)
                    .await
                    .map_err(CoreError::Io)?;
                file.seek(SeekFrom::Start(range.start))
                    .await
                    .map_err(CoreError::Io)?;

                if let Ok(cr) = HeaderValue::from_str(&format!(
                    "bytes {}-{}/{}",
                    range.start, range.end, meta.total_size
                )) {
                    resp_headers.insert(header::CONTENT_RANGE, cr);
                }
                if let Ok(cl) = HeaderValue::from_str(&len.to_string()) {
                    resp_headers.insert(header::CONTENT_LENGTH, cl);
                }
                let body = bounded_file_body(file, len);
                return Ok((StatusCode::PARTIAL_CONTENT, resp_headers, body).into_response());
            }
            Err(()) => {
                if let Ok(cr) = HeaderValue::from_str(&format!("bytes */{}", meta.total_size)) {
                    resp_headers.insert(header::CONTENT_RANGE, cr);
                }
                return Ok((StatusCode::RANGE_NOT_SATISFIABLE, resp_headers).into_response());
            }
            Ok(None) => {}
        }
    }

    if let Ok(cl) = HeaderValue::from_str(&meta.total_size.to_string()) {
        resp_headers.insert(header::CONTENT_LENGTH, cl);
    }
    if meta.total_size == 0 {
        return Ok((StatusCode::OK, resp_headers, Body::empty()).into_response());
    }
    let file = tokio::fs::File::open(&fs_path)
        .await
        .map_err(CoreError::Io)?;
    let body = bounded_file_body(file, meta.total_size);
    Ok((StatusCode::OK, resp_headers, body).into_response())
}
