# NOVA Download Manager

**A fast, modern, ad-free download manager for Windows** featuring multi-connection acceleration, Crystal Liquid Glass UI, smart browser stream sniffing, BDIX/FTP directory browsing, torrents, and a built-in multi-language pack.

Developed by **Asif** ([@artyasif19](https://github.com/artyasif19)) · Contact: `artyasif19@gmail.com` · Licensed under MIT

> **Note:** Built for **Windows 10 & Windows 11 (64-bit)** using Microsoft Edge WebView2 (already pre-installed on Windows 11 and updated Windows 10). Report bugs or feedback in [Issues](https://github.com/artyasif19/NOVA-Download-Manager/issues).

---

## Download & Install

Grab the latest **Windows installer (`.exe`)** or **Android Mobile app (`.apk`)** from the **[Releases page](https://github.com/artyasif19/NOVA-Download-Manager/releases/latest)**:
* **Windows 10/11 (64-bit):** Download `NOVA.Download.Manager_..._x64-setup.exe` and run it *(if Windows SmartScreen shows "Windows protected your PC", click **More info → Run anyway**)*.
* **Android Mobile (Android 7.0+):** Download `NOVA.Download.Manager_..._android.apk`, allow installing from your browser/Files app, and open **NOVA** — supports **Share → NOVA** from Chrome/Android browsers, multi-connection HTTP/HTTPS downloads, Google Drive/CDN resolution, BDIX folder browsing, and HLS `.m3u8` streams saved straight to **Downloads/NOVA**.

---

## Highlights

### High-Speed & Multi-Protocol Downloads
* **Unified Auto-Detect Input:** Paste HTTP, HTTPS, FTP, FTPS, SFTP, BDIX (`172.16.50.7/...`), Torrent/Magnet, or video links into one box — NOVA detects the protocol automatically (even without `http://`).
* **Multi-Segment Acceleration & Resilience:** Split downloads across up to 32 parallel connections with pause/resume, SHA-256 verification, proxy bypass for LAN/BDIX servers, Google Drive confirmation handling, CDN redirect resolution, and automatic single-stream fallback when CDNs disallow `Range`.
* **Remote Directory Browser:** Browse HTTP/BDIX and FTP/FTPS folder listings directly inside NOVA and queue selected files.
* **Bulk Management:** Multi-select (`Shift+Click`, `Ctrl+A`, `Delete`), **Delete Marked**, **Delete All Unfinished**, speed limiter, queue scheduler, and post-download actions (Sleep / Shutdown / Exit).

### Video Grabber & Smart Browser Extension
* **1,800+ Supported Sites** (powered by [yt-dlp](https://github.com/yt-dlp/yt-dlp) & FFmpeg): YouTube, Instagram, Threads, X/Twitter, Facebook, TikTok, Vimeo, Twitch, and more.
* **IDM-Style Network Stream Sniffer:** Intercepts background `.m3u8` / `.mpd` / progressive video streams on embedded players with bitrate (`kbps`), resolution, codec, estimated size, and `Referer`/cookie forwarding.
* **Right-Click "Force Download with NOVA":** Right-click links, custom download buttons, media players, or overlays on web portals and streaming hosts to send directly to NOVA's confirmation dialog.
* **One-Click Multi-Browser Setup:** Automatically stages unpacked Chromium extensions and signed/packaged Firefox extensions across Chrome, Edge, Brave, Opera, Vivaldi, Arc, Comet, Helium, Firefox, Floorp, Zen, and LibreWolf.

### Torrents & Magnet Links
* Built-in **Torrents tab** powered by [aria2](https://aria2.github.io/) with peers, trackers, files, seeding ratio, bandwidth limits, clipboard magnet capture, and browser cookie forwarding (supports private trackers such as TorrentBD).

### Crystal Liquid Glass & Languages
* **Themes:** **Crystal Liquid Glass (Light & Dark, iOS style)**, **Liquid Blur**, **Liquid Glass**, **Light**, and **Dark**, with drifting ambient orbs, live blur slider, background styles, custom colors, or your own wallpaper.
* **Multi-Language Pack:** Built-in support for **English**, **বাংলা (বাংলাদেশ)**, **Tagalog (Pilipinas)**, and 12 additional languages (`es`, `hi`, `id`, `ar`, `pt`, `fr`, `de`, `ja`, `zh`, `ru`, `tr`, `vi`).

---

## Browser Extension Setup (One-Time)

NOVA stages unpacked/packaged extensions at `%LOCALAPPDATA%\NOVA\extension\`. Open **Browser Bridge** inside NOVA, or load manually:
* **Chromium (Chrome / Edge / Brave / Opera / Vivaldi):** Open `chrome://extensions` (or `edge://extensions`), enable **Developer mode**, click **Load unpacked**, and select `%LOCALAPPDATA%\NOVA\extension\chrome`.
* **Firefox / Floorp / Zen:** Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `manifest.json` in `%LOCALAPPDATA%\NOVA\extension\firefox` (or install `nova-firefox.xpi`).

---

## Build from Source

Requirements: Node.js 20+, Rust (stable MSVC toolchain), and Windows Tauri 2 prerequisites.

```bash
npm ci
npm run tauri dev        # Development mode
npm run tauri build      # Build Windows NSIS installer
```

GitHub Actions (`.github/workflows/build-windows.yml`) automatically runs `npm run lint`, `npm test`, downloads `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `aria2c.exe`, builds `nova_host.exe` + the NSIS setup `.exe`, and publishes a GitHub Release whenever a `v*` tag matching `tauri.conf.json` and `Cargo.toml` is pushed.

---

## License & Notices

MIT License — see [LICENSE](LICENSE). Bundled third-party tools retain their respective licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). Please use NOVA responsibly and only download content you have permission to save.
