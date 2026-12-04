import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  AlertTriangle,
  CheckCircle2,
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
  DriveFileInfo,
  DriveFolderInfo,
  PodcastPipelineJob,
} from '../types/podcast';
import { formatTimecode } from '../utils/audioEngine';
import {
  auth,
  createFirestorePodcastJob,
  getAccessToken,
  getFirebaseIdToken,
  googleSignIn,
  subscribeToUserPodcastJobs,
} from '../utils/googleAuth';
import { ClearLibraryModal } from './ClearLibraryModal';
import { RssExportModal } from './RssExportModal';
import { Stage3AdReviewModal } from './Stage3AdReviewModal';

interface DriveBatchPanelProps {
  outputFolderName: string;
  onOutputFolderNameChange: (name: string) => void;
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

export const DriveBatchPanel: React.FC<DriveBatchPanelProps> = ({
  outputFolderName,
  onOutputFolderNameChange,
}) => {
  const [user, setUser] = useState<User | null>(auth.currentUser);
  const [accessToken, setAccessToken] = useState<string | null>(null);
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

  // Pipeline jobs state (Firestore + live server poll merge)
  const [firestoreJobs, setFirestoreJobs] = useState<PodcastPipelineJob[]>([]);
  const [serverJobs, setServerJobs] = useState<PodcastPipelineJob[]>([]);
  const [resolvingJobId, setResolvingJobId] = useState<string | null>(null);
  const [rerunningJobId, setRerunningJobId] = useState<string | null>(null);

  // Active modals
  const [reviewingJob, setReviewingJob] = useState<PodcastPipelineJob | null>(
    null
  );
  const [showClearLibraryModal, setShowClearLibraryModal] =
    useState<boolean>(false);
  const [showRssModal, setShowRssModal] = useState<boolean>(false);

  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      if (u) {
        const tok = await getAccessToken();
        setAccessToken(tok);
      } else {
        setAccessToken(null);
      }
    });
    return () => unsub();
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

  const fetchServerJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/pipeline/jobs');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.jobs)) {
        setServerJobs(data.jobs as PodcastPipelineJob[]);
      }
    } catch {
      // ignore transient network glitches while polling
    }
  }, []);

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

  const hasActiveJobs = useMemo(
    () =>
      mergedJobs.some(
        (j) =>
          j.status === 'queued' ||
          j.status === 'running' ||
          j.status === 'awaiting_ad_review'
      ),
    [mergedJobs]
  );

  useEffect(() => {
    void fetchServerJobs();
  }, [fetchServerJobs]);

  useEffect(() => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (hasActiveJobs) {
      pollTimerRef.current = window.setInterval(() => {
        void fetchServerJobs();
      }, 2500);
    }
    return () => {
      if (pollTimerRef.current) {
        window.clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [hasActiveJobs, fetchServerJobs]);

  const ensureDriveToken = useCallback(async (): Promise<string | null> => {
    let tok = accessToken || (await getAccessToken());
    if (!tok) {
      setIsLoggingIn(true);
      setErrorBanner(null);
      try {
        const res = await googleSignIn();
        tok = res?.accessToken || null;
        setAccessToken(tok);
      } catch (err: unknown) {
        setErrorBanner(
          err instanceof Error ? err.message : 'Google Sign-In was cancelled.'
        );
      } finally {
        setIsLoggingIn(false);
      }
    }
    return tok;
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
      const tok = tokenOverride || accessToken || (await getAccessToken());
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
    saveOriginalToDrive: boolean;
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
        saveOriginalToDrive: params.saveOriginalToDrive,
        targetFolderId: 'root',
        outputFolderName: outputFolderName.trim() || 'PodCut Studio Library',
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

  const handleRerunJob = async (job: PodcastPipelineJob) => {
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
        saveOriginalToDrive: Boolean(job.saveOriginalToDrive),
      });
      setFeedbackBanner(`Re-queued "${job.episodeTitle}" for a fresh scan.`);
      await fetchServerJobs();
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to re-run job.'
      );
    } finally {
      setRerunningJobId(null);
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
            <div className="space-y-1">
              <label className="block text-xs font-mono text-purple-200/80">
                Episode Audio URL, RSS Feed, or Podcast Share Link (one per line
                for batch)
              </label>
              <textarea
                rows={3}
                value={urlInputText}
                onChange={(e) => setUrlInputText(e.target.value)}
                placeholder="https://example.com/episode.mp3&#10;https://podcasts.apple.com/..."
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

            <button
              type="button"
              onClick={() => setShowUrlConfirmModal(true)}
              disabled={parsedUrls.length === 0 || isQueuingUrls}
              className="w-full min-h-[48px] px-4 py-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-[#140526] text-sm font-bold flex items-center justify-center gap-2 transition-colors"
            >
              {isQueuingUrls ? (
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
                      : 'Scan & Clean Podcast URL'}
                  </span>
                </>
              )}
            </button>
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

                  <button
                    type="button"
                    onClick={() => setShowDriveQueueConfirmModal(true)}
                    disabled={
                      selectedFileIds.size === 0 || isQueuingDriveFiles
                    }
                    className="w-full min-h-[48px] px-4 py-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-[#140526] text-sm font-bold flex items-center justify-center gap-2 transition-colors"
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
              const isAwaitingReview = job.status === 'awaiting_ad_review';
              const isRecovery = Boolean(job.recoveryAvailable);
              const isRunning =
                job.status === 'queued' ||
                (job.status === 'running' && !isRecovery);
              const isCompleted = job.status === 'completed';
              const isFailed = job.status === 'failed';
              const isResolving = resolvingJobId === job.jobId;
              const isRerunning = rerunningJobId === job.jobId;

              const statusBadge = isAwaitingReview
                ? {
                    text: 'Flagged Ads Ready',
                    cls: 'bg-amber-500/20 border-amber-400 text-amber-300',
                  }
                : isRecovery
                ? {
                    text: 'AI Recovery Needed',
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
                    text: 'Failed',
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
                    isAwaitingReview
                      ? 'border-amber-400/80 shadow-lg shadow-amber-950/30'
                      : 'border-[#532b88]'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-2.5 py-0.5 rounded border font-mono text-[11px] font-semibold inline-flex items-center gap-1.5 ${statusBadge.cls}`}
                        >
                          {isRunning && (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          )}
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
                      <p className="text-xs text-purple-200/80 break-words">
                        {job.stage}
                      </p>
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

                  {/* Error Detail */}
                  {job.errorMessage && (
                    <div className="p-2.5 rounded-lg bg-red-950/60 border border-red-800/80 text-xs text-red-200">
                      {job.errorMessage}
                    </div>
                  )}

                  {/* AI Recovery Actions */}
                  {isRecovery && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() =>
                          handleResolvePausedJob(job, 'save-as-is')
                        }
                        disabled={isResolving}
                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5"
                      >
                        {isResolving ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <HardDrive className="w-4 h-4" />
                        )}
                        <span>Save As-Is to Drive</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolvePausedJob(job, 'scrap')}
                        disabled={isResolving}
                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 text-xs font-semibold flex items-center gap-1.5"
                      >
                        <Trash2 className="w-4 h-4" />
                        <span>Scrap Job</span>
                      </button>
                    </div>
                  )}

                  {/* Completed Output Links + Re-run */}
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
                      <button
                        type="button"
                        onClick={() => handleRerunJob(job)}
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
