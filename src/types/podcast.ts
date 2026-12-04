export type SegmentCategory =
  | 'pre-roll-ad'
  | 'mid-roll-ad'
  | 'post-roll-ad'
  | 'intro-music'
  | 'outro-music';

export interface FinalAdReviewItem {
  itemId: string;
  source: 'signature' | 'ai';
  category: SegmentCategory;
  label: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  confidence: number;
  reason: string;
  signatureId?: string;
  clipStartSec?: number;
  clipEndSec?: number;
  startOffsetSec?: number;
  endOffsetSec?: number;
  signedPreviewUrl: string;
  selectedForCut?: boolean;
  saveAsSignature?: boolean;
  firstAdWords?: string;
  lastAdWords?: string;
  originalStartSec?: number;
  originalEndSec?: number;
}

export type ActiveTab = 'drive-batch' | 'signatures' | 'rss';

export interface DriveFileInfo {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modifiedTime?: string;
}

export interface DriveFolderInfo {
  id: string;
  name: string;
}

export interface PodcastPipelineJob {
  jobId: string;
  ownerId: string;
  inputType: 'url' | 'drive';
  sourceUrl: string;
  driveFileId?: string;
  status:
    | 'queued'
    | 'running'
    | 'awaiting_ad_review'
    | 'completed'
    | 'failed'
    | 'cancelled';
  stage: string;
  showName?: string;
  episodeTitle: string;
  originalFileName?: string;
  saveOriginalToDrive: boolean;
  cleanDriveFileId?: string;
  cleanDriveFileLink?: string;
  cleanFileName?: string;
  originalDriveFileId?: string;
  originalDriveFileLink?: string;
  transcriptDriveFileId?: string;
  transcriptDriveFileLink?: string;
  showDriveFolderLink?: string;
  adSignaturesDriveFolderLink?: string;
  originalDurationSec?: number;
  cleanDurationSec?: number;
  strippedSeconds?: number;
  adReviewPendingCount?: number;
  removedAdTimestamps?: string[];
  stage3WindowMappings?: string[];
  candidateClipsCount?: number;
  candidateDurationSec?: number;
  stage1MatchedCount?: number;
  learnedSignaturesCount?: number;
  tokenSavingsPct?: number;
  estimatedTokensUsed?: number;
  estimatedFullFileTokens?: number;
  errorMessage?: string;
  recoveryAvailable?: boolean;
  approvalRequired?: boolean;
  pendingApprovalCount?: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AdSignature {
  signatureId: string;
  ownerId: string;
  showName: string;
  label: string;
  category: SegmentCategory;
  durationSec: number;
  fingerprintHash: string;
  headFingerprint: string;
  tailFingerprint: string;
  fullFingerprint: string;
  hitCount: number;
  sourceType: 'stage3-auto' | 'manual-ui';
  driveSignatureFileLink?: string;
  lastMatchedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type RssSelectionMode = 'folder' | 'files';

export interface CustomRssFeed {
  feedId: string;
  ownerId: string;
  title: string;
  description: string;
  author: string;
  category: string;
  language: string;
  artworkUrl?: string;
  folderId: string;
  folderName: string;
  selectionMode: RssSelectionMode;
  fileIds?: string[];
  episodeCount: number;
  rssFileName: string;
  driveFileId?: string;
  driveFileLink?: string;
  driveDirectDownloadUrl?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface RssExportEpisodeInfo {
  fileId: string;
  fileName: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  modifiedTime: string;
  description: string;
  durationSec?: number;
}

export interface RssExportResult {
  success: boolean;
  feedTitle: string;
  folderId: string;
  folderName: string;
  selectionMode: RssSelectionMode;
  rssFileName: string;
  episodeCount: number;
  episodes: RssExportEpisodeInfo[];
  artworkUrl?: string;
  xmlContent: string;
  driveFileId?: string;
  driveFileLink?: string;
  driveDirectDownloadUrl?: string;
  savedFolderLabel?: string;
  xmlPublicAccessGranted?: boolean;
  publicEpisodeCount?: number;
  shareWarnings?: Array<{
    fileId: string;
    fileName: string;
    reason: string;
  }>;
}

export const CATEGORY_META: Record<
  SegmentCategory,
  {
    shortLabel: string;
    fullLabel: string;
    group: 'network-ads' | 'theme-music';
    colorHex: string;
    fillRgba: string;
    borderHex: string;
    textClass: string;
    dotClass: string;
  }
> = {
  'pre-roll-ad': {
    shortLabel: 'Pre-Roll Ad',
    fullLabel: 'Pre-Roll Network Ad',
    group: 'network-ads',
    colorHex: '#ef4444',
    fillRgba: 'rgba(239, 68, 68, 0.24)',
    borderHex: '#f87171',
    textClass: 'text-red-400',
    dotClass: 'bg-red-500',
  },
  'mid-roll-ad': {
    shortLabel: 'Mid-Roll Ad',
    fullLabel: 'Mid-Roll Sponsor Spot',
    group: 'network-ads',
    colorHex: '#f97316',
    fillRgba: 'rgba(249, 115, 22, 0.24)',
    borderHex: '#fb923c',
    textClass: 'text-orange-400',
    dotClass: 'bg-orange-500',
  },
  'post-roll-ad': {
    shortLabel: 'Post-Roll Ad',
    fullLabel: 'Post-Roll Network Ad',
    group: 'network-ads',
    colorHex: '#e11d48',
    fillRgba: 'rgba(225, 29, 72, 0.24)',
    borderHex: '#fb7185',
    textClass: 'text-rose-400',
    dotClass: 'bg-rose-500',
  },
  'intro-music': {
    shortLabel: 'Intro Theme',
    fullLabel: 'Intro Theme Music',
    group: 'theme-music',
    colorHex: '#6366f1',
    fillRgba: 'rgba(99, 102, 241, 0.25)',
    borderHex: '#818cf8',
    textClass: 'text-indigo-300',
    dotClass: 'bg-indigo-400',
  },
  'outro-music': {
    shortLabel: 'Outro Theme',
    fullLabel: 'Outro Theme Music',
    group: 'theme-music',
    colorHex: '#a855f7',
    fillRgba: 'rgba(168, 85, 247, 0.25)',
    borderHex: '#c084fc',
    textClass: 'text-purple-300',
    dotClass: 'bg-purple-400',
  },
};
