//! Torrent and magnet-link downloads powered by the bundled `aria2c` engine.
//! aria2 runs as a hidden background process that only listens on 127.0.0.1 (secret protected);
//! NOVA talks to it over JSON-RPC and forwards progress, speed and ETA to the normal download list.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

use crate::db::{Database, DownloadRecord};

#[derive(Debug, Clone, Deserialize)]
pub struct TorrentRequest {
    pub id: String,
    /// magnet link, link to a .torrent file, or the path of a .torrent file on this PC
    pub url: String,
    pub directory: String,
    #[serde(default)]
    pub cookies: Option<String>,
    #[serde(default)]
    pub headers: Option<HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
struct TorrentProgressPayload {
    id: String,
    downloaded_bytes: u64,
    total_bytes: u64,
    speed_bytes_sec: u64,
    eta_seconds: u64,
    filename: Option<String>,
    segments: Vec<Value>,
}

#[derive(Debug, Clone, Serialize)]
struct TorrentCompletedPayload {
    id: String,
    destination_path: String,
    file_path: String,
    filename: String,
    total_bytes: u64,
    sha256_verified: bool,
}

#[derive(Debug, Clone, Serialize)]
struct TorrentErrorPayload {
    id: String,
    error: String,
}

#[derive(Debug, Clone, Serialize)]
struct TorrentStatusPayload {
    id: String,
    status: String,
}

struct Daemon {
    #[allow(dead_code)]
    child: tokio::process::Child,
    port: u16,
    secret: String,
}

struct Inner {
    db: Arc<Database>,
    daemon: tokio::sync::Mutex<Option<Daemon>>,
    jobs: Mutex<HashMap<String, oneshot::Sender<&'static str>>>,
    /// NOVA download id -> aria2 task id (kept after completion while the torrent seeds)
    gids: Mutex<HashMap<String, String>>,
    http: reqwest::Client,
}

#[derive(Clone)]
pub struct TorrentManager {
    inner: Arc<Inner>,
}

fn emit_status(app: &AppHandle, id: &str, status: &str) {
    let _ = app.emit(
        "download-status-changed",
        TorrentStatusPayload { id: id.to_string(), status: status.to_string() },
    );
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len() * 4 / 3 + 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(T[(b[0] >> 2) as usize] as char);
        out.push(T[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { T[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}

fn num(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(|x| x.as_str()).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0)
}

impl TorrentManager {
    pub fn new(db: Arc<Database>) -> Self {
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(20))
            .build()
            .expect("Failed to initialize torrent RPC client");
        Self {
            inner: Arc::new(Inner {
                db,
                daemon: tokio::sync::Mutex::new(None),
                jobs: Mutex::new(HashMap::new()),
                gids: Mutex::new(HashMap::new()),
                http,
            }),
        }
    }

    pub fn is_torrent(&self, id: &str) -> bool {
        matches!(self.inner.db.get_download(id), Ok(Some(rec)) if rec.protocol == "torrent")
    }

    pub fn start(&self, app: AppHandle, req: TorrentRequest) -> Result<String, String> {
        let url = req.url.trim().to_string();
        let ok = url.starts_with("magnet:")
            || url.starts_with("http://")
            || url.starts_with("https://")
            || url.to_lowercase().ends_with(".torrent");
        if !ok {
            return Err("Paste a magnet link, a .torrent link, or choose a .torrent file".to_string());
        }
        let directory = if req.directory.trim().is_empty() {
            crate::video::default_directory()
        } else {
            req.directory.trim().to_string()
        };

        let rec = DownloadRecord {
            id: req.id.clone(),
            url: url.clone(),
            filename: "Fetching torrent info...".to_string(),
            directory: directory.clone(),
            total_bytes: 0,
            downloaded_bytes: 0,
            status: "downloading".to_string(),
            category: "custom".to_string(),
            protocol: "torrent".to_string(),
            supports_range: true,
            etag: None,
            mime_type: None,
            date_added: chrono::Utc::now().timestamp_millis(),
            date_finished: None,
            sha256_expected: None,
            sha256_calculated: None,
            segments_count: 1,
            priority: "normal".to_string(),
            error_message: None,
        };
        self.inner.db.insert_download(&rec).map_err(|e| e.to_string())?;
        if req.cookies.is_some() || req.headers.is_some() {
            let _ = self.inner.db.save_secure_credentials(
                &req.id,
                None,
                None,
                req.headers.as_ref(),
                req.cookies.as_deref(),
            );
        }
        self.spawn_job(app, req.id.clone(), url, directory);
        Ok(req.id)
    }

    pub fn resume(&self, app: AppHandle, id: &str) -> Result<(), String> {
        if self.inner.jobs.lock().unwrap().contains_key(id) {
            return Ok(());
        }
        let rec = self
            .inner
            .db
            .get_download(id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Download not found".to_string())?;
        let _ = self.inner.db.update_download_status(id, "downloading");
        emit_status(&app, id, "downloading");
        self.spawn_job(app, id.to_string(), rec.url, rec.directory);
        Ok(())
    }

    pub fn pause(&self, id: &str) {
        self.stop(id, "paused");
    }

    pub fn cancel(&self, id: &str) {
        self.stop(id, "cancelled");
    }

    fn stop(&self, id: &str, reason: &'static str) {
        if let Some(tx) = self.inner.jobs.lock().unwrap().remove(id) {
            let _ = tx.send(reason);
        }
    }

    fn spawn_job(&self, app: AppHandle, id: String, url: String, directory: String) {
        let (kill_tx, kill_rx) = oneshot::channel::<&'static str>();
        self.inner.jobs.lock().unwrap().insert(id.clone(), kill_tx);
        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            mgr.run_job(app, id.clone(), url, directory, kill_rx).await;
            mgr.inner.jobs.lock().unwrap().remove(&id);
        });
    }

    // ---------------------------------------------------------------- aria2 daemon

    async fn ensure_daemon(&self, app: &AppHandle) -> Result<(u16, String), String> {
        let mut guard = self.inner.daemon.lock().await;
        let alive = match guard.as_mut() {
            Some(d) => matches!(d.child.try_wait(), Ok(None)).then(|| (d.port, d.secret.clone())),
            None => None,
        };
        if let Some(v) = alive {
            return Ok(v);
        }
        *guard = None;

        let exe = crate::host_setup::find_resource_file(app, "aria2c.exe")
            .ok_or_else(|| "Torrent component (aria2c.exe) was not found. Please reinstall NOVA.".to_string())?;

        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
            l.local_addr().map_err(|e| e.to_string())?.port()
        };
        let secret: String = {
            use rand::Rng;
            let mut rng = rand::thread_rng();
            (0..24).map(|_| format!("{:02x}", rng.gen::<u8>())).collect()
        };

        let mut cmd = tokio::process::Command::new(&exe);
        cmd.arg("--enable-rpc")
            .arg(format!("--rpc-listen-port={}", port))
            .arg(format!("--rpc-secret={}", secret))
            .arg("--rpc-listen-all=false")
            .arg("--rpc-allow-origin-all=false")
            .arg("--max-concurrent-downloads=10")
            .arg("--file-allocation=none")
            .arg("--continue=true")
            .arg("--auto-file-renaming=true")
            .arg("--enable-dht=true")
            .arg("--bt-enable-lpd=true")
            .arg("--enable-peer-exchange=true")
            .arg("--bt-max-peers=120")
            .arg("--bt-tracker-connect-timeout=15")
            .arg("--bt-tracker-timeout=15")
            .arg("--check-certificate=false")
            .arg("--quiet=true")
            .arg(format!("--stop-with-process={}", std::process::id()));
        if let Some(p) = crate::net_config::current_proxy() {
            cmd.arg(format!("--all-proxy={}", p));
        }
        let ratio = crate::net_config::seed_ratio_x100();
        if ratio > 0 {
            cmd.arg(format!("--seed-ratio={:.2}", ratio as f64 / 100.0));
        } else {
            cmd.arg("--seed-time=0");
        }
        let (_, up_kib) = crate::net_config::torrent_limits_kib();
        let down_kib = crate::net_config::effective_torrent_down_kib();
        if down_kib > 0 {
            cmd.arg(format!("--max-overall-download-limit={}K", down_kib));
        }
        if up_kib > 0 {
            cmd.arg(format!("--max-overall-upload-limit={}K", up_kib));
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }
        let child = cmd.spawn().map_err(|e| format!("Could not start the torrent engine: {}", e))?;
        *guard = Some(Daemon { child, port, secret: secret.clone() });
        drop(guard);

        // wait until the RPC port answers
        for _ in 0..40 {
            if self.rpc_raw(port, &secret, "aria2.getVersion", vec![]).await.is_ok() {
                return Ok((port, secret));
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        Err("The torrent engine did not start in time".to_string())
    }

    async fn rpc_raw(&self, port: u16, secret: &str, method: &str, params: Vec<Value>) -> Result<Value, String> {
        let mut p = vec![json!(format!("token:{}", secret))];
        p.extend(params);
        let body = json!({ "jsonrpc": "2.0", "id": "nova", "method": method, "params": p }).to_string();
        let resp = self
            .inner
            .http
            .post(format!("http://127.0.0.1:{}/jsonrpc", port))
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let text = resp.text().await.map_err(|e| e.to_string())?;
        let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        if let Some(err) = v.get("error") {
            let msg = err.get("message").and_then(|m| m.as_str()).unwrap_or("torrent engine error");
            return Err(msg.to_string());
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    }

    // ---------------------------------------------------------------- live information

    async fn daemon_info(&self) -> Option<(u16, String)> {
        let mut guard = self.inner.daemon.lock().await;
        match guard.as_mut() {
            Some(d) => {
                if matches!(d.child.try_wait(), Ok(None)) {
                    Some((d.port, d.secret.clone()))
                } else {
                    None
                }
            }
            None => None,
        }
    }

    fn gid_of(&self, id: &str) -> Option<String> {
        self.inner.gids.lock().unwrap().get(id).cloned()
    }

    /// Short live numbers for every torrent NOVA started in this session (for the table).
    pub async fn overview(&self) -> Vec<Value> {
        let (port, secret) = match self.daemon_info().await {
            Some(v) => v,
            None => return Vec::new(),
        };
        let entries: Vec<(String, String)> = self
            .inner
            .gids
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let keys = json!(["status", "totalLength", "completedLength", "uploadLength", "downloadSpeed", "uploadSpeed", "numSeeders", "connections"]);
        let mut out = Vec::new();
        for (id, gid) in entries {
            if let Ok(st) = self.rpc_raw(port, &secret, "aria2.tellStatus", vec![json!(gid), keys.clone()]).await {
                let total = num(&st, "totalLength");
                let done = num(&st, "completedLength");
                let up = num(&st, "uploadLength");
                let down_speed = num(&st, "downloadSpeed");
                let status = st.get("status").and_then(|s| s.as_str()).unwrap_or("").to_string();
                out.push(json!({
                    "id": id,
                    "aria_status": status,
                    "seeding": status == "active" && total > 0 && done >= total,
                    "total_bytes": total,
                    "completed_bytes": done,
                    "uploaded_bytes": up,
                    "ratio": if done > 0 { up as f64 / done as f64 } else { 0.0 },
                    "down_speed": down_speed,
                    "up_speed": num(&st, "uploadSpeed"),
                    "seeders": num(&st, "numSeeders"),
                    "connections": num(&st, "connections"),
                    "eta": if down_speed > 0 && total > done { (total - done) / down_speed } else { 0 }
                }));
            }
        }
        out
    }

    /// Everything the "General / Trackers / Peers / Content" tabs show for one torrent.
    pub async fn details(&self, id: &str) -> Result<Value, String> {
        let gid = self.gid_of(id).ok_or_else(|| "This torrent is not active right now".to_string())?;
        let (port, secret) = self.daemon_info().await.ok_or_else(|| "The torrent engine is not running".to_string())?;
        let st = self.rpc_raw(port, &secret, "aria2.tellStatus", vec![json!(gid)]).await?;
        let peers = self
            .rpc_raw(port, &secret, "aria2.getPeers", vec![json!(gid)])
            .await
            .unwrap_or(Value::Array(Vec::new()));

        let bt = st.get("bittorrent").cloned().unwrap_or(Value::Null);
        let announce: Vec<Value> = bt
            .get("announceList")
            .and_then(|a| a.as_array())
            .cloned()
            .unwrap_or_default();
        let files: Vec<Value> = st
            .get("files")
            .and_then(|f| f.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|f| {
                        json!({
                            "path": f.get("path").and_then(|p| p.as_str()).unwrap_or(""),
                            "length": num(f, "length"),
                            "completed": num(f, "completedLength"),
                            "selected": f.get("selected").and_then(|s| s.as_str()).unwrap_or("true") == "true"
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let peer_list: Vec<Value> = peers
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|p| {
                        json!({
                            "ip": p.get("ip").and_then(|v| v.as_str()).unwrap_or(""),
                            "port": p.get("port").and_then(|v| v.as_str()).unwrap_or(""),
                            "down_speed": num(p, "downloadSpeed"),
                            "up_speed": num(p, "uploadSpeed"),
                            "seeder": p.get("seeder").and_then(|v| v.as_str()).unwrap_or("false") == "true"
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let total = num(&st, "totalLength");
        let done = num(&st, "completedLength");
        let up = num(&st, "uploadLength");
        let status = st.get("status").and_then(|s| s.as_str()).unwrap_or("");
        Ok(json!({
            "aria_status": status,
            "seeding": status == "active" && total > 0 && done >= total,
            "name": bt.get("info").and_then(|i| i.get("name")).and_then(|n| n.as_str()).unwrap_or(""),
            "total_bytes": total,
            "completed_bytes": done,
            "uploaded_bytes": up,
            "ratio": if done > 0 { up as f64 / done as f64 } else { 0.0 },
            "down_speed": num(&st, "downloadSpeed"),
            "up_speed": num(&st, "uploadSpeed"),
            "seeders": num(&st, "numSeeders"),
            "connections": num(&st, "connections"),
            "pieces": num(&st, "numPieces"),
            "piece_length": num(&st, "pieceLength"),
            "info_hash": st.get("infoHash").and_then(|h| h.as_str()).unwrap_or(""),
            "comment": bt.get("comment").and_then(|c| c.as_str()).unwrap_or(""),
            "creation_date": bt.get("creationDate").and_then(|c| c.as_u64()).unwrap_or(0),
            "private": bt.get("info").and_then(|i| i.get("private")).and_then(|p| p.as_u64().or_else(|| p.as_str().and_then(|s| s.parse().ok()))).map(|v| v == 1).unwrap_or(false),
            "dir": st.get("dir").and_then(|d| d.as_str()).unwrap_or(""),
            "trackers": announce,
            "files": files,
            "peers": peer_list
        }))
    }

    /// Per-torrent speed limits (KiB/s, 0 = unlimited) and seeding ratio (0 = keep aria2's default).
    pub async fn set_options(&self, id: &str, down_kib: u32, up_kib: u32, seed_ratio: f64) -> Result<(), String> {
        let gid = self.gid_of(id).ok_or_else(|| "This torrent is not active right now".to_string())?;
        let (port, secret) = self.daemon_info().await.ok_or_else(|| "The torrent engine is not running".to_string())?;
        let mut opts = serde_json::Map::new();
        opts.insert("max-download-limit".into(), json!(format!("{}K", down_kib)));
        opts.insert("max-upload-limit".into(), json!(format!("{}K", up_kib)));
        if seed_ratio > 0.0 {
            opts.insert("seed-ratio".into(), json!(format!("{:.2}", seed_ratio)));
        }
        self.rpc_raw(port, &secret, "aria2.changeOption", vec![json!(gid), Value::Object(opts)]).await?;
        Ok(())
    }

    /// Applies new overall limits / seeding rules to the running engine (they are also used at next start).
    pub async fn apply_global(&self) {
        if let Some((port, secret)) = self.daemon_info().await {
            let (_, up) = crate::net_config::torrent_limits_kib();
            let down = crate::net_config::effective_torrent_down_kib();
            let ratio = crate::net_config::seed_ratio_x100();
            let mut opts = serde_json::Map::new();
            opts.insert("max-overall-download-limit".into(), json!(format!("{}K", down)));
            opts.insert("max-overall-upload-limit".into(), json!(format!("{}K", up)));
            if ratio > 0 {
                opts.insert("seed-ratio".into(), json!(format!("{:.2}", ratio as f64 / 100.0)));
            }
            let _ = self.rpc_raw(port, &secret, "aria2.changeGlobalOption", vec![Value::Object(opts)]).await;
        }
    }

    /// Stops the torrent for good, optionally deleting what was downloaded.
    pub async fn delete(&self, id: &str, delete_files: bool) {
        self.cancel(id);
        // real name (the database may still say "Fetching torrent info...")
        let mut real_name = String::new();
        if let (Some(gid), Some((port, secret))) = (self.gid_of(id), self.daemon_info().await) {
            if let Ok(st) = self
                .rpc_raw(port, &secret, "aria2.tellStatus", vec![json!(gid), json!(["bittorrent", "files"])])
                .await
            {
                real_name = st
                    .get("bittorrent")
                    .and_then(|b| b.get("info"))
                    .and_then(|i| i.get("name"))
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string();
            }
            let _ = self.rpc_raw(port, &secret, "aria2.forceRemove", vec![json!(gid.clone())]).await;
            let _ = self.rpc_raw(port, &secret, "aria2.removeDownloadResult", vec![json!(gid)]).await;
        }
        self.inner.gids.lock().unwrap().remove(id);

        if delete_files {
            if let Ok(Some(rec)) = self.inner.db.get_download(id) {
                let name = if !real_name.is_empty() { real_name } else { rec.filename.clone() };
                let safe = !name.is_empty()
                    && !name.contains("..")
                    && !name.contains('/')
                    && !name.contains('\\')
                    && !name.starts_with("Fetching")
                    && !rec.directory.trim().is_empty();
                if safe {
                    let path = Path::new(&rec.directory).join(&name);
                    if path.is_dir() {
                        let _ = std::fs::remove_dir_all(&path);
                    } else {
                        let _ = std::fs::remove_file(&path);
                    }
                    let mut control = path.into_os_string();
                    control.push(".aria2");
                    let _ = std::fs::remove_file(Path::new(&control));
                }
            }
        }
    }

    // ---------------------------------------------------------------- job

    async fn run_job(
        &self,
        app: AppHandle,
        id: String,
        url: String,
        directory: String,
        mut kill_rx: oneshot::Receiver<&'static str>,
    ) {
        let db = self.inner.db.clone();
        let fail = |msg: String| {
            let _ = db.save_download_error(&id, &msg);
            let _ = app.emit("download-error", TorrentErrorPayload { id: id.clone(), error: msg });
            emit_status(&app, &id, "error");
        };

        if let Err(e) = std::fs::create_dir_all(&directory) {
            fail(format!("Cannot create folder '{}': {}", directory, e));
            return;
        }

        let (port, secret) = match self.ensure_daemon(&app).await {
            Ok(v) => v,
            Err(e) => {
                fail(e);
                return;
            }
        };

        let options = json!({ "dir": directory });
        let saved_creds = db.get_secure_credentials(&id).ok().flatten();
        let added = if url.starts_with("magnet:") {
            self.rpc_raw(port, &secret, "aria2.addUri", vec![json!([url]), options]).await
        } else if url.starts_with("http://") || url.starts_with("https://") {
            match fetch_torrent_or_magnet(
                &url,
                saved_creds.as_ref().and_then(|c| c.cookies.as_deref()),
                saved_creds.as_ref().and_then(|c| c.headers.as_ref()),
            ).await {
                Ok(FetchedTorrent::Magnet(magnet_url)) => {
                    self.rpc_raw(port, &secret, "aria2.addUri", vec![json!([magnet_url]), options]).await
                }
                Ok(FetchedTorrent::TorrentBytes(bytes)) => {
                    self.rpc_raw(port, &secret, "aria2.addTorrent", vec![json!(base64(&bytes)), json!([]), options]).await
                }
                Err(e) => Err(e),
            }
        } else {
            match std::fs::read(&url) {
                Ok(bytes) => {
                    if !bytes.starts_with(b"d") {
                        Err("This file is not a valid bencoded .torrent file".to_string())
                    } else {
                        self.rpc_raw(port, &secret, "aria2.addTorrent", vec![json!(base64(&bytes)), json!([]), options]).await
                    }
                }
                Err(e) => Err(format!("Cannot read the .torrent file: {}", e)),
            }
        };
        let mut gid = match added {
            Ok(v) => v.as_str().unwrap_or("").to_string(),
            Err(e) => {
                fail(e);
                return;
            }
        };
        if gid.is_empty() {
            fail("The torrent engine did not accept this link".to_string());
            return;
        }
        self.inner.gids.lock().unwrap().insert(id.clone(), gid.clone());

        let keys = json!([
            "status", "totalLength", "completedLength", "downloadSpeed", "uploadSpeed",
            "numSeeders", "connections", "followedBy", "bittorrent", "files", "errorMessage", "dir"
        ]);
        let mut name: Option<String> = None;
        let mut last_total: u64 = 0;
        let mut last_save = Instant::now();

        loop {
            tokio::select! {
                reason = &mut kill_rx => {
                    let reason = reason.unwrap_or("cancelled");
                    let _ = self.rpc_raw(port, &secret, "aria2.forceRemove", vec![json!(gid)]).await;
                    let _ = self.rpc_raw(port, &secret, "aria2.removeDownloadResult", vec![json!(gid)]).await;
                    let _ = db.update_download_status(&id, "paused");
                    emit_status(&app, &id, if reason == "paused" { "paused" } else { "paused" });
                    return;
                }
                _ = tokio::time::sleep(Duration::from_millis(1000)) => {}
            }

            let st = match self.rpc_raw(port, &secret, "aria2.tellStatus", vec![json!(gid), keys.clone()]).await {
                Ok(v) => v,
                Err(e) => {
                    fail(format!("Lost contact with the torrent engine: {}", e));
                    return;
                }
            };
            let status = st.get("status").and_then(|s| s.as_str()).unwrap_or("");

            // A magnet link first downloads its metadata, then continues as a new task
            if let Some(next) = st
                .get("followedBy")
                .and_then(|f| f.as_array())
                .and_then(|a| a.first())
                .and_then(|g| g.as_str())
            {
                if status == "complete" || status == "removed" {
                    gid = next.to_string();
                    self.inner.gids.lock().unwrap().insert(id.clone(), gid.clone());
                    continue;
                }
            }

            let total = num(&st, "totalLength");
            let done = num(&st, "completedLength");
            let speed = num(&st, "downloadSpeed");
            if total > 0 {
                last_total = total;
            }

            // Real name of the torrent (ignore aria2's temporary metadata names)
            let from_info = st
                .get("bittorrent")
                .and_then(|b| b.get("info"))
                .and_then(|i| i.get("name"))
                .and_then(|n| n.as_str())
                .map(|s| s.to_string());
            let from_file = st
                .get("files")
                .and_then(|f| f.as_array())
                .and_then(|a| a.first())
                .and_then(|f| f.get("path"))
                .and_then(|p| p.as_str())
                .and_then(|p| Path::new(p).file_name().map(|n| n.to_string_lossy().to_string()));
            if let Some(n) = from_info.or(from_file) {
                if !n.is_empty() && !n.starts_with("[METADATA]") {
                    name = Some(n);
                }
            }

            // Finished downloading but still seeding (status stays "active"): count it as complete
            let seeding_done = status == "active" && name.is_some() && total > 0 && done >= total;
            let status = if seeding_done { "complete" } else { status };

            match status {
                "error" => {
                    let msg = st
                        .get("errorMessage")
                        .and_then(|m| m.as_str())
                        .unwrap_or("The torrent failed")
                        .to_string();
                    let _ = self.rpc_raw(port, &secret, "aria2.removeDownloadResult", vec![json!(gid)]).await;
                    fail(msg);
                    return;
                }
                "complete" => {
                    let fname = name.clone().unwrap_or_else(|| "torrent".to_string());
                    let size = if last_total > 0 { last_total } else { done };
                    let full = Path::new(&directory).join(&fname).to_string_lossy().to_string();
                    let _ = db.complete_video_download(&id, &fname, &directory, size);
                    if !seeding_done {
                        let _ = self.rpc_raw(port, &secret, "aria2.removeDownloadResult", vec![json!(gid)]).await;
                    }
                    let _ = app.emit(
                        "download-completed",
                        TorrentCompletedPayload {
                            id: id.clone(),
                            destination_path: full.clone(),
                            file_path: full,
                            filename: fname,
                            total_bytes: size,
                            sha256_verified: false,
                        },
                    );
                    emit_status(&app, &id, "completed");
                    return;
                }
                "removed" => {
                    let _ = db.update_download_status(&id, "paused");
                    emit_status(&app, &id, "paused");
                    return;
                }
                _ => {}
            }

            let eta = if speed > 0 && total > done { (total - done) / speed } else { 0 };
            let _ = app.emit(
                "download-progress",
                TorrentProgressPayload {
                    id: id.clone(),
                    downloaded_bytes: done,
                    total_bytes: total.max(done),
                    speed_bytes_sec: speed,
                    eta_seconds: eta,
                    filename: name.clone(),
                    segments: Vec::new(),
                },
            );
            if last_save.elapsed() > Duration::from_secs(2) {
                let _ = db.save_download_checkpoint(&id, done, "downloading");
                last_save = Instant::now();
            }
        }
    }
}

/// Opens the system "choose a .torrent file" dialog is done in the UI; this just validates a path.
#[tauri::command]
pub fn check_torrent_file(path: String) -> Result<u64, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("Cannot read file: {}", e))?;
    if !meta.is_file() {
        return Err("That is not a file".to_string());
    }
    if !path.to_lowercase().ends_with(".torrent") {
        return Err("Please choose a .torrent file".to_string());
    }
    Ok(meta.len())
}

// ---------------------------------------------------------------------------
// Commands for the Torrents tab
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn torrent_overview(state: tauri::State<'_, crate::AppState>) -> Result<Vec<Value>, String> {
    Ok(state.torrent.overview().await)
}

#[tauri::command]
pub async fn torrent_details(id: String, state: tauri::State<'_, crate::AppState>) -> Result<Value, String> {
    state.torrent.details(&id).await
}

#[tauri::command]
pub async fn torrent_set_options(
    id: String,
    down_kib: u32,
    up_kib: u32,
    seed_ratio: f64,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    state.torrent.set_options(&id, down_kib, up_kib, seed_ratio).await
}

#[tauri::command]
pub async fn torrent_delete(
    id: String,
    delete_files: bool,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    state.torrent.delete(&id, delete_files).await;
    state.db.delete_download(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_torrent_settings(
    seed_ratio: f64,
    down_kib: u32,
    up_kib: u32,
    state: tauri::State<'_, crate::AppState>,
) -> Result<(), String> {
    crate::net_config::store_torrent_settings(seed_ratio, down_kib, up_kib);
    state.torrent.apply_global().await;
    Ok(())
}

enum FetchedTorrent {
    Magnet(String),
    TorrentBytes(Vec<u8>),
}

/// Fetches an HTTP/HTTPS .torrent URL (e.g. private trackers like torrentbd.com) with optional
/// cookies/headers and follows redirects cleanly — catching magnet: redirects and HTML login walls.
async fn fetch_torrent_or_magnet(
    initial_url: &str,
    cookies: Option<&str>,
    headers: Option<&HashMap<String, String>>,
) -> Result<FetchedTorrent, String> {
    let mut current_url = crate::directory_browser::normalize_http_url(initial_url);

    for _hop in 0..10 {
        let parsed = url::Url::parse(&current_url).map_err(|e| format!("Invalid torrent URL: {}", e))?;
        let is_local = parsed
            .host_str()
            .map(crate::directory_browser::is_private_or_local_host)
            .unwrap_or(false);

        let mut builder = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36")
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none());

        if is_local {
            builder = builder.no_proxy().danger_accept_invalid_certs(true);
        } else {
            builder = builder.proxy(reqwest::Proxy::custom(|_url| {
                crate::net_config::current_proxy().and_then(|p| reqwest::Url::parse(&p).ok())
            }));
        }

        let client = builder.build().map_err(|e| e.to_string())?;
        let mut req = client.get(&current_url);
        if let Some(hdrs) = headers {
            for (k, v) in hdrs {
                if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
                    if let Ok(val) = reqwest::header::HeaderValue::from_str(v) {
                        req = req.header(k, val);
                    }
                }
            }
        }
        if let Some(ck) = cookies {
            if !ck.trim().is_empty() {
                req = req.header("Cookie", ck.trim());
            }
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("Failed to fetch .torrent from {}: {}", current_url, e))?;

        let status = resp.status();
        if status.is_redirection() {
            if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                let loc_trimmed = loc.trim();
                if loc_trimmed.to_ascii_lowercase().starts_with("magnet:") {
                    return Ok(FetchedTorrent::Magnet(loc_trimmed.to_string()));
                }
                current_url = parsed
                    .join(loc_trimmed)
                    .map(|u| u.to_string())
                    .unwrap_or_else(|_| loc_trimmed.to_string());
                continue;
            }
        }

        if !status.is_success() {
            return Err(format!("Tracker returned HTTP {} while downloading .torrent", status));
        }

        let bytes = resp.bytes().await.map_err(|e| format!("Failed reading .torrent response: {}", e))?.to_vec();
        let trimmed_start = bytes.iter().position(|b| !b.is_ascii_whitespace()).map(|i| &bytes[i..]).unwrap_or(&bytes);

        if trimmed_start.starts_with(b"<!DOCTYPE")
            || trimmed_start.starts_with(b"<html")
            || trimmed_start.starts_with(b"<HTML")
            || trimmed_start.starts_with(b"<head")
        {
            return Err(
                "This link returned a web/login page instead of a .torrent file. For private trackers like torrentbd.com, paste your browser Cookie under Advanced Options or download the .torrent file first and open it in NOVA."
                    .to_string(),
            );
        }

        if !bytes.starts_with(b"d") {
            return Err("Downloaded response is not a valid bencoded .torrent file.".to_string());
        }

        return Ok(FetchedTorrent::TorrentBytes(bytes));
    }

    Err("Too many redirects while fetching .torrent file".to_string())
}
