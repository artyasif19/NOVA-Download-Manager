## NOVA Download Manager v2.6.2

### Stability & Engine Fixes
- **Browser Interception Flood Protection:** Added strict native dialog caps, per-burst rate limiting, URL cooldowns, and background-download noise filtering so browser startup or background cache syncs can no longer trigger repeated popup windows.
- **Accurate Filename & Extension Detection (`filecr.com` & File Hosts):** Improved case-insensitive `Content-Disposition` (`filename*=` / `filename=`), query parameter filename parsing, MIME fallback mapping, and HTTP `Range: bytes=0-0` header inspection when servers omit headers on `HEAD` requests.
- **Video & Extension Reliability:** Resolved YouTube `yt-dlp` extraction errors caused by partial document cookies, fixed SPA navigation metadata caching so video titles, formats, sizes, and bitrates update cleanly on every video page, and improved Windows Registry app path detection for **Chrome, Edge, Brave, Opera, Opera GX, and Firefox**.

### Android Mobile Redesign
- **Redesigned Mobile Experience (APK):** Replaced desktop-scaled controls with a dedicated mobile interface inspired by modern download clients:
  - Clean header with active transfer speed indicator and quick theme toggle
  - Segmented status filters (**All**, **Active**, **Done**) and spacious floating task cards
  - Bottom **+** quick-add sheet with one-tap clipboard paste, automatic file probing, and thread selector
  - Dedicated **Browse** tab for touch-friendly **BDIX / HTTP / FTP** folder navigation
  - Clean **Settings** and **About** cards

### Downloads
- **Windows (x64 Installer):** `NOVA.Download.Manager_2.6.2_x64-setup.exe`
- **Android (APK):** `NOVA.Download.Manager_2.6.2_android.apk`

> **Note on Browser Extensions:** Desktop browsers require one-time user confirmation for local extensions outside their web stores. Open **Browser Bridge** in NOVA after updating, reload your extension, or use **Developer mode → Load unpacked** in your browser's extensions page.

---
Developed by **Asif** · [artyasif19@gmail.com](mailto:artyasif19@gmail.com)
