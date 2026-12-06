import React, { useCallback, useEffect, useState } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import {
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  HardDrive,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Rss,
  Trash2,
} from 'lucide-react';
import {
  CustomRssFeed,
  DriveFolderInfo,
} from '../types/podcast';
import {
  auth,
  deleteCustomRssFeedFromFirestore,
  getCachedAccessToken,
  googleSignIn,
  saveCustomRssFeedToFirestore,
  subscribeToAccessToken,
  subscribeToUserCustomRssFeeds,
} from '../utils/googleAuth';
import {
  buildOpmlXml,
  normalizeDriveDirectDownloadUrl,
  triggerOpmlDownload,
} from '../utils/opmlExport';
import { seedShowArtworkCache } from '../utils/showArtwork';
import { RssExportModal } from './RssExportModal';
import { ShowArtworkThumb } from './ShowArtworkThumb';

interface RssFeedsPanelProps {
  outputFolderName: string;
}

export const RssFeedsPanel: React.FC<RssFeedsPanelProps> = ({
  outputFolderName,
}) => {
  const [user, setUser] = useState<User | null>(auth.currentUser);
  const [accessToken, setAccessToken] = useState<string | null>(() =>
    getCachedAccessToken()
  );
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [feeds, setFeeds] = useState<CustomRssFeed[]>([]);
  const [folders, setFolders] = useState<DriveFolderInfo[]>([]);
  const [isLoadingFolders, setIsLoadingFolders] = useState<boolean>(false);

  const [showRssModal, setShowRssModal] = useState<boolean>(false);
  const [editingFeed, setEditingFeed] = useState<CustomRssFeed | null>(null);
  const [rebuildingFeedId, setRebuildingFeedId] = useState<string | null>(null);
  const [confirmDeleteFeedId, setConfirmDeleteFeedId] = useState<string | null>(
    null
  );
  const [deletingFeedId, setDeletingFeedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [isSavingOpmlToDrive, setIsSavingOpmlToDrive] =
    useState<boolean>(false);
  const [savedOpmlUrl, setSavedOpmlUrl] = useState<string | null>(null);

  const [feedbackBanner, setFeedbackBanner] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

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
      setFeeds([]);
      return;
    }
    const unsub = subscribeToUserCustomRssFeeds(user.uid, (list) => {
      list.forEach((f) => {
        if (f.artworkUrl) {
          seedShowArtworkCache(f.folderName || f.title, f.artworkUrl);
        }
      });
      setFeeds(list);
    });
    return () => unsub();
  }, [user?.uid]);

  const loadDriveFolders = useCallback(async (token: string) => {
    setIsLoadingFolders(true);
    try {
      const q = encodeURIComponent(
        "mimeType = 'application/vnd.google-apps.folder' and trashed = false"
      );
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&orderBy=name&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (res.ok) {
        const data = await res.json();
        const raw: Array<{ id: string; name: string }> = Array.isArray(
          data.files
        )
          ? data.files
          : [];
        setFolders(raw.map((f) => ({ id: f.id, name: f.name })));
      }
    } catch {
      // non-fatal; user can paste folder link directly inside RssExportModal
    } finally {
      setIsLoadingFolders(false);
    }
  }, []);

  useEffect(() => {
    if (accessToken && folders.length === 0) {
      void loadDriveFolders(accessToken);
    }
  }, [accessToken, folders.length, loadDriveFolders]);

  const ensureDriveToken = async (): Promise<string | null> => {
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
      if (tok) void loadDriveFolders(tok);
      return tok;
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Google Sign-In was cancelled.'
      );
      return null;
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleOpenCreateModal = async () => {
    setErrorBanner(null);
    const tok = await ensureDriveToken();
    if (!tok) return;
    setEditingFeed(null);
    setShowRssModal(true);
  };

  const handleOpenEditModal = async (feed: CustomRssFeed) => {
    setErrorBanner(null);
    const tok = await ensureDriveToken();
    if (!tok) return;
    setEditingFeed(feed);
    setShowRssModal(true);
  };

  const handleCopyUrl = async (id: string, url: string) => {
    try {
      const normalized = normalizeDriveDirectDownloadUrl(url);
      await navigator.clipboard.writeText(normalized);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 2000);
    } catch {
      setErrorBanner('Could not copy URL to clipboard.');
    }
  };

  const handleRebuildFeed = async (feed: CustomRssFeed) => {
    setRebuildingFeedId(feed.feedId);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const tok = await ensureDriveToken();
      if (!tok) {
        throw new Error(
          'Google Drive sign-in is required to rebuild this RSS feed.'
        );
      }
      const res = await fetch('/api/rss/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({
          folderId: feed.folderId,
          folderName: feed.folderName,
          selectionMode: feed.selectionMode,
          fileIds: feed.fileIds || [],
          feedTitle: feed.title,
          feedDescription: feed.description,
          feedAuthor: feed.author,
          feedCategory: feed.category,
          feedLanguage: feed.language,
          artworkUrl: feed.artworkUrl || '',
          saveXmlToDrive: true,
          saveLocation: 'library-rss-folder',
          makeFilesPublic: true,
          outputFolderName,
          existingDriveFileId: feed.driveFileId || '',
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        throw new Error(result.error || 'Failed to rebuild RSS XML feed.');
      }

      await saveCustomRssFeedToFirestore({
        feedId: feed.feedId,
        title: feed.title,
        description: feed.description,
        author: feed.author,
        category: feed.category,
        language: feed.language,
        artworkUrl: result.artworkUrl || feed.artworkUrl,
        folderId: feed.folderId,
        folderName: feed.folderName,
        selectionMode: feed.selectionMode,
        fileIds: feed.fileIds,
        episodeCount: Number(result.episodeCount) || feed.episodeCount,
        rssFileName: result.rssFileName || feed.rssFileName,
        driveFileId: result.driveFileId || feed.driveFileId,
        driveFileLink: result.driveFileLink || feed.driveFileLink,
        driveDirectDownloadUrl:
          result.driveDirectDownloadUrl || feed.driveDirectDownloadUrl,
      });

      setFeedbackBanner(
        `Rebuilt "${feed.title}" with ${result.episodeCount} episode(s) and updated XML on Google Drive.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to rebuild RSS feed.'
      );
    } finally {
      setRebuildingFeedId(null);
    }
  };

  const handleDeleteFeed = async (feed: CustomRssFeed) => {
    setDeletingFeedId(feed.feedId);
    setErrorBanner(null);
    try {
      await deleteCustomRssFeedFromFirestore(feed.feedId);
      setConfirmDeleteFeedId(null);
      setFeedbackBanner(`Removed saved RSS feed "${feed.title}".`);
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to delete RSS feed.'
      );
    } finally {
      setDeletingFeedId(null);
    }
  };

  const handleDownloadOpml = (targetFeeds?: CustomRssFeed[]) => {
    const list = (targetFeeds || feeds).filter(
      (f) => f.driveDirectDownloadUrl && f.driveDirectDownloadUrl.trim()
    );
    if (list.length === 0) {
      setErrorBanner(
        'Publish at least one RSS feed to Google Drive before exporting OPML.'
      );
      return;
    }
    const xml = buildOpmlXml({
      title:
        list.length === 1
          ? `${list[0].title} - PodCut Studio`
          : 'PodCut Studio Custom Podcast Feeds',
      ownerName: user?.displayName || '',
      feeds: list.map((f) => ({
        title: f.title,
        description: f.description,
        xmlUrl: f.driveDirectDownloadUrl || '',
        htmlUrl: f.driveFileLink || '',
        category: f.category,
      })),
    });
    const baseName =
      list.length === 1
        ? (list[0].rssFileName || list[0].title).replace(/\.xml$/i, '')
        : 'podcut_studio_feeds';
    triggerOpmlDownload(xml, `${baseName}.opml`);
    setFeedbackBanner(
      `Downloaded OPML file containing ${list.length} podcast feed(s).`
    );
  };

  const handleSaveOpmlToDrive = async () => {
    const list = feeds.filter(
      (f) => f.driveDirectDownloadUrl && f.driveDirectDownloadUrl.trim()
    );
    if (list.length === 0) {
      setErrorBanner(
        'Publish at least one RSS feed to Google Drive before saving OPML.'
      );
      return;
    }
    setIsSavingOpmlToDrive(true);
    setErrorBanner(null);
    setFeedbackBanner(null);
    try {
      const tok = await ensureDriveToken();
      if (!tok) {
        throw new Error(
          'Google Drive sign-in is required to save OPML to Drive.'
        );
      }
      const res = await fetch('/api/rss/export-opml', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({
          title: 'PodCut Studio Custom Podcast Feeds',
          ownerName: user?.displayName || '',
          saveToDrive: true,
          makePublic: true,
          outputFolderName,
          feeds: list.map((f) => ({
            title: f.title,
            description: f.description,
            xmlUrl: f.driveDirectDownloadUrl || '',
            htmlUrl: f.driveFileLink || '',
            category: f.category,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to save OPML to Google Drive.');
      }
      if (data.driveDirectDownloadUrl) {
        setSavedOpmlUrl(String(data.driveDirectDownloadUrl));
      }
      setFeedbackBanner(
        `Saved ${data.fileName} (${data.feedCount} feed(s)) to ${
          data.savedFolderLabel || `/${outputFolderName}/RSS Feeds`
        } on Google Drive.`
      );
    } catch (err: unknown) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to save OPML to Drive.'
      );
    } finally {
      setIsSavingOpmlToDrive(false);
    }
  };

  return (
    <section className="space-y-6">
      <RssExportModal
        isOpen={showRssModal}
        onClose={() => {
          setShowRssModal(false);
          setEditingFeed(null);
        }}
        folders={folders}
        initialFolder={
          editingFeed
            ? { id: editingFeed.folderId, name: editingFeed.folderName }
            : folders[0] || null
        }
        initialFolderFiles={[]}
        initialSelectedFileIds={new Set()}
        outputFolderName={outputFolderName}
        accessToken={accessToken}
        editingFeed={editingFeed}
        onRequireAuth={() => {
          void ensureDriveToken();
        }}
        onFeedSaved={(_feed, result) => {
          setFeedbackBanner(
            `Published RSS feed "${result.feedTitle}" (${result.episodeCount} episode(s)).`
          );
        }}
      />

      {/* Header Card */}
      <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5 max-w-2xl">
          <div className="text-xs font-mono text-amber-400 flex items-center gap-2">
            <Rss className="w-4 h-4 shrink-0" />
            <span>Custom Podcast RSS Feeds &amp; OPML Export</span>
          </div>
          <h2 className="font-display text-2xl font-bold text-purple-50">
            Ad-Free Podcast Feeds on Google Drive
          </h2>
          <p className="text-xs text-purple-200/80 leading-relaxed">
            Turn any Google Drive folder of cleaned episodes into a podcast RSS
            XML feed for Pocket Casts, AntennaPod, or Apple Podcasts. Whenever
            you clean a new episode in that show folder, matching RSS feeds
            auto-refresh automatically.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {!user ? (
            <button
              type="button"
              onClick={() => void ensureDriveToken()}
              disabled={isLoggingIn}
              className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526]"
            >
              {isLoggingIn
                ? 'Connecting...'
                : 'Sign in with Google to Manage RSS Feeds'}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleOpenCreateModal}
                disabled={isLoadingFolders}
                className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Create New RSS Feed</span>
              </button>

              {feeds.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => handleDownloadOpml()}
                    className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                  >
                    <Download className="w-4 h-4 text-amber-400" />
                    <span>Download All OPML</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveOpmlToDrive}
                    disabled={isSavingOpmlToDrive}
                    className="min-h-[44px] px-3.5 py-2.5 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                  >
                    {isSavingOpmlToDrive ? (
                      <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                    ) : (
                      <HardDrive className="w-4 h-4 text-emerald-400" />
                    )}
                    <span>Save OPML to Drive</span>
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* Feedback & Error Banners */}
      {errorBanner && (
        <div className="px-4 py-3 rounded-lg bg-red-950/70 border border-red-800 text-xs text-red-100 flex items-center justify-between gap-3">
          <span>{errorBanner}</span>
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
        <div className="px-4 py-3 rounded-lg bg-emerald-950/70 border border-emerald-700 text-xs text-emerald-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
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

      {savedOpmlUrl && (
        <div className="p-3.5 rounded-xl bg-[#230e40] border border-emerald-500/40 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="min-w-0 flex-1">
            <div className="font-mono text-emerald-300 font-semibold">
              OPML Saved to Google Drive
            </div>
            <div className="font-mono text-purple-200 truncate">
              {savedOpmlUrl}
            </div>
          </div>
          <button
            type="button"
            onClick={() => handleCopyUrl('opml-drive', savedOpmlUrl)}
            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-semibold flex items-center gap-1.5"
          >
            {copiedId === 'opml-drive' ? (
              <Check className="w-4 h-4" />
            ) : (
              <Copy className="w-4 h-4" />
            )}
            <span>{copiedId === 'opml-drive' ? 'Copied' : 'Copy OPML Link'}</span>
          </button>
        </div>
      )}

      {/* Saved Feeds List */}
      <div className="p-5 sm:p-6 rounded-xl bg-[#2e1450] border border-[#532b88] space-y-4">
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-[#532b88]">
          <h3 className="font-display text-lg font-bold text-purple-50">
            Your Published Custom RSS Feeds
          </h3>
          <span className="font-mono text-xs text-purple-200/80">
            {feeds.length} feed{feeds.length === 1 ? '' : 's'}
          </span>
        </div>

        {!user ? (
          <div className="p-8 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center text-xs text-purple-200/80">
            Sign in with Google to view, rebuild, or export your custom RSS
            feeds.
          </div>
        ) : feeds.length === 0 ? (
          <div className="p-8 rounded-xl bg-[#17072b] border border-dashed border-[#532b88] text-center space-y-3">
            <Rss className="w-8 h-8 text-amber-400/70 mx-auto" />
            <div className="text-sm font-semibold text-purple-100">
              No Custom RSS Feeds Yet
            </div>
            <p className="text-xs text-purple-200/75 max-w-md mx-auto">
              Create an RSS feed from any cleaned show folder in your Google
              Drive, then paste the direct XML link into your podcast player.
            </p>
            <button
              type="button"
              onClick={handleOpenCreateModal}
              className="min-h-[44px] px-4 py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-bold text-[#140526] inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>Create First RSS Feed</span>
            </button>
          </div>
        ) : (
          <div className="space-y-3.5">
            {feeds.map((feed) => {
              const directUrl = feed.driveDirectDownloadUrl
                ? normalizeDriveDirectDownloadUrl(feed.driveDirectDownloadUrl)
                : '';
              const isRebuilding = rebuildingFeedId === feed.feedId;
              const isDeleting = deletingFeedId === feed.feedId;
              const isConfirmingDel = confirmDeleteFeedId === feed.feedId;

              return (
                <div
                  key={feed.feedId}
                  className="p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <ShowArtworkThumb
                        showName={feed.folderName || feed.title}
                        explicitUrl={feed.artworkUrl}
                        size="md"
                        fallbackKind="rss"
                      />
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="font-display text-base font-bold text-purple-50 break-words">
                            {feed.title}
                          </h4>
                          <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-[11px] text-amber-300">
                            {feed.episodeCount} episode
                            {feed.episodeCount === 1 ? '' : 's'}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-[#230e40] border border-[#532b88] font-mono text-[11px] text-purple-200">
                            {feed.selectionMode === 'folder'
                              ? 'Auto-Sync Folder'
                              : 'Picked Files'}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-purple-200/80">
                          <span className="inline-flex items-center gap-1">
                            <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                            <span>{feed.folderName}</span>
                          </span>
                          <span>·</span>
                          <span>{feed.category || 'Podcast'}</span>
                          {feed.author && (
                            <>
                              <span>·</span>
                              <span>{feed.author}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {feed.driveFileLink && (
                      <a
                        href={feed.driveFileLink}
                        target="_blank"
                        rel="noreferrer"
                        className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#532b88] text-xs font-mono text-amber-300 inline-flex items-center gap-1.5 shrink-0"
                      >
                        <span>Drive XML</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                  </div>

                  {directUrl && (
                    <div className="p-2.5 rounded-lg bg-[#230e40] border border-[#532b88] flex flex-wrap items-center justify-between gap-2">
                      <code className="text-[11px] font-mono text-emerald-300 break-all flex-1 min-w-[180px]">
                        {directUrl}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopyUrl(feed.feedId, directUrl)}
                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] text-xs font-bold flex items-center gap-1.5 shrink-0"
                      >
                        {copiedId === feed.feedId ? (
                          <>
                            <Check className="w-4 h-4" />
                            <span>Copied!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-4 h-4" />
                            <span>Copy Feed URL</span>
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleRebuildFeed(feed)}
                      disabled={isRebuilding}
                      className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                    >
                      {isRebuilding ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
                      )}
                      <span>Rebuild XML</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleOpenEditModal(feed)}
                      className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                    >
                      <Pencil className="w-3.5 h-3.5 text-purple-200" />
                      <span>Edit Feed</span>
                    </button>

                    {directUrl && (
                      <button
                        type="button"
                        onClick={() => handleDownloadOpml([feed])}
                        className="min-h-[44px] px-3.5 py-2 rounded-lg bg-[#230e40] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5 text-emerald-400" />
                        <span>OPML</span>
                      </button>
                    )}

                    <div className="ml-auto flex items-center gap-2">
                      {!isConfirmingDel ? (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteFeedId(feed.feedId)}
                          className="min-h-[44px] px-3 py-2 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-800/80 text-red-200 text-xs font-semibold flex items-center gap-1.5"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Delete</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => handleDeleteFeed(feed)}
                            disabled={isDeleting}
                            className="min-h-[44px] px-3.5 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold flex items-center gap-1.5"
                          >
                            {isDeleting ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="w-3.5 h-3.5" />
                            )}
                            <span>Confirm Delete</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteFeedId(null)}
                            className="min-h-[44px] px-3 py-2 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-200"
                          >
                            Cancel
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
