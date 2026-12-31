/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { TitleBar } from './components/TitleBar';
import { TopToolbar } from './components/TopToolbar';
import { Sidebar } from './components/Sidebar';
import { DownloadTable } from './components/DownloadTable';
import { AddDownloadModal } from './components/AddDownloadModal';
import { DownloadDetailsModal } from './components/DownloadDetailsModal';
import { VideoSnifferLab } from './components/VideoSnifferLab';
import { SpeedTest } from './components/SpeedTest';
import { TorrentsView } from './components/TorrentsView';
import { UpdateModal } from './components/UpdateModal';
import { DownloadConfirmModal, ExtensionDownloadRequest } from './components/DownloadConfirmModal';
import { BatchDownloadModal } from './components/BatchDownloadModal';
import { BrowserExtensionHub } from './components/BrowserExtensionHub';
import { SettingsModal } from './components/SettingsModal';
import { ScheduleModal } from './components/ScheduleModal';
import { AboutModal } from './components/AboutModal';
import { WelcomeModal } from './components/WelcomeModal';
import { MobileAppShell } from './components/MobileAppShell';
import { 
  DownloadItem, 
  CategoryType, 
  CustomCategory, 
  AppSettings 
} from './types/download';
import { 
  loadStoredDownloads, 
  saveStoredDownloads, 
  loadStoredSettings, 
  saveStoredSettings,
  loadStoredCustomCategories,
  saveStoredCustomCategories
} from './services/storage';
import { getAccentClasses, formatScheduledDateTime } from './utils/formatters';
import { applyThemeToDocument, isTranslucentTheme } from './utils/theme';
import { tr } from './i18n/translations';
import { startRealDownload, pauseRealDownload, cancelRealDownload } from './services/realDownloader';
import { UpdateInfo, checkForUpdate, updateYtdlp, classifyLink, readClipboardText, fetchAllDownloads, getNativeDefaultFolder, invokeCommand, isAndroidEnvironment, isNativeEngineEnvironment, isTauriEnvironment, setAutostart, setupNativeDownloadListeners, takeAndroidSharedUrl, deleteDownloadsBatch, deleteDownloadsByFilter } from './services/tauriBridge';
import { listen } from '@tauri-apps/api/event';

export default function App() {
  const [downloads, setDownloads] = useState<DownloadItem[]>(loadStoredDownloads);
  const [settings, setSettings] = useState<AppSettings>(loadStoredSettings);
  const [customCategories, setCustomCategories] = useState<CustomCategory[]>(loadStoredCustomCategories);

  const [selectedCategory, setSelectedCategory] = useState<CategoryType>('all');
  const [selectedCustomCategory, setSelectedCustomCategory] = useState<string | undefined>();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const [activeView, setActiveView] = useState<'downloads' | 'video_sniffer' | 'browser_hub' | 'speed_test' | 'torrents'>('downloads');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [videoPrefill, setVideoPrefill] = useState<{ url: string; quality?: string; nonce: number } | null>(null);
  const [extRequest, setExtRequest] = useState<ExtensionDownloadRequest | null>(null);
  const [isBatchOpen, setIsBatchOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [clipOffer, setClipOffer] = useState<{ url: string; kind: string } | null>(null);
  const [powerCountdown, setPowerCountdown] = useState<{ action: string; left: number } | null>(null);
  const lastClipRef = useRef<string | null>(null);
  const dismissedClipsRef = useRef<Set<string>>(new Set());
  const addOpenRef = useRef(false);
  const armedRef = useRef(false);
  const autoMagnetRef = useRef<((url: string) => void) | null>(null);
  const downloadsRef = useRef<DownloadItem[]>([]);
  const autoAddRef = useRef(false);
  const lastSelectedIdRef = useRef<string | null>(null);

  const [isMobileViewport, setIsMobileViewport] = useState(
    () => isAndroidEnvironment() || (typeof window !== 'undefined' && window.innerWidth < 768)
  );

  // Keep mobile vs desktop UI responsive across phone/tablet/desktop viewports
  useEffect(() => {
    const onResize = () => {
      setIsMobileViewport(isAndroidEnvironment() || window.innerWidth < 768);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Opens Add Download with a link (copied link, magnet: handler, second NOVA launch)
  const openAddWithLink = (url: string) => {
    setVideoPrefill({ url, nonce: Date.now() });
    if (!isMobileViewport) {
      setIsAddModalOpen(true);
    }
  };
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [isScheduleModalOpen, setIsScheduleModalOpen] = useState(false);
  const [isAboutModalOpen, setIsAboutModalOpen] = useState(false);
  const [isWelcomeOpen, setIsWelcomeOpen] = useState(() => settings.showWelcomeOnStartup !== false);
  const [scheduledItem, setScheduledItem] = useState<DownloadItem | null>(null);
  const [detailedItem, setDetailedItem] = useState<DownloadItem | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const accentClasses = getAccentClasses(settings.accentColor);

  // Desktop & Android: replace placeholder download folder with the real Downloads/NOVA folder
  useEffect(() => {
    if (!isNativeEngineEnvironment()) return;
    if (settings.defaultFolder !== 'C:\\Downloads\\NOVA' && !settings.defaultFolder.startsWith('C:\\Users')) {
      if (!isAndroidEnvironment()) return;
    }
    if (isAndroidEnvironment() && settings.defaultFolder.startsWith('/storage')) return;
    if (!isAndroidEnvironment() && settings.defaultFolder !== 'C:\\Downloads\\NOVA') return;
    getNativeDefaultFolder().then((dir) => {
      if (dir) setSettings((prev) => ({ ...prev, defaultFolder: dir }));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Android Share Sheet ("Share -> NOVA"): capture incoming shared URLs immediately
  useEffect(() => {
    if (!isAndroidEnvironment()) return;
    const initial = takeAndroidSharedUrl();
    if (initial) openAddWithLink(initial);
    const onShare = (e: Event) => {
      const det = (e as CustomEvent<any>).detail;
      const shared = String(typeof det === 'string' ? det : det?.url || '').trim();
      if (shared) openAddWithLink(shared);
    };
    window.addEventListener('nova-android-share', onShare);
    return () => window.removeEventListener('nova-android-share', onShare);
  }, []);

  // Requests coming from the browser extension (IDM-style dialogs)
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const unlisteners: Array<() => void> = [];
    let disposed = false;
    (async () => {
      try {
        const a = await listen<{ url: string; filename: string; totalBytes: number; mimeType: string; referrer: string }>(
          'extension-download-request',
          (e) => setExtRequest({ ...e.payload, nonce: Date.now() })
        );
        const b = await listen<{ url: string; quality?: string }>('extension-video-request', (e) => {
          setVideoPrefill({ url: e.payload.url, quality: e.payload.quality, nonce: Date.now() });
          setIsAddModalOpen(true);
        });
        const c = await listen<{ url: string }>('open-link', (e) => openAddWithLink(e.payload.url));
        // tray menu: Add download / Add batch / Scheduler / Options
        const t1 = await listen<{ action: string }>('tray-action', (e) => {
          const act = e.payload.action;
          if (act === 'add') {
            setVideoPrefill(null);
            setIsAddModalOpen(true);
          } else if (act === 'batch') {
            setIsBatchOpen(true);
          } else if (act === 'options') {
            setIsSettingsModalOpen(true);
          } else if (act === 'sched') {
            const candidate = downloadsRef.current.find((d) => d.status === 'paused' || d.status === 'queued' || d.status === 'error');
            if (candidate) {
              setScheduledItem(candidate);
              setIsScheduleModalOpen(true);
            } else {
              showToast('Select a download in the list, then use Schedule');
            }
          }
        });
        // tray menu: Speed Limiter
        const t2 = await listen<{ kib: number }>('speed-limit-changed', (e) => {
          const kib = e.payload.kib;
          setSettings((prev) => ({ ...prev, speedLimitEnabled: kib > 0, speedLimitKBps: kib > 0 ? kib : prev.speedLimitKBps }));
        });
        // downloads started from the small pop-up windows appear in the main list too
        const d = await listen<DownloadItem>('dialog-download-started', (e) => {
          const it = e.payload;
          setDownloads((prev) => (prev.some((x) => x.id === it.id) ? prev : [it, ...prev]));
        });
        if (disposed) {
          a();
          b();
          c();
          d();
          t1();
          t2();
        } else {
          unlisteners.push(a, b, c, d, t1, t2);
        }
        // magnet link or .torrent file NOVA was started with
        invokeCommand<string | null>('take_initial_link')
          .then((link) => {
            if (link) openAddWithLink(link);
          })
          .catch(() => {});
      } catch (err) {
        console.warn('Extension event listeners failed:', err);
      }
    })();
    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
  }, []);

  // Send network / behaviour settings to the engine
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invokeCommand('set_network_config', {
      config: {
        mode: settings.proxyMode,
        host: settings.proxyHost,
        port: Number(settings.proxyPort) || 0,
        username: settings.proxyUser,
        password: settings.proxyPass,
      },
    }).catch(() => {});
  }, [settings.proxyMode, settings.proxyHost, settings.proxyPort, settings.proxyUser, settings.proxyPass]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invokeCommand('set_max_concurrent', { value: settings.maxConcurrentDownloads }).catch(() => {});
  }, [settings.maxConcurrentDownloads]);

  // Real overall speed limit (also used by the tray menu)
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invokeCommand('set_speed_limit', { kib: settings.speedLimitEnabled ? Math.max(0, Math.floor(settings.speedLimitKBps)) : 0 }).catch(() => {});
  }, [settings.speedLimitEnabled, settings.speedLimitKBps]);

  useEffect(() => {
    downloadsRef.current = downloads;
  }, [downloads]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invokeCommand('set_close_to_tray', { enabled: settings.minimizeToTray }).catch(() => {});
  }, [settings.minimizeToTray]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invokeCommand('set_torrent_settings', {
      seedRatio: settings.torrentSeedRatio || 0,
      downKib: Math.max(0, Math.floor(settings.torrentDownLimit || 0)),
      upKib: Math.max(0, Math.floor(settings.torrentUpLimit || 0)),
    }).catch(() => {});
  }, [settings.torrentSeedRatio, settings.torrentDownLimit, settings.torrentUpLimit]);

  useEffect(() => {
    autoAddRef.current = settings.autoAddMagnets;
  }, [settings.autoAddMagnets]);

  // Clipboard monitor: offer to download links that were just copied
  useEffect(() => {
    addOpenRef.current = isAddModalOpen;
  }, [isAddModalOpen]);

  useEffect(() => {
    if (!isTauriEnvironment() || !settings.clipboardMonitor) return;
    let stopped = false;
    const tick = async () => {
      const text = (await readClipboardText()).trim();
      if (stopped) return;
      if (lastClipRef.current === null) {
        lastClipRef.current = text; // ignore whatever was copied before NOVA looked
        return;
      }
      if (text === lastClipRef.current) return;
      lastClipRef.current = text;
      if (addOpenRef.current) return;
      const kind = classifyLink(text);
      if (!kind || dismissedClipsRef.current.has(text)) return;
      if (kind === 'magnet' && autoAddRef.current && autoMagnetRef.current) {
        autoMagnetRef.current(text);
        return;
      }
      setClipOffer({ url: text, kind });
    };
    const timer = setInterval(tick, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [settings.clipboardMonitor]);

  useEffect(() => {
    if (!clipOffer) return;
    const t = setTimeout(() => setClipOffer(null), 15000);
    return () => clearTimeout(t);
  }, [clipOffer]);

  // "When all downloads finish": exit / sleep / shut down after a 20 second warning
  useEffect(() => {
    const active = downloads.some((d) => d.status === 'downloading');
    const pending = downloads.some((d) => d.status === 'queued');
    if (active) armedRef.current = true;
    if (armedRef.current && !active && !pending && settings.afterDownloads !== 'none' && !powerCountdown) {
      armedRef.current = false;
      setPowerCountdown({ action: settings.afterDownloads, left: 20 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [downloads, settings.afterDownloads]);

  useEffect(() => {
    if (!powerCountdown) return;
    if (powerCountdown.left <= 0) {
      invokeCommand('power_action', { action: powerCountdown.action }).catch(() => {});
      setSettings((prev) => ({ ...prev, afterDownloads: 'none' }));
      setPowerCountdown(null);
      return;
    }
    const t = setTimeout(() => setPowerCountdown((c) => (c ? { ...c, left: c.left - 1 } : c)), 1000);
    return () => clearTimeout(t);
  }, [powerCountdown]);

  // Look for a new NOVA version at start (and when Settings > Check for updates finds one)
  useEffect(() => {
    const onFound = (e: Event) => setUpdateInfo((e as CustomEvent<UpdateInfo>).detail);
    window.addEventListener('nova-update-found', onFound);
    return () => window.removeEventListener('nova-update-found', onFound);
  }, []);

  useEffect(() => {
    if (!isTauriEnvironment() || !settings.checkUpdatesOnStart) return;
    const t = setTimeout(async () => {
      try {
        const info = await checkForUpdate();
        if (info.available && info.latest !== settings.skippedVersion) setUpdateInfo(info);
      } catch {
        /* offline or releases not public: stay quiet */
      }
    }, 6000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep yt-dlp (video downloader) current: one quiet check per day
  useEffect(() => {
    if (!isTauriEnvironment() || !settings.autoUpdateYtdlp) return;
    const KEY = 'nova_ytdlp_last_check';
    const last = Number(localStorage.getItem(KEY) || 0);
    if (Date.now() - last < 24 * 60 * 60 * 1000) return;
    const t = setTimeout(async () => {
      try {
        const r = await updateYtdlp();
        localStorage.setItem(KEY, String(Date.now()));
        if (r.updated) showToast(`Video downloader updated to ${r.new_version}`);
      } catch {
        /* try again at the next start */
      }
    }, 20000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Start with Windows
  useEffect(() => {
    setAutostart(settings.startWithWindows);
  }, [settings.startWithWindows]);

  // Apply the selected theme (dark | light | glass-* | liquid-*)
  useEffect(() => {
    applyThemeToDocument(settings);
  }, [settings.theme, settings.glassStyle, settings.customColors, settings.customBgImage, settings.liquidBlur]);

  // Sync state to storage
  useEffect(() => {
    saveStoredDownloads(downloads);
  }, [downloads]);

  useEffect(() => {
    saveStoredSettings(settings);
  }, [settings]);

  useEffect(() => {
    saveStoredCustomCategories(customCategories);
  }, [customCategories]);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3000);
  };

  // Play audio chime on completion if enabled
  const playChime = () => {
    if (!settings.soundNotification) return;
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15); // A5
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {
      // AudioContext muted/unsupported
    }
  };

  // Tracks active in-flight real stream tasks to prevent duplicate downloads
  const activeTransfersRef = useRef<Set<string>>(new Set());

  // 1. WEB PREVIEW DOWNLOAD WORKER: (Only runs in dev/browser preview; desktop Rust & Android Kotlin engines execute native transfers)
  useEffect(() => {
    if (isNativeEngineEnvironment()) {
      return;
    }

    downloads.forEach((item) => {
      if (item.status === 'downloading' && !activeTransfersRef.current.has(item.id)) {
        activeTransfersRef.current.add(item.id);

        startRealDownload(item, (update) => {
          setDownloads((prev) =>
            prev.map((d) => {
              if (d.id !== item.id) return d;

              const now = Date.now();
              const newSpeed = update.speed || 0;
              const currentHistory = d.speedHistory || [];
              const updatedHistory = [
                ...currentHistory.slice(-50),
                { time: now, speed: update.isFinished ? 0 : newSpeed },
              ];

              if (update.isFinished) {
                activeTransfersRef.current.delete(item.id);
                playChime();
                showToast(`Download Complete: ${item.filename}`);

                return {
                  ...d,
                  downloadedBytes: update.downloadedBytes,
                  speed: 0,
                  status: 'completed',
                  dateFinished: now,
                  segments: update.segments,
                  speedHistory: updatedHistory,
                  sha256Calculated: update.sha256Calculated || d.sha256Calculated,
                  blobUrl: update.blobUrl || d.blobUrl,
                };
              }

              if (update.error) {
                activeTransfersRef.current.delete(item.id);
                showToast(`Download Error: ${update.error}`);
                return {
                  ...d,
                  speed: 0,
                  status: 'error',
                  errorMessage: update.error,
                };
              }

              // Real byte progress delivered by network reader
              return {
                ...d,
                downloadedBytes: update.downloadedBytes,
                speed: newSpeed,
                segments: update.segments,
                speedHistory: updatedHistory,
              };
            })
          );
        }).catch((err) => {
          activeTransfersRef.current.delete(item.id);
          setDownloads((prev) =>
            prev.map((d) => (d.id === item.id ? { ...d, status: 'error', errorMessage: err.message, speed: 0 } : d))
          );
        });
      }
    });
  }, [downloads]);

  // 2. SCHEDULER & QUEUE ORCHESTRATION (No fake byte generation)
  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();

      setDownloads((prevDownloads) => {
        let hasChanges = false;
        const triggeredNames: string[] = [];

        // Check scheduled downloads whose time has arrived
        let updated = prevDownloads.map((item) => {
          if (item.status === 'scheduled' && item.scheduledTime && now >= item.scheduledTime) {
            hasChanges = true;
            triggeredNames.push(item.filename);
            return {
              ...item,
              status: 'downloading' as const,
              scheduledTime: undefined,
              dateAdded: now,
            };
          }
          return item;
        });

        if (triggeredNames.length > 0) {
          playChime();
          showToast(`Scheduled timer triggered: ${triggeredNames.join(', ')}`);
        }

        // Queue scheduler promotion
        const downloadingCount = updated.filter((d) => d.status === 'downloading').length;
        if (downloadingCount < settings.maxConcurrentDownloads) {
          const slots = settings.maxConcurrentDownloads - downloadingCount;
          let promoted = 0;
          updated = updated.map((item) => {
            if (item.status === 'queued' && promoted < slots) {
              promoted++;
              hasChanges = true;
              return { ...item, status: 'downloading' as const };
            }
            return item;
          });
        }

        return hasChanges ? updated : prevDownloads;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [settings.maxConcurrentDownloads]);

  // 3. BACKEND SYNC: Synchronize actual engine state and downloads queued via extension
  useEffect(() => {
    let isSubscribed = true;
    const syncWithBackend = async () => {
      try {
        const backendItems = await fetchAllDownloads();
        if (!isSubscribed || !backendItems) return;

        setDownloads((prev) => {
          const backendMap = new Map(backendItems.map((b) => [b.id, b]));

          // Update existing downloads with actual native engine state
          const updated = prev.map((item) => {
            const b = backendMap.get(item.id);
            if (!b) return item;
            return {
              ...item,
              filename: item.protocol === 'video' && b.filename ? b.filename : item.filename,
              directory: item.protocol === 'video' && b.directory ? b.directory : item.directory,
              downloadedBytes: b.downloadedBytes,
              totalBytes: b.totalBytes || item.totalBytes,
              status: b.status,
              speed: b.speed || (b.status === 'downloading' ? item.speed : 0),
              dateFinished: b.dateFinished || item.dateFinished,
              errorMessage: b.errorMessage || item.errorMessage,
            };
          });

          // Add new items from native backend / extension
          const existingIds = new Set(prev.map((d) => d.id));
          const newItems = backendItems.filter((b) => !existingIds.has(b.id));
          if (newItems.length > 0) {
            showToast(`Received ${newItems.length} download(s) from native engine`);
            return [...newItems, ...updated];
          }
          return updated;
        });
      } catch {
        // Standby
      }
    };

    const syncInterval = setInterval(syncWithBackend, 2500);
    return () => {
      isSubscribed = false;
      clearInterval(syncInterval);
    };
  }, []);

  // 4. LIVE ENGINE EVENTS: Real-time progress, speed, segments, completion, and errors (Desktop & Android)
  useEffect(() => {
    if (!isNativeEngineEnvironment()) return;

    let cleanupFn: (() => void) | undefined;
    setupNativeDownloadListeners({
      onProgress: (payload) => {
        setDownloads((prev) =>
          prev.map((d) => {
            if (d.id !== payload.id) return d;
            const now = Date.now();
            const currentHistory = d.speedHistory || [];
            const updatedHistory = [
              ...currentHistory.slice(-50),
              { time: now, speed: payload.speed_bytes_sec },
            ];
            const mappedSegments = payload.segments.map((s) => ({
              id: s.id,
              startByte: s.start_byte,
              endByte: s.end_byte,
              downloadedBytes: s.downloaded_bytes,
              speed: s.speed_bytes_sec,
              isFinished: s.is_finished,
              isActive: !s.is_finished,
            }));

            return {
              ...d,
              filename: payload.filename ? payload.filename : d.filename,
              etaSeconds: payload.eta_seconds,
              downloadedBytes: payload.downloaded_bytes,
              totalBytes: payload.total_bytes > 0 ? payload.total_bytes : d.totalBytes,
              speed: payload.speed_bytes_sec,
              status: 'downloading',
              segments: mappedSegments.length > 0 ? mappedSegments : d.segments,
              speedHistory: updatedHistory,
            };
          })
        );
      },
      onCompleted: (payload) => {
        playChime();
        setDownloads((prev) =>
          prev.map((d) => {
            if (d.id !== payload.id) return d;
            return {
              ...d,
              filename: payload.filename ? payload.filename : d.filename,
              etaSeconds: 0,
              downloadedBytes: payload.total_bytes > 0 ? payload.total_bytes : d.totalBytes,
              totalBytes: payload.total_bytes > 0 ? payload.total_bytes : d.totalBytes,
              speed: 0,
              status: 'completed',
              dateFinished: Date.now(),
              sha256Calculated: payload.sha256_calculated || d.sha256Calculated,
            };
          })
        );
        showToast(`Download Complete: ${payload.filename || payload.id}`);
      },
      onError: (payload) => {
        setDownloads((prev) =>
          prev.map((d) => {
            if (d.id !== payload.id) return d;
            return {
              ...d,
              speed: 0,
              status: 'error',
              errorMessage: payload.error,
            };
          })
        );
        showToast(`Download Error: ${payload.error}`);
      },
      onStatusChanged: (payload) => {
        setDownloads((prev) =>
          prev.map((d) => {
            if (d.id !== payload.id) return d;
            return {
              ...d,
              status: payload.status as any,
              speed: payload.status === 'downloading' ? d.speed : 0,
            };
          })
        );
      },
    }).then((unlisten) => {
      cleanupFn = unlisten;
    });

    return () => {
      if (cleanupFn) cleanupFn();
    };
  }, []);

  // Global aggregate download speed
  const totalSpeed = downloads
    .filter(d => d.status === 'downloading')
    .reduce((acc, curr) => acc + curr.speed, 0);

  const activeCount = downloads.filter(d => d.status === 'downloading').length;

  // Filter downloads
  const filteredDownloads = downloads.filter(item => {
    // Search query filter
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchName = item.filename.toLowerCase().includes(q);
      const matchUrl = item.url.toLowerCase().includes(q);
      const matchHash = item.sha256Calculated?.toLowerCase().includes(q) || item.sha256Expected?.toLowerCase().includes(q);
      if (!matchName && !matchUrl && !matchHash) return false;
    }

    // Custom category filter
    if (selectedCustomCategory) {
      const cat = customCategories.find(c => c.id === selectedCustomCategory);
      if (cat) {
        const ext = item.filename.split('.').pop()?.toLowerCase() || '';
        return cat.extensions.includes(ext) || item.customCategoryName === cat.name;
      }
    }

    // Main category filter
    switch (selectedCategory) {
      case 'downloading':
        return item.status === 'downloading';
      case 'scheduled':
        return item.status === 'scheduled';
      case 'queued':
        return item.status === 'queued';
      case 'completed':
        return item.status === 'completed';
      case 'failed':
        return item.status === 'error' || item.status === 'paused';
      case 'video_audio':
        return item.category === 'video_audio';
      case 'documents':
        return item.category === 'documents';
      case 'compressed':
        return item.category === 'compressed';
      case 'applications':
        return item.category === 'applications';
      case 'all':
      default:
        return true;
    }
  });

  // Action Handlers
  const handleToggleSelect = (id: string, shiftKey: boolean) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (shiftKey && lastSelectedIdRef.current) {
        const ids = filteredDownloads.map(d => d.id);
        const startIdx = ids.indexOf(lastSelectedIdRef.current);
        const endIdx = ids.indexOf(id);
        if (startIdx !== -1 && endIdx !== -1) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          for (let i = lo; i <= hi; i++) {
            next.add(ids[i]);
          }
          return next;
        }
      }
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      lastSelectedIdRef.current = id;
      return next;
    });
  };

  const handleSelectAll = () => {
    if (selectedIds.size === filteredDownloads.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredDownloads.map(d => d.id)));
    }
  };

  const handleResume = async (id: string) => {
    activeTransfersRef.current.delete(id);
    try {
      await invokeCommand('resume_download', { id });
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'downloading', scheduledTime: undefined, errorMessage: undefined } : d));
      showToast('Download resumed');
    } catch (err: any) {
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'error', errorMessage: err.message } : d));
      showToast(`Resume failed: ${err.message}`);
    }
  };

  const handlePause = async (id: string) => {
    activeTransfersRef.current.delete(id);
    pauseRealDownload(id);
    try {
      await invokeCommand('pause_download', { id });
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'paused', speed: 0 } : d));
      showToast('Download paused');
    } catch (err: any) {
      showToast(`Pause failed: ${err.message}`);
    }
  };

  const handleStop = async (id: string) => {
    activeTransfersRef.current.delete(id);
    pauseRealDownload(id);
    try {
      await invokeCommand('cancel_download', { id });
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'paused', speed: 0 } : d));
      showToast('Download stopped');
    } catch (err: any) {
      showToast(`Stop failed: ${err.message}`);
    }
  };

  const handleDelete = async (id: string) => {
    activeTransfersRef.current.delete(id);
    cancelRealDownload(id);
    try {
      await invokeCommand('delete_download_item', { id });
      setDownloads(prev => prev.filter(d => d.id !== id));
      setSelectedIds(prev => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      showToast('Removed from download list');
    } catch (err: any) {
      showToast(`Delete failed: ${err.message}`);
    }
  };

  // Video-site links go to the video downloader; everything else to the normal engine
  const startNativeDownload = (item: DownloadItem) =>
    item.protocol === 'video'
      ? invokeCommand('start_video_download', {
          request: {
            id: item.id,
            url: item.url,
            directory: item.directory,
            quality: item.videoQuality || 'best',
            cookies_browser: item.cookiesBrowser && item.cookiesBrowser !== 'none' ? item.cookiesBrowser : null,
            cookies: item.cookies || null,
            headers: item.headers || null,
            referer: item.headers?.Referer || item.headers?.referer || null,
            title: item.filename && !item.filename.startsWith('Fetching') ? item.filename : null,
          },
        })
      : item.protocol === 'torrent'
      ? invokeCommand('start_torrent', {
          request: {
            id: item.id,
            url: item.url,
            directory: item.directory,
            cookies: item.cookies || null,
            headers: item.headers || null,
          },
        })
      : invokeCommand('start_download', { request: item });

  // "Download later": stored as queued in the engine; it starts when a download slot is free
  const queueNativeDownload = (item: DownloadItem) =>
    invokeCommand('queue_download', {
      request: {
        id: item.id,
        url: item.url,
        filename: item.filename,
        directory: item.directory,
        category: item.category,
        protocol: item.protocol,
        total_bytes: item.totalBytes,
        segments_count: item.segmentsCount,
        quality: item.videoQuality,
      },
    });

  const handleRetry = async (id: string) => {
    activeTransfersRef.current.delete(id);
    const item = downloads.find(d => d.id === id);
    if (!item) return;
    try {
      await startNativeDownload(item);
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'downloading', errorMessage: undefined } : d));
      showToast('Retrying transfer');
    } catch (err: any) {
      setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'error', errorMessage: err.message } : d));
      showToast(`Retry failed: ${err.message}`);
    }
  };

  const handleResumeSelected = async () => {
    let successCount = 0;
    let failCount = 0;
    for (const id of Array.from(selectedIds)) {
      activeTransfersRef.current.delete(id);
      try {
        await invokeCommand('resume_download', { id });
        successCount++;
        setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'downloading', scheduledTime: undefined } : d));
      } catch {
        failCount++;
      }
    }
    if (failCount > 0) {
      showToast(`Resumed ${successCount} downloads (${failCount} failed)`);
    } else {
      showToast(`Resumed ${successCount} downloads`);
    }
  };

  const handlePauseSelected = async () => {
    for (const id of Array.from(selectedIds)) {
      activeTransfersRef.current.delete(id);
      pauseRealDownload(id);
      try {
        await invokeCommand('pause_download', { id });
        setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'paused', speed: 0 } : d));
      } catch {}
    }
    showToast(`Paused selected downloads`);
  };

  const handleStopSelected = async () => {
    for (const id of Array.from(selectedIds)) {
      activeTransfersRef.current.delete(id);
      pauseRealDownload(id);
      try {
        await invokeCommand('cancel_download', { id });
        setDownloads(prev => prev.map(d => d.id === id ? { ...d, status: 'paused', speed: 0 } : d));
      } catch {}
    }
    showToast(`Stopped selected downloads`);
  };

  const handleDeleteSelected = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    ids.forEach((id) => {
      activeTransfersRef.current.delete(id);
      cancelRealDownload(id);
    });
    try {
      await deleteDownloadsBatch(ids);
      setDownloads(prev => prev.filter(d => !selectedIds.has(d.id)));
      setSelectedIds(new Set());
      showToast(`Deleted ${ids.length} marked download${ids.length === 1 ? '' : 's'}`);
    } catch (err: any) {
      showToast(`Delete marked failed: ${err?.message || err}`);
    }
  };

  const handleDeleteByFilter = async (filter: 'unfinished' | 'completed' | 'paused_failed' | 'all') => {
    const labelMap: Record<typeof filter, string> = {
      unfinished: 'all unfinished downloads',
      completed: 'all completed downloads',
      paused_failed: 'all paused and failed downloads',
      all: 'ALL downloads from history',
    };
    if ((filter === 'unfinished' || filter === 'all') && !window.confirm(`Remove ${labelMap[filter]}?`)) {
      return;
    }

    const matchPredicate = (d: DownloadItem) => {
      if (filter === 'unfinished') return d.status !== 'completed';
      if (filter === 'completed') return d.status === 'completed';
      if (filter === 'paused_failed') return d.status === 'paused' || d.status === 'error';
      return true;
    };

    const targets = downloads.filter(matchPredicate);
    targets.forEach((d) => {
      activeTransfersRef.current.delete(d.id);
      cancelRealDownload(d.id);
    });

    try {
      await deleteDownloadsByFilter(filter);
      setDownloads(prev => prev.filter(d => !matchPredicate(d)));
      setSelectedIds(prev => {
        const next = new Set(prev);
        targets.forEach(d => next.delete(d.id));
        return next;
      });
      showToast(`Removed ${targets.length} item${targets.length === 1 ? '' : 's'} (${labelMap[filter]})`);
    } catch (err: any) {
      showToast(`Cleanup failed: ${err?.message || err}`);
    }
  };

  const handlePauseAll = async () => {
    const targets = downloads.filter(d => d.status === 'downloading' || d.status === 'queued');
    for (const d of targets) {
      activeTransfersRef.current.delete(d.id);
      pauseRealDownload(d.id);
      try {
        await invokeCommand('pause_download', { id: d.id });
      } catch {}
    }
    setDownloads(prev =>
      prev.map(d => (d.status === 'downloading' || d.status === 'queued' ? { ...d, status: 'paused', speed: 0 } : d))
    );
    showToast(`Paused ${targets.length} download${targets.length === 1 ? '' : 's'}`);
  };

  const handleResumeAll = async () => {
    const targets = downloads.filter(d => d.status === 'paused' || d.status === 'error');
    let okCount = 0;
    for (const d of targets) {
      activeTransfersRef.current.delete(d.id);
      try {
        await invokeCommand('resume_download', { id: d.id });
        okCount++;
      } catch {}
    }
    setDownloads(prev =>
      prev.map(d => (d.status === 'paused' || d.status === 'error' ? { ...d, status: 'downloading', errorMessage: undefined } : d))
    );
    showToast(`Resumed ${okCount} download${okCount === 1 ? '' : 's'}`);
  };

  const handleClearCompleted = () => {
    handleDeleteByFilter('completed');
  };

  // Keyboard shortcuts: Ctrl+A (Select All visible), Delete (Delete Marked)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeView !== 'downloads' || isAddModalOpen || isSettingsModalOpen || isBatchOpen || isScheduleModalOpen || Boolean(detailedItem)) {
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(filteredDownloads.map(d => d.id)));
      } else if (e.key === 'Delete' && selectedIds.size > 0) {
        e.preventDefault();
        handleDeleteSelected();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleAddDownload = async (item: DownloadItem, startImmediately: boolean) => {
    try {
      if (startImmediately) {
        await startNativeDownload(item);
        showToast(`Started: ${item.filename}`);
      } else {
        if (item.status === 'queued' && isNativeEngineEnvironment()) {
          await queueNativeDownload(item);
        }
        showToast(`Queued: ${item.filename}`);
      }
      setDownloads(prev => [item, ...prev]);
    } catch (err: any) {
      showToast(`Failed to add download: ${err.message}`);
      setDownloads(prev => [{ ...item, status: 'error', errorMessage: err.message }, ...prev]);
    }
  };

  autoMagnetRef.current = (url: string) => {
    let name = 'Fetching torrent info...';
    try {
      const dn = new URLSearchParams(url.replace(/^magnet:\?/i, '')).get('dn');
      if (dn) name = dn;
    } catch {
      /* keep default */
    }
    const item: DownloadItem = {
      id: `dl-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      url,
      filename: name,
      directory: settings.defaultFolder,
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
    };
    handleAddDownload(item, true);
  };

  const fullPathOf = (item: DownloadItem) => {
    const dir = item.directory.replace(/[\\/]+$/, '');
    const sep = dir.includes('/') && !dir.includes('\\') ? '/' : '\\';
    return `${dir}${sep}${item.filename}`;
  };

  const handleOpenFile = (item: DownloadItem) => {
    if (!isNativeEngineEnvironment()) {
      showToast(`Opening file: ${item.filename}`);
      return;
    }
    invokeCommand('open_file', { path: fullPathOf(item) }).catch(() => showToast('The file was not found'));
  };

  const handleOpenFolder = (item: DownloadItem) => {
    if (!isNativeEngineEnvironment()) {
      showToast(`Opening directory in Explorer: ${item.directory}`);
      return;
    }
    invokeCommand('reveal_file', { path: fullPathOf(item) }).catch(() => showToast('The folder was not found'));
  };

  const handleOpenSchedule = (item: DownloadItem) => {
    setScheduledItem(item);
    setIsScheduleModalOpen(true);
  };

  const handleSaveSchedule = (id: string, targetTimestamp: number, customSpeedLimit?: number) => {
    setDownloads(prev => prev.map(d => {
      if (d.id === id) {
        return {
          ...d,
          status: 'scheduled' as const,
          scheduledTime: targetTimestamp,
          speed: 0,
        };
      }
      return d;
    }));
    const target = downloads.find(d => d.id === id);
    showToast(`Scheduled "${target?.filename || 'download'}" for ${formatScheduledDateTime(targetTimestamp)}`);
  };

  const handleCancelSchedule = (id: string) => {
    setDownloads(prev => prev.map(d => {
      if (d.id === id) {
        return {
          ...d,
          status: 'paused' as const,
          scheduledTime: undefined,
        };
      }
      return d;
    }));
    showToast('Cancelled download schedule');
  };

  const handleScheduleSelected = () => {
    if (selectedIds.size === 1) {
      const id = Array.from(selectedIds)[0];
      const item = downloads.find(d => d.id === id);
      if (item) {
        handleOpenSchedule(item);
      }
    }
  };

  return (
    <div className="relative h-screen w-screen bg-[#0c0e12] text-slate-100 select-none overflow-hidden">
      {isTranslucentTheme(settings.theme) && (
        <div aria-hidden="true" className="nova-liquid-orbs">
          <span className="nova-liquid-orb nova-liquid-orb-1" />
          <span className="nova-liquid-orb nova-liquid-orb-2" />
          <span className="nova-liquid-orb nova-liquid-orb-3" />
        </div>
      )}

      {isMobileViewport ? (
        <>
          <MobileAppShell
            downloads={downloads}
            settings={settings}
            onUpdateSettings={(newSet) => setSettings(prev => ({ ...prev, ...newSet }))}
            onAddDownload={handleAddDownload}
            onResume={handleResume}
            onPause={handlePause}
            onDelete={handleDelete}
            onRetry={handleRetry}
            onOpenFile={handleOpenFile}
            onDeleteByFilter={(mode) => handleDeleteByFilter(mode)}
            onOpenWelcome={() => setIsWelcomeOpen(true)}
            totalSpeed={totalSpeed}
            activeCount={activeCount}
            accentClasses={accentClasses}
            prefillUrl={videoPrefill?.url}
            prefillNonce={videoPrefill?.nonce}
          />

          <UpdateModal
            info={updateInfo}
            accentClasses={accentClasses}
            onClose={() => setUpdateInfo(null)}
            onSkip={(version) => {
              setSettings((prev) => ({ ...prev, skippedVersion: version }));
              setUpdateInfo(null);
            }}
          />

          <WelcomeModal
            isOpen={isWelcomeOpen}
            onClose={() => setIsWelcomeOpen(false)}
            dontShowAgain={settings.showWelcomeOnStartup === false}
            onToggleDontShow={(hide) => setSettings((prev) => ({ ...prev, showWelcomeOnStartup: !hide }))}
            language={settings.language || 'en'}
            onChangeLanguage={(lang) => setSettings((prev) => ({ ...prev, language: lang }))}
            accentClasses={accentClasses}
          />

          {toastMessage && (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-[#161a24] border border-white/[0.15] text-slate-100 text-xs px-4 py-2.5 rounded-full shadow-2xl flex items-center gap-2 whitespace-nowrap">
              <div className={`w-2 h-2 rounded-full ${accentClasses.bg}`} />
              <span>{toastMessage}</span>
            </div>
          )}
        </>
      ) : (
      <div className="nova-liquid-shell relative z-10 h-full w-full flex flex-col overflow-hidden">
        {/* Windows 11 Fluent TitleBar */}
        <TitleBar
          totalSpeed={totalSpeed}
          activeCount={activeCount}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          settings={settings}
          accentClasses={accentClasses}
          onOpenSettings={() => setIsSettingsModalOpen(true)}
          onOpenAbout={() => setIsAboutModalOpen(true)}
          onUpdateSettings={(newSet) => setSettings(prev => ({ ...prev, ...newSet }))}
        />

      {/* IDM-Style Elevated Power Toolbar */}
      <TopToolbar
        onAddClick={() => setIsAddModalOpen(true)}
        onResumeSelected={handleResumeSelected}
        onPauseSelected={handlePauseSelected}
        onStopSelected={handleStopSelected}
        onDeleteSelected={handleDeleteSelected}
        onDeleteByFilter={handleDeleteByFilter}
        onPauseAll={handlePauseAll}
        onResumeAll={handleResumeAll}
        onScheduleSelected={handleScheduleSelected}
        onClearCompleted={handleClearCompleted}
        selectedCount={selectedIds.size}
        totalCount={downloads.length}
        settings={settings}
        onUpdateSettings={(newSet) => setSettings(prev => ({ ...prev, ...newSet }))}
        onOpenSettings={() => setIsSettingsModalOpen(true)}
        onOpenBrowserHub={() => setActiveView('browser_hub')}
        onOpenVideoSniffer={() => setActiveView('video_sniffer')}
        onOpenBatch={() => setIsBatchOpen(true)}
        activeView={activeView}
        setActiveView={setActiveView}
        accentClasses={accentClasses}
      />

      {/* Main App Body Split */}
      <div className="nova-liquid-main flex-1 flex overflow-hidden">
        {/* Navigation Sidebar */}
        <Sidebar
          selectedCategory={selectedCategory}
          onSelectCategory={(cat) => {
            setSelectedCategory(cat);
            setSelectedCustomCategory(undefined);
            setActiveView('downloads');
          }}
          selectedCustomCategory={selectedCustomCategory}
          onSelectCustomCategory={(catId) => {
            setSelectedCustomCategory(catId);
            setActiveView('downloads');
          }}
          downloads={downloads}
          customCategories={customCategories}
          onAddCustomCategory={(cat) => setCustomCategories(prev => [...prev, cat])}
          onDeleteCustomCategory={(id) => setCustomCategories(prev => prev.filter(c => c.id !== id))}
          accentClasses={accentClasses}
          onOpenBrowserHub={() => setActiveView('browser_hub')}
          onOpenAbout={() => setIsAboutModalOpen(true)}
          defaultFolder={settings.defaultFolder}
          language={settings.language}
        />

        {/* View Switcher Viewport */}
        {activeView === 'downloads' && (
          <DownloadTable
            downloads={filteredDownloads}
            selectedIds={selectedIds}
            onToggleSelect={handleToggleSelect}
            onSelectAll={handleSelectAll}
            onResume={handleResume}
            onPause={handlePause}
            onStop={handleStop}
            onDelete={handleDelete}
            onRetry={handleRetry}
            onResumeSelected={handleResumeSelected}
            onPauseSelected={handlePauseSelected}
            onDeleteSelected={handleDeleteSelected}
            onDeleteAllUnfinished={() => handleDeleteByFilter('unfinished')}
            onClearSelection={() => setSelectedIds(new Set())}
            onOpenSchedule={handleOpenSchedule}
            onOpenDetails={(item) => setDetailedItem(item)}
            onOpenFile={handleOpenFile}
            onOpenFolder={handleOpenFolder}
            density={settings.density}
            accentClasses={accentClasses}
            onAddClick={() => setIsAddModalOpen(true)}
            language={settings.language}
          />
        )}

        {activeView === 'video_sniffer' && (
          <VideoSnifferLab
            settings={settings}
            onUpdateSettings={(newSet) => setSettings(prev => ({ ...prev, ...newSet }))}
            onAddDownload={handleAddDownload}
            accentClasses={accentClasses}
          />
        )}

        {activeView === 'speed_test' && <SpeedTest accentClasses={accentClasses} />}

        {activeView === 'torrents' && (
          <TorrentsView
            downloads={downloads}
            settings={settings}
            accentClasses={accentClasses}
            onAdd={() => {
              setVideoPrefill({ url: 'magnet:', nonce: Date.now() });
              setIsAddModalOpen(true);
            }}
            onPause={handlePause}
            onResume={handleResume}
            onRemove={async (id, deleteFiles) => {
              if (deleteFiles && !window.confirm('Remove this torrent and delete the downloaded files too?')) return;
              try {
                await invokeCommand('torrent_delete', { id, deleteFiles });
              } catch {
                /* still remove it from the list */
              }
              setDownloads((prev) => prev.filter((d) => d.id !== id));
            }}
          />
        )}

        {activeView === 'browser_hub' && (
          <BrowserExtensionHub
            settings={settings}
            accentClasses={accentClasses}
          />
        )}
      </div>

      {/* Modals */}
      <AddDownloadModal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        onAddDownload={handleAddDownload}
        settings={settings}
        prefill={videoPrefill}
        accentClasses={accentClasses}
      />

      <DownloadConfirmModal
        request={extRequest}
        settings={settings}
        onClose={() => setExtRequest(null)}
        onAddDownload={handleAddDownload}
        accentClasses={accentClasses}
      />

      <UpdateModal
        info={updateInfo}
        accentClasses={accentClasses}
        onClose={() => setUpdateInfo(null)}
        onSkip={(version) => {
          setSettings((prev) => ({ ...prev, skippedVersion: version }));
          setUpdateInfo(null);
        }}
      />

      <BatchDownloadModal
        isOpen={isBatchOpen}
        onClose={() => setIsBatchOpen(false)}
        settings={settings}
        onAddDownload={handleAddDownload}
        accentClasses={accentClasses}
      />

      {clipOffer && (
        <div className="fixed bottom-4 right-4 z-[70] w-80 bg-[#141821] border border-white/[0.15] rounded-xl shadow-2xl p-3 text-xs">
          <div className="font-semibold text-slate-100 mb-0.5">
            {clipOffer.kind === 'magnet' ? 'Magnet link copied' : clipOffer.kind === 'video' ? 'Video link copied' : 'Download link copied'}
          </div>
          <div className="font-mono text-[11px] text-slate-400 truncate mb-2.5" title={clipOffer.url}>
            {clipOffer.url}
          </div>
          <div className="flex justify-end gap-2">
            <button
              onClick={() => {
                dismissedClipsRef.current.add(clipOffer.url);
                setClipOffer(null);
              }}
              className="px-3 py-1 rounded-md border border-white/[0.12] text-slate-300 hover:bg-white/[0.06]"
            >
              Dismiss
            </button>
            <button
              onClick={() => {
                openAddWithLink(clipOffer.url);
                setClipOffer(null);
              }}
              className={`px-3 py-1 rounded-md font-bold text-slate-950 ${accentClasses.bg}`}
            >
              Download
            </button>
          </div>
        </div>
      )}

      {powerCountdown && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-xs z-[80] flex items-center justify-center p-4">
          <div className="bg-[#141821] border border-white/[0.15] rounded-xl shadow-2xl p-6 text-center w-80 text-sm">
            <div className="text-base font-semibold text-slate-100 mb-1">All downloads finished</div>
            <div className="text-slate-300">
              NOVA will{' '}
              {powerCountdown.action === 'exit' ? 'exit' : powerCountdown.action === 'sleep' ? 'put the PC to sleep' : 'shut down the PC'} in{' '}
              <span className="font-bold text-white">{powerCountdown.left}</span> seconds.
            </div>
            <button
              onClick={() => setPowerCountdown(null)}
              className={`mt-4 px-6 py-1.5 rounded-md font-bold text-slate-950 ${accentClasses.bg}`}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <ScheduleModal
        isOpen={isScheduleModalOpen}
        item={scheduledItem}
        onClose={() => {
          setIsScheduleModalOpen(false);
          setScheduledItem(null);
        }}
        onSaveSchedule={handleSaveSchedule}
        onCancelSchedule={handleCancelSchedule}
        onStartNow={(id) => {
          handleResume(id);
          setIsScheduleModalOpen(false);
          setScheduledItem(null);
        }}
        accentClasses={accentClasses}
      />

      <DownloadDetailsModal
        item={detailedItem ? (downloads.find(d => d.id === detailedItem.id) || detailedItem) : null}
        onClose={() => setDetailedItem(null)}
        accentClasses={accentClasses}
      />

      <SettingsModal
        isOpen={isSettingsModalOpen}
        onClose={() => setIsSettingsModalOpen(false)}
        settings={settings}
        onUpdateSettings={(newSet) => setSettings(prev => ({ ...prev, ...newSet }))}
        accentClasses={accentClasses}
        onClearHistory={() => setDownloads([])}
        totalDownloadsCount={downloads.length}
      />

      <AboutModal
        isOpen={isAboutModalOpen}
        onClose={() => setIsAboutModalOpen(false)}
        accentClasses={accentClasses}
        language={settings.language}
      />

      <WelcomeModal
        isOpen={isWelcomeOpen}
        onClose={() => setIsWelcomeOpen(false)}
        dontShowAgain={settings.showWelcomeOnStartup === false}
        onToggleDontShow={(hide) => setSettings((prev) => ({ ...prev, showWelcomeOnStartup: !hide }))}
        language={settings.language || 'en'}
        onChangeLanguage={(lang) => setSettings((prev) => ({ ...prev, language: lang }))}
        accentClasses={accentClasses}
      />

      {/* Global Windows Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-4 right-4 z-50 bg-[#161a24] border border-white/[0.15] text-slate-100 text-xs px-4 py-2.5 rounded-lg shadow-2xl flex items-center gap-2 animate-in slide-in-from-bottom-2 fade-in">
          <div className={`w-2 h-2 rounded-full ${accentClasses.bg}`} />
          <span>{toastMessage}</span>
        </div>
      )}
      </div>
      )}
    </div>
  );
}
