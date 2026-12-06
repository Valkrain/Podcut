export type SegmentCategory =
  | 'pre-roll-ad'
  | 'mid-roll-ad'
  | 'post-roll-ad'
  | 'intro-music'
  | 'outro-music';

export type BookendCueMode =
  | 'entry_and_exit'
  | 'shared_both'
  | 'entry_only'
  | 'exit_only';

export function getBookendRoleFromLabel(
  label?: string | null
): 'entry' | 'exit' | 'both' | null {
  const raw = String(label || '').trim();
  if (/^\[BOOKEND_ENTRY\]/i.test(raw)) return 'entry';
  if (/^\[BOOKEND_EXIT\]/i.test(raw)) return 'exit';
  if (/^\[BOOKEND_BOTH\]/i.test(raw)) return 'both';
  return null;
}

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
  learnBookendCues?: boolean;
  bookendCueMode?: BookendCueMode;
  bookendCueWindowSec?: number;
  beforeAdWords?: string;
  firstAdWords?: string;
  lastAdWords?: string;
  afterAdWords?: string;
  startEdgeQuality?: 'clean-pause' | 'tight-review';
  endEdgeQuality?: 'clean-pause' | 'tight-review';
  startEdgeNote?: string;
  endEdgeNote?: string;
  nearbyStartPauses?: number[];
  nearbyEndPauses?: number[];
  isBackToBackSpot?: boolean;
  manuallyNudged?: boolean;
  originalStartSec?: number;
  originalEndSec?: number;
}

export type ActiveTab = 'drive-batch' | 'signatures' | 'rss';

export type AiModelMode = 'balanced' | 'flash-lite' | 'groq';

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

export type PipelinePhaseKey =
  | 'ingest'
  | 'stage1'
  | 'stage2'
  | 'stage3'
  | 'stage4';

export interface JobLiveProgress {
  phase: PipelinePhaseKey;
  percent: number;
  subLabel: string;
  detail?: string;
  waitingOn?: string;
  subCurrent?: number;
  subTotal?: number;
  hitsFound?: number;
  phaseStartedAt?: number;
  jobStartedAt?: number;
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
  progress?: JobLiveProgress;
  showName?: string;
  artworkUrl?: string;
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
  isHighDemandError?: boolean;
  retryScheduledAt?: number;
  retryAttemptCount?: number;
  approvalRequired?: boolean;
  pendingApprovalCount?: number;
  aiModelMode?: AiModelMode;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AdSignature {
  signatureId: string;
  ownerId: string;
  showName: string;
  networkName?: string;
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

export type SignatureBoundaryStatus =
  | 'crisp'
  | 'needs-trim'
  | 'incomplete-start'
  | 'incomplete-end'
  | 'incomplete-both'
  | 'not-an-ad'
  | 'no-audio';

export interface SignatureAuditInspection {
  signatureId: string;
  showName: string;
  label: string;
  category: SegmentCategory;
  durationSec: number;
  hitCount: number;
  hasAudio: boolean;
  isV2Fingerprint: boolean;
  driveSignatureFileLink?: string;
  sponsorOrJingleName: string;
  suggestedCleanLabel: string;
  transcriptStart: string;
  transcriptEnd: string;
  fullSummary: string;
  hasMissingBeginning: boolean;
  hasMissingEnding: boolean;
  hasConversationBleedStart: boolean;
  hasConversationBleedEnd: boolean;
  recommendedTrimStartSec: number;
  recommendedTrimEndSec: number;
  trimmedDurationSec: number;
  boundaryStatus: SignatureBoundaryStatus;
  boundaryNotes: string;
  confidence: number;
}

export interface SignatureDuplicateGroup {
  groupId: string;
  groupTitle: string;
  keepSignatureId: string;
  removeSignatureIds: string[];
  reason: string;
  combinedHitCount: number;
  audioVerified: boolean;
}

export interface SignatureAuditSummary {
  totalChecked: number;
  withAudioCount: number;
  duplicateGroupsCount: number;
  duplicatesToRemoveCount: number;
  needsTrimCount: number;
  incompleteCount: number;
  crispCount: number;
}

export interface SignatureAuditReport {
  sessionId: string;
  previewExp: string;
  previewSig: string;
  summary: SignatureAuditSummary;
  inspections: SignatureAuditInspection[];
  duplicateGroups: SignatureDuplicateGroup[];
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

export interface RssFeedEpisodeCandidate {
  id: string;
  title: string;
  audioUrl: string;
  pubDate?: string;
  publishedAtMs?: number;
  durationSec?: number;
  durationLabel?: string;
  episodeNumber?: string;
  seasonNumber?: string;
  summary?: string;
  mimeType?: string;
  byteLength?: number;
}

export interface InspectedRssFeedResult {
  feedUrl: string;
  showName: string;
  feedDescription?: string;
  artworkUrl?: string;
  totalItemCount: number;
  episodes: RssFeedEpisodeCandidate[];
}

export interface SavedSourceFeed {
  sourceFeedId: string;
  ownerId: string;
  feedUrl: string;
  showName: string;
  feedDescription?: string;
  artworkUrl?: string;
  episodeCount: number;
  processedEpisodeIds?: string[];
  lastBrowsedAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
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
