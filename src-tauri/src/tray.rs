//! System tray icon and its menu (Open, Add download, Add batch, Downloads in progress,
//! Speed Limiter, Scheduler, Start / Stop main download queue, Options, Exit).

use std::time::Duration;

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::{dialogs, host_setup, net_config};

pub const TRAY_ID: &str = "nova-tray";

/// (KiB/s, label). 0 = unlimited.
const LIMITS: [(u64, &str); 5] = [
    (0, "Unlimited"),
    (100, "100 KB/s"),
    (500, "500 KB/s"),
    (1024, "1 MB/s"),
    (5120, "5 MB/s"),
];

fn shorten(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        text.to_string()
    } else {
        let head: String = chars[..max.saturating_sub(1)].iter().collect();
        format!("{}…", head)
    }
}

pub fn build_menu(app: &AppHandle, active: &[(String, String)]) -> tauri::Result<Menu<Wry>> {
    let queue_on = net_config::queue_enabled();
    let current_limit = net_config::speed_limit_kib();

    let open = MenuItem::with_id(app, "open", "Open NOVA Download Manager", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let add = MenuItem::with_id(app, "add", "Add new download", true, None::<&str>)?;
    let batch = MenuItem::with_id(app, "batch", "Add batch download", true, None::<&str>)?;

    // Downloads in progress (disabled when nothing is running)
    let mut progress_items: Vec<MenuItem<Wry>> = Vec::new();
    for (id, name) in active {
        progress_items.push(MenuItem::with_id(app, format!("dl:{}", id), shorten(name, 50), true, None::<&str>)?);
    }
    let progress_refs: Vec<&dyn IsMenuItem<Wry>> = progress_items.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    let progress = Submenu::with_id_and_items(app, "progress", "Downloads in progress", !progress_items.is_empty(), &progress_refs)?;

    let sep2 = PredefinedMenuItem::separator(app)?;

    let mut limit_items: Vec<CheckMenuItem<Wry>> = Vec::new();
    for (kib, label) in LIMITS.iter() {
        limit_items.push(CheckMenuItem::with_id(
            app,
            format!("limit:{}", kib),
            *label,
            true,
            *kib == current_limit,
            None::<&str>,
        )?);
    }
    let limit_refs: Vec<&dyn IsMenuItem<Wry>> = limit_items.iter().map(|i| i as &dyn IsMenuItem<Wry>).collect();
    let limiter = Submenu::with_id_and_items(app, "limiter", "Speed Limiter", true, &limit_refs)?;

    let sched = MenuItem::with_id(app, "sched", "Scheduler", true, None::<&str>)?;
    let q_start = MenuItem::with_id(app, "queue_start", "Start main download queue", !queue_on, None::<&str>)?;
    let q_stop = MenuItem::with_id(app, "queue_stop", "Stop main download queue", queue_on, None::<&str>)?;
    let options = MenuItem::with_id(app, "options", "Options", true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let exit = MenuItem::with_id(app, "exit", "Exit", true, None::<&str>)?;

    Menu::with_items(
        app,
        &[&open, &sep1, &add, &batch, &progress, &sep2, &limiter, &sched, &q_start, &q_stop, &options, &sep3, &exit],
    )
}

fn active_downloads(app: &AppHandle) -> Vec<(String, String)> {
    let state = app.state::<crate::AppState>();
    state
        .db
        .get_all_downloads()
        .map(|all| {
            all.into_iter()
                .filter(|d| d.status == "downloading")
                .take(10)
                .map(|d| (d.id, d.filename))
                .collect()
        })
        .unwrap_or_default()
}

/// Rebuilds the tray menu from the current state.
pub fn rebuild(app: &AppHandle) {
    let active = active_downloads(app);
    if let Ok(menu) = build_menu(app, &active) {
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "open" => host_setup::bring_to_front(app),
        "add" | "batch" | "sched" | "options" => {
            host_setup::bring_to_front(app);
            let _ = app.emit("tray-action", serde_json::json!({ "action": id }));
        }
        "queue_start" => {
            net_config::set_queue_enabled(true);
            rebuild(app);
        }
        "queue_stop" => {
            net_config::set_queue_enabled(false);
            rebuild(app);
        }
        "exit" => app.exit(0),
        other => {
            if let Some(download_id) = other.strip_prefix("dl:") {
                let _ = dialogs::open(app, "progress", &serde_json::json!({ "id": download_id }));
            } else if let Some(kib) = other.strip_prefix("limit:").and_then(|k| k.parse::<u64>().ok()) {
                net_config::set_speed_limit_kib(kib);
                let _ = app.emit("speed-limit-changed", serde_json::json!({ "kib": kib }));
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<crate::AppState>();
                    state.torrent.apply_global().await;
                });
                rebuild(app);
            }
        }
    }
}

pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    let handle = app.handle().clone();
    let menu = build_menu(&handle, &[])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("NOVA Download Manager")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                host_setup::bring_to_front(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;

    // keep "Downloads in progress" and the check marks current
    let refresher = handle.clone();
    tauri::async_runtime::spawn(async move {
        let mut last = String::new();
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let active = active_downloads(&refresher);
            let signature = format!(
                "{}|{}|{}",
                active.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(","),
                net_config::queue_enabled(),
                net_config::speed_limit_kib()
            );
            if signature != last {
                last = signature;
                if let Ok(menu) = build_menu(&refresher, &active) {
                    if let Some(tray) = refresher.tray_by_id(TRAY_ID) {
                        let _ = tray.set_menu(Some(menu));
                    }
                }
            }
        }
    });
    Ok(())
}
