# NOVA Download Manager

A fast, multi-connection download manager for **Windows** and **Android**, built with **Rust, Tauri 2, React, TypeScript, and Kotlin**.

---

## Key Features

- **Multi-Connection Acceleration:** Parallel HTTP/HTTPS range segmentation (up to 32 threads), resumable transfers, and queue scheduling.
- **Smart Filename & Protocol Resolution:** Automatically detects URLs, `Content-Disposition` (`filename*=` / RFC 5987), MIME extensions, redirects, and query parameters across file hosts and CDN workers.
- **Network & Local Directory Browsing:** Full support for **HTTP/HTTPS**, **FTP/FTPS**, **SFTP**, **HLS/DASH**, **Magnet/Torrents**, and remote directory indexes (including local LAN and **BDIX** servers).
- **Browser Integration & Stream Capture:** Native messaging host and companion extensions for Chromium (**Chrome, Edge, Brave, Opera, Opera GX, Vivaldi, Chromium**) and Gecko (**Firefox, Zen, LibreWolf, Floorp, Waterfox**) with smart download interception, embedded stream detection (resolution, format, and bitrate), and `yt-dlp` extraction across 1,800+ video sites.
- **Dedicated Android Interface:** Mobile-first card layout with segmented status tabs, floating quick-add bottom sheet, touch-friendly BDIX/FTP folder browser, and Android Share integration.
- **Crystal Liquid Glass Theme:** Frosted-glass dark and light themes with customizable backdrop blur and localization across 15 languages.

---

## Installation

### Windows (x64)
1. Download `NOVA.Download.Manager_<version>_x64-setup.exe` from the [Releases](https://github.com/artyasif19/NOVA-Download-Manager/releases) page.
2. Run the installer. NOVA automatically configures its native messaging host for supported desktop browsers.

### Android (APK)
1. Download `NOVA.Download.Manager_<version>_android.apk` from the [Releases](https://github.com/artyasif19/NOVA-Download-Manager/releases) page.
2. Install the APK on your Android device (allow installation from unknown sources if prompted) and grant storage permission for saving downloads.

### Browser Extension Setup
Modern desktop browsers block unverified external extensions from auto-enabling silently outside their official stores. Once NOVA is installed on Windows:
- Open **Browser Bridge** inside NOVA and click **Launch** next to your browser (with existing windows of that browser closed), **or**
- Enable **Developer mode → Load unpacked** on your Chromium browser's extensions page (`chrome://extensions`, `edge://extensions`, `brave://extensions`, `opera://extensions`) using the extension folder opened by NOVA.
- For Firefox-based browsers, install the bundled `.xpi` via **Install Add-on From File** in `about:addons`.

---

## About & Contact

**NOVA Download Manager**  
Developed by **Asif**  
Email: [artyasif19@gmail.com](mailto:artyasif19@gmail.com)
