//! First-run / every-run setup that makes the browser extension work without manual steps:
//!  - copies `nova_host.exe` (the native messaging helper) to %LOCALAPPDATA%\NOVA
//!  - writes the native-messaging manifests and registers them for Chrome, Edge, Brave,
//!    Chromium, Vivaldi and Firefox (current-user registry, no admin rights needed)
//!  - copies the bundled browser extensions to %LOCALAPPDATA%\NOVA\extension\{chrome,firefox}
//!  - Windows "start with PC" (autostart) and small helpers to open folders / browser pages

use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::{AppHandle, Manager};

const HOST_NAME: &str = "com.nova.downloadmanager";
// Fixed by the "key" field in extension/chrome/manifest.json
const CHROME_EXTENSION_ID: &str = "pmkbechehklelnopohiefbcafghkjjil";
const FIREFOX_EXTENSION_ID: &str = "extension@nova-download-manager.local";

#[cfg(windows)]
pub fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
pub fn hide_window(_cmd: &mut Command) {}

pub fn nova_dir() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("NOVA")
}

/// Folders where bundled helper files may live after installation.
pub fn resource_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(res) = app.path().resource_dir() {
        roots.push(res.join("binaries"));
        roots.push(res.clone());
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.join("binaries"));
            roots.push(parent.to_path_buf());
        }
    }
    roots
}

/// Finds a bundled file by name: first in the usual folders, then by searching a few levels deep.
pub fn find_resource_file(app: &AppHandle, name: &str) -> Option<PathBuf> {
    let roots = resource_roots(app);
    for root in &roots {
        let p = root.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    for root in &roots {
        if let Some(p) = search_file(root, name, 4) {
            return Some(p);
        }
    }
    None
}

fn search_file(dir: &Path, name: &str, depth: u32) -> Option<PathBuf> {
    if depth == 0 {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if path.file_name().map(|n| n.to_string_lossy().eq_ignore_ascii_case(name)).unwrap_or(false) {
                return Some(path);
            }
        } else if path.is_dir() {
            subdirs.push(path);
        }
    }
    subdirs.into_iter().find_map(|d| search_file(&d, name, depth - 1))
}

/// Finds a bundled extension folder (the one that contains manifest.json).
fn find_extension_source(app: &AppHandle, browser: &str) -> Option<PathBuf> {
    for root in resource_roots(app) {
        for rel in [format!("extension/{}", browser), format!("ext-{}", browser)] {
            let p = root.join(&rel);
            if p.join("manifest.json").is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir(&from, &to)?;
        } else {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn reg_set_default(key: &str, value: &str) {
    let mut cmd = Command::new("reg");
    cmd.args(["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
    hide_window(&mut cmd);
    let _ = cmd.output();
}

fn write_manifest_if_parent_exists(dir: &Path, filename: &str, json_str: &str) {
    // Only create NativeMessagingHosts inside browsers whose config dir already exists, or Opera/Zen
    if let Some(browser_root) = dir.parent() {
        if browser_root.is_dir() {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(dir.join(filename), json_str);
        }
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

/// Writes an uncompressed (STORE) ZIP/XPI archive from all files inside `src_dir`.
fn write_stored_zip(src_dir: &Path, out_file: &Path) -> std::io::Result<()> {
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    fn collect(root: &Path, dir: &Path, out: &mut Vec<(String, Vec<u8>)>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let p = entry.path();
            if p.is_dir() {
                collect(root, &p, out)?;
            } else if p.is_file() {
                let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
                out.push((rel, std::fs::read(&p)?));
            }
        }
        Ok(())
    }
    collect(src_dir, src_dir, &mut files)?;

    let mut archive: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    for (name, data) in &files {
        let name_bytes = name.as_bytes();
        let crc = crc32(data);
        let len = data.len() as u32;
        let offset = archive.len() as u32;

        // Local file header
        archive.extend_from_slice(&0x04034B50u32.to_le_bytes());
        archive.extend_from_slice(&20u16.to_le_bytes()); // version needed
        archive.extend_from_slice(&0u16.to_le_bytes());  // flags
        archive.extend_from_slice(&0u16.to_le_bytes());  // compression = STORE
        archive.extend_from_slice(&0u16.to_le_bytes());  // time
        archive.extend_from_slice(&0x5421u16.to_le_bytes()); // date
        archive.extend_from_slice(&crc.to_le_bytes());
        archive.extend_from_slice(&len.to_le_bytes());
        archive.extend_from_slice(&len.to_le_bytes());
        archive.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        // Central directory header
        central.extend_from_slice(&0x02014B50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0x5421u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&len.to_le_bytes());
        central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_offset = archive.len() as u32;
    let cd_size = central.len() as u32;
    let count = files.len() as u16;
    archive.extend_from_slice(&central);

    // End of central directory record
    archive.extend_from_slice(&0x06054B50u32.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    std::fs::write(out_file, archive)
}

fn reg_query_app_path(exe_name: &str) -> Option<PathBuf> {
    for hive in ["HKCU", "HKLM"] {
        let key = format!(r"{}\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{}", hive, exe_name);
        let mut cmd = Command::new("reg");
        cmd.args(["query", &key, "/ve"]);
        hide_window(&mut cmd);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    if let Some(idx) = line.find("REG_SZ") {
                        let candidate = line[idx + 6..].trim().trim_matches('"');
                        let p = PathBuf::from(candidate);
                        if p.is_file() {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

fn find_browser_executable(browser: &str) -> Option<PathBuf> {
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".to_string());
    let pf86 = std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".to_string());
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();

    let (candidates, app_exe): (Vec<PathBuf>, &str) = match browser {
        "chrome" => (vec![
            PathBuf::from(&pf).join(r"Google\Chrome\Application\chrome.exe"),
            PathBuf::from(&pf86).join(r"Google\Chrome\Application\chrome.exe"),
            PathBuf::from(&local).join(r"Google\Chrome\Application\chrome.exe"),
        ], "chrome.exe"),
        "edge" => (vec![
            PathBuf::from(&pf86).join(r"Microsoft\Edge\Application\msedge.exe"),
            PathBuf::from(&pf).join(r"Microsoft\Edge\Application\msedge.exe"),
        ], "msedge.exe"),
        "brave" => (vec![
            PathBuf::from(&pf).join(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
            PathBuf::from(&pf86).join(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
            PathBuf::from(&local).join(r"BraveSoftware\Brave-Browser\Application\brave.exe"),
        ], "brave.exe"),
        "opera" => (vec![
            PathBuf::from(&local).join(r"Programs\Opera\opera.exe"),
            PathBuf::from(&pf).join(r"Opera\opera.exe"),
        ], "opera.exe"),
        "opera_gx" => (vec![
            PathBuf::from(&local).join(r"Programs\Opera GX\opera.exe"),
            PathBuf::from(&local).join(r"Programs\Opera GX\launcher.exe"),
        ], "opera.exe"),
        "vivaldi" => (vec![
            PathBuf::from(&local).join(r"Vivaldi\Application\vivaldi.exe"),
            PathBuf::from(&pf).join(r"Vivaldi\Application\vivaldi.exe"),
        ], "vivaldi.exe"),
        "chromium" => (vec![
            PathBuf::from(&local).join(r"Chromium\Application\chrome.exe"),
            PathBuf::from(&pf).join(r"Chromium\Application\chrome.exe"),
        ], "chrome.exe"),
        "firefox" => (vec![
            PathBuf::from(&pf).join(r"Mozilla Firefox\firefox.exe"),
            PathBuf::from(&pf86).join(r"Mozilla Firefox\firefox.exe"),
        ], "firefox.exe"),
        "zen" => (vec![
            PathBuf::from(&pf).join(r"Zen Browser\zen.exe"),
            PathBuf::from(&local).join(r"Programs\Zen Browser\zen.exe"),
        ], "zen.exe"),
        "librewolf" => (vec![
            PathBuf::from(&pf).join(r"LibreWolf\librewolf.exe"),
            PathBuf::from(&pf86).join(r"LibreWolf\librewolf.exe"),
        ], "librewolf.exe"),
        "floorp" => (vec![
            PathBuf::from(&pf).join(r"Ablaze Floorp\floorp.exe"),
        ], "floorp.exe"),
        "waterfox" => (vec![
            PathBuf::from(&pf).join(r"Waterfox\waterfox.exe"),
        ], "waterfox.exe"),
        _ => (Vec::new(), ""),
    };
    candidates.into_iter().find(|p| p.is_file()).or_else(|| {
        if app_exe.is_empty() { None } else { reg_query_app_path(app_exe) }
    })
}

pub fn detect_installed_browsers() -> Vec<String> {
    [
        "chrome", "edge", "brave", "opera", "opera_gx", "vivaldi", "chromium",
        "firefox", "zen", "librewolf", "floorp", "waterfox",
    ]
    .iter()
    .filter(|b| find_browser_executable(b).is_some())
    .map(|b| (*b).to_string())
    .collect()
}

/// Installs everything the browser extension needs. Safe to run on every start.
pub fn ensure_native_host(app: &AppHandle) -> Result<(), String> {
    let base = nova_dir();
    std::fs::create_dir_all(&base).map_err(|e| format!("Cannot create {}: {}", base.display(), e))?;

    // 1. Native helper
    let host_dst = base.join("nova_host.exe");
    if let Some(src) = find_resource_file(app, "nova_host.exe") {
        // Ignore copy errors (the file can be locked while a browser is using it)
        let _ = std::fs::copy(&src, &host_dst);
    }
    if !host_dst.is_file() {
        return Err("nova_host.exe was not found in the installation".to_string());
    }

    // 2. Extensions -> stable folders + .xpi / .zip packages
    for browser in ["chrome", "firefox"] {
        if let Some(src) = find_extension_source(app, browser) {
            let _ = copy_dir(&src, &base.join("extension").join(browser));
        }
    }
    let chrome_ext_dir = base.join("extension").join("chrome");
    let firefox_ext_dir = base.join("extension").join("firefox");
    if chrome_ext_dir.join("manifest.json").is_file() {
        let _ = write_stored_zip(&chrome_ext_dir, &base.join("extension").join("nova-chromium.zip"));
    }
    if firefox_ext_dir.join("manifest.json").is_file() {
        let _ = write_stored_zip(&firefox_ext_dir, &base.join("extension").join("nova-firefox.xpi"));
    }

    // 3. Manifests
    let host_path = host_dst.to_string_lossy().to_string();
    let chrome_manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "NOVA Download Manager Native Messaging Host",
        "path": host_path,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{}/", CHROME_EXTENSION_ID)]
    });
    let firefox_manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "NOVA Download Manager Native Messaging Host",
        "path": host_path,
        "type": "stdio",
        "allowed_extensions": [FIREFOX_EXTENSION_ID]
    });
    let chrome_json = serde_json::to_string_pretty(&chrome_manifest).unwrap_or_default();
    let firefox_json = serde_json::to_string_pretty(&firefox_manifest).unwrap_or_default();
    let chrome_manifest_path = base.join("com.nova.downloadmanager.json");
    let firefox_manifest_path = base.join("com.nova.downloadmanager.firefox.json");
    std::fs::write(&chrome_manifest_path, &chrome_json).map_err(|e| e.to_string())?;
    std::fs::write(&firefox_manifest_path, &firefox_json).map_err(|e| e.to_string())?;

    // 4. Registry registration across Chromium & Firefox browser families (current user, zero admin needed)
    let chrome_path = chrome_manifest_path.to_string_lossy().to_string();
    let firefox_path = firefox_manifest_path.to_string_lossy().to_string();
    for vendor in [
        r"HKCU\Software\Google\Chrome\NativeMessagingHosts",
        r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts",
        r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
        r"HKCU\Software\Chromium\NativeMessagingHosts",
        r"HKCU\Software\Vivaldi\NativeMessagingHosts",
    ] {
        reg_set_default(&format!(r"{}\{}", vendor, HOST_NAME), &chrome_path);
    }
    for vendor in [
        r"HKCU\Software\Mozilla\NativeMessagingHosts",
        r"HKCU\Software\LibreWolf\NativeMessagingHosts",
        r"HKCU\Software\Waterfox\NativeMessagingHosts",
    ] {
        reg_set_default(&format!(r"{}\{}", vendor, HOST_NAME), &firefox_path);
    }

    // Opera, Opera GX, Zen Browser, LibreWolf, Floorp & Waterfox %APPDATA% NativeMessagingHosts drops
    if let Ok(appdata) = std::env::var("APPDATA") {
        let app_p = PathBuf::from(appdata);
        for rel in [
            r"Opera Software\Opera Stable\NativeMessagingHosts",
            r"Opera Software\Opera GX Stable\NativeMessagingHosts",
        ] {
            write_manifest_if_parent_exists(&app_p.join(rel), "com.nova.downloadmanager.json", &chrome_json);
        }
        for rel in [
            r"zen\NativeMessagingHosts",
            r"librewolf\NativeMessagingHosts",
            r"Floorp\NativeMessagingHosts",
            r"Waterfox\NativeMessagingHosts",
        ] {
            write_manifest_if_parent_exists(&app_p.join(rel), "com.nova.downloadmanager.json", &firefox_json);
        }
    }

    register_link_handlers();
    Ok(())
}

#[derive(serde::Serialize)]
pub struct ExtensionInfo {
    pub chrome_dir: String,
    pub firefox_dir: String,
    pub firefox_xpi: String,
    pub chrome_ready: bool,
    pub firefox_ready: bool,
    pub host_ready: bool,
    pub installed_browsers: Vec<String>,
}

#[tauri::command]
pub fn get_extension_info(app: AppHandle) -> ExtensionInfo {
    // Make sure everything is in place before reporting
    let _ = ensure_native_host(&app);
    let base = nova_dir();
    let chrome = base.join("extension").join("chrome");
    let firefox = base.join("extension").join("firefox");
    let xpi = base.join("extension").join("nova-firefox.xpi");
    ExtensionInfo {
        chrome_dir: chrome.to_string_lossy().to_string(),
        firefox_dir: firefox.to_string_lossy().to_string(),
        firefox_xpi: xpi.to_string_lossy().to_string(),
        chrome_ready: chrome.join("manifest.json").is_file(),
        firefox_ready: firefox.join("manifest.json").is_file(),
        host_ready: base.join("nova_host.exe").is_file(),
        installed_browsers: detect_installed_browsers(),
    }
}

#[tauri::command]
pub fn open_folder(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("Folder does not exist yet".to_string());
    }
    Command::new("explorer").arg(&p).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Opens the extensions page of a browser (supports Chrome, Edge, Brave, Opera, Opera GX, Vivaldi, Chromium, Firefox, Zen, LibreWolf, Floorp, Waterfox).
#[tauri::command]
pub fn open_browser_extensions(browser: String) -> Result<(), String> {
    let url = match browser.as_str() {
        "edge" => "edge://extensions",
        "brave" => "brave://extensions",
        "opera" | "opera_gx" => "opera://extensions",
        "vivaldi" => "vivaldi://extensions",
        "firefox" | "zen" | "librewolf" | "floorp" | "waterfox" => "about:debugging#/runtime/this-firefox",
        _ => "chrome://extensions",
    };
    if let Some(exe) = find_browser_executable(&browser) {
        Command::new(exe).arg(url).spawn().map_err(|e| e.to_string())?;
        return Ok(());
    }
    let fallback_exe = match browser.as_str() {
        "edge" => "msedge",
        "brave" => "brave",
        "opera" | "opera_gx" => "opera",
        "vivaldi" => "vivaldi",
        "firefox" | "zen" | "librewolf" | "floorp" | "waterfox" => "firefox",
        _ => "chrome",
    };
    let mut cmd = Command::new("cmd");
    cmd.args(["/C", "start", "", fallback_exe, url]);
    hide_window(&mut cmd);
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Launches the browser with the NOVA extension pre-loaded (--load-extension for Chromium or opening nova-firefox.xpi for Gecko).
#[tauri::command]
pub fn launch_browser_with_extension(app: AppHandle, browser: String) -> Result<(), String> {
    let _ = ensure_native_host(&app);
    let base = nova_dir().join("extension");
    let exe = find_browser_executable(&browser)
        .ok_or_else(|| format!("Browser '{}' was not found on this PC", browser))?;

    match browser.as_str() {
        "firefox" | "zen" | "librewolf" | "floorp" | "waterfox" => {
            let xpi = base.join("nova-firefox.xpi");
            if xpi.is_file() {
                Command::new(exe).arg(xpi).spawn().map_err(|e| e.to_string())?;
            } else {
                Command::new(exe).arg("about:debugging#/runtime/this-firefox").spawn().map_err(|e| e.to_string())?;
            }
        }
        _ => {
            let chrome_dir = base.join("chrome");
            if !chrome_dir.join("manifest.json").is_file() {
                return Err("NOVA Chrome extension folder was not found".to_string());
            }
            let arg = format!("--load-extension={}", chrome_dir.display());
            Command::new(exe).arg(arg).spawn().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Enables / disables "start NOVA when Windows starts" (current user Run key).
#[tauri::command]
pub fn set_autostart(enabled: bool) -> Result<(), String> {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let mut cmd = Command::new("reg");
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let value = format!("\"{}\" --minimized", exe.display());
        cmd.args(["add", key, "/v", "NOVA", "/t", "REG_SZ", "/d", value.as_str(), "/f"]);
    } else {
        cmd.args(["delete", key, "/v", "NOVA", "/f"]);
    }
    hide_window(&mut cmd);
    cmd.output().map_err(|e| e.to_string())?;
    Ok(())
}

/// Brings the main window to the front (used when the browser sends a download).
pub fn bring_to_front(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn reg_set_value(key: &str, name: &str, value: &str) {
    let mut cmd = Command::new("reg");
    cmd.args(["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]);
    hide_window(&mut cmd);
    let _ = cmd.output();
}

/// Lets Windows offer NOVA for magnet: links and .torrent files ("Open with" / default apps).
fn register_link_handlers() {
    let exe = match std::env::current_exe() {
        Ok(e) => e.to_string_lossy().to_string(),
        Err(_) => return,
    };
    let open_cmd = format!("\"{}\" \"%1\"", exe);

    let magnet = r"HKCU\Software\Classes\magnet";
    reg_set_default(magnet, "URL:Magnet Link");
    reg_set_value(magnet, "URL Protocol", "");
    reg_set_default(&format!(r"{}\shell\open\command", magnet), &open_cmd);

    let prog = r"HKCU\Software\Classes\NOVA.Torrent";
    reg_set_default(prog, "BitTorrent file");
    reg_set_default(&format!(r"{}\shell\open\command", prog), &open_cmd);
    reg_set_value(r"HKCU\Software\Classes\.torrent\OpenWithProgids", "NOVA.Torrent", "");
}

/// Sends a magnet link / .torrent path to an already running NOVA. Returns true when it was taken.
pub fn forward_link_to_running_instance(link: &str) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let try_forward = || -> Option<bool> {
        let content = std::fs::read_to_string(nova_dir().join("session.auth")).ok()?;
        let v: serde_json::Value = serde_json::from_str(&content).ok()?;
        let port = v.get("port")?.as_u64()? as u16;
        let token = v.get("token")?.as_str()?.to_string();
        let body = serde_json::json!({ "url": link }).to_string();
        let mut stream =
            TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(800)).ok()?;
        stream.set_read_timeout(Some(Duration::from_millis(1500))).ok()?;
        let req = format!(
            "POST /api/open_link HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            token,
            body.len(),
            body
        );
        stream.write_all(req.as_bytes()).ok()?;
        let mut resp = String::new();
        let _ = stream.read_to_string(&mut resp);
        Some(resp.contains(" 200 "))
    };
    try_forward().unwrap_or(false)
}

/// Opens a finished file with its default program.
#[tauri::command]
pub fn open_file(path: String) -> Result<(), String> {
    if !PathBuf::from(&path).exists() {
        return Err("The file does not exist".to_string());
    }
    let mut cmd = Command::new("cmd");
    cmd.args(["/C", "start", "", path.as_str()]);
    hide_window(&mut cmd);
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Shows a file selected inside its folder in Windows Explorer.
#[tauri::command]
pub fn reveal_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.is_dir() {
        return Command::new("explorer").arg(&p).spawn().map(|_| ()).map_err(|e| e.to_string());
    }
    if !p.exists() {
        // fall back to the folder
        if let Some(parent) = p.parent() {
            return Command::new("explorer").arg(parent).spawn().map(|_| ()).map_err(|e| e.to_string());
        }
        return Err("The file does not exist".to_string());
    }
    Command::new("explorer")
        .args(["/select,", path.as_str()])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}
