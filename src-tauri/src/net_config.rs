//! Network settings shared by every downloader: proxy and the number of parallel downloads.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use std::sync::Mutex;

use serde::Deserialize;

static PROXY: Mutex<Option<String>> = Mutex::new(None);
/// Overall speed limit for downloads in bytes per second (0 = unlimited)
static SPEED_LIMIT_BPS: AtomicU64 = AtomicU64::new(0);
/// When false the main queue does not start new downloads (tray: Stop main download queue)
static QUEUE_ENABLED: AtomicBool = AtomicBool::new(true);
/// Time at which the shared limiter lets the next chunk through
static NEXT_SLOT: Mutex<Option<Instant>> = Mutex::new(None);
static MAX_CONCURRENT: AtomicUsize = AtomicUsize::new(3);
/// Seeding stops at this share ratio x100 (0 = do not seed after the download)
static SEED_RATIO_X100: AtomicU32 = AtomicU32::new(0);
/// Overall torrent speed limits in KiB/s (0 = unlimited)
static TORRENT_DOWN_KIB: AtomicU32 = AtomicU32::new(0);
static TORRENT_UP_KIB: AtomicU32 = AtomicU32::new(0);

#[derive(Debug, Clone, Deserialize)]
pub struct ProxyConfig {
    /// none | http | socks5
    pub mode: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

/// The proxy every downloader should use right now (None = connect directly).
pub fn current_proxy() -> Option<String> {
    PROXY.lock().ok().and_then(|g| g.clone())
}

pub fn max_concurrent() -> usize {
    MAX_CONCURRENT.load(Ordering::Relaxed).max(1)
}

fn build_proxy_url(cfg: &ProxyConfig) -> Option<String> {
    let scheme = match cfg.mode.as_str() {
        "http" => "http",
        "socks5" => "socks5h",
        _ => return None,
    };
    let host = cfg.host.trim();
    if host.is_empty() || cfg.port == 0 {
        return None;
    }
    let mut url = url::Url::parse(&format!("{}://{}:{}", scheme, host, cfg.port)).ok()?;
    if !cfg.username.is_empty() {
        let _ = url.set_username(&cfg.username);
        let _ = url.set_password(if cfg.password.is_empty() { None } else { Some(cfg.password.as_str()) });
    }
    Some(url.to_string())
}

#[tauri::command]
pub fn set_network_config(config: ProxyConfig) -> Result<(), String> {
    let built = build_proxy_url(&config);
    if let Ok(mut guard) = PROXY.lock() {
        *guard = built;
    }
    Ok(())
}

#[tauri::command]
pub fn set_max_concurrent(value: usize) {
    MAX_CONCURRENT.store(value.clamp(1, 20), Ordering::Relaxed);
}

pub fn seed_ratio_x100() -> u32 {
    SEED_RATIO_X100.load(Ordering::Relaxed)
}

pub fn torrent_limits_kib() -> (u32, u32) {
    (TORRENT_DOWN_KIB.load(Ordering::Relaxed), TORRENT_UP_KIB.load(Ordering::Relaxed))
}

pub fn store_torrent_settings(seed_ratio: f64, down_kib: u32, up_kib: u32) {
    SEED_RATIO_X100.store((seed_ratio.max(0.0) * 100.0).round().min(100000.0) as u32, Ordering::Relaxed);
    TORRENT_DOWN_KIB.store(down_kib, Ordering::Relaxed);
    TORRENT_UP_KIB.store(up_kib, Ordering::Relaxed);
}

pub fn speed_limit_bps() -> u64 {
    SPEED_LIMIT_BPS.load(Ordering::Relaxed)
}

pub fn speed_limit_kib() -> u64 {
    speed_limit_bps() / 1024
}

pub fn set_speed_limit_kib(kib: u64) {
    SPEED_LIMIT_BPS.store(kib.saturating_mul(1024), Ordering::Relaxed);
    if let Ok(mut g) = NEXT_SLOT.lock() {
        *g = None;
    }
}

pub fn queue_enabled() -> bool {
    QUEUE_ENABLED.load(Ordering::Relaxed)
}

pub fn set_queue_enabled(on: bool) {
    QUEUE_ENABLED.store(on, Ordering::Relaxed);
}

/// Shared limiter: every download calls this after reading a chunk, so the TOTAL speed of all
/// downloads stays under the chosen limit.
pub async fn throttle(bytes: usize) {
    let limit = speed_limit_bps();
    if limit == 0 || bytes == 0 {
        return;
    }
    let wait = {
        let mut guard = match NEXT_SLOT.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let now = Instant::now();
        let start = match *guard {
            Some(t) if t > now => t,
            _ => now,
        };
        *guard = Some(start + Duration::from_secs_f64(bytes as f64 / limit as f64));
        start.saturating_duration_since(now)
    };
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// Download limit for torrents: the stricter of the torrent limit and the overall limit (KiB/s, 0 = none)
pub fn effective_torrent_down_kib() -> u32 {
    let (torrent, _) = torrent_limits_kib();
    let overall = speed_limit_kib() as u32;
    match (torrent, overall) {
        (0, o) => o,
        (t, 0) => t,
        (t, o) => t.min(o),
    }
}

#[tauri::command]
pub async fn set_speed_limit(kib: u64, state: tauri::State<'_, crate::AppState>) -> Result<(), String> {
    set_speed_limit_kib(kib);
    state.torrent.apply_global().await;
    Ok(())
}

#[tauri::command]
pub fn set_queue_running(enabled: bool) {
    set_queue_enabled(enabled);
}

#[derive(serde::Serialize)]
pub struct PingResult {
    pub ms: f64,
    pub samples: usize,
    pub host: String,
}

/// Round-trip time to the server of a download link (time to open a connection), in milliseconds.
#[tauri::command]
pub async fn measure_ping(url: String) -> Result<PingResult, String> {
    let parsed = url::Url::parse(url.trim()).map_err(|_| "Not a valid link".to_string())?;
    let host = parsed.host_str().ok_or_else(|| "The link has no server name".to_string())?.to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    let mut times: Vec<f64> = Vec::new();
    for _ in 0..4 {
        let t0 = Instant::now();
        let attempt = tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpStream::connect((host.as_str(), port)),
        )
        .await;
        if let Ok(Ok(_)) = attempt {
            times.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    if times.is_empty() {
        return Err("The server did not answer".to_string());
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Ok(PingResult { ms: times[times.len() / 2], samples: times.len(), host })
}
