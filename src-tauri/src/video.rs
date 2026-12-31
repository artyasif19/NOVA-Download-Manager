//! Video-site downloads (YouTube, Vimeo, X/Twitter, TikTok, Instagram, ... ) powered by the
//! bundled `yt-dlp` and `ffmpeg` tools. Progress, speed and ETA are streamed to the UI through
//! the same `download-*` events the normal download engine uses.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::oneshot;

use crate::db::{Database, DownloadRecord};

#[derive(Debug, Clone, Deserialize)]
pub struct VideoRequest {
    pub id: String,
    pub url: String,
    pub directory: String,
    /// best | 1080 | 720 | 480 | audio | fmt:<id>
    #[serde(default)]
    pub quality: Option<String>,
    /// Optional browser name for yt-dlp --cookies-from-browser (e.g. "firefox", "edge", "chrome", "brave")
    #[serde(default, alias = "cookiesBrowser")]
    pub cookies_browser: Option<String>,
    /// Optional raw Cookie header for authenticated sites (Instagram, Threads, X.com, Facebook, etc.)
    #[serde(default)]
    pub cookies: Option<String>,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub referer: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
struct VideoProgressPayload {
    id: String,
    downloaded_bytes: u64,
    total_bytes: u64,
    speed_bytes_sec: u64,
    eta_seconds: u64,
    filename: Option<String>,
    segments: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
struct VideoCompletedPayload {
    id: String,
    destination_path: String,
    file_path: String,
    filename: String,
    total_bytes: u64,
    sha256_verified: bool,
}

#[derive(Debug, Clone, Serialize)]
struct VideoErrorPayload {
    id: String,
    error: String,
}

#[derive(Debug, Clone, Serialize)]
struct VideoStatusPayload {
    id: String,
    status: String,
}

pub struct VideoManager {
    db: Arc<Database>,
    app: Arc<Mutex<Option<AppHandle>>>,
    /// Running yt-dlp jobs. Sending "paused" or "cancelled" stops the process.
    jobs: Arc<Mutex<HashMap<String, oneshot::Sender<&'static str>>>>,
}

impl VideoManager {
    pub fn new(db: Arc<Database>) -> Self {
        Self {
            db,
            app: Arc::new(Mutex::new(None)),
            jobs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn app_handle(&self) -> Option<AppHandle> {
        self.app.lock().unwrap().clone()
    }

    pub fn set_app_handle(&self, handle: AppHandle) {
        *self.app.lock().unwrap() = Some(handle);
    }

    /// Start a video-page download requested by the browser extension (no UI involved).
    pub fn start_headless(&self, url: &str, quality: &str) -> Result<String, String> {
        let app = self
            .app
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "NOVA is still starting, please try again in a moment".to_string())?;
        let q = match quality {
            "1080" | "720" | "480" | "audio" => quality,
            q if q.starts_with("fmt:") => quality,
            _ => "best",
        };
        let id = format!("dl-vid-{}", chrono::Utc::now().timestamp_millis());
        self.start(
            app,
            VideoRequest {
                id,
                url: url.to_string(),
                directory: String::new(),
                quality: Some(q.to_string()),
                cookies_browser: None,
                cookies: None,
                headers: None,
                referer: None,
                title: None,
            },
        )
    }

    /// True when the download with this id was created by the video downloader.
    pub fn is_video(&self, id: &str) -> bool {
        matches!(self.db.get_download(id), Ok(Some(rec)) if rec.protocol == "video")
    }

    pub fn start(&self, app: AppHandle, req: VideoRequest) -> Result<String, String> {
        let url = req.url.trim().to_string();
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err("Please enter a full link starting with http:// or https://".to_string());
        }
        let quality = req.quality.clone().unwrap_or_else(|| "best".to_string());
        let cookies_browser = req.cookies_browser.as_deref().map(str::trim).filter(|s| !s.is_empty() && *s != "none").map(String::from);
        let cookies = req.cookies.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
        let custom_title = req.title.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
        let mut req_headers = req.headers.clone().unwrap_or_default();
        if let Some(ref rf) = req.referer {
            if !rf.trim().is_empty() && !req_headers.keys().any(|k| k.eq_ignore_ascii_case("referer")) {
                req_headers.insert("Referer".to_string(), rf.trim().to_string());
            }
        }
        let directory = if req.directory.trim().is_empty() {
            default_directory()
        } else {
            req.directory.trim().to_string()
        };

        let rec = DownloadRecord {
            id: req.id.clone(),
            url: url.clone(),
            filename: custom_title.clone().unwrap_or_else(|| "Fetching video info...".to_string()),
            directory: directory.clone(),
            total_bytes: 0,
            downloaded_bytes: 0,
            status: "downloading".to_string(),
            category: "video_audio".to_string(),
            protocol: "video".to_string(),
            supports_range: true,
            etag: None,
            // The chosen quality is stored here so Resume can restart with the same choice.
            mime_type: Some(quality.clone()),
            date_added: chrono::Utc::now().timestamp_millis(),
            date_finished: None,
            sha256_expected: None,
            sha256_calculated: None,
            segments_count: 1,
            priority: "normal".to_string(),
            error_message: None,
        };
        self.db.insert_download(&rec).map_err(|e| e.to_string())?;
        if cookies_browser.is_some() || cookies.is_some() || !req_headers.is_empty() || custom_title.is_some() {
            let mut stored_hdrs = req_headers.clone();
            if let Some(ref b) = cookies_browser {
                stored_hdrs.insert("__cookies_browser".to_string(), b.clone());
            }
            if let Some(ref t) = custom_title {
                stored_hdrs.insert("__custom_title".to_string(), t.clone());
            }
            let _ = self.db.save_secure_credentials(
                &req.id,
                None,
                None,
                if stored_hdrs.is_empty() { None } else { Some(&stored_hdrs) },
                cookies.as_deref(),
            );
        }
        self.spawn_job(app, req.id.clone(), url, directory, quality, cookies_browser, cookies, req_headers, custom_title);
        Ok(req.id)
    }

    pub fn resume(&self, app: AppHandle, id: &str) -> Result<(), String> {
        if self.jobs.lock().unwrap().contains_key(id) {
            return Ok(());
        }
        let rec = self
            .db
            .get_download(id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Download not found".to_string())?;
        let quality = rec.mime_type.clone().unwrap_or_else(|| "best".to_string());
        let (cookies_browser, cookies, mut hdrs, custom_title) = match self.db.get_secure_credentials(id) {
            Ok(Some(c)) => {
                let mut map = c.headers.unwrap_or_default();
                let b = map.remove("__cookies_browser");
                let t = map.remove("__custom_title");
                (b, c.cookies, map, t)
            }
            _ => (None, None, HashMap::new(), None),
        };
        hdrs.retain(|k, _| !k.starts_with("__"));
        let _ = self.db.update_download_status(id, "downloading");
        emit_status(&app, id, "downloading");
        self.spawn_job(app, id.to_string(), rec.url, rec.directory, quality, cookies_browser, cookies, hdrs, custom_title);
        Ok(())
    }

    pub fn pause(&self, id: &str) {
        self.stop(id, "paused");
    }

    pub fn cancel(&self, id: &str) {
        self.stop(id, "cancelled");
    }

    fn stop(&self, id: &str, reason: &'static str) {
        if let Some(tx) = self.jobs.lock().unwrap().remove(id) {
            let _ = tx.send(reason);
        }
    }

    fn spawn_job(
        &self,
        app: AppHandle,
        id: String,
        url: String,
        directory: String,
        quality: String,
        cookies_browser: Option<String>,
        cookies: Option<String>,
        headers: HashMap<String, String>,
        custom_title: Option<String>,
    ) {
        let (kill_tx, kill_rx) = oneshot::channel::<&'static str>();
        self.jobs.lock().unwrap().insert(id.clone(), kill_tx);

        let db = self.db.clone();
        let jobs = self.jobs.clone();
        tauri::async_runtime::spawn(async move {
            run_job(app, db, id.clone(), url, directory, quality, cookies_browser, cookies, headers, custom_title, kill_rx).await;
            jobs.lock().unwrap().remove(&id);
        });
    }
}

/// True for pages of well-known video & social sites supported by yt-dlp (1,800+ extractors).
pub fn is_video_page_url(url: &str) -> bool {
    let rest = match url.split_once("://") {
        Some((_, r)) => r,
        None => return false,
    };
    let host_port = rest.split(|c| c == '/' || c == '?' || c == '#').next().unwrap_or("");
    let host_port = host_port.rsplit('@').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").to_lowercase();
    const SITES: [&str; 60] = [
        "youtube.com", "youtu.be", "youtube-nocookie.com", "music.youtube.com",
        "vimeo.com", "player.vimeo.com", "dailymotion.com", "dai.ly",
        "twitch.tv", "clips.twitch.tv", "tiktok.com", "vm.tiktok.com",
        "instagram.com", "instagr.am", "threads.net", "threads.com",
        "facebook.com", "fb.watch", "fb.com", "m.facebook.com",
        "twitter.com", "x.com", "mobile.twitter.com", "t.co",
        "reddit.com", "v.redd.it", "redd.it", "soundcloud.com", "on.soundcloud.com",
        "bilibili.com", "b23.tv", "rumble.com", "kick.com",
        "pinterest.com", "pin.it", "streamable.com", "vk.com", "vkvideo.ru",
        "ok.ru", "rutube.ru", "linkedin.com", "tumblr.com", "bsky.app",
        "snapchat.com", "odysee.com", "bitchute.com", "nicovideo.jp", "bandcamp.com",
        "mixcloud.com", "ted.com", "archive.org", "imdb.com", "imgur.com",
        "9gag.com", "coub.com", "douyin.com", "xiaohongshu.com", "weibo.com",
        "crunchyroll.com", "loom.com",
    ];
    SITES.iter().any(|d| host == *d || host.ends_with(&format!(".{}", d)))
}

pub fn default_directory() -> String {
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("Downloads").join("NOVA").to_string_lossy().to_string()
}

fn emit_status(app: &AppHandle, id: &str, status: &str) {
    let _ = app.emit(
        "download-status-changed",
        VideoStatusPayload { id: id.to_string(), status: status.to_string() },
    );
}

/// Finds a bundled helper tool (yt-dlp.exe / ffmpeg.exe / ffprobe.exe).
pub fn find_tool(app: &AppHandle, name: &str) -> Option<PathBuf> {
    // an updated yt-dlp (Settings > Updates) wins over the copy inside the installer
    if name.eq_ignore_ascii_case("yt-dlp.exe") {
        let updated = crate::updater::ytdlp_override_path();
        if updated.is_file() {
            return Some(updated);
        }
    }
    crate::host_setup::find_resource_file(app, name)
}

fn quality_args(quality: &str) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    match quality {
        "audio" => {
            args.extend(["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"].map(String::from));
        }
        q if q.starts_with("fmt:") => {
            // An exact format picked from the list: keep only safe characters
            let id: String = q[4..]
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+'))
                .collect();
            if id.is_empty() {
                args.extend(["-f", "bv*+ba/b", "-S", "res,ext:mp4:m4a", "--merge-output-format", "mp4"].map(String::from));
            } else {
                args.push("-f".into());
                args.push(format!("{id}+ba/{id}/b"));
            }
        }
        q @ ("1080" | "720" | "480") => {
            args.push("-f".into());
            args.push(format!("bv*[height<={q}]+ba/b[height<={q}]/b"));
            args.push("-S".into());
            args.push(format!("res:{q},ext:mp4:m4a"));
            args.extend(["--merge-output-format", "mp4"].map(String::from));
        }
        _ => {
            args.extend(["-f", "bv*+ba/b", "-S", "res,ext:mp4:m4a", "--merge-output-format", "mp4"].map(String::from));
        }
    }
    args
}

fn num(field: &str) -> f64 {
    field.trim().parse::<f64>().unwrap_or(0.0)
}

async fn run_job(
    app: AppHandle,
    db: Arc<Database>,
    id: String,
    url: String,
    directory: String,
    quality: String,
    cookies_browser: Option<String>,
    cookies: Option<String>,
    headers: HashMap<String, String>,
    custom_title: Option<String>,
    mut kill_rx: oneshot::Receiver<&'static str>,
) {
    let fail = |msg: String| {
        let _ = db.save_download_error(&id, &msg);
        let _ = app.emit("download-error", VideoErrorPayload { id: id.clone(), error: msg });
        emit_status(&app, &id, "error");
    };

    let ytdlp = match find_tool(&app, "yt-dlp.exe") {
        Some(p) => p,
        None => {
            fail("Video downloader component (yt-dlp.exe) was not found. Please reinstall NOVA.".to_string());
            return;
        }
    };

    if let Err(e) = std::fs::create_dir_all(&directory) {
        fail(format!("Cannot create folder '{}': {}", directory, e));
        return;
    }

    let safe_output_tpl = match custom_title {
        Some(ref t) => {
            let cleaned = crate::engine::sanitize_browser_filename(t).replace('%', "_");
            if cleaned.is_empty() || cleaned == "download.dat" {
                "%(title)s.%(ext)s".to_string()
            } else {
                format!("{}.%(ext)s", cleaned)
            }
        }
        None => "%(title)s.%(ext)s".to_string(),
    };

    let mut cmd = tokio::process::Command::new(&ytdlp);
    cmd.arg("--ignore-config")
        .arg("--encoding")
        .arg("utf-8")
        .arg("--no-playlist")
        .arg("--no-check-certificates")
        .arg("--newline")
        .arg("--no-colors")
        .arg("--no-mtime")
        .arg("--windows-filenames")
        .arg("--trim-filenames")
        .arg("150")
        .arg("--concurrent-fragments")
        .arg("4")
        .arg("--retries")
        .arg("10")
        .arg("--continue")
        .arg("--user-agent")
        .arg("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
        .arg("-P")
        .arg(&directory)
        .arg("-o")
        .arg(&safe_output_tpl)
        .arg("--progress-template")
        .arg("download:NOVA|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.title)s");

    let is_yt_url = {
        let lu = url.to_ascii_lowercase();
        lu.contains("youtube.com") || lu.contains("youtu.be") || lu.contains("youtube-nocookie.com")
    };
    if let Some(ref browser) = cookies_browser {
        if !browser.is_empty() && browser != "none" {
            cmd.arg("--cookies-from-browser").arg(browser);
        }
    }
    if !is_yt_url {
        if let Some(ref ck) = cookies {
            if !ck.trim().is_empty() {
                cmd.arg("--add-header").arg(format!("Cookie: {}", ck.trim()));
            }
        }
    }
    for (k, v) in &headers {
        if !k.starts_with("__") && !k.eq_ignore_ascii_case("cookie") && !k.eq_ignore_ascii_case("user-agent") {
            cmd.arg("--add-header").arg(format!("{}: {}", k, v));
        }
    }

    if let Some(proxy) = crate::net_config::current_proxy() {
        cmd.arg("--proxy").arg(proxy);
    }
    if let Some(ffmpeg) = find_tool(&app, "ffmpeg.exe") {
        if let Some(dir) = ffmpeg.parent() {
            cmd.arg("--ffmpeg-location").arg(dir);
        }
    }
    let limit_kib = crate::net_config::speed_limit_kib();
    if limit_kib > 0 {
        cmd.arg("--limit-rate").arg(format!("{}K", limit_kib));
    }
    cmd.args(quality_args(&quality));
    cmd.arg(&url);
    cmd.env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: never flash a console window
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            fail(format!("Could not start the video downloader: {}", e));
            return;
        }
    };

    // Collect error output
    let err_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    if let Some(stderr) = child.stderr.take() {
        let sink = err_lines.clone();
        tauri::async_runtime::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let line = String::from_utf8_lossy(&buf).trim().to_string();
                        if !line.is_empty() {
                            let mut v = sink.lock().unwrap();
                            v.push(line);
                            if v.len() > 30 {
                                v.remove(0);
                            }
                        }
                    }
                }
            }
        });
    }

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            fail("Could not read downloader output".to_string());
            return;
        }
    };
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();

    let mut base_done: u64 = 0; // bytes of streams already finished (video before audio)
    // one entry per downloaded stream (video, audio): (downloaded, total, finished)
    let mut parts: Vec<(u64, u64, bool)> = Vec::new();
    let mut cur_done: u64 = 0;
    let mut cur_total: u64 = 0;
    let mut title: Option<String> = None;
    let mut last_dest: Option<String> = None;
    let mut final_path: Option<String> = None;
    let mut last_save = Instant::now();
    let mut stop_reason: Option<&'static str> = None;

    loop {
        buf.clear();
        tokio::select! {
            reason = &mut kill_rx => {
                stop_reason = Some(reason.unwrap_or("cancelled"));
                let _ = child.kill().await;
                break;
            }
            read = reader.read_until(b'\n', &mut buf) => {
                match read {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        }

        let line = String::from_utf8_lossy(&buf).trim().to_string();
        if line.is_empty() {
            continue;
        }

        if let Some(rest) = line.strip_prefix("NOVA|") {
            let f: Vec<&str> = rest.splitn(6, '|').collect();
            if f.len() < 6 {
                continue;
            }
            cur_done = num(f[0]) as u64;
            let exact = num(f[1]) as u64;
            let estimate = num(f[2]) as u64;
            cur_total = if exact > 0 { exact } else { estimate };
            let speed = num(f[3]) as u64;
            let eta = num(f[4]) as u64;
            let t = f[5].trim();
            if !t.is_empty() && t != "NA" && t != "None" {
                title = Some(t.to_string());
            }

            if let Some(last) = parts.last_mut() {
                last.0 = cur_done;
                last.1 = cur_total;
            } else {
                parts.push((cur_done, cur_total, false));
            }
            let downloaded = base_done + cur_done;
            let total = (base_done + cur_total).max(downloaded);
            let mut offset = 0u64;
            let part_count = parts.len();
            let segment_list: Vec<serde_json::Value> = parts
                .iter()
                .enumerate()
                .map(|(i, (d, t, f))| {
                    let start = offset;
                    offset += *t;
                    serde_json::json!({
                        "id": i,
                        "start_byte": start,
                        "end_byte": offset,
                        "downloaded_bytes": d,
                        "speed_bytes_sec": if !*f && i + 1 == part_count { speed } else { 0 },
                        "is_finished": f
                    })
                })
                .collect();
            let _ = app.emit(
                "download-progress",
                VideoProgressPayload {
                    id: id.clone(),
                    downloaded_bytes: downloaded,
                    total_bytes: total,
                    speed_bytes_sec: speed,
                    eta_seconds: eta,
                    filename: title.clone(),
                    segments: segment_list,
                },
            );
            if last_save.elapsed() > Duration::from_secs(2) {
                let _ = db.save_download_checkpoint(&id, downloaded, "downloading");
                last_save = Instant::now();
            }
        } else if let Some(p) = line.strip_prefix("[download] Destination: ") {
            // A new stream (video or audio) is starting: bank the previous one
            if let Some(last) = parts.last_mut() {
                last.2 = true;
            }
            parts.push((0, 0, false));
            if cur_total > 0 {
                base_done += cur_total;
                cur_done = 0;
                cur_total = 0;
            }
            last_dest = Some(p.trim().to_string());
        } else if let Some(p) = line.strip_prefix("[Merger] Merging formats into \"") {
            final_path = Some(p.trim_end_matches('"').to_string());
        } else if let Some(p) = line.strip_prefix("[ExtractAudio] Destination: ") {
            final_path = Some(p.trim().to_string());
        } else if let Some(p) = line
            .strip_prefix("[download] ")
            .and_then(|r| r.strip_suffix(" has already been downloaded"))
        {
            final_path = Some(p.trim().to_string());
        }
    }

    let exit_ok = if stop_reason.is_none() {
        matches!(child.wait().await, Ok(s) if s.success())
    } else {
        let _ = child.wait().await;
        false
    };

    match stop_reason {
        Some("paused") => {
            let _ = db.update_download_status(&id, "paused");
            emit_status(&app, &id, "paused");
            return;
        }
        Some(_) => {
            // Cancelled: keep the entry as paused so it can be retried or deleted
            let _ = db.update_download_status(&id, "paused");
            emit_status(&app, &id, "paused");
            return;
        }
        None => {}
    }

    if exit_ok {
        let path_str = final_path.or(last_dest).unwrap_or_default();
        let path = Path::new(&path_str);
        let filename = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .or(title.clone())
            .unwrap_or_else(|| "video".to_string());
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(base_done + cur_done);
        let dir = path
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(directory.clone());

        let _ = db.complete_video_download(&id, &filename, &dir, size);
        let _ = app.emit(
            "download-completed",
            VideoCompletedPayload {
                id: id.clone(),
                destination_path: path_str.clone(),
                file_path: path_str,
                filename,
                total_bytes: size,
                sha256_verified: false,
            },
        );
        emit_status(&app, &id, "completed");
    } else {
        let lines = err_lines.lock().unwrap().clone();
        let mut msg = lines
            .iter()
            .rev()
            .find(|l| l.starts_with("ERROR"))
            .cloned()
            .unwrap_or_else(|| lines.last().cloned().unwrap_or_else(|| "The video downloader stopped unexpectedly.".to_string()));
        let low = msg.to_lowercase();
        if low.contains("not a bot") || low.contains("sign in to confirm") {
            msg.push_str(" (Select a browser in Cookies From Browser — e.g. Firefox or Edge — or try Settings -> Check for Updates to update yt-dlp.)");
        } else if low.contains("login") || low.contains("cookies") || low.contains("rate-limit") || low.contains("empty media response") {
            msg.push_str(" (Hint: Instagram, Threads, Facebook or X posts often need browser cookies. Choose Firefox/Edge in Media Grabber -> Cookies From Browser, or paste a Cookie header under Advanced Options.)");
        }
        fail(msg);
    }
}


// ---------------------------------------------------------------------------
// Format probing (resolution list) for the Add Download dialog and Media Grabber
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct VideoFormat {
    pub id: String,
    pub height: u32,
    pub width: u32,
    pub fps: u32,
    pub hdr: bool,
    pub ext: String,
    pub vcodec: String,
    pub tbr: u64,
    pub size: u64,
    pub size_estimated: bool,
    pub has_audio: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct VideoInfo {
    pub title: String,
    pub uploader: String,
    pub duration: u64,
    pub thumbnail: String,
    pub formats: Vec<VideoFormat>,
    /// Direct link of a small combined (video+audio) stream for the in-app preview player
    pub preview_url: Option<String>,
    pub best_audio_size: u64,
    /// When HTML/JS fallback or redirect resolves an embed page to an underlying .m3u8/.mpd/.mp4 URL
    pub resolved_url: Option<String>,
}

fn as_u64(v: &serde_json::Value) -> u64 {
    v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)).unwrap_or(0)
}

fn short_codec(vcodec: &str) -> String {
    let v = vcodec.to_lowercase();
    if v.is_empty() || v == "none" {
        "H.264".to_string()
    } else if v.starts_with("av01") {
        "AV1".to_string()
    } else if v.starts_with("vp9") || v.starts_with("vp09") {
        "VP9".to_string()
    } else if v.starts_with("avc") || v.starts_with("h264") {
        "H.264".to_string()
    } else if v.starts_with("hev") || v.starts_with("hvc") || v.starts_with("h265") {
        "H.265".to_string()
    } else {
        vcodec.split('.').next().unwrap_or("H.264").to_uppercase()
    }
}

/// Scans an HTML/JS embed page for direct .m3u8, .mpd, or .mp4 stream URLs when yt-dlp has no native extractor.
async fn discover_stream_from_page(
    page_url: &str,
    headers: &HashMap<String, String>,
    cookies: Option<&str>,
) -> Option<String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .danger_accept_invalid_certs(true)
        .build()
        .ok()?;

    let mut req = client.get(page_url).header("Referer", page_url);
    for (k, v) in headers {
        if !k.starts_with("__") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    if let Some(ck) = cookies {
        if !ck.trim().is_empty() {
            req = req.header("Cookie", ck.trim());
        }
    }
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let html = resp.text().await.ok()?;
    let unescaped = html.replace("\\/", "/").replace("&amp;", "&");
    let base = url::Url::parse(page_url).ok()?;

    for needle in [".m3u8", ".mpd", ".mp4"] {
        let lower = unescaped.to_ascii_lowercase();
        let mut idx = 0usize;
        while let Some(pos) = lower[idx..].find(needle) {
            let abs_pos = idx + pos;
            let bytes = unescaped.as_bytes();
            let mut start = abs_pos;
            while start > 0 {
                let c = bytes[start - 1];
                if matches!(c, b'"' | b'\'' | b'(' | b' ' | b'\n' | b'\r' | b'<' | b'=' | b'`') {
                    break;
                }
                start -= 1;
            }
            let mut end = abs_pos + needle.len();
            while end < bytes.len() {
                let c = bytes[end];
                if matches!(c, b'"' | b'\'' | b')' | b' ' | b'\n' | b'\r' | b'>' | b'`' | b'\\') {
                    break;
                }
                end += 1;
            }
            let candidate = &unescaped[start..end];
            if candidate.starts_with("http://") || candidate.starts_with("https://") {
                return Some(candidate.to_string());
            } else if candidate.starts_with('/') || candidate.contains('/') {
                if let Ok(joined) = base.join(candidate) {
                    return Some(joined.to_string());
                }
            }
            idx = abs_pos + needle.len();
        }
    }
    None
}

/// Sums #EXTINF segment durations inside a child .m3u8 playlist when yt-dlp doesn't know duration from master.m3u8.
async fn estimate_hls_duration(
    playlist_url: &str,
    headers: &HashMap<String, String>,
    cookies: Option<&str>,
) -> u64 {
    let client = match reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(8))
        .danger_accept_invalid_certs(true)
        .build()
    {
        Ok(c) => c,
        Err(_) => return 0,
    };

    let mut req = client.get(playlist_url);
    for (k, v) in headers {
        if !k.starts_with("__") {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    if let Some(ck) = cookies {
        if !ck.trim().is_empty() {
            req = req.header("Cookie", ck.trim());
        }
    }
    let body = match req.send().await {
        Ok(r) if r.status().is_success() => r.text().await.unwrap_or_default(),
        _ => return 0,
    };
    let mut sum = 0.0f64;
    for line in body.lines() {
        if let Some(rest) = line.trim().strip_prefix("#EXTINF:") {
            let num_str = rest.split(',').next().unwrap_or("").trim();
            if let Ok(sec) = num_str.parse::<f64>() {
                sum += sec;
            }
        }
    }
    sum.round() as u64
}

/// Lists every resolution a video offers (lowest to highest), with fps / HDR / bitrate / size.
#[tauri::command]
pub async fn probe_video(
    app: AppHandle,
    url: String,
    cookies_browser: Option<String>,
    cookies: Option<String>,
    headers: Option<HashMap<String, String>>,
    referer: Option<String>,
) -> Result<VideoInfo, String> {
    probe_video_with_options(&app, url, cookies_browser, cookies, headers, referer).await
}

/// Same as `probe_video`, usable from the local browser-extension service too.
pub async fn probe_video_inner(app: &AppHandle, url: String) -> Result<VideoInfo, String> {
    probe_video_with_options(app, url, None, None, None, None).await
}

async fn run_ytdlp_json(
    ytdlp: &Path,
    target_url: &str,
    cookies_browser: Option<&str>,
    cookies: Option<&str>,
    headers: &HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let mut cmd = tokio::process::Command::new(ytdlp);
    if let Some(proxy) = crate::net_config::current_proxy() {
        cmd.arg("--proxy").arg(proxy);
    }
    cmd.arg("--ignore-config")
        .arg("--encoding")
        .arg("utf-8")
        .arg("--no-playlist")
        .arg("--no-check-certificates")
        .arg("--no-warnings")
        .arg("--skip-download")
        .arg("--user-agent")
        .arg("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
        .arg("-J");

    if let Some(b) = cookies_browser {
        let b = b.trim();
        if !b.is_empty() && b != "none" {
            cmd.arg("--cookies-from-browser").arg(b);
        }
    }
    if let Some(ck) = cookies {
        if !ck.trim().is_empty() {
            cmd.arg("--add-header").arg(format!("Cookie: {}", ck.trim()));
        }
    }
    for (k, v) in headers {
        if !k.starts_with("__") && !k.eq_ignore_ascii_case("cookie") && !k.eq_ignore_ascii_case("user-agent") {
            cmd.arg("--add-header").arg(format!("{}: {}", k, v));
        }
    }

    cmd.arg(target_url)
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let output = match tokio::time::timeout(Duration::from_secs(90), cmd.output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return Err(format!("Could not start the video downloader: {}", e)),
        Err(_) => return Err("Timed out while reading the video information. Please try again.".to_string()),
    };

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let mut msg = err
            .lines()
            .rev()
            .find(|l| l.starts_with("ERROR"))
            .map(|l| l.to_string())
            .unwrap_or_else(|| "This link could not be read as a video.".to_string());
        let low = msg.to_lowercase();
        if low.contains("login") || low.contains("cookies") || low.contains("rate-limit") || low.contains("sign in") {
            msg.push_str(" (Tip: Select Firefox/Edge in Cookies From Browser or paste a Cookie header in Advanced Options.)");
        }
        return Err(msg);
    }

    serde_json::from_slice(&output.stdout).map_err(|e| format!("Unreadable video information: {}", e))
}

pub async fn probe_video_with_options(
    app: &AppHandle,
    url: String,
    cookies_browser: Option<String>,
    cookies: Option<String>,
    headers: Option<HashMap<String, String>>,
    referer: Option<String>,
) -> Result<VideoInfo, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Please enter a full link starting with http:// or https://".to_string());
    }
    let ytdlp = find_tool(app, "yt-dlp.exe")
        .ok_or_else(|| "Video downloader component (yt-dlp.exe) was not found. Please reinstall NOVA.".to_string())?;

    let mut hdrs = headers.unwrap_or_default();
    if let Some(ref rf) = referer {
        if !rf.trim().is_empty() && !hdrs.keys().any(|k| k.eq_ignore_ascii_case("referer")) {
            hdrs.insert("Referer".to_string(), rf.trim().to_string());
        }
    }

    let is_yt = {
        let lu = url.to_ascii_lowercase();
        lu.contains("youtube.com") || lu.contains("youtu.be") || lu.contains("youtube-nocookie.com")
    };
    let effective_cookies = if is_yt && cookies_browser.is_none() {
        None
    } else {
        cookies.as_deref()
    };

    let mut resolved_stream_url: Option<String> = None;
    let root = match run_ytdlp_json(&ytdlp, &url, cookies_browser.as_deref(), effective_cookies, &hdrs).await {
        Ok(val) => val,
        Err(first_err) => {
            // Retry YouTube cleanly without custom headers/cookies, or with web_safari client
            let low = first_err.to_ascii_lowercase();
            let clean_hdrs: HashMap<String, String> = HashMap::new();
            if is_yt {
                if let Ok(val) = run_ytdlp_json(&ytdlp, &url, None, None, &clean_hdrs).await {
                    val
                } else {
                    return Err(first_err);
                }
            } else if (low.contains("unsupported url") || low.contains("no video formats")) && !url.to_ascii_lowercase().contains(".m3u8") {
                if let Some(stream_url) = discover_stream_from_page(&url, &hdrs, cookies.as_deref()).await {
                    let mut stream_hdrs = hdrs.clone();
                    stream_hdrs.entry("Referer".to_string()).or_insert_with(|| url.clone());
                    if let Ok(val) = run_ytdlp_json(&ytdlp, &stream_url, cookies_browser.as_deref(), cookies.as_deref(), &stream_hdrs).await {
                        resolved_stream_url = Some(stream_url);
                        val
                    } else {
                        return Err(first_err);
                    }
                } else {
                    return Err(first_err);
                }
            } else {
                return Err(first_err);
            }
        }
    };

    let list = root
        .get("formats")
        .and_then(|f| f.as_array())
        .cloned()
        .unwrap_or_default();

    let mut duration_total = as_u64(root.get("duration").unwrap_or(&serde_json::Value::Null));
    if duration_total == 0 {
        if let Some(first_hls_url) = list
            .iter()
            .filter_map(|f| f.get("url").and_then(|u| u.as_str()))
            .find(|u| u.to_ascii_lowercase().contains(".m3u8"))
        {
            duration_total = estimate_hls_duration(first_hls_url, &hdrs, cookies.as_deref()).await;
        }
    }

    // One entry per (height, fps, hdr): keep the best (largest bitrate) stream of each
    let mut best: HashMap<(u32, u32, bool), (f64, VideoFormat)> = HashMap::new();
    let mut best_audio: u64 = 0;
    let mut preview: Option<(u32, String)> = None;

    for f in &list {
        let vcodec = f.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
        let acodec = f.get("acodec").and_then(|v| v.as_str()).unwrap_or("none");
        let height = as_u64(f.get("height").unwrap_or(&serde_json::Value::Null)) as u32;
        let has_video = vcodec != "none" || height > 0;
        let has_audio = acodec != "none";
        let mut size = as_u64(f.get("filesize").unwrap_or(&serde_json::Value::Null))
            .max(as_u64(f.get("filesize_approx").unwrap_or(&serde_json::Value::Null)));
        let tbr = f.get("tbr").and_then(|v| v.as_f64()).unwrap_or_else(|| {
            f.get("vbr").and_then(|v| v.as_f64()).unwrap_or(0.0) + f.get("abr").and_then(|v| v.as_f64()).unwrap_or(0.0)
        });
        let mut size_estimated = false;
        if size == 0 && tbr > 0.0 && duration_total > 0 {
            size = (tbr * 1000.0 / 8.0 * duration_total as f64) as u64;
            size_estimated = true;
        }

        if !has_video && has_audio {
            best_audio = best_audio.max(size);
            continue;
        }
        if !has_video || height == 0 {
            continue;
        }
        let protocol = f.get("protocol").and_then(|v| v.as_str()).unwrap_or("");
        let width = as_u64(f.get("width").unwrap_or(&serde_json::Value::Null)) as u32;
        let fps = f.get("fps").and_then(|v| v.as_f64()).unwrap_or(0.0).round() as u32;
        let dyn_range = f.get("dynamic_range").and_then(|v| v.as_str()).unwrap_or("SDR");
        let hdr = dyn_range != "SDR" && !dyn_range.is_empty();
        let id = f.get("format_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if id.is_empty() {
            continue;
        }
        let ext = f.get("ext").and_then(|v| v.as_str()).unwrap_or("mp4").to_string();

        // preview candidate: combined stream with direct https link, up to 720p
        if has_audio && height <= 720 && protocol.starts_with("http") && ext == "mp4" {
            if let Some(u) = f.get("url").and_then(|v| v.as_str()) {
                if preview.as_ref().map(|(h, _)| height > *h).unwrap_or(true) {
                    preview = Some((height, u.to_string()));
                }
            }
        }

        let entry = VideoFormat {
            id,
            height,
            width,
            fps,
            hdr,
            ext,
            vcodec: short_codec(vcodec),
            tbr: tbr.round() as u64,
            size,
            size_estimated,
            has_audio,
        };
        let fps_key = if fps >= 50 { 60 } else if fps >= 24 { 30 } else { fps };
        let key = (height, fps_key, hdr);
        let replace = match best.get(&key) {
            Some((old_tbr, _)) => tbr > *old_tbr,
            None => true,
        };
        if replace {
            best.insert(key, (tbr, entry));
        }
    }

    let mut formats: Vec<VideoFormat> = best.into_values().map(|(_, f)| f).collect();
    formats.sort_by(|a, b| {
        a.height
            .cmp(&b.height)
            .then(a.fps.cmp(&b.fps))
            .then(a.hdr.cmp(&b.hdr))
    });

    let text = |k: &str| root.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    Ok(VideoInfo {
        title: text("title"),
        uploader: {
            let u = text("uploader");
            if u.is_empty() { text("channel") } else { u }
        },
        duration: duration_total,
        thumbnail: text("thumbnail"),
        formats,
        preview_url: preview.map(|(_, u)| u),
        best_audio_size: best_audio,
        resolved_url: resolved_stream_url,
    })
}
