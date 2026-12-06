import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bookmark,
  Check,
  CheckCircle2,
  Loader2,
  Play,
  RefreshCw,
  Rss,
  Scissors,
  Search,
  X,
} from 'lucide-react';
import {
  InspectedRssFeedResult,
  RssFeedEpisodeCandidate,
  SavedSourceFeed,
} from '../types/podcast';
import { seedShowArtworkCache } from '../utils/showArtwork';
import { ShowArtworkThumb } from './ShowArtworkThumb';

interface RssEpisodePickerModalProps {
  isOpen: boolean;
  feedUrl: string;
  initialFeed: InspectedRssFeedResult | null;
  initialShowName: string;
  initialSaveOriginal: boolean;
  outputFolderName: string;
  isQueuing: boolean;
  savedFeed?: SavedSourceFeed | null;
  onSaveFeedBookmark?: (
    feed: InspectedRssFeedResult,
    customShowName: string
  ) => Promise<void>;
  onClose: () => void;
  onFallbackSingleUrl: () => void;
  onQueueEpisodes: (params: {
    episodes: RssFeedEpisodeCandidate[];
    showName: string;
    saveOriginalToDrive: boolean;
    inspectedFeed?: InspectedRssFeedResult | null;
  }) => Promise<void>;
}

const LATEST_PRESETS = [1, 3, 5, 10] as const;

function formatEpisodeDate(ep: RssFeedEpisodeCandidate): string {
  if (ep.publishedAtMs && Number.isFinite(ep.publishedAtMs)) {
    try {
      return new Date(ep.publishedAtMs).toLocaleDateString([], {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    } catch {
      // fallback below
    }
  }
  return ep.pubDate ? ep.pubDate.slice(0, 16) : '';
}

function formatByteSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return '';
}

export const RssEpisodePickerModal: React.FC<RssEpisodePickerModalProps> = ({
  isOpen,
  feedUrl,
  initialFeed,
  initialShowName,
  initialSaveOriginal,
  outputFolderName,
  isQueuing,
  savedFeed,
  onSaveFeedBookmark,
  onClose,
  onFallbackSingleUrl,
  onQueueEpisodes,
}) => {
  const [feed, setFeed] = useState<InspectedRssFeedResult | null>(initialFeed);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [hideProcessed, setHideProcessed] = useState<boolean>(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showNameInput, setShowNameInput] = useState<string>(initialShowName);
  const [saveOriginal, setSaveOriginal] = useState<boolean>(initialSaveOriginal);
  const [isSavingBookmark, setIsSavingBookmark] = useState<boolean>(false);
  const [bookmarkSavedFlash, setBookmarkSavedFlash] = useState<boolean>(false);

  const processedIdsSet = useMemo(
    () => new Set(savedFeed?.processedEpisodeIds || []),
    [savedFeed]
  );

  const orderedEpisodes = useMemo(() => {
    if (!feed?.episodes) return [];
    const list = [...feed.episodes];
    const datedCount = list.filter((e) => typeof e.publishedAtMs === 'number').length;
    if (datedCount >= 2) {
      list.sort((a, b) => (b.publishedAtMs || 0) - (a.publishedAtMs || 0));
    }
    return list;
  }, [feed]);

  const loadFeedFromServer = async (targetUrl: string) => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await fetch('/api/rss/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl }),
      });
      const data = await res.json();
      if (!res.ok || !data.feed) {
        throw new Error(
          data.error || 'Could not inspect episodes from that RSS feed.'
        );
      }
      const loaded = data.feed as InspectedRssFeedResult;
      setFeed(loaded);
      const resolvedShowName =
        initialShowName.trim() || savedFeed?.showName || loaded.showName || '';
      if (loaded.artworkUrl) {
        seedShowArtworkCache(
          resolvedShowName || loaded.showName,
          loaded.artworkUrl
        );
      }
      if (resolvedShowName) {
        setShowNameInput(resolvedShowName);
      }
      if (onSaveFeedBookmark) {
        void onSaveFeedBookmark(loaded, resolvedShowName || loaded.showName);
      }
      if (loaded.episodes.length > 0) {
        const sorted = [...loaded.episodes];
        if (sorted.filter((e) => typeof e.publishedAtMs === 'number').length >= 2) {
          sorted.sort((a, b) => (b.publishedAtMs || 0) - (a.publishedAtMs || 0));
        }
        const firstUnprocessed =
          sorted.find((e) => !processedIdsSet.has(e.id)) || sorted[0];
        setSelectedIds(new Set([firstUnprocessed.id]));
      } else {
        setSelectedIds(new Set());
      }
    } catch (err: unknown) {
      setLoadError(
        err instanceof Error ? err.message : 'Failed to inspect RSS feed.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setSearchQuery('');
    setHideProcessed(false);
    setBookmarkSavedFlash(false);
    setSaveOriginal(initialSaveOriginal);
    setShowNameInput(
      initialShowName || savedFeed?.showName || initialFeed?.showName || ''
    );

    if (initialFeed) {
      if (initialFeed.artworkUrl) {
        seedShowArtworkCache(
          initialShowName || savedFeed?.showName || initialFeed.showName,
          initialFeed.artworkUrl
        );
      }
      setFeed(initialFeed);
      setLoadError(null);
      setIsLoading(false);
      const sorted = [...initialFeed.episodes];
      if (sorted.filter((e) => typeof e.publishedAtMs === 'number').length >= 2) {
        sorted.sort((a, b) => (b.publishedAtMs || 0) - (a.publishedAtMs || 0));
      }
      const firstUnprocessed =
        sorted.find((e) => !processedIdsSet.has(e.id)) || sorted[0];
      setSelectedIds(
        firstUnprocessed ? new Set([firstUnprocessed.id]) : new Set()
      );
    } else if (feedUrl.trim()) {
      setFeed(null);
      setSelectedIds(new Set());
      void loadFeedFromServer(feedUrl.trim());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, feedUrl, initialFeed]);

  const filteredEpisodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orderedEpisodes.filter((ep) => {
      if (hideProcessed && processedIdsSet.has(ep.id)) return false;
      if (!q) return true;
      return (
        ep.title.toLowerCase().includes(q) ||
        (ep.summary && ep.summary.toLowerCase().includes(q)) ||
        (ep.episodeNumber && ep.episodeNumber.toLowerCase().includes(q))
      );
    });
  }, [orderedEpisodes, searchQuery, hideProcessed, processedIdsSet]);

  const selectedEpisodesInOrder = useMemo(
    () => orderedEpisodes.filter((ep) => selectedIds.has(ep.id)),
    [orderedEpisodes, selectedIds]
  );

  const processedCountInFeed = useMemo(
    () => orderedEpisodes.filter((ep) => processedIdsSet.has(ep.id)).length,
    [orderedEpisodes, processedIdsSet]
  );

  if (!isOpen) return null;

  const effectiveShowName =
    showNameInput.trim() ||
    savedFeed?.showName ||
    feed?.showName ||
    'Podcast Show';

  const selectLatestN = (count: number) => {
    const source = filteredEpisodes.length > 0 ? filteredEpisodes : orderedEpisodes;
    const unprocessedFirst = source.filter((e) => !processedIdsSet.has(e.id));
    const pool = unprocessedFirst.length >= count ? unprocessedFirst : source;
    setSelectedIds(new Set(pool.slice(0, count).map((e) => e.id)));
  };

  const toggleEpisode = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSaveBookmarkClick = async () => {
    if (!feed || !onSaveFeedBookmark || isSavingBookmark) return;
    setIsSavingBookmark(true);
    try {
      await onSaveFeedBookmark(feed, effectiveShowName);
      setBookmarkSavedFlash(true);
    } finally {
      setIsSavingBookmark(false);
    }
  };

  const handleConfirmQueue = async () => {
    if (selectedEpisodesInOrder.length === 0 || isQueuing) return;
    await onQueueEpisodes({
      episodes: selectedEpisodesInOrder,
      showName: effectiveShowName,
      saveOriginalToDrive: saveOriginal,
      inspectedFeed: feed,
    });
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#120524]/92 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
      <div className="mx-auto my-2 sm:my-6 max-w-3xl w-full rounded-xl bg-[#2e1450] border border-[#6b35b3] p-4 sm:p-6 space-y-4 shadow-2xl shadow-[#0e031c]/90 overflow-x-hidden">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 pb-3 border-b border-[#532b88]">
          <div className="flex items-start gap-3 min-w-0">
            <ShowArtworkThumb
              showName={effectiveShowName}
              explicitUrl={feed?.artworkUrl || savedFeed?.artworkUrl}
              size="lg"
              fallbackKind="rss"
            />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-display text-lg font-bold text-purple-50 leading-tight">
                  Select Episodes from RSS Feed
                </h3>
                {(savedFeed || bookmarkSavedFlash) && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-mono font-semibold text-emerald-300">
                    <Bookmark className="w-3 h-3 fill-current" />
                    <span>Saved in RSS Feeds</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-purple-200/80 break-all line-clamp-1 font-mono">
                {feed?.feedUrl || feedUrl}
              </p>
              {feed && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-purple-200/80 tabular-nums">
                  <span className="font-semibold text-amber-300">
                    {feed.showName}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {orderedEpisodes.length} playable episode
                    {orderedEpisodes.length === 1 ? '' : 's'}
                    {feed.totalItemCount > orderedEpisodes.length
                      ? ` (${feed.totalItemCount} total in feed)`
                      : ''}
                  </span>
                  {processedCountInFeed > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-emerald-300 font-semibold">
                        {processedCountInFeed} already queued/cleaned
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {feed && onSaveFeedBookmark && (
              <button
                type="button"
                onClick={() => void handleSaveBookmarkClick()}
                disabled={isSavingBookmark || isQueuing}
                className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-amber-300 flex items-center gap-1.5 whitespace-nowrap"
              >
                {isSavingBookmark ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Bookmark
                    className={`w-3.5 h-3.5 ${
                      savedFeed || bookmarkSavedFlash ? 'fill-current' : ''
                    }`}
                  />
                )}
                <span>
                  {savedFeed || bookmarkSavedFlash
                    ? 'Update Saved Feed'
                    : 'Save RSS Feed'}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={isQueuing}
              aria-label="Close RSS episode picker"
              className="min-w-[44px] min-h-[44px] rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-purple-200 flex items-center justify-center shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        {isLoading ? (
          <div className="py-12 px-4 rounded-xl bg-[#17072b] border border-[#532b88] flex flex-col items-center justify-center gap-3 text-center">
            <Loader2 className="w-7 h-7 animate-spin text-amber-400" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-purple-100">
                Fetching RSS feed &amp; reading episode list...
              </p>
              <p className="text-xs text-purple-200/70">
                Extracting episode titles, release dates, durations, and audio
                enclosures.
              </p>
            </div>
          </div>
        ) : loadError ? (
          <div className="p-5 rounded-xl bg-[#17072b] border border-red-800/80 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h4 className="text-sm font-bold text-red-200">
                  Could not load RSS episode list
                </h4>
                <p className="text-xs text-red-100/85 leading-relaxed">
                  {loadError}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void loadFeedFromServer(feedUrl.trim())}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry Feed Lookup</span>
              </button>
              <button
                type="button"
                onClick={onFallbackSingleUrl}
                className="min-h-[44px] px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Try Direct Single-URL Scan Instead</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5">
            {/* Show Name & Destination Bar */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs font-mono text-purple-200/80">
                  Show Folder Name
                </label>
                <input
                  type="text"
                  value={showNameInput}
                  onChange={(e) => setShowNameInput(e.target.value)}
                  placeholder="Auto-detected from RSS channel"
                  className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-sm text-purple-50 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-mono text-purple-200/80">
                  Target Drive Folder
                </label>
                <div className="min-h-[44px] px-3 py-2 rounded-lg bg-[#17072b] border border-[#532b88]/80 text-xs font-mono text-amber-300 flex items-center truncate">
                  /{outputFolderName.trim() || 'PodCut Studio Library'}/Shows/
                  {effectiveShowName}/
                </div>
              </div>
            </div>

            {/* Filter + Quick Latest N Controls */}
            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-purple-300/60 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter episodes by title or summary..."
                  className="w-full min-h-[44px] pl-9 pr-8 py-2 rounded-lg bg-[#17072b] border border-[#532b88] text-xs text-purple-50 placeholder:text-purple-300/50 focus:outline-none focus:border-amber-500"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="Clear episode filter"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-purple-300/70 hover:text-purple-100"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {processedCountInFeed > 0 && (
                  <button
                    type="button"
                    disabled={isQueuing}
                    onClick={() => setHideProcessed((prev) => !prev)}
                    className={`min-h-[40px] px-2.5 py-1.5 rounded-lg border text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
                      hideProcessed
                        ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                        : 'bg-[#230e40] hover:bg-[#3b1b66] border-[#532b88] text-purple-100'
                    }`}
                  >
                    {hideProcessed ? 'Showing Unprocessed' : 'Hide Processed'}
                  </button>
                )}
                {LATEST_PRESETS.map((n) => {
                  const disabled = orderedEpisodes.length < n && n > 1;
                  return (
                    <button
                      key={n}
                      type="button"
                      disabled={disabled || isQueuing}
                      onClick={() => selectLatestN(n)}
                      className="min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] disabled:opacity-40 border border-[#532b88] text-xs font-mono font-semibold text-purple-100 whitespace-nowrap shrink-0 tabular-nums transition-colors"
                    >
                      Latest {n}
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={filteredEpisodes.length === 0 || isQueuing}
                  onClick={() =>
                    setSelectedIds(new Set(filteredEpisodes.map((e) => e.id)))
                  }
                  className="min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] disabled:opacity-40 border border-[#532b88] text-xs font-semibold text-purple-100 whitespace-nowrap shrink-0 transition-colors"
                >
                  All Shown
                </button>
                {selectedIds.size > 0 && (
                  <button
                    type="button"
                    disabled={isQueuing}
                    onClick={() => setSelectedIds(new Set())}
                    className="min-h-[40px] px-2.5 py-1.5 rounded-lg bg-[#17072b] hover:bg-[#230e40] border border-[#532b88] text-xs text-purple-200 whitespace-nowrap shrink-0 transition-colors"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {/* Episode Checklist */}
            {filteredEpisodes.length === 0 ? (
              <div className="p-8 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center space-y-2.5">
                <p className="text-xs text-purple-200/80">
                  {hideProcessed && !searchQuery
                    ? 'All episodes in this feed have already been queued or cleaned.'
                    : `No episodes matched "${searchQuery}".`}
                </p>
                {(searchQuery || hideProcessed) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setHideProcessed(false);
                    }}
                    className="min-h-[40px] px-3 py-1.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-semibold text-purple-100"
                  >
                    Show All {orderedEpisodes.length} Episodes
                  </button>
                )}
              </div>
            ) : (
              <div className="max-h-[44vh] overflow-y-auto rounded-xl bg-[#17072b] border border-[#532b88] divide-y divide-[#3b1b66]">
                {filteredEpisodes.map((ep, idx) => {
                  const checked = selectedIds.has(ep.id);
                  const alreadyProcessed = processedIdsSet.has(ep.id);
                  const dateLabel = formatEpisodeDate(ep);
                  const sizeLabel = formatByteSize(ep.byteLength);
                  const metaParts = [
                    idx === 0 && !searchQuery && !hideProcessed ? 'Latest' : null,
                    ep.seasonNumber && ep.episodeNumber
                      ? `S${ep.seasonNumber} E${ep.episodeNumber}`
                      : ep.episodeNumber
                      ? `Ep ${ep.episodeNumber}`
                      : null,
                    dateLabel || null,
                    ep.durationLabel || null,
                    sizeLabel || null,
                  ].filter((p): p is string => Boolean(p));

                  return (
                    <label
                      key={ep.id}
                      className={`flex items-start gap-3 px-3.5 py-3 min-h-[54px] cursor-pointer transition-colors ${
                        checked
                          ? 'bg-amber-500/12'
                          : 'hover:bg-[#230e40]/85'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isQueuing}
                        onChange={() => toggleEpisode(ep.id)}
                        className="mt-0.5 w-5 h-5 accent-amber-500 rounded shrink-0"
                      />
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-purple-50 leading-snug break-words">
                            {ep.title}
                          </span>
                          {alreadyProcessed && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[10px] font-mono font-semibold text-emerald-300 shrink-0">
                              <CheckCircle2 className="w-3 h-3" />
                              <span>Already Queued</span>
                            </span>
                          )}
                        </div>
                        {metaParts.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-purple-200/75 tabular-nums">
                            {metaParts.map((part, pIdx) => (
                              <React.Fragment key={`${ep.id}-m-${pIdx}`}>
                                {pIdx > 0 && <span aria-hidden="true">·</span>}
                                <span
                                  className={
                                    part === 'Latest'
                                      ? 'text-amber-300 font-semibold'
                                      : undefined
                                  }
                                >
                                  {part}
                                </span>
                              </React.Fragment>
                            ))}
                          </div>
                        )}
                        {ep.summary && (
                          <p className="text-xs text-purple-200/65 line-clamp-1">
                            {ep.summary}
                          </p>
                        )}
                      </div>
                      {checked && (
                        <Check className="w-4 h-4 text-amber-400 shrink-0 mt-1" />
                      )}
                    </label>
                  );
                })}
              </div>
            )}

            {/* Options + Footer */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#532b88]">
              <div className="space-y-1">
                <label className="inline-flex items-center gap-2 min-h-[40px] text-xs text-purple-100 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={saveOriginal}
                    disabled={isQueuing}
                    onChange={(e) => setSaveOriginal(e.target.checked)}
                    className="w-4 h-4 accent-amber-500 rounded"
                  />
                  <span>Also upload unedited original audio copy to Drive</span>
                </label>
                <div className="text-xs font-mono text-purple-200/75 tabular-nums">
                  <strong className="text-emerald-300">
                    {selectedEpisodesInOrder.length}
                  </strong>{' '}
                  of {orderedEpisodes.length} selected for 2-Stage Ad Detection
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isQueuing}
                  className="min-h-[44px] px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] disabled:opacity-50 text-xs font-semibold text-purple-100 whitespace-nowrap shrink-0"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmQueue()}
                  disabled={selectedEpisodesInOrder.length === 0 || isQueuing}
                  className="min-h-[44px] px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-45 text-xs font-bold text-[#140526] flex items-center gap-2 whitespace-nowrap shrink-0"
                >
                  {isQueuing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Queuing Episodes...</span>
                    </>
                  ) : (
                    <>
                      <Scissors className="w-4 h-4" />
                      <span>
                        Queue {selectedEpisodesInOrder.length} Selected Episode
                        {selectedEpisodesInOrder.length === 1 ? '' : 's'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
