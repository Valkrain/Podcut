export type AiModelMode = 'balanced' | 'flash-lite' | 'groq';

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

export interface ServerPipelineJobState {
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
  networkName?: string;
  artworkUrl?: string;
  hasCustomShowName?: boolean;
  episodeTitle: string;
  hasCustomEpisodeTitle?: boolean;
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
}

export interface FinalAdReviewServerItem {
  itemId: string;
  source: 'signature' | 'ai';
  category: string;
  label: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  confidence: number;
  reason: string;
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
  signatureId?: string;
  clipStartSec?: number;
  clipEndSec?: number;
  startOffsetSec?: number;
  endOffsetSec?: number;
  previewWavPath?: string;
}

export interface DriveWorkspaceHierarchy {
  rootFolderId: string;
  rootFolderLink: string;
  showName: string;
  showFolderId: string;
  showFolderLink: string;
  transcriptShowFolderId: string;
  transcriptShowFolderLink: string;
  adSignaturesShowFolderId: string;
  adSignaturesShowFolderLink: string;
}

export interface VerifiedAdSegment {
  category: string;
  label: string;
  startTime: number;
  endTime: number;
  reason: string;
  signatureId?: string;
  confidence?: number;
  manuallyNudged?: boolean;
}

export interface PendingJobContext {
  createdAtMs: number;
  lastTouchedMs: number;
  job: ServerPipelineJobState;
  accessToken: string;
  firebaseIdToken?: string;
  targetFolderId: string;
  outputFolderName: string;
  tmpInputPath: string;
  tmpFilesToClean: string[];
  safePrefix: string;
  audioBuffer: Buffer;
  mimeType: string;
  totalDurationSec: number;
  scanPcmWavBuf: Buffer | null;
  stage3AdReviewItems: FinalAdReviewServerItem[];
  driveHierarchy: DriveWorkspaceHierarchy;
  driveHierarchyCreated?: boolean;
  showNameNeedsIntroFallback?: boolean;
  networkName?: string;
  artworkUrl?: string;
  coverJpgPath?: string;
  sourceAudioPath?: string;
  verifiedAdSegments: VerifiedAdSegment[];
  candidateClipsCount: number;
  candidateDurationSec: number;
  stage1MatchedCount: number;
  learnedSignaturesCount: number;
  finalCleanAudioDriveId?: string;
  aiModelMode?: AiModelMode;
  pass1Checkpoint?: {
    chunkKey: string;
    completedIndices: number[];
    candidates: Array<{
      startSec: number;
      endSec: number;
      confidence: number;
      reason: string;
      clipStartSec: number;
      clipEndSec: number;
      startOffsetSec: number;
      endOffsetSec: number;
    }>;
    debugMappings: string[];
  };
}

export interface ServerAdSignature {
  signatureId: string;
  ownerId: string;
  showName: string;
  networkName?: string;
  label: string;
  category: string;
  durationSec: number;
  fingerprintHash: string;
  headFingerprint: string;
  tailFingerprint: string;
  fullFingerprint: string;
  hitCount: number;
  sourceType: 'stage3-auto' | 'manual-ui';
  driveSignatureFileLink?: string;
  createdAtRaw?: unknown;
  matchTier?: 'same-show' | 'same-network' | 'global';
}

export interface RssXmlEpisodeInput {
  fileId: string;
  fileName: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  modifiedTime: string;
  description: string;
  durationSec?: number;
}
