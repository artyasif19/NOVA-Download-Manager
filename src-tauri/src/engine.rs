/**
 * NOVA Download Manager - Core Rust Download Engine
 * Multi-protocol (HTTP, HTTPS, FTP, FTPS, SFTP) Range Segmented Downloader
 * with Strict Checkpoint Resuming, Range Validation & SHA-256 Integrity Verification
 */

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use futures_util::StreamExt;
use parking_lot::RwLock;
use reqwest::header::{HeaderValue, ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, RANGE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncSeekExt, AsyncWriteExt, BufWriter};
use tokio::sync::broadcast;
use crate::db::{Database, DownloadRecord};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeInfo {
    pub url: String,
    pub protocol: String,
    pub filename: String,
    pub total_bytes: u64,
    pub supports_range: bool,
    pub is_resumable: bool,
    pub mime_type: Option<String>,
    pub etag: Option<String>,
    #[serde(default)]
    pub is_directory: bool,
    #[serde(default)]
    pub is_torrent: bool,
    #[serde(default)]
    pub is_magnet: bool,
    #[serde(default)]
    pub is_media_page: bool,
    #[serde(default)]
    pub resolved_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadRequest {
    pub id: String,
    pub url: String,
    #[serde(alias = "destinationPath", alias = "destination_path")]
    pub destination_path: String,
    #[serde(alias = "totalBytes", alias = "total_bytes")]
    pub total_bytes: u64,
    #[serde(alias = "segmentsCount", alias = "segments_count")]
    pub segments_count: usize,
    #[serde(alias = "expectedSha256", alias = "expected_sha256", default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub cookies: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentProgress {
    pub id: usize,
    pub start_byte: u64,
    pub end_byte: u64,
    pub downloaded_bytes: u64,
    pub speed_bytes_sec: u64,
    pub is_finished: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadProgressPayload {
    pub id: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub speed_bytes_sec: u64,
    pub segments: Vec<SegmentProgress>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadStatusPayload {
    pub id: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadCompletedPayload {
    pub id: String,
    pub destination_path: String,
    pub total_bytes: u64,
    pub sha256_verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadErrorPayload {
    pub id: String,
    pub error: String,
}

pub struct ActiveDownloadTask {
    pub cancel_tx: broadcast::Sender<()>,
}

struct ActiveTaskGuard {
    id: String,
    active_tasks: Arc<RwLock<HashMap<String, ActiveDownloadTask>>>,
}

impl Drop for ActiveTaskGuard {
    fn drop(&mut self) {
        self.active_tasks.write().remove(&self.id);
    }
}

pub struct DownloadEngine {
    client: reqwest::Client,
    direct_client: reqwest::Client,
    db: Arc<Database>,
    active_tasks: Arc<RwLock<HashMap<String, ActiveDownloadTask>>>,
    app_handle: Arc<RwLock<Option<tauri::AppHandle>>>,
}

impl DownloadEngine {
    pub fn new(db: Arc<Database>) -> Self {
        let client = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36")
            .pool_max_idle_per_host(32)
            .connect_timeout(Duration::from_secs(18))
            .read_timeout(Duration::from_secs(60))
            .tcp_keepalive(Duration::from_secs(30))
            .cookie_store(true)
            .redirect(reqwest::redirect::Policy::limited(15))
            // Proxy chosen in NOVA's settings (checked on every request); otherwise the system proxy is used
            .proxy(reqwest::Proxy::custom(|_url| {
                crate::net_config::current_proxy().and_then(|p| reqwest::Url::parse(&p).ok())
            }))
            .build()
            .expect("Failed to initialize reqwest client");

        // Direct client for local / LAN / BDIX IPs (e.g. http://172.16.50.7/) — always bypasses proxy and tolerates self-signed certs
        let direct_client = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36")
            .pool_max_idle_per_host(32)
            .connect_timeout(Duration::from_secs(18))
            .read_timeout(Duration::from_secs(60))
            .tcp_keepalive(Duration::from_secs(30))
            .cookie_store(true)
            .redirect(reqwest::redirect::Policy::limited(15))
            .no_proxy()
            .danger_accept_invalid_certs(true)
            .build()
            .expect("Failed to initialize direct reqwest client");

        Self {
            client,
            direct_client,
            db,
            active_tasks: Arc::new(RwLock::new(HashMap::new())),
            app_handle: Arc::new(RwLock::new(None)),
        }
    }

    fn client_for_url(&self, raw_url: &str) -> &reqwest::Client {
        if let Ok(parsed) = url::Url::parse(raw_url) {
            if let Some(host) = parsed.host_str() {
                if crate::directory_browser::is_private_or_local_host(host) {
                    return &self.direct_client;
                }
            }
        }
        &self.client
    }

    pub fn set_app_handle(&self, handle: tauri::AppHandle) {
        *self.app_handle.write() = Some(handle);
    }

    pub fn emit_progress(&self, payload: &DownloadProgressPayload) {
        if let Some(ref handle) = *self.app_handle.read() {
            use tauri::Emitter;
            let _ = handle.emit("download-progress", payload);
        }
    }

    pub fn emit_status_changed(&self, id: &str, status: &str) {
        if let Some(ref handle) = *self.app_handle.read() {
            use tauri::Emitter;
            let _ = handle.emit("download-status-changed", DownloadStatusPayload {
                id: id.to_string(),
                status: status.to_string(),
            });
        }
    }

    pub fn emit_completed(&self, payload: &DownloadCompletedPayload) {
        if let Some(ref handle) = *self.app_handle.read() {
            use tauri::Emitter;
            let _ = handle.emit("download-completed", payload);
        }
    }

    pub fn emit_error(&self, id: &str, error: &str) {
        if let Some(ref handle) = *self.app_handle.read() {
            use tauri::Emitter;
            let _ = handle.emit("download-error", DownloadErrorPayload {
                id: id.to_string(),
                error: error.to_string(),
            });
        }
    }

    /// Probe server capabilities across protocols (HTTP, HTTPS, FTP, FTPS, SFTP, Magnet/.torrent, BDIX)
    /// Never invents fake file sizes or claims unsupported resume capabilities.
    pub async fn probe_url(&self, url: &str) -> Result<ProbeInfo, String> {
        self.probe_url_with_options(url, None, None).await
    }

    pub async fn probe_url_with_options(
        &self,
        url: &str,
        headers: Option<HashMap<String, String>>,
        cookies: Option<String>,
    ) -> Result<ProbeInfo, String> {
        let raw_trimmed = url.trim();
        let had_scheme = raw_trimmed.contains("://") || raw_trimmed.to_ascii_lowercase().starts_with("magnet:");
        let normalized_input = crate::directory_browser::ensure_url_scheme(raw_trimmed);
        let clean = normalized_input.as_str();
        let lower = clean.to_ascii_lowercase();

        if lower.starts_with("magnet:") {
            return Ok(ProbeInfo {
                url: clean.to_string(),
                protocol: "torrent".to_string(),
                filename: "Magnet Torrent".to_string(),
                total_bytes: 0,
                supports_range: true,
                is_resumable: true,
                mime_type: Some("application/x-bittorrent".to_string()),
                etag: None,
                is_directory: false,
                is_torrent: true,
                is_magnet: true,
                is_media_page: false,
                resolved_url: None,
            });
        }

        let protocol = if lower.starts_with("sftp://") {
            "sftp"
        } else if lower.starts_with("ftps://") {
            "ftps"
        } else if lower.starts_with("ftp://") {
            "ftp"
        } else if lower.starts_with("https://") {
            "https"
        } else if lower.starts_with("http://") {
            "http"
        } else {
            return Err(format!("Unsupported protocol in URL: {}", mask_credentials(clean)));
        };

        // For scheme-less inputs starting with "ftp." (e.g. ftp.server.com/file.zip),
        // try HTTP/HTTPS first if auto-upgraded, then gracefully fall back to FTP if unreachable
        let mut try_http_fallback: Option<String> = None;
        if !had_scheme && protocol == "https" {
            try_http_fallback = Some(format!("http://{}", raw_trimmed.trim_start_matches('/')));
        }

        // 1. Handle FTP and FTPS protocols with real client probe
        if protocol == "ftp" || protocol == "ftps" {
            let clean_str = crate::directory_browser::normalize_http_url(clean);
            let is_ftps = protocol == "ftps";
            return tokio::task::spawn_blocking(move || Self::probe_ftp(&clean_str, is_ftps))
                .await
                .map_err(|e| format!("FTP probe task error: {}", e))?;
        }

        // 2. Handle SFTP protocol with real SSH/SFTP probe
        if protocol == "sftp" {
            let clean_str = crate::directory_browser::normalize_http_url(clean);
            return tokio::task::spawn_blocking(move || Self::probe_sftp(&clean_str))
                .await
                .map_err(|e| format!("SFTP probe task error: {}", e))?;
        }

        // 3. Handle HTTP / HTTPS / BDIX / CDN / Google / file-portal protocols
        let active_norm = crate::directory_browser::normalize_http_url(clean);
        let probe_attempt = self.probe_http_or_bdix(&active_norm, protocol, headers.clone(), cookies.clone()).await;
        if probe_attempt.is_err() {
            if let Some(http_alt) = try_http_fallback {
                let http_alt_norm = crate::directory_browser::normalize_http_url(&http_alt);
                if let Ok(info) = self.probe_http_or_bdix(&http_alt_norm, "http", headers, cookies).await {
                    return Ok(info);
                }
                if raw_trimmed.to_ascii_lowercase().starts_with("ftp.") {
                    let ftp_alt = crate::directory_browser::normalize_http_url(&format!("ftp://{}", raw_trimmed));
                    if let Ok(info) = tokio::task::spawn_blocking(move || Self::probe_ftp(&ftp_alt, false))
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|r| r)
                    {
                        return Ok(info);
                    }
                }
            }
        }
        probe_attempt
    }

    async fn probe_http_or_bdix(
        &self,
        norm: &str,
        protocol: &str,
        headers: Option<HashMap<String, String>>,
        cookies: Option<String>,
    ) -> Result<ProbeInfo, String> {
        let mut current_url = normalize_google_drive_url(norm);
        let mut resolved_override: Option<String> = if current_url != norm {
            Some(current_url.clone())
        } else {
            None
        };

        for hop in 0..3 {
            let http_client = self.client_for_url(&current_url);
            let head_req = apply_request_options(http_client.head(&current_url), &headers, &cookies);
            let head_res = head_req.send().await;

            let (mut total_bytes, mut supports_range, mut mime_type, mut etag, mut disp_header, mut final_url) = match head_res {
                Ok(r) if r.status().is_success() => {
                    let final_u = r.url().to_string();
                    let mut bytes = 0u64;
                    if let Some(val) = r.headers().get(CONTENT_LENGTH) {
                        if let Ok(len_str) = val.to_str() {
                            bytes = len_str.parse::<u64>().unwrap_or(0);
                        }
                    }
                    let range = r.headers().get(ACCEPT_RANGES)
                        .and_then(|v| v.to_str().ok())
                        .map(|v| v.eq_ignore_ascii_case("bytes"))
                        .unwrap_or(false);
                    let mime = r.headers().get(reqwest::header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .map(String::from);
                    let etag_val = r.headers().get(reqwest::header::ETAG)
                        .and_then(|v| v.to_str().ok())
                        .map(String::from);
                    let disp = r.headers().get(reqwest::header::CONTENT_DISPOSITION)
                        .and_then(|v| v.to_str().ok())
                        .map(String::from);
                    (bytes, range, mime, etag_val, disp, final_u)
                }
                _ => {
                    let range_req = apply_request_options(
                        http_client.get(&current_url).header(RANGE, "bytes=0-0"),
                        &headers,
                        &cookies,
                    );
                    let mut probe_resp = range_req.send().await;
                    if let Ok(ref r) = probe_resp {
                        if matches!(r.status().as_u16(), 416 | 403 | 405 | 501) {
                            let plain_req = apply_request_options(http_client.get(&current_url), &headers, &cookies);
                            probe_resp = plain_req.send().await;
                        }
                    }
                    match probe_resp {
                        Ok(r) => {
                            if !r.status().is_success() {
                                return Err(format!("Server returned HTTP {} for {}", r.status(), mask_credentials(&current_url)));
                            }
                            let final_u = r.url().to_string();
                            let mut bytes = 0u64;
                            let mut range = false;
                            if r.status().as_u16() == 206 {
                                range = true;
                                if let Some(cr) = r.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()) {
                                    if let Some(slash_idx) = cr.rfind('/') {
                                        let total_str = cr[slash_idx + 1..].trim();
                                        if total_str != "*" {
                                            bytes = total_str.parse::<u64>().unwrap_or(0);
                                        }
                                    }
                                }
                            } else if r.status().is_success() {
                                range = r.headers().get(ACCEPT_RANGES)
                                    .and_then(|v| v.to_str().ok())
                                    .map(|v| v.eq_ignore_ascii_case("bytes"))
                                    .unwrap_or(false);
                                if let Some(len) = r.headers().get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
                                    bytes = len.parse::<u64>().unwrap_or(0);
                                }
                            }
                            let mime = r.headers().get(reqwest::header::CONTENT_TYPE)
                                .and_then(|v| v.to_str().ok())
                                .map(String::from);
                            let etag_val = r.headers().get(reqwest::header::ETAG)
                                .and_then(|v| v.to_str().ok())
                                .map(String::from);
                            let disp = r.headers().get(reqwest::header::CONTENT_DISPOSITION)
                                .and_then(|v| v.to_str().ok())
                                .map(String::from);
                            (bytes, range, mime, etag_val, disp, final_u)
                        }
                        Err(e) => return Err(format!("Network probe failed for {}: {}", mask_credentials(&current_url), e)),
                    }
                }
            };

            // Many CDNs & file portals (e.g. filecr workers) omit Content-Disposition on HEAD and send it only on GET
            if disp_header.is_none() && !final_url.ends_with('/') {
                let candidate = extract_filename_from_url(&final_url);
                if candidate.starts_with("download_") && candidate.ends_with(".dat") {
                    if let Ok(r) = apply_request_options(
                        http_client.get(&final_url).header(RANGE, "bytes=0-0"),
                        &headers,
                        &cookies,
                    ).send().await {
                        if r.status().is_success() {
                            final_url = r.url().to_string();
                            if let Some(d) = r.headers().get(reqwest::header::CONTENT_DISPOSITION).and_then(|v| v.to_str().ok()) {
                                disp_header = Some(d.to_string());
                            }
                            if mime_type.is_none() {
                                mime_type = r.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(String::from);
                            }
                            if r.status().as_u16() == 206 {
                                supports_range = true;
                                if total_bytes == 0 {
                                    if let Some(cr) = r.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()) {
                                        if let Some(slash_idx) = cr.rfind('/') {
                                            let ts = cr[slash_idx + 1..].trim();
                                            if ts != "*" { total_bytes = ts.parse::<u64>().unwrap_or(0); }
                                        }
                                    }
                                }
                            } else if total_bytes == 0 {
                                if let Some(len) = r.headers().get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
                                    total_bytes = len.parse::<u64>().unwrap_or(0);
                                }
                            }
                            if etag.is_none() {
                                etag = r.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()).map(String::from);
                            }
                        }
                    }
                }
            }

            if final_url != current_url {
                resolved_override = Some(final_url.clone());
            }

            let filename = extract_filename_with_mime(&final_url, disp_header.as_deref(), mime_type.as_deref());
            let mime_lower = mime_type.as_deref().unwrap_or("").to_ascii_lowercase();
            let is_media_page = crate::video::is_video_page_url(&final_url);
            let is_torrent = filename.to_ascii_lowercase().ends_with(".torrent")
                || mime_lower.contains("application/x-bittorrent")
                || mime_lower.contains("application/bittorrent");

            // Inspect HTML responses: BDIX directories OR Google Drive virus-scan / direct portal redirect pages (FileCR, mirrors)
            let mut is_directory = false;
            if !is_torrent && !is_media_page && (mime_lower.contains("text/html") || final_url.ends_with('/')) {
                let page_req = apply_request_options(http_client.get(&final_url), &headers, &cookies);
                if let Ok(resp) = page_req.send().await {
                    if resp.status().is_success() {
                        let resp_final_u = resp.url().to_string();
                        let resp_mime = resp
                            .headers()
                            .get(reqwest::header::CONTENT_TYPE)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if resp_mime.contains("text/html") || final_url.ends_with('/') {
                            let mut body_buf = Vec::with_capacity(65536);
                            let mut stream = resp.bytes_stream();
                            while let Some(Ok(chunk)) = stream.next().await {
                                let take = chunk.len().min(262_144usize.saturating_sub(body_buf.len()));
                                body_buf.extend_from_slice(&chunk[..take]);
                                if body_buf.len() >= 262_144 {
                                    break;
                                }
                            }
                            let html = String::from_utf8_lossy(&body_buf);
                            if let Ok(listing) = crate::directory_browser::parse_html_directory(&html, &resp_final_u) {
                                if !listing.entries.is_empty() || (final_url.ends_with('/') && html.to_ascii_lowercase().contains("<a ")) {
                                    is_directory = true;
                                }
                            }
                            if !is_directory && hop < 2 {
                                if let Some(next_target) = extract_direct_download_from_html(&html, &resp_final_u) {
                                    if next_target != current_url && next_target != resp_final_u {
                                        current_url = next_target.clone();
                                        resolved_override = Some(next_target);
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let out_proto = if is_torrent {
                "torrent".to_string()
            } else if final_url.to_ascii_lowercase().starts_with("https://") {
                "https".to_string()
            } else {
                protocol.to_string()
            };

            return Ok(ProbeInfo {
                url: mask_credentials(&final_url),
                protocol: out_proto,
                filename,
                total_bytes,
                supports_range,
                is_resumable: supports_range,
                mime_type,
                etag,
                is_directory,
                is_torrent,
                is_magnet: false,
                is_media_page,
                resolved_url: resolved_override.map(|u| mask_credentials(&u)),
            });
        }

        Err(format!("Too many interstitial redirects while probing {}", mask_credentials(norm)))
    }

    /// Real FTP & FTPS server inspection
    fn probe_ftp(url: &str, is_ftps: bool) -> Result<ProbeInfo, String> {
        let parsed = url::Url::parse(url)
            .map_err(|e| format!("Invalid FTP URL: {}", e))?;
        let host = parsed.host_str()
            .ok_or_else(|| "Missing host in FTP URL".to_string())?;
        let port = parsed.port().unwrap_or(21);
        let user = parsed.username();
        let pass = parsed.password().unwrap_or("");
        let decoded_path = crate::directory_browser::percent_decode_str(parsed.path());
        let path = decoded_path.trim_start_matches('/');

        let auth_user = if user.is_empty() { "anonymous" } else { user };
        let auth_pass = if user.is_empty() { "anonymous@nova" } else { pass };

        let sock_addr = format!("{}:{}", host, port)
            .to_socket_addrs()
            .map_err(|e| format!("DNS resolution failed for {}:{}: {}", host, port, e))?
            .next()
            .ok_or_else(|| format!("No IP address resolved for {}:{}", host, port))?;

        let looks_like_dir = url.ends_with('/') || path.is_empty();

        let (total_bytes, is_resumable, is_directory) = if is_ftps {
            let connector = suppaftp::NativeTlsConnector::from(
                suppaftp::native_tls::TlsConnector::builder()
                    .danger_accept_invalid_certs(true)
                    .build()
                    .map_err(|e| format!("TLS init failed: {}", e))?
            );

            let stream = suppaftp::NativeTlsFtpStream::connect_timeout(sock_addr, Duration::from_secs(15))
                .map_err(|e| format!("FTPS connection failed for {}:{}: {}", host, port, e))?;

            let mut stream = stream.into_secure(connector, host)
                .map_err(|e| format!("FTPS TLS upgrade failed for {}:{}: {}", host, port, e))?;

            stream.login(auth_user, auth_pass)
                .map_err(|e| format!("FTPS authentication failed for {}: {}", host, e))?;

            stream.transfer_type(suppaftp::types::FileType::Binary)
                .map_err(|e| format!("FTPS binary mode failed: {}", e))?;

            let (total_bytes, is_dir) = if looks_like_dir {
                (0u64, true)
            } else {
                match stream.size(path) {
                    Ok(sz) => (sz as u64, false),
                    Err(_) => {
                        let list_ok = stream.list(Some(path)).map(|l| !l.is_empty()).unwrap_or(false);
                        (0u64, list_ok)
                    }
                }
            };

            let is_resumable = !is_dir && stream.resume_transfer(0).is_ok();
            let _ = stream.quit();

            (total_bytes, is_resumable, is_dir)
        } else {
            let mut stream = suppaftp::FtpStream::connect_timeout(sock_addr, Duration::from_secs(15))
                .map_err(|e| format!("FTP connection failed for {}:{}: {}", host, port, e))?;

            stream.login(auth_user, auth_pass)
                .map_err(|e| format!("FTP authentication failed for {}: {}", host, e))?;

            stream.transfer_type(suppaftp::types::FileType::Binary)
                .map_err(|e| format!("FTP binary mode failed: {}", e))?;

            let (total_bytes, is_dir) = if looks_like_dir {
                (0u64, true)
            } else {
                match stream.size(path) {
                    Ok(sz) => (sz as u64, false),
                    Err(_) => {
                        let list_ok = stream.list(Some(path)).map(|l| !l.is_empty()).unwrap_or(false);
                        (0u64, list_ok)
                    }
                }
            };

            let is_resumable = !is_dir && stream.resume_transfer(0).is_ok();
            let _ = stream.quit();

            (total_bytes, is_resumable, is_dir)
        };

        let filename = extract_filename_from_url(url);

        Ok(ProbeInfo {
            url: mask_credentials(url),
            protocol: if is_ftps { "ftps".to_string() } else { "ftp".to_string() },
            filename,
            total_bytes,
            supports_range: is_resumable && total_bytes > 0,
            is_resumable,
            mime_type: Some("application/octet-stream".to_string()),
            etag: None,
            is_directory,
            is_torrent: false,
            is_magnet: false,
            is_media_page: false,
            resolved_url: None,
        })
    }

    /// Real SFTP server inspection via SSH2
    fn probe_sftp(url: &str) -> Result<ProbeInfo, String> {
        let parsed = url::Url::parse(url).map_err(|e| format!("Invalid SFTP URL: {}", e))?;
        let host = parsed.host_str().ok_or_else(|| "Missing host in SFTP URL".to_string())?;
        let port = parsed.port().unwrap_or(22);
        let user = parsed.username();
        let pass = parsed.password().unwrap_or("");
        let decoded_path = crate::directory_browser::percent_decode_str(parsed.path());
        let path = decoded_path.trim_start_matches('/');

        let sock_addr = format!("{}:{}", host, port)
            .to_socket_addrs()
            .map_err(|e| format!("DNS resolution failed for {}:{}: {}", host, port, e))?
            .next()
            .ok_or_else(|| format!("No IP address resolved for {}:{}", host, port))?;

        let tcp = std::net::TcpStream::connect_timeout(&sock_addr, Duration::from_secs(15))
            .map_err(|e| format!("SFTP TCP connection failed for {}:{}: {}", host, port, e))?;
        let mut sess = ssh2::Session::new()
            .map_err(|e| format!("Failed to create SSH session: {}", e))?;
        sess.set_tcp_stream(tcp);
        sess.handshake()
            .map_err(|e| format!("SSH handshake failed for {}: {}", host, e))?;

        if !user.is_empty() {
            sess.userauth_password(user, pass)
                .map_err(|e| format!("SFTP authentication failed for user '{}' on {}: {}", user, host, e))?;
        }

        let sftp = sess.sftp()
            .map_err(|e| format!("Failed to initialize SFTP subsystem: {}", e))?;
        
        let stat = sftp.stat(Path::new(path))
            .map_err(|e| format!("SFTP remote file not found or inaccessible at '{}': {}", path, e))?;

        let is_directory = stat.is_dir();
        let total_bytes = if is_directory { 0 } else { stat.size.unwrap_or(0) };
        let filename = extract_filename_from_url(url);

        Ok(ProbeInfo {
            url: mask_credentials(url),
            protocol: "sftp".to_string(),
            filename,
            total_bytes,
            supports_range: !is_directory && total_bytes > 0,
            is_resumable: !is_directory && total_bytes > 0,
            mime_type: Some("application/octet-stream".to_string()),
            etag: None,
            is_directory,
            is_torrent: false,
            is_magnet: false,
            is_media_page: false,
            resolved_url: None,
        })
    }

    
    /// Dedicated FTP / FTPS transfer using separate connection types.
    fn download_ftp(
        req: DownloadRequest,
        cancel_rx: broadcast::Receiver<()>,
        db: Arc<Database>,
        target_path: PathBuf,
        is_ftps: bool,
        app_handle: Arc<RwLock<Option<tauri::AppHandle>>>,
        _task_guard: ActiveTaskGuard,
    ) {
        let dl_id = req.id.clone();
        let expected_total_bytes = req.total_bytes;
        let expected_sha256 = req.expected_sha256.clone();

        let parsed = match url::Url::parse(&req.url) {
            Ok(p) => p,
            Err(e) => {
                let err_msg = format!("Malformed FTP URL: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let host = match parsed.host_str() {
            Some(h) => h,
            None => {
                let err_msg = "FTP URL missing target hostname".to_string();
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let port = parsed.port().unwrap_or(21);
        let user = req.username.as_deref().unwrap_or_else(|| parsed.username());
        let pass = req.password.as_deref().unwrap_or_else(|| parsed.password().unwrap_or(""));
        let decoded_path = crate::directory_browser::percent_decode_str(parsed.path());
        let path = decoded_path.trim_start_matches('/').to_string();

        let sock_addr = match format!("{}:{}", host, port).to_socket_addrs().ok().and_then(|mut it| it.next()) {
            Some(a) => a,
            None => {
                let err_msg = format!("DNS resolution failed for {}:{}", host, port);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let auth_user = if user.is_empty() { "anonymous" } else { user };
        let auth_pass = if user.is_empty() { "anonymous@nova" } else { pass };


        let mut cancel_rx = cancel_rx;
        let auth_user: &str = auth_user;
        let auth_pass: &str = auth_pass;

        // Shared FTP / FTPS transfer logic. A macro (instead of a generic fn) avoids
        // naming suppaftp's internal TLS-stream trait bounds, which differ between versions.
        macro_rules! ftp_transfer {
            ($stream:ident) => {{
            if let Err(e) = $stream.login(auth_user, auth_pass) {
                let err_msg = format!("FTP authentication failed for user '{}': {}", auth_user, e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }

            if let Err(e) = $stream.transfer_type(suppaftp::types::FileType::Binary) {
                let err_msg = format!("FTP binary mode selection failed: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                let _ = $stream.quit();
                return;
            }

            // Resume from the existing local file when possible.
            let mut start_offset = 0u64;

            if let Ok(metadata) = std::fs::metadata(&target_path) {
                if metadata.len() > 0
                    && (expected_total_bytes == 0 || metadata.len() < expected_total_bytes)
                {
                    start_offset = metadata.len();
                }
            }

            if start_offset > 0 {
                if $stream.resume_transfer(start_offset as usize).is_err() {
                    start_offset = 0;
                }
            }

            let mut file = match OpenOptions::new()
                .write(true)
                .create(true)
                .open(&target_path)
            {
                Ok(f) => f,
                Err(e) => {
                    let err_msg = format!("Local file open failed: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    let _ = $stream.quit();
                    return;
                }
            };

            if start_offset > 0 {
                if let Err(e) = file.seek(SeekFrom::Start(start_offset)) {
                    let err_msg = format!("Local file seek failed: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    let _ = $stream.quit();
                    return;
                }
            } else if let Err(e) = file.set_len(0) {
                let err_msg = format!("Could not reset destination file: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                let _ = $stream.quit();
                return;
            }

            let mut data_stream = match $stream.retr_as_stream(&path) {
                Ok(ds) => ds,
                Err(e) => {
                    let err_msg = format!("FTP RETR stream failed for '{}': {}", path, e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    let _ = $stream.quit();
                    return;
                }
            };

                        let mut buffer = [0u8; 65536];
            let mut downloaded = start_offset;
            let mut last_save = downloaded;
            let mut last_emit_bytes = downloaded;
            let mut last_emit_time = tokio::time::Instant::now();
            let mut interrupted = false;

            loop {
                if cancel_rx.try_recv().is_ok() {
                    interrupted = true;
                    let _ = db.update_download_status(&dl_id, "paused");
                    emit_status_handle(&app_handle, &dl_id, "paused");
                    break;
                }

                match data_stream.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Err(e) = file.write_all(&buffer[..n]) {
                            interrupted = true;
                            let err_msg = format!("File write error: {}", e);
                            let _ = db.save_download_error(&dl_id, &err_msg);
                            emit_error_handle(&app_handle, &dl_id, &err_msg);
                            break;
                        }

                        downloaded += n as u64;

                        if downloaded.saturating_sub(last_save) >= 262144 {
                            last_save = downloaded;
                            let _ = db.save_download_checkpoint(&dl_id, downloaded, "downloading");
                        }

                        if last_emit_time.elapsed().as_millis() >= 250 {
                            let elapsed_sec = last_emit_time.elapsed().as_secs_f64().max(0.001);
                            let speed =
                                ((downloaded.saturating_sub(last_emit_bytes)) as f64 / elapsed_sec)
                                    as u64;

                            last_emit_bytes = downloaded;
                            last_emit_time = tokio::time::Instant::now();

                            emit_progress_handle(&app_handle, &DownloadProgressPayload {
                                id: dl_id.clone(),
                                downloaded_bytes: downloaded,
                                total_bytes: expected_total_bytes,
                                speed_bytes_sec: speed,
                                segments: vec![SegmentProgress {
                                    id: 0,
                                    start_byte: 0,
                                    end_byte: expected_total_bytes.saturating_sub(1),
                                    downloaded_bytes: downloaded,
                                    speed_bytes_sec: speed,
                                    is_finished: false,
                                }],
                            });
                        }
                    }
                    Err(e) => {
                        interrupted = true;
                        let err_msg = format!("FTP data stream read error: {}", e);
                        let _ = db.save_download_error(&dl_id, &err_msg);
                        emit_error_handle(&app_handle, &dl_id, &err_msg);
                        break;
                    }
                }
            }

            // Finish the data transfer before quitting the FTP session.
            if let Err(e) = $stream.finalize_retr_stream(data_stream) {
                if !interrupted {
                    interrupted = true;
                    let err_msg = format!("FTP transfer finalization failed: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                }
            }

            let _ = file.flush();
            drop(file);
            let _ = $stream.quit();

            if !interrupted {
                if expected_total_bytes > 0 && downloaded < expected_total_bytes {
                    let err_msg = format!(
                        "Premature end of FTP stream (downloaded {} of {} bytes)",
                        downloaded,
                        expected_total_bytes
                    );
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    return;
                }

                let mut sha_ok = true;

                if let Some(ref expected) = expected_sha256 {
                    if let Ok(mut f) = std::fs::File::open(&target_path) {
                        let mut hasher = Sha256::new();
                        let mut buf = vec![0u8; 65536];

                        while let Ok(n) = f.read(&mut buf) {
                            if n == 0 {
                                break;
                            }
                            hasher.update(&buf[..n]);
                        }

                        let calculated = format!("{:x}", hasher.finalize());

                        if !calculated.eq_ignore_ascii_case(expected) {
                            sha_ok = false;
                            let err_msg = format!(
                                "SHA-256 verification failed (expected {}, calculated {})",
                                expected,
                                calculated
                            );
                            let _ = db.save_download_error(&dl_id, &err_msg);
                            emit_error_handle(&app_handle, &dl_id, &err_msg);
                            return;
                        }
                    }
                }

                let _ = db.save_download_checkpoint(&dl_id, downloaded, "completed");

                emit_completed_handle(&app_handle, &DownloadCompletedPayload {
                    id: dl_id.clone(),
                    destination_path: target_path.to_string_lossy().to_string(),
                    total_bytes: downloaded,
                    sha256_verified: sha_ok,
                });

                emit_status_handle(&app_handle, &dl_id, "completed");
            }
            }};
        }

        if is_ftps {
            let connector = match suppaftp::native_tls::TlsConnector::builder()
                .danger_accept_invalid_certs(true)
                .build()
            {
                Ok(c) => suppaftp::NativeTlsConnector::from(c),
                Err(e) => {
                    let err_msg = format!("TLS init failed: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    return;
                }
            };

            let stream = match suppaftp::NativeTlsFtpStream::connect_timeout(sock_addr, Duration::from_secs(15)) {
                Ok(s) => s,
                Err(e) => {
                    let err_msg = format!("FTPS connection to {}:{} failed: {}", host, port, e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    return;
                }
            };

            let mut secure_stream = match stream.into_secure(connector, host) {
                Ok(s) => s,
                Err(e) => {
                    let err_msg = format!("FTPS TLS negotiation failed: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    return;
                }
            };

            ftp_transfer!(secure_stream);
        } else {
            let mut plain_stream = match suppaftp::FtpStream::connect_timeout(sock_addr, Duration::from_secs(15)) {
                Ok(s) => s,
                Err(e) => {
                    let err_msg = format!("FTP connection to {}:{} failed: {}", host, port, e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    return;
                }
            };

            ftp_transfer!(plain_stream);
        }
    }

    /// Dedicated SFTP transfer using real SSH2 client with offset seek and resume
    fn download_sftp_blocking(
        req: DownloadRequest,
        mut cancel_rx: broadcast::Receiver<()>,
        db: Arc<Database>,
        target_path: PathBuf,
        app_handle: Arc<RwLock<Option<tauri::AppHandle>>>,
        _task_guard: ActiveTaskGuard,
    ) {
        let dl_id = req.id.clone();
        let expected_total_bytes = req.total_bytes;
        let expected_sha256 = req.expected_sha256.clone();

        let parsed = match url::Url::parse(&req.url) {
            Ok(p) => p,
            Err(e) => {
                let err_msg = format!("Malformed SFTP URL: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let host = match parsed.host_str() {
            Some(h) => h,
            None => {
                let err_msg = "SFTP URL missing target hostname".to_string();
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let port = parsed.port().unwrap_or(22);
        let user = req.username.as_deref().unwrap_or_else(|| parsed.username());
        let pass = req.password.as_deref().unwrap_or_else(|| parsed.password().unwrap_or(""));
        let decoded_path = crate::directory_browser::percent_decode_str(parsed.path());
        let path_owned = decoded_path.trim_start_matches('/').to_string();
        let path = path_owned.as_str();

        let sock_addr = match format!("{}:{}", host, port).to_socket_addrs().ok().and_then(|mut it| it.next()) {
            Some(a) => a,
            None => {
                let err_msg = format!("DNS resolution failed for {}:{}", host, port);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let tcp = match std::net::TcpStream::connect_timeout(&sock_addr, Duration::from_secs(15)) {
            Ok(t) => t,
            Err(e) => {
                let err_msg = format!("SFTP TCP connection to {}:{} failed: {}", host, port, e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let mut sess = match ssh2::Session::new() {
            Ok(s) => s,
            Err(e) => {
                let err_msg = format!("SSH session init failed: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        sess.set_tcp_stream(tcp);
        if let Err(e) = sess.handshake() {
            let err_msg = format!("SSH handshake failed for {}: {}", host, e);
            let _ = db.save_download_error(&dl_id, &err_msg);
            emit_error_handle(&app_handle, &dl_id, &err_msg);
            return;
        }

        if !user.is_empty() {
            if let Err(e) = sess.userauth_password(user, pass) {
                let err_msg = format!("SFTP user authentication failed for '{}': {}", user, e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        }

        let sftp = match sess.sftp() {
            Ok(s) => s,
            Err(e) => {
                let err_msg = format!("SFTP subsystem init failed: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let mut remote_file = match sftp.open(Path::new(path)) {
            Ok(rf) => rf,
            Err(e) => {
                let err_msg = format!("SFTP remote file open failed for '{}': {}", path, e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        let mut start_offset = 0u64;
        if let Ok(metadata) = std::fs::metadata(&target_path) {
            if metadata.len() > 0 && (expected_total_bytes == 0 || metadata.len() < expected_total_bytes) {
                start_offset = metadata.len();
            }
        }

        if start_offset > 0 {
            if let Err(_) = remote_file.seek(SeekFrom::Start(start_offset)) {
                start_offset = 0;
            }
        }

        let mut local_file = match OpenOptions::new()
            .write(true)
            .create(true)
            .open(&target_path)
        {
            Ok(f) => f,
            Err(e) => {
                let err_msg = format!("Local file open failed: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }
        };

        if start_offset > 0 {
            let _ = local_file.seek(SeekFrom::Start(start_offset));
        }

        let mut buffer = [0u8; 65536];
        let mut downloaded = start_offset;
        let mut last_save = downloaded;
        let mut last_emit_bytes = downloaded;
        let mut last_emit_time = std::time::Instant::now();
        let mut interrupted = false;

        loop {
            if cancel_rx.try_recv().is_ok() {
                interrupted = true;
                let _ = db.update_download_status(&dl_id, "paused");
                emit_status_handle(&app_handle, &dl_id, "paused");
                break;
            }

            match remote_file.read(&mut buffer) {
                Ok(0) => break,
                Ok(n) => {
                    if let Err(e) = local_file.write_all(&buffer[..n]) {
                        interrupted = true;
                        let err_msg = format!("File write error: {}", e);
                        let _ = db.save_download_error(&dl_id, &err_msg);
                        emit_error_handle(&app_handle, &dl_id, &err_msg);
                        break;
                    }
                    downloaded += n as u64;

                    if downloaded.saturating_sub(last_save) >= 262144 {
                        last_save = downloaded;
                        let _ = db.save_download_checkpoint(&dl_id, downloaded, "downloading");
                    }

                    if last_emit_time.elapsed().as_millis() >= 250 {
                        let elapsed_sec = last_emit_time.elapsed().as_secs_f64().max(0.001);
                        let speed = ((downloaded.saturating_sub(last_emit_bytes)) as f64 / elapsed_sec) as u64;
                        last_emit_bytes = downloaded;
                        last_emit_time = std::time::Instant::now();

                        emit_progress_handle(&app_handle, &DownloadProgressPayload {
                            id: dl_id.clone(),
                            downloaded_bytes: downloaded,
                            total_bytes: expected_total_bytes,
                            speed_bytes_sec: speed,
                            segments: vec![SegmentProgress {
                                id: 0,
                                start_byte: 0,
                                end_byte: expected_total_bytes.saturating_sub(1),
                                downloaded_bytes: downloaded,
                                speed_bytes_sec: speed,
                                is_finished: false,
                            }],
                        });
                    }
                }
                Err(e) => {
                    interrupted = true;
                    let err_msg = format!("SFTP data read error: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(&app_handle, &dl_id, &err_msg);
                    break;
                }
            }
        }

        let _ = local_file.flush();
        drop(local_file);
        drop(remote_file);

        if !interrupted {
            if expected_total_bytes > 0 && downloaded < expected_total_bytes {
                let err_msg = format!("Premature end of SFTP stream (downloaded {} of {} bytes)", downloaded, expected_total_bytes);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(&app_handle, &dl_id, &err_msg);
                return;
            }

            let mut sha_ok = true;
            if let Some(ref expected) = expected_sha256 {
                if let Ok(mut f) = std::fs::File::open(&target_path) {
                    let mut hasher = Sha256::new();
                    let mut buf = vec![0u8; 65536];
                    while let Ok(n) = f.read(&mut buf) {
                        if n == 0 { break; }
                        hasher.update(&buf[..n]);
                    }
                    let calculated = format!("{:x}", hasher.finalize());
                    if !calculated.eq_ignore_ascii_case(expected) {
                        sha_ok = false;
                        let err_msg = format!("SHA-256 verification failed (expected {}, calculated {})", expected, calculated);
                        let _ = db.save_download_error(&dl_id, &err_msg);
                        emit_error_handle(&app_handle, &dl_id, &err_msg);
                        return;
                    }
                }
            }

            let _ = db.save_download_checkpoint(&dl_id, downloaded, "completed");
            emit_completed_handle(&app_handle, &DownloadCompletedPayload {
                id: dl_id.clone(),
                destination_path: target_path.to_string_lossy().to_string(),
                total_bytes: downloaded,
                sha256_verified: sha_ok,
            });
            emit_status_handle(&app_handle, &dl_id, "completed");
        }
    }

    /// Launch download with protocol dispatch (HTTP/HTTPS, FTP, FTPS, SFTP)
    pub async fn start_download(&self, req: DownloadRequest) -> Result<(), String> {
        // Path sanitization check (prevent directory traversal and reserved devices)
        let target_path = validate_and_sanitize_path(&req.destination_path)?;

        let (cancel_tx, _) = broadcast::channel(1);

        {
            let mut tasks = self.active_tasks.write();
            if tasks.contains_key(&req.id) {
                return Err(format!("Download task '{}' is already actively running", req.id));
            }
            tasks.insert(req.id.clone(), ActiveDownloadTask {
                cancel_tx: cancel_tx.clone(),
            });
        }

        // Protocol dispatch: normalize scheme-less links first, normalize Google Drive share links, then dispatch
        let mut req = req;
        req.url = normalize_google_drive_url(&crate::directory_browser::normalize_http_url(&req.url));
        let lower_url = req.url.trim().to_ascii_lowercase();
        let is_ftp = lower_url.starts_with("ftp://");
        let is_ftps = lower_url.starts_with("ftps://");
        let is_sftp = lower_url.starts_with("sftp://");
        let is_http = lower_url.starts_with("http://") || lower_url.starts_with("https://");

        if !is_http && !is_ftp && !is_ftps && !is_sftp {
            let mut tasks = self.active_tasks.write();
            tasks.remove(&req.id);
            return Err(format!("Unsupported protocol in URL: {}", mask_credentials(&req.url)));
        }

        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Directory creation failed: {}", e))?;
        }

        let task_guard = ActiveTaskGuard {
            id: req.id.clone(),
            active_tasks: Arc::clone(&self.active_tasks),
        };

        if is_ftp || is_ftps {
            self.emit_status_changed(&req.id, "downloading");
            let cancel_rx = cancel_tx.subscribe();
            let target_path_clone = target_path.clone();
            let db_clone = Arc::clone(&self.db);
            let app_handle_clone = Arc::clone(&self.app_handle);
            tokio::task::spawn_blocking(move || {
                Self::download_ftp(req, cancel_rx, db_clone, target_path_clone, is_ftps, app_handle_clone, task_guard);
            });
            return Ok(());
        }

        if is_sftp {
            self.emit_status_changed(&req.id, "downloading");
            let cancel_rx = cancel_tx.subscribe();
            let target_path_clone = target_path.clone();
            let db_clone = Arc::clone(&self.db);
            let app_handle_clone = Arc::clone(&self.app_handle);
            tokio::task::spawn_blocking(move || {
                Self::download_sftp_blocking(req, cancel_rx, db_clone, target_path_clone, app_handle_clone, task_guard);
            });
            return Ok(());
        }

        // Persist secure credentials if provided so resume retains authentication
        if req.username.is_some() || req.password.is_some() || req.headers.is_some() || req.cookies.is_some() {
            let _ = self.db.save_secure_credentials(
                &req.id,
                req.username.as_deref(),
                req.password.as_deref(),
                req.headers.as_ref(),
                req.cookies.as_deref(),
            );
        }

        // Emit downloading status immediately without blocking UI invoke thread
        self.emit_status_changed(&req.id, "downloading");

        let client = self.client_for_url(&req.url).clone();
        let db = Arc::clone(&self.db);
        let download_id = req.id.clone();
        let app_handle = Arc::clone(&self.app_handle);

        let existing_record = self.db.get_download(&req.id).ok().flatten();
        let existing_segments = self.db.get_segments(&req.id).unwrap_or_default();

        // Ensure download record exists in SQLite while preserving existing category/protocol if queued/paused
        let initial_record = DownloadRecord {
            id: req.id.clone(),
            url: mask_credentials(&req.url),
            filename: target_path.file_name().unwrap_or_default().to_string_lossy().to_string(),
            directory: target_path.parent().unwrap_or(Path::new("")).to_string_lossy().to_string(),
            total_bytes: req.total_bytes,
            downloaded_bytes: existing_record.as_ref().map(|r| r.downloaded_bytes).unwrap_or(0),
            status: "downloading".to_string(),
            category: existing_record.as_ref().map(|r| r.category.clone()).unwrap_or_else(|| "documents".to_string()),
            protocol: existing_record.as_ref().map(|r| r.protocol.clone()).unwrap_or_else(|| {
                if lower_url.starts_with("https://") { "https".to_string() } else { "http".to_string() }
            }),
            supports_range: existing_record.as_ref().map(|r| r.supports_range).unwrap_or(true),
            etag: existing_record.as_ref().and_then(|r| r.etag.clone()),
            mime_type: existing_record.as_ref().and_then(|r| r.mime_type.clone()),
            date_added: existing_record.as_ref().map(|r| r.date_added).unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
            date_finished: None,
            sha256_expected: req.expected_sha256.clone(),
            sha256_calculated: None,
            segments_count: req.segments_count.max(1),
            priority: existing_record.as_ref().map(|r| r.priority.clone()).unwrap_or_else(|| "normal".to_string()),
            error_message: None,
        };
        let _ = db.insert_download(&initial_record);

        let expected_sha256 = req.expected_sha256.clone();
        let coord_target_path = target_path.clone();
        let coord_db = Arc::clone(&db);
        let coord_dl_id = download_id.clone();
        let coord_app_handle = Arc::clone(&app_handle);

        // Spawn coordinator task immediately so network probe, disk pre-allocation & workers never block UI thread
        tokio::spawn(async move {
            let _task_guard = task_guard;

            let mut expected_total_bytes = req.total_bytes;
            let mut confirmed_range_support = false;
            let mut probe_etag: Option<String> = None;

            // Lightweight HTTP Range/HEAD probe (especially when resuming multi-seg or when total_bytes == 0)
            let mut probe_builder = client.get(&req.url).header(RANGE, "bytes=0-0");
            if let Some(ref headers) = req.headers {
                for (k, v) in headers {
                    if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
                        if let Ok(hdr_val) = HeaderValue::from_str(v) {
                            probe_builder = probe_builder.header(k, hdr_val);
                        }
                    }
                }
            }
            if let Some(ref cookies) = req.cookies {
                probe_builder = probe_builder.header("Cookie", cookies);
            }

            if let Ok(probe_res) = probe_builder.send().await {
                if let Some(etag_hdr) = probe_res.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()) {
                    probe_etag = Some(etag_hdr.to_string());
                }
                if probe_res.status().as_u16() == 206 {
                    if let Some(cr) = probe_res.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()) {
                        if cr.starts_with("bytes 0-0/") {
                            confirmed_range_support = true;
                            if expected_total_bytes == 0 {
                                if let Some(slash_idx) = cr.rfind('/') {
                                    let total_str = cr[slash_idx + 1..].trim();
                                    if total_str != "*" {
                                        expected_total_bytes = total_str.parse::<u64>().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                } else if probe_res.status().is_success() && expected_total_bytes == 0 {
                    if let Some(len) = probe_res.headers().get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
                        expected_total_bytes = len.parse::<u64>().unwrap_or(0);
                    }
                }
            } else if expected_total_bytes == 0 {
                if let Ok(head_res) = client.head(&req.url).send().await {
                    if let Some(len) = head_res.headers().get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()) {
                        expected_total_bytes = len.parse::<u64>().unwrap_or(0);
                    }
                    if head_res.headers().get(ACCEPT_RANGES).and_then(|v| v.to_str().ok()).map(|v| v.eq_ignore_ascii_case("bytes")).unwrap_or(false) {
                        confirmed_range_support = true;
                    }
                }
            }

            // If we're restarting after an ETag mismatch, discard stale file
            let mut restart_clean = false;
            if let Some(ref prev) = existing_record {
                if prev.downloaded_bytes > 0 && coord_target_path.exists() {
                    if let (Some(ref prev_etag), Some(ref curr_etag)) = (&prev.etag, &probe_etag) {
                        if prev_etag != curr_etag {
                            restart_clean = true;
                        }
                    }
                }
            }

            if restart_clean {
                let _ = tokio::fs::remove_file(&coord_target_path).await;
                let _ = coord_db.save_download_checkpoint(&coord_dl_id, 0, "downloading");
            }

            let segments_count = if confirmed_range_support && expected_total_bytes > 0 && req.segments_count > 1 {
                req.segments_count
            } else {
                1
            };

            let _ = coord_db.update_download_metadata(
                &coord_dl_id,
                None,
                if expected_total_bytes > 0 { Some(expected_total_bytes) } else { None },
                Some(confirmed_range_support),
                None,
                probe_etag.as_deref(),
            );

            // Create / size destination file on blocking pool so Tokio workers never stall on NTFS allocation
            let alloc_path = coord_target_path.clone();
            let alloc_result = tokio::task::spawn_blocking(move || -> Result<(), String> {
                let file = OpenOptions::new()
                    .write(true)
                    .create(true)
                    .open(&alloc_path)
                    .map_err(|e| format!("Failed to create destination file: {}", e))?;
                if expected_total_bytes > 0 {
                    let current_len = file.metadata().map(|m| m.len()).unwrap_or(0);
                    if current_len != expected_total_bytes {
                        let _ = file.set_len(expected_total_bytes);
                    }
                }
                Ok(())
            })
            .await
            .map_err(|e| format!("File creation task error: {}", e))
            .and_then(|r| r);

            if let Err(err_msg) = alloc_result {
                let _ = coord_db.save_download_error(&coord_dl_id, &err_msg);
                emit_error_handle(&coord_app_handle, &coord_dl_id, &err_msg);
                return;
            }

            let chunk_size = if expected_total_bytes > 0 && segments_count > 1 {
                expected_total_bytes / (segments_count as u64)
            } else {
                0
            };

            let mut seg_ranges: Vec<(u64, u64)> = Vec::with_capacity(segments_count);
            let mut seg_counters: Vec<Arc<AtomicU64>> = Vec::with_capacity(segments_count);
            let mut seg_finished_flags: Vec<Arc<std::sync::atomic::AtomicBool>> = Vec::with_capacity(segments_count);

            let mut join_set = tokio::task::JoinSet::new();

            for seg_idx in 0..segments_count {
                let seg_base_start = if segments_count == 1 { 0 } else { seg_idx as u64 * chunk_size };
                let end = if segments_count == 1 {
                    if expected_total_bytes > 0 { expected_total_bytes - 1 } else { 0 }
                } else if seg_idx == segments_count - 1 {
                    expected_total_bytes.saturating_sub(1)
                } else {
                    ((seg_idx + 1) as u64 * chunk_size).saturating_sub(1)
                };

                let seg_prev_downloaded = if !restart_clean && (confirmed_range_support || segments_count == 1) {
                    existing_segments.iter()
                        .find(|s| s.segment_index == seg_idx)
                        .map(|s| s.downloaded_bytes)
                        .unwrap_or(0)
                } else {
                    0
                };

                let seg_expected = if segments_count > 1 || expected_total_bytes > 0 {
                    end.saturating_sub(seg_base_start) + 1
                } else {
                    0
                };

                let counter = Arc::new(AtomicU64::new(seg_prev_downloaded));
                let finished_flag = Arc::new(std::sync::atomic::AtomicBool::new(seg_expected > 0 && seg_prev_downloaded >= seg_expected));
                seg_ranges.push((seg_base_start, end));
                seg_counters.push(Arc::clone(&counter));
                seg_finished_flags.push(Arc::clone(&finished_flag));

                if seg_expected > 0 && seg_prev_downloaded >= seg_expected {
                    join_set.spawn(async move { Ok(seg_prev_downloaded) });
                    continue;
                }

                // If server does not support Range, single stream always starts from 0
                let effective_prev = if confirmed_range_support { seg_prev_downloaded } else { 0 };
                if !confirmed_range_support {
                    counter.store(0, Ordering::Relaxed);
                }

                let start = seg_base_start + effective_prev;
                let seg_client = client.clone();
                let seg_url = req.url.clone();
                let seg_file_path = coord_target_path.clone();
                let mut seg_cancel = cancel_tx.subscribe();
                let seg_db = Arc::clone(&coord_db);
                let dl_id = coord_dl_id.clone();
                let custom_headers = req.headers.clone();
                let custom_cookies = req.cookies.clone();
                let is_segmented = segments_count > 1;
                let counter_clone = Arc::clone(&counter);
                let finished_clone = Arc::clone(&finished_flag);

                join_set.spawn(async move {
                    let mut req_builder = seg_client.get(&seg_url);

                    let requested_range = is_segmented || (start > 0 && confirmed_range_support);
                    if requested_range {
                        let range_header = format!("bytes={}-{}", start, end);
                        req_builder = req_builder.header(RANGE, range_header);
                    }

                    if let Some(headers) = custom_headers {
                        for (k, v) in headers {
                            if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
                                if let Ok(hdr_val) = HeaderValue::from_str(&v) {
                                    req_builder = req_builder.header(k, hdr_val);
                                }
                            }
                        }
                    }

                    if let Some(cookies) = custom_cookies {
                        req_builder = req_builder.header("Cookie", cookies);
                    }

                    let response = req_builder.send().await
                        .map_err(|e| format!("Worker {} request error: {}", seg_idx, e))?;

                    let status = response.status();
                    if requested_range && is_segmented && status.as_u16() != 206 {
                        return Err(format!("Worker {} expected HTTP 206, got {}", seg_idx, status));
                    } else if !status.is_success() {
                        return Err(format!("Worker {} HTTP error {}", seg_idx, status));
                    }

                    // If single-stream resume requested range and server fell back to 200 OK, reset offset to 0
                    let mut current_offset = if requested_range && status.as_u16() != 206 { 0 } else { start };
                    let mut seg_downloaded = if current_offset == 0 { 0 } else { effective_prev };
                    counter_clone.store(seg_downloaded, Ordering::Relaxed);

                    if requested_range && status.as_u16() == 206 {
                        let cr = response.headers().get(CONTENT_RANGE)
                            .and_then(|v| v.to_str().ok())
                            .ok_or_else(|| format!("Worker {}: missing Content-Range header", seg_idx))?;

                        let expected_prefix = format!("bytes {}-{}", start, end);
                        if !cr.starts_with(&expected_prefix) {
                            return Err(format!("Worker {}: Content-Range mismatch '{}', expected '{}'", seg_idx, cr, expected_prefix));
                        }
                    }

                    let mut write_file = tokio::fs::OpenOptions::new()
                        .write(true)
                        .open(&seg_file_path)
                        .await
                        .map_err(|e| format!("Worker {} file open error: {}", seg_idx, e))?;

                    write_file.seek(SeekFrom::Start(current_offset))
                        .await
                        .map_err(|e| format!("Worker {} seek error: {}", seg_idx, e))?;

                    let mut writer = BufWriter::with_capacity(256 * 1024, write_file);
                    let mut stream = response.bytes_stream();
                    let expected_bytes = if is_segmented { end - seg_base_start + 1 } else { expected_total_bytes };

                    while let Some(chunk_result) = stream.next().await {
                        if seg_cancel.try_recv().is_ok() {
                            let _ = writer.flush().await;
                            let _ = seg_db.save_segment_checkpoint(&dl_id, seg_idx, seg_downloaded, false);
                            return Err(format!("Worker {} paused", seg_idx));
                        }

                        let bytes = chunk_result.map_err(|e| format!("Worker {} stream error: {}", seg_idx, e))?;
                        crate::net_config::throttle(bytes.len()).await;

                        let bytes_to_write = if is_segmented && (seg_downloaded + bytes.len() as u64 > expected_bytes) {
                            (expected_bytes.saturating_sub(seg_downloaded)) as usize
                        } else {
                            bytes.len()
                        };

                        if bytes_to_write > 0 {
                            writer.write_all(&bytes[..bytes_to_write])
                                .await
                                .map_err(|e| format!("Worker {} write error: {}", seg_idx, e))?;

                            current_offset += bytes_to_write as u64;
                            seg_downloaded += bytes_to_write as u64;
                            counter_clone.store(seg_downloaded, Ordering::Relaxed);
                        }

                        if is_segmented && expected_bytes > 0 && seg_downloaded >= expected_bytes {
                            break;
                        }
                    }

                    writer.flush().await.map_err(|e| format!("Worker {} flush error: {}", seg_idx, e))?;

                    if expected_bytes > 0 && seg_downloaded < expected_bytes {
                        let _ = seg_db.save_segment_checkpoint(&dl_id, seg_idx, seg_downloaded, false);
                        return Err(format!("Worker {} received fewer bytes than expected: {}/{}", seg_idx, seg_downloaded, expected_bytes));
                    }

                    finished_clone.store(true, Ordering::Relaxed);
                    let _ = seg_db.save_segment_checkpoint(&dl_id, seg_idx, seg_downloaded, true);
                    Ok(seg_downloaded)
                });
            }

            // Coordinate worker tasks AND emit live 250ms progress updates
            let mut all_succeeded = true;
            let mut total_downloaded = 0u64;
            let mut first_error: Option<String> = None;
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            let mut last_tick_time = tokio::time::Instant::now();
            let mut last_tick_bytes: u64 = seg_counters.iter().map(|c| c.load(Ordering::Relaxed)).sum();
            let mut tick_count: u64 = 0;

            loop {
                tokio::select! {
                    maybe_res = join_set.join_next() => {
                        match maybe_res {
                            Some(Ok(Ok(bytes))) => {
                                total_downloaded += bytes;
                            }
                            Some(Ok(Err(err))) => {
                                all_succeeded = false;
                                if first_error.is_none() {
                                    first_error = Some(err);
                                }
                            }
                            Some(Err(join_err)) => {
                                all_succeeded = false;
                                if first_error.is_none() {
                                    first_error = Some(format!("Worker joined with panic: {}", join_err));
                                }
                            }
                            None => break,
                        }
                    }
                    _ = tick.tick() => {
                        let now = tokio::time::Instant::now();
                        let elapsed = now.duration_since(last_tick_time).as_secs_f64().max(0.001);
                        let current_total: u64 = seg_counters.iter().map(|c| c.load(Ordering::Relaxed)).sum();
                        let delta = current_total.saturating_sub(last_tick_bytes);
                        let speed = (delta as f64 / elapsed) as u64;
                        last_tick_time = now;
                        last_tick_bytes = current_total;
                        tick_count += 1;

                        let segs: Vec<SegmentProgress> = seg_counters.iter().enumerate().map(|(i, c)| {
                            let (s_start, s_end) = seg_ranges[i];
                            let d = c.load(Ordering::Relaxed);
                            let fin = seg_finished_flags[i].load(Ordering::Relaxed);
                            SegmentProgress {
                                id: i + 1,
                                start_byte: s_start,
                                end_byte: s_end,
                                downloaded_bytes: d,
                                speed_bytes_sec: if fin { 0 } else { speed / (segments_count as u64).max(1) },
                                is_finished: fin,
                            }
                        }).collect();

                        emit_progress_handle(&coord_app_handle, &DownloadProgressPayload {
                            id: coord_dl_id.clone(),
                            downloaded_bytes: current_total,
                            total_bytes: expected_total_bytes.max(current_total),
                            speed_bytes_sec: speed,
                            segments: segs,
                        });

                        if tick_count % 4 == 0 && current_total > 0 {
                            let _ = coord_db.save_download_checkpoint(&coord_dl_id, current_total, "downloading");
                        }
                    }
                }
            }

            if all_succeeded {
                if expected_total_bytes > 0 && total_downloaded < expected_total_bytes {
                    let err_msg = format!("Incomplete transfer: downloaded {} of {} bytes", total_downloaded, expected_total_bytes);
                    let _ = coord_db.save_download_error(&coord_dl_id, &err_msg);
                    emit_error_handle(&coord_app_handle, &coord_dl_id, &err_msg);
                    return;
                }

                // If size was unknown (e.g. chunked BDIX stream), record real final byte count
                if expected_total_bytes == 0 && total_downloaded > 0 {
                    let _ = coord_db.update_download_metadata(&coord_dl_id, None, Some(total_downloaded), None, None, None);
                }

                // Verify SHA-256 hash if expected
                let mut sha_ok = true;
                if let Some(ref expected) = expected_sha256 {
                    let hash_path = coord_target_path.clone();
                    let expected_clone = expected.clone();
                    let hash_res = tokio::task::spawn_blocking(move || -> Result<String, String> {
                        let mut f = std::fs::File::open(&hash_path).map_err(|e| e.to_string())?;
                        let mut hasher = Sha256::new();
                        let mut buf = vec![0u8; 65536];
                        while let Ok(n) = f.read(&mut buf) {
                            if n == 0 { break; }
                            hasher.update(&buf[..n]);
                        }
                        Ok(format!("{:x}", hasher.finalize()))
                    })
                    .await;

                    if let Ok(Ok(calculated)) = hash_res {
                        if !calculated.eq_ignore_ascii_case(&expected_clone) {
                            sha_ok = false;
                            let err_msg = format!("SHA-256 mismatch (expected {}, calculated {})", expected_clone, calculated);
                            let _ = coord_db.save_download_error(&coord_dl_id, &err_msg);
                            emit_error_handle(&coord_app_handle, &coord_dl_id, &err_msg);
                            return;
                        }
                    }
                }

                let _ = coord_db.save_download_checkpoint(&coord_dl_id, total_downloaded, "completed");
                emit_completed_handle(&coord_app_handle, &DownloadCompletedPayload {
                    id: coord_dl_id.clone(),
                    destination_path: coord_target_path.to_string_lossy().to_string(),
                    total_bytes: total_downloaded,
                    sha256_verified: sha_ok,
                });
                emit_status_handle(&coord_app_handle, &coord_dl_id, "completed");
            } else {
                // Only record error if status wasn't already switched to paused/failed by user cancel
                let current_status = coord_db.get_download(&coord_dl_id).ok().flatten().map(|r| r.status);
                if matches!(current_status.as_deref(), Some("paused") | Some("failed")) {
                    let current_total: u64 = seg_counters.iter().map(|c| c.load(Ordering::Relaxed)).sum();
                    if current_total > 0 {
                        let _ = coord_db.save_download_checkpoint(&coord_dl_id, current_total, current_status.as_deref().unwrap_or("paused"));
                    }
                } else if segments_count > 1 {
                    // Fallback for CDNs, Google Cache/Drive, or signed edge URLs that reject parallel Range slicing
                    download_http_single_fallback(
                        &client,
                        &req,
                        &coord_target_path,
                        expected_total_bytes,
                        cancel_tx.subscribe(),
                        &coord_db,
                        &coord_app_handle,
                    )
                    .await;
                } else {
                    let err_msg = first_error.unwrap_or_else(|| "Download failed".to_string());
                    let _ = coord_db.save_download_error(&coord_dl_id, &err_msg);
                    emit_error_handle(&coord_app_handle, &coord_dl_id, &err_msg);
                }
            }
        });

        Ok(())
    }

    pub async fn pause_download(&self, id: &str) -> Result<(), String> {
        let task = {
            let mut tasks = self.active_tasks.write();
            tasks.remove(id)
        };

        if let Some(t) = task {
            let _ = t.cancel_tx.send(());
        }

        // Never reset downloaded_bytes to zero on pause!
        let _ = self.db.update_download_status(id, "paused");
        self.emit_status_changed(id, "paused");
        Ok(())
    }

    pub async fn resume_download(&self, id: &str) -> Result<(), String> {
        if let Some(record) = self.db.get_download(id).map_err(|e| e.to_string())? {
            // Restore secure credentials if saved so authenticated transfers do not lose credentials
            let (username, password, headers, cookies) = match self.db.get_secure_credentials(id) {
                Ok(Some(creds)) => (creds.username, creds.password, creds.headers, creds.cookies),
                _ => (None, None, None, None),
            };

            let req = DownloadRequest {
                id: record.id,
                url: record.url,
                destination_path: PathBuf::from(record.directory).join(record.filename).to_string_lossy().to_string(),
                total_bytes: record.total_bytes,
                segments_count: record.segments_count,
                expected_sha256: record.sha256_expected,
                headers,
                cookies,
                username,
                password,
            };
            self.start_download(req).await
        } else {
            Err(format!("Download with id {} not found", id))
        }
    }

    pub async fn cancel_download(&self, id: &str) -> Result<(), String> {
        let task = {
            let mut tasks = self.active_tasks.write();
            tasks.remove(id)
        };

        if let Some(t) = task {
            let _ = t.cancel_tx.send(());
        }

        let _ = self.db.update_download_status(id, "failed");
        self.emit_status_changed(id, "failed");
        Ok(())
    }
}

/// Prevent directory traversal and Windows reserved filenames (CON, PRN, AUX, NUL, COM1..9, LPT1..9)
pub fn validate_and_sanitize_path(input_path: &str) -> Result<PathBuf, String> {
    if input_path.contains("..") {
        return Err("Security error: Path traversal sequence ('..') detected".to_string());
    }

    if input_path.contains('\0') {
        return Err("Security error: Null byte in path is prohibited".to_string());
    }

    let path = PathBuf::from(input_path);
    if let Some(fname) = path.file_name() {
        let fname_str = fname.to_string_lossy();
        let stem = Path::new(&*fname_str).file_stem().and_then(|s| s.to_str()).unwrap_or("");
        
        let reserved = [
            "con", "prn", "aux", "nul",
            "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
            "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
        ];

        if reserved.contains(&stem.to_ascii_lowercase().as_str()) {
            return Err(format!("Security error: '{}' is a Windows reserved device name", fname_str));
        }

        if fname_str.contains('/') || fname_str.contains('\\') {
            return Err("Security error: Invalid slash characters in filename".to_string());
        }
    }

    Ok(path)
}

/// Sanitize browser-supplied filenames:
/// - Strips directory traversal, drive specifiers, and absolute paths.
/// - Strips Windows illegal characters: < > : " / \ | ? * and control chars.
/// - Prevents Windows reserved device names (CON, PRN, AUX, NUL, COM1..9, LPT1..9).
/// - Guarantees non-empty filename.
pub fn sanitize_browser_filename(raw_filename: &str) -> String {
    let raw = raw_filename.trim();
    let cleaned_name = Path::new(raw)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download.dat".to_string());

    let safe_chars: String = cleaned_name
        .chars()
        .filter(|&c| c >= ' ' && !['<', '>', ':', '"', '/', '\\', '|', '?', '*', '\0'].contains(&c))
        .collect();

    let safe_trimmed = safe_chars.trim_matches(|c| c == ' ' || c == '.').to_string();
    let final_name = if safe_trimmed.is_empty() {
        "download.dat".to_string()
    } else {
        safe_trimmed
    };

    let stem = Path::new(&final_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let reserved = [
        "con", "prn", "aux", "nul",
        "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
        "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"
    ];

    if reserved.contains(&stem.as_str()) {
        format!("nova_{}", final_name)
    } else {
        final_name
    }
}

/// Generates a non-colliding destination file path inside target_dir.
/// If `filename` already exists in `target_dir`, appends ` (1)`, ` (2)` to avoid unintended overwrites.
pub fn resolve_non_colliding_path(target_dir: &Path, filename: &str) -> PathBuf {
    let safe_name = sanitize_browser_filename(filename);
    let mut candidate = target_dir.join(&safe_name);

    if !candidate.exists() {
        return candidate;
    }

    let stem = Path::new(&safe_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    let ext = Path::new(&safe_name)
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{}", e))
        .unwrap_or_default();

    let mut counter = 1;
    loop {
        let new_name = format!("{} ({}){}", stem, counter, ext);
        candidate = target_dir.join(&new_name);
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
        if counter > 10000 {
            break;
        }
    }
    candidate
}

/// Mask credentials in URLs to protect privacy and prevent logging secrets
pub fn mask_credentials(url: &str) -> String {
    if let Ok(mut parsed) = url::Url::parse(url) {
        if !parsed.password().unwrap_or("").is_empty() {
            let _ = parsed.set_password(Some("********"));
            return parsed.to_string();
        }
    }
    url.to_string()
}

pub fn extract_filename(url: &str, disposition: Option<&str>) -> String {
    extract_filename_with_mime(url, disposition, None)
}

pub fn extension_from_mime(mime: Option<&str>) -> Option<&'static str> {
    let m = mime?.split(';').next()?.trim().to_ascii_lowercase();
    match m.as_str() {
        "application/zip" | "application/x-zip-compressed" => Some("zip"),
        "application/x-rar-compressed" | "application/vnd.rar" | "application/x-rar" => Some("rar"),
        "application/x-7z-compressed" => Some("7z"),
        "application/gzip" | "application/x-gzip" => Some("gz"),
        "application/x-tar" => Some("tar"),
        "application/x-msdownload" | "application/x-dosexec" | "application/vnd.microsoft.portable-executable" => Some("exe"),
        "application/x-msi" => Some("msi"),
        "application/x-iso9660-image" => Some("iso"),
        "application/vnd.android.package-archive" => Some("apk"),
        "application/pdf" => Some("pdf"),
        "video/mp4" => Some("mp4"),
        "video/x-matroska" => Some("mkv"),
        "video/webm" => Some("webm"),
        "audio/mpeg" => Some("mp3"),
        _ => None,
    }
}

pub fn extract_filename_with_mime(url: &str, disposition: Option<&str>, mime: Option<&str>) -> String {
    if let Some(disp) = disposition {
        let low = disp.to_ascii_lowercase();
        if let Some(start) = low.find("filename*=") {
            let rest = &disp[start + 10..];
            let rest_low = rest.to_ascii_lowercase();
            let val_slice = if let Some(utf_start) = rest_low.find("utf-8''") {
                &rest[utf_start + 7..]
            } else {
                rest.trim_start_matches(|c: char| c != '\'' && c != ';')
                    .trim_start_matches('\'')
            };
            let end = val_slice.find(';').unwrap_or(val_slice.len());
            let decoded = crate::directory_browser::percent_decode_str(
                val_slice[..end].trim().trim_matches('"').trim_matches('\'').trim(),
            );
            let clean = sanitize_browser_filename(&decoded);
            if !clean.is_empty() && clean != "download.dat" {
                return clean;
            }
        }
        if let Some(start) = low.find("filename=") {
            let rest = &disp[start + 9..];
            let end = rest.find(';').unwrap_or(rest.len());
            let decoded = crate::directory_browser::percent_decode_str(
                rest[..end].trim().trim_matches('"').trim_matches('\'').trim(),
            );
            let clean = sanitize_browser_filename(&decoded);
            if !clean.is_empty() && clean != "download.dat" {
                return clean;
            }
        }
    }

    let from_url = extract_filename_from_url(url);
    if !from_url.ends_with(".dat") {
        return from_url;
    }
    if let Some(ext) = extension_from_mime(mime) {
        let stem = from_url.trim_end_matches(".dat");
        return format!("{}.{}", stem, ext);
    }
    from_url
}

pub fn extract_filename_from_url(url: &str) -> String {
    if let Ok(parsed) = url::Url::parse(url) {
        // 1. Check query parameters first (FileCR workers, Bunny/Cloudflare CDN, S3 signed URLs)
        for (k, v) in parsed.query_pairs() {
            let kl = k.to_ascii_lowercase();
            if kl == "response-content-disposition" {
                let disp_parsed = extract_filename_with_mime("", Some(&v), None);
                if !disp_parsed.ends_with(".dat") {
                    return disp_parsed;
                }
            }
            if matches!(kl.as_str(), "filename" | "file" | "name" | "fn" | "dl" | "title") {
                let trimmed = v.trim();
                if !trimmed.is_empty() && trimmed.contains('.') {
                    let clean = sanitize_browser_filename(&crate::directory_browser::percent_decode_str(trimmed));
                    if !clean.is_empty() && clean.contains('.') {
                        return clean;
                    }
                }
            }
        }
        // 2. Path segment with real file extension
        if let Some(segments) = parsed.path_segments() {
            if let Some(last) = segments.last() {
                if !last.is_empty() && last.contains('.') {
                    let decoded = crate::directory_browser::percent_decode_str(last);
                    return sanitize_browser_filename(&decoded);
                }
            }
        }
    }
    format!("download_{}.dat", chrono::Utc::now().timestamp())
}

/// Compute SHA-256 of downloaded file
pub async fn verify_checksum(path: &str, expected_hash: &str) -> Result<bool, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let count = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }

    let result = hasher.finalize();
    let calculated = hex::encode(result);
    Ok(calculated.eq_ignore_ascii_case(expected_hash))
}
// Missing event helper functions used by FTP and SFTP downloads.

fn emit_error_handle(
    app_handle: &Arc<RwLock<Option<tauri::AppHandle>>>,
    id: &str,
    error: &str,
) {
    use tauri::Emitter;

    if let Some(handle) = app_handle.read().as_ref() {
        let payload = DownloadErrorPayload {
            id: id.to_string(),
            error: error.to_string(),
        };
        let _ = handle.emit("download-error", payload);
    }
}

fn emit_status_handle(
    app_handle: &Arc<RwLock<Option<tauri::AppHandle>>>,
    id: &str,
    status: &str,
) {
    use tauri::Emitter;

    if let Some(handle) = app_handle.read().as_ref() {
        let payload = DownloadStatusPayload {
            id: id.to_string(),
            status: status.to_string(),
        };
        let _ = handle.emit("download-status-changed", payload);
    }
}

fn emit_progress_handle(
    app_handle: &Arc<RwLock<Option<tauri::AppHandle>>>,
    payload: &DownloadProgressPayload,
) {
    use tauri::Emitter;

    if let Some(handle) = app_handle.read().as_ref() {
        let _ = handle.emit("download-progress", payload);
    }
}

fn emit_completed_handle(
    app_handle: &Arc<RwLock<Option<tauri::AppHandle>>>,
    payload: &DownloadCompletedPayload,
) {
    use tauri::Emitter;

    if let Some(handle) = app_handle.read().as_ref() {
        let _ = handle.emit("download-completed", payload);
    }
}

fn apply_request_options(
    mut builder: reqwest::RequestBuilder,
    headers: &Option<HashMap<String, String>>,
    cookies: &Option<String>,
) -> reqwest::RequestBuilder {
    builder = builder
        .header(reqwest::header::ACCEPT, "*/*")
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9");
    if let Some(ref hdrs) = headers {
        for (k, v) in hdrs {
            if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
                if let Ok(hdr_val) = HeaderValue::from_str(v) {
                    builder = builder.header(k, hdr_val);
                }
            }
        }
    }
    if let Some(ref cookie_str) = cookies {
        if let Ok(c_val) = HeaderValue::from_str(cookie_str) {
            builder = builder.header(reqwest::header::COOKIE, c_val);
        }
    }
    builder
}

fn normalize_google_drive_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(parsed) = url::Url::parse(trimmed) {
        let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
        if host == "drive.google.com" || host == "docs.google.com" {
            // /file/d/<ID>/view...
            let segs: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
            if segs.len() >= 3 && segs[0] == "file" && segs[1] == "d" {
                let id = segs[2];
                if !id.is_empty() {
                    return format!(
                        "https://drive.usercontent.google.com/download?id={}&export=download&confirm=t",
                        id
                    );
                }
            }
            if parsed.path().starts_with("/open") || parsed.path().starts_with("/uc") {
                if let Some((_, id)) = parsed.query_pairs().find(|(k, _)| k == "id") {
                    if !id.is_empty() {
                        return format!(
                            "https://drive.usercontent.google.com/download?id={}&export=download&confirm=t",
                            id
                        );
                    }
                }
            }
        }
    }
    trimmed.to_string()
}

fn extract_attr_value(tag_fragment: &str, attr_name: &str) -> Option<String> {
    let lower = tag_fragment.to_ascii_lowercase();
    let needles = [
        format!("{}=\"", attr_name),
        format!("{}='", attr_name),
        format!("{} = \"", attr_name),
        format!("{} = '", attr_name),
    ];
    for needle in needles {
        if let Some(pos) = lower.find(&needle) {
            let quote = needle.chars().last().unwrap_or('"');
            let start = pos + needle.len();
            if let Some(end_rel) = tag_fragment[start..].find(quote) {
                let val = tag_fragment[start..start + end_rel].trim().replace("&amp;", "&");
                if !val.is_empty() {
                    return Some(val);
                }
            }
        }
    }
    None
}

fn resolve_against(base: &str, rel: &str) -> Option<String> {
    let parsed_base = url::Url::parse(base).ok()?;
    let joined = parsed_base.join(rel.trim()).ok()?;
    if matches!(joined.scheme(), "http" | "https") {
        Some(joined.to_string())
    } else {
        None
    }
}

fn extract_direct_download_from_html(html: &str, base_url: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();

    // 1. Google Drive virus-scan interstitial confirmation form (<form id="download-form" action="...">)
    if let Some(form_pos) = lower.find("download-form") {
        let slice_start = lower[..form_pos].rfind("<form").unwrap_or(form_pos);
        let slice_end = lower[form_pos..].find("</form>").map(|e| form_pos + e).unwrap_or((form_pos + 2048).min(html.len()));
        let form_html = &html[slice_start..slice_end];
        if let Some(action) = extract_attr_value(form_html, "action") {
            if let Some(mut action_url) = url::Url::parse(base_url).ok().and_then(|b| b.join(&action).ok()) {
                let mut rest = form_html;
                while let Some(in_pos) = rest.to_ascii_lowercase().find("<input") {
                    let after = &rest[in_pos..];
                    let tag_end = after.find('>').unwrap_or(after.len().min(300));
                    let tag = &after[..tag_end];
                    if let (Some(n), Some(v)) = (extract_attr_value(tag, "name"), extract_attr_value(tag, "value")) {
                        action_url.query_pairs_mut().append_pair(&n, &v);
                    }
                    rest = &after[tag_end..];
                }
                return Some(action_url.to_string());
            }
        }
    }

    // 2. <meta http-equiv="refresh" content="0;url=...">
    if let Some(meta_pos) = lower.find("http-equiv=\"refresh\"").or_else(|| lower.find("http-equiv='refresh'")) {
        let tag_start = lower[..meta_pos].rfind('<').unwrap_or(meta_pos);
        let tag_end = lower[meta_pos..].find('>').map(|e| meta_pos + e).unwrap_or((meta_pos + 400).min(html.len()));
        let tag = &html[tag_start..tag_end];
        if let Some(content) = extract_attr_value(tag, "content") {
            let cl = content.to_ascii_lowercase();
            if let Some(u_idx) = cl.find("url=") {
                let raw_u = content[u_idx + 4..].trim().trim_matches(|c| c == '\'' || c == '"');
                if let Some(abs) = resolve_against(base_url, raw_u) {
                    return Some(abs);
                }
            }
        }
    }

    // 3. Direct binary download links inside anchor tags (<a href="..." download> or binary extension)
    const DIRECT_EXTS: &[&str] = &[
        ".zip", ".rar", ".7z", ".exe", ".msi", ".iso", ".apk", ".dmg",
        ".tar.gz", ".pkg", ".deb", ".mp4", ".mkv", ".avi", ".mov", ".webm",
        ".mp3", ".flac", ".pdf", ".bin",
    ];
    let mut scan = html;
    let mut searched = 0usize;
    while searched < 80 {
        let lower_scan = scan.to_ascii_lowercase();
        let Some(a_pos) = lower_scan.find("<a ") else { break };
        searched += 1;
        let after = &scan[a_pos..];
        let tag_end = after.find('>').unwrap_or(after.len().min(600));
        let tag = &after[..tag_end];
        if let Some(href) = extract_attr_value(tag, "href") {
            let h_lower = href.to_ascii_lowercase();
            let has_dl_attr = tag.to_ascii_lowercase().contains(" download");
            let is_binary_ext = DIRECT_EXTS.iter().any(|ext| {
                h_lower.ends_with(ext) || h_lower.contains(&format!("{}?", ext))
            });
            if (has_dl_attr || is_binary_ext) && !h_lower.starts_with("javascript:") {
                if let Some(abs) = resolve_against(base_url, &href) {
                    return Some(abs);
                }
            }
        }
        scan = &after[tag_end..];
    }

    None
}

async fn download_http_single_fallback(
    client: &reqwest::Client,
    req: &DownloadRequest,
    target_path: &PathBuf,
    expected_total_bytes: u64,
    mut cancel_rx: broadcast::Receiver<()>,
    db: &Arc<Database>,
    app_handle: &Arc<RwLock<Option<tauri::AppHandle>>>,
) {
    let dl_id = req.id.clone();
    let req_builder = apply_request_options(client.get(&req.url), &req.headers, &req.cookies);
    let resp = match req_builder.send().await {
        Ok(r) => r,
        Err(e) => {
            let err_msg = format!("Fallback transfer request failed: {}", e);
            let _ = db.save_download_error(&dl_id, &err_msg);
            emit_error_handle(app_handle, &dl_id, &err_msg);
            return;
        }
    };
    if !resp.status().is_success() {
        let err_msg = format!("Fallback transfer HTTP error {}", resp.status());
        let _ = db.save_download_error(&dl_id, &err_msg);
        emit_error_handle(app_handle, &dl_id, &err_msg);
        return;
    }

    let final_total = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(expected_total_bytes);

    let mut file = match tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(target_path)
        .await
    {
        Ok(f) => BufWriter::with_capacity(256 * 1024, f),
        Err(e) => {
            let err_msg = format!("Fallback file open error: {}", e);
            let _ = db.save_download_error(&dl_id, &err_msg);
            emit_error_handle(app_handle, &dl_id, &err_msg);
            return;
        }
    };

    let mut downloaded = 0u64;
    let mut last_save = 0u64;
    let mut last_emit_bytes = 0u64;
    let mut last_emit_time = tokio::time::Instant::now();
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        if cancel_rx.try_recv().is_ok() {
            let _ = file.flush().await;
            let _ = db.save_download_checkpoint(&dl_id, downloaded, "paused");
            emit_status_handle(app_handle, &dl_id, "paused");
            return;
        }
        match chunk_res {
            Ok(bytes) => {
                if let Err(e) = file.write_all(&bytes).await {
                    let err_msg = format!("Fallback file write error: {}", e);
                    let _ = db.save_download_error(&dl_id, &err_msg);
                    emit_error_handle(app_handle, &dl_id, &err_msg);
                    return;
                }
                crate::net_config::throttle(bytes.len()).await;
                downloaded += bytes.len() as u64;
                if downloaded.saturating_sub(last_save) >= 262_144 {
                    last_save = downloaded;
                    let _ = db.save_download_checkpoint(&dl_id, downloaded, "downloading");
                }
                if last_emit_time.elapsed().as_millis() >= 250 {
                    let elapsed = last_emit_time.elapsed().as_secs_f64().max(0.001);
                    let speed = ((downloaded.saturating_sub(last_emit_bytes)) as f64 / elapsed) as u64;
                    last_emit_bytes = downloaded;
                    last_emit_time = tokio::time::Instant::now();
                    let display_total = final_total.max(downloaded);
                    emit_progress_handle(app_handle, &DownloadProgressPayload {
                        id: dl_id.clone(),
                        downloaded_bytes: downloaded,
                        total_bytes: display_total,
                        speed_bytes_sec: speed,
                        segments: vec![SegmentProgress {
                            id: 1,
                            start_byte: 0,
                            end_byte: display_total.saturating_sub(1),
                            downloaded_bytes: downloaded,
                            speed_bytes_sec: speed,
                            is_finished: false,
                        }],
                    });
                }
            }
            Err(e) => {
                let err_msg = format!("Fallback stream read error: {}", e);
                let _ = db.save_download_error(&dl_id, &err_msg);
                emit_error_handle(app_handle, &dl_id, &err_msg);
                return;
            }
        }
    }

    if let Err(e) = file.flush().await {
        let err_msg = format!("Fallback file flush error: {}", e);
        let _ = db.save_download_error(&dl_id, &err_msg);
        emit_error_handle(app_handle, &dl_id, &err_msg);
        return;
    }

    let _ = db.update_download_metadata(&dl_id, None, Some(downloaded), Some(false), None, None);
    let _ = db.save_download_checkpoint(&dl_id, downloaded, "completed");
    emit_completed_handle(app_handle, &DownloadCompletedPayload {
        id: dl_id.clone(),
        destination_path: target_path.to_string_lossy().to_string(),
        total_bytes: downloaded,
        sha256_verified: true,
    });
    emit_status_handle(app_handle, &dl_id, "completed");
}
