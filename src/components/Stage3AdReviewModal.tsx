import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  CheckCircle2,
  Fingerprint,
  Layers,
  Loader2,
  Magnet,
  Play,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import {
  BookendCueMode,
  CATEGORY_META,
  FinalAdReviewItem,
  PodcastPipelineJob,
  SegmentCategory,
} from '../types/podcast';
import { formatTimecode } from '../utils/audioEngine';
import {
  getCachedAccessToken,
  getFirebaseIdToken,
  googleSignIn,
} from '../utils/googleAuth';

interface Stage3AdReviewModalProps {
  job: PodcastPipelineJob | null;
  onClose: () => void;
  onCompleted: (message: string) => void;
  onScrapped: (message: string) => void;
}

const CATEGORIES: SegmentCategory[] = [
  'pre-roll-ad',
  'mid-roll-ad',
  'post-roll-ad',
  'intro-music',
  'outro-music',
];

const FINE_NUDGE_DELTAS = [-3, -1, -0.25, 0.25, 1, 3];

export const Stage3AdReviewModal: React.FC<Stage3AdReviewModalProps> = ({
  job,
  onClose,
  onCompleted,
  onScrapped,
}) => {
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isScrapping, setIsScrapping] = useState<boolean>(false);
  const [confirmScrap, setConfirmScrap] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [showNameInput, setShowNameInput] = useState<string>('');
  const [episodeTitleInput, setEpisodeTitleInput] = useState<string>('');
  const [totalDurationSec, setTotalDurationSec] = useState<number>(0);
  const [previewAuth, setPreviewAuth] = useState<{
    exp: string;
    sig: string;
  } | null>(null);
  const [items, setItems] = useState<FinalAdReviewItem[]>([]);
  const [checkedTightMap, setCheckedTightMap] = useState<
    Record<string, boolean>
  >({});

  // Audio preview state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);
  const [loadingAudioKey, setLoadingAudioKey] = useState<string | null>(null);

  // Card refs for jumping between tight edges
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const tightJumpIdxRef = useRef<number>(0);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    setPlayingKey(null);
    setLoadingAudioKey(null);
  }, []);

  useEffect(() => {
    return () => {
      stopAudio();
    };
  }, [stopAudio]);

  useEffect(() => {
    if (!job) return;
    let cancelled = false;
    stopAudio();
    setIsLoading(true);
    setErrorMsg(null);
    setConfirmScrap(false);
    setCheckedTightMap({});
    tightJumpIdxRef.current = 0;
    setShowNameInput(job.showName || '');
    setEpisodeTitleInput(job.episodeTitle || '');

    (async () => {
      try {
        const res = await fetch(
          `/api/pipeline/jobs/${encodeURIComponent(job.jobId)}/ad-review`
        );
        const data = await res.json();
        if (!res.ok) {
          throw new Error(
            data.error || 'Could not load flagged ads for review.'
          );
        }
        if (cancelled) return;
        const loadedItems: FinalAdReviewItem[] = Array.isArray(data.items)
          ? data.items.map((it: FinalAdReviewItem) => ({
              ...it,
              originalStartSec: it.originalStartSec ?? it.startSec,
              originalEndSec: it.originalEndSec ?? it.endSec,
              selectedForCut:
                typeof it.selectedForCut === 'boolean'
                  ? it.selectedForCut
                  : true,
              saveAsSignature:
                typeof it.saveAsSignature === 'boolean'
                  ? it.saveAsSignature
                  : it.source === 'ai',
              learnBookendCues: false,
              bookendCueMode: 'entry_and_exit',
              bookendCueWindowSec: 3.0,
              manuallyNudged: false,
            }))
          : [];
        setItems(loadedItems);
        setTotalDurationSec(
          Number(data.totalDurationSec) || job.originalDurationSec || 0
        );
        if (data.previewExp && data.previewSig) {
          setPreviewAuth({
            exp: String(data.previewExp),
            sig: String(data.previewSig),
          });
        }
        if (data.job?.showName) setShowNameInput(String(data.job.showName));
        if (data.job?.episodeTitle) {
          setEpisodeTitleInput(String(data.job.episodeTitle));
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setErrorMsg(
            err instanceof Error
              ? err.message
              : 'Failed to load flagged ad clips.'
          );
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [job, stopAudio]);

  const buildPreviewUrl = useCallback(
    (
      startSec: number,
      endSec: number,
      fallbackUrl: string,
      cutAt?: number
    ) => {
      if (!job || !previewAuth) return fallbackUrl;
      const clampedStart = Math.max(0, Number(startSec.toFixed(2)));
      const clampedEnd = Math.max(
        clampedStart + 0.5,
        Number(endSec.toFixed(2))
      );
      const cutAtParam =
        typeof cutAt === 'number' && Number.isFinite(cutAt)
          ? `&cutAt=${encodeURIComponent(String(Number(cutAt.toFixed(2))))}`
          : '';
      return `/api/pipeline/jobs/${encodeURIComponent(
        job.jobId
      )}/master-preview?start=${encodeURIComponent(
        String(clampedStart)
      )}&end=${encodeURIComponent(
        String(clampedEnd)
      )}${cutAtParam}&exp=${encodeURIComponent(
        previewAuth.exp
      )}&sig=${encodeURIComponent(previewAuth.sig)}&v=${Date.now()}`;
    },
    [job, previewAuth]
  );

  const buildJoinPreviewUrl = useCallback(
    (startSec: number, endSec: number) => {
      if (!job || !previewAuth) return null;
      const clampedStart = Math.max(0, Number(startSec.toFixed(2)));
      const clampedEnd = Math.max(clampedStart, Number(endSec.toFixed(2)));
      return `/api/pipeline/jobs/${encodeURIComponent(
        job.jobId
      )}/join-preview?start=${encodeURIComponent(
        String(clampedStart)
      )}&end=${encodeURIComponent(String(clampedEnd))}&exp=${encodeURIComponent(
        previewAuth.exp
      )}&sig=${encodeURIComponent(previewAuth.sig)}&v=${Date.now()}`;
    },
    [job, previewAuth]
  );

  const playUrlWithState = useCallback(
    (key: string, url: string) => {
      if (playingKey === key || loadingAudioKey === key) {
        stopAudio();
        return;
      }
      stopAudio();
      setErrorMsg(null);
      setLoadingAudioKey(key);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.oncanplay = () => {
        setLoadingAudioKey((cur) => (cur === key ? null : cur));
      };
      audio.onplaying = () => {
        setLoadingAudioKey((cur) => (cur === key ? null : cur));
        setPlayingKey(key);
      };
      audio.onended = () => {
        setLoadingAudioKey((cur) => (cur === key ? null : cur));
        setPlayingKey((cur) => (cur === key ? null : cur));
      };
      audio.onerror = () => {
        setLoadingAudioKey((cur) => (cur === key ? null : cur));
        setPlayingKey((cur) => (cur === key ? null : cur));
        setErrorMsg('Audio preview failed to load. Please try again.');
      };
      void audio.play().catch(() => {
        setLoadingAudioKey(null);
        setPlayingKey(null);
      });
    },
    [loadingAudioKey, playingKey, stopAudio]
  );

  const playClipRange = useCallback(
    (
      key: string,
      startSec: number,
      endSec: number,
      fallbackUrl: string,
      cutAt?: number
    ) => {
      const url = buildPreviewUrl(startSec, endSec, fallbackUrl, cutAt);
      playUrlWithState(key, url);
    },
    [buildPreviewUrl, playUrlWithState]
  );

  const playResultingJoin = useCallback(
    (key: string, startSec: number, endSec: number) => {
      const url = buildJoinPreviewUrl(startSec, endSec);
      if (!url) {
        setErrorMsg('Join preview token unavailable for this session.');
        return;
      }
      playUrlWithState(key, url);
    },
    [buildJoinPreviewUrl, playUrlWithState]
  );

  const nudgeBound = (
    itemId: string,
    edge: 'start' | 'end',
    deltaSec: number
  ) => {
    stopAudio();
    setItems((prev) =>
      prev.map((it) => {
        if (it.itemId !== itemId) return it;
        const maxDur = totalDurationSec > 0 ? totalDurationSec : it.endSec + 60;
        let nextStart = it.startSec;
        let nextEnd = it.endSec;
        if (edge === 'start') {
          nextStart = Math.max(
            0,
            Math.min(it.endSec - 0.5, Number((it.startSec + deltaSec).toFixed(2)))
          );
        } else {
          nextEnd = Math.min(
            maxDur,
            Math.max(it.startSec + 0.5, Number((it.endSec + deltaSec).toFixed(2)))
          );
        }
        return {
          ...it,
          startSec: nextStart,
          endSec: nextEnd,
          durationSec: Number(Math.max(0.5, nextEnd - nextStart).toFixed(1)),
          manuallyNudged: true,
        };
      })
    );
  };

  const snapBoundToPause = (itemId: string, edge: 'start' | 'end') => {
    stopAudio();
    setItems((prev) =>
      prev.map((it) => {
        if (it.itemId !== itemId) return it;
        const pauses =
          edge === 'start'
            ? it.nearbyStartPauses || []
            : it.nearbyEndPauses || [];
        if (pauses.length === 0) return it;

        const currentVal = edge === 'start' ? it.startSec : it.endSec;
        const validPauses = pauses.filter((p) =>
          edge === 'start' ? p < it.endSec - 0.5 : p > it.startSec + 0.5
        );
        if (validPauses.length === 0) return it;

        // Sort pauses by proximity; if already sitting on the closest pause, cycle to the next nearest one
        const byProximity = [...validPauses].sort(
          (a, b) => Math.abs(a - currentVal) - Math.abs(b - currentVal)
        );
        const chosen =
          Math.abs(byProximity[0] - currentVal) <= 0.05 &&
          byProximity.length > 1
            ? byProximity[1]
            : byProximity[0];

        const nextStart =
          edge === 'start' ? Number(chosen.toFixed(2)) : it.startSec;
        const nextEnd =
          edge === 'end' ? Number(chosen.toFixed(2)) : it.endSec;

        return {
          ...it,
          startSec: nextStart,
          endSec: nextEnd,
          durationSec: Number(Math.max(0.5, nextEnd - nextStart).toFixed(1)),
          manuallyNudged: true,
        };
      })
    );
  };

  const resetItemBounds = (itemId: string) => {
    stopAudio();
    setItems((prev) =>
      prev.map((it) => {
        if (it.itemId !== itemId) return it;
        const origStart = it.originalStartSec ?? it.startSec;
        const origEnd = it.originalEndSec ?? it.endSec;
        return {
          ...it,
          startSec: origStart,
          endSec: origEnd,
          durationSec: Number(Math.max(0.5, origEnd - origStart).toFixed(1)),
          manuallyNudged: false,
        };
      })
    );
  };

  const handleFinishAndCut = async () => {
    if (!job) return;
    stopAudio();
    setIsSubmitting(true);
    setErrorMsg(null);

    try {
      // Synchronous cached token check so popup sign-in preserves mobile user gesture
      let accessToken = getCachedAccessToken();
      if (!accessToken) {
        const authRes = await googleSignIn();
        accessToken = authRes?.accessToken || null;
      }
      if (!accessToken) {
        setErrorMsg(
          'Google Drive sign-in was closed before completing. Tap the save button again to connect Google Drive and export your clean episode.'
        );
        return;
      }
      const firebaseIdToken = await getFirebaseIdToken();

      const res = await fetch(
        `/api/pipeline/jobs/${encodeURIComponent(job.jobId)}/finish`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          },
          body: JSON.stringify({
            showName: showNameInput.trim() || undefined,
            episodeTitle: episodeTitleInput.trim() || undefined,
            firebaseIdToken: firebaseIdToken || undefined,
            items: items.map((it) => ({
              itemId: it.itemId,
              cut: Boolean(it.selectedForCut),
              saveAsSignature:
                Boolean(it.selectedForCut) && Boolean(it.saveAsSignature),
              learnBookendCues:
                Boolean(it.selectedForCut) && Boolean(it.learnBookendCues),
              bookendCueMode: it.bookendCueMode || 'entry_and_exit',
              bookendCueWindowSec: Number(it.bookendCueWindowSec) || 3.0,
              label: it.label,
              category: it.category,
              startSec: it.startSec,
              endSec: it.endSec,
              manuallyNudged: Boolean(it.manuallyNudged),
            })),
          }),
        }
      );

      const data = await res.json();
      if (!res.ok) {
        throw new Error(
          data.error || 'Failed to remove ads and upload clean episode.'
        );
      }

      const cutCount = Number(data.cutCount) || 0;
      const learned = Number(data.newlyLearned) || 0;
      onCompleted(
        `Saved clean episode "${
          episodeTitleInput.trim() || job.episodeTitle
        }" (${cutCount} ad${cutCount === 1 ? '' : 's'} removed${
          learned > 0
            ? `, ${learned} new ad signature${learned === 1 ? '' : 's'} learned`
            : ''
        }).`
      );
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to finalize clean episode.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleScrapJob = async () => {
    if (!job) return;
    stopAudio();
    setIsScrapping(true);
    setErrorMsg(null);
    try {
      const firebaseIdToken = await getFirebaseIdToken();
      const res = await fetch(
        `/api/pipeline/jobs/${encodeURIComponent(job.jobId)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'scrap',
            firebaseIdToken: firebaseIdToken || undefined,
          }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to scrap job.');
      }
      onScrapped(`Scrapped review session for "${job.episodeTitle}".`);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to scrap job.'
      );
    } finally {
      setIsScrapping(false);
    }
  };

  const tightItemsNeedingReview = useMemo(() => {
    return items.filter(
      (it) =>
        it.selectedForCut &&
        (it.startEdgeQuality === 'tight-review' ||
          it.endEdgeQuality === 'tight-review') &&
        !checkedTightMap[it.itemId] &&
        !it.manuallyNudged
    );
  }, [items, checkedTightMap]);

  const jumpToNextTightEdge = () => {
    if (tightItemsNeedingReview.length === 0) return;
    const idx = tightJumpIdxRef.current % tightItemsNeedingReview.length;
    const target = tightItemsNeedingReview[idx];
    tightJumpIdxRef.current = idx + 1;
    const el = cardRefs.current[target.itemId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const summary = useMemo(() => {
    const cutItems = items.filter((it) => it.selectedForCut);
    const totalCutSec = cutItems.reduce(
      (acc, it) => acc + Math.max(0, it.endSec - it.startSec),
      0
    );
    const saveSigCount = cutItems.reduce((acc, it) => {
      let c = it.source === 'ai' && it.saveAsSignature ? 1 : 0;
      if (it.learnBookendCues) {
        c += (it.bookendCueMode || 'entry_and_exit') === 'entry_and_exit' ? 2 : 1;
      }
      return acc + c;
    }, 0);
    const stage1Count = items.filter((it) => it.source === 'signature').length;
    const stage2Count = items.filter((it) => it.source === 'ai').length;
    return {
      cutCount: cutItems.length,
      totalCutSec,
      saveSigCount,
      stage1Count,
      stage2Count,
    };
  }, [items]);

  if (!job) return null;

  return (
    <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
      <div className="mx-auto my-2 sm:my-6 max-w-4xl w-full rounded-xl bg-[#2e1450] border border-[#6b35b3] p-4 sm:p-6 space-y-5 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#532b88]">
          <div className="space-y-1 min-w-0">
            <div className="text-xs font-mono text-amber-400 flex items-center gap-2">
              <Scissors className="w-4 h-4 shrink-0" />
              <span>Precision Ad Edge Review · Audition &amp; Cut</span>
            </div>
            <h2 className="font-display text-xl font-bold text-purple-50 break-words">
              {episodeTitleInput || job.episodeTitle}
            </h2>
            <div className="text-xs font-mono text-purple-200/80 flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
              <span>Length {formatTimecode(totalDurationSec, false)}</span>
              <span>·</span>
              <span>Stage 1 Signatures: {summary.stage1Count}</span>
              <span>·</span>
              <span>Stage 2 AI Spots: {summary.stage2Count}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              stopAudio();
              onClose();
            }}
            disabled={isSubmitting || isScrapping}
            className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0"
            aria-label="Close Flagged Ads Review"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Editable Show Name & Episode Title */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 rounded-xl bg-[#17072b] border border-[#532b88]">
          <div className="space-y-1">
            <label className="block text-xs font-mono text-purple-200/80">
              Show Name (Drive Folder &amp; Ad Signatures)
            </label>
            <input
              type="text"
              value={showNameInput}
              onChange={(e) => setShowNameInput(e.target.value)}
              placeholder="General Podcasts"
              className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#6b35b3] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-xs font-mono text-purple-200/80">
              Episode Title (Output Filename)
            </label>
            <input
              type="text"
              value={episodeTitleInput}
              onChange={(e) => setEpisodeTitleInput(e.target.value)}
              placeholder="Episode Title"
              className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#6b35b3] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
            />
          </div>
        </div>

        {/* Tight Edges Review Strip */}
        {!isLoading && tightItemsNeedingReview.length > 0 && (
          <div className="p-3.5 rounded-xl bg-amber-950/50 border border-amber-500/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5 text-sm">
                <p className="font-display font-bold text-amber-200">
                  {tightItemsNeedingReview.length} tight transition
                  {tightItemsNeedingReview.length === 1 ? '' : 's'} flagged for
                  edge review
                </p>
                <p className="text-xs text-purple-100/85">
                  These seams touch host speech or a spoken segue closely. Tap
                  &ldquo;Hear Resulting Join&rdquo; to confirm no dialogue is
                  clipped before cutting.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={jumpToNextTightEdge}
              className="min-h-[44px] px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center justify-center gap-1.5 shrink-0"
            >
              <ArrowDown className="w-4 h-4" />
              <span>Jump to Next Tight Edge</span>
            </button>
          </div>
        )}

        {/* Error Banner */}
        {errorMsg && (
          <div className="p-3.5 rounded-lg bg-red-950/70 border border-red-700 text-xs text-red-100 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="underline font-mono shrink-0 min-h-[36px] px-2"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Flagged Ads List */}
        {isLoading ? (
          <div className="py-12 text-center space-y-3">
            <Loader2 className="w-8 h-8 animate-spin text-amber-400 mx-auto" />
            <p className="text-sm text-purple-200">
              Loading flagged ad clips and acoustic edge measurements...
            </p>
          </div>
        ) : items.length === 0 ? (
          <div className="p-6 rounded-xl bg-[#17072b] border border-[#532b88] text-center space-y-2">
            <p className="text-sm font-semibold text-purple-100">
              No flagged ads pending for this episode.
            </p>
            <p className="text-xs text-purple-200/75">
              You can confirm to upload the episode as-is or close this window.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {items.map((item, idx) => {
              const catMeta =
                CATEGORY_META[item.category] || CATEGORY_META['mid-roll-ad'];
              const isCut = Boolean(item.selectedForCut);
              const isTrimmed =
                Boolean(item.manuallyNudged) ||
                Math.abs(
                  item.startSec - (item.originalStartSec ?? item.startSec)
                ) >= 0.05 ||
                Math.abs(item.endSec - (item.originalEndSec ?? item.endSec)) >=
                  0.05;

              const hasTightStart = item.startEdgeQuality === 'tight-review';
              const hasTightEnd = item.endEdgeQuality === 'tight-review';
              const showTightWarning =
                isCut &&
                (hasTightStart || hasTightEnd) &&
                !checkedTightMap[item.itemId] &&
                !item.manuallyNudged;

              const fullKey = `${item.itemId}:full`;
              const startEdgeKey = `${item.itemId}:start`;
              const endEdgeKey = `${item.itemId}:end`;
              const joinKey = `${item.itemId}:join`;

              const hasStartPauses =
                Array.isArray(item.nearbyStartPauses) &&
                item.nearbyStartPauses.length > 0;
              const hasEndPauses =
                Array.isArray(item.nearbyEndPauses) &&
                item.nearbyEndPauses.length > 0;

              return (
                <div
                  key={item.itemId}
                  ref={(el) => {
                    cardRefs.current[item.itemId] = el;
                  }}
                  className={`p-4 rounded-xl border transition-colors space-y-3.5 ${
                    !isCut
                      ? 'bg-[#17072b]/65 border-[#532b88] opacity-80'
                      : showTightWarning
                      ? 'bg-[#17072b] border-amber-400'
                      : 'bg-[#17072b] border-[#6b35b3]'
                  }`}
                >
                  {/* Top Row: Cut/Keep Toggle + Clean Unboxed Inline Metadata */}
                  <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <label className="inline-flex items-center gap-2.5 min-h-[44px] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={isCut}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setItems((prev) =>
                            prev.map((it) =>
                              it.itemId === item.itemId
                                ? { ...it, selectedForCut: checked }
                                : it
                            )
                          );
                        }}
                        className="w-5 h-5 accent-amber-500 rounded"
                      />
                      <span
                        className={`font-display font-bold text-base ${
                          isCut ? 'text-amber-300' : 'text-purple-200'
                        }`}
                      >
                        #{idx + 1} · {isCut ? 'Remove This Ad' : 'Keep Audio'}
                      </span>
                    </label>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-mono tabular-nums">
                      <span className={catMeta.textClass}>
                        {item.source === 'signature'
                          ? 'Stage 1 Signature'
                          : `Stage 2 AI (${Math.round(item.confidence * 100)}%)`}
                      </span>
                      <span className="text-purple-400">·</span>
                      <span className="text-purple-100 font-semibold">
                        {formatTimecode(item.startSec)} →{' '}
                        {formatTimecode(item.endSec)} (
                        {item.durationSec.toFixed(1)}s)
                      </span>
                    </div>
                  </div>

                  {/* Back-to-Back Multi-Spot Notice */}
                  {item.isBackToBackSpot && (
                    <div className="flex items-center gap-2 text-xs font-mono text-purple-200/90">
                      <Layers className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span>
                        Back-to-back spot · learns its own signature &amp;
                        renders gapless with adjacent ad
                      </span>
                    </div>
                  )}

                  {/* Explicit Labeled Tight-Edge Review Banner */}
                  {showTightWarning && (
                    <div className="p-3 rounded-lg bg-amber-950/60 border border-amber-500/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <div className="flex items-start gap-2 text-xs text-amber-100 min-w-0">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        <div className="space-y-0.5">
                          <div className="font-bold text-amber-300">
                            Tight Edge Review Needed (
                            {hasTightStart && hasTightEnd
                              ? 'Start & End Seams'
                              : hasTightStart
                              ? 'Start Seam'
                              : 'End Seam'}
                            )
                          </div>
                          {hasTightStart && item.startEdgeNote && (
                            <div>Start: {item.startEdgeNote}</div>
                          )}
                          {hasTightEnd && item.endEdgeNote && (
                            <div>End: {item.endEdgeNote}</div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setCheckedTightMap((prev) => ({
                            ...prev,
                            [item.itemId]: true,
                          }))
                        }
                        className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-amber-500/60 text-amber-200 text-xs font-semibold flex items-center justify-center gap-1.5 shrink-0"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Mark Checked</span>
                      </button>
                    </div>
                  )}

                  {/* Label + Category Row */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <input
                      type="text"
                      value={item.label}
                      onChange={(e) => {
                        const val = e.target.value;
                        setItems((prev) =>
                          prev.map((it) =>
                            it.itemId === item.itemId
                              ? { ...it, label: val }
                              : it
                          )
                        );
                      }}
                      aria-label={`Label for flagged ad ${idx + 1}`}
                      className="sm:col-span-2 min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#532b88] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
                    />
                    <select
                      value={item.category}
                      onChange={(e) => {
                        const val = e.target.value as SegmentCategory;
                        setItems((prev) =>
                          prev.map((it) =>
                            it.itemId === item.itemId
                              ? { ...it, category: val }
                              : it
                          )
                        );
                      }}
                      aria-label={`Category for flagged ad ${idx + 1}`}
                      className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#532b88] text-xs font-mono text-purple-100 focus:outline-none focus:border-amber-500"
                    >
                      {CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {CATEGORY_META[cat].shortLabel}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Reason & Flanking Seam Word Anchors */}
                  <div className="space-y-2 text-xs text-purple-200/85">
                    <p>{item.reason}</p>
                    {(item.beforeAdWords ||
                      item.firstAdWords ||
                      item.lastAdWords ||
                      item.afterAdWords) && (
                      <div className="p-2.5 rounded-lg bg-[#230e40]/75 border border-[#532b88] space-y-1.5 font-mono text-xs leading-relaxed">
                        {(item.beforeAdWords || item.firstAdWords) && (
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <span className="text-purple-300 font-semibold">
                              Opening seam:
                            </span>
                            {item.beforeAdWords && (
                              <span className="text-emerald-300">
                                Kept &ldquo;{item.beforeAdWords}&rdquo;
                              </span>
                            )}
                            {item.beforeAdWords && item.firstAdWords && (
                              <span className="text-purple-400">→</span>
                            )}
                            {item.firstAdWords && (
                              <span className="text-amber-300">
                                Cut starts &ldquo;{item.firstAdWords}&rdquo;
                              </span>
                            )}
                          </div>
                        )}
                        {(item.lastAdWords || item.afterAdWords) && (
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <span className="text-purple-300 font-semibold">
                              Closing seam:
                            </span>
                            {item.lastAdWords && (
                              <span className="text-amber-300">
                                Cut ends &ldquo;{item.lastAdWords}&rdquo;
                              </span>
                            )}
                            {item.lastAdWords && item.afterAdWords && (
                              <span className="text-purple-400">→</span>
                            )}
                            {item.afterAdWords && (
                              <span className="text-emerald-300">
                                Resumes &ldquo;{item.afterAdWords}&rdquo;
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 4 Audio Audition Buttons: Full Ad, Start Seam, End Seam, Resulting Join */}
                  <div className="space-y-1.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          playClipRange(
                            fullKey,
                            item.startSec,
                            item.endSec,
                            item.signedPreviewUrl
                          )
                        }
                        className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border transition-colors ${
                          playingKey === fullKey
                            ? 'bg-amber-500 text-[#140526] border-amber-400'
                            : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#6b35b3] text-purple-100'
                        }`}
                      >
                        {loadingAudioKey === fullKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : playingKey === fullKey ? (
                          <Square className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                        <span>
                          {playingKey === fullKey ? 'Stop Ad' : 'Play Full Ad'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          playClipRange(
                            startEdgeKey,
                            Math.max(0, item.startSec - 2.5),
                            Math.min(
                              totalDurationSec || item.endSec + 2.5,
                              item.startSec + 2.5
                            ),
                            item.signedPreviewUrl,
                            item.startSec
                          )
                        }
                        className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border transition-colors ${
                          playingKey === startEdgeKey
                            ? 'bg-emerald-500 text-[#140526] border-emerald-400'
                            : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#6b35b3] text-purple-100'
                        }`}
                      >
                        {loadingAudioKey === startEdgeKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {playingKey === startEdgeKey
                            ? 'Stop Start'
                            : 'Hear Start Seam'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          playClipRange(
                            endEdgeKey,
                            Math.max(0, item.endSec - 2.5),
                            Math.min(
                              totalDurationSec || item.endSec + 2.5,
                              item.endSec + 2.5
                            ),
                            item.signedPreviewUrl,
                            item.endSec
                          )
                        }
                        className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border transition-colors ${
                          playingKey === endEdgeKey
                            ? 'bg-emerald-500 text-[#140526] border-emerald-400'
                            : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#6b35b3] text-purple-100'
                        }`}
                      >
                        {loadingAudioKey === endEdgeKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {playingKey === endEdgeKey
                            ? 'Stop End'
                            : 'Hear End Seam'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          playResultingJoin(joinKey, item.startSec, item.endSec)
                        }
                        className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors ${
                          playingKey === joinKey
                            ? 'bg-amber-400 text-[#140526] border-amber-300'
                            : 'bg-amber-500/20 hover:bg-amber-500/30 border-amber-500/60 text-amber-200'
                        }`}
                      >
                        {loadingAudioKey === joinKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : playingKey === joinKey ? (
                          <Square className="w-3.5 h-3.5 fill-current" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {loadingAudioKey === joinKey
                            ? 'Rendering Join...'
                            : playingKey === joinKey
                            ? 'Stop Join'
                            : 'Hear Resulting Join'}
                        </span>
                      </button>
                    </div>
                    <p className="text-[11px] font-mono text-purple-300/80">
                      Start &amp; End Seam chime softly at the exact cut point ·
                      Hear Resulting Join plays the exact final splice.
                    </p>
                  </div>

                  {/* Fine-Grain Trim Nudge Controls + Snap to Pause */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg bg-[#230e40]/80 border border-[#532b88]">
                    {/* Start Boundary Controls */}
                    <div className="space-y-2">
                      <div className="text-xs font-mono text-purple-200/85 flex items-center justify-between gap-2">
                        <span>
                          Start Boundary
                          {hasTightStart ? ' · Tight' : ' · Clean Pause'}
                        </span>
                        <strong className="text-amber-300 tabular-nums">
                          {formatTimecode(item.startSec)}
                        </strong>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono text-purple-300/85">
                        <span>← Earlier (cut missed ad)</span>
                        <span>Later (keep speech) →</span>
                      </div>
                      <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                        {FINE_NUDGE_DELTAS.map((delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() =>
                              nudgeBound(item.itemId, 'start', delta)
                            }
                            className="min-h-[44px] rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] font-mono text-xs font-semibold text-purple-100 tabular-nums"
                          >
                            {delta > 0 ? `+${delta}s` : `${delta}s`}
                          </button>
                        ))}
                      </div>
                      {hasStartPauses && (
                        <button
                          type="button"
                          onClick={() => snapBoundToPause(item.itemId, 'start')}
                          className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100 flex items-center justify-center gap-1.5"
                        >
                          <Magnet className="w-3.5 h-3.5 text-amber-400" />
                          <span>Snap Start to Nearest Pause</span>
                        </button>
                      )}
                    </div>

                    {/* End Boundary Controls */}
                    <div className="space-y-2">
                      <div className="text-xs font-mono text-purple-200/85 flex items-center justify-between gap-2">
                        <span>
                          End Boundary
                          {hasTightEnd ? ' · Tight' : ' · Clean Pause'}
                        </span>
                        <strong className="text-emerald-300 tabular-nums">
                          {formatTimecode(item.endSec)}
                        </strong>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono text-purple-300/85">
                        <span>← Earlier (keep speech)</span>
                        <span>Later (cut missed ad) →</span>
                      </div>
                      <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                        {FINE_NUDGE_DELTAS.map((delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() =>
                              nudgeBound(item.itemId, 'end', delta)
                            }
                            className="min-h-[44px] rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] font-mono text-xs font-semibold text-purple-100 tabular-nums"
                          >
                            {delta > 0 ? `+${delta}s` : `${delta}s`}
                          </button>
                        ))}
                      </div>
                      {hasEndPauses && (
                        <button
                          type="button"
                          onClick={() => snapBoundToPause(item.itemId, 'end')}
                          className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-purple-100 flex items-center justify-center gap-1.5"
                        >
                          <Magnet className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Snap End to Nearest Pause</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Save as Ad Signature + Reset Trim Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    {item.source === 'ai' ? (
                      <label
                        className={`inline-flex items-center gap-2 min-h-[44px] text-xs select-none ${
                          !isCut
                            ? 'text-purple-300/60 cursor-not-allowed'
                            : 'text-purple-100 cursor-pointer'
                        }`}
                      >
                        <input
                          type="checkbox"
                          disabled={!isCut}
                          checked={Boolean(item.saveAsSignature) && isCut}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setItems((prev) =>
                              prev.map((it) =>
                                it.itemId === item.itemId
                                  ? { ...it, saveAsSignature: checked }
                                  : it
                              )
                            );
                          }}
                          className="w-5 h-5 accent-emerald-500 rounded"
                        />
                        <Fingerprint className="w-4 h-4 text-emerald-400 shrink-0" />
                        <span>
                          Learn Ad Signature (catch automatically in Stage 1 on
                          future episodes)
                        </span>
                      </label>
                    ) : (
                      <div className="text-xs font-mono text-emerald-300 flex items-center gap-1.5 min-h-[36px]">
                        <Fingerprint className="w-4 h-4 shrink-0" />
                        <span>
                          Matched saved Stage 1 Ad Signature (0 AI tokens)
                        </span>
                      </div>
                    )}

                    {isTrimmed && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-mono text-amber-300">
                          Custom trim locked · rendered at exact timestamps
                        </span>
                        <button
                          type="button"
                          onClick={() => resetItemBounds(item.itemId)}
                          className="min-h-[44px] px-3 py-2 rounded-lg text-xs font-mono bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center gap-1.5"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Reset Trim</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Bookend Audio Cues (Runs FIRST in Stage 1 to cut entire break between entry & exit tones) */}
                  <div className="p-3 rounded-lg bg-[#230e40]/85 border border-[#532b88] space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        className={`inline-flex items-center gap-2 min-h-[38px] text-xs select-none ${
                          !isCut
                            ? 'text-purple-300/60 cursor-not-allowed'
                            : 'text-amber-200 cursor-pointer font-semibold'
                        }`}
                      >
                        <input
                          type="checkbox"
                          disabled={!isCut}
                          checked={Boolean(item.learnBookendCues) && isCut}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setItems((prev) =>
                              prev.map((it) =>
                                it.itemId === item.itemId
                                  ? { ...it, learnBookendCues: checked }
                                  : it
                              )
                            );
                          }}
                          className="w-4 h-4 accent-amber-500 rounded"
                        />
                        <Sparkles className="w-4 h-4 text-amber-400 shrink-0" />
                        <span>
                          Learn Entry &amp; Exit Bookend Cues from this
                          break&apos;s start/end tones (runs FIRST in Stage 1 to
                          cut the entire break between cues with 0 AI tokens)
                        </span>
                      </label>
                    </div>

                    {Boolean(item.learnBookendCues) && isCut && (
                      <div className="pt-1 space-y-2.5 border-t border-[#532b88]/80">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div className="space-y-1">
                            <label className="block text-[11px] font-mono text-purple-200/80">
                              Bookend Cue Mode
                            </label>
                            <select
                              value={item.bookendCueMode || 'entry_and_exit'}
                              onChange={(e) => {
                                const val = e.target.value as BookendCueMode;
                                setItems((prev) =>
                                  prev.map((it) =>
                                    it.itemId === item.itemId
                                      ? { ...it, bookendCueMode: val }
                                      : it
                                  )
                                );
                              }}
                              className="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#17072b] border border-[#6b35b3] text-xs font-mono text-purple-100"
                            >
                              <option value="entry_and_exit">
                                Both Entry + Exit Tones (Start &amp; End of
                                Break)
                              </option>
                              <option value="shared_both">
                                Shared Tone (Same Chime Plays on Both Ends)
                              </option>
                              <option value="entry_only">
                                Entry Tone Only (Start of Break)
                              </option>
                              <option value="exit_only">
                                Exit Tone Only (End of Break)
                              </option>
                            </select>
                          </div>

                          <div className="space-y-1">
                            <label className="block text-[11px] font-mono text-purple-200/80">
                              Tone Window Length
                            </label>
                            <select
                              value={String(item.bookendCueWindowSec || 3.0)}
                              onChange={(e) => {
                                const val = Number(e.target.value) || 3.0;
                                setItems((prev) =>
                                  prev.map((it) =>
                                    it.itemId === item.itemId
                                      ? { ...it, bookendCueWindowSec: val }
                                      : it
                                  )
                                );
                              }}
                              className="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#17072b] border border-[#6b35b3] text-xs font-mono text-purple-100"
                            >
                              <option value="2">First / Last 2.0s</option>
                              <option value="2.5">First / Last 2.5s</option>
                              <option value="3">
                                First / Last 3.0s (Recommended)
                              </option>
                              <option value="4">First / Last 4.0s</option>
                              <option value="5">First / Last 5.0s</option>
                            </select>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              const win =
                                Number(item.bookendCueWindowSec) || 3.0;
                              playClipRange(
                                `${item.itemId}:cue-entry`,
                                item.startSec,
                                Math.min(item.endSec, item.startSec + win),
                                item.signedPreviewUrl
                              );
                            }}
                            className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border ${
                              playingKey === `${item.itemId}:cue-entry`
                                ? 'bg-amber-500 text-[#140526] border-amber-400'
                                : 'bg-[#17072b] hover:bg-[#3b1b66] border-[#6b35b3] text-amber-200'
                            }`}
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                            <span>
                              {playingKey === `${item.itemId}:cue-entry`
                                ? 'Stop Entry Tone'
                                : `Hear Entry Tone (${formatTimecode(
                                    item.startSec
                                  )}–${formatTimecode(
                                    Math.min(
                                      item.endSec,
                                      item.startSec +
                                        (Number(item.bookendCueWindowSec) || 3.0)
                                    )
                                  )})`}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              const win =
                                Number(item.bookendCueWindowSec) || 3.0;
                              playClipRange(
                                `${item.itemId}:cue-exit`,
                                Math.max(item.startSec, item.endSec - win),
                                item.endSec,
                                item.signedPreviewUrl
                              );
                            }}
                            className={`min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 border ${
                              playingKey === `${item.itemId}:cue-exit`
                                ? 'bg-emerald-500 text-[#140526] border-emerald-400'
                                : 'bg-[#17072b] hover:bg-[#3b1b66] border-[#6b35b3] text-emerald-200'
                            }`}
                          >
                            <Volume2 className="w-3.5 h-3.5" />
                            <span>
                              {playingKey === `${item.itemId}:cue-exit`
                                ? 'Stop Exit Tone'
                                : `Hear Exit Tone (${formatTimecode(
                                    Math.max(
                                      item.startSec,
                                      item.endSec -
                                        (Number(item.bookendCueWindowSec) || 3.0)
                                    )
                                  )}–${formatTimecode(item.endSec)})`}
                            </span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Modal Footer */}
        <div className="pt-4 border-t border-[#532b88] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs font-mono text-purple-200/85 space-y-0.5 tabular-nums">
            <div>
              Selected to remove:{' '}
              <strong className="text-amber-300">
                {summary.cutCount} ad{summary.cutCount === 1 ? '' : 's'} (
                {formatTimecode(summary.totalCutSec, false)})
              </strong>
            </div>
            {summary.saveSigCount > 0 && (
              <div className="text-emerald-300">
                {summary.saveSigCount} new ad signature(s) will be learned for
                Stage 1
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            {!confirmScrap ? (
              <button
                type="button"
                onClick={() => setConfirmScrap(true)}
                disabled={isSubmitting || isScrapping}
                className="min-h-[44px] px-3.5 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 text-xs font-semibold flex items-center gap-1.5"
              >
                <Trash2 className="w-4 h-4" />
                <span>Scrap Job</span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleScrapJob}
                  disabled={isScrapping}
                  className="min-h-[44px] px-3.5 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold flex items-center gap-1.5"
                >
                  {isScrapping ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Trash2 className="w-4 h-4" />
                  )}
                  <span>Confirm Scrap</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmScrap(false)}
                  className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-200"
                >
                  Cancel
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={handleFinishAndCut}
              disabled={isLoading || isSubmitting || isScrapping}
              className="min-h-[48px] px-5 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-[#140526] text-sm font-bold flex items-center gap-2 transition-colors"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Removing Ads &amp; Uploading...</span>
                </>
              ) : (
                <>
                  <Scissors className="w-4 h-4" />
                  <span>
                    {summary.cutCount > 0
                      ? `Confirm & Remove ${summary.cutCount} Ad${
                          summary.cutCount === 1 ? '' : 's'
                        }`
                      : 'Keep Full Audio & Upload'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
