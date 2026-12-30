/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { browseRemoteDirectory, classifyLink, DirectoryListing, invokeCommand, isNativeEngineEnvironment, isTauriEnvironment, pickFolder, pickTorrentFile, probeVideo, resolutionName, VideoInfo } from '../services/tauriBridge';
import { detectProtocol, isPrivateOrLocalHost, normalizeSmartUrl } from '../services/protocolParser';
import { 
  X, 
  Download, 
  Globe, 
  Folder, 
  FolderOpen,
  ArrowUp,
  Search,
  File,
  Zap, 
  Layers, 
  Calendar, 
  ShieldCheck, 
  Sparkles,
  ChevronDown,
  Loader2,
  CheckCircle2,
  Clock,
  Server,
  Lock,
  Key,
  Video,
  AlertTriangle,
  FileCheck
} from 'lucide-react';
import { 
  DownloadItem, 
  AppSettings, 
  DownloadProtocol, 
  ProtocolCredentials, 
  StreamInfo 
} from '../types/download';
import { probeUrl, generateSegments, extractFilename, ProbeResult } from '../services/downloadEngine';
import { 
  formatBytes, 
  categorizeExtension, 
  getFileExtension, 
  formatCountdown, 
  formatScheduledDateTime 
} from '../utils/formatters';

interface AddDownloadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAddDownload: (item: DownloadItem, startImmediately: boolean) => void;
  settings: AppSettings;
  /** Set by the browser extension: open on the Video Sites tab with this link */
  prefill?: { url: string; quality?: string; nonce: number } | null;
  accentClasses: {
    bg: string;
    text: string;
    border: string;
    badge: string;
  };
}

export const AddDownloadModal: React.FC<AddDownloadModalProps> = ({
  isOpen,
  onClose,
  onAddDownload,
  settings,
  prefill,
  accentClasses,
}) => {
  const [protocol, setProtocol] = useState<DownloadProtocol>('https');
  const [manualOverride, setManualOverride] = useState(false);
  const [url, setUrl] = useState('');
  const [filename, setFilename] = useState('');
  const [filenameEdited, setFilenameEdited] = useState(false);
  const [directory, setDirectory] = useState(settings.defaultFolder);
  const [category, setCategory] = useState<'video_audio' | 'documents' | 'compressed' | 'applications' | 'custom'>('documents');
  const [segmentsCount, setSegmentsCount] = useState(settings.maxConnectionsPerDownload);
  const [totalBytes, setTotalBytes] = useState(0);
  const [supportsRange, setSupportsRange] = useState(true);
  const [isResumable, setIsResumable] = useState(true);
  const [etag, setEtag] = useState('');
  const [sha256Expected, setSha256Expected] = useState('');
  const [startMode, setStartMode] = useState<'immediate' | 'queue' | 'schedule'>('immediate');
  const [scheduleTime, setScheduleTime] = useState('');
  const [isProbing, setIsProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [customUserAgent, setCustomUserAgent] = useState('');
  const [customCookies, setCustomCookies] = useState('');

  // FTP / SFTP specific state
  const [ftpUsername, setFtpUsername] = useState('anonymous');
  const [ftpPassword, setFtpPassword] = useState('nova-user@novadownloader.com');
  const [ftpPort, setFtpPort] = useState(21);
  const [passiveMode, setPassiveMode] = useState(true);

  // Always start from the current default folder when the dialog is opened
  useEffect(() => {
    if (isOpen) setDirectory(settings.defaultFolder);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, settings.defaultFolder]);

  const [videoQuality, setVideoQuality] = useState<string>('best');
  const [videoCookiesBrowser, setVideoCookiesBrowser] = useState<'none' | 'firefox' | 'edge' | 'chrome' | 'brave'>(
    settings.cookiesBrowser || 'none'
  );
  const isSpecial = protocol === 'video' || protocol === 'torrent';
  const [videoInfo, setVideoInfo] = useState<VideoInfo | null>(null);
  const [videoProbing, setVideoProbing] = useState(false);
  const [videoError, setVideoError] = useState('');
  const [probeError, setProbeError] = useState('');
  const [dirListing, setDirListing] = useState<DirectoryListing | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirSearch, setDirSearch] = useState('');
  const [dirSelectedUrls, setDirSelectedUrls] = useState<Set<string>>(new Set());
  const lastProbedUrlRef = React.useRef<string>('');

  const inferProtocol = (raw: string): DownloadProtocol => {
    const t = raw.trim();
    if (!t) return 'https';
    if (/^magnet:/i.test(t) || /\.torrent(\?|$)/i.test(t) || /^[a-zA-Z]:[\\/].*\.torrent$/i.test(t)) {
      return 'torrent';
    }
    const norm = normalizeSmartUrl(t);
    if (isVideoSiteUrl(norm)) return 'video';
    return detectProtocol(norm);
  };

  // Reset per-open transient flags
  useEffect(() => {
    if (isOpen) {
      setManualOverride(false);
      setFilenameEdited(false);
      setProbeError('');
      setDirListing(null);
      lastProbedUrlRef.current = '';
    }
  }, [isOpen]);

  // Opened by the browser extension's "Download this video" button or clipboard
  useEffect(() => {
    if (isOpen && prefill && prefill.url === 'magnet:') {
      setUrl('');
      setProtocol('torrent');
      setManualOverride(false);
      setVideoInfo(null);
      return;
    }
    if (isOpen && prefill && prefill.url) {
      const normalized = normalizeSmartUrl(prefill.url);
      setUrl(prefill.url);
      setManualOverride(false);
      const kind = classifyLink(normalized);
      if (kind === 'magnet' || /\.torrent(\?|$)/i.test(normalized)) {
        setProtocol('torrent');
      } else if (kind === 'video' || prefill.quality || isVideoSiteUrl(normalized)) {
        setProtocol('video');
        setVideoQuality(prefill.quality && prefill.quality !== 'best' ? prefill.quality : 'best');
      } else {
        setProtocol(detectProtocol(normalized));
        const guessed = extractFilename(normalized);
        if (guessed && !guessed.startsWith('download_')) setFilename(guessed);
      }
      setVideoInfo(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.nonce, isOpen]);

  // Read the list of available resolutions as soon as a video link is present
  useEffect(() => {
    if (!isOpen || protocol !== 'video') return;
    const link = normalizeSmartUrl(url);
    if (!/^https?:\/\//i.test(link)) {
      setVideoInfo(null);
      setVideoError('');
      return;
    }
    if (!isTauriEnvironment()) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      setVideoProbing(true);
      setVideoError('');
      try {
        const info = await probeVideo(link, videoCookiesBrowser, customCookies);
        if (cancelled) return;
        setVideoInfo(info);
        // keep an exact choice only if it still exists
        setVideoQuality((q) => (q.startsWith('fmt:') && !info.formats.some((f) => 'fmt:' + f.id === q) ? 'best' : q));
      } catch (e: any) {
        if (cancelled) return;
        setVideoInfo(null);
        setVideoError(String(e?.message || e));
      } finally {
        if (!cancelled) setVideoProbing(false);
      }
    }, 650);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [url, protocol, isOpen, videoCookiesBrowser, customCookies]);

  // Auto-probe HTTP / BDIX / FTP / SFTP links shortly after pasting so filename, size, or BDIX folders load automatically
  useEffect(() => {
    if (!isOpen || !isNativeEngineEnvironment() || isSpecial || dirLoading) return;
    const trimmed = url.trim();
    if (!trimmed || trimmed.length < 4) return;
    const norm = normalizeSmartUrl(trimmed);
    if (!/^(https?|ftp|ftps|sftp):\/\/[^/\s]{3,}/i.test(norm)) return;
    if (lastProbedUrlRef.current === norm) return;

    const timer = setTimeout(() => {
      if (lastProbedUrlRef.current !== norm) {
        handleProbe(norm);
      }
    }, 650);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, isOpen, protocol]);

  // Pages (not direct files) from well-known video & social sites supported by yt-dlp (1,800+ sites)
  const isVideoSiteUrl = (u: string) => {
    try {
      const parsed = new URL(u.trim());
      const h = parsed.hostname.toLowerCase();
      // Never intercept direct media binary files as web video pages
      if (/\.(mp4|mkv|avi|mov|wmv|flv|webm|m4v|mp3|flac|wav|aac|zip|rar|7z|iso|exe|msi|torrent)$/i.test(parsed.pathname)) {
        return false;
      }
      return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|music\.youtube\.com|vimeo\.com|dailymotion\.com|dai\.ly|twitch\.tv|tiktok\.com|instagram\.com|instagr\.am|threads\.net|threads\.com|facebook\.com|fb\.watch|fb\.com|twitter\.com|x\.com|reddit\.com|redd\.it|soundcloud\.com|bilibili\.com|b23\.tv|rumble\.com|kick\.com|pinterest\.com|pin\.it|streamable\.com|vk\.com|vkvideo\.ru|ok\.ru|bsky\.app|odysee\.com|bitchute\.com|linkedin\.com|tumblr\.com|douyin\.com|xiaohongshu\.com|weibo\.com|crunchyroll\.com|loom\.com)$/.test(h);
    } catch {
      return false;
    }
  };

  const handleBrowse = async () => {
    const picked = await pickFolder('Select download folder');
    if (picked) setDirectory(picked);
  };

  const openDirectoryBrowser = async (targetDirUrl: string) => {
    if (!isNativeEngineEnvironment()) return;
    setDirLoading(true);
    setProbeError('');
    try {
      const hdrs = customUserAgent ? { 'User-Agent': customUserAgent } : undefined;
      const listing = await browseRemoteDirectory(targetDirUrl, {
        headers: hdrs,
        cookies: customCookies.trim() || undefined,
        username: (protocol === 'ftp' || protocol === 'ftps') ? ftpUsername : undefined,
        password: (protocol === 'ftp' || protocol === 'ftps') ? ftpPassword : undefined,
      });
      setDirListing(listing);
      lastProbedUrlRef.current = listing.current_url;
      setUrl(listing.current_url);
      setDirSelectedUrls(new Set());
      setDirSearch('');
    } catch (e: any) {
      setProbeError(`Could not browse directory: ${e?.message || e}`);
    } finally {
      setDirLoading(false);
    }
  };

  // Auto-probe when URL looks complete
  const handleProbe = async (rawTarget = url) => {
    const trimmed = (rawTarget || '').trim();
    if (!trimmed || trimmed.length < 3) return;
    const targetUrl = normalizeSmartUrl(trimmed);
    lastProbedUrlRef.current = targetUrl;
    setProbeError('');
    setDirListing(null);

    if (/^magnet:/i.test(targetUrl) || /\.torrent(\?|$)/i.test(targetUrl) || /^[a-zA-Z]:[\\/].*\.torrent$/i.test(targetUrl)) {
      setProtocol('torrent');
      return;
    }
    if (!manualOverride && isVideoSiteUrl(targetUrl)) {
      setProtocol('video');
      return;
    }
    setIsProbing(true);
    setProbeResult(null);

    // Desktop / Android app: probe through native engine (no browser CORS limits)
    if (isNativeEngineEnvironment()) {
      try {
        const probeHdrs: Record<string, string> = {};
        if (customUserAgent.trim()) probeHdrs['User-Agent'] = customUserAgent.trim();
        const info = await invokeCommand<any>('probe_target_url', {
          url: targetUrl,
          headers: Object.keys(probeHdrs).length > 0 ? probeHdrs : undefined,
          cookies: customCookies.trim() || undefined,
        });
        const finalTarget = info.resolved_url || info.url;
        if (finalTarget && finalTarget !== targetUrl && !finalTarget.includes('********')) {
          lastProbedUrlRef.current = finalTarget;
          setUrl(finalTarget);
        }
        if (info.is_magnet || info.is_torrent) {
          setProtocol('torrent');
          setFilename(info.filename || '');
          return;
        }
        if (!manualOverride && info.is_media_page) {
          setProtocol('video');
          return;
        }
        if (!manualOverride && info.protocol) {
          setProtocol(info.protocol as DownloadProtocol);
        }
        if (info.is_directory) {
          await openDirectoryBrowser(info.url || targetUrl);
          return;
        }
        const resolvedName = info.filename || extractFilename(info.url || targetUrl);
        if (!filenameEdited || !filename.trim()) {
          setFilename(resolvedName);
        }
        setTotalBytes(info.total_bytes || 0);
        setSupportsRange(Boolean(info.supports_range));
        setIsResumable(Boolean(info.is_resumable));
        setCategory(categorizeExtension(getFileExtension(resolvedName)));
        if (info.etag) setEtag(info.etag);
      } catch (e: any) {
        setProbeError(String(e?.message || e));
      } finally {
        setIsProbing(false);
      }
      return;
    }

    const creds: ProtocolCredentials = {
      username: ftpUsername,
      password: ftpPassword,
      port: ftpPort,
      passiveMode,
    };

    try {
      // First try backend probe to bypass browser CORS restrictions
      let backendSuccess = false;
      try {
        const res = await fetch('/api/engine/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            headers: customUserAgent ? { 'User-Agent': customUserAgent } : undefined,
          }),
        });
        if (res.ok) {
          const data = await res.json();
          const cleanFname = targetUrl.split('/').pop()?.split('?')[0] || 'download.dat';
          setFilename(cleanFname);
          setTotalBytes(data.totalBytes || 0);
          setSupportsRange(Boolean(data.supportsRange));
          setIsResumable(Boolean(data.isResumable));
          if (data.etag) setEtag(data.etag);
          backendSuccess = true;
        }
      } catch {
        // Fall back to client probe
      }

      if (!backendSuccess) {
        const result = await probeUrl(targetUrl, customUserAgent ? { 'User-Agent': customUserAgent } : undefined, creds);
        setProbeResult(result);
        setFilename(result.filename);
        setTotalBytes(result.totalBytes);
        setSupportsRange(result.supportsRange);
        setIsResumable(result.isResumable);
        setProtocol(result.protocol);
        if (result.etag) setEtag(result.etag);
        setCategory(result.category);
      }
    } catch (e) {
      console.warn('Probe error:', e);
    } finally {
      setIsProbing(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    const normalizedUrl = normalizeSmartUrl(url);
    const activeProtocol = manualOverride ? protocol : inferProtocol(normalizedUrl);

    if (activeProtocol === 'torrent') {
      const torrentItem: DownloadItem = {
        id: `dl-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        url: normalizedUrl,
        filename: 'Fetching torrent info...',
        directory,
        totalBytes: 0,
        downloadedBytes: 0,
        speed: 0,
        status: 'downloading',
        category: 'custom',
        protocol: 'torrent',
        segmentsCount: 1,
        segments: [],
        supportsRange: true,
        dateAdded: Date.now(),
        priority: 'normal',
        cookies: customCookies.trim() || undefined,
        headers: customUserAgent.trim() ? { 'User-Agent': customUserAgent.trim() } : undefined,
      };
      onAddDownload(torrentItem, true);
      onClose();
      return;
    }

    if (activeProtocol === 'video') {
      const resolvedUrl = videoInfo?.resolved_url || normalizedUrl;
      const videoItem: DownloadItem = {
        id: `dl-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
        url: resolvedUrl,
        filename: (videoInfo?.title && videoInfo.title.trim()) || 'Fetching video info...',
        directory,
        totalBytes: 0,
        downloadedBytes: 0,
        speed: 0,
        status: 'downloading',
        category: 'video_audio',
        protocol: 'video',
        segmentsCount: 1,
        segments: [],
        supportsRange: true,
        dateAdded: Date.now(),
        priority: 'normal',
        videoQuality,
        cookiesBrowser: videoCookiesBrowser,
        cookies: customCookies.trim() || undefined,
        headers: videoInfo?.resolved_url ? { Referer: normalizedUrl } : undefined,
      };
      onAddDownload(videoItem, true);
      onClose();
      return;
    }

    // Check if DRM is present
    if (probeResult?.streamInfo?.hasDrm) {
      alert(`Download restricted: ${probeResult.streamInfo.drmType || 'DRM'} encryption detected. NOVA strictly complies with DRM and intellectual property standards and does not bypass content protection.`);
      return;
    }

    const guessedName = extractFilename(normalizedUrl);
    const finalFilename = filename.trim() || guessedName || ('download_' + Date.now());
    const finalBytes = totalBytes > 0 ? totalBytes : 0;
    const effectiveSegs = finalBytes > 0 && supportsRange && activeProtocol !== 'ftp' && activeProtocol !== 'ftps' && activeProtocol !== 'sftp'
      ? segmentsCount
      : 1;
    const finalSegments = finalBytes > 0 ? generateSegments(finalBytes, effectiveSegs) : [];

    const creds: ProtocolCredentials | undefined = (activeProtocol === 'ftp' || activeProtocol === 'ftps' || activeProtocol === 'sftp') ? {
      username: ftpUsername,
      password: ftpPassword,
      port: ftpPort,
      passiveMode,
    } : undefined;

    const newItem: DownloadItem = {
      id: `dl-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      url: normalizedUrl,
      filename: finalFilename,
      directory,
      totalBytes: finalBytes,
      downloadedBytes: 0,
      speed: 0,
      status: startMode === 'immediate' ? 'downloading' : startMode === 'schedule' ? 'scheduled' : 'queued',
      category: category || categorizeExtension(getFileExtension(finalFilename)),
      protocol: activeProtocol,
      segmentsCount: effectiveSegs,
      segments: finalSegments,
      supportsRange,
      isResumable,
      credentials: creds,
      streamInfo: probeResult?.streamInfo,
      etag: etag || undefined,
      dateAdded: Date.now(),
      priority: 'normal',
      sha256Expected: sha256Expected.trim() || undefined,
      scheduledTime: startMode === 'schedule' && scheduleTime ? new Date(scheduleTime).getTime() : undefined,
      headers: customUserAgent || customCookies ? {
        ...(customUserAgent ? { 'User-Agent': customUserAgent } : {}),
        ...(customCookies ? { 'Cookie': customCookies } : {}),
      } : undefined,
    };

    onAddDownload(newItem, startMode === 'immediate');
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/75 backdrop-blur-xs flex items-center justify-center z-50 p-4">
      <div className="bg-[#141821] border border-white/[0.12] rounded-xl w-full max-w-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-4 py-3 bg-[#11141c] border-b border-white/[0.08] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className={`p-1.5 rounded-md ${accentClasses.bg} text-slate-950`}>
              <Download className="w-4 h-4 stroke-[2.5]" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Add Download</h3>
              <p className="text-[11px] text-slate-400">
                Paste any link — auto-detects FTP, BDIX, HTTP/HTTPS, Torrents, Magnets & 1,800+ Video Sites
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-200 hover:bg-white/[0.05] rounded"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4 overflow-y-auto flex-1 text-xs">
          {/* Single Smart Auto-Detect URL Input */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[11px] font-medium text-slate-300">
                Paste Download Link, FTP, BDIX IP, Magnet, or Video URL
              </label>
              <div className="flex items-center gap-2">
                {url.trim() && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/30 text-[10px] font-semibold text-cyan-300">
                    {dirListing
                      ? 'Auto: BDIX / Folder Index'
                      : protocol === 'torrent'
                      ? 'Auto: Torrent / Magnet'
                      : protocol === 'video'
                      ? 'Auto: Video / Social Site'
                      : protocol === 'ftp' || protocol === 'ftps'
                      ? `Auto: ${protocol.toUpperCase()} Server`
                      : protocol === 'sftp'
                      ? 'Auto: SFTP (SSH)'
                      : (() => {
                          try {
                            const h = new URL(normalizeSmartUrl(url)).hostname;
                            return isPrivateOrLocalHost(h) ? 'Auto: BDIX / Local HTTP' : `Auto: ${protocol.toUpperCase()}`;
                          } catch {
                            return `Auto: ${protocol.toUpperCase()}`;
                          }
                        })()}
                  </span>
                )}
                <select
                  value={manualOverride ? protocol : 'auto'}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'auto') {
                      setManualOverride(false);
                      if (url.trim()) setProtocol(inferProtocol(url));
                    } else {
                      setManualOverride(true);
                      setProtocol(val as DownloadProtocol);
                      if (val === 'sftp') setFtpPort(22);
                      else if (val === 'ftp' || val === 'ftps') setFtpPort(21);
                    }
                  }}
                  title="Override auto-detection if needed"
                  className="bg-[#0d1016] border border-white/[0.1] rounded px-1.5 py-0.5 text-[10px] text-slate-300 cursor-pointer"
                >
                  <option value="auto">Mode: Auto-Detect</option>
                  <option value="http">Force: Direct File / BDIX</option>
                  <option value="ftp">Force: FTP</option>
                  <option value="ftps">Force: FTPS</option>
                  <option value="sftp">Force: SFTP</option>
                  <option value="video">Force: Video Site (1,800+)</option>
                  <option value="torrent">Force: Torrent / Magnet</option>
                </select>
              </div>
            </div>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Globe className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  required
                  autoFocus
                  placeholder="ftp://..., 172.16.50.7/movie.mkv, magnet:..., youtube.com, instagram.com, threads.net..."
                  value={url}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setUrl(nextVal);
                    setProbeResult(null);
                    setProbeError('');
                    setDirListing(null);
                    if (!manualOverride) {
                      const inferred = inferProtocol(nextVal);
                      setProtocol(inferred);
                      if (inferred === 'sftp') setFtpPort(22);
                      else if (inferred === 'ftp' || inferred === 'ftps') setFtpPort(21);
                      if (!filenameEdited && inferred !== 'video' && inferred !== 'torrent') {
                        const norm = normalizeSmartUrl(nextVal);
                        const guessed = extractFilename(norm);
                        if (guessed && !guessed.startsWith('download_') && guessed.includes('.')) {
                          setFilename(guessed);
                          setCategory(categorizeExtension(getFileExtension(guessed)));
                        }
                      }
                    }
                  }}
                  className="w-full bg-[#0d1016] border border-white/[0.1] rounded pl-8 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-white/30 font-mono"
                />
              </div>
              {isTauriEnvironment() && (
                <button
                  type="button"
                  onClick={async () => {
                    const f = await pickTorrentFile();
                    if (f) {
                      setUrl(f);
                      setManualOverride(false);
                      setProtocol('torrent');
                    }
                  }}
                  title="Pick a .torrent file from your computer"
                  className="px-2.5 py-2 bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.1] rounded text-slate-200 font-medium shrink-0 transition-colors"
                >
                  .torrent
                </button>
              )}
              {!isSpecial && (<button
                type="button"
                onClick={() => handleProbe()}
                disabled={!url || isProbing || dirLoading}
                className="px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.1] rounded text-slate-200 font-medium flex items-center gap-1.5 shrink-0 disabled:opacity-40 transition-colors"
              >
                {isProbing || dirLoading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-400" />
                ) : probeResult || dirListing ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Zap className="w-3.5 h-3.5 text-cyan-400" />
                )}
                <span>Check</span>
              </button>)}
            </div>
          </div>

          {probeError && (
            <div className="p-2.5 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-200 text-[11px] space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                <span>{probeError}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {/^https?:\/\//i.test(url.trim()) && (
                  <button
                    type="button"
                    onClick={() => {
                      setProbeError('');
                      setProtocol('video');
                    }}
                    className="px-2.5 py-1 rounded bg-white/[0.08] hover:bg-white/[0.14] text-slate-100 font-medium"
                  >
                    Try as Video / Social Page (1,800+ sites)
                  </button>
                )}
                                {/^(https?|ftp|ftps):\/\//i.test(url.trim()) && isNativeEngineEnvironment() && (
                  <button
                    type="button"
                    onClick={() => openDirectoryBrowser(url.trim())}
                    className="px-2.5 py-1 rounded bg-white/[0.08] hover:bg-white/[0.14] text-slate-100 font-medium"
                  >
                    Browse as BDIX / Folder Index
                  </button>
                )}
              </div>
            </div>
          )}

          {/* BDIX / HTTP / FTP Directory Browser */}
          {dirListing && (
            <div className="bg-[#0d1017] border border-cyan-500/30 rounded-lg p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FolderOpen className="w-4 h-4 text-cyan-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-100 text-xs">
                      BDIX / Server Directory ({dirListing.total_dirs} folders, {dirListing.total_files} files)
                    </div>
                    <div className="text-[10px] text-slate-400 font-mono truncate" title={dirListing.current_url}>
                      {dirListing.current_url}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {dirListing.parent_url && (
                    <button
                      type="button"
                      onClick={() => openDirectoryBrowser(dirListing.parent_url!)}
                      className="flex items-center gap-1 px-2 py-1 rounded bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 text-[11px]"
                    >
                      <ArrowUp className="w-3 h-3" />
                      <span>Up</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDirListing(null)}
                    className="px-2 py-1 rounded bg-white/[0.04] hover:bg-white/[0.1] text-slate-400 hover:text-white text-[11px]"
                  >
                    Close
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Filter files and folders..."
                    value={dirSearch}
                    onChange={(e) => setDirSearch(e.target.value)}
                    className="w-full bg-[#121620] border border-white/[0.08] rounded pl-8 pr-2.5 py-1 text-[11px] text-slate-200 focus:outline-none"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const fileUrls = dirListing.entries
                      .filter((en) => !en.is_dir && (!dirSearch || en.name.toLowerCase().includes(dirSearch.toLowerCase())))
                      .map((en) => en.url);
                    setDirSelectedUrls((prev) =>
                      prev.size === fileUrls.length && fileUrls.length > 0 ? new Set() : new Set(fileUrls)
                    );
                  }}
                  className="px-2.5 py-1 rounded bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 text-[11px] shrink-0"
                >
                  Toggle All Files
                </button>
              </div>

              <div className="max-h-52 overflow-y-auto rounded border border-white/[0.06] divide-y divide-white/[0.04] bg-[#0a0c11]">
                {dirListing.entries
                  .filter((en) => !dirSearch || en.name.toLowerCase().includes(dirSearch.toLowerCase()))
                  .map((entry) => {
                    const checked = dirSelectedUrls.has(entry.url);
                    return (
                      <div
                        key={entry.url}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-white/[0.04] text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          {entry.is_dir ? (
                            <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          ) : (
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setDirSelectedUrls((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(entry.url)) next.delete(entry.url);
                                  else next.add(entry.url);
                                  return next;
                                });
                              }}
                              className="rounded border-white/20 bg-slate-800 text-cyan-500 cursor-pointer shrink-0"
                            />
                          )}
                          {entry.is_dir ? (
                            <button
                              type="button"
                              onClick={() => openDirectoryBrowser(entry.url)}
                              className="text-amber-200 hover:underline truncate text-left font-medium"
                              title={entry.url}
                            >
                              {entry.name}/
                            </button>
                          ) : (
                            <span
                              className="text-slate-200 truncate cursor-pointer"
                              title={entry.url}
                              onClick={() => {
                                setDirSelectedUrls((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(entry.url)) next.delete(entry.url);
                                  else next.add(entry.url);
                                  return next;
                                });
                              }}
                            >
                              {entry.name}
                            </span>
                          )}
                        </div>
                        <span className="font-mono text-[10px] text-slate-400 shrink-0">
                          {entry.is_dir ? 'Folder' : entry.size_label || 'File'}
                        </span>
                      </div>
                    );
                  })}
                {dirListing.entries.length === 0 && (
                  <div className="p-3 text-slate-400 text-center">No files or folders found in this listing.</div>
                )}
              </div>

              {dirSelectedUrls.size > 0 && (
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[11px] text-cyan-300 font-medium">
                    {dirSelectedUrls.size} file{dirSelectedUrls.size === 1 ? '' : 's'} selected
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const chosen = dirListing.entries.filter((en) => !en.is_dir && dirSelectedUrls.has(en.url));
                      const segs = settings.maxConnectionsPerDownload;
                      const creds: ProtocolCredentials | undefined =
                        protocol === 'ftp' || protocol === 'ftps'
                          ? { username: ftpUsername, password: ftpPassword, port: ftpPort, passiveMode }
                          : undefined;
                      chosen.forEach((en, idx) => {
                        const sz = en.size_bytes || 0;
                        const proto = detectProtocol(en.url);
                        const item: DownloadItem = {
                          id: `dl-${Date.now()}-${idx}-${Math.random().toString(36).substr(2, 5)}`,
                          url: en.url,
                          filename: en.name,
                          directory,
                          totalBytes: sz,
                          downloadedBytes: 0,
                          speed: 0,
                          status: startMode === 'immediate' ? 'downloading' : 'queued',
                          category: categorizeExtension(getFileExtension(en.name)),
                          protocol: proto,
                          segmentsCount: sz > 0 && proto !== 'ftp' && proto !== 'ftps' ? segs : 1,
                          segments: sz > 0 && proto !== 'ftp' && proto !== 'ftps' ? generateSegments(sz, segs) : [],
                          supportsRange: true,
                          credentials: creds,
                          dateAdded: Date.now() + idx,
                          priority: 'normal',
                          headers: customUserAgent ? { 'User-Agent': customUserAgent } : undefined,
                          cookies: customCookies.trim() || undefined,
                        };
                        onAddDownload(item, startMode === 'immediate');
                      });
                      onClose();
                    }}
                    className={`px-3.5 py-1.5 rounded-md font-bold text-slate-950 ${accentClasses.bg} text-[11px]`}
                  >
                    Download {dirSelectedUrls.size} Selected
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Protocol Credentials (shown for FTP / FTPS / SFTP) */}
          {(protocol === 'ftp' || protocol === 'ftps' || protocol === 'sftp') && (
            <div className="p-3 bg-[#0d1017] border border-white/[0.08] rounded-lg space-y-3">
              <div className="flex items-center justify-between border-b border-white/[0.06] pb-1.5">
                <span className="font-semibold text-slate-200 text-[11px] flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{protocol.toUpperCase()} Authentication & Transfer Mode</span>
                </span>
                <label className="flex items-center gap-1.5 cursor-pointer text-[10px] text-slate-300">
                  <input
                    type="checkbox"
                    checked={passiveMode}
                    onChange={(e) => setPassiveMode(e.target.checked)}
                    className="rounded bg-black/40 border-white/20"
                  />
                  <span>Passive Mode (PASV)</span>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="text-[10px] text-slate-400 block mb-0.5">Port</label>
                  <input
                    type="number"
                    value={ftpPort}
                    onChange={(e) => setFtpPort(parseInt(e.target.value, 10))}
                    className="w-full bg-[#121620] border border-white/[0.1] rounded px-2.5 py-1 text-xs text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="text-[10px] text-slate-400 block mb-0.5">Username</label>
                  <input
                    type="text"
                    value={ftpUsername}
                    onChange={(e) => setFtpUsername(e.target.value)}
                    placeholder="anonymous"
                    className="w-full bg-[#121620] border border-white/[0.1] rounded px-2.5 py-1 text-xs text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="text-[10px] text-slate-400 block mb-0.5">Password</label>
                  <input
                    type="password"
                    value={ftpPassword}
                    onChange={(e) => setFtpPassword(e.target.value)}
                    placeholder="password"
                    className="w-full bg-[#121620] border border-white/[0.1] rounded px-2.5 py-1 text-xs text-slate-100 font-mono"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Probe Capability Diagnostic Banner */}
          {probeResult && (
            <div className={`p-2.5 rounded-lg border text-[11px] space-y-1 ${
              probeResult.streamInfo?.hasDrm 
                ? 'bg-rose-950/30 border-rose-500/40 text-rose-200' 
                : 'bg-emerald-950/20 border-emerald-500/30 text-emerald-200'
            }`}>
              <div className="flex items-center justify-between font-semibold">
                <span className="flex items-center gap-1.5">
                  {probeResult.streamInfo?.hasDrm ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  )}
                  <span>
                    {probeResult.streamInfo?.hasDrm 
                      ? `DRM Protection Detected (${probeResult.streamInfo.drmType})`
                      : `Server Capability Verified: ${probeResult.isResumable ? 'Resumable Range 206 Supported' : 'Single Stream (No Range)'}`}
                  </span>
                </span>
                <span className="font-mono text-[10px] uppercase px-1.5 py-0.5 rounded bg-black/40">
                  {probeResult.protocol}
                </span>
              </div>
              <p className="text-[10px] text-slate-300">
                {probeResult.warning || `File size: ${formatBytes(probeResult.totalBytes)} · MIME: ${probeResult.mimeType || 'binary'}`}
              </p>
            </div>
          )}

          {/* File Name & Estimated Size */}
          {!isSpecial && (<>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="text-[11px] font-medium text-slate-300 block mb-1">
                File Name
              </label>
              <input
                type="text"
                placeholder="Auto-detected from link or server"
                value={filename}
                onChange={(e) => {
                  setFilenameEdited(true);
                  setFilename(e.target.value);
                  const ext = getFileExtension(e.target.value);
                  setCategory(categorizeExtension(ext));
                }}
                className="w-full bg-[#0d1016] border border-white/[0.1] rounded px-3 py-2 text-xs text-slate-100 focus:outline-none focus:border-white/30"
              />
            </div>
            <div>
              <label className="text-[11px] font-medium text-slate-300 block mb-1">
                File Size
              </label>
              <div className="bg-[#0d1016] border border-white/[0.1] rounded px-3 py-2 text-xs text-slate-300 font-mono tabular-nums">
                {totalBytes > 0 ? formatBytes(totalBytes) : 'Unknown'}
              </div>
            </div>
          </div>

          </>)}

          {/* Destination Folder & Category */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-medium text-slate-300 block mb-1">
                Save Destination
              </label>
              <div className="relative">
                <Folder className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                  className="w-full bg-[#0d1016] border border-white/[0.1] rounded pl-8 pr-20 py-2 text-xs text-slate-200 focus:outline-none focus:border-white/30 font-mono text-[11px]"
                />
                {isTauriEnvironment() && (
                  <button
                    type="button"
                    onClick={handleBrowse}
                    className="absolute right-1 top-1/2 -translate-y-1/2 px-2 py-1 text-[11px] rounded bg-white/[0.08] hover:bg-white/[0.15] text-slate-200"
                  >
                    Browse…
                  </button>
                )}
              </div>
            </div>

            <div>
              <label className="text-[11px] font-medium text-slate-300 block mb-1">
                Category
              </label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as any)}
                className="w-full bg-[#0d1016] border border-white/[0.1] rounded px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-white/30 cursor-pointer"
              >
                <option value="video_audio">Video & Audio</option>
                <option value="documents">Documents</option>
                <option value="compressed">Compressed Files</option>
                <option value="applications">Applications / Programs</option>
                <option value="custom">Custom / General</option>
              </select>
            </div>
          </div>

          {protocol === 'torrent' && (
            <div className="bg-[#0d1016] border border-white/[0.08] rounded-lg p-3 space-y-1.5 text-slate-300">
              <div className="font-semibold text-slate-200 text-xs">Torrent / magnet download</div>
              <p className="text-[11px] text-slate-400">
                Paste a magnet link, a link to a .torrent file, or choose a .torrent file from your PC. NOVA finds the
                files, downloads them, and shows speed and time left. Seeding after the download is off by default.
              </p>
              <p className="text-[11px] text-slate-400">Only download content you have the right to share and save.</p>
            </div>
          )}

          {protocol === 'video' && (
            <div className="bg-[#0d1016] border border-white/[0.08] rounded-lg p-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold text-slate-200 text-xs">Video quality (1,800+ Sites)</div>
                <select
                  value={videoCookiesBrowser}
                  onChange={(e) => setVideoCookiesBrowser(e.target.value as any)}
                  title="Browser cookies for Instagram, Threads, Facebook, or X posts"
                  className="bg-[#121620] border border-white/[0.1] rounded px-2 py-1 text-[11px] text-slate-200 cursor-pointer"
                >
                  <option value="none">No browser cookies</option>
                  <option value="firefox">Cookies: Firefox</option>
                  <option value="edge">Cookies: Edge</option>
                  <option value="chrome">Cookies: Chrome</option>
                  <option value="brave">Cookies: Brave</option>
                </select>
              </div>
              {videoProbing && (
                <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>Reading available resolutions...</span>
                </div>
              )}

              {videoInfo && (
                <div className="flex items-center gap-2.5 p-2 rounded-md bg-white/[0.04] border border-white/[0.06]">
                  {videoInfo.thumbnail && (
                    <img src={videoInfo.thumbnail} alt="" className="w-20 h-12 object-cover rounded" />
                  )}
                  <div className="min-w-0">
                    <div className="text-slate-200 font-medium truncate">{videoInfo.title}</div>
                    <div className="text-[11px] text-slate-400 truncate">
                      {videoInfo.uploader}
                      {videoInfo.duration > 0 && ` · ${Math.floor(videoInfo.duration / 60)}:${String(videoInfo.duration % 60).padStart(2, '0')}`}
                    </div>
                  </div>
                </div>
              )}

              {videoError && (
                <div className="text-[11px] text-rose-400 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  <span>{videoError}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                {[
                  ['best', 'Best available (highest resolution)'],
                  ['audio', 'Audio only (MP3)'],
                ].map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setVideoQuality(id)}
                    className={`py-1.5 rounded text-[11px] border transition-colors ${
                      videoQuality === id
                        ? `${accentClasses.bg} text-slate-950 font-bold border-transparent`
                        : 'bg-[#141821] text-slate-300 border-white/[0.08] hover:bg-white/[0.06]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {videoInfo && videoInfo.formats.length > 0 && (
                <div className="max-h-44 overflow-y-auto rounded-md border border-white/[0.06] divide-y divide-white/[0.04]">
                  {videoInfo.formats.map((f) => {
                    const id = 'fmt:' + f.id;
                    const total = f.size > 0 ? f.size + (f.has_audio ? 0 : videoInfo.best_audio_size) : 0;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setVideoQuality(id)}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors ${
                          videoQuality === id ? 'bg-white/[0.1] text-white' : 'text-slate-300 hover:bg-white/[0.05]'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="font-bold w-14 shrink-0">{resolutionName(f.height)}</span>
                          <span className="font-mono">
                            {f.height}p{f.fps > 30 ? ` ${f.fps}fps` : ''}
                          </span>
                          {f.hdr && (
                            <span className="px-1 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold">HDR</span>
                          )}
                        </span>
                        <span className="text-[11px] text-slate-400 font-mono shrink-0">
                          {f.ext.toUpperCase()} · {f.vcodec}
                          {f.tbr && f.tbr > 0 ? ` · ${f.tbr} kbps` : ''}
                          {total > 0 ? ` · ${f.size_estimated || (!f.has_audio && videoInfo.best_audio_size > 0) ? '~' : ''}${formatBytes(total)}` : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <p className="text-[11px] text-slate-400">
                Single videos only (playlists are skipped). Only download content you have the right to save.
                Protected (DRM) videos are not supported.
              </p>
            </div>
          )}

          {!isSpecial && (<>
          {/* Connection Segmentation & Thread Allocation */}
          <div className="bg-[#0d1016] border border-white/[0.08] rounded-lg p-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-400" />
                <span className="font-semibold text-slate-200 text-xs">Segmented Threads</span>
              </div>
              <span className="text-[11px] font-mono tabular-nums text-cyan-400 font-semibold">
                {supportsRange ? `${segmentsCount} connections` : '1 connection (Non-resumable)'}
              </span>
            </div>
            <p className="text-[11px] text-slate-400">
              {supportsRange 
                ? 'Splits the file into parallel HTTP Range segments to maximize bandwidth saturation.'
                : 'Server does not support HTTP Range requests; single sequential connection will be used.'}
            </p>
            {supportsRange && (
              <div className="flex items-center gap-1.5 pt-1">
                {[1, 2, 4, 8, 16, 32].map((num) => (
                  <button
                    key={num}
                    type="button"
                    onClick={() => setSegmentsCount(num)}
                    className={`flex-1 py-1 text-xs font-mono rounded border transition-colors ${
                      segmentsCount === num
                        ? `${accentClasses.bg} text-slate-950 font-bold border-transparent`
                        : 'bg-white/[0.04] text-slate-300 border-white/[0.08] hover:bg-white/[0.08]'
                    }`}
                  >
                    {num}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Start Mode: Immediate vs Queued vs Scheduled */}
          <div>
            <label className="text-[11px] font-medium text-slate-300 block mb-1">
              Execution Strategy
            </label>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setStartMode('immediate')}
                className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded border text-xs font-medium transition-colors ${
                  startMode === 'immediate'
                    ? 'bg-white/[0.1] border-white/20 text-white'
                    : 'bg-white/[0.02] border-white/[0.06] text-slate-400 hover:text-slate-200'
                }`}
              >
                <Zap className="w-3.5 h-3.5 text-cyan-400" />
                <span>Start Now</span>
              </button>

              <button
                type="button"
                onClick={() => setStartMode('queue')}
                className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded border text-xs font-medium transition-colors ${
                  startMode === 'queue'
                    ? 'bg-white/[0.1] border-white/20 text-white'
                    : 'bg-white/[0.02] border-white/[0.06] text-slate-400 hover:text-slate-200'
                }`}
              >
                <Clock className="w-3.5 h-3.5 text-blue-400" />
                <span>Queue</span>
              </button>

              <button
                type="button"
                onClick={() => setStartMode('schedule')}
                className={`flex items-center justify-center gap-1.5 py-2 px-3 rounded border text-xs font-medium transition-colors ${
                  startMode === 'schedule'
                    ? 'bg-white/[0.1] border-white/20 text-white'
                    : 'bg-white/[0.02] border-white/[0.06] text-slate-400 hover:text-slate-200'
                }`}
              >
                <Calendar className="w-3.5 h-3.5 text-amber-400" />
                <span>Schedule</span>
              </button>
            </div>

            {startMode === 'schedule' && (
              <div className="mt-2 space-y-2 p-2.5 bg-[#0c0f15] border border-white/[0.08] rounded-lg">
                <input
                  type="datetime-local"
                  value={scheduleTime}
                  onChange={(e) => setScheduleTime(e.target.value)}
                  className="w-full bg-[#11141d] border border-white/[0.1] rounded px-3 py-1.5 text-xs text-slate-200 focus:outline-none font-mono"
                />
                {scheduleTime && (
                  <div className="text-[11px] text-amber-300 flex items-center justify-between font-mono pt-0.5">
                    <span>Will start {formatScheduledDateTime(new Date(scheduleTime).getTime())}</span>
                    <span>({formatCountdown(new Date(scheduleTime).getTime())})</span>
                  </div>
                )}
              </div>
            )}
          </div>

          </>)}

          {/* Advanced Options: Available for HTTP/FTP, TorrentBD Cookies, and Video Cookies */}
          <div>
            <button
              type="button"
              onClick={() => setShowAdvanced(!showAdvanced)}
              className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 transition-colors"
            >
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
              <span>
                {protocol === 'torrent'
                  ? 'Advanced Options (Private Tracker Cookies for TorrentBD, etc.)'
                  : protocol === 'video'
                  ? 'Advanced Options (Custom Cookie Header)'
                  : 'Advanced Options (SHA-256 Checksum & Custom Headers)'}
              </span>
            </button>

            {showAdvanced && (
              <div className="mt-2 space-y-3 p-3 bg-[#0e1117] border border-white/[0.06] rounded-lg">
                {!isSpecial && (
                  <>
                    <div>
                      <label className="text-[11px] font-medium text-slate-300 block mb-1">
                        Expected SHA-256 Checksum (for file integrity verification)
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. c2e6f4208d18e3fa5c72e474f8eed7b8..."
                        value={sha256Expected}
                        onChange={(e) => setSha256Expected(e.target.value)}
                        className="w-full bg-[#0d1016] border border-white/[0.1] rounded px-3 py-1.5 text-xs text-slate-200 font-mono text-[11px]"
                      />
                    </div>

                    <div>
                      <label className="text-[11px] font-medium text-slate-300 block mb-1">
                        Custom User-Agent
                      </label>
                      <input
                        type="text"
                        placeholder="Leave empty for default"
                        value={customUserAgent}
                        onChange={(e) => setCustomUserAgent(e.target.value)}
                        className="w-full bg-[#0d1016] border border-white/[0.1] rounded px-3 py-1.5 text-xs text-slate-200 font-mono text-[11px]"
                      />
                    </div>
                  </>
                )}

                <div>
                  <label className="text-[11px] font-medium text-slate-300 block mb-1">
                    Custom Cookie Header (TorrentBD / Instagram / Threads / Facebook / authenticated sites)
                  </label>
                  <input
                    type="text"
                    placeholder="uid=...; pass=... or sessionid=..."
                    value={customCookies}
                    onChange={(e) => setCustomCookies(e.target.value)}
                    className="w-full bg-[#0d1016] border border-white/[0.1] rounded px-3 py-1.5 text-xs text-slate-200 font-mono text-[11px]"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.08]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs text-slate-300 hover:text-white rounded transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={probeResult?.streamInfo?.hasDrm}
              className={`px-5 py-2 text-xs font-semibold ${
                probeResult?.streamInfo?.hasDrm 
                  ? 'bg-rose-900/50 text-rose-300 cursor-not-allowed'
                  : `${accentClasses.bg} text-slate-950 hover:brightness-110 shadow-sm`
              } rounded-lg transition-all`}
            >
              {probeResult?.streamInfo?.hasDrm 
                ? 'DRM Protected (Blocked)'
                : startMode === 'immediate' ? 'Start Download' : startMode === 'queue' ? 'Add to Queue' : 'Schedule Download'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
