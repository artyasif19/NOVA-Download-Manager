## NOVA Download Manager v2.6.0

A fast, modern, ad-free Windows download manager built with **Rust, Tauri 2, React & TypeScript** — featuring a new **Crystal Liquid Glass** theme, **multi-language pack** (including **Bangla / Bangladesh** & **Tagalog / Philippines**), **IDM-style stream sniffing & right-click Force Download**, **BDIX/FTP directory browsing**, and **Torrents**.

Developed by **Asif** · Support: **artyasif19@gmail.com**

---

### What's New in v2.6.0
* **Crystal Liquid Glass & Soft Liquid Blur Themes:** iOS 27-inspired refractive crystal glass (Light & Dark), floating rounded panels, drifting ambient blur orbs, live blur slider, and a 1-click theme switcher button in the title bar.
* **Welcome Screen & Clean About:** Startup welcome greeting with instant language selection + updated Developer & Support card (`artyasif19@gmail.com`).
* **Main Language Pack:** Full UI translations for **English**, **বাংলা (বাংলাদেশ)**, and **Tagalog (Pilipinas)**, plus 12 additional languages (`es`, `hi`, `id`, `ar`, `pt`, `fr`, `de`, `ja`, `zh`, `ru`, `tr`, `vi`).
* **Right-Click "Force Download with NOVA" & Stream Sniffer:**
  * Captures background `.m3u8`, `.mpd`, progressive MP4, and `googlevideo` streams with `Referer` / `Origin` / browser cookies and full resolution, bitrate (`kbps`), and size listings.
  * Right-click anywhere — including custom JS download buttons and video player overlays — and pick **Download with NOVA** or **Force Download with NOVA** to confirm and download.
  * Resolves Google Drive (`drive.usercontent.google.com`) virus-scan confirmations, file portal interstitial redirects (FileCR/mirrors), and automatically falls back cleanly on CDNs that reject segmented `Range` transfers.
* **BDIX, FTP & Torrent Improvements:** Built-in HTTP/FTP directory browser (`http://172.16.50.7/`, scheme-less links), proxy bypass for LAN/BDIX IPs, cookie support for private trackers like `torrentbd.com`, unified auto-detect Add Download dialog, and bulk cleanup actions (**Delete Marked**, **Delete All Unfinished**).

### Quick Install
1. Download **`NOVA Download Manager_2.6.0_x64-setup.exe`** below and run it *(if Windows SmartScreen shows "Windows protected your PC", click **More info → Run anyway**)*.
2. After installing, load or reload the included browser extension from **Browser Bridge → Quick Setup** (supports Chrome, Edge, Brave, Opera, Vivaldi, Firefox, and more).
