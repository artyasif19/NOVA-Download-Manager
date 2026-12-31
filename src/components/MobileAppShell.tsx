/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Plus,
  Search,
  X,
  Pause,
  Play,
  Trash2,
  Compass,
  SlidersHorizontal,
  ListChecks,
  Film,
  Music,
  FileArchive,
  FileText,
  Smartphone,
  Package,
  Image as ImageIcon,
  Magnet,
  Globe,
  Video,
  ClipboardPaste,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Clock,
  ChevronRight,
  ChevronLeft,
  MoreVertical,
  Sparkles,
  Mail,
  Sun,
  Moon,
  ExternalLink,
  Copy,
  Folder,
  File as FileIcon,
} from 'lucide-react';
import { AppSettings, DownloadItem, DownloadProtocol } from '../types/download';
import {
  categorizeExtension,
  formatBytes,
  formatEta,
  formatSpeed,
  getFileExtension,
} from '../utils/formatters';
import { LANGUAGE_PACK, tr } from '../i18n/translations';
import { detectProtocol, isPrivateOrLocalHost, normalizeSmartUrl } from '../services/protocolParser';
import {
  browseRemoteDirectory,
  DirectoryEntry,
  DirectoryListing,
  invokeCommand,
  isNativeEngineEnvironment,
  pickFolder,
} from '../services/tauriBridge';

interface MobileAppShellProps {
  downloads: DownloadItem[];
  settings: AppSettings;
  onUpdateSettings: (newSettings: Partial<AppSettings>) => void;
  onAddDownload: (item: DownloadItem, startImmediately: boolean) => void;
  onResume: (id: string) => void;
  onPause: (id: string) => void;
  onDelete: (id: string) => void;
  onRetry: (id: string) => void;
  onOpenFile: (item: DownloadItem) => void;
  onDeleteByFilter: (mode: 'completed' | 'unfinished') => void;
  onOpenWelcome: () => void;
  totalSpeed: number;
  activeCount: number;
  accentClasses: {
    bg: string;
    text: string;
    border: string;
    badge: string;
  };
  prefillUrl?: string;
  prefillNonce?: number;
}

type MobileTab = 'tasks' | 'discover' | 'settings';
type TaskFilter = 'all' | 'active' | 'completed' | 'other';

function extractMobileFilename(rawUrl: string): string {
  try {
    const parsed = new URL(normalizeSmartUrl(rawUrl));
    const qKeys = ['filename', 'file', 'name', 'fn', 'dl', 'title'];
    for (const k of qKeys) {
      const v = parsed.searchParams.get(k);
      if (v && /\.[a-z0-9]{1,8}$/i.test(v.trim())) {
        return decodeURIComponent(v.trim()).replace(/[\\/:*?"<>|]/g, '_');
      }
    }
    const seg = parsed.pathname.split('/').filter(Boolean).pop() || '';
    if (seg && /\.[a-z0-9]{1,8}$/i.test(seg)) {
      return decodeURIComponent(seg).replace(/[\\/:*?"<>|]/g, '_');
    }
  } catch {
    /* ignore */
  }
  return '';
}

function getHostLabel(url: string): string {
  try {
    return new URL(url).hostname || 'direct';
  } catch {
    return 'local';
  }
}

interface FileVisualBadge {
  Icon: React.FC<{ className?: string }>;
  badge: string;
  colorClass: string;
  bgClass: string;
}

function getFileVisualBadge(filename: string, protocol?: DownloadProtocol): FileVisualBadge {
  const ext = getFileExtension(filename);
  if (protocol === 'torrent' || ext === 'torrent') {
    return { Icon: Magnet, badge: 'TOR', colorClass: 'text-emerald-400', bgClass: 'bg-emerald-500/15 border-emerald-500/30' };
  }
  if (ext === 'apk' || ext === 'xapk' || ext === 'apks') {
    return { Icon: Smartphone, badge: 'APK', colorClass: 'text-emerald-400', bgClass: 'bg-emerald-500/15 border-emerald-500/30' };
  }
  if (['mp4', 'mkv', 'webm', 'mov', 'avi', 'flv', 'ts', 'm4v', '3gp'].includes(ext) || protocol === 'hls' || protocol === 'video') {
    return { Icon: Film, badge: (ext || 'VID').toUpperCase().slice(0, 4), colorClass: 'text-cyan-400', bgClass: 'bg-cyan-500/15 border-cyan-500/30' };
  }
  if (['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'opus', 'wma'].includes(ext)) {
    return { Icon: Music, badge: (ext || 'AUD').toUpperCase().slice(0, 4), colorClass: 'text-violet-400', bgClass: 'bg-violet-500/15 border-violet-500/30' };
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso', 'zst'].includes(ext)) {
    return { Icon: FileArchive, badge: (ext || 'ZIP').toUpperCase().slice(0, 4), colorClass: 'text-amber-400', bgClass: 'bg-amber-500/15 border-amber-500/30' };
  }
  if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'svg', 'bmp'].includes(ext)) {
    return { Icon: ImageIcon, badge: (ext === 'jpeg' ? 'JPG' : ext || 'IMG').toUpperCase().slice(0, 4), colorClass: 'text-pink-400', bgClass: 'bg-pink-500/15 border-pink-500/30' };
  }
  if (['exe', 'msi', 'deb', 'rpm', 'dmg', 'appimage'].includes(ext)) {
    return { Icon: Package, badge: (ext || 'APP').toUpperCase().slice(0, 4), colorClass: 'text-indigo-400', bgClass: 'bg-indigo-500/15 border-indigo-500/30' };
  }
  if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'epub', 'txt', 'csv'].includes(ext)) {
    return { Icon: FileText, badge: (ext || 'DOC').toUpperCase().slice(0, 4), colorClass: 'text-sky-400', bgClass: 'bg-sky-500/15 border-sky-500/30' };
  }
  return { Icon: Globe, badge: (ext || 'FILE').toUpperCase().slice(0, 4), colorClass: 'text-slate-300', bgClass: 'bg-white/[0.08] border-white/[0.14]' };
}

interface MediaOption {
  id: string;
  type: 'video' | 'photo' | 'audio';
  label: string;
  url: string;
  quality?: string;
  ext?: string;
  filename: string;
}

export const MobileAppShell: React.FC<MobileAppShellProps> = ({
  downloads,
  settings,
  onUpdateSettings,
  onAddDownload,
  onResume,
  onPause,
  onDelete,
  onRetry,
  onOpenFile,
  onDeleteByFilter,
  onOpenWelcome,
  totalSpeed,
  activeCount,
  accentClasses,
  prefillUrl,
  prefillNonce,
}) => {
  const [tab, setTab] = useState<MobileTab>('tasks');
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Gopeed-style "New Download" bottom sheet state
  const [sheetOpen, setSheetOpen] = useState(false);
  const [urlInput, setUrlInput] = useState('');
  const [filenameInput, setFilenameInput] = useState('');
  const [filenameTouched, setFilenameTouched] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeSize, setProbeSize] = useState(0);
  const [probeSupportsRange, setProbeSupportsRange] = useState(true);
  const [probeIsFolder, setProbeIsFolder] = useState(false);
  const [probeHint, setProbeHint] = useState('');
  const [mediaPlatform, setMediaPlatform] = useState('');
  const [mediaTitle, setMediaTitle] = useState('');
  const [mediaOptions, setMediaOptions] = useState<MediaOption[]>([]);
  const [selectedMediaId, setSelectedMediaId] = useState('');
  const [mediaNotice, setMediaNotice] = useState('');
  const [connections, setConnections] = useState(Math.min(16, Math.max(1, settings.maxConnectionsPerDownload || 8)));
  const probeTimerRef = useRef<number | null>(null);

  // Task action sheet (long menu on a download card)
  const [selectedTask, setSelectedTask] = useState<DownloadItem | null>(null);

  // Mobile Discover / BDIX Browser state
  const [browseUrl, setBrowseUrl] = useState('');
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState('');
  const [browseListing, setBrowseListing] = useState<DirectoryListing | null>(null);

  const isLightTheme =
    settings.theme === 'light' ||
    settings.theme === 'glass-light' ||
    settings.theme === 'liquid-light' ||
    settings.theme === 'crystal-light';

  // Open new-download sheet automatically if Android Share / Intent sends a link
  useEffect(() => {
    if (prefillUrl && prefillNonce) {
      setUrlInput(prefillUrl);
      setFilenameTouched(false);
      setSheetOpen(true);
      setTab('tasks');
    }
  }, [prefillUrl, prefillNonce]);

  // Debounced auto-probe when user types or pastes a URL in the bottom sheet
  useEffect(() => {
    if (!sheetOpen) return;
    if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current);

    const raw = urlInput.trim();
    if (!raw || raw.length < 4) {
      setProbeSize(0);
      setProbeHint('');
      setProbeIsFolder(false);
      setMediaPlatform('');
      setMediaTitle('');
      setMediaOptions([]);
      setSelectedMediaId('');
      setMediaNotice('');
      if (!filenameTouched) setFilenameInput('');
      return;
    }

    const normalized = normalizeSmartUrl(raw);
    const guessed = extractMobileFilename(normalized);
    if (!filenameTouched && guessed) {
      setFilenameInput(guessed);
    }

    if (!isNativeEngineEnvironment() || /^magnet:/i.test(normalized)) {
      return;
    }

    probeTimerRef.current = window.setTimeout(async () => {
      setProbing(true);
      setProbeHint('');
      setProbeIsFolder(false);
      setMediaPlatform('');
      setMediaTitle('');
      setMediaOptions([]);
      setSelectedMediaId('');
      setMediaNotice('');
      try {
        // Check if it is an HTTP/FTP directory index (e.g. BDIX server) first when no file extension
        const looksLikeFolder =
          normalized.endsWith('/') ||
          (!guessed && /^(https?|ftp|ftps):\/\//i.test(normalized) && (() => {
            try {
              return isPrivateOrLocalHost(new URL(normalized).hostname);
            } catch {
              return false;
            }
          })());

        if (looksLikeFolder) {
          try {
            const listing = await browseRemoteDirectory(normalized);
            if (listing && listing.entries && listing.entries.length > 0) {
              setProbeIsFolder(true);
              setBrowseUrl(listing.current_url || normalized);
              setBrowseListing(listing);
              setProbeHint(`Directory index (${listing.entries.length} items)`);
              setProbing(false);
              return;
            }
          } catch {
            /* Fall through to direct file probe */
          }
        }

        const info = await invokeCommand<any>('probe_target_url', {
          url: normalized,
          headers: settings.userAgent ? { 'User-Agent': settings.userAgent } : undefined,
        });
        if (info?.is_directory) {
          try {
            const listing = await browseRemoteDirectory(info.url || normalized);
            setProbeIsFolder(true);
            setBrowseUrl(listing.current_url || normalized);
            setBrowseListing(listing);
            setProbeHint(`Directory index (${listing.entries.length} items)`);
            return;
          } catch {
            /* ignore */
          }
        }
        if (info?.is_media_page) {
          const opts: MediaOption[] = Array.isArray(info.media_options) ? info.media_options : [];
          setMediaPlatform(String(info.media_platform || 'Social Media'));
          setMediaTitle(String(info.media_title || info.filename || ''));
          setMediaOptions(opts);
          setMediaNotice(String(info.media_notice || ''));
          if (opts.length > 0) {
            const first = opts[0];
            setSelectedMediaId(first.id);
            if (!filenameTouched) setFilenameInput(first.filename);
            setProbeHint(`${info.media_platform || 'Media'} ready — choose Video or Photo`);
          } else {
            setProbeHint(String(info.media_notice || 'No direct media found on page'));
          }
          return;
        }
        const total = Number(info?.total_bytes || 0);
        const supportsRange = Boolean(info?.supports_range);
        if (total > 0) setProbeSize(total);
        setProbeSupportsRange(supportsRange);
        if (!filenameTouched && info?.filename) {
          setFilenameInput(String(info.filename));
        }
        if (total > 0) {
          setProbeHint(supportsRange ? 'Resumable multi-connection link' : 'Single-stream link');
        }
      } catch (err: any) {
        setProbeHint(String(err?.message || '').slice(0, 80));
      } finally {
        setProbing(false);
      }
    }, 500);

    return () => {
      if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current);
    };
  }, [urlInput, sheetOpen, filenameTouched, settings.userAgent]);

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    let other = 0;
    for (const d of downloads) {
      if (d.status === 'downloading' || d.status === 'paused' || d.status === 'queued') active++;
      else if (d.status === 'completed') completed++;
      else other++;
    }
    return { all: downloads.length, active, completed, other };
  }, [downloads]);

  const visibleDownloads = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return downloads.filter((d) => {
      if (taskFilter === 'active' && d.status !== 'downloading' && d.status !== 'paused' && d.status !== 'queued') {
        return false;
      }
      if (taskFilter === 'completed' && d.status !== 'completed') return false;
      if (taskFilter === 'other' && (d.status === 'downloading' || d.status === 'paused' || d.status === 'queued' || d.status === 'completed')) {
        return false;
      }
      if (q && !d.filename.toLowerCase().includes(q) && !d.url.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [downloads, taskFilter, searchQuery]);

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setUrlInput(text.trim());
        setFilenameTouched(false);
      }
    } catch {
      /* Clipboard permission unavailable on older WebView */
    }
  };

  const handleSubmitDownload = (startNow: boolean) => {
    const raw = urlInput.trim();
    if (!raw) return;

    const chosenMedia = mediaOptions.find((m) => m.id === selectedMediaId) || mediaOptions[0];
    const targetRaw = chosenMedia ? chosenMedia.url : raw;
    const normalized = normalizeSmartUrl(targetRaw);
    const protocol: DownloadProtocol = /^magnet:/i.test(normalized)
      ? 'torrent'
      : chosenMedia?.url?.toLowerCase().includes('.m3u8')
      ? 'hls'
      : detectProtocol(normalized);
    const finalName =
      filenameInput.trim() ||
      chosenMedia?.filename ||
      extractMobileFilename(normalized) ||
      `download_${Date.now()}`;
    const ext = getFileExtension(finalName);

    const newItem: DownloadItem = {
      id: `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url: normalized,
      filename: finalName,
      directory: settings.defaultFolder,
      totalBytes: chosenMedia ? 0 : probeSize,
      downloadedBytes: 0,
      speed: 0,
      status: startNow ? 'downloading' : 'queued',
      category: categorizeExtension(ext),
      protocol,
      segmentsCount: chosenMedia ? 4 : probeSupportsRange ? connections : 1,
      segments: [],
      supportsRange: probeSupportsRange,
      isResumable: probeSupportsRange,
      dateAdded: Date.now(),
      priority: 'normal',
    };

    onAddDownload(newItem, startNow);
    setSheetOpen(false);
    setUrlInput('');
    setFilenameInput('');
    setFilenameTouched(false);
    setProbeSize(0);
    setProbeHint('');
    setMediaPlatform('');
    setMediaOptions([]);
    setSelectedMediaId('');
    setMediaNotice('');
    setTab('tasks');
  };

  const handleBrowse = async (targetUrl?: string) => {
    const raw = (targetUrl ?? browseUrl).trim();
    if (!raw) return;
    const normalized = normalizeSmartUrl(raw);
    setBrowseUrl(normalized);
    setBrowseLoading(true);
    setBrowseError('');
    try {
      const listing = await browseRemoteDirectory(normalized);
      setBrowseListing(listing);
    } catch (err: any) {
      setBrowseError(String(err?.message || 'Unable to load directory listing.'));
      setBrowseListing(null);
    } finally {
      setBrowseLoading(false);
    }
  };

  const handleDownloadBrowseEntry = (entry: DirectoryEntry) => {
    const ext = getFileExtension(entry.name);
    const newItem: DownloadItem = {
      id: `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url: entry.url,
      filename: entry.name,
      directory: settings.defaultFolder,
      totalBytes: entry.size_bytes || 0,
      downloadedBytes: 0,
      speed: 0,
      status: 'downloading',
      category: categorizeExtension(ext),
      protocol: detectProtocol(entry.url),
      segmentsCount: Math.min(16, Math.max(1, settings.maxConnectionsPerDownload || 8)),
      segments: [],
      supportsRange: true,
      isResumable: true,
      dateAdded: Date.now(),
      priority: 'normal',
    };
    onAddDownload(newItem, true);
    setTab('tasks');
  };

  const toggleCrystalTheme = () => {
    const next = isLightTheme ? 'crystal-dark' : 'crystal-light';
    onUpdateSettings({ theme: next });
  };

  const cardSurface = isLightTheme
    ? 'bg-white/75 border-slate-900/10 text-slate-900 shadow-sm'
    : 'bg-white/[0.06] border-white/[0.12] text-slate-100 shadow-lg';

  const mutedText = isLightTheme ? 'text-slate-600' : 'text-slate-400';

  return (
    <div className="nova-liquid-shell relative z-10 h-full w-full flex flex-col overflow-hidden select-none">
      {/* Top Gopeed-inspired Mobile Header */}
      <header className="shrink-0 pt-[max(0.75rem,env(safe-area-inset-top))] px-4 pb-2.5 border-b border-white/[0.08] backdrop-blur-xl bg-black/15">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-2xl bg-white/[0.1] border border-white/[0.18] flex items-center justify-center shrink-0 shadow-sm">
              <img src="/nova-logo.png" alt="NOVA" className="w-6 h-6 rounded-lg" draggable={false} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold tracking-tight truncate">NOVA</h1>
                {activeCount > 0 && (
                  <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${accentClasses.badge}`}>
                    {activeCount} · {formatSpeed(totalSpeed)}
                  </span>
                )}
              </div>
              <p className={`text-[11px] truncate ${mutedText}`}>
                {tab === 'tasks'
                  ? `${downloads.length} ${downloads.length === 1 ? 'task' : 'tasks'}`
                  : tab === 'discover'
                  ? 'BDIX, FTP & Folder Browser'
                  : 'Preferences & About'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {tab === 'tasks' && (
              <button
                onClick={() => {
                  setSearchOpen((v) => !v);
                  if (searchOpen) setSearchQuery('');
                }}
                aria-label="Search downloads"
                className="w-9 h-9 rounded-full flex items-center justify-center bg-white/[0.08] border border-white/[0.1] hover:bg-white/[0.14]"
              >
                {searchOpen ? <X className="w-4 h-4" /> : <Search className="w-4 h-4" />}
              </button>
            )}
            <button
              onClick={toggleCrystalTheme}
              aria-label="Toggle light or dark glass theme"
              className="w-9 h-9 rounded-full flex items-center justify-center bg-white/[0.08] border border-white/[0.1] hover:bg-white/[0.14]"
            >
              {isLightTheme ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Collapsible Search Row */}
        {tab === 'tasks' && searchOpen && (
          <div className="mt-2.5">
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-black/25 border border-white/[0.12]">
              <Search className="w-4 h-4 text-slate-400 shrink-0" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search filenames or URLs..."
                autoFocus
                className="flex-1 bg-transparent text-sm outline-none placeholder:text-slate-400"
              />
              {searchQuery && (
                <button onClick={() => setSearchQuery('')} className="text-slate-400">
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Segmented Filter Chips (Tasks Tab) */}
        {tab === 'tasks' && (
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
              {(
                [
                  ['all', `All (${counts.all})`],
                  ['active', `Active (${counts.active})`],
                  ['completed', `Done (${counts.completed})`],
                  ...(counts.other > 0 ? [['other', `Errors (${counts.other})`]] : []),
                ] as [TaskFilter, string][]
              ).map(([key, label]) => {
                const isActive = taskFilter === key;
                return (
                  <button
                    key={key}
                    onClick={() => setTaskFilter(key)}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-all ${
                      isActive
                        ? `${accentClasses.bg} text-slate-950 shadow-sm`
                        : 'bg-white/[0.08] border border-white/[0.1] opacity-80'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {downloads.length > 0 && (
              <button
                onClick={() =>
                  onDeleteByFilter(taskFilter === 'completed' ? 'completed' : 'unfinished')
                }
                title="Clear tasks"
                className={`px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-white/[0.07] border border-white/[0.1] shrink-0 ${mutedText}`}
              >
                {taskFilter === 'completed' ? 'Clear Done' : 'Clear Unfinished'}
              </button>
            )}
          </div>
        )}
      </header>

      {/* Main Scrollable Viewport */}
      <main className="flex-1 overflow-y-auto px-3.5 py-3 space-y-3 pb-24">
        {tab === 'tasks' && (
          <>
            {visibleDownloads.length === 0 ? (
              <div className={`mt-10 mx-auto max-w-sm rounded-3xl border p-7 text-center backdrop-blur-xl ${cardSurface}`}>
                <div className="mx-auto w-14 h-14 rounded-2xl bg-white/[0.08] border border-white/[0.14] flex items-center justify-center mb-3">
                  <Download className={`w-7 h-7 ${accentClasses.text}`} />
                </div>
                <h2 className="text-base font-bold">
                  {downloads.length === 0 ? 'No Downloads Yet' : 'No Matching Downloads'}
                </h2>
                <p className={`text-xs mt-1.5 leading-relaxed ${mutedText}`}>
                  {downloads.length === 0
                    ? 'Tap + below to add any direct file link, BDIX server path, FTP URL, magnet link, or video URL.'
                    : 'Try another filter tab or clear the search text.'}
                </p>
                {downloads.length === 0 && (
                  <button
                    onClick={() => setSheetOpen(true)}
                    className={`mt-4 inline-flex items-center gap-2 px-5 py-2.5 rounded-2xl text-xs font-bold text-slate-950 ${accentClasses.bg} shadow-md`}
                  >
                    <Plus className="w-4 h-4" />
                    <span>New Download</span>
                  </button>
                )}
              </div>
            ) : (
              visibleDownloads.map((item) => {
                const visual = getFileVisualBadge(item.filename, item.protocol);
                const Icon = visual.Icon;
                const pct =
                  item.totalBytes > 0
                    ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100))
                    : item.status === 'completed'
                    ? 100
                    : 0;
                const isRunning = item.status === 'downloading';
                const isDone = item.status === 'completed';
                const isError = item.status === 'error';

                return (
                  <div
                    key={item.id}
                    className={`rounded-2xl border p-3.5 backdrop-blur-xl ${cardSurface}`}
                  >
                    <div className="flex items-start gap-3">
                      <div className={`w-11 h-11 rounded-2xl border flex flex-col items-center justify-center shrink-0 mt-0.5 ${isError ? 'bg-rose-500/15 border-rose-500/30' : visual.bgClass}`}>
                        <Icon className={`w-5 h-5 ${isDone ? 'text-emerald-400' : isError ? 'text-rose-400' : visual.colorClass}`} />
                        <span className={`text-[8.5px] font-extrabold leading-none mt-0.5 tracking-wider ${isError ? 'text-rose-300' : visual.colorClass}`}>
                          {visual.badge}
                        </span>
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-semibold leading-snug break-words line-clamp-2">
                          {item.filename}
                        </div>
                        <div className={`mt-1 flex items-center gap-1.5 text-[11px] flex-wrap ${mutedText}`}>
                          <span className="font-mono truncate max-w-[160px]">
                            {getHostLabel(item.url)}
                          </span>
                          <span>·</span>
                          <span className="uppercase font-semibold">{item.protocol || 'HTTP'}</span>
                          {item.segmentsCount > 1 && (
                            <>
                              <span>·</span>
                              <span>{item.segmentsCount}x</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isDone ? (
                          <button
                            onClick={() => onOpenFile(item)}
                            className={`px-3 py-1.5 rounded-xl text-xs font-bold text-slate-950 ${accentClasses.bg}`}
                          >
                            Open
                          </button>
                        ) : isError ? (
                          <button
                            onClick={() => onRetry(item.id)}
                            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30"
                          >
                            Retry
                          </button>
                        ) : isRunning ? (
                          <button
                            onClick={() => onPause(item.id)}
                            aria-label="Pause"
                            className="w-9 h-9 rounded-full flex items-center justify-center bg-white/[0.1] hover:bg-white/[0.16]"
                          >
                            <Pause className="w-4 h-4" />
                          </button>
                        ) : (
                          <button
                            onClick={() => onResume(item.id)}
                            aria-label="Resume"
                            className={`w-9 h-9 rounded-full flex items-center justify-center text-slate-950 ${accentClasses.bg}`}
                          >
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          </button>
                        )}
                        <button
                          onClick={() => setSelectedTask(item)}
                          aria-label="More options"
                          className="w-8 h-9 rounded-full flex items-center justify-center opacity-70 hover:opacity-100"
                        >
                          <MoreVertical className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                    {/* Progress Bar */}
                    <div className="mt-3">
                      <div className="h-1.5 w-full rounded-full bg-white/[0.1] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            isDone
                              ? 'bg-emerald-400'
                              : isError
                              ? 'bg-rose-400'
                              : accentClasses.bg
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <div className={`mt-1.5 flex items-center justify-between text-[11px] font-mono ${mutedText}`}>
                        <span>
                          {item.totalBytes > 0
                            ? `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)} (${pct}%)`
                            : item.downloadedBytes > 0
                            ? formatBytes(item.downloadedBytes)
                            : 'Preparing...'}
                        </span>
                        <span className="flex items-center gap-1.5">
                          {isRunning && item.speed > 0 && (
                            <span className={`font-semibold ${accentClasses.text}`}>
                              {formatSpeed(item.speed)}
                              {item.etaSeconds && item.etaSeconds > 0
                                ? ` · ${formatEta(item.etaSeconds)}`
                                : ''}
                            </span>
                          )}
                          {isDone && (
                            <span className="inline-flex items-center gap-1 text-emerald-400 font-sans font-semibold">
                              <CheckCircle2 className="w-3 h-3" /> Done
                            </span>
                          )}
                          {item.status === 'paused' && (
                            <span className="inline-flex items-center gap-1 font-sans">
                              <Clock className="w-3 h-3" /> Paused
                            </span>
                          )}
                          {isError && (
                            <span className="inline-flex items-center gap-1 text-rose-400 font-sans">
                              <AlertCircle className="w-3 h-3" /> Failed
                            </span>
                          )}
                        </span>
                      </div>

                      {isError && item.errorMessage && (
                        <div className="mt-1.5 text-[11px] text-rose-300/90 line-clamp-2">
                          {item.errorMessage}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}

        {/* DISCOVER / BDIX / DIRECTORY BROWSER TAB */}
        {tab === 'discover' && (
          <div className="space-y-3">
            <div className={`rounded-2xl border p-4 backdrop-blur-xl space-y-3 ${cardSurface}`}>
              <div>
                <h2 className="text-sm font-bold">BDIX, FTP & Folder Index Browser</h2>
                <p className={`text-xs mt-0.5 ${mutedText}`}>
                  Enter a local BDIX server IP (e.g. <span className="font-mono">172.16.50.7</span>), HTTP index, or FTP address to browse and download files cleanly.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  value={browseUrl}
                  onChange={(e) => setBrowseUrl(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleBrowse()}
                  placeholder="http://172.16.50.7/ or ftp://..."
                  className="flex-1 min-w-0 px-3 py-2.5 rounded-xl bg-black/25 border border-white/[0.12] text-xs font-mono outline-none"
                />
                <button
                  onClick={() => handleBrowse()}
                  disabled={browseLoading}
                  className={`px-4 py-2.5 rounded-xl text-xs font-bold text-slate-950 ${accentClasses.bg} shrink-0 disabled:opacity-50`}
                >
                  {browseLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Open'}
                </button>
              </div>
              {browseError && (
                <div className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl px-3 py-2">
                  {browseError}
                </div>
              )}
            </div>

            {browseListing && (
              <div className={`rounded-2xl border overflow-hidden backdrop-blur-xl ${cardSurface}`}>
                <div className="px-4 py-2.5 border-b border-white/[0.08] flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {browseListing.parent_url && (
                      <button
                        onClick={() => handleBrowse(browseListing.parent_url!)}
                        className="p-1.5 rounded-lg bg-white/[0.08] shrink-0"
                        title="Parent folder"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                    )}
                    <span className="font-mono text-xs truncate">{browseListing.current_url}</span>
                  </div>
                  <span className={`text-[11px] shrink-0 ${mutedText}`}>
                    {browseListing.entries.length} items
                  </span>
                </div>

                <div className="divide-y divide-white/[0.06]">
                  {browseListing.entries.map((entry) => (
                    <button
                      key={entry.url}
                      onClick={() =>
                        entry.is_dir ? handleBrowse(entry.url) : handleDownloadBrowseEntry(entry)
                      }
                      className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-white/[0.05] active:bg-white/[0.09]"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {entry.is_dir ? (
                          <Folder className={`w-5 h-5 shrink-0 ${accentClasses.text}`} />
                        ) : (
                          (() => {
                            const ev = getFileVisualBadge(entry.name);
                            const EIcon = ev.Icon;
                            return (
                              <div className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${ev.bgClass}`}>
                                <EIcon className={`w-4 h-4 ${ev.colorClass}`} />
                              </div>
                            );
                          })()
                        )}
                        <div className="min-w-0">
                          <div className="text-xs font-medium truncate">{entry.name}</div>
                          {!entry.is_dir && entry.size_bytes ? (
                            <div className={`text-[11px] font-mono ${mutedText}`}>
                              {formatBytes(entry.size_bytes)}
                            </div>
                          ) : !entry.is_dir && entry.size_label ? (
                            <div className={`text-[11px] font-mono ${mutedText}`}>
                              {entry.size_label}
                            </div>
                          ) : null}
                        </div>
                      </div>
                      {entry.is_dir ? (
                        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                      ) : (
                        <Download className={`w-4 h-4 shrink-0 ${accentClasses.text}`} />
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* MOBILE SETTINGS & ABOUT TAB */}
        {tab === 'settings' && (
          <div className="space-y-3">
            {/* Appearance & Crystal Glass Card */}
            <div className={`rounded-2xl border p-4 backdrop-blur-xl space-y-3.5 ${cardSurface}`}>
              <div className="text-xs font-bold uppercase tracking-wider opacity-70">
                Crystal Liquid Glass & Theme
              </div>

              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    ['crystal-dark', 'Crystal Dark'],
                    ['crystal-light', 'Crystal Light'],
                    ['liquid-dark', 'Liquid Dark'],
                    ['liquid-light', 'Liquid Light'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    onClick={() => onUpdateSettings({ theme: val })}
                    className={`px-3 py-2.5 rounded-xl text-xs font-semibold border text-left transition-all ${
                      settings.theme === val
                        ? `${accentClasses.bg} text-slate-950 border-transparent`
                        : 'bg-white/[0.06] border-white/[0.1]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div>
                <div className="flex items-center justify-between text-xs mb-1.5">
                  <span>{tr(settings.language, 'blurIntensity')}</span>
                  <span className="font-mono opacity-80">{settings.liquidBlur ?? 55}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={settings.liquidBlur ?? 55}
                  onChange={(e) => onUpdateSettings({ liquidBlur: Number(e.target.value) })}
                  className="w-full accent-cyan-400"
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                <span className="text-xs font-medium">Accent Color</span>
                <div className="flex items-center gap-2">
                  {(
                    [
                      ['cyan', 'bg-cyan-400'],
                      ['emerald', 'bg-emerald-400'],
                      ['violet', 'bg-violet-400'],
                      ['amber', 'bg-amber-400'],
                      ['crimson', 'bg-rose-400'],
                    ] as const
                  ).map(([code, swatch]) => (
                    <button
                      key={code}
                      onClick={() => onUpdateSettings({ accentColor: code })}
                      aria-label={code}
                      className={`w-6 h-6 rounded-full ${swatch} ${
                        settings.accentColor === code ? 'ring-2 ring-white ring-offset-2 ring-offset-slate-900' : 'opacity-70'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {/* Downloads & Language Card */}
            <div className={`rounded-2xl border p-4 backdrop-blur-xl space-y-3.5 ${cardSurface}`}>
              <div className="text-xs font-bold uppercase tracking-wider opacity-70">
                Engine & Language
              </div>

              <div>
                <div className="text-xs font-medium mb-1">Save Folder</div>
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0 px-3 py-2 rounded-xl bg-black/20 border border-white/[0.1] font-mono text-[11px] truncate">
                    {settings.defaultFolder}
                  </div>
                  {isNativeEngineEnvironment() && (
                    <button
                      onClick={async () => {
                        const chosen = await pickFolder(settings.defaultFolder);
                        if (chosen) onUpdateSettings({ defaultFolder: chosen });
                      }}
                      className="px-3 py-2 rounded-xl bg-white/[0.1] text-xs font-semibold shrink-0"
                    >
                      Change
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium">Parallel Connections</span>
                <select
                  value={settings.maxConnectionsPerDownload || 8}
                  onChange={(e) => onUpdateSettings({ maxConnectionsPerDownload: Number(e.target.value) })}
                  className="px-3 py-2 rounded-xl bg-black/25 border border-white/[0.12] text-xs font-semibold"
                >
                  {[1, 2, 4, 8, 16].map((n) => (
                    <option key={n} value={n}>
                      {n} threads
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium">{tr(settings.language, 'languageLabel')}</span>
                <select
                  value={settings.language || 'en'}
                  onChange={(e) => onUpdateSettings({ language: e.target.value })}
                  className="max-w-[58%] px-3 py-2 rounded-xl bg-black/25 border border-white/[0.12] text-xs font-semibold"
                >
                  {LANGUAGE_PACK.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.nativeName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Clean Developer & About Card */}
            <div className={`rounded-2xl border p-4 backdrop-blur-xl space-y-2.5 ${cardSurface}`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Sparkles className={`w-4 h-4 ${accentClasses.text}`} />
                  <span className="text-sm font-bold">NOVA Download Manager</span>
                </div>
              <span className={`px-2 py-0.5 rounded-full text-[11px] font-mono ${accentClasses.badge}`}>
                  v2.6.3
                </span>
              </div>
              <p className="text-xs font-medium">{tr(settings.language, 'developedBy')}</p>
              <a
                href="mailto:artyasif19@gmail.com"
                className="inline-flex items-center gap-1.5 text-xs font-mono text-cyan-300 hover:underline"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>artyasif19@gmail.com</span>
              </a>
              <div className="pt-1">
                <button
                  onClick={onOpenWelcome}
                  className="text-xs font-semibold opacity-80 underline underline-offset-2"
                >
                  {tr(settings.language, 'showWelcomeLabel')}
                </button>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Gopeed Floating Action Button (+) */}
      {tab === 'tasks' && (
        <button
          onClick={() => setSheetOpen(true)}
          aria-label="New Download"
          className={`fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-30 w-14 h-14 rounded-2xl ${accentClasses.bg} text-slate-950 shadow-2xl flex items-center justify-center active:scale-95 transition-transform`}
        >
          <Plus className="w-7 h-7 stroke-[2.5]" />
        </button>
      )}

      {/* Clean 3-Tab Bottom Navigation Bar */}
      <nav className="shrink-0 border-t border-white/[0.1] backdrop-blur-xl bg-black/25 px-3 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex items-center justify-around z-20">
        {(
          [
            ['tasks', 'Tasks', ListChecks],
            ['discover', 'Browse', Compass],
            ['settings', 'Settings', SlidersHorizontal],
          ] as const
        ).map(([id, label, Icon]) => {
          const active = tab === id;
          return (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`flex flex-col items-center gap-1 px-5 py-1.5 rounded-2xl transition-all ${
                active ? `${accentClasses.text} bg-white/[0.1] font-semibold` : `${mutedText}`
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[11px]">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Gopeed-Style "New Download" Bottom Sheet */}
      {sheetOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-end justify-center"
          onClick={() => setSheetOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-t-3xl bg-[#121620] border-t border-white/[0.16] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-4 shadow-2xl text-slate-100"
          >
            <div className="w-10 h-1 rounded-full bg-white/20 mx-auto -mt-1" />

            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">New Download</h3>
                <p className="text-[11px] text-slate-400">
                  Direct link, BDIX IP, FTP, Magnet, or Video URL
                </p>
              </div>
              <button
                onClick={() => setSheetOpen(false)}
                className="w-8 h-8 rounded-full bg-white/[0.08] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://... or http://172.16.50.7/..."
                  autoFocus
                  className="flex-1 min-w-0 px-3.5 py-3 rounded-2xl bg-black/35 border border-white/[0.14] text-xs font-mono outline-none focus:border-cyan-400/70"
                />
                <button
                  onClick={handlePasteClipboard}
                  type="button"
                  title="Paste from clipboard"
                  className="px-3.5 py-3 rounded-2xl bg-white/[0.09] border border-white/[0.12] text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                >
                  <ClipboardPaste className="w-4 h-4" />
                  <span>Paste</span>
                </button>
              </div>

              {(probing || probeSize > 0 || probeHint || mediaOptions.length > 0) && (
                <div className="px-3.5 py-2 rounded-xl bg-white/[0.05] border border-white/[0.08] flex items-center justify-between text-[11px]">
                  <span className="text-slate-300 flex items-center gap-1.5 truncate">
                    {probing && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
                    <span>{probing ? 'Analyzing link & media streams...' : probeHint || 'Link ready'}</span>
                  </span>
                  {probeSize > 0 && (
                    <span className={`font-mono font-bold shrink-0 ${accentClasses.text}`}>
                      {formatBytes(probeSize)}
                    </span>
                  )}
                </div>
              )}

              {/* Social Media Choice: Ask Video, Photo, or Audio when shared/pasted from IG, FB, Threads, X, TikTok, YT */}
              {mediaPlatform && mediaOptions.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-slate-200">
                      {mediaPlatform}: Download Video or Photo?
                    </span>
                    <span className="text-slate-400 truncate max-w-[45%]">{mediaTitle}</span>
                  </div>
                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                    {mediaOptions.map((opt) => {
                      const active = (selectedMediaId || mediaOptions[0]?.id) === opt.id;
                      const OptIcon = opt.type === 'photo' ? ImageIcon : opt.type === 'audio' ? Music : Video;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setSelectedMediaId(opt.id);
                            setFilenameTouched(false);
                            setFilenameInput(opt.filename);
                          }}
                          className={`w-full px-3 py-2.5 rounded-xl border text-left flex items-center justify-between gap-2 ${
                            active
                              ? `${accentClasses.bg} text-slate-950 border-transparent font-bold`
                              : 'bg-white/[0.06] border-white/[0.1] text-slate-200'
                          }`}
                        >
                          <span className="flex items-center gap-2 text-xs min-w-0">
                            <OptIcon className="w-4 h-4 shrink-0" />
                            <span className="truncate">{opt.label}</span>
                          </span>
                          <span className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded ${active ? 'bg-black/20 text-slate-950' : 'bg-white/[0.08] text-slate-300'}`}>
                            {opt.type}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {mediaNotice && mediaOptions.length === 0 && !probing && (
                <div className="px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200">
                  {mediaNotice}
                </div>
              )}

              {probeIsFolder ? (
                <button
                  type="button"
                  onClick={() => {
                    setSheetOpen(false);
                    setTab('discover');
                  }}
                  className={`w-full py-3 rounded-2xl font-bold text-sm text-slate-950 ${accentClasses.bg}`}
                >
                  Browse Folder Contents
                </button>
              ) : (
                <>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-400 mb-1">
                      File Name
                    </label>
                    <input
                      type="text"
                      value={filenameInput}
                      onChange={(e) => {
                        setFilenameTouched(true);
                        setFilenameInput(e.target.value);
                      }}
                      placeholder="Auto-detected on start"
                      className="w-full px-3.5 py-2.5 rounded-2xl bg-black/35 border border-white/[0.12] text-xs outline-none"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-slate-300">Connections</span>
                    <div className="flex items-center gap-1.5">
                      {[1, 4, 8, 16].map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setConnections(n)}
                          className={`px-3 py-1.5 rounded-xl text-xs font-semibold ${
                            connections === n
                              ? `${accentClasses.bg} text-slate-950`
                              : 'bg-white/[0.08] text-slate-300'
                          }`}
                        >
                          {n}x
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={() => handleSubmitDownload(false)}
                      disabled={!urlInput.trim()}
                      className="flex-1 py-3 rounded-2xl bg-white/[0.09] border border-white/[0.14] text-xs font-semibold disabled:opacity-40"
                    >
                      Add to Queue
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSubmitDownload(true)}
                      disabled={!urlInput.trim()}
                      className={`flex-[2] py-3 rounded-2xl text-xs font-bold text-slate-950 ${accentClasses.bg} disabled:opacity-40`}
                    >
                      Start Download
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Task Actions Bottom Sheet */}
      {selectedTask && (
        <div
          className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-end justify-center"
          onClick={() => setSelectedTask(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-t-3xl bg-[#121620] border-t border-white/[0.16] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-2.5 shadow-2xl text-slate-100"
          >
            <div className="pb-2 border-b border-white/[0.08]">
              <div className="text-sm font-bold line-clamp-1">{selectedTask.filename}</div>
              <div className="text-[11px] font-mono text-slate-400 truncate mt-0.5">
                {selectedTask.url}
              </div>
            </div>

            {selectedTask.status === 'completed' && (
              <button
                onClick={() => {
                  onOpenFile(selectedTask);
                  setSelectedTask(null);
                }}
                className="w-full px-4 py-3 rounded-2xl bg-white/[0.06] flex items-center gap-3 text-xs font-semibold"
              >
                <ExternalLink className="w-4 h-4 text-emerald-400" />
                <span>Open File</span>
              </button>
            )}

            <button
              onClick={() => {
                navigator.clipboard?.writeText(selectedTask.url).catch(() => {});
                setSelectedTask(null);
              }}
              className="w-full px-4 py-3 rounded-2xl bg-white/[0.06] flex items-center gap-3 text-xs font-semibold"
            >
              <Copy className="w-4 h-4 text-cyan-400" />
              <span>Copy Download Link</span>
            </button>

            <button
              onClick={() => {
                onDelete(selectedTask.id);
                setSelectedTask(null);
              }}
              className="w-full px-4 py-3 rounded-2xl bg-rose-500/15 border border-rose-500/25 flex items-center gap-3 text-xs font-semibold text-rose-300"
            >
              <Trash2 className="w-4 h-4" />
              <span>Remove Task</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
