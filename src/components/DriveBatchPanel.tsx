import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileAudio,
  FileText,
  Fingerprint,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Rss,
  Scissors,
  Search,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import {
  AiModelMode,
  DriveFileInfo,
  DriveFolderInfo,
  InspectedRssFeedResult,
  PodcastPipelineJob,
  RssFeedEpisodeCandidate,
  SavedSourceFeed,
} from '../types/podcast';
import { formatTimecode } from '../utils/audioEngine';
import {
  auth,
  clearCachedAccessToken,
  createFirestorePodcastJob,
  deleteFirestorePodcastJob,
  deleteSavedSourceRssFeedFromFirestore,
  deriveSourceFeedId,
  getCachedAccessToken,
  getFirebaseIdToken,
  googleSignIn,
  saveSourceRssFeedToFirestore,
  subscribeToAccessToken,
  subscribeToUserPodcastJobs,
  subscribeToUserSavedSourceFeeds,
} from '../utils/googleAuth';
import { seedShowArtworkCache } from '../utils/showArtwork';
import { AiModelModeToggle } from './AiModelModeToggle';
import { ClearLibraryModal } from './ClearLibraryModal';
import { JobProgressTracker } from './JobProgressTracker';
import { RssEpisodePickerModal } from './RssEpisodePickerModal';
import { RssExportModal } from './RssExportModal';
import { ShowArtworkThumb } from './ShowArtworkThumb';
import { Stage3AdReviewModal } from './Stage3AdReviewModal';

interface DriveBatchPanelProps {
  outputFolderName: string;
  onOutputFolderNameChange: (name: string) => void;
  aiModelMode?: AiModelMode;
  onAiModelModeChange?: (mode: AiModelMode) => void;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function extractDriveFolderIdFromInput(raw: string): string {
  const trimmed = raw.trim();
  const folderMatch = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (folderMatch?.[1]) return folderMatch[1];
  const idMatch = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idMatch?.[1]) return idMatch[1];
  return trimmed.replace(/[^a-zA-Z0-9_-]/g, '');
}

const RETRY_DELAY_PRESETS = [5, 15, 30, 60];

function formatCountdown(targetMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (diffSec <= 0) return 'Starting now...';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${remMins}m`;
  }
  return mins > 0 ? `${mins}m ${secs.toString().padStart(2, '0')}s` : `${secs}s`;
}

function formatClockTime(targetMs: number): string {
  try {
    return new Date(targetMs).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function looksLikeHighDemandError(msg?: string): boolean {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return (
    lower.includes('high demand') ||
    lower.includes('unavailable') ||
    lower.includes('resource_exhausted') ||
    lower.includes('overloaded') ||
    lower.includes('rate limit') ||
    lower.includes('quota') ||
    /\b(503|429)\b/.test(lower)
  );
}

function looksLikeDirectAudioUrl(raw: string): boolean {
  return /\.(?:mp3|m4a|wav|ogg|aac|opus|flac)(?:[?#]|$)/i.test(raw.trim());
}

function looksLikeRssFeedUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || looksLikeDirectAudioUrl(trimmed)) return false;
  return (
    /\.(?:xml|rss|atom)(?:[?#]|$)/i.test(trimmed) ||
    /\/(?:rss|feed|feeds|atom)(?:\/|\?|$)/i.test(trimmed) ||
    /^https?:\/\/feeds\./i.test(trimmed) ||
    /omnycontent\.com\/d\/playlist\//i.test(trimmed) ||
    /anchor\.fm\/s\/[^/]+\/podcast\/rss/i.test(trimmed) ||
    /feeds\.megaphone\.fm|feeds\.simplecast\.com|feeds\.acast\.com|feeds\.transistor\.fm|feeds\.buzzsprout\.com|feeds\.captivate\.fm/i.test(
      trimmed
    )
  );
}

export const DriveBatchPanel: React.FC<DriveBatchPanelProps> = ({
  outputFolderName,
  onOutputFolderNameChange,
  aiModelMode = 'balanced',
  onAiModelModeChange,
}) => {
  const [user, setUser] = useState<User | null>(auth.currentUser);
  const [accessToken, setAccessToken] = useState<string | null>(() =>
    getCachedAccessToken()
  );
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);

  // Feedback banners
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Podcast URL ingestion state
  const [urlInputText, setUrlInputText] = useState<string>('');
  const [urlShowName, setUrlShowName] = useState<string>('');
  const [urlEpisodeTitle, setUrlEpisodeTitle] = useState<string>('');
  const [urlSaveOriginal, setUrlSaveOriginal] = useState<boolean>(false);
  const [showUrlConfirmModal, setShowUrlConfirmModal] =
    useState<boolean>(false);
  const [isQueuingUrls, setIsQueuingUrls] = useState<boolean>(false);
  const [isInspectingRss, setIsInspectingRss] = useState<boolean>(false);
  const [isSavingRssFeed, setIsSavingRssFeed] = useState<boolean>(false);
  const [showRssPickerModal, setShowRssPickerModal] = useState<boolean>(false);
  const [rssPickerFeedUrl, setRssPickerFeedUrl] = useState<string>('');
  const [rssPickerInitialFeed, setRssPickerInitialFeed] =
    useState<InspectedRssFeedResult | null>(null);
  const [savedSourceFeeds, setSavedSourceFeeds] = useState<SavedSourceFeed[]>(
    () => {
      try {
        const raw = window.localStorage.getItem('podcut_saved_source_feeds_v1');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return parsed as SavedSourceFeed[];
        }
      } catch {
        // ignore storage errors
      }
      return [];
    }
  );

  // Google Drive folder & file browser state
  const [folders, setFolders] = useState<DriveFolderInfo[]>([]);
  const [selectedFolder, setSelectedFolder] = useState<DriveFolderInfo | null>(
    null
  );
  const [folderLinkInput, setFolderLinkInput] = useState<string>('');
  const [folderFiles, setFolderFiles] = useState<DriveFileInfo[]>([]);
  const [fileSearch, setFileSearch] = useState<string>('');
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(
    new Set()
  );
  const [driveShowNameOverride, setDriveShowNameOverride] =
    useState<string>('');
  const [driveSaveOriginal, setDriveSaveOriginal] = useState<boolean>(false);
  const [isLoadingFolders, setIsLoadingFolders] = useState<boolean>(false);
  const [isLoadingFiles, setIsLoadingFiles] = useState<boolean>(false);
  const [showDriveQueueConfirmModal, setShowDriveQueueConfirmModal] =
    useState<boolean>(false);
  const [isQueuingDriveFiles, setIsQueuingDriveFiles] =
    useState<boolean>(false);
  const [filesPendingDriveDelete, setFilesPendingDriveDelete] = useState<
    DriveFileInfo[]
  >([]);
  const [isDeletingDriveFiles, setIsDeletingDriveFiles] =
    useState<boolean>(false);

  // Pipeline jobs state (Firestore + live server poll merge)
  const [firestoreJobs, setFirestoreJobs] = useState<PodcastPipelineJob[]>([]);
  const [serverJobs, setServerJobs] = useState<PodcastPipelineJob[]>([]);
  const [serverJobsLoaded, setServerJobsLoaded] = useState<boolean>(false);
  const [resolvingJobId, setResolvingJobId] = useState<string | null>(null);
  const [rerunningJobId, setRerunningJobId] = useState<string | null>(null);
  const [recuttingJobId, setRecuttingJobId] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Active modals
  const [reviewingJob, setReviewingJob] = useState<PodcastPipelineJob | null>(
    null
  );
  const [showClearLibraryModal, setShowClearLibraryModal] =
    useState<boolean>(false);
  const [showRssModal, setShowRssModal] = useState<boolean>(false);

  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAccessToken(u ? getCachedAccessToken() : null);
    });
    const unsubToken = subscribeToAccessToken((tok) => {
      setAccessToken(tok);
    });
    return () => {
      unsubAuth();
      unsubToken();
    };
  }, []);

  useEffect(() => {
    if (!user?.uid) {
      setFirestoreJobs([]);
      return;
    }
    const unsub = subscribeToUserPodcastJobs(user.uid, (jobs) => {
      setFirestoreJobs(jobs);
    });
    return () => unsub();
  }, [user?.uid]);

  useEffect(() => {
    if (!user?.uid) return;
    const unsub = subscribeToUserSavedSourceFeeds(user.uid, (feeds) => {
      setSavedSourceFeeds(feeds);
      try {
        window.localStorage.setItem(
          'podcut_saved_source_feeds_v1',
          JSON.stringify(feeds)
        );
      } catch {
        // ignore storage errors
      }
    });
    return () => unsub();
  }, [user?.uid]);

  const upsertSavedSourceFeed = useCallback(
    async (params: {
      feedUrl: string;
      showName: string;
      feedDescription?: string;
      artworkUrl?: string;
      episodeCount?: number;
      processedEpisodeIds?: string[];
    }) => {
      const cleanUrl = params.feedUrl.trim();
      if (!cleanUrl) return;
      const sourceFeedId = deriveSourceFeedId(cleanUrl);
      const safeShowName = params.showName.trim() || 'Podcast RSS Feed';
      if (params.artworkUrl) {
        seedShowArtworkCache(safeShowName, params.artworkUrl);
      }

      setSavedSourceFeeds((prev) => {
        const existing = prev.find(
          (f) =>
            f.sourceFeedId === sourceFeedId ||
            f.feedUrl.trim().toLowerCase() === cleanUrl.toLowerCase()
        );
        const mergedEpisodeIds = Array.from(
          new Set([
            ...(params.processedEpisodeIds || []),
            ...(existing?.processedEpisodeIds || []),
          ])
        ).slice(0, 100);
        const updatedItem: SavedSourceFeed = {
          sourceFeedId,
          ownerId: user?.uid || existing?.ownerId || 'local',
          feedUrl: cleanUrl,
          showName: safeShowName,
          feedDescription:
            params.feedDescription ?? existing?.feedDescription,
          artworkUrl: params.artworkUrl ?? existing?.artworkUrl,
          episodeCount:
            typeof params.episodeCount === 'number'
              ? params.episodeCount
              : existing?.episodeCount ?? 0,
          processedEpisodeIds: mergedEpisodeIds,
        };
        const next = [
          updatedItem,
          ...prev.filter((f) => f.sourceFeedId !== sourceFeedId),
        ].sort((a, b) => a.showName.localeCompare(b.showName));
        try {
          window.localStorage.setItem(
            'podcut_saved_source_feeds_v1',
            JSON.stringify(next)
          );
        } catch {
          // ignore
        }
        return next;
      });

      if (auth.currentUser) {
        await saveSourceRssFeedToFirestore({
          sourceFeedId,
          feedUrl: cleanUrl,
          showName: safeShowName,
          feedDescription: params.feedDescription,
          artworkUrl: params.artworkUrl,
          episodeCount: params.episodeCount,
          processedEpisodeIds: params.processedEpisodeIds,
        }).catch(() => {});
      }
    },
    [user?.uid]
  );

  const handleDeleteSavedSourceFeed = useCallback(
    async (feed: SavedSourceFeed) => {
      setSavedSourceFeeds((prev) => {
        const next = prev.filter((f) => f.sourceFeedId !== feed.sourceFeedId);
        try {
          window.localStorage.setItem(
            'podcut_saved_source_feeds_v1',
            JSON.stringify(next)
          );
        } catch {
          // ignore
        }
        return next;
      });
      if (auth.currentUser) {
        await deleteSavedSourceRssFeedFromFirestore(feed.sourceFeedId).catch(
          () => {}
        );
      }
      setFeedbackBanner(`Removed "${feed.showName}" from Saved RSS Feeds.`);
    },
    []
  );

  const fetchServerJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/pipeline/jobs');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.jobs)) {
        setServerJobs(data.jobs as PodcastPipelineJob[]);
        setServerJobsLoaded(true);
      }
    } catch {
      // ignore transient network glitches while polling
    }
  }, []);

  const serverJobIds = useMemo(
    () => new Set(serverJobs.map((j) => j.jobId)),
    [serverJobs]
  );

  // Merge Firestore & server jobs (preferring freshest server state for active/paused jobs)
  const mergedJobs = useMemo(() => {
    const map = new Map<string, PodcastPipelineJob>();
    for (const fj of firestoreJobs) {
      map.set(fj.jobId, fj);
    }
    for (const sj of serverJobs) {
      if (user?.uid && sj.ownerId && sj.ownerId !== user.uid) continue;
      const existing = map.get(sj.jobId);
      map.set(sj.jobId, existing ? { ...existing, ...sj } : sj);
    }
    return Array.from(map.values()).sort((a, b) =>
      b.jobId.localeCompare(a.jobId)
    );
  }, [firestoreJobs, serverJobs, user?.uid]);

  useEffect(() => {
    for (const feed of savedSourceFeeds) {
      if (feed.artworkUrl) {
        seedShowArtworkCache(feed.showName, feed.artworkUrl);
      }
    }
    for (const job of mergedJobs) {
      if (job.showName && job.artworkUrl) {
        seedShowArtworkCache(job.showName, job.artworkUrl);
      }
    }
  }, [savedSourceFeeds, mergedJobs]);

  const hasActiveJobs = useMemo(
    () =>
      mergedJobs.some(
        (j) =>
          (!serverJobsLoaded || serverJobIds.has(j.jobId)) &&
          (j.status === 'queued' ||
            j.status === 'running' ||
            j.status === 'awaiting_ad_review')
      ),
    [mergedJobs, serverJobsLoaded, serverJobIds]
  );

  const hasScheduledRetries = useMemo(
    () =>
      mergedJobs.some(
        (j) => typeof j.retryScheduledAt === 'number' && j.retryScheduledAt > 0
      ),
    [mergedJobs]
  );

  const hasLiveRunningJobs = useMemo(
    () =>
      mergedJobs.some(
        (j) =>
          (!serverJobsLoaded || serverJobIds.has(j.jobId)) &&
          (j.status === 'queued' || j.status === 'running') &&
          !(typeof j.retryScheduledAt === 'number' && j.retryScheduledAt > nowMs) &&
          !j.recoveryAvailable
      ),
    [mergedJobs, serverJobsLoaded, serverJobIds, nowMs]
  );

  useEffect(() => {
    void fetchServerJobs();
  }, [fetchServerJobs]);

  useEffect(() => {
    if (!hasScheduledRetries && !hasLiveRunningJobs) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasScheduledRetries, hasLiveRunningJobs]);

  useEffect(() => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (hasActiveJobs) {
      const intervalMs = hasLiveRunningJobs ? 1500 : 3500;
      pollTimerRef.current = window.setInterval(() => {
        void fetchServerJobs();
      }, intervalMs);
    }
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [hasActiveJobs, hasLiveRunningJobs, fetchServerJobs]);

  const ensureDriveToken = useCallback(async (): Promise<string | null> => {
    const existingTok = accessToken || getCachedAccessToken();
    if (existingTok) {
      if (!accessToken) {
        setAccessToken(existingTok);
      }
      return existingTok;
    }

    setIsLoggingIn(true);
    setErrorBanner(null);
    try {
      const res = await googleSignIn();
      const tok = res?.accessToken || null;
      setAccessToken(tok);
      return tok;
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Google Sign-In was cancelled.'
      );
      return null;
    } finally {
      setIsLoggingIn(false);
    }
  }, [accessToken]);

  const loadDriveFolders = useCallback(async (token: string) => {
    setIsLoadingFolders(true);
    setErrorBanner(null);
    try {
      const q = encodeURIComponent(
        "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
      );
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&orderBy=name&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (res.status === 401 || res.status === 403) {
        clearCachedAccessToken();
        setAccessToken(null);
        throw new Error(
          'Google Drive session expired. Please sign in again to browse folders.'
        );
      }
      if (!res.ok) {
        throw new Error(`Could not list Google Drive folders (${res.status}).`);
      }
      const data = await res.json();
      const raw: Array<{ id: string; name: string }> = Array.isArray(data.files)
        ? data.files
        : [];
      const list = raw.map((f) => ({ id: f.id, name: f.name }));
      setFolders(list);
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to load Drive folders.'
      );
    } finally {
      setIsLoadingFolders(false);
    }
  }, []);

  const loadFolderAudioFiles = useCallback(
    async (folder: DriveFolderInfo, tokenOverride?: string) => {
      const tok = tokenOverride || accessToken || getCachedAccessToken();
      if (!tok) {
        setErrorBanner('Please sign in with Google to browse Drive files.');
        return;
      }
      setIsLoadingFiles(true);
      setErrorBanner(null);
      setSelectedFolder(folder);
      setSelectedFileIds(new Set());
      try {
        const q = encodeURIComponent(
          `'${folder.id}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
        );
        const res = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=200&orderBy=name&fields=files(id,name,mimeType,size,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: { Authorization: `Bearer ${tok}` } }
        );
        if (res.status === 401 || res.status === 403) {
          clearCachedAccessToken();
          setAccessToken(null);
          throw new Error('Google Drive session expired. Please sign in again.');
        }
        if (!res.ok) {
          throw new Error(
            `Could not list files in "${folder.name}" (${res.status}).`
          );
        }
        const data = await res.json();
        const raw: Array<Record<string, unknown>> = Array.isArray(data.files)
          ? data.files
          : [];
        const audioExts = /\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i;
        const audioFiles: DriveFileInfo[] = raw
          .filter((f) => {
            const mime = String(f.mimeType || '').toLowerCase();
            const name = String(f.name || '');
            return (
              mime.startsWith('audio/') ||
              audioExts.test(name) ||
              mime.includes('mpeg') ||
              mime.includes('mp4')
            );
          })
          .map((f) => ({
            id: String(f.id || ''),
            name: String(f.name || 'Episode.mp3'),
            mimeType: String(f.mimeType || 'audio/mpeg'),
            sizeBytes: Number(f.size) || 0,
            modifiedTime: f.modifiedTime ? String(f.modifiedTime) : undefined,
          }));
        setFolderFiles(audioFiles);
      } catch (err: unknown) {
        setErrorBanner(
          err instanceof Error
            ? err.message
            : 'Failed to load audio files in folder.'
        );
      } finally {
        setIsLoadingFiles(false);
      }
    },
    [accessToken]
  );

  useEffect(() => {
    if (accessToken && folders.length === 0) {
      void loadDriveFolders(accessToken);
    }
  }, [accessToken, folders.length, loadDriveFolders]);

  const handleLoadFolderByLink = async () => {
    const folderId = extractDriveFolderIdFromInput(folderLinkInput);
    if (!folderId) {
      setErrorBanner('Paste a valid Google Drive folder URL or folder ID.');
      return;
    }
    const tok = await ensureDriveToken();
    if (!tok) return;

    setIsLoadingFiles(true);
    setErrorBanner(null);
    try {
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          folderId
        )}?fields=id,name&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${tok}` } }
      );
      let folderName = 'Drive Folder';
      if (metaRes.ok) {
        const meta = await metaRes.json();
        if (meta.name) folderName = String(meta.name);
      }
      const target: DriveFolderInfo = { id: folderId, name: folderName };
      setFolders((prev) =>
        prev.some((f) => f.id === target.id) ? prev : [target, ...prev]
      );
      await loadFolderAudioFiles(target, tok);
      setFolderLinkInput('');
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Could not open that Google Drive folder.'
      );
      setIsLoadingFiles(false);
    }
  };

  const parsedUrls = useMemo(
    () =>
      urlInputText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [urlInputText]
  );

  const filteredFolderFiles = useMemo(() => {
    const q = fileSearch.trim().toLowerCase();
    if (!q) return folderFiles;
    return folderFiles.filter((f) => f.name.toLowerCase().includes(q));
  }, [folderFiles, fileSearch]);

  const queueSinglePipelineJob = async (params: {
    accessToken: string;
    firebaseIdToken: string | null;
    inputType: 'url' | 'drive';
    sourceUrl?: string;
    driveFileId?: string;
    originalFileName?: string;
    episodeTitle?: string;
    customEpisodeTitle?: string;
    showName?: string;
    artworkUrl?: string;
    saveOriginalToDrive: boolean;
    delayMinutes?: number;
  }): Promise<PodcastPipelineJob> => {
    const uid = auth.currentUser?.uid || '';
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const res = await fetch('/api/pipeline/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        jobId,
        ownerId: uid,
        firebaseIdToken: params.firebaseIdToken || undefined,
        inputType: params.inputType,
        sourceUrl: params.sourceUrl || '',
        driveFileId: params.driveFileId,
        originalFileName: params.originalFileName,
        episodeTitle: params.episodeTitle,
        customEpisodeTitle: params.customEpisodeTitle,
        showName: params.showName,
        artworkUrl: params.artworkUrl,
        saveOriginalToDrive: params.saveOriginalToDrive,
        delayMinutes: params.delayMinutes || 0,
        targetFolderId: 'root',
        outputFolderName: outputFolderName.trim() || 'PodCut Studio Library',
        aiModelMode,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to queue pipeline job.');
    }

    const startedJob = data.job as PodcastPipelineJob;
    if (uid && startedJob) {
      await createFirestorePodcastJob({
        jobId: startedJob.jobId,
        inputType: startedJob.inputType,
        sourceUrl: startedJob.sourceUrl,
        driveFileId: startedJob.driveFileId,
        showName: startedJob.showName,
        artworkUrl: startedJob.artworkUrl || params.artworkUrl,
        episodeTitle: startedJob.episodeTitle,
        saveOriginalToDrive: startedJob.saveOriginalToDrive,
        stage: startedJob.stage,
      }).catch(() => {});
    }
    return startedJob;
  };

  const handleConfirmQueueUrls = async () => {
    setShowUrlConfirmModal(false);
    if (parsedUrls.length === 0) return;

    const tok = await ensureDriveToken();
    if (!tok) return;

    setIsQueuingUrls(true);
    setErrorBanner(null);
    setFeedbackBanner(null);

    try {
      const firebaseIdToken = await getFirebaseIdToken();
      let queuedCount = 0;
      for (const rawUrl of parsedUrls) {
        await queueSinglePipelineJob({
          accessToken: tok,
          firebaseIdToken,
          inputType: 'url',
          sourceUrl: rawUrl,
          showName: urlShowName.trim() || undefined,
          customEpisodeTitle:
            parsedUrls.length === 1 && urlEpisodeTitle.trim()
              ? urlEpisodeTitle.trim()
              : undefined,
          saveOriginalToDrive: urlSaveOriginal,
        });
        queuedCount++;
      }

      setUrlInputText('');
      setUrlEpisodeTitle('');
      setFeedbackBanner(
        `Queued ${queuedCount} podcast URL${
          queuedCount === 1 ? '' : 's'
        } for 2-Stage Ad Detection (Saved Signatures → AI Scan).`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to start URL pipeline.'
      );
    } finally {
      setIsQueuingUrls(false);
    }
  };

  const handleOpenRssEpisodePicker = (
    targetUrl: string,
    prefetchedFeed: InspectedRssFeedResult | null = null,
    overrideShowName?: string
  ) => {
    setErrorBanner(null);
    if (overrideShowName !== undefined) {
      setUrlShowName(overrideShowName);
    }
    setRssPickerFeedUrl(targetUrl);
    setRssPickerInitialFeed(prefetchedFeed);
    setShowRssPickerModal(true);

    if (prefetchedFeed) {
      void upsertSavedSourceFeed({
        feedUrl: prefetchedFeed.feedUrl || targetUrl,
        showName:
          (overrideShowName ?? urlShowName).trim() ||
          prefetchedFeed.showName ||
          'Podcast RSS Feed',
        feedDescription: prefetchedFeed.feedDescription,
        artworkUrl: prefetchedFeed.artworkUrl,
        episodeCount: prefetchedFeed.episodes.length,
      });
    }
  };

  const handleSaveCurrentRssUrlToLibrary = async () => {
    if (parsedUrls.length !== 1) return;
    const rawUrl = parsedUrls[0];
    setIsSavingRssFeed(true);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const res = await fetch('/api/rss/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });
      const data = await res.json();
      if (!res.ok || !data.feed) {
        throw new Error(
          data.error || 'Could not verify that URL as a valid podcast RSS feed.'
        );
      }
      const loaded = data.feed as InspectedRssFeedResult;
      const effectiveShow =
        urlShowName.trim() || loaded.showName || 'Podcast RSS Feed';
      await upsertSavedSourceFeed({
        feedUrl: loaded.feedUrl || rawUrl,
        showName: effectiveShow,
        feedDescription: loaded.feedDescription,
        artworkUrl: loaded.artworkUrl,
        episodeCount: loaded.episodes.length,
      });
      if (!urlShowName.trim() && loaded.showName) {
        setUrlShowName(loaded.showName);
      }
      setFeedbackBanner(
        `Saved "${effectiveShow}" (${loaded.episodes.length} episodes) to your Saved Podcast RSS Feeds.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to save RSS feed.'
      );
    } finally {
      setIsSavingRssFeed(false);
    }
  };

  const handlePrimaryUrlAction = async () => {
    if (parsedUrls.length === 0) return;
    if (parsedUrls.length === 1 && looksLikeRssFeedUrl(parsedUrls[0])) {
      setIsInspectingRss(true);
      setErrorBanner(null);
      try {
        const res = await fetch('/api/rss/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: parsedUrls[0] }),
        });
        const data = await res.json();
        if (
          res.ok &&
          data.feed &&
          Array.isArray(data.feed.episodes) &&
          data.feed.episodes.length > 0
        ) {
          handleOpenRssEpisodePicker(
            parsedUrls[0],
            data.feed as InspectedRssFeedResult
          );
          return;
        }
      } catch {
        // Fallback smoothly to single-URL scan confirmation
      } finally {
        setIsInspectingRss(false);
      }
    }
    setShowUrlConfirmModal(true);
  };

  const activeSavedRssFeed = useMemo(() => {
    const cleanTarget = rssPickerFeedUrl.trim();
    if (!cleanTarget) return null;
    const targetId = deriveSourceFeedId(cleanTarget);
    return (
      savedSourceFeeds.find(
        (f) =>
          f.sourceFeedId === targetId ||
          f.feedUrl.trim().toLowerCase() === cleanTarget.toLowerCase()
      ) || null
    );
  }, [rssPickerFeedUrl, savedSourceFeeds]);

  const handleQueueSelectedRssEpisodes = async (params: {
    episodes: RssFeedEpisodeCandidate[];
    showName: string;
    saveOriginalToDrive: boolean;
    inspectedFeed?: InspectedRssFeedResult | null;
  }) => {
    if (params.episodes.length === 0) return;
    const tok = await ensureDriveToken();
    if (!tok) return;

    setIsQueuingUrls(true);
    setErrorBanner(null);
    setFeedbackBanner(null);

    try {
      const firebaseIdToken = await getFirebaseIdToken();
      let queuedCount = 0;
      const feedArtwork =
        params.inspectedFeed?.artworkUrl || activeSavedRssFeed?.artworkUrl;
      for (const ep of params.episodes) {
        await queueSinglePipelineJob({
          accessToken: tok,
          firebaseIdToken,
          inputType: 'url',
          sourceUrl: ep.audioUrl,
          showName: params.showName.trim() || undefined,
          artworkUrl: feedArtwork,
          customEpisodeTitle: ep.title,
          saveOriginalToDrive: params.saveOriginalToDrive,
        });
        queuedCount++;
      }

      const feedUrlToSave =
        params.inspectedFeed?.feedUrl || rssPickerFeedUrl.trim();
      if (feedUrlToSave) {
        await upsertSavedSourceFeed({
          feedUrl: feedUrlToSave,
          showName:
            params.showName.trim() ||
            params.inspectedFeed?.showName ||
            'Podcast RSS Feed',
          feedDescription: params.inspectedFeed?.feedDescription,
          artworkUrl: feedArtwork,
          episodeCount: params.inspectedFeed?.episodes.length,
          processedEpisodeIds: params.episodes.map((e) => e.id),
        });
      }

      setShowRssPickerModal(false);
      setUrlInputText('');
      setUrlEpisodeTitle('');
      setFeedbackBanner(
        `Queued ${queuedCount} RSS episode${
          queuedCount === 1 ? '' : 's'
        } from "${params.showName}" for 2-Stage Ad Detection (Saved Signatures → AI Scan).`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to queue selected RSS episodes.'
      );
    } finally {
      setIsQueuingUrls(false);
    }
  };

  const handleConfirmQueueDriveFiles = async () => {
    setShowDriveQueueConfirmModal(false);
    const chosenFiles = folderFiles.filter((f) => selectedFileIds.has(f.id));
    if (chosenFiles.length === 0) return;

    const tok = await ensureDriveToken();
    if (!tok) return;

    setIsQueuingDriveFiles(true);
    setErrorBanner(null);
    setFeedbackBanner(null);

    try {
      const firebaseIdToken = await getFirebaseIdToken();
      let queuedCount = 0;
      for (const file of chosenFiles) {
        const cleanTitle =
          file.name.replace(/\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i, '').trim() ||
          file.name;
        await queueSinglePipelineJob({
          accessToken: tok,
          firebaseIdToken,
          inputType: 'drive',
          driveFileId: file.id,
          originalFileName: file.name,
          episodeTitle: cleanTitle,
          showName:
            driveShowNameOverride.trim() ||
            (selectedFolder?.name &&
            selectedFolder.name !== outputFolderName &&
            selectedFolder.name !== 'Shows'
              ? selectedFolder.name
              : undefined),
          saveOriginalToDrive: driveSaveOriginal,
        });
        queuedCount++;
      }

      setSelectedFileIds(new Set());
      setFeedbackBanner(
        `Queued ${queuedCount} Google Drive audio file${
          queuedCount === 1 ? '' : 's'
        } for 2-Stage Ad Detection (Saved Signatures → AI Scan).`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to queue Google Drive files.'
      );
    } finally {
      setIsQueuingDriveFiles(false);
    }
  };

  const handleConfirmDeleteDriveFiles = async () => {
    if (filesPendingDriveDelete.length === 0) return;
    const tok = await ensureDriveToken();
    if (!tok) return;

    setIsDeletingDriveFiles(true);
    setErrorBanner(null);
    setFeedbackBanner(null);

    const targets = [...filesPendingDriveDelete];
    const deletedIds = new Set<string>();

    try {
      for (const file of targets) {
        const patchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${tok}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ trashed: true }),
          }
        );

        if (!patchRes.ok) {
          const delRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?supportsAllDrives=true`,
            {
              method: 'DELETE',
              headers: {
                Authorization: `Bearer ${tok}`,
              },
            }
          );

          if (!delRes.ok) {
            throw new Error(
              `Could not remove "${file.name}" from Google Drive (${delRes.status}). Note: Google Drive only permits apps to delete files uploaded or created by this app.`
            );
          }
        }

        deletedIds.add(file.id);
      }

      setFolderFiles((prev) => prev.filter((f) => !deletedIds.has(f.id)));
      setSelectedFileIds((prev) => {
        const next = new Set(prev);
        deletedIds.forEach((id) => next.delete(id));
        return next;
      });
      setFilesPendingDriveDelete([]);

      setFeedbackBanner(
        deletedIds.size === 1
          ? `Removed "${targets[0].name}" from Google Drive folder "${selectedFolder?.name || 'Drive'}".`
          : `Removed ${deletedIds.size} selected files from Google Drive folder "${selectedFolder?.name || 'Drive'}".`
      );
    } catch (err: unknown) {
      if (deletedIds.size > 0) {
        setFolderFiles((prev) => prev.filter((f) => !deletedIds.has(f.id)));
        setSelectedFileIds((prev) => {
          const next = new Set(prev);
          deletedIds.forEach((id) => next.delete(id));
          return next;
        });
      }
      setFilesPendingDriveDelete([]);
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to remove selected file(s) from Google Drive.'
      );
    } finally {
      setIsDeletingDriveFiles(false);
    }
  };

  const handleResolvePausedJob = async (
    job: PodcastPipelineJob,
    action: 'save-as-is' | 'scrap'
  ) => {
    setResolvingJobId(job.jobId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const tok = action === 'save-as-is' ? await ensureDriveToken() : null;
      const firebaseIdToken = await getFirebaseIdToken();
      const res = await fetch(
        `/api/pipeline/jobs/${encodeURIComponent(job.jobId)}/resolve`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({
            action,
            firebaseIdToken: firebaseIdToken || undefined,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not resolve paused job.');
      }
      setFeedbackBanner(
        action === 'save-as-is'
          ? `Saved "${job.episodeTitle}" to Google Drive.`
          : `Scrapped job "${job.episodeTitle}".`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to resolve job.'
      );
    } finally {
      setResolvingJobId(null);
    }
  };

  const handleRerunJob = async (
    job: PodcastPipelineJob,
    delayMinutes = 0,
    replaceOldJobDoc = false
  ) => {
    const tok = await ensureDriveToken();
    if (!tok) return;
    setRerunningJobId(job.jobId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const firebaseIdToken = await getFirebaseIdToken();
      await queueSinglePipelineJob({
        accessToken: tok,
        firebaseIdToken,
        inputType: job.inputType,
        sourceUrl: job.inputType === 'url' ? job.sourceUrl : undefined,
        driveFileId: job.inputType === 'drive' ? job.driveFileId : undefined,
        originalFileName: job.originalFileName,
        episodeTitle: job.episodeTitle,
        showName: job.showName,
        artworkUrl: job.artworkUrl,
        saveOriginalToDrive: Boolean(job.saveOriginalToDrive),
        delayMinutes,
      });
      if (replaceOldJobDoc) {
        await deleteFirestorePodcastJob(job.jobId).catch(() => {});
      }
      setFeedbackBanner(
        delayMinutes > 0
          ? `Scheduled fresh retry for "${job.episodeTitle}" in ${delayMinutes} min.`
          : `Re-queued "${job.episodeTitle}" for a fresh scan.`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to re-run job.'
      );
    } finally {
      setRerunningJobId(null);
    }
  };

  const handleRecutFromSavedLog = async (job: PodcastPipelineJob) => {
    const tok = await ensureDriveToken();
    if (!tok) return;
    setRecuttingJobId(job.jobId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const firebaseIdToken = await getFirebaseIdToken();
      const res = await fetch('/api/pipeline/recut-from-saved-log', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({
          jobId: job.jobId,
          inputType: job.inputType,
          sourceUrl: job.sourceUrl,
          driveFileId: job.driveFileId,
          showName: job.showName,
          artworkUrl: job.artworkUrl,
          episodeTitle: job.episodeTitle,
          originalFileName: job.originalFileName,
          saveOriginalToDrive: Boolean(job.saveOriginalToDrive),
          outputFolderName: outputFolderName.trim() || 'PodCut Studio Library',
          targetFolderId: 'root',
          removedAdTimestamps: job.removedAdTimestamps || [],
          stage1MatchedCount: job.stage1MatchedCount || 0,
          learnedSignaturesCount: job.learnedSignaturesCount || 0,
          candidateClipsCount: job.candidateClipsCount || 0,
          candidateDurationSec: job.candidateDurationSec || 0,
          firebaseIdToken: firebaseIdToken || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.error || 'Could not restore clean MP3 from saved cuts.'
        );
      }
      setFeedbackBanner(
        `Restoring clean MP3 for "${job.episodeTitle}" using its ${
          job.removedAdTimestamps?.length || 0
        } saved cut timestamp(s) (0 AI tokens)...`
      );
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to restore clean MP3 from saved cuts.'
      );
    } finally {
      setRecuttingJobId(null);
    }
  };

  const handleDismissStalledJob = async (job: PodcastPipelineJob) => {
    setResolvingJobId(job.jobId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      await deleteFirestorePodcastJob(job.jobId);
      setFeedbackBanner(`Dismissed interrupted job "${job.episodeTitle}".`);
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Could not dismiss job.'
      );
    } finally {
      setResolvingJobId(null);
    }
  };

  const handleRetryAiJob = async (
    job: PodcastPipelineJob,
    options: { delayMinutes?: number; cancelSchedule?: boolean }
  ) => {
    setRetryingJobId(job.jobId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const tok = options.cancelSchedule
        ? getCachedAccessToken()
        : await ensureDriveToken();
      const firebaseIdToken = await getFirebaseIdToken();
      const res = await fetch(
        `/api/pipeline/jobs/${encodeURIComponent(job.jobId)}/retry-ai`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({
            delayMinutes: options.delayMinutes ?? 0,
            cancelSchedule: Boolean(options.cancelSchedule),
            firebaseIdToken: firebaseIdToken || undefined,
            aiModelMode,
          }),
        }
      );

      if (res.status === 404 && !options.cancelSchedule) {
        // Cached server recovery session expired — smoothly fall back to a fresh scheduled/immediate re-run
        setRetryingJobId(null);
        await handleRerunJob(job, options.delayMinutes ?? 0);
        return;
      }

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not update AI retry schedule.');
      }

      if (options.cancelSchedule) {
        setFeedbackBanner(
          `Cancelled scheduled AI retry for "${job.episodeTitle}".`
        );
      } else if ((options.delayMinutes ?? 0) > 0) {
        const atStr = data.retryScheduledAt
          ? ` (around ${formatClockTime(Number(data.retryScheduledAt))})`
          : '';
        setFeedbackBanner(
          `Scheduled automatic AI retry for "${job.episodeTitle}" in ${options.delayMinutes} min${atStr} using cached episode audio.`
        );
      } else {
        setFeedbackBanner(
          `Resuming Stage 2 AI detection for "${job.episodeTitle}" now using cached episode audio.`
        );
      }
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to schedule or start AI retry.'
      );
    } finally {
      setRetryingJobId(null);
    }
  };

  const toggleSelectFile = (fileId: string) => {
    setSelectedFileIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  };

  return (
    <section className="space-y-6">
      {/* Stage 3 Interactive Ad Review Modal */}
      <Stage3AdReviewModal
        job={reviewingJob}
        onClose={() => setReviewingJob(null)}
        onCompleted={(msg) => {
          setReviewingJob(null);
          setFeedbackBanner(msg);
          void fetchServerJobs();
        }}
        onScrapped={(msg) => {
          setReviewingJob(null);
          setFeedbackBanner(msg);
          void fetchServerJobs();
        }}
      />

      {/* Clear Library Confirmation Modal */}
      <ClearLibraryModal
        isOpen={showClearLibraryModal}
        folderName={outputFolderName}
        onClose={() => setShowClearLibraryModal(false)}
        onCleared={(msg) => {
          setShowClearLibraryModal(false);
          setServerJobs([]);
          setFeedbackBanner(msg);
        }}
      />

      {/* Quick RSS Export Modal for current Drive folder */}
      <RssExportModal
        isOpen={showRssModal}
        onClose={() => setShowRssModal(false)}
        folders={folders}
        initialFolder={selectedFolder}
        initialFolderFiles={folderFiles}
        initialSelectedFileIds={selectedFileIds}
        outputFolderName={outputFolderName}
        accessToken={accessToken}
        onRequireAuth={() => {
          void ensureDriveToken();
        }}
        onFeedSaved={(_feed, result) => {
          setFeedbackBanner(
            `Published RSS feed "${result.feedTitle}" (${result.episodeCount} episode(s)).`
          );
        }}
      />

      {/* Interactive RSS Feed Episode Picker Modal */}
      <RssEpisodePickerModal
        isOpen={showRssPickerModal}
        feedUrl={rssPickerFeedUrl}
        initialFeed={rssPickerInitialFeed}
        initialShowName={urlShowName}
        initialSaveOriginal={urlSaveOriginal}
        outputFolderName={outputFolderName}
        isQueuing={isQueuingUrls}
        savedFeed={activeSavedRssFeed}
        onSaveFeedBookmark={async (loadedFeed, customShowName) => {
          await upsertSavedSourceFeed({
            feedUrl: loadedFeed.feedUrl || rssPickerFeedUrl,
            showName: customShowName.trim() || loadedFeed.showName,
            feedDescription: loadedFeed.feedDescription,
            episodeCount: loadedFeed.episodes.length,
          });
        }}
        onClose={() => setShowRssPickerModal(false)}
        onFallbackSingleUrl={() => {
          setShowRssPickerModal(false);
          setShowUrlConfirmModal(true);
        }}
        onQueueEpisodes={handleQueueSelectedRssEpisodes}
      />

      {/* Explicit Confirmation Modal: Queue Podcast URLs */}
      {showUrlConfirmModal && (
        <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
          <div className="mx-auto my-2 sm:my-6 max-w-lg w-full rounded-xl bg-[#2e1450] border border-[#6b35b3] p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-400">
                  <ShieldAlert className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-purple-50">
                    Confirm Ad Scan &amp; Drive Save
                  </h3>
                  <p className="text-xs text-purple-200/80 mt-1">
                    PodCut Studio will scan {parsedUrls.length} podcast URL
                    {parsedUrls.length === 1 ? '' : 's'} against saved ad
                    signatures first, then use AI to flag any new ads for your
                    review before saving clean MP3s to Google Drive.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowUrlConfirmModal(false)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3.5 rounded-lg bg-[#17072b] border border-[#532b88] space-y-1.5 text-xs font-mono">
              <div>
                Target Drive Folder:{' '}
                <span className="text-amber-300">
                  /{outputFolderName.trim() || 'PodCut Studio Library'}/Shows/
                  {urlShowName.trim() || '[Auto-Detected Show]'}/
                </span>
              </div>
              <div>
                URLs Queued:{' '}
                <strong className="text-emerald-300">
                  {parsedUrls.length}
                </strong>
              </div>
              <div>
                Detection Flow:{' '}
                <strong className="text-purple-100">
                  Stage 1 Saved Ads → Stage 2 AI Filter → Review &amp; Remove
                </strong>
              </div>
              <div>
                Save Original Copy:{' '}
                <strong className="text-purple-100">
                  {urlSaveOriginal ? 'Yes' : 'No (Clean MP3 only)'}
                </strong>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowUrlConfirmModal(false)}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-100"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmQueueUrls}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-1.5"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>Start Ad Scan</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Queue Drive Files */}
      {showDriveQueueConfirmModal && (
        <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
          <div className="mx-auto my-2 sm:my-6 max-w-lg w-full rounded-xl bg-[#2e1450] border border-[#6b35b3] p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-400">
                  <HardDrive className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-purple-50">
                    Confirm Drive Batch Ad Removal
                  </h3>
                  <p className="text-xs text-purple-200/80 mt-1">
                    Queue {selectedFileIds.size} selected audio file
                    {selectedFileIds.size === 1 ? '' : 's'} from{' '}
                    <strong className="text-amber-300">
                      {selectedFolder?.name || 'Google Drive'}
                    </strong>{' '}
                    for Stage 1 Saved Ad matching and Stage 2 AI ad detection.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowDriveQueueConfirmModal(false)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3.5 rounded-lg bg-[#17072b] border border-[#532b88] space-y-1.5 text-xs font-mono">
              <div>
                Output Library:{' '}
                <span className="text-amber-300">
                  /{outputFolderName.trim() || 'PodCut Studio Library'}/Shows/
                </span>
              </div>
              <div>
                Files Selected:{' '}
                <strong className="text-emerald-300">
                  {selectedFileIds.size}
                </strong>
              </div>
              <div>
                Detection Flow:{' '}
                <strong className="text-purple-100">
                  Stage 1 Saved Ads → Stage 2 AI Filter → Review &amp; Remove
                </strong>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowDriveQueueConfirmModal(false)}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-100"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmQueueDriveFiles}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-1.5"
              >
                <Scissors className="w-4 h-4" />
                <span>Queue {selectedFileIds.size} Episode(s)</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Delete Selected Drive File(s) */}
      {filesPendingDriveDelete.length > 0 && (
        <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
          <div className="mx-auto my-2 sm:my-6 max-w-lg w-full rounded-xl bg-[#2e1450] border border-red-500/60 p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="p-2 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-display text-lg font-bold text-purple-50">
                    Remove File{filesPendingDriveDelete.length === 1 ? '' : 's'}{' '}
                    from Google Drive?
                  </h3>
                  <p className="text-xs text-purple-200/80 mt-1">
                    Move {filesPendingDriveDelete.length} selected file
                    {filesPendingDriveDelete.length === 1 ? '' : 's'} in{' '}
                    <strong className="text-amber-300">
                      {selectedFolder?.name || 'Google Drive'}
                    </strong>{' '}
                    to your Google Drive trash and remove{' '}
                    {filesPendingDriveDelete.length === 1 ? 'it' : 'them'} from
                    this folder list.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFilesPendingDriveDelete([])}
                disabled={isDeletingDriveFiles}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0 disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-3.5 rounded-lg bg-[#17072b] border border-[#532b88] max-h-48 overflow-y-auto space-y-1.5 text-xs font-mono">
              {filesPendingDriveDelete.map((file) => (
                <div
                  key={`del-confirm-${file.id}`}
                  className="flex items-start justify-between gap-2 text-purple-100 bg-[#230e40]/80 border border-[#532b88] rounded px-2.5 py-1.5"
                >
                  <span className="break-all">{file.name}</span>
                  <span className="text-[11px] text-purple-200/75 shrink-0 tabular-nums">
                    {formatBytes(file.sizeBytes)}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setFilesPendingDriveDelete([])}
                disabled={isDeletingDriveFiles}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-100 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteDriveFiles}
                disabled={isDeletingDriveFiles}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-xs font-bold text-white flex items-center gap-1.5 disabled:opacity-50"
              >
                {isDeletingDriveFiles ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Removing from Drive...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    <span>
                      Remove {filesPendingDriveDelete.length} File
                      {filesPendingDriveDelete.length === 1 ? '' : 's'} from
                      Drive
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Top Workspace Control Bar */}
      <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-xs font-mono text-amber-400 flex items-center gap-2">
              <Scissors className="w-4 h-4 shrink-0" />
              <span>2-Stage Ad Detection · Learn &amp; Remove</span>
            </div>
            <h2 className="font-display text-2xl font-bold text-purple-50">
              Google Drive Batch &amp; Podcast URL Cleaner
            </h2>
            <p className="text-xs text-purple-200/80 max-w-2xl leading-relaxed">
              <strong className="text-emerald-300">Stage 1</strong> scans your
              saved ad signatures first (0 AI tokens), then{' '}
              <strong className="text-amber-300">Stage 2</strong> uses AI to
              detect and flag any new ads. Confirm or trim flagged clips to
              learn new signatures and export ad-free MP3s to Google Drive.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {!user || !accessToken ? (
              <button
                type="button"
                onClick={() => void ensureDriveToken()}
                disabled={isLoggingIn}
                className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-2"
              >
                {isLoggingIn ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <HardDrive className="w-4 h-4" />
                )}
                <span>
                  {isLoggingIn
                    ? 'Connecting Drive...'
                    : 'Connect Google Drive'}
                </span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setShowRssModal(true)}
                  className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                >
                  <Rss className="w-4 h-4 text-amber-400" />
                  <span>Export Folder to RSS</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowClearLibraryModal(true)}
                  className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-xs font-semibold text-red-200 flex items-center gap-1.5"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Clear Library</span>
                </button>
              </>
            )}
          </div>
        </div>

        <div className="pt-3 border-t border-[#532b88] flex flex-col sm:flex-row sm:items-center gap-3">
          <label className="text-xs font-mono text-purple-200/80 shrink-0">
            Drive Library Root Folder:
          </label>
          <input
            type="text"
            value={outputFolderName}
            onChange={(e) => onOutputFolderNameChange(e.target.value)}
            placeholder="PodCut Studio Library"
            className="flex-1 max-w-md min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#6b35b3] text-sm font-mono text-purple-50 focus:outline-none focus:border-amber-500"
          />
          <span className="text-xs font-mono text-purple-200/75">
            Saves to{' '}
            <code className="text-amber-300">
              /{outputFolderName.trim() || 'PodCut Studio Library'}/Shows/
            </code>
          </span>
        </div>

        {onAiModelModeChange && (
          <div className="pt-3 border-t border-[#532b88]">
            <AiModelModeToggle
              mode={aiModelMode}
              onChange={onAiModelModeChange}
            />
          </div>
        )}
      </div>

      {/* Feedback & Error Banners */}
      {errorBanner && (
        <div className="px-4 py-3 rounded-lg bg-red-950/70 border border-red-800 text-xs text-red-100 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{errorBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="font-mono underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {feedbackBanner && (
        <div className="px-4 py-3 rounded-lg bg-emerald-950/70 border border-emerald-700 text-xs text-emerald-100 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>{feedbackBanner}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedbackBanner(null)}
            className="font-mono underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Two-Column Input Area: Podcast URL + Google Drive Folder Picker */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {/* Card 1: Podcast URL Ingestion */}
        <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
          <div className="space-y-1 pb-3 border-b border-[#532b88]">
            <div className="text-xs font-mono text-amber-400 flex items-center gap-1.5">
              <Link2 className="w-4 h-4" />
              <span>Ingest from Podcast URL or RSS Feed</span>
            </div>
            <h3 className="font-display text-lg font-bold text-purple-50">
              Clean Episode URLs Directly to Drive
            </h3>
          </div>

          <div className="space-y-3">
            {/* Saved Podcast RSS Feeds Quick Selector */}
            <div className="p-3.5 rounded-xl bg-[#17072b] border border-[#532b88] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-mono font-semibold text-amber-300">
                  <Bookmark className="w-3.5 h-3.5 fill-current text-amber-400" />
                  <span>
                    Saved Podcast RSS Feeds ({savedSourceFeeds.length})
                  </span>
                </div>
                <span className="text-[11px] font-mono text-purple-200/70">
                  1-click episode picker
                </span>
              </div>

              {savedSourceFeeds.length === 0 ? (
                <p className="text-xs text-purple-200/70 leading-relaxed">
                  No saved RSS feeds yet. Paste a podcast RSS feed URL below and
                  click{' '}
                  <strong className="text-amber-300">
                    Browse &amp; Pick RSS Episodes
                  </strong>{' '}
                  or <strong className="text-amber-300">Save RSS Feed</strong>{' '}
                  to bookmark shows here for 1-click episode selection.
                </p>
              ) : (
                <div className="max-h-48 overflow-y-auto space-y-1.5 pr-0.5">
                  {savedSourceFeeds.map((feed) => {
                    const cleanedCount = feed.processedEpisodeIds?.length || 0;
                    return (
                      <div
                        key={feed.sourceFeedId}
                        className="flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#2e1450] border border-[#532b88] transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenRssEpisodePicker(
                              feed.feedUrl,
                              null,
                              feed.showName
                            )
                          }
                          disabled={isQueuingUrls || isInspectingRss}
                          className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                        >
                          <ShowArtworkThumb
                            showName={feed.showName}
                            explicitUrl={feed.artworkUrl}
                            size="sm"
                            fallbackKind="rss"
                          />
                          <div className="flex-1 min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-bold text-purple-50 truncate">
                                {feed.showName}
                              </span>
                              {feed.episodeCount > 0 && (
                                <span className="text-[10px] font-mono text-purple-200/75 tabular-nums">
                                  {feed.episodeCount} eps
                                </span>
                              )}
                              {cleanedCount > 0 && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-[10px] font-mono font-semibold text-emerald-300 tabular-nums">
                                  {cleanedCount} queued
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-purple-200/60 truncate">
                              {feed.feedUrl}
                            </div>
                          </div>
                        </button>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              handleOpenRssEpisodePicker(
                                feed.feedUrl,
                                null,
                                feed.showName
                              )
                            }
                            disabled={isQueuingUrls || isInspectingRss}
                            className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1 whitespace-nowrap"
                          >
                            <Rss className="w-3.5 h-3.5" />
                            <span>Pick Episodes</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteSavedSourceFeed(feed)}
                            aria-label={`Remove saved RSS feed ${feed.showName}`}
                            className="min-w-[36px] min-h-[36px] rounded-lg bg-[#17072b] hover:bg-red-950/70 border border-[#532b88] hover:border-red-700 text-purple-200/75 hover:text-red-200 flex items-center justify-center transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-mono text-purple-200/80">
                Episode Audio URL, RSS Feed, or Podcast Share Link (one per line
                for batch)
              </label>
              <textarea
                rows={3}
                value={urlInputText}
                onChange={(e) => setUrlInputText(e.target.value)}
                placeholder="https://example.com/episode.mp3&#10;https://feeds.megaphone.fm/..."
                className="w-full px-3 py-2.5 rounded-lg bg-[#17072b] border border-[#6b35b3] text-sm font-mono text-purple-50 placeholder:text-purple-300/50 focus:outline-none focus:border-amber-500"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs font-mono text-purple-200/80">
                  Show Name (optional)
                </label>
                <input
                  type="text"
                  value={urlShowName}
                  onChange={(e) => setUrlShowName(e.target.value)}
                  placeholder="Auto-detect from audio/tags"
                  className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-mono text-purple-200/80">
                  Episode Title (optional, single URL)
                </label>
                <input
                  type="text"
                  value={urlEpisodeTitle}
                  onChange={(e) => setUrlEpisodeTitle(e.target.value)}
                  placeholder="Auto-detect from URL/tags"
                  className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            <label className="inline-flex items-center gap-2.5 min-h-[44px] text-xs text-purple-100 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={urlSaveOriginal}
                onChange={(e) => setUrlSaveOriginal(e.target.checked)}
                className="w-5 h-5 accent-amber-500 rounded"
              />
              <span>Also upload unedited original audio copy to Drive</span>
            </label>

            <div className="flex flex-col sm:flex-row flex-wrap gap-2.5">
              <button
                type="button"
                onClick={() => void handlePrimaryUrlAction()}
                disabled={
                  parsedUrls.length === 0 || isQueuingUrls || isInspectingRss
                }
                className="flex-1 min-h-[48px] px-4 py-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-[#140526] text-sm font-bold flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                {isInspectingRss ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Reading RSS Feed...</span>
                  </>
                ) : isQueuingUrls ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Queuing Podcast URL(s)...</span>
                  </>
                ) : (
                  <>
                    <Scissors className="w-4 h-4" />
                    <span>
                      {parsedUrls.length > 1
                        ? `Clean ${parsedUrls.length} Podcast URLs`
                        : parsedUrls.length === 1 &&
                          looksLikeRssFeedUrl(parsedUrls[0])
                        ? 'Browse & Pick RSS Episodes'
                        : 'Scan & Clean Podcast URL'}
                    </span>
                  </>
                )}
              </button>

              {parsedUrls.length === 1 &&
                !looksLikeDirectAudioUrl(parsedUrls[0]) && (
                  <>
                    {!looksLikeRssFeedUrl(parsedUrls[0]) && (
                      <button
                        type="button"
                        onClick={() => handleOpenRssEpisodePicker(parsedUrls[0])}
                        disabled={isQueuingUrls || isInspectingRss}
                        className="min-h-[48px] px-3.5 py-3 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] disabled:opacity-45 border border-[#6b35b3] text-purple-100 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Rss className="w-4 h-4 text-amber-400" />
                        <span>Browse RSS Episodes</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleSaveCurrentRssUrlToLibrary()}
                      disabled={
                        isSavingRssFeed || isQueuingUrls || isInspectingRss
                      }
                      className="min-h-[48px] px-3.5 py-3 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] disabled:opacity-45 border border-[#6b35b3] text-amber-300 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                    >
                      {isSavingRssFeed ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Bookmark className="w-4 h-4" />
                      )}
                      <span>Save RSS Feed</span>
                    </button>
                  </>
                )}
            </div>
          </div>
        </div>

        {/* Card 2: Google Drive Folder & Multi-File Batch Picker */}
        <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#532b88]">
            <div>
              <div className="text-xs font-mono text-amber-400 flex items-center gap-1.5">
                <FolderOpen className="w-4 h-4" />
                <span>Google Drive Audio Browser</span>
              </div>
              <h3 className="font-display text-lg font-bold text-purple-50">
                Select Drive Episodes to Clean
              </h3>
            </div>

            {accessToken && (
              <button
                type="button"
                onClick={() => void loadDriveFolders(accessToken)}
                disabled={isLoadingFolders}
                className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    isLoadingFolders ? 'animate-spin text-amber-400' : ''
                  }`}
                />
                <span>Refresh</span>
              </button>
            )}
          </div>

          {!accessToken ? (
            <div className="p-6 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center space-y-3">
              <HardDrive className="w-8 h-8 text-amber-400/75 mx-auto" />
              <p className="text-xs text-purple-200/80">
                Connect Google Drive to browse your podcast folders and queue
                multiple audio files in one batch.
              </p>
              <button
                type="button"
                onClick={() => void ensureDriveToken()}
                disabled={isLoggingIn}
                className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526]"
              >
                {isLoggingIn ? 'Connecting...' : 'Sign in with Google Drive'}
              </button>
              {errorBanner && (
                <p className="text-xs text-red-200 bg-red-950/60 border border-red-800 rounded-lg px-3 py-2 text-left">
                  {errorBanner}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {/* Folder dropdown + paste link */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <select
                  value={selectedFolder?.id || ''}
                  onChange={(e) => {
                    const found = folders.find((f) => f.id === e.target.value);
                    if (found) void loadFolderAudioFiles(found);
                  }}
                  aria-label="Choose Google Drive folder"
                  className="min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#6b35b3] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
                >
                  <option value="">
                    {isLoadingFolders
                      ? 'Loading Drive folders...'
                      : 'Choose a Google Drive folder...'}
                  </option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>

                <div className="flex gap-2">
                  <input
                    type="text"
                    value={folderLinkInput}
                    onChange={(e) => setFolderLinkInput(e.target.value)}
                    placeholder="Or paste Drive folder link/ID"
                    className="flex-1 min-w-0 min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-xs font-mono text-purple-50 focus:outline-none focus:border-amber-500"
                  />
                  <button
                    type="button"
                    onClick={handleLoadFolderByLink}
                    className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 shrink-0"
                  >
                    Open
                  </button>
                </div>
              </div>

              {/* Files List */}
              {selectedFolder && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="relative flex-1 min-w-[160px]">
                      <Search className="w-4 h-4 text-purple-300/60 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={fileSearch}
                        onChange={(e) => setFileSearch(e.target.value)}
                        placeholder={`Filter files in "${selectedFolder.name}"...`}
                        className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedFileIds(
                            new Set(filteredFolderFiles.map((f) => f.id))
                          )
                        }
                        className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100"
                      >
                        Select All
                      </button>
                      {selectedFileIds.size > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedFileIds(new Set())}
                          className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs text-purple-200"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  {selectedFileIds.size > 0 && (
                    <div className="p-3 rounded-xl bg-[#17072b] border border-amber-500/45 space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-amber-300">
                        <span className="font-semibold">
                          Selected File
                          {selectedFileIds.size === 1 ? '' : 's'} (
                          {selectedFileIds.size})
                        </span>
                        <span className="text-purple-200/75">
                          Full filename view
                        </span>
                      </div>
                      <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                        {folderFiles
                          .filter((f) => selectedFileIds.has(f.id))
                          .map((file) => (
                            <div
                              key={`sel-info-${file.id}`}
                              className="flex items-start justify-between gap-2.5 text-xs text-purple-50 bg-[#230e40]/90 border border-[#532b88] rounded-lg px-2.5 py-1.5"
                            >
                              <div className="flex items-start gap-2 min-w-0 flex-1">
                                <FileAudio className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-1" />
                                <div className="min-w-0 flex-1">
                                  <div className="font-mono break-all leading-snug">
                                    {file.name}
                                  </div>
                                  <div className="text-[11px] font-mono text-purple-200/75 tabular-nums mt-0.5">
                                    {formatBytes(file.sizeBytes)}
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setFilesPendingDriveDelete([file])
                                  }
                                  disabled={isDeletingDriveFiles}
                                  title={`Remove "${file.name}" from Google Drive`}
                                  className="px-2 py-1 rounded-md bg-red-950/70 hover:bg-red-900/80 border border-red-700/70 text-[11px] font-semibold text-red-200 inline-flex items-center gap-1 transition-colors"
                                >
                                  <Trash2 className="w-3 h-3" />
                                  <span>Remove</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => toggleSelectFile(file.id)}
                                  title="Unselect file"
                                  className="p-1 rounded-md bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 transition-colors"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          ))}
                      </div>
                    </div>
                  )}

                  {isLoadingFiles ? (
                    <div className="p-6 rounded-xl bg-[#17072b] border border-[#532b88] text-center">
                      <Loader2 className="w-5 h-5 animate-spin text-amber-400 mx-auto" />
                    </div>
                  ) : filteredFolderFiles.length === 0 ? (
                    <div className="p-5 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center text-xs text-purple-200/75">
                      No audio files found in &ldquo;{selectedFolder.name}
                      &rdquo;.
                    </div>
                  ) : (
                    <div className="max-h-60 overflow-y-auto rounded-xl bg-[#17072b] border border-[#532b88] divide-y divide-[#3b1b66]">
                      {filteredFolderFiles.map((file) => {
                        const checked = selectedFileIds.has(file.id);
                        return (
                          <label
                            key={file.id}
                            title={file.name}
                            className={`flex items-center gap-3 px-3.5 py-2.5 min-h-[48px] cursor-pointer transition-colors ${
                              checked
                                ? 'bg-amber-500/10'
                                : 'hover:bg-[#230e40]/80'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleSelectFile(file.id)}
                              className="w-5 h-5 accent-amber-500 rounded shrink-0"
                            />
                            <FileAudio className="w-4 h-4 text-amber-400 shrink-0" />
                            <span className="flex-1 min-w-0 text-xs font-medium text-purple-50 truncate">
                              {file.name}
                            </span>
                            <span className="text-[11px] font-mono text-purple-200/75 shrink-0 tabular-nums">
                              {formatBytes(file.sizeBytes)}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <input
                      type="text"
                      value={driveShowNameOverride}
                      onChange={(e) => setDriveShowNameOverride(e.target.value)}
                      placeholder="Show Name override (optional)"
                      className="min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500"
                    />
                    <label className="inline-flex items-center gap-2 min-h-[44px] text-xs text-purple-100 cursor-pointer select-none px-1">
                      <input
                        type="checkbox"
                        checked={driveSaveOriginal}
                        onChange={(e) => setDriveSaveOriginal(e.target.checked)}
                        className="w-5 h-5 accent-amber-500 rounded"
                      />
                      <span>Save original copy</span>
                    </label>
                  </div>

                  <div className="flex flex-col sm:flex-row items-stretch gap-2.5">
                    <button
                      type="button"
                      onClick={() => setShowDriveQueueConfirmModal(true)}
                      disabled={
                        selectedFileIds.size === 0 || isQueuingDriveFiles
                      }
                      className="flex-1 min-h-[48px] px-4 py-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-[#140526] text-sm font-bold flex items-center justify-center gap-2 transition-colors"
                    >
                      {isQueuingDriveFiles ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Queuing Selected Files...</span>
                        </>
                      ) : (
                        <>
                          <Scissors className="w-4 h-4" />
                          <span>
                            Queue {selectedFileIds.size} Selected Episode
                            {selectedFileIds.size === 1 ? '' : 's'}
                          </span>
                        </>
                      )}
                    </button>

                    {selectedFileIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setFilesPendingDriveDelete(
                            folderFiles.filter((f) =>
                              selectedFileIds.has(f.id)
                            )
                          )
                        }
                        disabled={isDeletingDriveFiles || isQueuingDriveFiles}
                        className="min-h-[48px] px-4 py-3 rounded-lg bg-red-950/70 hover:bg-red-900/80 disabled:opacity-45 border border-red-700/70 text-red-200 text-xs font-semibold flex items-center justify-center gap-2 transition-colors shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                        <span>
                          Remove from Drive ({selectedFileIds.size})
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Active & Recent 4-Stage Pipeline Jobs */}
      <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#532b88]">
          <div>
            <h3 className="font-display text-lg font-bold text-purple-50">
              Active &amp; Recent Ad-Removal Jobs
            </h3>
            <p className="text-xs text-purple-200/75">
              Each episode runs Stage 1 (Saved Ad Signatures) then Stage 2 (AI
              Ad Detection), and pauses so you can preview, trim, learn new
              signatures, and remove the ads.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchServerJobs()}
            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh Status</span>
          </button>
        </div>

        {mergedJobs.length === 0 ? (
          <div className="p-8 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center text-xs text-purple-200/75">
            No podcast jobs yet. Paste a podcast URL or pick audio files from
            Google Drive above to start.
          </div>
        ) : (
          <div className="space-y-3.5">
            {mergedJobs.map((job) => {
              const isStalledOrphan = Boolean(
                serverJobsLoaded &&
                  !serverJobIds.has(job.jobId) &&
                  (job.status === 'queued' ||
                    job.status === 'running' ||
                    job.status === 'awaiting_ad_review')
              );
              const isAwaitingReview =
                job.status === 'awaiting_ad_review' && !isStalledOrphan;
              const isRecovery = Boolean(job.recoveryAvailable) && !isStalledOrphan;
              const isScheduledRetry = Boolean(
                !isStalledOrphan &&
                  typeof job.retryScheduledAt === 'number' &&
                  job.retryScheduledAt > nowMs
              );
              const isHighDemand =
                Boolean(job.isHighDemandError) ||
                looksLikeHighDemandError(job.errorMessage) ||
                looksLikeHighDemandError(job.stage);
              const isRunning =
                !isStalledOrphan &&
                ((job.status === 'queued' && !isScheduledRetry) ||
                  (job.status === 'running' &&
                    !isRecovery &&
                    !isScheduledRetry));
              const isCompleted = job.status === 'completed';
              const isFailed = job.status === 'failed';
              const isResolving = resolvingJobId === job.jobId;
              const isRerunning = rerunningJobId === job.jobId;
              const isRetrying = retryingJobId === job.jobId;

              const statusBadge = isAwaitingReview
                ? {
                    text: 'Flagged Ads Ready',
                    cls: 'bg-amber-500/20 border-amber-400 text-amber-300',
                  }
                : isScheduledRetry
                ? {
                    text: 'Retry Scheduled',
                    cls: 'bg-amber-500/20 border-amber-400 text-amber-200',
                  }
                : isStalledOrphan
                ? {
                    text: isHighDemand
                      ? 'Interrupted · High Demand'
                      : 'Session Interrupted',
                    cls: 'bg-orange-500/20 border-orange-400 text-orange-200',
                  }
                : isRecovery
                ? {
                    text: isHighDemand
                      ? 'AI High Demand · Paused'
                      : 'AI Recovery Needed',
                    cls: 'bg-orange-500/20 border-orange-400 text-orange-200',
                  }
                : isRunning
                ? {
                    text: 'Processing',
                    cls: 'bg-sky-500/20 border-sky-400 text-sky-200',
                  }
                : isCompleted
                ? {
                    text: 'Completed',
                    cls: 'bg-emerald-500/20 border-emerald-400 text-emerald-300',
                  }
                : isFailed
                ? {
                    text: isHighDemand ? 'Failed · High Demand' : 'Failed',
                    cls: 'bg-red-500/20 border-red-400 text-red-200',
                  }
                : {
                    text: 'Scrapped',
                    cls: 'bg-[#230e40] border-[#532b88] text-purple-200/75',
                  };

              return (
                <div
                  key={job.jobId}
                  className={`p-4 rounded-xl bg-[#17072b] border space-y-3 ${
                    isAwaitingReview || isScheduledRetry
                      ? 'border-amber-400/80 shadow-lg shadow-amber-950/30'
                      : isStalledOrphan
                      ? 'border-orange-500/60'
                      : 'border-[#532b88]'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <ShowArtworkThumb
                        showName={job.showName}
                        explicitUrl={job.artworkUrl}
                        size="md"
                      />
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-2.5 py-0.5 rounded border font-mono text-[11px] font-semibold inline-flex items-center gap-1.5 ${statusBadge.cls}`}
                          >
                            {isRunning && (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            )}
                            {isScheduledRetry && <Clock className="w-3 h-3" />}
                            <span>{statusBadge.text}</span>
                          </span>
                          {job.showName && (
                            <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-[11px] text-amber-300">
                              {job.showName}
                            </span>
                          )}
                        </div>
                        <h4 className="font-display text-base font-bold text-purple-50 break-words">
                          {job.episodeTitle}
                        </h4>
                        {(!isRunning &&
                          !isAwaitingReview &&
                          !isRecovery &&
                          !isScheduledRetry) ||
                        isStalledOrphan ? (
                          <p className="text-xs text-purple-200/80 break-words">
                            {job.stage}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {/* Prominent Stage 3 Review Action */}
                    {isAwaitingReview && (
                      <button
                        type="button"
                        onClick={() => setReviewingJob(job)}
                        className="min-h-[48px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-sm font-bold flex items-center justify-center gap-2 shrink-0 transition-colors"
                      >
                        <Scissors className="w-4 h-4" />
                        <span>
                          Review &amp; Trim Ads (
                          {job.adReviewPendingCount ||
                            job.pendingApprovalCount ||
                            1}
                          )
                        </span>
                      </button>
                    )}
                  </div>

                  {/* Detailed Live Stepper, Weighted Progress Bar & Step Timer */}
                  {(isRunning ||
                    isAwaitingReview ||
                    isRecovery ||
                    isScheduledRetry) &&
                    !isStalledOrphan && (
                      <JobProgressTracker
                        job={job}
                        nowMs={nowMs}
                        isRunning={isRunning}
                        isAwaitingReview={isAwaitingReview}
                        isRecovery={isRecovery}
                        isScheduledRetry={isScheduledRetry}
                      />
                    )}

                  {/* Metrics Row */}
                  {(job.originalDurationSec ||
                    job.stage1MatchedCount ||
                    job.learnedSignaturesCount) && (
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-purple-200/80 tabular-nums">
                      {typeof job.originalDurationSec === 'number' &&
                        job.originalDurationSec > 0 && (
                          <span>
                            Original:{' '}
                            <strong className="text-purple-100">
                              {formatTimecode(job.originalDurationSec, false)}
                            </strong>
                          </span>
                        )}
                      {typeof job.cleanDurationSec === 'number' &&
                        job.cleanDurationSec > 0 && (
                          <span>
                            Clean:{' '}
                            <strong className="text-emerald-300">
                              {formatTimecode(job.cleanDurationSec, false)}
                            </strong>
                          </span>
                        )}
                      {typeof job.strippedSeconds === 'number' &&
                        job.strippedSeconds > 0 && (
                          <span>
                            Cut:{' '}
                            <strong className="text-amber-300">
                              -{formatTimecode(job.strippedSeconds, false)}
                            </strong>
                          </span>
                        )}
                      {typeof job.stage1MatchedCount === 'number' &&
                        job.stage1MatchedCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-emerald-300">
                            <Fingerprint className="w-3.5 h-3.5" />
                            <span>
                              {job.stage1MatchedCount} Stage 1 Hit(s)
                            </span>
                          </span>
                        )}
                      {typeof job.learnedSignaturesCount === 'number' &&
                        job.learnedSignaturesCount > 0 && (
                          <span className="text-amber-300">
                            +{job.learnedSignaturesCount} Signature(s) Learned
                          </span>
                        )}
                    </div>
                  )}

                  {/* Removed Ad Timestamps */}
                  {Array.isArray(job.removedAdTimestamps) &&
                    job.removedAdTimestamps.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {job.removedAdTimestamps.slice(0, 8).map((ts, idx) => (
                          <span
                            key={idx}
                            className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-[11px] text-purple-200"
                          >
                            {ts}
                          </span>
                        ))}
                      </div>
                    )}

                  {/* Error / Pause Detail */}
                  {job.errorMessage && (
                    <div
                      className={`p-2.5 rounded-lg border text-xs ${
                        isRecovery && isHighDemand
                          ? 'bg-amber-950/45 border-amber-500/50 text-amber-100'
                          : 'bg-red-950/60 border-red-800/80 text-red-200'
                      }`}
                    >
                      {job.errorMessage}
                    </div>
                  )}

                  {/* Active Scheduled Retry Countdown Banner */}
                  {isScheduledRetry &&
                    typeof job.retryScheduledAt === 'number' && (
                      <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-500/60 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-100">
                          <div className="flex items-center gap-2 font-semibold">
                            <Clock className="w-4 h-4 text-amber-400 shrink-0" />
                            <span className="tabular-nums">
                              Auto-retrying in{' '}
                              <strong className="text-amber-300">
                                {formatCountdown(job.retryScheduledAt, nowMs)}
                              </strong>{' '}
                              ({formatClockTime(job.retryScheduledAt)})
                            </span>
                          </div>
                          <span className="font-mono text-[11px] text-purple-200/80">
                            Runs automatically on server
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              handleRetryAiJob(job, { delayMinutes: 0 })
                            }
                            disabled={isRetrying || isResolving}
                            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5"
                          >
                            {isRetrying ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Play className="w-4 h-4 fill-current" />
                            )}
                            <span>Retry Now</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleRetryAiJob(job, { cancelSchedule: true })
                            }
                            disabled={isRetrying || isResolving}
                            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-semibold flex items-center gap-1.5"
                          >
                            <X className="w-4 h-4" />
                            <span>Cancel Schedule</span>
                          </button>
                        </div>
                      </div>
                    )}

                  {/* Stalled / Interrupted Pre-Restart Job Recovery Actions */}
                  {isStalledOrphan && (
                    <div className="p-3 rounded-lg bg-[#230e40]/85 border border-orange-500/50 space-y-2.5">
                      <p className="text-xs font-mono text-purple-200/90">
                        Previous server session ended before this episode
                        finished. Start a fresh retry now or schedule it for
                        later:
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleRerunJob(job, 0, true)}
                          disabled={isRerunning || isResolving}
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5"
                        >
                          {isRerunning ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <RotateCcw className="w-4 h-4" />
                          )}
                          <span>Retry Now</span>
                        </button>
                        {RETRY_DELAY_PRESETS.map((mins) => (
                          <button
                            key={mins}
                            type="button"
                            onClick={() => handleRerunJob(job, mins, true)}
                            disabled={isRerunning || isResolving}
                            className="min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-mono font-semibold flex items-center gap-1.5 tabular-nums"
                          >
                            <Clock className="w-3.5 h-3.5 text-amber-400" />
                            <span>In {mins}m</span>
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => handleDismissStalledJob(job)}
                          disabled={isRerunning || isResolving}
                          className="min-h-[44px] px-3 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 text-xs font-semibold flex items-center gap-1.5 ml-auto"
                        >
                          {isResolving ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Trash2 className="w-4 h-4" />
                          )}
                          <span>Dismiss</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* AI Recovery Actions (Retry Now, Schedule Later, Save As-Is, Scrap) */}
                  {isRecovery && (
                    <div className="space-y-2.5 pt-1">
                      <div className="p-3 rounded-lg bg-[#230e40]/85 border border-[#532b88] space-y-2">
                        <div className="text-xs font-mono text-purple-200/90 flex flex-wrap items-center justify-between gap-2">
                          <span>
                            Audio is cached on the server — retry AI without
                            re-downloading:
                          </span>
                          {typeof job.retryAttemptCount === 'number' &&
                            job.retryAttemptCount > 0 && (
                              <span className="text-amber-300 tabular-nums">
                                Retries tried: {job.retryAttemptCount}
                              </span>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              handleRetryAiJob(job, { delayMinutes: 0 })
                            }
                            disabled={isRetrying || isResolving}
                            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5"
                          >
                            {isRetrying ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <RotateCcw className="w-4 h-4" />
                            )}
                            <span>Retry AI Now</span>
                          </button>
                          {RETRY_DELAY_PRESETS.map((mins) => (
                            <button
                              key={mins}
                              type="button"
                              onClick={() =>
                                handleRetryAiJob(job, { delayMinutes: mins })
                              }
                              disabled={isRetrying || isResolving}
                              className="min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-mono font-semibold flex items-center gap-1.5 tabular-nums"
                            >
                              <Clock className="w-3.5 h-3.5 text-amber-400" />
                              <span>In {mins}m</span>
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            handleResolvePausedJob(job, 'save-as-is')
                          }
                          disabled={isResolving || isRetrying}
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-semibold flex items-center gap-1.5"
                        >
                          {isResolving ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <HardDrive className="w-4 h-4 text-amber-400" />
                          )}
                          <span>Save As-Is to Drive</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleResolvePausedJob(job, 'scrap')}
                          disabled={isResolving || isRetrying}
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 text-xs font-semibold flex items-center gap-1.5"
                        >
                          <Trash2 className="w-4 h-4" />
                          <span>Scrap Job</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Completed Output Links + Re-run / Scheduled Retry for Failed Jobs */}
                  {(isCompleted || isFailed) && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {job.cleanDriveFileLink && (
                        <a
                          href={job.cleanDriveFileLink}
                          target="_blank"
                          rel="noreferrer"
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-200 text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <FileAudio className="w-4 h-4" />
                          <span>Open Clean MP3</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      {job.transcriptDriveFileLink && (
                        <a
                          href={job.transcriptDriveFileLink}
                          target="_blank"
                          rel="noreferrer"
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-100 text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <FileText className="w-4 h-4 text-amber-400" />
                          <span>Cut Log</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      {job.showDriveFolderLink && (
                        <a
                          href={job.showDriveFolderLink}
                          target="_blank"
                          rel="noreferrer"
                          className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-100 text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <FolderOpen className="w-4 h-4 text-amber-400" />
                          <span>Show Folder</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      {isFailed &&
                        [15, 30, 60].map((mins) => (
                          <button
                            key={mins}
                            type="button"
                            onClick={() => handleRerunJob(job, mins)}
                            disabled={isRerunning}
                            className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-mono font-semibold inline-flex items-center gap-1.5 tabular-nums"
                          >
                            <Clock className="w-3.5 h-3.5 text-amber-400" />
                            <span>Retry in {mins}m</span>
                          </button>
                        ))}
                      {isCompleted &&
                        Array.isArray(job.removedAdTimestamps) &&
                        job.removedAdTimestamps.length > 0 && (
                          <button
                            type="button"
                            onClick={() => handleRecutFromSavedLog(job)}
                            disabled={
                              recuttingJobId === job.jobId || isRerunning
                            }
                            title="Re-cuts the audio and uploads the full episode filename to Google Drive using your already-confirmed cut timestamps with 0 AI tokens"
                            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-100 text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            {recuttingJobId === job.jobId ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                            ) : (
                              <Scissors className="w-3.5 h-3.5 text-amber-300" />
                            )}
                            <span>Restore Clean MP3 (0 AI Tokens)</span>
                          </button>
                        )}
                      <button
                        type="button"
                        onClick={() => handleRerunJob(job, 0)}
                        disabled={isRerunning}
                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-purple-100 text-xs font-semibold inline-flex items-center gap-1.5 ml-auto"
                      >
                        {isRerunning ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RotateCcw className="w-3.5 h-3.5" />
                        )}
                        <span>Re-Run</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
