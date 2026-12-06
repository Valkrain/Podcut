import React, { useEffect, useMemo, useRef, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  CheckCircle2,
  Cpu,
  ExternalLink,
  Fingerprint,
  FolderOpen,
  HardDrive,
  Loader2,
  Pause,
  Play,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Volume2,
} from 'lucide-react';
import {
  AdSignature,
  AiModelMode,
  CATEGORY_META,
  getBookendRoleFromLabel,
} from '../types/podcast';
import {
  auth,
  deleteAdSignatureFromFirestore,
  getCachedAccessToken,
  googleSignIn,
  saveAdSignatureToFirestore,
  subscribeToUserAdSignatures,
} from '../utils/googleAuth';
import { formatTimecode } from '../utils/audioEngine';
import {
  deleteSignatureClipBlob,
  getSignatureClipBlob,
  saveSignatureClipBlob,
} from '../utils/signatureClipStore';
import { ShowArtworkThumb } from './ShowArtworkThumb';
import { SignatureAuditModal } from './SignatureAuditModal';

interface AdSignatureLibraryPanelProps {
  aiModelMode?: AiModelMode;
  onAiModelModeChange?: (mode: AiModelMode) => void;
}

export const AdSignatureLibraryPanel: React.FC<
  AdSignatureLibraryPanelProps
> = ({ aiModelMode = 'balanced', onAiModelModeChange }) => {
  const [user, setUser] = useState<User | null>(auth.currentUser);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [signatures, setSignatures] = useState<AdSignature[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [showFilter, setShowFilter] = useState<string>('all');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Google Drive Root Library Sync State
  const [rootLibraryFolderName, setRootLibraryFolderName] = useState<string>(
    'PodCut Studio Library'
  );
  const [showDriveSyncModal, setShowDriveSyncModal] = useState<boolean>(false);
  const [showAuditModal, setShowAuditModal] = useState<boolean>(false);
  const [isSyncingToDrive, setIsSyncingToDrive] = useState<boolean>(false);
  const [lastSyncedDriveRootLink, setLastSyncedDriveRootLink] = useState<
    string | null
  >(null);

  // Signature Audio Preview Player State
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeClipUrlRef = useRef<string | null>(null);
  const [loadingAudioSigId, setLoadingAudioSigId] = useState<string | null>(
    null
  );
  const [playingSigId, setPlayingSigId] = useState<string | null>(null);
  const [isClipPlaying, setIsClipPlaying] = useState<boolean>(false);
  const [clipCurrentTime, setClipCurrentTime] = useState<number>(0);
  const [clipDuration, setClipDuration] = useState<number>(0);
  const [clipSourceLabel, setClipSourceLabel] = useState<string>('');
  const [clipError, setClipError] = useState<{
    signatureId: string;
    message: string;
  } | null>(null);

  // Built-in isolated audio cues state
  const [builtInCues, setBuiltInCues] = useState<
    Array<{
      signatureId: string;
      showName: string;
      label: string;
      category: 'mid-roll-ad';
      durationSec: number;
      fingerprintHash: string;
      headFingerprint: string;
      tailFingerprint: string;
      fullFingerprint: string;
      sourceType: 'manual-ui';
    }>
  >([]);
  const [isInstallingBuiltIns, setIsInstallingBuiltIns] =
    useState<boolean>(false);
  const [hasLoadedFirestoreSigs, setHasLoadedFirestoreSigs] =
    useState<boolean>(false);
  const autoSeedAttemptedUidRef = useRef<string | null>(null);

  useEffect(() => {
    const unsubAuth = onAuthStateChanged(auth, (u) => {
      setUser(u);
    });
    return () => unsubAuth();
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/signatures/built-in-cues')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data && Array.isArray(data.cues)) {
          setBuiltInCues(data.cues);
        }
      })
      .catch(() => {
        // ignore fetch errors
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!user?.uid) {
      setSignatures([]);
      setHasLoadedFirestoreSigs(false);
      return;
    }
    setHasLoadedFirestoreSigs(false);
    const unsubSigs = subscribeToUserAdSignatures(user.uid, (list) => {
      setSignatures(list);
      setHasLoadedFirestoreSigs(true);
    });
    return () => {
      unsubSigs();
    };
  }, [user?.uid]);

  // One-time auto-seed of pre-isolated built-in cues into Firestore per user
  useEffect(() => {
    if (!user?.uid || !hasLoadedFirestoreSigs || builtInCues.length === 0) return;
    if (autoSeedAttemptedUidRef.current === user.uid) return;

    const storageKey = `podcut_builtin_cues_v1_${user.uid}`;
    try {
      if (window.localStorage.getItem(storageKey) === 'seeded') {
        autoSeedAttemptedUidRef.current = user.uid;
        return;
      }
    } catch {
      // continue if localStorage unavailable
    }

    autoSeedAttemptedUidRef.current = user.uid;
    const existingIds = new Set(signatures.map((s) => s.signatureId));
    const missing = builtInCues.filter((c) => !existingIds.has(c.signatureId));
    if (missing.length === 0) {
      try {
        window.localStorage.setItem(storageKey, 'seeded');
      } catch {
        // ignore
      }
      return;
    }

    void (async () => {
      try {
        for (const cue of missing) {
          await saveAdSignatureToFirestore({
            showName: cue.showName,
            label: cue.label,
            category: cue.category,
            durationSec: cue.durationSec,
            fingerprintHash: cue.fingerprintHash,
            headFingerprint: cue.headFingerprint,
            tailFingerprint: cue.tailFingerprint,
            fullFingerprint: cue.fullFingerprint,
            sourceType: 'manual-ui',
          });
        }
        try {
          window.localStorage.setItem(storageKey, 'seeded');
        } catch {
          // ignore
        }
      } catch {
        // user can manually install via button if network fails
      }
    })();
  }, [user?.uid, hasLoadedFirestoreSigs, builtInCues, signatures]);

  const missingBuiltInCues = useMemo(() => {
    if (builtInCues.length === 0) return [];
    const existingIds = new Set(signatures.map((s) => s.signatureId));
    const existingHashes = new Set(signatures.map((s) => s.fingerprintHash));
    return builtInCues.filter(
      (c) =>
        !existingIds.has(c.signatureId) &&
        !existingHashes.has(c.fingerprintHash)
    );
  }, [builtInCues, signatures]);

  const handleInstallBuiltInCues = async () => {
    if (!user?.uid || missingBuiltInCues.length === 0) return;
    setIsInstallingBuiltIns(true);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      let savedCount = 0;
      for (const cue of missingBuiltInCues) {
        await saveAdSignatureToFirestore({
          showName: cue.showName,
          label: cue.label,
          category: cue.category,
          durationSec: cue.durationSec,
          fingerprintHash: cue.fingerprintHash,
          headFingerprint: cue.headFingerprint,
          tailFingerprint: cue.tailFingerprint,
          fullFingerprint: cue.fullFingerprint,
          sourceType: 'manual-ui',
        });
        savedCount++;
      }
      try {
        window.localStorage.setItem(
          `podcut_builtin_cues_v1_${user.uid}`,
          'seeded'
        );
      } catch {
        // ignore
      }
      setFeedbackBanner(
        `Saved ${savedCount} isolated Dungeons and Daddies Bookend Audio Cue(s) to Firestore. Stage 1 now detects them first for 0 AI tokens.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to save built-in bookend audio cues.'
      );
    } finally {
      setIsInstallingBuiltIns(false);
    }
  };

  useEffect(() => {
    return () => {
      if (clipAudioRef.current) {
        clipAudioRef.current.pause();
      }
      if (activeClipUrlRef.current) {
        URL.revokeObjectURL(activeClipUrlRef.current);
        activeClipUrlRef.current = null;
      }
    };
  }, []);

  const stopSignaturePlayback = () => {
    if (clipAudioRef.current) {
      clipAudioRef.current.pause();
      clipAudioRef.current.currentTime = 0;
    }
    if (activeClipUrlRef.current) {
      URL.revokeObjectURL(activeClipUrlRef.current);
      activeClipUrlRef.current = null;
    }
    setPlayingSigId(null);
    setIsClipPlaying(false);
    setClipCurrentTime(0);
    setClipDuration(0);
    setClipSourceLabel('');
  };

  const playClipBlobForSignature = async (
    sig: AdSignature,
    blob: Blob,
    sourceLabel: string
  ) => {
    if (clipAudioRef.current) {
      clipAudioRef.current.pause();
    }
    if (activeClipUrlRef.current) {
      URL.revokeObjectURL(activeClipUrlRef.current);
      activeClipUrlRef.current = null;
    }

    const objectUrl = URL.createObjectURL(blob);
    activeClipUrlRef.current = objectUrl;
    setPlayingSigId(sig.signatureId);
    setClipCurrentTime(0);
    setClipDuration(sig.durationSec || 0);
    setClipSourceLabel(sourceLabel);

    const el = clipAudioRef.current;
    if (!el) return;
    el.src = objectUrl;
    el.currentTime = 0;
    try {
      await el.play();
      setIsClipPlaying(true);
    } catch (err: unknown) {
      setIsClipPlaying(false);
      setClipError({
        signatureId: sig.signatureId,
        message:
          err instanceof Error
            ? err.message
            : 'Browser blocked audio playback. Click Play to start.',
      });
    }
  };

  const handleListenToSignature = async (sig: AdSignature) => {
    setClipError(null);

    // Toggle play/pause if this signature is already loaded
    if (playingSigId === sig.signatureId && clipAudioRef.current) {
      if (isClipPlaying) {
        clipAudioRef.current.pause();
        setIsClipPlaying(false);
      } else {
        try {
          await clipAudioRef.current.play();
          setIsClipPlaying(true);
        } catch {
          setIsClipPlaying(false);
        }
      }
      return;
    }

    setLoadingAudioSigId(sig.signatureId);
    try {
      // 1. Check local IndexedDB cache first for instant playback
      const cachedBlob = await getSignatureClipBlob(sig.signatureId);
      if (cachedBlob) {
        await playClipBlobForSignature(sig, cachedBlob, 'Local Clip Cache');
        return;
      }

      // 2. Check if this is an isolated built-in audio cue served directly by the server
      const builtInRes = await fetch(
        `/api/signatures/built-in-cues/${encodeURIComponent(
          sig.signatureId
        )}/audio`
      );
      if (builtInRes.ok) {
        const builtInBlob = await builtInRes.blob();
        if (builtInBlob && builtInBlob.size >= 64) {
          await saveSignatureClipBlob(sig.signatureId, builtInBlob);
          await playClipBlobForSignature(
            sig,
            builtInBlob,
            'Built-In Isolated Sting WAV'
          );
          return;
        }
      }

      // 3. Stream isolated _ad_clip.wav from user's Google Drive /Ad Signatures folder
      let token = getCachedAccessToken();
      if (!token) {
        const res = await googleSignIn();
        token = res?.accessToken || null;
      }
      if (!token) {
        throw new Error(
          'Sign in with Google Drive permission to stream saved _ad_clip.wav audio from Drive.'
        );
      }

      const audioRes = await fetch('/api/signatures/audio', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          signatureId: sig.signatureId,
          showName: sig.showName,
          label: sig.label,
          driveSignatureFileLink: sig.driveSignatureFileLink,
        }),
      });

      if (!audioRes.ok) {
        let msg =
          'No saved audio clip found in Google Drive or local cache for this signature yet.';
        try {
          const errJson = await audioRes.json();
          if (errJson.error) msg = errJson.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }

      const driveBlob = await audioRes.blob();
      if (!driveBlob || driveBlob.size < 64) {
        throw new Error('Downloaded Drive audio clip was empty.');
      }

      await saveSignatureClipBlob(sig.signatureId, driveBlob);
      const rawClipName = audioRes.headers.get('X-Signature-Audio-Name');
      const sourceText = rawClipName
        ? `Google Drive (${decodeURIComponent(rawClipName)})`
        : 'Google Drive _ad_clip.wav';

      await playClipBlobForSignature(sig, driveBlob, sourceText);
    } catch (err: unknown) {
      setClipError({
        signatureId: sig.signatureId,
        message:
          err instanceof Error
            ? err.message
            : 'Unable to load audio for this ad signature.',
      });
    } finally {
      setLoadingAudioSigId(null);
    }
  };

  const handleSignIn = async () => {
    setIsLoggingIn(true);
    setErrorBanner(null);
    try {
      const res = await googleSignIn();
      if (res?.user) {
        setUser(res.user);
      }
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Google Sign-In was cancelled.'
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleDeleteFalsePositive = async (sig: AdSignature) => {
    setDeletingId(sig.signatureId);
    setErrorBanner(null);
    try {
      if (playingSigId === sig.signatureId) {
        stopSignaturePlayback();
      }
      await deleteAdSignatureFromFirestore(sig.signatureId);
      await deleteSignatureClipBlob(sig.signatureId);

      let driveRemovedCount = 0;
      let token = getCachedAccessToken();
      if (!token && sig.driveSignatureFileLink) {
        try {
          const authRes = await googleSignIn();
          token = authRes?.accessToken || null;
        } catch {
          // User skipped Drive sign-in; Firestore delete still completed
        }
      }

      if (token) {
        const delRes = await fetch('/api/signatures/delete-from-drive', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            signatureId: sig.signatureId,
            driveSignatureFileLink: sig.driveSignatureFileLink,
            showName: sig.showName,
            label: sig.label,
          }),
        });
        if (delRes.ok) {
          const delJson = await delRes.json();
          driveRemovedCount = Number(delJson.removedCount) || 0;
        }
      }

      setFeedbackBanner(
        driveRemovedCount > 0
          ? `Removed false-positive signature "${sig.label}" (${sig.showName}) from Firestore and moved ${driveRemovedCount} Google Drive file(s) to Trash.`
          : `Removed false-positive signature "${sig.label}" (${sig.showName}) from Stage 1 auto-blocking.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to delete ad signature from Firestore.'
      );
    } finally {
      setDeletingId(null);
    }
  };

  const handleConfirmSyncSignaturesToDrive = async () => {
    setShowDriveSyncModal(false);
    setErrorBanner(null);
    setFeedbackBanner(null);

    let token = getCachedAccessToken();
    if (!token) {
      const res = await googleSignIn();
      token = res?.accessToken || null;
      if (!token) {
        setErrorBanner(
          'Google Drive authorization is required to sync Ad Signatures to your Drive folder.'
        );
        return;
      }
    }

    setIsSyncingToDrive(true);
    try {
      const resp = await fetch('/api/signatures/sync-to-drive', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          rootFolderName:
            rootLibraryFolderName.trim() || 'PodCut Studio Library',
          signatures,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(
          data.error || 'Failed to export ad signatures to Google Drive.'
        );
      }

      // Persist driveSignatureFileLink back onto each Firestore signature document
      const syncedList = Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.synced)
        ? data.synced
        : [];
      for (const item of syncedList) {
        const link = item.fileLink || item.driveSignatureFileLink;
        const matchSig = signatures.find(
          (s) => s.signatureId === item.signatureId
        );
        if (matchSig && link) {
          await saveAdSignatureToFirestore({
            showName: matchSig.showName,
            ...(matchSig.networkName
              ? { networkName: matchSig.networkName }
              : {}),
            label: matchSig.label,
            category: matchSig.category,
            durationSec: matchSig.durationSec,
            fingerprintHash: matchSig.fingerprintHash,
            headFingerprint: matchSig.headFingerprint,
            tailFingerprint: matchSig.tailFingerprint,
            fullFingerprint: matchSig.fullFingerprint,
            sourceType: matchSig.sourceType,
            driveSignatureFileLink: link,
          });
        }
      }

      if (data.rootFolderLink) {
        setLastSyncedDriveRootLink(data.rootFolderLink);
      }
      const prunedNote =
        Number(data.prunedCount) > 0
          ? ` and removed ${data.prunedCount} deleted false-positive file(s)`
          : '';
      setFeedbackBanner(
        `Exported ${data.syncedCount || syncedList.length} Ad Signature file(s)${prunedNote} in /${rootLibraryFolderName.trim() || 'PodCut Studio Library'}/Ad Signatures/[Show_Name] on Google Drive.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error
          ? err.message
          : 'Failed to sync Ad Signatures to Google Drive.'
      );
    } finally {
      setIsSyncingToDrive(false);
    }
  };

  const uniqueShows = useMemo(() => {
    const set = new Set<string>();
    for (const s of signatures) {
      if (s.showName) set.add(s.showName);
    }
    return Array.from(set).sort();
  }, [signatures]);

  const filteredSignatures = useMemo(() => {
    return signatures.filter((sig) => {
      if (showFilter !== 'all' && sig.showName !== showFilter) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        sig.label.toLowerCase().includes(q) ||
        sig.showName.toLowerCase().includes(q) ||
        (sig.networkName || '').toLowerCase().includes(q) ||
        sig.category.toLowerCase().includes(q)
      );
    });
  }, [signatures, showFilter, searchQuery]);

  const libraryStats = useMemo(() => {
    const totalSignatures = signatures.length;
    const totalAutoBlocks = signatures.reduce(
      (acc, s) => acc + (s.hitCount || 0),
      0
    );
    const totalZeroTokenSeconds = signatures.reduce(
      (acc, s) => acc + (s.hitCount || 0) * (s.durationSec || 0),
      0
    );
    const totalTokensSaved = Math.round(totalZeroTokenSeconds * 32);

    return {
      totalSignatures,
      totalAutoBlocks,
      totalZeroTokenSeconds,
      totalTokensSaved,
    };
  }, [signatures]);

  return (
    <section className="space-y-6">
      {/* Hidden Controlled Audio Element for Ad Signature Auditioning */}
      <audio
        ref={clipAudioRef}
        onTimeUpdate={(e) => setClipCurrentTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          if (
            Number.isFinite(e.currentTarget.duration) &&
            e.currentTarget.duration > 0
          ) {
            setClipDuration(e.currentTarget.duration);
          }
        }}
        onEnded={() => {
          setIsClipPlaying(false);
          setClipCurrentTime(0);
        }}
        onPause={() => setIsClipPlaying(false)}
        onPlay={() => setIsClipPlaying(true)}
        className="hidden"
      />
      {/* CUSTOM CONFIRMATION MODAL FOR GOOGLE DRIVE AD SIGNATURE EXPORT */}
      {showDriveSyncModal && (
        <div className="fixed inset-0 z-50 bg-[#120524]/90 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
          <div className="mx-auto my-2 sm:my-6 max-w-lg w-full rounded-xl bg-[#35175c] border border-purple-400/50 p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/80 overflow-x-hidden">
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-400">
                <ShieldAlert className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-display text-lg font-bold text-purple-50">
                  Sync Saved Ad Signatures to Google Drive Library
                </h3>
                <p className="text-xs text-purple-200/75 mt-1">
                  This will create or update the nested{' '}
                  <code className="text-amber-300">
                    /Ad Signatures/[Show_Name]
                  </code>{' '}
                  folders inside your Google Drive root library folder and save
                  each acoustic fingerprint JSON file there.
                </p>
              </div>
            </div>

            <div className="p-3.5 rounded-lg bg-[#230e40]/90 border border-[#532b88] space-y-2.5 text-xs">
              <div>
                <label className="block text-[11px] font-mono text-purple-200/75 mb-1">
                  Google Drive Root Library Folder Name
                </label>
                <input
                  type="text"
                  value={rootLibraryFolderName}
                  onChange={(e) => setRootLibraryFolderName(e.target.value)}
                  placeholder="PodCut Studio Library"
                  className="w-full px-3 py-1.5 rounded bg-[#17072b] border border-[#6b35b3] text-xs text-purple-50 font-mono focus:outline-none focus:border-amber-500"
                />
              </div>
              <div className="text-[11px] font-mono text-purple-200/75 space-y-1 pt-1">
                <div>
                  Target Hierarchy:{' '}
                  <span className="text-amber-300">
                    /{rootLibraryFolderName.trim() || 'PodCut Studio Library'}
                    /Ad Signatures/[Show_Name]/
                  </span>
                </div>
                <div>
                  Signatures to Export:{' '}
                  <span className="text-emerald-400 font-semibold">
                    {signatures.length} acoustic signature(s) across{' '}
                    {uniqueShows.length || 1} show(s)
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                onClick={() => setShowDriveSyncModal(false)}
                className="px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-200"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirmSyncSignaturesToDrive}
                className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-semibold text-[#140526] flex items-center gap-1.5"
              >
                <HardDrive className="w-3.5 h-3.5" />
                <span>Confirm & Export to Google Drive</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* GEMINI SIGNATURE VERIFICATION & DEDUPLICATION MODAL */}
      {showAuditModal && (
        <SignatureAuditModal
          signatures={signatures}
          activeShowFilter={showFilter}
          rootFolderName={rootLibraryFolderName}
          aiModelMode={aiModelMode}
          onAiModelModeChange={onAiModelModeChange}
          onClose={() => setShowAuditModal(false)}
          onCompleted={(summaryMsg) => {
            setErrorBanner(null);
            setFeedbackBanner(summaryMsg);
          }}
        />
      )}

      {/* HEADER & SELF-LEARNING STAGE 1 OVERVIEW */}
      <div className="p-6 rounded-xl bg-[#2e1450] border border-[#532b88] flex flex-wrap items-center justify-between gap-6">
        <div className="space-y-1.5 max-w-2xl">
          <div className="text-xs font-mono text-amber-400 flex items-center gap-2">
            <Fingerprint className="w-3.5 h-3.5" />
            <span>
              Stage 1 Self-Learning Acoustic Fingerprint Library · 0 AI Tokens
            </span>
          </div>
          <h2 className="font-display text-2xl font-bold text-purple-50">
            Saved Ad & Transition Jingle Signatures
          </h2>
          <p className="text-xs text-purple-200/75 leading-relaxed">
            Whenever you approve an ad with{' '}
            <strong className="text-amber-300">Learn Ad Signature</strong> when
            reviewing flagged ads, PodCut Studio extracts a spectral acoustic
            fingerprint into{' '}
            <code className="text-emerald-400">
              users/&#123;uid&#125;/ad_signatures
            </code>{' '}
            and saves the signature + isolated audio clip into{' '}
            <code className="text-amber-300">
              /PodCut Studio Library/Ad Signatures/[Show_Name]
            </code>{' '}
            on Google Drive so repeat ads are caught in Stage 1 for 0 AI tokens.
          </p>
        </div>

        {/* Right Action / Auth */}
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {!user ? (
            <button
              onClick={handleSignIn}
              disabled={isLoggingIn}
              className="px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-semibold text-[#140526] transition-colors"
            >
              {isLoggingIn
                ? 'Connecting...'
                : 'Sign in with Google to Sync Ad Signatures'}
            </button>
          ) : (
            <>
              {missingBuiltInCues.length > 0 && (
                <button
                  onClick={handleInstallBuiltInCues}
                  disabled={isInstallingBuiltIns}
                  className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-xs font-semibold text-emerald-300 flex items-center gap-2 transition-colors"
                >
                  {isInstallingBuiltIns ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Saving Bookend Cues...</span>
                    </>
                  ) : (
                    <>
                      <Fingerprint className="w-3.5 h-3.5" />
                      <span>
                        Save Built-In Daddies Cues ({missingBuiltInCues.length})
                      </span>
                    </>
                  )}
                </button>
              )}

              {signatures.length > 0 && (
                <>
                  <button
                    onClick={() => {
                      stopSignaturePlayback();
                      setShowAuditModal(true);
                    }}
                    className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-2 transition-colors"
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>Audit &amp; Deduplicate (Gemini)</span>
                  </button>

                  <button
                    onClick={() => setShowDriveSyncModal(true)}
                    disabled={isSyncingToDrive}
                    className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-2 transition-colors"
                  >
                    {isSyncingToDrive ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                        <span>Syncing to Drive /Ad Signatures...</span>
                      </>
                    ) : (
                      <>
                        <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                        <span>Sync Signatures to Drive Folder</span>
                      </>
                    )}
                  </button>
                </>
              )}

              {lastSyncedDriveRootLink && (
                <a
                  href={lastSyncedDriveRootLink}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-2.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-xs font-mono text-amber-300 flex items-center gap-1.5"
                >
                  <span>Open Drive Library</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}

            </>
          )}
        </div>
      </div>

      {errorBanner && (
        <div className="px-4 py-3 rounded-lg bg-red-950/60 border border-red-800 text-xs text-red-200 flex items-center justify-between">
          <span>{errorBanner}</span>
          <button
            onClick={() => setErrorBanner(null)}
            className="font-mono underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {feedbackBanner && (
        <div className="px-4 py-3 rounded-lg bg-emerald-950/60 border border-emerald-700/70 text-xs text-emerald-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{feedbackBanner}</span>
          </div>
          <button
            onClick={() => setFeedbackBanner(null)}
            className="font-mono underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* KPI SUMMARY STRIP */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-4 rounded-xl bg-[#2e1450] border border-[#532b88]">
          <div className="text-xs font-mono text-purple-200/75">
            Learned Ad & Jingle Signatures
          </div>
          <div className="font-display text-2xl font-bold text-purple-50 mt-1 tabular-nums">
            {libraryStats.totalSignatures}
          </div>
          <div className="text-[11px] text-purple-200/75 mt-0.5">
            Deduplicated in Firestore{' '}
            <code className="text-purple-200">users/&#123;uid&#125;/ad_signatures</code>
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#2e1450] border border-[#532b88]">
          <div className="text-xs font-mono text-amber-400">
            Stage 1 Zero-Token Auto-Blocks (hitCount)
          </div>
          <div className="font-display text-2xl font-bold text-amber-400 mt-1 tabular-nums">
            {libraryStats.totalAutoBlocks}
          </div>
          <div className="text-[11px] text-purple-200/75 mt-0.5">
            {formatTimecode(libraryStats.totalZeroTokenSeconds, false)} of repeat
            ads caught in Stage 1 before AI scan
          </div>
        </div>

        <div className="p-4 rounded-xl bg-[#2e1450] border border-[#532b88]">
          <div className="text-xs font-mono text-emerald-400">
            Cumulative Stage 1 AI Tokens Saved
          </div>
          <div className="font-display text-2xl font-bold text-emerald-400 mt-1 tabular-nums flex items-center gap-2">
            <Sparkles className="w-5 h-5" />
            <span>{libraryStats.totalTokensSaved.toLocaleString()}</span>
          </div>
          <div className="text-[11px] text-purple-200/75 mt-0.5">
            Caught in Stage 1 before Stage 2 AI ad detection runs
          </div>
        </div>
      </div>

      {/* SIGNATURE TABLE & FILTER CONTROLS */}
      <div className="p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-[#532b88]">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-purple-300/60 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter saved signatures by show name, sponsor label, or category..."
              className="w-full pl-10 pr-4 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-xs text-purple-50 placeholder:text-purple-300/60 focus:outline-none focus:border-amber-500/60"
            />
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs font-mono text-purple-200/75">Show:</span>
            <select
              value={showFilter}
              onChange={(e) => setShowFilter(e.target.value)}
              className="bg-[#17072b] border border-[#532b88] rounded-lg px-3 py-2 text-xs text-purple-100 font-mono"
            >
              <option value="all">All Podcast Shows ({signatures.length})</option>
              {uniqueShows.map((sh) => (
                <option key={sh} value={sh}>
                  {sh}
                </option>
              ))}
            </select>
          </div>
        </div>

        {!user ? (
          <div className="p-12 text-center border border-dashed border-[#532b88] rounded-xl space-y-3">
            <Fingerprint className="w-8 h-8 text-amber-400 mx-auto" />
            <div className="text-sm font-semibold text-purple-100">
              Sign in with Google to view and manage your Saved Ad Signatures
            </div>
            <p className="text-xs text-purple-200/75 max-w-md mx-auto">
              Your learned ad and transition jingle fingerprints are stored in
              your personal Firestore subcollection so Stage 1 can automatically
              block repeat sponsor spots across episodes.
            </p>
          </div>
        ) : filteredSignatures.length === 0 ? (
          <div className="p-12 text-center border border-dashed border-[#532b88] rounded-xl space-y-3">
            <Cpu className="w-8 h-8 text-purple-300/60 mx-auto" />
            <div className="text-sm font-semibold text-purple-100">
              No Saved Ad Signatures Yet
            </div>
            <p className="text-xs text-purple-200/75 max-w-lg mx-auto">
              Run a podcast job in the <strong>Google Drive Batch</strong> tab
              and confirm flagged ads with{' '}
              <strong>Learn Ad Signature</strong> enabled to automatically save
              fingerprints here for future Stage 1 matching.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {filteredSignatures.map((sig) => {
              const catMeta =
                CATEGORY_META[sig.category] || CATEGORY_META['mid-roll-ad'];
              const parseSparklineBars = (fp: string): number[] => {
                if (fp.startsWith('v2:')) {
                  const hex = fp.slice(3).trim();
                  const bandLen = Math.floor(hex.length / 4);
                  if (bandLen >= 4) {
                    const out: number[] = [];
                    for (let i = 0; i < 12; i++) {
                      const idx = Math.min(
                        bandLen - 1,
                        Math.floor((i / 12) * bandLen)
                      );
                      const avg =
                        ((parseInt(hex[idx], 16) || 0) +
                          (parseInt(hex[bandLen + idx], 16) || 0) +
                          (parseInt(hex[bandLen * 2 + idx], 16) || 0) +
                          (parseInt(hex[bandLen * 3 + idx], 16) || 0)) /
                        (4 * 15);
                      out.push(Math.max(0.12, Math.min(1, avg)));
                    }
                    return out;
                  }
                }
                return fp
                  .split(',')
                  .slice(0, 12)
                  .map((n) => Number(n) || 0.2);
              };
              const headBars = parseSparklineBars(sig.headFingerprint);
              const tailBars = parseSparklineBars(sig.tailFingerprint);
              const isDeleting = deletingId === sig.signatureId;
              const isLoadingAudio = loadingAudioSigId === sig.signatureId;
              const isThisActiveClip = playingSigId === sig.signatureId;
              const activeCardError =
                clipError?.signatureId === sig.signatureId
                  ? clipError.message
                  : null;
              const safeDur = Math.max(0.1, clipDuration || sig.durationSec || 1);
              const progressPct = isThisActiveClip
                ? Math.min(100, Math.max(0, (clipCurrentTime / safeDur) * 100))
                : 0;

              return (
                <div
                  key={sig.signatureId}
                  className={`p-4 rounded-xl bg-[#17072b] border transition-colors space-y-3 text-xs ${
                    isThisActiveClip
                      ? 'border-amber-500/60'
                      : 'border-[#532b88]/90 hover:border-[#6b35b3]'
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="flex items-start gap-3 flex-1 min-w-0">
                      <ShowArtworkThumb showName={sig.showName} size="sm" />
                      <div className="space-y-1.5 flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`font-mono font-semibold ${catMeta.textClass}`}
                          >
                            {catMeta.shortLabel}
                          </span>
                          <span className="text-purple-300/45">·</span>
                          <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-amber-400">
                            Show: {sig.showName}
                          </span>
                          {sig.networkName && (
                            <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-purple-200/90">
                              Network: {sig.networkName}
                            </span>
                          )}
                          {getBookendRoleFromLabel(sig.label) ? (
                            <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 font-mono text-amber-200 font-semibold">
                              {getBookendRoleFromLabel(sig.label) === 'entry'
                                ? 'Bookend Entry Cue · Runs 1st in Stage 1'
                                : getBookendRoleFromLabel(sig.label) === 'exit'
                                ? 'Bookend Exit Cue · Runs 1st in Stage 1'
                                : 'Bookend Shared Cue · Runs 1st in Stage 1'}
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-purple-200/75">
                              {sig.sourceType === 'manual-ui'
                                ? 'Manual Signature'
                                : 'Learned Ad'}
                            </span>
                          )}
                          {sig.driveSignatureFileLink && (
                            <a
                              href={sig.driveSignatureFileLink}
                              target="_blank"
                              rel="noreferrer"
                              className="px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 font-mono text-amber-300 inline-flex items-center gap-1"
                            >
                              <span>Drive /Ad Signatures</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>

                        <div className="font-display text-sm font-bold text-purple-50 truncate">
                          {sig.label}
                        </div>

                        <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-purple-200/75 tabular-nums">
                          <span>
                            Duration:{' '}
                            <strong className="text-purple-100">
                              {sig.durationSec.toFixed(1)}s (
                              {formatTimecode(sig.durationSec, false)})
                            </strong>
                          </span>
                          <span>·</span>
                          <span>
                            Hash:{' '}
                            <code className="text-purple-200">
                              {sig.fingerprintHash}
                            </code>
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Mini Acoustic Fingerprint Envelope Visualization (First 3s Head + Last 3s Tail) */}
                    <div className="flex items-center gap-3 bg-[#230e40]/80 border border-[#532b88] rounded-lg px-3 py-2 shrink-0">
                      <div>
                        <div className="text-[10px] font-mono text-purple-200/75 mb-1">
                          First 3s (Head)
                        </div>
                        <div className="flex items-end gap-0.5 h-6">
                          {headBars.map((v, idx) => (
                            <div
                              key={idx}
                              className="w-1 bg-amber-400/80 rounded-t"
                              style={{
                                height: `${Math.max(15, Math.round(v * 100))}%`,
                              }}
                            />
                          ))}
                        </div>
                      </div>
                      <div className="h-8 w-px bg-[#3b1b66]" />
                      <div>
                        <div className="text-[10px] font-mono text-purple-200/75 mb-1">
                          Last 3s (Tail)
                        </div>
                        <div className="flex items-end gap-0.5 h-6">
                          {tailBars.map((v, idx) => (
                            <div
                              key={idx}
                              className="w-1 bg-emerald-400/80 rounded-t"
                              style={{
                                height: `${Math.max(15, Math.round(v * 100))}%`,
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Listen Button, Hit Count & Delete False Positive Button */}
                    <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2.5 shrink-0">
                      <button
                        onClick={() => handleListenToSignature(sig)}
                        disabled={isLoadingAudio}
                        title="Listen to the isolated audio clip for this registered ad signature"
                        className={`px-3.5 py-2 rounded-lg font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap border ${
                          isThisActiveClip && isClipPlaying
                            ? 'bg-amber-500 text-[#140526] border-amber-400 hover:bg-amber-400'
                            : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/40 text-amber-300'
                        }`}
                      >
                        {isLoadingAudio ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Loading Clip...</span>
                          </>
                        ) : isThisActiveClip && isClipPlaying ? (
                          <>
                            <Pause className="w-3.5 h-3.5 fill-current" />
                            <span>Pause Clip</span>
                          </>
                        ) : isThisActiveClip ? (
                          <>
                            <Play className="w-3.5 h-3.5 fill-current" />
                            <span>Resume Clip</span>
                          </>
                        ) : (
                          <>
                            <Volume2 className="w-3.5 h-3.5" />
                            <span>Listen</span>
                          </>
                        )}
                      </button>

                      <div className="px-3 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-right font-mono">
                        <div className="text-emerald-400 font-bold tabular-nums">
                          {sig.hitCount} Auto-Block{sig.hitCount === 1 ? '' : 's'}
                        </div>
                        <div className="text-[10px] text-purple-200/75">
                          0 AI Tokens / Hit
                        </div>
                      </div>

                      <button
                        onClick={() => handleDeleteFalsePositive(sig)}
                        disabled={isDeleting}
                        title="Delete this signature if it is a false positive"
                        className="px-3 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        {isDeleting ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="w-3.5 h-3.5" />
                        )}
                        <span>Delete False Positive</span>
                      </button>
                    </div>
                  </div>

                  {/* INLINE SIGNATURE AUDIO PREVIEW SCRUBBER BAR */}
                  {isThisActiveClip && (
                    <div className="p-3 rounded-lg bg-[#230e40]/90 border border-amber-500/30 flex flex-wrap items-center gap-3">
                      <button
                        onClick={() => handleListenToSignature(sig)}
                        className="w-7 h-7 rounded bg-amber-500 hover:bg-amber-400 text-[#140526] flex items-center justify-center shrink-0 transition-colors"
                        title={isClipPlaying ? 'Pause' : 'Play'}
                      >
                        {isClipPlaying ? (
                          <Pause className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                      </button>
                      <button
                        onClick={stopSignaturePlayback}
                        className="w-7 h-7 rounded bg-[#3b1b66] hover:bg-[#4e2585] text-purple-200 border border-[#6b35b3] flex items-center justify-center shrink-0 transition-colors"
                        title="Stop & close clip player"
                      >
                        <Square className="w-3 h-3 fill-current" />
                      </button>

                      <div className="flex-1 min-w-[160px] space-y-1">
                        <div
                          onClick={(e) => {
                            if (!clipAudioRef.current) return;
                            const rect = e.currentTarget.getBoundingClientRect();
                            const ratio = Math.max(
                              0,
                              Math.min(1, (e.clientX - rect.left) / rect.width)
                            );
                            const nextSec = ratio * safeDur;
                            clipAudioRef.current.currentTime = nextSec;
                            setClipCurrentTime(nextSec);
                          }}
                          className="h-2 rounded-full bg-[#3b1b66] overflow-hidden cursor-pointer relative"
                          title="Click to seek"
                        >
                          <div
                            className="h-full bg-amber-400 transition-all duration-75"
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[10px] font-mono text-purple-200/75 tabular-nums">
                          <span>
                            {formatTimecode(clipCurrentTime)} /{' '}
                            {formatTimecode(safeDur)}
                          </span>
                          <span className="text-amber-300 truncate max-w-[260px]">
                            Source: {clipSourceLabel}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {activeCardError && (
                    <div className="px-3 py-2 rounded-lg bg-amber-950/40 border border-amber-800/60 text-[11px] text-amber-200 flex items-center justify-between gap-3">
                      <span>{activeCardError}</span>
                      <button
                        onClick={() => setClipError(null)}
                        className="font-mono underline shrink-0"
                      >
                        Dismiss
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
