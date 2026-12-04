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
  showName?: string;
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
  approvalRequired?: boolean;
  pendingApprovalCount?: number;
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
  firstAdWords?: string;
  lastAdWords?: string;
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
  verifiedAdSegments: VerifiedAdSegment[];
  candidateClipsCount: number;
  candidateDurationSec: number;
  stage1MatchedCount: number;
  learnedSignaturesCount: number;
  finalCleanAudioDriveId?: string;
}

export interface ServerAdSignature {
  signatureId: string;
  ownerId: string;
  showName: string;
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
