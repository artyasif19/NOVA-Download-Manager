//! Small stand-alone pop-up windows (like IDM's "Download File Info" and progress windows).
//! Includes strict rate limiting, duplicate-URL coalescing, and an open-window cap so
//! a browser startup or page burst can never flood the system with WebView2 processes.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

static COUNTER: AtomicU64 = AtomicU64::new(1);

const MAX_OPEN_CONFIRM_WINDOWS: usize = 3;
const URL_COOLDOWN: Duration = Duration::from_secs(10);
const BURST_WINDOW: Duration = Duration::from_secs(3);
const MAX_CONFIRM_PER_BURST: usize = 3;

struct ConfirmGuard {
    recent_urls: HashMap<String, Instant>,
    recent_opens: VecDeque<Instant>,
}

fn confirm_guard() -> &'static Mutex<ConfirmGuard> {
    static GUARD: OnceLock<Mutex<ConfirmGuard>> = OnceLock::new();
    GUARD.get_or_init(|| {
        Mutex::new(ConfirmGuard {
            recent_urls: HashMap::new(),
            recent_opens: VecDeque::new(),
        })
    })
}

fn focus_existing_confirm(app: &AppHandle) {
    for (label, win) in app.webview_windows() {
        if label.starts_with("confirm-") {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
            break;
        }
    }
}

/// Opens a pop-up. `kind` is "confirm" or "progress"; `data` is handed to the page as JSON.
pub fn open(app: &AppHandle, kind: &str, data: &serde_json::Value) -> Result<(), String> {
    if kind == "confirm" {
        let open_confirms = app
            .webview_windows()
            .keys()
            .filter(|k| k.starts_with("confirm-"))
            .count();
        if open_confirms >= MAX_OPEN_CONFIRM_WINDOWS {
            focus_existing_confirm(app);
            return Ok(());
        }

        let url_key = data
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let now = Instant::now();
        if let Ok(mut guard) = confirm_guard().lock() {
            guard.recent_urls.retain(|_, ts| now.duration_since(*ts) < URL_COOLDOWN);
            while let Some(front) = guard.recent_opens.front() {
                if now.duration_since(*front) > BURST_WINDOW {
                    guard.recent_opens.pop_front();
                } else {
                    break;
                }
            }
            if !url_key.is_empty() && guard.recent_urls.contains_key(&url_key) {
                drop(guard);
                focus_existing_confirm(app);
                return Ok(());
            }
            if guard.recent_opens.len() >= MAX_CONFIRM_PER_BURST {
                drop(guard);
                focus_existing_confirm(app);
                return Ok(());
            }
            if !url_key.is_empty() {
                guard.recent_urls.insert(url_key, now);
            }
            guard.recent_opens.push_back(now);
        }
    }

    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let label = format!("{}-{}", kind, n);
    let encoded: String = url::form_urlencoded::byte_serialize(data.to_string().as_bytes()).collect();
    let path = format!("index.html?w={}&d={}", kind, encoded);

    let (width, height, title, on_top) = match kind {
        "confirm" => (620.0, 360.0, "NOVA - Download File Info", true),
        "progress" => (580.0, 500.0, "NOVA - Download", true),
        _ => (520.0, 320.0, "NOVA", false),
    };

    WebviewWindowBuilder::new(app, label, WebviewUrl::App(path.into()))
        .title(title)
        .inner_size(width, height)
        .min_inner_size(width, 260.0)
        .resizable(true)
        .maximizable(false)
        .always_on_top(on_top)
        .focused(true)
        .center()
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn open_dialog(app: AppHandle, kind: String, data: serde_json::Value) -> Result<(), String> {
    open(&app, &kind, &data)
}
