## NOVA Download Manager v2.6.3

### Android Fixes & Improvements
- **Fixed Download Flickering & False "Failed to fetch" Error:** Resolved an issue where the browser preview worker ran concurrently alongside the native Android transfer engine, eliminating UI card flickering, false `Failed to fetch` errors on active transfers, and file-open path separators on Android.
- **Native FTP & Directory Support (`ftp://`):** Added full native Android FTP directory browsing (`LIST`), size probing (`SIZE`), passive mode (`PASV`), and binary stream downloads (`RETR`) alongside BDIX/HTTP servers.
- **Improved CDN, Redirect & File Host Reliability:** Preserved origin `Referer` headers across cross-domain CDN redirects, added `Accept-Encoding: identity` header handling for accurate size/range probes, and added automatic retry recovery for unstable streams and file hosts.
- **Social Share & Media Selection (Instagram, Facebook, Threads, X, TikTok, Reddit, YouTube):** Sharing or pasting a social/media post link into NOVA automatically extracts available **Video**, **Photo**, and **Audio** streams and prompts you to choose what to download.
- **Torrents & `.torrent` / Magnet Handling:** Added clean Android handling for `.torrent` files and `magnet:` URIs without unhandled command errors.
- **Accurate File-Type Icons:** Distinct visual badges and icons for **APK**, **Video** (`MP4`/`MKV`), **Audio** (`MP3`/`FLAC`/`M4A`), **Archives** (`ZIP`/`RAR`/`7Z`/`ISO`), **Images**, **Documents** (`PDF`/`DOC`), **Installers**, and **Torrents** across both Mobile and Desktop.

### Downloads
- **Windows (x64 Installer):** `NOVA.Download.Manager_2.6.3_x64-setup.exe`
- **Android (APK):** `NOVA.Download.Manager_2.6.3_android.apk`

---
Developed by **Asif** · [artyasif19@gmail.com](mailto:artyasif19@gmail.com)
