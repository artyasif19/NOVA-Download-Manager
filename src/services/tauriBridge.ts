/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 * NOVA Download Manager - Official Tauri 2 IPC & Web Preview Bridge
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, UnlistenFn } from '@tauri-apps/api/event';
import { DownloadItem } from '../types/download';
import { mapDownloadItemToRustRequest, RustDownloadRequest } from './tauriAdapter';
import { normalizeSmartUrl } from './protocolParser';

export { mapDownloadItemToRustRequest };
export type { RustDownloadRequest };

/**
 * Checks if the application is running inside a Tauri 2 native desktop webview.
 * Tauri 2 injects __TAURI_INTERNALS__ on window.
 */
export function isTauriEnvironment(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

/**
 * Checks if the application is running inside the native NOVA Android APK WebView bridge.
 */
export function isAndroidEnvironment(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).NovaAndroid);
}

export function isNativeEngineEnvironment(): boolean {
  return isTauriEnvironment() || isAndroidEnvironment();
}

export function takeAndroidSharedUrl(): string | null {
  try {
    const bridge = (window as any).NovaAndroid;
    const raw = bridge?.takeSharedUrl?.();
    return raw && String(raw).trim() ? String(raw).trim() : null;
  } catch {
    return null;
  }
}

export interface NativeDownloadRecord {
  id: string;
  url: string;
  filename: string;
  directory: string;
  total_bytes: number;
  downloaded_bytes: number;
  status: string;
  category: string;
  protocol: string;
  supports_range: boolean;
  etag?: string | null;
  mime_type?: string | null;
  date_added: number;
  date_finished?: number | null;
  sha256_expected?: string | null;
  sha256_calculated?: string | null;
  segments_count: number;
  priority: string;
  error_message?: string | null;
}

export interface NativeProgressPayload {
  id: string;
  eta_seconds?: number;
  filename?: string | null;
  downloaded_bytes: number;
  total_bytes: number;
  speed_bytes_sec: number;
  segments: {
    id: number;
    start_byte: number;
    end_byte: number;
    downloaded_bytes: number;
    speed_bytes_sec: number;
    is_finished: boolean;
  }[];
}

export interface NativeCompletedPayload {
  id: string;
  filename?: string | null;
  total_bytes: number;
  sha256_calculated?: string | null;
  file_path: string;
}

export interface NativeErrorPayload {
  id: string;
  error: string;
}

export interface NativeStatusPayload {
  id: string;
  status: string;
}

/**
 * Subscribes to live native Tauri events from the Rust download engine.
 * Automatically cleans up all event listeners when unlisten is invoked.
 */
export async function setupNativeDownloadListeners(callbacks: {
  onProgress?: (payload: NativeProgressPayload) => void;
  onCompleted?: (payload: NativeCompletedPayload) => void;
  onError?: (payload: NativeErrorPayload) => void;
  onStatusChanged?: (payload: NativeStatusPayload) => void;
}): Promise<() => void> {
  if (isAndroidEnvironment()) {
    const onProg = (e: Event) => callbacks.onProgress?.((e as CustomEvent<NativeProgressPayload>).detail);
    const onComp = (e: Event) => callbacks.onCompleted?.((e as CustomEvent<NativeCompletedPayload>).detail);
    const onErr = (e: Event) => callbacks.onError?.((e as CustomEvent<NativeErrorPayload>).detail);
    const onStat = (e: Event) => callbacks.onStatusChanged?.((e as CustomEvent<NativeStatusPayload>).detail);
    if (callbacks.onProgress) window.addEventListener('nova-android-progress', onProg);
    if (callbacks.onCompleted) window.addEventListener('nova-android-completed', onComp);
    if (callbacks.onError) window.addEventListener('nova-android-error', onErr);
    if (callbacks.onStatusChanged) window.addEventListener('nova-android-status', onStat);
    return () => {
      window.removeEventListener('nova-android-progress', onProg);
      window.removeEventListener('nova-android-completed', onComp);
      window.removeEventListener('nova-android-error', onErr);
      window.removeEventListener('nova-android-status', onStat);
    };
  }

  if (!isTauriEnvironment()) {
    return () => {};
  }

  const unlistens: UnlistenFn[] = [];
  try {
    if (callbacks.onProgress) {
      unlistens.push(await listen<NativeProgressPayload>('download-progress', (e) => callbacks.onProgress!(e.payload)));
    }
    if (callbacks.onCompleted) {
      unlistens.push(await listen<NativeCompletedPayload>('download-completed', (e) => callbacks.onCompleted!(e.payload)));
    }
    if (callbacks.onError) {
      unlistens.push(await listen<NativeErrorPayload>('download-error', (e) => callbacks.onError!(e.payload)));
    }
    if (callbacks.onStatusChanged) {
      unlistens.push(await listen<NativeStatusPayload>('download-status-changed', (e) => callbacks.onStatusChanged!(e.payload)));
    }
  } catch (err) {
    console.warn('[NOVA Tauri] Failed to register native event listeners:', err);
  }

  return () => {
    unlistens.forEach((u) => u());
  };
}

function mapRecordToDownloadItem(rec: NativeDownloadRecord | any): DownloadItem {
  return {
    id: rec.id,
    url: rec.url,
    filename: rec.filename,
    directory: rec.directory || 'C:\\Downloads',
    totalBytes: rec.total_bytes ?? rec.totalBytes ?? 0,
    downloadedBytes: rec.downloaded_bytes ?? rec.downloadedBytes ?? 0,
    speed: 0,
    status: (rec.status as any) || 'queued',
    category: (rec.category as any) || 'documents',
    segmentsCount: rec.segments_count ?? rec.segmentsCount ?? 8,
    segments: rec.segments || [],
    supportsRange: rec.supports_range ?? rec.supportsRange ?? true,
    etag: rec.etag ?? null,
    mimeType: rec.mime_type ?? rec.mimeType ?? null,
    dateAdded: rec.date_added ?? rec.dateAdded ?? Date.now(),
    dateFinished: rec.date_finished ?? rec.dateFinished ?? null,
    sha256Expected: rec.sha256_expected ?? rec.sha256Expected ?? null,
    sha256Calculated: rec.sha256_calculated ?? rec.sha256Calculated ?? null,
    priority: (rec.priority as any) || 'normal',
    errorMessage: rec.error_message ?? rec.error ?? null,
  };
}

/**
 * Invoke native Tauri command if in desktop environment.
 * CRITICAL: In native desktop mode, NEVER fall back to relative REST endpoints.
 * All errors from the native Rust engine are propagated directly to the UI.
 */
export async function invokeCommand<T>(cmd: string, args?: Record<string, any>): Promise<T> {
  // Normalize payload for start_download to ensure Rust snake_case destination_path
  let normalizedArgs = args;
  if (cmd === 'start_download' && args?.request) {
    const rawReq = args.request;
    if (rawReq.destination_path === undefined && rawReq.directory !== undefined) {
      normalizedArgs = { ...args, request: mapDownloadItemToRustRequest(rawReq) };
    }
  }

  if (isTauriEnvironment()) {
    // Direct native Tauri 2 IPC invocation
    try {
      const res = await invoke<any>(cmd, normalizedArgs);
      if (cmd === 'get_download_item') {
        return (res ? mapRecordToDownloadItem(res) : null) as T;
      }
      if (cmd === 'get_all_downloads') {
        return (Array.isArray(res) ? res.map(mapRecordToDownloadItem) : []) as T;
      }
      return res as T;
    } catch (err: any) {
      console.error(`[NOVA Native Engine Error] Command '${cmd}' failed:`, err);
      // Propagate the actual error without falling back to web endpoints
      throw new Error(typeof err === 'string' ? err : err?.message || `Native command '${cmd}' failed`);
    }
  }

  if (isAndroidEnvironment()) {
    const bridge = (window as any).NovaAndroid;
    switch (cmd) {
      case 'probe_target_url': {
        const raw = bridge.probeUrl(
          String(normalizedArgs?.url || ''),
          JSON.stringify(normalizedArgs?.headers || {}),
          String(normalizedArgs?.cookies || '')
        );
        const parsed = JSON.parse(raw || '{}');
        if (parsed.error) throw new Error(parsed.error);
        return parsed as T;
      }
      case 'start_download': {
        const req = normalizedArgs?.request || {};
        const res = bridge.startDownload(JSON.stringify(req));
        const parsed = JSON.parse(res || '{}');
        if (parsed.error) throw new Error(parsed.error);
        return (parsed.id || req.id) as T;
      }
      case 'start_video_download': {
        const req = normalizedArgs?.request || {};
        const res = bridge.startVideoDownload(JSON.stringify(req));
        const parsed = JSON.parse(res || '{}');
        if (parsed.error) throw new Error(parsed.error);
        return (parsed.id || req.id) as T;
      }
      case 'start_torrent': {
        const req = normalizedArgs?.request || {};
        const res = bridge.startTorrent(JSON.stringify(req));
        const parsed = JSON.parse(res || '{}');
        if (parsed.error) throw new Error(parsed.error);
        return (parsed.id || req.id) as T;
      }
      case 'pause_download':
        bridge.pauseDownload(String(normalizedArgs?.id || ''));
        return undefined as T;
      case 'resume_download':
        bridge.resumeDownload(String(normalizedArgs?.id || ''));
        return undefined as T;
      case 'cancel_download':
        bridge.cancelDownload(String(normalizedArgs?.id || ''));
        return undefined as T;
      case 'delete_download_item':
        bridge.deleteDownloads(JSON.stringify([String(normalizedArgs?.id || '')]));
        return undefined as T;
      case 'get_all_downloads': {
        const rawList = JSON.parse(bridge.getAllDownloadsJson?.() || '[]');
        return (Array.isArray(rawList) ? rawList.map(mapRecordToDownloadItem) : []) as T;
      }
      case 'open_file':
      case 'reveal_file':
        bridge.openFile(String(normalizedArgs?.path || ''));
        return undefined as T;
      case 'open_url':
        bridge.openExternalUrl?.(String(normalizedArgs?.url || ''));
        return undefined as T;
      case 'queue_download':
        return String(normalizedArgs?.request?.id || '') as T;
      default:
        throw new Error(`Android command not supported: ${cmd}`);
    }
  }

  // Pure Web Browser Preview Mode ONLY (via local Express server.ts during dev/preview)
  switch (cmd) {
    case 'probe_target_url': {
      const res = await fetch('/api/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: args?.url }),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || errJson.reason || `Probe failed with status ${res.status}`);
      }
      return await res.json();
    }
    case 'start_download': {
      const res = await fetch('/api/downloads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args?.request || {}),
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || errJson.reason || `Start download failed with status ${res.status}`);
      }
      const json = await res.json();
      return json.id as T;
    }
    case 'pause_download': {
      const res = await fetch(`/api/downloads/${args?.id}/pause`, { method: 'POST' });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || `Pause failed with status ${res.status}`);
      }
      return undefined as T;
    }
    case 'resume_download': {
      const res = await fetch(`/api/downloads/${args?.id}/resume`, { method: 'POST' });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || `Resume failed with status ${res.status}`);
      }
      return undefined as T;
    }
    case 'cancel_download': {
      const res = await fetch(`/api/downloads/${args?.id}/cancel`, { method: 'POST' });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || `Cancel failed with status ${res.status}`);
      }
      return undefined as T;
    }
    case 'delete_download_item': {
      const res = await fetch(`/api/downloads/${args?.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(errJson.error || `Delete failed with status ${res.status}`);
      }
      return undefined as T;
    }
    case 'get_download_item': {
      const res = await fetch(`/api/downloads/${args?.id}`);
      if (res.status === 404) return null as T;
      if (!res.ok) throw new Error(`Fetch failed with status ${res.status}`);
      const raw = await res.json();
      return mapRecordToDownloadItem(raw) as T;
    }
    case 'get_all_downloads': {
      const res = await fetch('/api/downloads');
      if (!res.ok) throw new Error(`Fetch all failed with status ${res.status}`);
      const rawList = await res.json();
      return (rawList || []).map(mapRecordToDownloadItem) as T;
    }
    default:
      throw new Error(`Unrecognized command: ${cmd}`);
  }
}

/**
 * Fetch full download history/queue from actual engine state.
 * In desktop mode: uses native invoke('get_all_downloads').
 * In dev preview mode: uses /api/downloads.
 */
export async function fetchAllDownloads(): Promise<DownloadItem[]> {
  if (isAndroidEnvironment()) {
    try {
      const raw = (window as any).NovaAndroid.getAllDownloadsJson?.();
      const list = JSON.parse(raw || '[]');
      return Array.isArray(list) ? list.map(mapRecordToDownloadItem) : [];
    } catch {
      return [];
    }
  }

  if (isTauriEnvironment()) {
    try {
      const records = await invoke<NativeDownloadRecord[]>('get_all_downloads');
      if (!Array.isArray(records)) return [];
      return records.map(mapRecordToDownloadItem);
    } catch (err) {
      console.error('[NOVA Native] Failed to fetch downloads from native SQLite engine:', err);
      throw err;
    }
  }

  // Web preview mode
  try {
    const res = await fetch('/api/downloads');
    if (!res.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    return list.map(mapRecordToDownloadItem);
  } catch (err) {
    console.warn('[NOVA Web Preview] Failed to fetch downloads:', err);
    return [];
  }
}


/**
 * Opens the native Windows folder picker. Returns the chosen folder, or null if cancelled
 * (or when not running inside the desktop app).
 */
export async function pickFolder(title = 'Select download folder'): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  try {
    const res = await invoke<string | string[] | null>('plugin:dialog|open', {
      options: { directory: true, multiple: false, title },
    });
    if (!res) return null;
    return Array.isArray(res) ? res[0] ?? null : res;
  } catch (err) {
    console.error('Folder picker failed:', err);
    return null;
  }
}

/** The real Downloads folder joined with "NOVA" (desktop & Android). */
export async function getNativeDefaultFolder(): Promise<string | null> {
  if (isAndroidEnvironment()) {
    try {
      return (window as any).NovaAndroid.getDefaultDownloadDir?.() || null;
    } catch {
      return null;
    }
  }
  if (!isTauriEnvironment()) return null;
  try {
    const { downloadDir, join } = await import('@tauri-apps/api/path');
    return await join(await downloadDir(), 'NOVA');
  } catch (err) {
    console.error('Could not resolve Downloads folder:', err);
    return null;
  }
}


// ---------------------------------------------------------------------------
// Video format probing, browser-extension setup, autostart (desktop app only)
// ---------------------------------------------------------------------------

export interface VideoFormatInfo {
  id: string;
  height: number;
  width: number;
  fps: number;
  hdr: boolean;
  ext: string;
  vcodec: string;
  tbr?: number;
  size: number;
  size_estimated: boolean;
  has_audio: boolean;
}

export interface VideoInfo {
  title: string;
  uploader: string;
  duration: number;
  thumbnail: string;
  formats: VideoFormatInfo[];
  preview_url: string | null;
  best_audio_size: number;
  resolved_url?: string | null;
}

export async function probeVideo(
  url: string,
  cookiesBrowser?: string,
  cookies?: string,
  headers?: Record<string, string>,
  referer?: string
): Promise<VideoInfo> {
  return invoke<VideoInfo>('probe_video', {
    url,
    cookiesBrowser: cookiesBrowser && cookiesBrowser !== 'none' ? cookiesBrowser : null,
    cookies: cookies && cookies.trim() ? cookies.trim() : null,
    headers: headers && Object.keys(headers).length > 0 ? headers : null,
    referer: referer && referer.trim() ? referer.trim() : null,
  });
}

export interface DirectoryEntry {
  name: string;
  url: string;
  is_dir: boolean;
  size_bytes?: number | null;
  size_label?: string | null;
  extension?: string | null;
}

export interface DirectoryListing {
  current_url: string;
  parent_url?: string | null;
  protocol: string;
  entries: DirectoryEntry[];
  total_files: number;
  total_dirs: number;
}

export async function browseRemoteDirectory(
  url: string,
  options?: {
    headers?: Record<string, string>;
    cookies?: string;
    username?: string;
    password?: string;
  }
): Promise<DirectoryListing> {
  if (isAndroidEnvironment()) {
    const raw = (window as any).NovaAndroid.browseDirectory(
      url,
      JSON.stringify(options?.headers || {}),
      String(options?.cookies || '')
    );
    const parsed = JSON.parse(raw || '{}');
    if (parsed.error) throw new Error(parsed.error);
    return parsed as DirectoryListing;
  }
  return invoke<DirectoryListing>('browse_remote_directory', {
    url,
    headers: options?.headers ?? null,
    cookies: options?.cookies ?? null,
    username: options?.username ?? null,
    password: options?.password ?? null,
  });
}

export async function deleteDownloadsBatch(ids: string[]): Promise<number> {
  if (isAndroidEnvironment()) {
    try {
      (window as any).NovaAndroid.deleteDownloads?.(JSON.stringify(ids));
    } catch {}
    return ids.length;
  }
  if (!isTauriEnvironment()) return ids.length;
  return invoke<number>('delete_downloads_batch', { ids });
}

export async function deleteDownloadsByFilter(filter: 'unfinished' | 'completed' | 'paused_failed' | 'all'): Promise<string[]> {
  if (isAndroidEnvironment()) {
    try {
      const raw = (window as any).NovaAndroid.deleteByFilter?.(filter);
      return JSON.parse(raw || '[]');
    } catch {
      return [];
    }
  }
  if (!isTauriEnvironment()) return [];
  return invoke<string[]>('delete_downloads_by_filter', { filter });
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return invoke<string>('compute_file_sha256', { filePath });
}

export async function getDiskFreeSpace(path: string): Promise<number | null> {
  if (isAndroidEnvironment()) {
    try {
      const b = Number((window as any).NovaAndroid.getFreeSpaceBytes?.() || 0);
      return b > 0 ? b : null;
    } catch {
      return null;
    }
  }
  if (!isTauriEnvironment() || !path) return null;
  try {
    return await invoke<number>('get_disk_free_space', { path });
  } catch {
    return null;
  }
}

export interface ExtensionInfo {
  chrome_dir: string;
  firefox_dir: string;
  firefox_xpi: string;
  chrome_ready: boolean;
  firefox_ready: boolean;
  host_ready: boolean;
  installed_browsers?: string[];
}

export async function getExtensionInfo(): Promise<ExtensionInfo | null> {
  if (!isTauriEnvironment()) return null;
  try {
    return await invoke<ExtensionInfo>('get_extension_info');
  } catch (err) {
    console.error('Extension info failed:', err);
    return null;
  }
}

export async function openFolder(path: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke('open_folder', { path });
}

export async function openBrowserExtensions(browser: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke('open_browser_extensions', { browser });
}

export async function launchBrowserWithExtension(browser: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke('launch_browser_with_extension', { browser });
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    await invoke('set_autostart', { enabled });
  } catch (err) {
    console.error('Autostart change failed:', err);
  }
}

/** Human label for a resolution: 2160 -> "4K", 1440 -> "2K", 1080 -> "Full HD", ... */
export function resolutionName(height: number): string {
  if (height >= 4320) return '8K';
  if (height >= 2160) return '4K';
  if (height >= 1440) return '2K';
  if (height >= 1080) return 'Full HD';
  if (height >= 720) return 'HD';
  return 'SD';
}


// ---------------------------------------------------------------------------
// Clipboard, torrent files and link detection
// ---------------------------------------------------------------------------

/** Text currently on the clipboard (desktop app only; '' when unavailable) */
export async function readClipboardText(): Promise<string> {
  if (!isTauriEnvironment()) return '';
  try {
    const r: any = await invoke('plugin:clipboard-manager|read_text');
    if (typeof r === 'string') return r;
    return r?.plainText?.text ?? r?.text ?? '';
  } catch {
    return '';
  }
}

/** Opens the Windows file picker for a .torrent file */
export async function pickTorrentFile(): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  try {
    const res = await invoke<string | string[] | null>('plugin:dialog|open', {
      options: {
        multiple: false,
        directory: false,
        title: 'Choose a .torrent file',
        filters: [{ name: 'Torrent files', extensions: ['torrent'] }],
      },
    });
    if (!res) return null;
    return Array.isArray(res) ? res[0] ?? null : res;
  } catch (err) {
    console.error('Torrent file picker failed:', err);
    return null;
  }
}

export type LinkKind = 'magnet' | 'video' | 'file' | null;

const VIDEO_SITES =
  /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|music\.youtube\.com|vimeo\.com|dailymotion\.com|dai\.ly|twitch\.tv|tiktok\.com|instagram\.com|instagr\.am|threads\.net|threads\.com|facebook\.com|fb\.watch|fb\.com|twitter\.com|x\.com|reddit\.com|redd\.it|soundcloud\.com|bilibili\.com|b23\.tv|rumble\.com|kick\.com|pinterest\.com|pin\.it|streamable\.com|vk\.com|vkvideo\.ru|ok\.ru|bsky\.app|odysee\.com|bitchute\.com|linkedin\.com|tumblr\.com)$/;
const FILE_EXT =
  /\.(zip|rar|7z|tar|gz|bz2|xz|iso|img|exe|msi|dmg|pkg|apk|deb|rpm|pdf|epub|mobi|docx?|xlsx?|pptx?|mp3|flac|wav|aac|m4a|ogg|mp4|mkv|avi|mov|wmv|flv|webm|m4v|torrent|bin|jar|psd)$/i;

/** Decides whether copied text is a link NOVA should offer to download */
export function classifyLink(text: string): LinkKind {
  const raw = (text || '').trim();
  if (!raw || raw.length > 2000 || /\s/.test(raw)) return null;
  if (/^magnet:\?xt=/i.test(raw)) return 'magnet';
  if (/\.torrent(\?|$)/i.test(raw) && !raw.includes(' ')) return 'magnet';

  // Support bare BDIX IP links (e.g. 172.16.50.7/movie.mp4) and scheme-less links
  const hasScheme = /^(https?|ftp|ftps|sftp):\/\//i.test(raw);
  const candidate = hasScheme
    ? raw
    : /^(\d{1,3}(\.\d{1,3}){3}|localhost)(:\d+)?(\/|$)/i.test(raw)
    ? normalizeSmartUrl(raw)
    : '';
  if (!candidate) return null;

  try {
    const u = new URL(candidate);
    if (!/^(https?|ftp|ftps|sftp):$/.test(u.protocol)) return null;
    if (VIDEO_SITES.test(u.hostname.toLowerCase())) {
      // only real video pages, not the home page
      return u.pathname.length > 1 || u.search.length > 1 ? 'video' : null;
    }
    if (u.protocol === 'ftp:' || u.protocol === 'ftps:' || u.protocol === 'sftp:') {
      return u.pathname.length > 1 ? 'file' : null;
    }
    if (FILE_EXT.test(u.pathname)) return 'file';
    // BDIX private IP direct file link without extension check? Offer directory/file if path is present
    if (/^(\d{1,3}(\.\d{1,3}){3})$/.test(u.hostname) && u.pathname.length > 1) return 'file';
  } catch {
    return null;
  }
  return null;
}


// ---------------------------------------------------------------------------
// Updates (NOVA and yt-dlp)
// ---------------------------------------------------------------------------

export interface UpdateInfo {
  available: boolean;
  current: string;
  latest: string;
  name: string;
  notes: string;
  page_url: string;
  asset_name: string;
  asset_url: string;
  asset_size: number;
  sha256: string;
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  return invoke<UpdateInfo>('check_for_update');
}

export async function downloadUpdate(info: UpdateInfo): Promise<string> {
  return invoke<string>('download_update', {
    url: info.asset_url,
    name: info.asset_name,
    size: info.asset_size,
    sha256: info.sha256,
  });
}

export async function installUpdate(path: string): Promise<void> {
  await invoke('install_update', { path });
}

export async function openUrl(url: string): Promise<void> {
  if (!isTauriEnvironment() || !url) return;
  try {
    await invoke('open_url', { url });
  } catch (err) {
    console.error('Open link failed:', err);
  }
}

export interface YtdlpUpdate {
  updated: boolean;
  old_version: string;
  new_version: string;
  message: string;
}

export async function getYtdlpVersion(): Promise<string> {
  return invoke<string>('ytdlp_version');
}

export async function updateYtdlp(): Promise<YtdlpUpdate> {
  return invoke<YtdlpUpdate>('update_ytdlp');
}


// ---------------------------------------------------------------------------
// Ping and speed limit
// ---------------------------------------------------------------------------

export interface PingResult {
  ms: number;
  samples: number;
  host: string;
}

export async function measurePing(url: string): Promise<PingResult> {
  return invoke<PingResult>('measure_ping', { url });
}
