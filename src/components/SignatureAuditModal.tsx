import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CopyX,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import {
  AdSignature,
  AiModelMode,
  SignatureAuditInspection,
  SignatureAuditReport,
  SignatureBoundaryStatus,
} from '../types/podcast';
import {
  deleteAdSignatureFromFirestore,
  getCachedAccessToken,
  googleSignIn,
  saveAdSignatureToFirestore,
  updateAdSignatureMetadataInFirestore,
} from '../utils/googleAuth';
import {
  deleteSignatureClipBlob,
  saveSignatureClipBlob,
} from '../utils/signatureClipStore';
import { AiModelModeToggle } from './AiModelModeToggle';

interface SignatureAuditModalProps {
  signatures: AdSignature[];
  activeShowFilter: string;
  rootFolderName: string;
  aiModelMode?: AiModelMode;
  onAiModelModeChange?: (mode: AiModelMode) => void;
  onClose: () => void;
  onCompleted: (summaryMessage: string) => void;
}

interface TrimRangeOverride {
  startSec: number;
  endSec: number;
}

function base64ToWavBlob(b64: string): Blob {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

function statusBadgeInfo(status: SignatureBoundaryStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'crisp':
      return {
        label: 'Crisp Start & End',
        className:
          'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
      };
    case 'needs-trim':
      return {
        label: 'Trim Bleed / Dead Air',
        className: 'bg-amber-500/15 border-amber-500/45 text-amber-300',
      };
    case 'incomplete-start':
      return {
        label: 'Missing Beginning',
        className: 'bg-orange-500/20 border-orange-500/50 text-orange-200',
      };
    case 'incomplete-end':
      return {
        label: 'Missing Ending',
        className: 'bg-orange-500/20 border-orange-500/50 text-orange-200',
      };
    case 'incomplete-both':
      return {
        label: 'Missing Start & End',
        className: 'bg-red-500/20 border-red-500/50 text-red-200',
      };
    case 'not-an-ad':
      return {
        label: 'Not an Ad (False Positive)',
        className: 'bg-red-500/25 border-red-400/60 text-red-200',
      };
    case 'no-audio':
    default:
      return {
        label: 'No Drive Audio Clip',
        className: 'bg-purple-500/15 border-purple-400/40 text-purple-200',
      };
  }
}

export const SignatureAuditModal: React.FC<SignatureAuditModalProps> = ({
  signatures,
  activeShowFilter,
  rootFolderName,
  aiModelMode = 'balanced',
  onAiModelModeChange,
  onClose,
  onCompleted,
}) => {
  const [scope, setScope] = useState<'all' | 'filtered'>(() =>
    activeShowFilter && activeShowFilter !== 'all' ? 'filtered' : 'all'
  );
  const [isAuditing, setIsAuditing] = useState<boolean>(false);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [applyProgressText, setApplyProgressText] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [report, setReport] = useState<SignatureAuditReport | null>(null);

  // User-confirmed selections
  const [selectedDupGroupIds, setSelectedDupGroupIds] = useState<
    Record<string, boolean>
  >({});
  const [selectedTrimIds, setSelectedTrimIds] = useState<
    Record<string, boolean>
  >({});
  const [trimOverrides, setTrimOverrides] = useState<
    Record<string, TrimRangeOverride>
  >({});
  const [selectedWarningDeleteIds, setSelectedWarningDeleteIds] = useState<
    Record<string, boolean>
  >({});
  const [showCrispList, setShowCrispList] = useState<boolean>(false);

  // Audio playback for original & trimmed preview clips
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const [activeAudioKey, setActiveAudioKey] = useState<string | null>(null);
  const [activeAudioLabel, setActiveAudioLabel] = useState<string>('');
  const [isPlaying, setIsPlaying] = useState<boolean>(false);

  const scopedSignatures = useMemo(() => {
    if (scope === 'filtered' && activeShowFilter && activeShowFilter !== 'all') {
      return signatures.filter((s) => s.showName === activeShowFilter);
    }
    return signatures;
  }, [signatures, scope, activeShowFilter]);

  const sigById = useMemo(() => {
    const map = new Map<string, AdSignature>();
    for (const s of signatures) {
      map.set(s.signatureId, s);
    }
    return map;
  }, [signatures]);

  const inspectionById = useMemo(() => {
    const map = new Map<string, SignatureAuditInspection>();
    if (report) {
      for (const ins of report.inspections) {
        map.set(ins.signatureId, ins);
      }
    }
    return map;
  }, [report]);

  // Clean up server temp files when modal closes/unmounts
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      if (activeSessionIdRef.current) {
        const sid = activeSessionIdRef.current;
        activeSessionIdRef.current = null;
        void fetch(`/api/signatures/audit/${encodeURIComponent(sid)}`, {
          method: 'DELETE',
        }).catch(() => {});
      }
    };
  }, []);

  const stopPlayback = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    setActiveAudioKey(null);
    setActiveAudioLabel('');
    setIsPlaying(false);
  };

  const handleCloseModal = () => {
    stopPlayback();
    onClose();
  };

  const handlePlayPreview = async (params: {
    signatureId: string;
    label: string;
    mode: 'original' | 'trimmed';
    startSec?: number;
    endSec?: number;
  }) => {
    if (!report) return;
    const key =
      params.mode === 'trimmed'
        ? `${params.signatureId}:trimmed:${params.startSec?.toFixed(1)}-${params.endSec?.toFixed(1)}`
        : `${params.signatureId}:orig`;

    if (activeAudioKey === key && audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause();
        setIsPlaying(false);
      } else {
        try {
          await audioRef.current.play();
          setIsPlaying(true);
        } catch {
          setIsPlaying(false);
        }
      }
      return;
    }

    const qs = new URLSearchParams({
      signatureId: params.signatureId,
      exp: report.previewExp,
      sig: report.previewSig,
    });
    if (
      params.mode === 'trimmed' &&
      typeof params.startSec === 'number' &&
      typeof params.endSec === 'number'
    ) {
      qs.set('start', String(params.startSec));
      qs.set('end', String(params.endSec));
    }

    const url = `/api/signatures/audit/${encodeURIComponent(
      report.sessionId
    )}/preview?${qs.toString()}`;

    const el = audioRef.current;
    if (!el) return;
    el.pause();
    el.src = url;
    el.currentTime = 0;
    setActiveAudioKey(key);
    setActiveAudioLabel(
      params.mode === 'trimmed'
        ? `Trimmed Preview: ${params.label}`
        : `Original Saved Clip: ${params.label}`
    );
    try {
      await el.play();
      setIsPlaying(true);
    } catch {
      setIsPlaying(false);
    }
  };

  const handleRunAudit = async () => {
    setErrorMsg(null);
    stopPlayback();

    if (scopedSignatures.length === 0) {
      setErrorMsg('No saved ad signatures available in this scope to audit.');
      return;
    }

    // Release any previous audit session before starting a new one
    if (activeSessionIdRef.current) {
      const oldSid = activeSessionIdRef.current;
      activeSessionIdRef.current = null;
      void fetch(`/api/signatures/audit/${encodeURIComponent(oldSid)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }

    let token = getCachedAccessToken();
    if (!token) {
      try {
        const res = await googleSignIn();
        token = res?.accessToken || null;
      } catch (authErr: unknown) {
        setErrorMsg(
          authErr instanceof Error
            ? authErr.message
            : 'Google Drive sign-in is required to audit saved audio clips.'
        );
        return;
      }
    }
    if (!token) {
      setErrorMsg(
        'Google Drive access is required so Gemini can listen to your saved signature clips.'
      );
      return;
    }

    setIsAuditing(true);
    try {
      const resp = await fetch('/api/signatures/audit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          showFilter: scope === 'filtered' ? activeShowFilter : 'all',
          aiModelMode,
          signatures: scopedSignatures.map((s) => ({
            signatureId: s.signatureId,
            showName: s.showName,
            label: s.label,
            category: s.category,
            durationSec: s.durationSec,
            fingerprintHash: s.fingerprintHash,
            headFingerprint: s.headFingerprint,
            tailFingerprint: s.tailFingerprint,
            fullFingerprint: s.fullFingerprint,
            hitCount: s.hitCount || 0,
            sourceType: s.sourceType,
            driveSignatureFileLink: s.driveSignatureFileLink,
          })),
        }),
      });

      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(
          data.error || 'Gemini signature audit failed. Please try again.'
        );
      }

      const nextReport = data as SignatureAuditReport;
      activeSessionIdRef.current = nextReport.sessionId;
      setReport(nextReport);

      // Initialize default selections
      const dupSelection: Record<string, boolean> = {};
      const dupRemoveSet = new Set<string>();
      for (const g of nextReport.duplicateGroups) {
        dupSelection[g.groupId] = true;
        for (const rid of g.removeSignatureIds) {
          dupRemoveSet.add(rid);
        }
      }
      setSelectedDupGroupIds(dupSelection);

      const trimSelection: Record<string, boolean> = {};
      const initialOverrides: Record<string, TrimRangeOverride> = {};
      const warnSelection: Record<string, boolean> = {};

      for (const ins of nextReport.inspections) {
        if (dupRemoveSet.has(ins.signatureId)) continue;
        if (ins.boundaryStatus === 'needs-trim' && ins.hasAudio) {
          trimSelection[ins.signatureId] = true;
          initialOverrides[ins.signatureId] = {
            startSec: ins.recommendedTrimStartSec,
            endSec: ins.recommendedTrimEndSec,
          };
        } else if (ins.boundaryStatus === 'not-an-ad') {
          warnSelection[ins.signatureId] = true;
        } else if (
          ins.boundaryStatus === 'incomplete-start' ||
          ins.boundaryStatus === 'incomplete-end' ||
          ins.boundaryStatus === 'incomplete-both'
        ) {
          warnSelection[ins.signatureId] = false;
        }
      }

      setSelectedTrimIds(trimSelection);
      setTrimOverrides(initialOverrides);
      setSelectedWarningDeleteIds(warnSelection);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to run Gemini signature audit.'
      );
    } finally {
      setIsAuditing(false);
    }
  };

  // Partition inspections cleanly so each signature appears in its primary section
  const { duplicateRemoveSet, trimCandidates, warningItems, crispItems } =
    useMemo(() => {
      const dupSet = new Set<string>();
      const trims: SignatureAuditInspection[] = [];
      const warns: SignatureAuditInspection[] = [];
      const crisps: SignatureAuditInspection[] = [];

      if (!report) {
        return {
          duplicateRemoveSet: dupSet,
          trimCandidates: trims,
          warningItems: warns,
          crispItems: crisps,
        };
      }

      for (const g of report.duplicateGroups) {
        for (const rid of g.removeSignatureIds) {
          dupSet.add(rid);
        }
      }

      for (const ins of report.inspections) {
        if (dupSet.has(ins.signatureId)) continue;
        if (ins.boundaryStatus === 'needs-trim' && ins.hasAudio) {
          trims.push(ins);
        } else if (
          ins.boundaryStatus === 'incomplete-start' ||
          ins.boundaryStatus === 'incomplete-end' ||
          ins.boundaryStatus === 'incomplete-both' ||
          ins.boundaryStatus === 'not-an-ad'
        ) {
          warns.push(ins);
        } else {
          crisps.push(ins);
        }
      }

      return {
        duplicateRemoveSet: dupSet,
        trimCandidates: trims,
        warningItems: warns,
        crispItems: crisps,
      };
    }, [report]);

  const nudgeTrim = (
    ins: SignatureAuditInspection,
    edge: 'start' | 'end',
    delta: number
  ) => {
    setTrimOverrides((prev) => {
      const cur = prev[ins.signatureId] || {
        startSec: ins.recommendedTrimStartSec,
        endSec: ins.recommendedTrimEndSec,
      };
      let nextStart = cur.startSec;
      let nextEnd = cur.endSec;
      if (edge === 'start') {
        nextStart = Number(
          Math.max(0, Math.min(nextEnd - 1.5, cur.startSec + delta)).toFixed(2)
        );
      } else {
        nextEnd = Number(
          Math.min(
            ins.durationSec,
            Math.max(nextStart + 1.5, cur.endSec + delta)
          ).toFixed(2)
        );
      }
      return {
        ...prev,
        [ins.signatureId]: { startSec: nextStart, endSec: nextEnd },
      };
    });
  };

  const resetTrim = (ins: SignatureAuditInspection) => {
    setTrimOverrides((prev) => ({
      ...prev,
      [ins.signatureId]: {
        startSec: ins.recommendedTrimStartSec,
        endSec: ins.recommendedTrimEndSec,
      },
    }));
  };

  const selectedCounts = useMemo(() => {
    if (!report) {
      return { dupRemoves: 0, trims: 0, warnRemoves: 0, total: 0 };
    }
    let dupRemoves = 0;
    for (const g of report.duplicateGroups) {
      if (selectedDupGroupIds[g.groupId]) {
        dupRemoves += g.removeSignatureIds.length;
      }
    }
    const trims = trimCandidates.filter(
      (i) => selectedTrimIds[i.signatureId]
    ).length;
    const warnRemoves = warningItems.filter(
      (i) => selectedWarningDeleteIds[i.signatureId]
    ).length;
    return {
      dupRemoves,
      trims,
      warnRemoves,
      total: dupRemoves + trims + warnRemoves,
    };
  }, [
    report,
    selectedDupGroupIds,
    trimCandidates,
    selectedTrimIds,
    warningItems,
    selectedWarningDeleteIds,
  ]);

  const trashSignatureInDrive = async (
    token: string,
    sig: AdSignature | SignatureAuditInspection
  ): Promise<void> => {
    await fetch('/api/signatures/delete-from-drive', {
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
    }).catch(() => {});
  };

  const handleApplySelected = async () => {
    if (!report || selectedCounts.total === 0) return;
    setErrorMsg(null);
    stopPlayback();

    let token = getCachedAccessToken();
    if (!token) {
      try {
        const res = await googleSignIn();
        token = res?.accessToken || null;
      } catch (authErr: unknown) {
        setErrorMsg(
          authErr instanceof Error
            ? authErr.message
            : 'Google Drive sign-in is required to apply signature cleanups.'
        );
        return;
      }
    }
    if (!token) {
      setErrorMsg(
        'Google Drive access token is required to sync trimmed & deduplicated signatures.'
      );
      return;
    }

    setIsApplying(true);
    let removedDupCount = 0;
    let trimmedCount = 0;
    let removedWarnCount = 0;
    const failures: string[] = [];

    try {
      // 1. Deduplicate selected duplicate groups
      for (const group of report.duplicateGroups) {
        if (!selectedDupGroupIds[group.groupId]) continue;
        setApplyProgressText(
          `Merging duplicate group "${group.groupTitle}"...`
        );

        const keepSig = sigById.get(group.keepSignatureId);
        if (keepSig && group.combinedHitCount > (keepSig.hitCount || 0)) {
          try {
            await updateAdSignatureMetadataInFirestore(keepSig.signatureId, {
              hitCount: group.combinedHitCount,
            });
          } catch (e) {
            failures.push(
              `Could not merge hit count for "${keepSig.label}": ${
                e instanceof Error ? e.message : String(e)
              }`
            );
          }
        }

        for (const remId of group.removeSignatureIds) {
          const remSig = sigById.get(remId) || inspectionById.get(remId);
          try {
            await deleteAdSignatureFromFirestore(remId);
            await deleteSignatureClipBlob(remId);
            if (remSig) {
              await trashSignatureInDrive(token, remSig);
            }
            removedDupCount++;
          } catch (e) {
            failures.push(
              `Failed to remove duplicate "${remSig?.label || remId}": ${
                e instanceof Error ? e.message : String(e)
              }`
            );
          }
        }
      }

      // 2. Apply selected crisp boundary trims
      for (const ins of trimCandidates) {
        if (!selectedTrimIds[ins.signatureId]) continue;
        const range = trimOverrides[ins.signatureId] || {
          startSec: ins.recommendedTrimStartSec,
          endSec: ins.recommendedTrimEndSec,
        };
        const origSig = sigById.get(ins.signatureId);
        setApplyProgressText(
          `Trimming & re-fingerprinting "${ins.label}" (${(
            range.endSec - range.startSec
          ).toFixed(1)}s)...`
        );

        try {
          const trimRes = await fetch(
            `/api/signatures/audit/${encodeURIComponent(
              report.sessionId
            )}/apply-trim`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                signatureId: ins.signatureId,
                trimStartSec: range.startSec,
                trimEndSec: range.endSec,
                label: ins.suggestedCleanLabel || ins.label,
                showName: ins.showName,
                category: ins.category,
                rootFolderName:
                  rootFolderName.trim() || 'PodCut Studio Library',
              }),
            }
          );

          const trimData = await trimRes.json();
          if (!trimRes.ok || !trimData.newSignature) {
            throw new Error(trimData.error || 'Trim request failed.');
          }

          const newSig = trimData.newSignature as {
            signatureId: string;
            showName: string;
            label: string;
            category: AdSignature['category'];
            durationSec: number;
            fingerprintHash: string;
            headFingerprint: string;
            tailFingerprint: string;
            fullFingerprint: string;
            sourceType: 'stage3-auto' | 'manual-ui';
            driveSignatureFileLink?: string;
          };

          const saved = await saveAdSignatureToFirestore({
            showName: newSig.showName,
            ...(origSig?.networkName ? { networkName: origSig.networkName } : {}),
            label: newSig.label,
            category: newSig.category,
            durationSec: newSig.durationSec,
            fingerprintHash: newSig.fingerprintHash,
            headFingerprint: newSig.headFingerprint,
            tailFingerprint: newSig.tailFingerprint,
            fullFingerprint: newSig.fullFingerprint,
            sourceType: newSig.sourceType,
            driveSignatureFileLink: newSig.driveSignatureFileLink,
          });

          // Preserve hitCount on the freshly trimmed replacement signature
          if (
            origSig &&
            origSig.hitCount > 0 &&
            saved.signatureId !== ins.signatureId
          ) {
            await updateAdSignatureMetadataInFirestore(saved.signatureId, {
              hitCount: origSig.hitCount,
            }).catch(() => {});
          }

          if (trimData.trimmedWavBase64) {
            const wavBlob = base64ToWavBlob(trimData.trimmedWavBase64);
            await saveSignatureClipBlob(saved.signatureId, wavBlob);
          }

          // Remove old untrimmed doc from Firestore & IndexedDB cache (Drive files were already trashed server-side)
          if (saved.signatureId !== ins.signatureId) {
            await deleteAdSignatureFromFirestore(ins.signatureId);
            await deleteSignatureClipBlob(ins.signatureId);
          }

          trimmedCount++;
        } catch (e) {
          failures.push(
            `Failed to trim "${ins.label}": ${
              e instanceof Error ? e.message : String(e)
            }`
          );
        }
      }

      // 3. Remove selected incomplete / non-ad warnings
      for (const ins of warningItems) {
        if (!selectedWarningDeleteIds[ins.signatureId]) continue;
        setApplyProgressText(`Removing flagged signature "${ins.label}"...`);
        try {
          await deleteAdSignatureFromFirestore(ins.signatureId);
          await deleteSignatureClipBlob(ins.signatureId);
          await trashSignatureInDrive(token, ins);
          removedWarnCount++;
        } catch (e) {
          failures.push(
            `Failed to remove "${ins.label}": ${
              e instanceof Error ? e.message : String(e)
            }`
          );
        }
      }

      if (failures.length > 0 && removedDupCount + trimmedCount + removedWarnCount === 0) {
        setErrorMsg(failures.join(' '));
        return;
      }

      const parts: string[] = [];
      if (removedDupCount > 0) {
        parts.push(`removed ${removedDupCount} duplicate signature(s)`);
      }
      if (trimmedCount > 0) {
        parts.push(`re-trimmed ${trimmedCount} signature(s) with crisp edges`);
      }
      if (removedWarnCount > 0) {
        parts.push(`removed ${removedWarnCount} incomplete/non-ad signature(s)`);
      }
      const warnSuffix =
        failures.length > 0 ? ` (${failures.length} item(s) had warnings)` : '';

      onCompleted(
        `Gemini Signature Audit complete: ${parts.join(', ')}${warnSuffix}.`
      );
      onClose();
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Unexpected error applying signature audit changes.'
      );
    } finally {
      setIsApplying(false);
      setApplyProgressText('');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sig-audit-modal-title"
    >
      <audio
        ref={audioRef}
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
        className="hidden"
      />

      <div className="mx-auto my-2 sm:my-6 max-w-3xl w-full rounded-xl bg-[#2e1450] border border-purple-400/50 shadow-2xl shadow-[#0e031c]/85 overflow-x-hidden">
        {/* MODAL HEADER */}
        <div className="p-4 sm:p-6 border-b border-[#532b88] flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="text-xs font-mono text-amber-400 flex items-center gap-2">
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>Gemini Signature Verification &amp; Deduplication</span>
            </div>
            <h3
              id="sig-audit-modal-title"
              className="font-display text-xl font-bold text-purple-50 leading-snug"
            >
              Audit Saved Ad Signatures
            </h3>
            <p className="text-xs text-purple-200/80 leading-relaxed">
              Gemini listens to your saved signature clips in Google Drive to
              catch duplicates missing beginnings or endings, trim host bleed
              for crisp cuts, and prevent signature library bloat.
            </p>
          </div>
          <button
            onClick={handleCloseModal}
            disabled={isApplying}
            aria-label="Close Signature Audit"
            className="min-h-[44px] min-w-[44px] rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* MODAL BODY */}
        <div className="p-4 sm:p-6 space-y-5">
          {errorMsg && (
            <div className="p-3.5 rounded-lg bg-red-950/70 border border-red-700 text-xs text-red-100 flex items-start justify-between gap-3">
              <span>{errorMsg}</span>
              <button
                onClick={() => setErrorMsg(null)}
                className="font-mono underline shrink-0 min-h-[44px] px-2"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* STEP 1: PRE-AUDIT LAUNCH SCREEN */}
          {!report && !isAuditing && (
            <div className="space-y-4">
              <div className="p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3">
                <div className="text-xs font-mono font-semibold text-amber-300">
                  Choose Audit Scope
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {activeShowFilter && activeShowFilter !== 'all' && (
                    <button
                      type="button"
                      onClick={() => setScope('filtered')}
                      className={`min-h-[52px] p-3.5 rounded-lg border text-left transition-colors ${
                        scope === 'filtered'
                          ? 'bg-amber-500/15 border-amber-400 text-purple-50'
                          : 'bg-[#230e40] border-[#532b88] text-purple-200/80 hover:border-purple-400/60'
                      }`}
                    >
                      <div className="text-xs font-semibold">
                        Current Show: {activeShowFilter}
                      </div>
                      <div className="text-[11px] font-mono text-amber-300 mt-0.5">
                        {
                          signatures.filter(
                            (s) => s.showName === activeShowFilter
                          ).length
                        }{' '}
                        signature(s)
                      </div>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setScope('all')}
                    className={`min-h-[52px] p-3.5 rounded-lg border text-left transition-colors ${
                      scope === 'all'
                        ? 'bg-amber-500/15 border-amber-400 text-purple-50'
                        : 'bg-[#230e40] border-[#532b88] text-purple-200/80 hover:border-purple-400/60'
                    }`}
                  >
                    <div className="text-xs font-semibold">
                      All Saved Signatures
                    </div>
                    <div className="text-[11px] font-mono text-amber-300 mt-0.5">
                      {Math.min(30, signatures.length)} of {signatures.length}{' '}
                      signature(s)
                    </div>
                  </button>
                </div>

                {onAiModelModeChange && (
                  <div className="pt-2 border-t border-[#3b1b66]">
                    <AiModelModeToggle
                      mode={aiModelMode}
                      onChange={onAiModelModeChange}
                      compact
                    />
                  </div>
                )}

                <ul className="text-xs text-purple-200/80 space-y-1.5 pt-2 border-t border-[#3b1b66]">
                  <li className="flex items-start gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    <span>
                      Checks exact start &amp; end boundaries of every saved ad
                      clip so no host conversation or dead air lingers.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <CopyX className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <span>
                      Compares signatures ear-to-ear to remove duplicates that
                      are missing their beginning or ending, always keeping the
                      fullest capture.
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <Volume2 className="w-4 h-4 text-purple-300 shrink-0 mt-0.5" />
                    <span>
                      Nothing is deleted or trimmed until you review, audition
                      previews, and tap Apply.
                    </span>
                  </li>
                </ul>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={handleCloseModal}
                  className="min-h-[44px] px-4 py-2.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-200"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleRunAudit}
                  className="min-h-[44px] px-5 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-2 transition-colors"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>
                    Start Gemini Audit ({Math.min(30, scopedSignatures.length)}{' '}
                    Signature{scopedSignatures.length === 1 ? '' : 's'})
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: AUDITING PROGRESS STATE */}
          {isAuditing && (
            <div className="p-8 rounded-xl bg-[#17072b] border border-amber-500/40 text-center space-y-3">
              <Loader2 className="w-9 h-9 text-amber-400 animate-spin mx-auto" />
              <div className="font-display text-base font-bold text-purple-50">
                Gemini is inspecting your saved ad clips...
              </div>
              <p className="text-xs text-purple-200/80 max-w-md mx-auto leading-relaxed">
                Downloading saved audio clips from Google Drive, verifying exact
                start and end boundaries, and comparing duplicates ear-to-ear.
                This usually takes 10–30 seconds.
              </p>
            </div>
          )}

          {/* STEP 3: AUDIT REPORT & REVIEW */}
          {report && !isAuditing && (
            <div className="space-y-5">
              {/* ACTIVE AUDIO BAR */}
              {activeAudioKey && (
                <div className="p-3.5 rounded-xl bg-[#17072b] border border-amber-500/60 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Volume2 className="w-4 h-4 text-amber-400 shrink-0" />
                    <span className="text-xs font-mono text-amber-200 truncate">
                      {activeAudioLabel}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        if (!audioRef.current) return;
                        if (isPlaying) {
                          audioRef.current.pause();
                        } else {
                          void audioRef.current.play();
                        }
                      }}
                      className="min-h-[44px] px-3.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5"
                    >
                      {isPlaying ? (
                        <>
                          <Pause className="w-3.5 h-3.5 fill-current" />
                          <span>Pause</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Play</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={stopPlayback}
                      className="min-h-[44px] px-3.5 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-purple-100 text-xs font-semibold flex items-center gap-1.5"
                    >
                      <Square className="w-3 h-3 fill-current" />
                      <span>Stop</span>
                    </button>
                  </div>
                </div>
              )}

              {/* SUMMARY KPI CARDS */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3.5 rounded-xl bg-[#17072b] border border-[#532b88]">
                  <div className="text-[11px] font-mono text-purple-200/75">
                    Audited
                  </div>
                  <div className="font-display text-xl font-bold text-purple-50 mt-0.5 tabular-nums">
                    {report.summary.totalChecked}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#17072b] border border-amber-500/40">
                  <div className="text-[11px] font-mono text-amber-300">
                    Duplicates Found
                  </div>
                  <div className="font-display text-xl font-bold text-amber-400 mt-0.5 tabular-nums">
                    {report.summary.duplicatesToRemoveCount}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#17072b] border border-orange-500/40">
                  <div className="text-[11px] font-mono text-orange-300">
                    Trims Ready
                  </div>
                  <div className="font-display text-xl font-bold text-orange-300 mt-0.5 tabular-nums">
                    {trimCandidates.length}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#17072b] border border-emerald-500/40">
                  <div className="text-[11px] font-mono text-emerald-300">
                    Verified Crisp
                  </div>
                  <div className="font-display text-xl font-bold text-emerald-400 mt-0.5 tabular-nums">
                    {report.summary.crispCount}
                  </div>
                </div>
              </div>

              {/* ALL CLEAN MESSAGE */}
              {report.duplicateGroups.length === 0 &&
                trimCandidates.length === 0 &&
                warningItems.length === 0 && (
                  <div className="p-5 rounded-xl bg-emerald-950/40 border border-emerald-500/40 flex items-start gap-3">
                    <CheckCircle2 className="w-6 h-6 text-emerald-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <div className="font-display text-base font-bold text-emerald-200">
                        Your Signature Library Looks Crisp &amp; Deduplicated
                      </div>
                      <p className="text-xs text-emerald-100/80 leading-relaxed">
                        Gemini found no duplicate signatures (including partial
                        cuts missing beginnings or endings) and no host
                        conversation bleed needing trims across all{' '}
                        {report.summary.totalChecked} checked signatures.
                      </p>
                    </div>
                  </div>
                )}

              {/* SECTION 1: DUPLICATE GROUPS */}
              {report.duplicateGroups.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-display font-bold text-amber-300">
                    <CopyX className="w-4 h-4 shrink-0" />
                    <span>
                      Duplicate Groups ({report.duplicateGroups.length}) — Keep
                      Complete, Remove Partial Bloat
                    </span>
                  </div>

                  {report.duplicateGroups.map((group) => {
                    const keepIns = inspectionById.get(group.keepSignatureId);
                    const isChecked = Boolean(
                      selectedDupGroupIds[group.groupId]
                    );
                    return (
                      <div
                        key={group.groupId}
                        className={`p-4 rounded-xl bg-[#17072b] border space-y-3 ${
                          isChecked
                            ? 'border-amber-400/70'
                            : 'border-[#532b88]'
                        }`}
                      >
                        <label className="flex items-start gap-3 cursor-pointer min-h-[44px]">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) =>
                              setSelectedDupGroupIds((prev) => ({
                                ...prev,
                                [group.groupId]: e.target.checked,
                              }))
                            }
                            className="mt-1 w-5 h-5 accent-amber-500 shrink-0"
                          />
                          <div className="space-y-1 flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-display text-sm font-bold text-purple-50">
                                {group.groupTitle}
                              </span>
                              {group.audioVerified && (
                                <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-mono text-emerald-300">
                                  Ear-Verified by Gemini
                                </span>
                              )}
                              <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] text-[11px] font-mono text-amber-300">
                                Merged Hits: {group.combinedHitCount}
                              </span>
                            </div>
                            <p className="text-xs text-purple-200/85 leading-relaxed">
                              {group.reason}
                            </p>
                          </div>
                        </label>

                        {/* KEEP WINNER CARD */}
                        {keepIns && (
                          <div className="p-3 rounded-lg bg-emerald-950/35 border border-emerald-600/50 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="px-2 py-0.5 rounded bg-emerald-500 text-[#140526] text-[11px] font-mono font-bold">
                                  KEEP (MOST COMPLETE)
                                </span>
                                <span className="text-xs font-bold text-purple-50">
                                  {keepIns.label}
                                </span>
                                <span className="text-[11px] font-mono text-emerald-300">
                                  {keepIns.durationSec.toFixed(1)}s ·{' '}
                                  {keepIns.showName}
                                </span>
                              </div>
                              {keepIns.hasAudio && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handlePlayPreview({
                                      signatureId: keepIns.signatureId,
                                      label: keepIns.label,
                                      mode: 'original',
                                    })
                                  }
                                  className="min-h-[44px] px-3 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/50 text-emerald-200 text-xs font-semibold flex items-center gap-1.5"
                                >
                                  <Volume2 className="w-3.5 h-3.5" />
                                  <span>Listen</span>
                                </button>
                              )}
                            </div>
                            {(keepIns.transcriptStart ||
                              keepIns.transcriptEnd) && (
                              <div className="text-[11px] font-mono text-purple-200/80 space-y-0.5">
                                {keepIns.transcriptStart && (
                                  <div>
                                    Starts: &ldquo;{keepIns.transcriptStart}
                                    &rdquo;
                                  </div>
                                )}
                                {keepIns.transcriptEnd && (
                                  <div>
                                    Ends: &ldquo;{keepIns.transcriptEnd}&rdquo;
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        {/* REMOVE DUPLICATES LIST */}
                        <div className="space-y-2">
                          {group.removeSignatureIds.map((rid) => {
                            const remIns = inspectionById.get(rid);
                            if (!remIns) return null;
                            return (
                              <div
                                key={rid}
                                className="p-3 rounded-lg bg-red-950/35 border border-red-700/50 space-y-2"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="px-2 py-0.5 rounded bg-red-500/25 border border-red-400/50 text-[11px] font-mono font-bold text-red-200">
                                      REMOVE DUPLICATE
                                    </span>
                                    <span className="text-xs font-semibold text-purple-100">
                                      {remIns.label}
                                    </span>
                                    <span className="text-[11px] font-mono text-red-200/90">
                                      {remIns.durationSec.toFixed(1)}s ·{' '}
                                      {remIns.showName}
                                    </span>
                                    {remIns.hasMissingBeginning && (
                                      <span className="px-2 py-0.5 rounded bg-orange-500/25 border border-orange-400/50 text-[11px] font-mono text-orange-200">
                                        Missing Beginning
                                      </span>
                                    )}
                                    {remIns.hasMissingEnding && (
                                      <span className="px-2 py-0.5 rounded bg-orange-500/25 border border-orange-400/50 text-[11px] font-mono text-orange-200">
                                        Missing Ending
                                      </span>
                                    )}
                                  </div>
                                  {remIns.hasAudio && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handlePlayPreview({
                                          signatureId: remIns.signatureId,
                                          label: remIns.label,
                                          mode: 'original',
                                        })
                                      }
                                      className="min-h-[44px] px-3 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-100 text-xs font-semibold flex items-center gap-1.5"
                                    >
                                      <Volume2 className="w-3.5 h-3.5" />
                                      <span>Listen</span>
                                    </button>
                                  )}
                                </div>
                                {(remIns.transcriptStart ||
                                  remIns.transcriptEnd) && (
                                  <div className="text-[11px] font-mono text-purple-200/75 space-y-0.5">
                                    {remIns.transcriptStart && (
                                      <div>
                                        Starts: &ldquo;{remIns.transcriptStart}
                                        &rdquo;
                                      </div>
                                    )}
                                    {remIns.transcriptEnd && (
                                      <div>
                                        Ends: &ldquo;{remIns.transcriptEnd}
                                        &rdquo;
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* SECTION 2: CRISP BOUNDARY TRIMS */}
              {trimCandidates.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-display font-bold text-orange-300">
                    <Scissors className="w-4 h-4 shrink-0" />
                    <span>
                      Crisp Boundary Trims ({trimCandidates.length}) — Remove
                      Bleed &amp; Re-Fingerprint
                    </span>
                  </div>

                  {trimCandidates.map((ins) => {
                    const isChecked = Boolean(selectedTrimIds[ins.signatureId]);
                    const range = trimOverrides[ins.signatureId] || {
                      startSec: ins.recommendedTrimStartSec,
                      endSec: ins.recommendedTrimEndSec,
                    };
                    const newDur = Math.max(
                      0.5,
                      range.endSec - range.startSec
                    );
                    return (
                      <div
                        key={ins.signatureId}
                        className={`p-4 rounded-xl bg-[#17072b] border space-y-3 ${
                          isChecked
                            ? 'border-orange-400/70'
                            : 'border-[#532b88]'
                        }`}
                      >
                        <label className="flex items-start gap-3 cursor-pointer min-h-[44px]">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) =>
                              setSelectedTrimIds((prev) => ({
                                ...prev,
                                [ins.signatureId]: e.target.checked,
                              }))
                            }
                            className="mt-1 w-5 h-5 accent-amber-500 shrink-0"
                          />
                          <div className="space-y-1 flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-display text-sm font-bold text-purple-50">
                                {ins.label}
                              </span>
                              <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] text-[11px] font-mono text-amber-300">
                                {ins.showName}
                              </span>
                              <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-[11px] font-mono text-amber-300 tabular-nums">
                                {ins.durationSec.toFixed(1)}s →{' '}
                                {newDur.toFixed(1)}s
                              </span>
                            </div>
                            <p className="text-xs text-purple-200/85 leading-relaxed">
                              {ins.boundaryNotes}
                            </p>
                          </div>
                        </label>

                        {/* NUDGE TRIM CONTROLS */}
                        <div className="p-3 rounded-lg bg-[#230e40] border border-[#532b88] space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-purple-100 tabular-nums">
                            <span>
                              Trim Window:{' '}
                              <strong className="text-amber-300">
                                {range.startSec.toFixed(1)}s –{' '}
                                {range.endSec.toFixed(1)}s
                              </strong>{' '}
                              (of {ins.durationSec.toFixed(1)}s)
                            </span>
                            <button
                              type="button"
                              onClick={() => resetTrim(ins)}
                              className="min-h-[44px] px-2.5 rounded bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-[11px] text-purple-200 flex items-center gap-1"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span>Reset</span>
                            </button>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => nudgeTrim(ins, 'start', -0.5)}
                              className="min-h-[44px] px-3 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100"
                            >
                              Start -0.5s
                            </button>
                            <button
                              type="button"
                              onClick={() => nudgeTrim(ins, 'start', 0.5)}
                              className="min-h-[44px] px-3 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100"
                            >
                              Start +0.5s
                            </button>
                            <button
                              type="button"
                              onClick={() => nudgeTrim(ins, 'end', -0.5)}
                              className="min-h-[44px] px-3 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100"
                            >
                              End -0.5s
                            </button>
                            <button
                              type="button"
                              onClick={() => nudgeTrim(ins, 'end', 0.5)}
                              className="min-h-[44px] px-3 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100"
                            >
                              End +0.5s
                            </button>
                          </div>

                          <div className="flex flex-wrap items-center gap-2.5 pt-1">
                            <button
                              type="button"
                              onClick={() =>
                                handlePlayPreview({
                                  signatureId: ins.signatureId,
                                  label: ins.label,
                                  mode: 'original',
                                })
                              }
                              className="min-h-[44px] px-3.5 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                            >
                              <Volume2 className="w-3.5 h-3.5 text-purple-300" />
                              <span>Play Original</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handlePlayPreview({
                                  signatureId: ins.signatureId,
                                  label: ins.label,
                                  mode: 'trimmed',
                                  startSec: range.startSec,
                                  endSec: range.endSec,
                                })
                              }
                              className="min-h-[44px] px-3.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-xs font-bold text-amber-200 flex items-center gap-1.5"
                            >
                              <Play className="w-3.5 h-3.5 fill-current" />
                              <span>Play Trimmed Preview</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* SECTION 3: INCOMPLETE EDGES / NON-AD WARNINGS */}
              {warningItems.length > 0 && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 text-sm font-display font-bold text-red-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>
                      Incomplete Edge &amp; Non-Ad Warnings (
                      {warningItems.length})
                    </span>
                  </div>
                  <p className="text-xs text-purple-200/75">
                    Incomplete signatures cannot be expanded from a clipped WAV
                    alone. Check any item below to remove it so Stage 2 can
                    capture the full ad cleanly on the next episode.
                  </p>

                  {warningItems.map((ins) => {
                    const badge = statusBadgeInfo(ins.boundaryStatus);
                    const isChecked = Boolean(
                      selectedWarningDeleteIds[ins.signatureId]
                    );
                    return (
                      <div
                        key={ins.signatureId}
                        className={`p-4 rounded-xl bg-[#17072b] border space-y-2.5 ${
                          isChecked ? 'border-red-400/70' : 'border-[#532b88]'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <label className="flex items-start gap-3 cursor-pointer flex-1 min-w-[200px] min-h-[44px]">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={(e) =>
                                setSelectedWarningDeleteIds((prev) => ({
                                  ...prev,
                                  [ins.signatureId]: e.target.checked,
                                }))
                              }
                              className="mt-1 w-5 h-5 accent-red-500 shrink-0"
                            />
                            <div className="space-y-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`px-2 py-0.5 rounded border text-[11px] font-mono font-semibold ${badge.className}`}
                                >
                                  {badge.label}
                                </span>
                                <span className="font-display text-sm font-bold text-purple-50">
                                  {ins.label}
                                </span>
                                <span className="text-[11px] font-mono text-purple-200/75">
                                  {ins.durationSec.toFixed(1)}s · {ins.showName}
                                </span>
                              </div>
                              <p className="text-xs text-purple-200/85 leading-relaxed">
                                {ins.boundaryNotes}
                              </p>
                              {(ins.transcriptStart || ins.transcriptEnd) && (
                                <div className="text-[11px] font-mono text-purple-200/70 space-y-0.5">
                                  {ins.transcriptStart && (
                                    <div>
                                      Starts: &ldquo;{ins.transcriptStart}&rdquo;
                                    </div>
                                  )}
                                  {ins.transcriptEnd && (
                                    <div>
                                      Ends: &ldquo;{ins.transcriptEnd}&rdquo;
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </label>

                          {ins.hasAudio && (
                            <button
                              type="button"
                              onClick={() =>
                                handlePlayPreview({
                                  signatureId: ins.signatureId,
                                  label: ins.label,
                                  mode: 'original',
                                })
                              }
                              className="min-h-[44px] px-3.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100 flex items-center gap-1.5 shrink-0"
                            >
                              <Volume2 className="w-3.5 h-3.5 text-amber-400" />
                              <span>Listen</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* SECTION 4: VERIFIED CRISP SIGNATURES (COLLAPSIBLE) */}
              {crispItems.length > 0 && (
                <div className="rounded-xl bg-[#17072b] border border-[#532b88] overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowCrispList((v) => !v)}
                    className="w-full min-h-[48px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-[#230e40] transition-colors"
                  >
                    <div className="flex items-center gap-2 text-xs font-mono font-semibold text-emerald-300">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>
                        Verified Crisp &amp; Healthy Signatures (
                        {crispItems.length})
                      </span>
                    </div>
                    {showCrispList ? (
                      <ChevronUp className="w-4 h-4 text-purple-200 shrink-0" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-purple-200 shrink-0" />
                    )}
                  </button>

                  {showCrispList && (
                    <div className="px-4 pb-4 space-y-2 border-t border-[#3b1b66] pt-3">
                      {crispItems.map((ins) => {
                        const badge = statusBadgeInfo(ins.boundaryStatus);
                        return (
                          <div
                            key={ins.signatureId}
                            className="p-3 rounded-lg bg-[#230e40]/80 border border-[#532b88] flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="space-y-0.5 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`px-2 py-0.5 rounded border text-[10px] font-mono ${badge.className}`}
                                >
                                  {badge.label}
                                </span>
                                <span className="font-semibold text-purple-50">
                                  {ins.label}
                                </span>
                                <span className="font-mono text-[11px] text-purple-200/75">
                                  {ins.durationSec.toFixed(1)}s · {ins.showName}
                                </span>
                              </div>
                              <div className="text-[11px] text-purple-200/75">
                                {ins.boundaryNotes}
                              </div>
                            </div>
                            {ins.hasAudio && (
                              <button
                                type="button"
                                onClick={() =>
                                  handlePlayPreview({
                                    signatureId: ins.signatureId,
                                    label: ins.label,
                                    mode: 'original',
                                  })
                                }
                                className="min-h-[44px] px-3 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100 flex items-center gap-1.5 shrink-0"
                              >
                                <Volume2 className="w-3.5 h-3.5 text-amber-400" />
                                <span>Listen</span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* ACTION FOOTER */}
              <div className="pt-4 border-t border-[#532b88] space-y-3">
                {isApplying && applyProgressText && (
                  <div className="p-3 rounded-lg bg-amber-500/15 border border-amber-400/50 text-xs font-mono text-amber-200 flex items-center gap-2.5">
                    <Loader2 className="w-4 h-4 animate-spin shrink-0 text-amber-400" />
                    <span>{applyProgressText}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs font-mono text-purple-200/80">
                    {selectedCounts.total === 0 ? (
                      <span>No cleanup actions selected.</span>
                    ) : (
                      <span>
                        Selected: {selectedCounts.dupRemoves} duplicate
                        removal(s), {selectedCounts.trims} crisp trim(s),{' '}
                        {selectedCounts.warnRemoves} warning removal(s)
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleRunAudit}
                      disabled={isApplying}
                      className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100"
                    >
                      Re-Run Audit
                    </button>
                    <button
                      type="button"
                      onClick={handleCloseModal}
                      disabled={isApplying}
                      className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] text-xs font-semibold text-purple-100"
                    >
                      Close
                    </button>
                    {selectedCounts.total > 0 && (
                      <button
                        type="button"
                        onClick={handleApplySelected}
                        disabled={isApplying}
                        className="min-h-[44px] px-5 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-xs font-bold text-[#140526] flex items-center gap-2 transition-colors"
                      >
                        {isApplying ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin" />
                            <span>Applying Cleanups...</span>
                          </>
                        ) : (
                          <>
                            <Trash2 className="w-4 h-4" />
                            <span>
                              Apply Selected ({selectedCounts.total})
                            </span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
