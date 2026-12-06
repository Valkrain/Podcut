import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileAudio,
  FolderOpen,
  Globe,
  HardDrive,
  Loader2,
  Rss,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  CustomRssFeed,
  DriveFileInfo,
  DriveFolderInfo,
  RssExportResult,
  RssSelectionMode,
} from '../types/podcast';
import { saveCustomRssFeedToFirestore } from '../utils/googleAuth';
import { buildOpmlXml, triggerOpmlDownload } from '../utils/opmlExport';
import { ShowArtworkThumb } from './ShowArtworkThumb';

interface RssExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  folders: DriveFolderInfo[];
  initialFolder: DriveFolderInfo | null;
  initialFolderFiles: DriveFileInfo[];
  initialSelectedFileIds: Set<string>;
  outputFolderName: string;
  accessToken: string | null;
  editingFeed?: CustomRssFeed | null;
  onRequireAuth: () => void;
  onFeedSaved?: (feed: CustomRssFeed | null, result: RssExportResult) => void;
}

interface EditableRssEpisodeRow extends DriveFileInfo {
  checked: boolean;
  customTitle: string;
}

const ITUNES_CATEGORIES = [
  'Technology',
  'Society & Culture',
  'News',
  'Business',
  'Comedy',
  'Education',
  'Science',
  'True Crime',
  'Arts',
  'Health & Fitness',
  'History',
  'Music',
];

function cleanEpisodeTitleFromFilename(name: string): string {
  return (
    name
      .replace(/\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i, '')
      .replace(/_clean$/i, '')
      .trim() || 'Podcast Episode'
  );
}

export const RssExportModal: React.FC<RssExportModalProps> = ({
  isOpen,
  onClose,
  folders,
  initialFolder,
  initialFolderFiles,
  initialSelectedFileIds,
  outputFolderName,
  accessToken,
  editingFeed = null,
  onRequireAuth,
  onFeedSaved,
}) => {
  const [activeFolder, setActiveFolder] = useState<DriveFolderInfo | null>(
    initialFolder
  );
  const [folderInputUrl, setFolderInputUrl] = useState<string>('');
  const [isLoadingFolder, setIsLoadingFolder] = useState<boolean>(false);
  const [selectionMode, setSelectionMode] = useState<RssSelectionMode>('folder');
  const [sortOrder, setSortOrder] = useState<
    'newest' | 'oldest' | 'name-asc' | 'name-desc'
  >('newest');
  const [episodeSearch, setEpisodeSearch] = useState<string>('');
  const [episodes, setEpisodes] = useState<EditableRssEpisodeRow[]>([]);

  const [feedTitle, setFeedTitle] = useState<string>('');
  const [feedAuthor, setFeedAuthor] = useState<string>('');
  const [feedDescription, setFeedDescription] = useState<string>('');
  const [feedCategory, setFeedCategory] = useState<string>('Technology');
  const [feedLanguage, setFeedLanguage] = useState<string>('en-us');
  const [artworkUrl, setArtworkUrl] = useState<string>('');

  const [saveXmlToDrive, setSaveXmlToDrive] = useState<boolean>(true);
  const [saveLocation, setSaveLocation] = useState<
    'library-rss-folder' | 'source-folder'
  >('library-rss-folder');
  const [makeFilesPublic, setMakeFilesPublic] = useState<boolean>(true);

  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<RssExportResult | null>(null);
  const [showXmlPreview, setShowXmlPreview] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<'url' | 'xml' | null>(null);

  const fetchAudioFilesForFolder = async (
    folder: DriveFolderInfo,
    pickedIdsOverride?: string[]
  ) => {
    if (!accessToken) {
      onRequireAuth();
      return;
    }
    setIsLoadingFolder(true);
    setErrorMsg(null);
    try {
      const q = encodeURIComponent(
        `'${folder.id}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
      );
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=200&orderBy=name&fields=files(id,name,mimeType,size,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (res.status === 401 || res.status === 403) {
        onRequireAuth();
        throw new Error('Google Drive session expired. Please sign in again.');
      }

      if (!res.ok) {
        throw new Error(`Could not list files in "${folder.name}" (${res.status}).`);
      }

      const data = await res.json();
      const rawFiles: Array<Record<string, unknown>> = Array.isArray(data.files)
        ? data.files
        : [];
      const audioExts = /\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i;

      const parsed: EditableRssEpisodeRow[] = rawFiles
        .filter((f) => {
          const mime = String(f.mimeType || '').toLowerCase();
          const name = String(f.name || '');
          return (
            mime.startsWith('audio/') ||
            audioExts.test(name) ||
            mime.includes('mpeg') ||
            mime.includes('ogg') ||
            mime.includes('wav')
          );
        })
        .map((f) => {
          const id = String(f.id);
          const name = String(f.name || 'Episode.mp3');
          const pickedSet = pickedIdsOverride
            ? new Set(pickedIdsOverride)
            : null;
          return {
            id,
            name,
            mimeType: String(f.mimeType || 'audio/mpeg'),
            sizeBytes: Number(f.size) || 0,
            modifiedTime: f.modifiedTime ? String(f.modifiedTime) : undefined,
            checked: pickedSet ? pickedSet.has(id) : true,
            customTitle: cleanEpisodeTitleFromFilename(name),
          };
        });

      // Preserve saved custom order if editing specific picked files
      if (pickedIdsOverride && pickedIdsOverride.length > 0) {
        const orderIndex = new Map(pickedIdsOverride.map((id, i) => [id, i]));
        parsed.sort((a, b) => {
          const ia = orderIndex.has(a.id) ? orderIndex.get(a.id)! : 99999;
          const ib = orderIndex.has(b.id) ? orderIndex.get(b.id)! : 99999;
          return ia - ib;
        });
      } else {
        parsed.sort((a, b) => {
          const ta = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
          const tb = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
          return tb - ta;
        });
      }

      setEpisodes(parsed);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Failed to load folder audio files from Google Drive.'
      );
    } finally {
      setIsLoadingFolder(false);
    }
  };

  // Seed modal state when opened
  useEffect(() => {
    if (!isOpen) return;

    setErrorMsg(null);
    setExportResult(null);
    setShowXmlPreview(false);
    setEpisodeSearch('');

    if (editingFeed) {
      const folderObj: DriveFolderInfo = {
        id: editingFeed.folderId,
        name: editingFeed.folderName,
      };
      setActiveFolder(folderObj);
      setSelectionMode(editingFeed.selectionMode);
      setFeedTitle(editingFeed.title);
      setFeedAuthor(editingFeed.author);
      setFeedDescription(editingFeed.description);
      setFeedCategory(editingFeed.category || 'Technology');
      setFeedLanguage(editingFeed.language || 'en-us');
      setArtworkUrl(editingFeed.artworkUrl || '');
      void fetchAudioFilesForFolder(
        folderObj,
        editingFeed.selectionMode === 'files' ? editingFeed.fileIds : undefined
      );
      return;
    }

    const fallbackFolder = initialFolder || folders[0] || null;
    setActiveFolder(fallbackFolder);

    const hasPartialSelection =
      initialFolder &&
      initialFolderFiles.length > 0 &&
      initialSelectedFileIds.size > 0 &&
      initialSelectedFileIds.size < initialFolderFiles.length;

    setSelectionMode(hasPartialSelection ? 'files' : 'folder');
    setFeedTitle(fallbackFolder?.name || 'My Drive Podcast Feed');
    setFeedAuthor('PodCut Studio Drive Feed');
    setFeedDescription(
      fallbackFolder
        ? `Custom podcast RSS feed built from Google Drive folder "${fallbackFolder.name}".`
        : 'Custom podcast RSS feed built from Google Drive audio files.'
    );
    setFeedCategory('Technology');
    setFeedLanguage('en-us');
    setArtworkUrl('');

    if (initialFolder && initialFolderFiles.length > 0) {
      const rows: EditableRssEpisodeRow[] = initialFolderFiles.map((f) => ({
        ...f,
        checked:
          initialSelectedFileIds.size === 0 || initialSelectedFileIds.has(f.id),
        customTitle: cleanEpisodeTitleFromFilename(f.name),
      }));
      rows.sort((a, b) => {
        const ta = a.modifiedTime ? new Date(a.modifiedTime).getTime() : 0;
        const tb = b.modifiedTime ? new Date(b.modifiedTime).getTime() : 0;
        return tb - ta;
      });
      setEpisodes(rows);
    } else if (fallbackFolder) {
      void fetchAudioFilesForFolder(fallbackFolder);
    } else {
      setEpisodes([]);
    }
  }, [isOpen, editingFeed]);

  const handleSwitchFolder = async (folderId: string) => {
    const found = folders.find((f) => f.id === folderId);
    if (!found) return;
    setActiveFolder(found);
    if (!editingFeed) {
      setFeedTitle(found.name);
      setFeedDescription(
        `Custom podcast RSS feed built from Google Drive folder "${found.name}".`
      );
    }
    await fetchAudioFilesForFolder(found);
  };

  const handleLoadPastedFolder = async () => {
    const raw = folderInputUrl.trim();
    if (!raw) return;
    const match = raw.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    const extractedId = match ? match[1] : raw.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!extractedId) {
      setErrorMsg('Enter a valid Google Drive folder URL or ID.');
      return;
    }
    if (!accessToken) {
      onRequireAuth();
      return;
    }
    try {
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          extractedId
        )}?fields=id,name&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      let name = `Drive Folder (${extractedId.slice(0, 8)})`;
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as { name?: string };
        if (meta.name) name = meta.name;
      }
      const folderObj = { id: extractedId, name };
      setActiveFolder(folderObj);
      setFeedTitle(name);
      setFolderInputUrl('');
      await fetchAudioFilesForFolder(folderObj);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to resolve Drive folder.'
      );
    }
  };

  const applySort = (
    nextSort: 'newest' | 'oldest' | 'name-asc' | 'name-desc'
  ) => {
    setSortOrder(nextSort);
    setEpisodes((prev) => {
      const copy = [...prev];
      if (nextSort === 'newest') {
        copy.sort(
          (a, b) =>
            new Date(b.modifiedTime || 0).getTime() -
            new Date(a.modifiedTime || 0).getTime()
        );
      } else if (nextSort === 'oldest') {
        copy.sort(
          (a, b) =>
            new Date(a.modifiedTime || 0).getTime() -
            new Date(b.modifiedTime || 0).getTime()
        );
      } else if (nextSort === 'name-asc') {
        copy.sort((a, b) => a.customTitle.localeCompare(b.customTitle));
      } else {
        copy.sort((a, b) => b.customTitle.localeCompare(a.customTitle));
      }
      return copy;
    });
  };

  const moveEpisode = (index: number, delta: -1 | 1) => {
    setEpisodes((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const filteredEpisodes = useMemo(() => {
    const q = episodeSearch.trim().toLowerCase();
    if (!q) return episodes;
    return episodes.filter(
      (ep) =>
        ep.name.toLowerCase().includes(q) ||
        ep.customTitle.toLowerCase().includes(q)
    );
  }, [episodes, episodeSearch]);

  const activeEpisodeRows = useMemo(() => {
    if (selectionMode === 'folder') return episodes;
    return episodes.filter((ep) => ep.checked);
  }, [episodes, selectionMode]);

  const handleGenerateRss = async () => {
    if (!accessToken) {
      onRequireAuth();
      return;
    }
    if (!activeFolder?.id) {
      setErrorMsg('Select a Google Drive folder first.');
      return;
    }
    if (activeEpisodeRows.length === 0) {
      setErrorMsg(
        selectionMode === 'files'
          ? 'Check at least one audio file to include in the RSS feed.'
          : 'This Google Drive folder contains no supported audio files.'
      );
      return;
    }

    setIsGenerating(true);
    setErrorMsg(null);
    try {
      const payload = {
        folderId: activeFolder.id,
        folderName: activeFolder.name,
        selectionMode,
        sortOrder,
        title: feedTitle.trim() || activeFolder.name,
        description: feedDescription.trim(),
        author: feedAuthor.trim(),
        category: feedCategory,
        language: feedLanguage,
        artworkUrl: artworkUrl.trim(),
        makeFilesPublic,
        saveXmlToDrive,
        saveLocation,
        outputFolderName,
        existingDriveFileId: editingFeed?.driveFileId || '',
        episodes: activeEpisodeRows.map((ep) => ({
          fileId: ep.id,
          name: ep.name,
          title: ep.customTitle.trim() || cleanEpisodeTitleFromFilename(ep.name),
          mimeType: ep.mimeType,
          sizeBytes: ep.sizeBytes,
          modifiedTime: ep.modifiedTime,
        })),
      };

      const res = await fetch('/api/rss/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to generate RSS feed.');
      }

      const result = data as RssExportResult;
      setExportResult(result);
      if (result.artworkUrl && !artworkUrl.trim()) {
        setArtworkUrl(result.artworkUrl);
      }

      // Persist feed configuration in Firestore
      try {
        const savedId = await saveCustomRssFeedToFirestore({
          feedId: editingFeed?.feedId,
          title: result.feedTitle,
          description: feedDescription.trim(),
          author: feedAuthor.trim() || 'PodCut Studio Drive Feed',
          category: feedCategory,
          language: feedLanguage,
          artworkUrl: result.artworkUrl || artworkUrl.trim(),
          folderId: result.folderId || activeFolder.id,
          folderName: result.folderName || activeFolder.name,
          selectionMode,
          fileIds:
            selectionMode === 'files'
              ? activeEpisodeRows.map((ep) => ep.id)
              : [],
          episodeCount: result.episodeCount,
          rssFileName: result.rssFileName,
          driveFileId: result.driveFileId || undefined,
          driveFileLink: result.driveFileLink || undefined,
          driveDirectDownloadUrl: result.driveDirectDownloadUrl || undefined,
        });

        if (onFeedSaved) {
          onFeedSaved(
            {
              feedId: savedId,
              ownerId: '',
              title: result.feedTitle,
              description: feedDescription.trim(),
              author: feedAuthor.trim() || 'PodCut Studio Drive Feed',
              category: feedCategory,
              language: feedLanguage,
              artworkUrl: result.artworkUrl || artworkUrl.trim(),
              folderId: result.folderId || activeFolder.id,
              folderName: result.folderName || activeFolder.name,
              selectionMode,
              fileIds:
                selectionMode === 'files'
                  ? activeEpisodeRows.map((ep) => ep.id)
                  : [],
              episodeCount: result.episodeCount,
              rssFileName: result.rssFileName,
              driveFileId: result.driveFileId,
              driveFileLink: result.driveFileLink,
              driveDirectDownloadUrl: result.driveDirectDownloadUrl,
            },
            result
          );
        }
      } catch (fsErr) {
        console.warn('Could not persist RSS feed profile to Firestore:', fsErr);
      }
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to export RSS feed.'
      );
    } finally {
      setIsGenerating(false);
    }
  };

  const handleDownloadXml = () => {
    if (!exportResult?.xmlContent) return;
    const blob = new Blob([exportResult.xmlContent], {
      type: 'application/rss+xml;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportResult.rssFileName || 'podcast_feed.xml';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadOpml = () => {
    if (!exportResult?.driveDirectDownloadUrl) return;
    const opmlXml = buildOpmlXml({
      title: exportResult.feedTitle,
      ownerName: feedAuthor.trim() || 'PodCut Studio',
      feeds: [
        {
          title: exportResult.feedTitle,
          description: feedDescription.trim(),
          xmlUrl: exportResult.driveDirectDownloadUrl,
          htmlUrl:
            exportResult.driveFileLink ||
            (exportResult.folderId
              ? `https://drive.google.com/drive/folders/${exportResult.folderId}`
              : undefined),
          category: feedCategory,
        },
      ],
    });
    const baseName = (exportResult.rssFileName || 'podcast_feed').replace(
      /\.xml$/i,
      ''
    );
    triggerOpmlDownload(opmlXml, `${baseName}.opml`);
  };

  const handleCopyText = async (text: string, type: 'url' | 'xml') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(type);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setErrorMsg('Clipboard copy was blocked by your browser.');
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-[#0d031c]/90 backdrop-blur-sm overflow-y-auto overscroll-contain p-2.5 sm:p-4">
      <div className="mx-auto my-2 sm:my-6 w-full max-w-4xl rounded-2xl bg-[#2e1450] border border-[#6b35b3] shadow-2xl overflow-x-hidden">
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-4 bg-[#230e40] border-b border-[#532b88] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-amber-500/15 border border-amber-500/40 flex items-center justify-center text-amber-400 shrink-0">
              <Rss className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-purple-50 break-words">
                Export Google Drive Folder or Files to Custom RSS Feed
              </h3>
              <p className="text-xs text-purple-200/80 break-words">
                Build a standard RSS 2.0 + iTunes podcast XML feed directly from your Drive audio library.
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-purple-200 hover:text-purple-50 hover:bg-[#3b1b66] transition-colors shrink-0"
            title="Close RSS Builder"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-4 sm:p-6 space-y-5">
          {errorMsg && (
            <div className="px-4 py-2.5 rounded-lg bg-red-950/60 border border-red-700/70 text-xs text-red-200 flex items-center justify-between gap-3">
              <span>{errorMsg}</span>
              <button
                onClick={() => setErrorMsg(null)}
                className="text-red-300 underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Section 1: Source Folder & Mode */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-6 p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3">
              <div className="text-xs font-semibold text-purple-100 flex items-center gap-2">
                <FolderOpen className="w-4 h-4 text-amber-400" />
                Source Google Drive Folder
              </div>

              <select
                value={activeFolder?.id || ''}
                onChange={(e) => void handleSwitchFolder(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-100 focus:outline-none focus:border-amber-500/60"
              >
                {!activeFolder && (
                  <option value="">Choose a Google Drive folder...</option>
                )}
                {activeFolder &&
                  !folders.some((f) => f.id === activeFolder.id) && (
                    <option value={activeFolder.id}>{activeFolder.name}</option>
                  )}
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={folderInputUrl}
                  onChange={(e) => setFolderInputUrl(e.target.value)}
                  placeholder="Or paste another Drive Folder URL / ID..."
                  className="flex-1 px-3 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-100 placeholder:text-purple-300/50 focus:outline-none focus:border-amber-500/60"
                />
                <button
                  type="button"
                  onClick={() => void handleLoadPastedFolder()}
                  className="px-3 py-1.5 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] border border-[#6b35b3] text-xs font-semibold text-purple-100 whitespace-nowrap"
                >
                  Load
                </button>
              </div>
            </div>

            <div className="lg:col-span-6 p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3">
              <div className="text-xs font-semibold text-purple-100">
                Episode Selection Scope
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSelectionMode('folder')}
                  className={`px-3 py-2.5 rounded-lg border text-left transition-colors ${
                    selectionMode === 'folder'
                      ? 'bg-[#2e1450] border-amber-500 text-amber-300'
                      : 'bg-[#230e40] border-[#532b88] text-purple-200/80 hover:text-purple-50'
                  }`}
                >
                  <div className="text-xs font-semibold">Entire Folder</div>
                  <div className="text-[11px] opacity-80">
                    All audio files ({episodes.length})
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectionMode('files')}
                  className={`px-3 py-2.5 rounded-lg border text-left transition-colors ${
                    selectionMode === 'files'
                      ? 'bg-[#2e1450] border-amber-500 text-amber-300'
                      : 'bg-[#230e40] border-[#532b88] text-purple-200/80 hover:text-purple-50'
                  }`}
                >
                  <div className="text-xs font-semibold">Specific Files</div>
                  <div className="text-[11px] opacity-80 tabular-nums">
                    {episodes.filter((e) => e.checked).length} checked
                  </div>
                </button>
              </div>
              <div className="text-[11px] text-purple-200/70">
                {selectionMode === 'folder'
                  ? 'Rebuilding this saved feed later automatically picks up new audio dropped into this Drive folder.'
                  : 'Only your specifically checked audio files below will be included in the feed.'}
              </div>
            </div>
          </div>

          {/* Section 2: Feed Metadata */}
          <div className="p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3">
            <div className="text-xs font-semibold text-purple-100">
              Podcast RSS Channel Metadata
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[11px] font-mono text-purple-200/75 block">
                  Feed Title
                </label>
                <input
                  type="text"
                  value={feedTitle}
                  onChange={(e) => setFeedTitle(e.target.value)}
                  placeholder="My Custom Podcast Feed"
                  className="w-full px-3 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500/60"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-mono text-purple-200/75 block">
                  Author / Host Name
                </label>
                <input
                  type="text"
                  value={feedAuthor}
                  onChange={(e) => setFeedAuthor(e.target.value)}
                  placeholder="PodCut Studio"
                  className="w-full px-3 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500/60"
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <label className="text-[11px] font-mono text-purple-200/75 block">
                  Feed Description
                </label>
                <input
                  type="text"
                  value={feedDescription}
                  onChange={(e) => setFeedDescription(e.target.value)}
                  placeholder="Ad-free episodes synced from my Google Drive..."
                  className="w-full px-3 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500/60"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-mono text-purple-200/75 block">
                  iTunes Category
                </label>
                <select
                  value={feedCategory}
                  onChange={(e) => setFeedCategory(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-100 focus:outline-none focus:border-amber-500/60"
                >
                  {ITUNES_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1 col-span-1">
                  <label className="text-[11px] font-mono text-purple-200/75 block">
                    Language
                  </label>
                  <input
                    type="text"
                    value={feedLanguage}
                    onChange={(e) => setFeedLanguage(e.target.value)}
                    placeholder="en-us"
                    className="w-full px-2.5 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-50 font-mono focus:outline-none focus:border-amber-500/60"
                  />
                </div>
                <div className="space-y-1 col-span-2">
                  <label className="text-[11px] font-mono text-purple-200/75 block">
                    Cover Art URL (optional · auto-detects cover.jpg or directory art)
                  </label>
                  <div className="flex items-center gap-2">
                    <ShowArtworkThumb
                      showName={feedTitle || activeFolder?.name}
                      explicitUrl={artworkUrl}
                      size="sm"
                      fallbackKind="rss"
                    />
                    <input
                      type="url"
                      value={artworkUrl}
                      onChange={(e) => setArtworkUrl(e.target.value)}
                      placeholder="https://... or leave blank for auto show cover"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#230e40] border border-[#532b88] text-xs text-purple-50 focus:outline-none focus:border-amber-500/60"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Section 3: Episodes List (Checkboxes, Order, Custom Titles) */}
          <div className="p-4 rounded-xl bg-[#17072b] border border-[#532b88] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs font-semibold text-purple-100 flex items-center gap-2">
                <FileAudio className="w-4 h-4 text-amber-400" />
                Episodes Included in Feed ({activeEpisodeRows.length} of{' '}
                {episodes.length})
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-purple-300/60 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={episodeSearch}
                    onChange={(e) => setEpisodeSearch(e.target.value)}
                    placeholder="Filter files..."
                    className="pl-7 pr-2.5 py-1 rounded bg-[#230e40] border border-[#532b88] text-xs text-purple-100 placeholder:text-purple-300/50 w-36 focus:outline-none focus:border-amber-500/60"
                  />
                </div>

                <select
                  value={sortOrder}
                  onChange={(e) =>
                    applySort(
                      e.target.value as
                        | 'newest'
                        | 'oldest'
                        | 'name-asc'
                        | 'name-desc'
                    )
                  }
                  className="px-2.5 py-1 rounded bg-[#230e40] border border-[#532b88] text-xs text-purple-100"
                >
                  <option value="newest">Newest First</option>
                  <option value="oldest">Oldest First</option>
                  <option value="name-asc">Title A → Z</option>
                  <option value="name-desc">Title Z → A</option>
                </select>

                {selectionMode === 'files' && episodes.length > 0 && (
                  <div className="flex items-center gap-1.5 text-xs font-mono">
                    <button
                      type="button"
                      onClick={() =>
                        setEpisodes((prev) =>
                          prev.map((ep) => ({ ...ep, checked: true }))
                        )
                      }
                      className="text-amber-400 hover:underline"
                    >
                      All
                    </button>
                    <span className="text-purple-300/40">·</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEpisodes((prev) =>
                          prev.map((ep) => ({ ...ep, checked: false }))
                        )
                      }
                      className="text-purple-200/75 hover:underline"
                    >
                      None
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto space-y-2 pr-1">
              {isLoadingFolder ? (
                <div className="p-6 text-center text-xs font-mono text-purple-200/75 flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                  Loading audio files from Drive folder...
                </div>
              ) : filteredEpisodes.length === 0 ? (
                <div className="p-6 text-center text-xs text-purple-200/70 border border-dashed border-[#532b88] rounded-lg">
                  {episodes.length === 0
                    ? 'No supported audio files (.mp3, .wav, .m4a, .ogg, .aac) found in this folder.'
                    : 'No episodes match your filter.'}
                </div>
              ) : (
                filteredEpisodes.map((ep) => {
                  const fullIndex = episodes.findIndex((x) => x.id === ep.id);
                  const included = selectionMode === 'folder' || ep.checked;
                  return (
                    <div
                      key={ep.id}
                      className={`p-2.5 rounded-lg border flex flex-wrap items-center gap-2.5 transition-colors ${
                        included
                          ? 'bg-[#230e40] border-[#6b35b3]'
                          : 'bg-[#230e40]/40 border-[#532b88]/60 opacity-60'
                      }`}
                    >
                      {selectionMode === 'files' && (
                        <input
                          type="checkbox"
                          checked={ep.checked}
                          onChange={() =>
                            setEpisodes((prev) =>
                              prev.map((row) =>
                                row.id === ep.id
                                  ? { ...row, checked: !row.checked }
                                  : row
                              )
                            )
                          }
                          className="accent-amber-500 cursor-pointer shrink-0"
                        />
                      )}

                      <div className="flex-1 min-w-[200px] space-y-1">
                        <input
                          type="text"
                          value={ep.customTitle}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEpisodes((prev) =>
                              prev.map((row) =>
                                row.id === ep.id
                                  ? { ...row, customTitle: val }
                                  : row
                              )
                            );
                          }}
                          className="w-full px-2 py-1 rounded bg-[#17072b] border border-[#532b88] text-xs font-medium text-purple-50 focus:outline-none focus:border-amber-500/60"
                          title="Episode title inside RSS XML"
                        />
                        <div className="text-[11px] font-mono text-purple-200/65 flex flex-wrap items-center gap-2 tabular-nums">
                          <span className="truncate max-w-[240px]">
                            {ep.name}
                          </span>
                          <span>·</span>
                          <span>
                            {(ep.sizeBytes / (1024 * 1024)).toFixed(2)} MB
                          </span>
                          {ep.modifiedTime && (
                            <>
                              <span>·</span>
                              <span>
                                {new Date(ep.modifiedTime).toLocaleDateString()}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => moveEpisode(fullIndex, -1)}
                          disabled={fullIndex <= 0}
                          className="p-1.5 rounded bg-[#2e1450] hover:bg-[#3b1b66] disabled:opacity-30 border border-[#532b88] text-purple-200"
                          title="Move episode up"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveEpisode(fullIndex, 1)}
                          disabled={fullIndex >= episodes.length - 1}
                          className="p-1.5 rounded bg-[#2e1450] hover:bg-[#3b1b66] disabled:opacity-30 border border-[#532b88] text-purple-200"
                          title="Move episode down"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Section 4: Drive Hosting & Sharing Options */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 rounded-xl bg-[#17072b] border border-[#532b88] space-y-2">
              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div>
                  <div className="text-xs font-semibold text-purple-100">
                    Save generated .xml directly to Google Drive
                  </div>
                  <div className="text-[11px] text-purple-200/70">
                    Stores your feed XML in Drive for direct podcast app URL subscription.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={saveXmlToDrive}
                  onChange={(e) => setSaveXmlToDrive(e.target.checked)}
                  className="w-4 h-4 mt-0.5 accent-amber-500 cursor-pointer shrink-0"
                />
              </label>

              {saveXmlToDrive && (
                <select
                  value={saveLocation}
                  onChange={(e) =>
                    setSaveLocation(
                      e.target.value as 'library-rss-folder' | 'source-folder'
                    )
                  }
                  className="w-full px-2.5 py-1.5 rounded bg-[#230e40] border border-[#532b88] text-xs text-purple-100"
                >
                  <option value="library-rss-folder">
                    Save in /{outputFolderName}/RSS Feeds (Recommended)
                  </option>
                  <option value="source-folder">
                    Save inside Source Folder (fallback to RSS Feeds if read-only)
                  </option>
                </select>
              )}
            </div>

            <label className="p-3.5 rounded-xl bg-[#17072b] border border-[#532b88] flex items-start justify-between gap-3 cursor-pointer">
              <div>
                <div className="text-xs font-semibold text-purple-100 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-emerald-400" />
                  Attempt &ldquo;Anyone with the link&rdquo; sharing
                </div>
                <div className="text-[11px] text-purple-200/70">
                  Sets public link access on app-created audio &amp; XML files so external podcast players can stream enclosures without login.
                </div>
              </div>
              <input
                type="checkbox"
                checked={makeFilesPublic}
                onChange={(e) => setMakeFilesPublic(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-amber-500 cursor-pointer shrink-0"
              />
            </label>
          </div>

          {/* Generated Result Card */}
          {exportResult && (
            <div className="p-4 rounded-xl bg-[#230e40] border border-emerald-500/50 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-mono text-emerald-400">
                    RSS 2.0 + iTunes Feed Ready
                  </div>
                  <div className="text-sm font-semibold text-purple-50">
                    {exportResult.rssFileName} · {exportResult.episodeCount}{' '}
                    episode{exportResult.episodeCount === 1 ? '' : 's'}
                    {exportResult.savedFolderLabel
                      ? ` · ${exportResult.savedFolderLabel}`
                      : ''}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadXml}
                    className="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-[#0c1d17] font-semibold text-xs flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Download .xml
                  </button>

                  {exportResult.driveDirectDownloadUrl && (
                    <button
                      type="button"
                      onClick={handleDownloadOpml}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-[#140526] font-semibold text-xs flex items-center gap-1.5"
                      title="Download an OPML 2.0 subscription file referencing this feed URL"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download .opml
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(exportResult.xmlContent, 'xml')
                    }
                    className="px-3 py-1.5 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                  >
                    {copiedKey === 'xml' ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedKey === 'xml' ? 'Copied XML' : 'Copy XML'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowXmlPreview((v) => !v)}
                    className="px-3 py-1.5 rounded-lg bg-[#17072b] hover:bg-[#2e1450] border border-[#532b88] text-xs text-purple-200 flex items-center gap-1.5"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    {showXmlPreview ? 'Hide XML' : 'Preview XML'}
                  </button>
                </div>
              </div>

              {exportResult.driveDirectDownloadUrl && (
                <div className="p-3 rounded-lg bg-[#17072b] border border-[#532b88] space-y-2">
                  <div className="text-[11px] font-mono text-purple-200/75">
                    Direct Google Drive Feed URL (for RSS / podcast players):
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      readOnly
                      value={exportResult.driveDirectDownloadUrl}
                      className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded bg-[#230e40] border border-[#532b88] text-xs font-mono text-emerald-300"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopyText(
                          exportResult.driveDirectDownloadUrl || '',
                          'url'
                        )
                      }
                      className="px-3 py-1.5 rounded bg-[#3b1b66] hover:bg-[#4e2585] border border-[#6b35b3] text-xs font-semibold text-purple-100 flex items-center gap-1.5"
                    >
                      {copiedKey === 'url' ? (
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      {copiedKey === 'url' ? 'Copied' : 'Copy Feed URL'}
                    </button>
                    {exportResult.driveFileLink && (
                      <a
                        href={exportResult.driveFileLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3 py-1.5 rounded bg-[#2e1450] hover:bg-[#3b1b66] border border-[#6b35b3] text-xs text-purple-100 flex items-center gap-1.5"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open in Drive
                      </a>
                    )}
                  </div>
                </div>
              )}

              {exportResult.shareWarnings &&
                exportResult.shareWarnings.length > 0 && (
                  <div className="p-3 rounded-lg bg-amber-950/35 border border-amber-500/40 text-xs text-amber-200 space-y-1">
                    <div className="font-semibold flex items-center gap-1.5 text-amber-300">
                      <ShieldAlert className="w-4 h-4 shrink-0" />
                      Manual Google Drive Sharing Needed for{' '}
                      {exportResult.shareWarnings.length} Pre-Existing Audio File
                      {exportResult.shareWarnings.length === 1 ? '' : 's'}
                    </div>
                    <p className="text-[11px] text-amber-100/85">
                      Google&rsquo;s read-only permission prevents apps from changing sharing settings on files uploaded outside PodCut Studio. Set the source folder (or these files) to &ldquo;Anyone with the link &rarr; Viewer&rdquo; inside Google Drive so third-party podcast apps can stream enclosures:
                    </p>
                    <div className="text-[11px] font-mono text-amber-300/90 truncate">
                      {exportResult.shareWarnings
                        .slice(0, 4)
                        .map((w) => w.fileName)
                        .join(', ')}
                      {exportResult.shareWarnings.length > 4
                        ? ` (+${exportResult.shareWarnings.length - 4} more)`
                        : ''}
                    </div>
                  </div>
                )}

              {showXmlPreview && (
                <pre className="p-3 rounded-lg bg-[#110421] border border-[#532b88] text-[11px] font-mono text-purple-200 overflow-x-auto max-h-56">
                  {exportResult.xmlContent}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="px-6 py-4 bg-[#230e40] border-t border-[#532b88] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="text-xs text-purple-200/75 font-mono tabular-nums">
            {activeEpisodeRows.length} episode
            {activeEpisodeRows.length === 1 ? '' : 's'} ready ·{' '}
            {selectionMode === 'folder' ? 'Folder Mode' : 'Picked Files Mode'}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg bg-[#3b1b66] hover:bg-[#4e2585] border border-[#6b35b3] text-xs font-medium text-purple-100"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => void handleGenerateRss()}
              disabled={isGenerating || activeEpisodeRows.length === 0}
              className="px-5 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-[#140526] font-semibold text-xs flex items-center gap-2 transition-colors"
            >
              {isGenerating ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : saveXmlToDrive ? (
                <HardDrive className="w-4 h-4" />
              ) : (
                <Rss className="w-4 h-4" />
              )}
              <span>
                {isGenerating
                  ? 'Building RSS XML...'
                  : saveXmlToDrive
                    ? editingFeed
                      ? 'Update RSS Feed & Save to Drive'
                      : 'Generate RSS & Save to Drive'
                    : 'Generate Custom RSS XML'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
