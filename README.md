# NOVA Download Manager

**A fast, modern download manager for Windows** with browser integration, video-site downloads, torrents and a clean glass-style interface.

Made by [@artyasif19](https://github.com/artyasif19) · Licensed under MIT

> **Status:** early public release (v2.5). It is tested mainly on Windows 11. Please report problems in [Issues](https://github.com/artyasif19/NOVA-Download-Manager/issues).

<!-- Add screenshots here: put images in docs/screenshots/ and link them, for example:
![NOVA main window](docs/screenshots/main.png) -->

## Download

Get the latest installer from the **[Releases page](https://github.com/artyasif19/NOVA-Download-Manager/releases/latest)**:
download `NOVA Download Manager_…_x64-setup.exe`, run it, and follow the wizard.

Windows may show *"Windows protected your PC"* because the installer is not code-signed yet. Click **More info → Run anyway**.

**Requirements:** Windows 10 or 11 (64-bit) with Microsoft Edge WebView2 (already part of Windows 11 and updated Windows 10).

## Features

**Downloads**
- Multi-connection HTTP/HTTPS downloads with pause, resume and automatic categories
- FTP, FTPS and SFTP
- Queue that respects "max concurrent downloads", plus a scheduler
- **Batch download** from a link pattern (`img[001-050].jpg`) or a pasted list of links
- Overall **speed limiter** and **proxy** support (HTTP / SOCKS5)
- Optional shutdown / sleep / exit when all downloads finish

**Video sites** (powered by [yt-dlp](https://github.com/yt-dlp/yt-dlp))
- Paste a link from YouTube, Vimeo, TikTok, Instagram, X and many more
- See **every available resolution** (SD → 8K, fps, HDR, codec, file size) and pick one, or audio only (MP3)
- Built-in player to preview the video and choose the resolution
- yt-dlp can be updated from inside NOVA

**Torrents and magnet links** (powered by [aria2](https://aria2.github.io/))
- A qBittorrent-style **Torrents tab**: progress, seeds, peers, speeds, ETA, ratio, trackers, peers and file list
- Right-click menu: start/stop, remove (with or without files), speed limits, seeding ratio, copy magnet link
- Magnet links are detected from the clipboard and from web pages

**Browser integration**
- Chrome, Edge, Brave and Firefox extensions
- IDM-style *"Download File Info"* pop-up and a live progress window (speed meter, connections, ping)
- Floating **Download** button on videos, with a list of resolutions

**Comfort**
- Tray icon with quick actions, start with Windows, clipboard link detection
- Dark, Light and **Liquid Glass** themes, gradients, custom colours and your own background picture
- Internet speed test with ping and jitter ratings
- In-app updates from GitHub Releases

## Browser extension (one-time setup)

NOVA installs its extensions to `%LOCALAPPDATA%\NOVA\extension\`.
Open NOVA → **Browser Bridge** tab → *Quick setup*, or:

1. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`)
2. Turn on **Developer mode**
3. Click **Load unpacked** and choose `%LOCALAPPDATA%\NOVA\extension\chrome`

Firefox: open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → choose `manifest.json` in `%LOCALAPPDATA%\NOVA\extension\firefox` (repeat after restarting Firefox).

## Build from source

Requirements: Node.js 20+, Rust (stable, MSVC toolchain) and the Tauri 2 prerequisites for Windows.

```bash
npm ci
npm run tauri dev        # development
npm run tauri build      # installer in src-tauri/target/release/bundle/nsis
```

The video, ffmpeg and torrent tools are not stored in git. For a local build, put these files in `src-tauri/binaries/`:
`yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe`, `aria2c.exe`, and `nova_host.exe` (built with `cargo build --release --bin nova_host`), and copy `extension/chrome` and `extension/firefox` to `src-tauri/ext-chrome` and `src-tauri/ext-firefox`.
The GitHub Actions workflow in `.github/workflows/build-windows.yml` does all of this automatically.

### Publishing a release

1. Change the version in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` (they must match)
2. Optionally write `release/NOTES-vX.Y.Z.md` with the release notes
3. Commit, then create and push the tag `vX.Y.Z`

The workflow builds the installer and publishes the GitHub Release. Installed copies of NOVA then offer the update.

## Built with

Tauri 2 (Rust) · React 19 + TypeScript · Vite · Tailwind CSS · SQLite · reqwest / tokio · yt-dlp · FFmpeg · aria2

Third-party licenses: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Responsible use

NOVA is a tool. Only download content you own or have permission to save, and respect the terms of the websites you use. Video downloads from sites that forbid it, protected (DRM) streams and copyrighted torrents are the user's responsibility. DRM-protected videos are not supported.

## License

MIT — see [LICENSE](LICENSE). Bundled tools keep their own licenses (see the notices file).
