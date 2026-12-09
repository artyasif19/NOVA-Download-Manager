# Third-party notices

NOVA Download Manager is MIT licensed. The installer also contains separate programs and libraries that keep their own licenses.

| Component | Used for | License | Source |
| :-- | :-- | :-- | :-- |
| yt-dlp | video-site downloads | Unlicense (public domain) | https://github.com/yt-dlp/yt-dlp |
| FFmpeg (LGPL build by BtbN / yt-dlp builds) | merging video and audio, MP3 conversion | LGPL-2.1+ | https://ffmpeg.org · https://github.com/BtbN/FFmpeg-Builds |
| aria2 | torrent and magnet downloads | GPL-2.0-or-later | https://github.com/aria2/aria2 |
| Tauri | application framework | MIT or Apache-2.0 | https://tauri.app |
| React, Vite, Tailwind CSS, Lucide icons | user interface | MIT / ISC | see `package.json` |
| Rust crates (tokio, reqwest, rusqlite, serde, …) | engine | mostly MIT or Apache-2.0 | see `src-tauri/Cargo.toml` |

yt-dlp, FFmpeg and aria2 are separate executables that NOVA starts as their own programs; NOVA does not link them into its own code. Their complete source code is available at the links above. To use a different build, replace the matching `.exe` in the `binaries` folder of the NOVA installation.

NOVA is not affiliated with Google/YouTube, Tonec (Internet Download Manager), qBittorrent or any other product named in the app or documentation. Product names belong to their owners.
