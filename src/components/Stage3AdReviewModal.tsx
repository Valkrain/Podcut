import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Fingerprint,
  Loader2,
  Play,
  RotateCcw,
  Scissors,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import {
  CATEGORY_META,
  FinalAdReviewItem,
  PodcastPipelineJob,
  SegmentCategory,
} from '../types/podcast';
import { formatTimecode } from '../utils/audioEngine';
import {
  getAccessToken,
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

  // Audio preview state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    setPlayingKey(null);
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
    (startSec: number, endSec: number, fallbackUrl: string) => {
      if (!job || !previewAuth) return fallbackUrl;
      const clampedStart = Math.max(0, Number(startSec.toFixed(2)));
      const clampedEnd = Math.max(
        clampedStart + 0.5,
        Number(endSec.toFixed(2))
      );
      return `/api/pipeline/jobs/${encodeURIComponent(
        job.jobId
      )}/master-preview?start=${encodeURIComponent(
        String(clampedStart)
      )}&end=${encodeURIComponent(String(clampedEnd))}&exp=${encodeURIComponent(
        previewAuth.exp
      )}&sig=${encodeURIComponent(previewAuth.sig)}`;
    },
    [job, previewAuth]
  );

  const playClipRange = useCallback(
    (
      key: string,
      startSec: number,
      endSec: number,
      fallbackUrl: string
    ) => {
      if (playingKey === key) {
        stopAudio();
        return;
      }
      stopAudio();
      const url = buildPreviewUrl(startSec, endSec, fallbackUrl);
      const audio = new Audio(url);
      audioRef.current = audio;
      setPlayingKey(key);
      audio.onended = () => {
        setPlayingKey((cur) => (cur === key ? null : cur));
      };
      audio.onerror = () => {
        setPlayingKey((cur) => (cur === key ? null : cur));
        setErrorMsg('Audio clip preview failed to load. Please try again.');
      };
      void audio.play().catch(() => {
        setPlayingKey(null);
      });
    },
    [buildPreviewUrl, playingKey, stopAudio]
  );

  const nudgeBound = (
    itemId: string,
    edge: 'start' | 'end',
    deltaSec: number
  ) => {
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
        };
      })
    );
  };

  const resetItemBounds = (itemId: string) => {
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
      let accessToken = await getAccessToken();
      if (!accessToken) {
        const authRes = await googleSignIn();
        accessToken = authRes?.accessToken || null;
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
              label: it.label,
              category: it.category,
              startSec: it.startSec,
              endSec: it.endSec,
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

  const summary = useMemo(() => {
    const cutItems = items.filter((it) => it.selectedForCut);
    const totalCutSec = cutItems.reduce(
      (acc, it) => acc + Math.max(0, it.endSec - it.startSec),
      0
    );
    const saveSigCount = cutItems.filter(
      (it) => it.source === 'ai' && it.saveAsSignature
    ).length;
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
              <span>Review &amp; Trim Flagged Ads · Learn &amp; Remove</span>
            </div>
            <h2 className="font-display text-xl font-bold text-purple-50 break-words">
              {episodeTitleInput || job.episodeTitle}
            </h2>
            <div className="text-xs font-mono text-purple-200/80 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                Episode Length: {formatTimecode(totalDurationSec, false)}
              </span>
              <span>·</span>
              <span>Stage 1 Saved Ads: {summary.stage1Count}</span>
              <span>·</span>
              <span>Stage 2 AI Ads: {summary.stage2Count}</span>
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
              className="underline font-mono shrink-0"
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
              Loading flagged ad clips and audio previews...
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
                Math.abs(item.startSec - (item.originalStartSec ?? item.startSec)) >=
                  0.05 ||
                Math.abs(item.endSec - (item.originalEndSec ?? item.endSec)) >=
                  0.05;
              const fullKey = `${item.itemId}:full`;
              const startEdgeKey = `${item.itemId}:start`;
              const endEdgeKey = `${item.itemId}:end`;

              return (
                <div
                  key={item.itemId}
                  className={`p-4 rounded-xl border transition-colors space-y-3.5 ${
                    isCut
                      ? 'bg-[#17072b] border-amber-500/60'
                      : 'bg-[#17072b]/65 border-[#532b88] opacity-85'
                  }`}
                >
                  {/* Top Row: Cut/Keep Toggle + Stage Badge */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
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
                        className={`font-display font-bold text-sm ${
                          isCut ? 'text-amber-300' : 'text-purple-200'
                        }`}
                      >
                        #{idx + 1} · {isCut ? 'Remove This Ad' : 'Keep Audio'}
                      </span>
                    </label>

                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                      <span
                        className={`px-2 py-1 rounded bg-[#230e40] border border-[#532b88] ${catMeta.textClass}`}
                      >
                        {item.source === 'signature'
                          ? 'Stage 1: Saved Ad Signature'
                          : `Stage 2: AI Detected (${Math.round(
                              item.confidence * 100
                            )}%)`}
                      </span>
                      <span className="px-2 py-1 rounded bg-[#230e40] border border-[#532b88] text-purple-100 tabular-nums">
                        {formatTimecode(item.startSec)} →{' '}
                        {formatTimecode(item.endSec)} (
                        {item.durationSec.toFixed(1)}s)
                      </span>
                    </div>
                  </div>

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

                  {/* Reason & Word Anchors */}
                  <div className="space-y-1.5 text-xs text-purple-200/80">
                    <p>{item.reason}</p>
                    {(item.firstAdWords || item.lastAdWords) && (
                      <div className="flex flex-wrap gap-2 font-mono text-[11px]">
                        {item.firstAdWords && (
                          <span className="px-2 py-1 rounded bg-[#230e40] border border-[#532b88] text-amber-200">
                            Starts: &ldquo;{item.firstAdWords}&rdquo;
                          </span>
                        )}
                        {item.lastAdWords && (
                          <span className="px-2 py-1 rounded bg-[#230e40] border border-[#532b88] text-emerald-200">
                            Ends: &ldquo;{item.lastAdWords}&rdquo;
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Playback Controls: Full + Start Edge + End Edge */}
                  <div className="flex flex-wrap items-center gap-2">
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
                      className={`min-h-[44px] px-3.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
                        playingKey === fullKey
                          ? 'bg-amber-500 text-[#140526] border-amber-400'
                          : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/40 text-amber-300'
                      }`}
                    >
                      {playingKey === fullKey ? (
                        <>
                          <Square className="w-3.5 h-3.5 fill-current" />
                          <span>Stop</span>
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Play Full Clip</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        playClipRange(
                          startEdgeKey,
                          Math.max(0, item.startSec - 2),
                          Math.min(
                            totalDurationSec || item.endSec + 2,
                            item.startSec + 4
                          ),
                          item.signedPreviewUrl
                        )
                      }
                      className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
                        playingKey === startEdgeKey
                          ? 'bg-emerald-500 text-[#140526] border-emerald-400'
                          : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#6b35b3] text-purple-100'
                      }`}
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      <span>
                        {playingKey === startEdgeKey
                          ? 'Stop Edge'
                          : 'Play Start Edge'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        playClipRange(
                          endEdgeKey,
                          Math.max(0, item.endSec - 4),
                          Math.min(
                            totalDurationSec || item.endSec + 2,
                            item.endSec + 2
                          ),
                          item.signedPreviewUrl
                        )
                      }
                      className={`min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
                        playingKey === endEdgeKey
                          ? 'bg-emerald-500 text-[#140526] border-emerald-400'
                          : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#6b35b3] text-purple-100'
                      }`}
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      <span>
                        {playingKey === endEdgeKey
                          ? 'Stop Edge'
                          : 'Play End Edge'}
                      </span>
                    </button>

                    {isTrimmed && (
                      <button
                        type="button"
                        onClick={() => resetItemBounds(item.itemId)}
                        className="min-h-[44px] px-3 py-2 rounded-lg text-xs font-mono bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center gap-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Reset Trim</span>
                      </button>
                    )}
                  </div>

                  {/* Trim Nudge Controls */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg bg-[#230e40]/80 border border-[#532b88]">
                    <div className="space-y-1.5">
                      <div className="text-xs font-mono text-purple-200/80 flex items-center justify-between">
                        <span>Start Boundary</span>
                        <strong className="text-amber-300 tabular-nums">
                          {formatTimecode(item.startSec)}
                        </strong>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {[-5, -1, 1, 5].map((delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() =>
                              nudgeBound(item.itemId, 'start', delta)
                            }
                            className="min-h-[44px] rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] font-mono text-xs font-semibold text-purple-100"
                          >
                            {delta > 0 ? `+${delta}s` : `${delta}s`}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="text-xs font-mono text-purple-200/80 flex items-center justify-between">
                        <span>End Boundary</span>
                        <strong className="text-emerald-300 tabular-nums">
                          {formatTimecode(item.endSec)}
                        </strong>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {[-5, -1, 1, 5].map((delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() =>
                              nudgeBound(item.itemId, 'end', delta)
                            }
                            className="min-h-[44px] rounded-lg bg-[#17072b] hover:bg-[#3b1b66] border border-[#6b35b3] font-mono text-xs font-semibold text-purple-100"
                          >
                            {delta > 0 ? `+${delta}s` : `${delta}s`}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Save as Ad Signature Row */}
                  <div className="pt-1">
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
                          Matched previously saved Stage 1 Ad Signature (0 AI
                          tokens)
                        </span>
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
          <div className="text-xs font-mono text-purple-200/80 space-y-0.5">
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
              className="min-h-[44px] px-5 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-[#140526] text-sm font-bold flex items-center gap-2 transition-colors"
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
