import type { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  embedCoverArtAndTagsIntoMp3,
  lookupShowArtworkUrlFromItunes,
  resolveCohesiveShowArtwork,
} from './artwork.ts';
import {
  ensureNestedDriveWorkspaceHierarchy,
  getOrCreateDriveOutputFolder,
  sanitizeDriveEntryName,
  sortDriveFolderCandidates,
  uploadBufferToGoogleDrive,
  upsertBufferToGoogleDrive,
} from './drive.ts';
import {
  BUILT_IN_BOOKEND_CUES,
  resolveBuiltInCueWavPath,
} from './builtInCues/builtInBookendCues.ts';
import {
  extractServerPcmAcousticFingerprint,
  formatBookendRolePrefix,
  getSignatureBookendRole,
  scanEpisodeAgainstSavedSignatures,
  stripBookendRolePrefix,
} from './fingerprint.ts';
import {
  deleteAdSignatureRest,
  extractUidFromFirebaseJwt,
  fetchUserAdSignaturesRest,
  incrementAdSignatureHitCountRest,
  saveOrDeduplicateAdSignatureRest,
  syncJobToFirestoreRest,
} from './firestore.ts';
import {
  buildChunkedNonExcludedSpans,
  detectShowNameFromIntroClipWithGemini,
  detectSilenceTimestampsWithFfmpeg,
  hasGeminiApiKey,
  parseGeminiRetryAfterMs,
  refineAdEdgeByUtterancesWithGemini,
  scanAudioClipWithGeminiPass1,
  zoomBoundaryWithGeminiPass2,
} from './gemini.ts';
import { hasGroqApiKey } from './groq.ts';
import { autoUpdateSavedRssFeedsAfterCut } from './rss.ts';
import {
  trashSignatureFilesFromDrive,
  verifyCandidateSignatureBeforeSave,
} from './signatureAudit.ts';
import type {
  AiModelMode,
  FinalAdReviewServerItem,
  JobLiveProgress,
  PendingJobContext,
  PipelinePhaseKey,
  ServerAdSignature,
  ServerPipelineJobState,
} from './types.ts';
import {
  cleanupTmpFilesList,
  computeServerKeptIntervals,
  detectPauseValleysInPcmWindow,
  execFileAsync,
  extractEmbeddedAudioTagsWithFfprobe,
  formatSec,
  getExactDurationWithFfprobe,
  inferPodcastNetworkName,
  inspectPodcastRssFeed,
  isUnresolvedOrGenericShowName,
  resolveAndFetchPodcastAudioFromUrl,
  runPodcastMetadataWaterfallSteps1To3,
  signTempMediaToken,
  snapCutBoundaryToMicroSilence,
  verifyTempMediaToken,
} from './utils.ts';

const pipelineJobsMap = new Map<string, ServerPipelineJobState>();
const pendingJobsMap = new Map<string, PendingJobContext>();
const scheduledRetryTimersMap = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
const scheduledStartCallbacksMap = new Map<string, () => void>();

const PENDING_JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const SWEEP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

function cancelScheduledRetryTimer(jobId: string): void {
  const existing = scheduledRetryTimersMap.get(jobId);
  if (existing) {
    clearTimeout(existing);
    scheduledRetryTimersMap.delete(jobId);
  }
}

function applyJobProgressInMemory(
  job: ServerPipelineJobState,
  next: Partial<JobLiveProgress> & { phase: PipelinePhaseKey }
): void {
  const now = Date.now();
  const prev = job.progress;
  const changedStep =
    !prev ||
    prev.phase !== next.phase ||
    prev.waitingOn !== next.waitingOn ||
    prev.subLabel !== next.subLabel;

  job.progress = {
    phase: next.phase,
    percent: Math.max(
      0,
      Math.min(100, Math.round(next.percent ?? prev?.percent ?? 0))
    ),
    subLabel: next.subLabel ?? prev?.subLabel ?? job.stage,
    ...(next.detail !== undefined
      ? { detail: next.detail }
      : prev?.detail !== undefined
      ? { detail: prev.detail }
      : {}),
    ...(next.waitingOn !== undefined
      ? { waitingOn: next.waitingOn }
      : prev?.waitingOn !== undefined
      ? { waitingOn: prev.waitingOn }
      : {}),
    ...(typeof next.subCurrent === 'number'
      ? { subCurrent: next.subCurrent }
      : {}),
    ...(typeof next.subTotal === 'number' ? { subTotal: next.subTotal } : {}),
    hitsFound: next.hitsFound ?? prev?.hitsFound ?? 0,
    jobStartedAt: prev?.jobStartedAt ?? next.jobStartedAt ?? now,
    phaseStartedAt: changedStep ? now : prev?.phaseStartedAt ?? now,
  };
  pipelineJobsMap.set(job.jobId, { ...job });
}

function isGeminiHighDemandError(msg: string): boolean {
  const lower = String(msg || '').toLowerCase();
  return (
    lower.includes('high demand') ||
    lower.includes('unavailable') ||
    lower.includes('resource_exhausted') ||
    lower.includes('overloaded') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('quota') ||
    lower.includes('daily quota exhausted') ||
    lower.includes('per-minute') ||
    lower.includes('"code":503') ||
    lower.includes('"code":429') ||
    /\b(503|429)\b/.test(lower)
  );
}

function formatGeminiPipelineErrorForUi(errMsg: string): string {
  const raw = String(errMsg || '').trim();
  const lower = raw.toLowerCase();

  if (raw.includes('[Models tried]')) {
    return `${raw} — Paused cleanly with completed chunks and Stage 1 matches saved.`.slice(
      0,
      1000
    );
  }

  const labelEndIdx = raw.indexOf('): ');
  const stagePrefix =
    labelEndIdx > 0 && /^Stage\s+2/i.test(raw)
      ? `${raw.slice(0, labelEndIdx + 1)} — `
      : '';

  if (
    lower.includes('resource_exhausted') ||
    lower.includes('"code":429') ||
    lower.includes('free_tier_requests') ||
    lower.includes('quota')
  ) {
    const retryMs = parseGeminiRetryAfterMs(raw);
    let resetNote = '';
    if (retryMs && retryMs > 120_000) {
      const totalMins = Math.round(retryMs / 60_000);
      const hrs = Math.floor(totalMins / 60);
      const mins = totalMins % 60;
      resetNote =
        hrs > 0 ? ` (resets in ~${hrs}h ${mins}m)` : ` (resets in ~${mins}m)`;
    }
    return `${stagePrefix}Gemini free-tier quota or rate limit reached${resetNote}. Paused cleanly with completed chunks and Stage 1 matches saved — retry later or add a billing-enabled API key in Settings > Secrets.`;
  }

  if (
    lower.includes('"code":503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return `${stagePrefix}Gemini servers are experiencing temporary high demand. Paused cleanly with progress saved — tap Retry Now or Schedule Later.`;
  }

  return raw.slice(0, 1000);
}

let sweeperStarted = false;
function startTmpFileSweeper(): void {
  if (sweeperStarted) return;
  sweeperStarted = true;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [jobId, ctx] of Array.from(pendingJobsMap.entries())) {
      // Never sweep a job while a scheduled AI retry timer is waiting to fire
      if (scheduledRetryTimersMap.has(jobId)) continue;
      if (now - ctx.lastTouchedMs > PENDING_JOB_TTL_MS) {
        pendingJobsMap.delete(jobId);
        void cleanupTmpFilesList(ctx.tmpFilesToClean);
      }
    }
  }, SWEEP_INTERVAL_MS);
  timer.unref();
}

/**
 * Incorporates a manually approved ad segment into both:
 * 1) Google Drive /Ad Signatures/[Show_Name] (_ad_clip.wav + _signature.json)
 * 2) Firestore /users/{uid}/ad_signatures/{signatureId}
 * Returns true if a brand-new signature was learned (false if deduplicated).
 */
async function incorporateApprovedAdSignature(
  ctx: PendingJobContext,
  ad: {
    category: string;
    label: string;
    startTime: number;
    endTime: number;
    reason?: string;
    previewWavPath?: string;
    respectManualTrim?: boolean;
  },
  sourceType: 'stage3-auto' | 'manual-ui' = 'manual-ui'
): Promise<boolean> {
  const SCAN_SAMPLE_RATE = 8000;
  const {
    job,
    accessToken,
    firebaseIdToken,
    tmpInputPath,
    tmpFilesToClean,
    safePrefix,
    driveHierarchy,
  } = ctx;

  let pcmWavBuf = ctx.scanPcmWavBuf;
  if (!pcmWavBuf && fs.existsSync(tmpInputPath)) {
    try {
      const tmpFallbackScan = `${safePrefix}_scan_8k_fallback.wav`;
      tmpFilesToClean.push(tmpFallbackScan);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          tmpInputPath,
          '-ac',
          '1',
          '-ar',
          String(SCAN_SAMPLE_RATE),
          tmpFallbackScan,
        ],
        { timeout: 150000 }
      );
      if (fs.existsSync(tmpFallbackScan)) {
        pcmWavBuf = await fs.promises.readFile(tmpFallbackScan);
        ctx.scanPcmWavBuf = pcmWavBuf;
      }
    } catch (e) {
      console.warn('incorporateApprovedAdSignature 8k scan fallback:', e);
    }
  }

  if (!pcmWavBuf) {
    return false;
  }

  // Produce a local candidate clip WAV so Gemini can audit exact start/end edges
  // and compare ear-to-ear against existing saved signatures before saving.
  let candidateWavPath: string | null = null;
  if (ad.previewWavPath && fs.existsSync(ad.previewWavPath)) {
    candidateWavPath = ad.previewWavPath;
  } else if (fs.existsSync(tmpInputPath)) {
    try {
      const tmpCandWav = `${safePrefix}_cand_${Date.now()}_${Math.round(
        ad.startTime
      )}.wav`;
      tmpFilesToClean.push(tmpCandWav);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(ad.startTime),
          '-t',
          String(Math.max(1, Number((ad.endTime - ad.startTime).toFixed(2)))),
          '-i',
          tmpInputPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          tmpCandWav,
        ],
        { timeout: 25000 }
      );
      if (fs.existsSync(tmpCandWav)) {
        candidateWavPath = tmpCandWav;
      }
    } catch (candErr) {
      console.warn('Candidate clip slice warning:', candErr);
    }
  }

  let effectiveStartSec = ad.startTime;
  let effectiveEndSec = ad.endTime;
  let effectiveLabel = ad.label;
  let supersededSignatures: ServerAdSignature[] = [];

  const isBookendCue = getSignatureBookendRole(ad.label) !== null;

  if (!isBookendCue && candidateWavPath && (hasGeminiApiKey() || hasGroqApiKey())) {
    try {
      const existingSigs = await fetchUserAdSignaturesRest(
        job.ownerId,
        firebaseIdToken,
        driveHierarchy.showName,
        ctx.networkName || job.networkName || ''
      );
      const verdict = await verifyCandidateSignatureBeforeSave({
        accessToken,
        candidateWavPath,
        candidateStartSec: ad.startTime,
        candidateEndSec: ad.endTime,
        showName: driveHierarchy.showName,
        label: ad.label,
        category: ad.category,
        existingSignatures: existingSigs,
        tmpPrefix: `${safePrefix}_verify_${Date.now()}`,
        tmpFilesToClean,
        aiModelMode: ctx.aiModelMode || job.aiModelMode || 'balanced',
      });

      if (
        verdict.action === 'duplicate-keep-existing' &&
        verdict.matchedExistingSig
      ) {
        await incrementAdSignatureHitCountRest(
          job.ownerId,
          firebaseIdToken,
          verdict.matchedExistingSig
        );
        return false;
      }

      if (
        !ad.respectManualTrim &&
        verdict.adjustedEndSec > verdict.adjustedStartSec + 1.0
      ) {
        const totalPcmDur = Math.max(
          ad.endTime + 1,
          Math.max(0, pcmWavBuf.length - 44) / (SCAN_SAMPLE_RATE * 2)
        );
        const snappedStart = snapCutBoundaryToMicroSilence(
          pcmWavBuf,
          SCAN_SAMPLE_RATE,
          verdict.adjustedStartSec,
          totalPcmDur,
          0.25
        );
        const snappedEnd = snapCutBoundaryToMicroSilence(
          pcmWavBuf,
          SCAN_SAMPLE_RATE,
          verdict.adjustedEndSec,
          totalPcmDur,
          0.25
        );
        if (snappedEnd > snappedStart + 1.0) {
          effectiveStartSec = Number(snappedStart.toFixed(2));
          effectiveEndSec = Number(snappedEnd.toFixed(2));
        } else {
          effectiveStartSec = verdict.adjustedStartSec;
          effectiveEndSec = verdict.adjustedEndSec;
        }
      }

      if (verdict.suggestedLabel) {
        effectiveLabel = verdict.suggestedLabel;
      }

      if (
        verdict.action === 'replace-existing' &&
        verdict.supersededSignatures.length > 0
      ) {
        supersededSignatures = verdict.supersededSignatures;
      }
    } catch (verifyErr) {
      console.info(
        'Pre-save AI signature verification skipped (continuing with direct save):',
        verifyErr instanceof Error ? verifyErr.message : String(verifyErr)
      );
    }
  }

  const fp = extractServerPcmAcousticFingerprint(
    pcmWavBuf,
    SCAN_SAMPLE_RATE,
    effectiveStartSec,
    effectiveEndSec
  );

  const safeClipBase = sanitizeDriveEntryName(
    `${driveHierarchy.showName} - ${effectiveLabel} (${fp.durationSec}s)`,
    fp.fingerprintHash
  ).replace(/\s+/g, '_');

  let uploadedClipId: string | undefined;
  let uploadedClipLink: string | undefined;

  try {
    let wavBuffer: Buffer | null = null;
    const boundariesChanged =
      Math.abs(effectiveStartSec - ad.startTime) > 0.15 ||
      Math.abs(effectiveEndSec - ad.endTime) > 0.15;

    if (!boundariesChanged && candidateWavPath && fs.existsSync(candidateWavPath)) {
      wavBuffer = await fs.promises.readFile(candidateWavPath);
    } else if (fs.existsSync(tmpInputPath)) {
      const tmpAdWav = `${safePrefix}_learned_${Date.now()}_${Math.round(
        effectiveStartSec
      )}.wav`;
      tmpFilesToClean.push(tmpAdWav);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(effectiveStartSec),
          '-t',
          String(
            Math.max(
              1,
              Number((effectiveEndSec - effectiveStartSec).toFixed(2))
            )
          ),
          '-i',
          tmpInputPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          tmpAdWav,
        ],
        { timeout: 25000 }
      );
      if (fs.existsSync(tmpAdWav)) {
        wavBuffer = await fs.promises.readFile(tmpAdWav);
      }
    }

    if (wavBuffer && wavBuffer.length > 100) {
      const uploadedClip = await uploadBufferToGoogleDrive(
        accessToken,
        driveHierarchy.adSignaturesShowFolderId,
        `${safeClipBase}_ad_clip.wav`,
        'audio/wav',
        wavBuffer
      );
      uploadedClipId = uploadedClip.id;
      uploadedClipLink = uploadedClip.webViewLink;
    }
  } catch (clipUploadErr) {
    console.warn('Approved ad clip Drive upload warning:', clipUploadErr);
  }

  let driveSignatureFileLink: string | undefined;
  const cleanHash = fp.fingerprintHash
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 100);
  const signatureId = `sig-${cleanHash || Date.now()}`;

  try {
    const sigJsonBuf = Buffer.from(
      JSON.stringify(
        {
          signatureId,
          showName: driveHierarchy.showName,
          ...(ctx.networkName ? { networkName: ctx.networkName } : {}),
          label: effectiveLabel,
          category: ad.category,
          durationSec: fp.durationSec,
          fingerprintHash: fp.fingerprintHash,
          headFingerprint: fp.headFingerprint,
          tailFingerprint: fp.tailFingerprint,
          fullFingerprint: fp.fullFingerprint,
          sourceType,
          reason: ad.reason || 'Manually approved ad signature',
          ...(uploadedClipId ? { adClipDriveFileId: uploadedClipId } : {}),
          ...(uploadedClipLink
            ? { adClipDriveFileLink: uploadedClipLink }
            : {}),
          exportedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      'utf-8'
    );

    const uploadedSigJson = await uploadBufferToGoogleDrive(
      accessToken,
      driveHierarchy.adSignaturesShowFolderId,
      `${safeClipBase}_signature.json`,
      'application/json; charset=utf-8',
      sigJsonBuf
    );
    driveSignatureFileLink = uploadedSigJson.webViewLink;
  } catch (jsonUploadErr) {
    console.warn('Approved signature JSON Drive upload warning:', jsonUploadErr);
  }

  const savedNew = await saveOrDeduplicateAdSignatureRest(
    job.ownerId,
    firebaseIdToken,
    {
      showName: driveHierarchy.showName,
      ...(ctx.networkName ? { networkName: ctx.networkName } : {}),
      label: effectiveLabel,
      category: ad.category,
      durationSec: fp.durationSec,
      fingerprintHash: fp.fingerprintHash,
      headFingerprint: fp.headFingerprint,
      tailFingerprint: fp.tailFingerprint,
      fullFingerprint: fp.fullFingerprint,
      driveSignatureFileLink,
      sourceType,
    }
  );

  // If this complete new signature supersedes older partial/clipped duplicates, remove them cleanly
  if (supersededSignatures.length > 0) {
    for (const oldSig of supersededSignatures) {
      if (oldSig.signatureId === signatureId) continue;
      await deleteAdSignatureRest(
        job.ownerId,
        firebaseIdToken,
        oldSig.signatureId
      ).catch(() => {});
      await trashSignatureFilesFromDrive(accessToken, oldSig).catch(() => 0);
    }
  }

  return savedNew;
}

/**
 * Stage 4 Finalization:
 * - Snaps confirmed ad boundaries to ±350ms micro-silence
 * - Renders sample-accurate crossfaded MP3 from the canonical PCM WAV master in low RAM
 * - Verifies post-cut duration via ffprobe before uploading
 * - Upserts clean MP3 (+ optional original backup + transcript report) to Google Drive
 * - Auto-updates any matching saved Custom RSS Feeds
 */
async function finalizeStage4AndUploadToDrive(
  ctx: PendingJobContext,
  segmentsToStrip: Array<{
    category: string;
    label: string;
    startTime: number;
    endTime: number;
    reason: string;
    manuallyNudged?: boolean;
  }>,
  completionPrefixNote?: string
): Promise<void> {
  const {
    job,
    accessToken,
    firebaseIdToken,
    outputFolderName,
    tmpInputPath,
    tmpFilesToClean,
    safePrefix,
    audioBuffer,
    mimeType,
    totalDurationSec,
    driveHierarchy,
    candidateClipsCount,
    candidateDurationSec,
    stage1MatchedCount,
    learnedSignaturesCount,
  } = ctx;

  const updateProgress = async (
    patch: Partial<ServerPipelineJobState>,
    progressPatch?: Partial<JobLiveProgress> & { phase: PipelinePhaseKey }
  ): Promise<void> => {
    Object.assign(job, patch);
    if (progressPatch) {
      applyJobProgressInMemory(job, progressPatch);
    } else {
      pipelineJobsMap.set(job.jobId, { ...job });
    }
    await syncJobToFirestoreRest(job, firebaseIdToken);
  };

  const SNAP_SAMPLE_RATE = 8000;
  if (!ctx.scanPcmWavBuf && fs.existsSync(tmpInputPath)) {
    try {
      const tmpSnapWav = `${safePrefix}_snap_8k.wav`;
      tmpFilesToClean.push(tmpSnapWav);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          tmpInputPath,
          '-ac',
          '1',
          '-ar',
          String(SNAP_SAMPLE_RATE),
          tmpSnapWav,
        ],
        { timeout: 150000 }
      );
      if (fs.existsSync(tmpSnapWav)) {
        ctx.scanPcmWavBuf = await fs.promises.readFile(tmpSnapWav);
      }
    } catch (snapWavErr) {
      console.warn('Stage 4 PCM snap decode warning:', snapWavErr);
    }
  }

  // Honor EXACT Stage 3 approved/adjusted cut timestamps (zero post-approval boundary drift)
  const sortedSegments = [...segmentsToStrip]
    .sort((a, b) => a.startTime - b.startTime)
    .map((seg) => {
      const exactStart = Number(
        Math.max(0, Math.min(totalDurationSec, seg.startTime)).toFixed(3)
      );
      const exactEnd = Number(
        Math.max(exactStart, Math.min(totalDurationSec, seg.endTime)).toFixed(3)
      );
      return {
        ...seg,
        startTime: exactStart,
        endTime: exactEnd,
      };
    })
    .filter((seg) => seg.endTime > seg.startTime + 0.15);

  // Bridge only microscopic <=0.15s inter-ad slivers between back-to-back confirmed spots
  const renderStripIntervals: Array<{ startTime: number; endTime: number }> = [];
  for (const seg of sortedSegments) {
    const prev = renderStripIntervals[renderStripIntervals.length - 1];
    if (prev && seg.startTime <= prev.endTime + 0.15) {
      prev.endTime = Math.max(prev.endTime, seg.endTime);
    } else {
      renderStripIntervals.push({
        startTime: seg.startTime,
        endTime: seg.endTime,
      });
    }
  }

  const estimatedFullFileTokens = Math.max(
    32,
    Math.round(totalDurationSec * 32)
  );
  const estimatedTokensUsed =
    candidateClipsCount === 0
      ? 0
      : Math.max(16, Math.round(candidateDurationSec * 32));
  const tokenSavingsPct = Number(
    Math.max(
      0,
      Math.min(
        100,
        ((estimatedFullFileTokens - estimatedTokensUsed) /
          Math.max(1, estimatedFullFileTokens)) *
          100
      )
    ).toFixed(1)
  );

  await updateProgress(
    {
      learnedSignaturesCount,
      recoveryAvailable: false,
      approvalRequired: false,
      pendingApprovalCount: 0,
      stage:
        'Removing Ads: Applying exact approved cut timestamps & rendering crossfaded MP3',
    },
    {
      phase: 'stage4',
      percent: 88,
      subLabel:
        sortedSegments.length > 0
          ? `Probing master & cutting ${sortedSegments.length} ad segment(s)`
          : 'Verifying clean episode master',
      detail: 'Preparing FFmpeg sample-accurate render',
      waitingOn: 'FFmpeg',
      hitsFound: sortedSegments.length,
    }
  );

  // Ensure Stage 4 has a live input file on disk (recover from in-memory audioBuffer if needed)
  let renderInputPath = tmpInputPath;
  if (!fs.existsSync(renderInputPath) && audioBuffer && audioBuffer.length > 1024) {
    const recoveredSrcPath = `${safePrefix}_recovered_src.mp3`;
    tmpFilesToClean.push(recoveredSrcPath);
    await fs.promises.writeFile(recoveredSrcPath, audioBuffer);
    renderInputPath = recoveredSrcPath;
  }

  // Probe the actual decodable duration of renderInputPath so no kept slice ever seeks past EOF
  const probedRenderDur = fs.existsSync(renderInputPath)
    ? await getExactDurationWithFfprobe(renderInputPath)
    : null;
  const safeInputDurationSec =
    probedRenderDur && probedRenderDur > 1.0
      ? Math.min(totalDurationSec, probedRenderDur)
      : totalDurationSec;

  const keptIntervals = computeServerKeptIntervals(
    safeInputDurationSec,
    renderStripIntervals,
    {
      adTailPaddingSec: 0,
      completePreRollSweep: false,
    }
  )
    .map((k) => ({
      start: Math.max(0, Math.min(safeInputDurationSec, k.start)),
      end: Math.max(0, Math.min(safeInputDurationSec, k.end)),
    }))
    .filter((k) => {
      const len = k.end - k.start;
      // Drop any slice too close to EOF or shorter than 0.35s so acrossfade never sees 0 audio frames
      if (k.start >= safeInputDurationSec - 0.35) return false;
      if (len < 0.35) return false;
      // Drop microscopic <0.65s trailing dead-air slivers left after a post-roll ad right at EOF
      if (k.end >= safeInputDurationSec - 0.05 && len < 0.65) return false;
      return true;
    });

  let cleanBuffer: Buffer | null = null;
  const crossfadeOverlapSec =
    keptIntervals.length > 1 ? (keptIntervals.length - 1) * 0.03 : 0;
  const expectedCleanDuration = Number(
    Math.max(
      0,
      keptIntervals.reduce((acc, k) => acc + Math.max(0, k.end - k.start), 0) -
        crossfadeOverlapSec
    ).toFixed(1)
  );
  const expectedRemovedSec = Math.max(
    0,
    Number((totalDurationSec - expectedCleanDuration).toFixed(1))
  );

  const tmpFilterScriptPath = `${safePrefix}_filter_complex.txt`;
  const tmpCleanOutPath = `${safePrefix}_clean.mp3`;
  tmpFilesToClean.push(tmpFilterScriptPath, tmpCleanOutPath);

  const renderKeptViaPartConcat = async (): Promise<Buffer | null> => {
    const concatListPath = `${safePrefix}_concat_list.txt`;
    tmpFilesToClean.push(concatListPath);
    const partLines: string[] = [];
    for (let idx = 0; idx < keptIntervals.length; idx++) {
      const k = keptIntervals[idx];
      const dur = Math.max(
        0.1,
        Math.min(k.end - k.start, safeInputDurationSec - k.start)
      );
      if (dur < 0.15) continue;
      applyJobProgressInMemory(job, {
        phase: 'stage4',
        percent: 89 + Math.round((idx / Math.max(1, keptIntervals.length)) * 4),
        subLabel: `Rendering kept segment ${idx + 1} of ${keptIntervals.length}`,
        detail: 'Extracting crossfaded WAV slice with FFmpeg',
        waitingOn: 'FFmpeg',
        subCurrent: idx + 1,
        subTotal: keptIntervals.length,
        hitsFound: sortedSegments.length,
      });
      const partPath = `${safePrefix}_kept_${idx}.wav`;
      tmpFilesToClean.push(partPath);
      const fadeOutStart = Math.max(0, dur - 0.015).toFixed(3);
      const af =
        dur > 0.08
          ? `afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart}:d=0.015`
          : 'anull';
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          k.start.toFixed(3),
          '-t',
          dur.toFixed(3),
          '-i',
          renderInputPath,
          '-af',
          af,
          '-vn',
          '-c:a',
          'pcm_s16le',
          partPath,
        ],
        { timeout: 60000 }
      );
      if (fs.existsSync(partPath)) {
        const partStat = await fs.promises.stat(partPath);
        if (partStat.size > 1024) {
          partLines.push(`file '${partPath.replace(/'/g, "'\\''")}'`);
        }
      }
    }
    if (partLines.length === 0) return null;
    await fs.promises.writeFile(
      concatListPath,
      partLines.join('\n'),
      'utf-8'
    );
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-vn',
        '-c:a',
        'libmp3lame',
        '-q:a',
        '2',
        tmpCleanOutPath,
      ],
      { timeout: 240000, maxBuffer: 8 * 1024 * 1024 }
    );
    if (fs.existsSync(tmpCleanOutPath)) {
      const stat = await fs.promises.stat(tmpCleanOutPath);
      if (stat.size > 1024) {
        return fs.promises.readFile(tmpCleanOutPath);
      }
    }
    return null;
  };

  let ffmpegCutErrorMsg: string | null = null;
  if (keptIntervals.length > 0 && fs.existsSync(renderInputPath)) {
    applyJobProgressInMemory(job, {
      phase: 'stage4',
      percent: 90,
      subLabel:
        keptIntervals.length === 1
          ? 'Encoding clean MP3 master'
          : `Splicing & crossfading ${keptIntervals.length} segment(s)`,
      detail: 'Encoding clean MP3 with FFmpeg (libmp3lame)',
      waitingOn: 'FFmpeg',
      hitsFound: sortedSegments.length,
    });
    try {
      if (keptIntervals.length === 1) {
        const k0 = keptIntervals[0];
        const dur0 = Math.max(
          0.25,
          Math.min(k0.end - k0.start, safeInputDurationSec - k0.start)
        );
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            k0.start.toFixed(3),
            '-t',
            dur0.toFixed(3),
            '-i',
            renderInputPath,
            '-vn',
            '-c:a',
            'libmp3lame',
            '-q:a',
            '2',
            tmpCleanOutPath,
          ],
          { timeout: 180000, maxBuffer: 8 * 1024 * 1024 }
        );
      } else if (keptIntervals.length <= 24) {
        const ffmpegArgs: string[] = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
        ];
        keptIntervals.forEach((k) => {
          const dur = Math.max(
            0.25,
            Math.min(k.end - k.start, safeInputDurationSec - k.start)
          );
          ffmpegArgs.push(
            '-ss',
            k.start.toFixed(3),
            '-t',
            dur.toFixed(3),
            '-i',
            renderInputPath
          );
        });

        const filterLines: string[] = [];
        let currentLabel = '[0:a]';
        for (let idx = 1; idx < keptIntervals.length; idx++) {
          const outLabel =
            idx === keptIntervals.length - 1 ? '[outa]' : `[cf${idx}]`;
          filterLines.push(
            `${currentLabel}[${idx}:a]acrossfade=d=0.03:c1=tri:c2=tri${outLabel}`
          );
          currentLabel = outLabel;
        }

        await fs.promises.writeFile(
          tmpFilterScriptPath,
          filterLines.join(';\n'),
          'utf-8'
        );

        ffmpegArgs.push(
          '-filter_complex_script',
          tmpFilterScriptPath,
          '-map',
          '[outa]',
          '-vn',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '2',
          tmpCleanOutPath
        );

        await execFileAsync('ffmpeg', ffmpegArgs, {
          timeout: 240000,
          maxBuffer: 8 * 1024 * 1024,
        });
      } else {
        cleanBuffer = await renderKeptViaPartConcat();
      }

      if (!cleanBuffer && fs.existsSync(tmpCleanOutPath)) {
        const stat = await fs.promises.stat(tmpCleanOutPath);
        if (stat.size > 1024) {
          cleanBuffer = await fs.promises.readFile(tmpCleanOutPath);
        }
      }

      // Safety fallback: if chained acrossfade exited 0 with an empty/header-only MP3,
      // automatically re-render via safe per-part WAV extraction + concat demuxer.
      if (!cleanBuffer && keptIntervals.length > 1 && keptIntervals.length <= 24) {
        console.warn(
          `Stage 4 acrossfade produced empty output for ${job.jobId}; falling back to per-part WAV concat.`
        );
        cleanBuffer = await renderKeptViaPartConcat();
      }
    } catch (filterCutErr) {
      ffmpegCutErrorMsg =
        filterCutErr instanceof Error
          ? filterCutErr.message
          : String(filterCutErr);
      console.error('Stage 4 FFmpeg sample-accurate cut failed:', filterCutErr);
      // Also attempt per-part WAV concat fallback if chained acrossfade threw
      if (keptIntervals.length > 1 && keptIntervals.length <= 24) {
        try {
          const fallbackBuf = await renderKeptViaPartConcat();
          if (fallbackBuf && fallbackBuf.length > 1024) {
            cleanBuffer = fallbackBuf;
            ffmpegCutErrorMsg = null;
          }
        } catch (fallbackErr) {
          console.error('Stage 4 per-part concat fallback failed:', fallbackErr);
        }
      }
    }
  }

  if (!cleanBuffer && sortedSegments.length > 0 && expectedRemovedSec >= 1.0) {
    throw new Error(
      `Ad removal cutting failed before Drive upload (${
        ffmpegCutErrorMsg || 'FFmpeg did not produce a valid output MP3'
      }). Please retry Confirm & Remove.`
    );
  }

  if (!cleanBuffer) {
    cleanBuffer = audioBuffer;
  }

  let cleanDuration = expectedCleanDuration;
  if (fs.existsSync(tmpCleanOutPath)) {
    const probedCleanDur = await getExactDurationWithFfprobe(tmpCleanOutPath);
    if (probedCleanDur && probedCleanDur > 0.5) {
      cleanDuration = Number(probedCleanDur.toFixed(1));
      if (
        sortedSegments.length > 0 &&
        expectedRemovedSec >= 5.0 &&
        Math.abs(probedCleanDur - totalDurationSec) < 1.5
      ) {
        throw new Error(
          `Post-cut verification failed: expected ~${expectedRemovedSec.toFixed(
            1
          )}s removed, but rendered MP3 remained ${probedCleanDur.toFixed(
            1
          )}s (same as original ${totalDurationSec.toFixed(1)}s).`
        );
      }
    }
  }

  const strippedSeconds = Number(
    Math.max(0, totalDurationSec - cleanDuration).toFixed(1)
  );

  const cleanShowPrefix = sanitizeDriveEntryName(
    driveHierarchy.showName,
    'General Podcasts'
  );
  let rawEpTitle = (job.episodeTitle || 'Podcast Episode').replace(
    /\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i,
    ''
  );
  if (
    rawEpTitle.toLowerCase().startsWith(cleanShowPrefix.toLowerCase() + ' - ')
  ) {
    rawEpTitle = rawEpTitle.slice(cleanShowPrefix.length + 3);
  }
  const cleanEpisodeTitle = sanitizeDriveEntryName(
    rawEpTitle,
    'Podcast Episode'
  );
  const labeledBase = `${cleanShowPrefix} - ${cleanEpisodeTitle}`;
  const cleanFileName = `${labeledBase}_clean.mp3`;
  const originalBackupName = `${labeledBase}_original.mp3`;
  const transcriptFileName = `${labeledBase}_Transcript.txt`;

  let finalArtworkUrl = ctx.artworkUrl || job.artworkUrl;
  let finalCoverJpgPath = ctx.coverJpgPath;
  if (!finalCoverJpgPath || !finalArtworkUrl) {
    try {
      const artRes = await resolveCohesiveShowArtwork({
        showName: driveHierarchy.showName,
        artworkUrlHint: finalArtworkUrl,
        accessToken,
        showFolderId: driveHierarchy.showFolderId,
        sourceAudioPath: ctx.sourceAudioPath || tmpInputPath,
        safePrefix,
        tmpFilesToClean,
      });
      if (artRes.artworkUrl) finalArtworkUrl = artRes.artworkUrl;
      if (artRes.coverJpgPath) finalCoverJpgPath = artRes.coverJpgPath;
      ctx.artworkUrl = finalArtworkUrl;
      ctx.coverJpgPath = finalCoverJpgPath;
      if (finalArtworkUrl) {
        job.artworkUrl = finalArtworkUrl;
      }
    } catch (artErr) {
      console.warn('Stage 4 show artwork fallback warning:', artErr);
    }
  }

  if (fs.existsSync(tmpCleanOutPath)) {
    const taggedCleanBuffer = await embedCoverArtAndTagsIntoMp3({
      mp3Path: tmpCleanOutPath,
      coverJpgPath: finalCoverJpgPath,
      showName: cleanShowPrefix,
      episodeTitle: cleanEpisodeTitle,
      safePrefix,
      tmpFilesToClean,
    });
    if (taggedCleanBuffer && taggedCleanBuffer.length > 1024) {
      cleanBuffer = taggedCleanBuffer;
    }
  }

  await updateProgress(
    {
      stage: `Uploading "${cleanFileName}" to Google Drive "/${outputFolderName}/Shows/${driveHierarchy.showName}"`,
    },
    {
      phase: 'stage4',
      percent: 94,
      subLabel: `Uploading clean MP3 (${(cleanBuffer.length / (1024 * 1024)).toFixed(1)} MB)`,
      detail: `Saving to /${outputFolderName}/Shows/${driveHierarchy.showName}`,
      waitingOn: 'Google Drive',
      hitsFound: sortedSegments.length,
    }
  );

  const uploadedClean = await upsertBufferToGoogleDrive(
    accessToken,
    driveHierarchy.showFolderId,
    cleanFileName,
    'audio/mpeg',
    cleanBuffer
  );

  let originalDriveId: string | undefined;
  let originalDriveLink: string | undefined;

  if (job.saveOriginalToDrive) {
    await updateProgress(
      {
        stage: `Uploading backup "${originalBackupName}" to "/${outputFolderName}/Shows/${driveHierarchy.showName}"`,
      },
      {
        phase: 'stage4',
        percent: 96,
        subLabel: 'Uploading original backup MP3',
        detail: `Saving backup to /${outputFolderName}/Shows/${driveHierarchy.showName}`,
        waitingOn: 'Google Drive',
        hitsFound: sortedSegments.length,
      }
    );
    const uploadedOrig = await upsertBufferToGoogleDrive(
      accessToken,
      driveHierarchy.showFolderId,
      originalBackupName,
      mimeType || 'audio/mpeg',
      audioBuffer
    );
    originalDriveId = uploadedOrig.id;
    originalDriveLink = uploadedOrig.webViewLink;
  }

  const removedAdTimestamps = sortedSegments.map((s) =>
    `[${formatSec(s.startTime)} - ${formatSec(s.endTime)}] ${s.label}: ${
      s.reason
    }`.slice(0, 300)
  );

  let transcriptDriveId: string | undefined;
  let transcriptDriveLink: string | undefined;
  try {
    await updateProgress(
      {
        stage: `Uploading "${transcriptFileName}" to "/${outputFolderName}/Transcripts/${driveHierarchy.showName}"`,
      },
      {
        phase: 'stage4',
        percent: 98,
        subLabel: 'Saving cut log & syncing RSS feeds',
        detail: `Uploading report to /Transcripts/${driveHierarchy.showName}`,
        waitingOn: 'Google Drive',
        hitsFound: sortedSegments.length,
      }
    );
    const transcriptReportLines: string[] = [
      `PODCUT STUDIO — CLEAN PODCAST MASTER & AD-STRIPPING REPORT`,
      `========================================================================`,
      `Show Name:         ${driveHierarchy.showName}`,
      `Episode Title:     ${cleanEpisodeTitle}`,
      `Clean Audio File:  /Shows/${driveHierarchy.showName}/${cleanFileName}`,
      `Ad Signatures Dir: /Ad Signatures/${driveHierarchy.showName}`,
      `Original Runtime:  ${formatSec(totalDurationSec)} (${totalDurationSec.toFixed(1)}s)`,
      `Clean Runtime:     ${formatSec(cleanDuration)} (${cleanDuration.toFixed(1)}s)`,
      `Ads Stripped:      ${formatSec(strippedSeconds)} (${sortedSegments.length} segment(s) removed)`,
      `AI Token Savings:  ${tokenSavingsPct}% (${estimatedTokensUsed} tokens used vs ${estimatedFullFileTokens} full-file tokens)`,
      `Stage 1 Matches:   ${stage1MatchedCount} known signature(s) matched with 0 AI tokens`,
      `Learned Signatures: ${learnedSignaturesCount} new ad signature(s) saved to Firestore & Drive`,
      `------------------------------------------------------------------------`,
      ``,
      `REMOVED AD & THEME SEGMENTS (${sortedSegments.length}):`,
      ...(removedAdTimestamps.length > 0
        ? removedAdTimestamps.map((line) => `  • ${line}`)
        : ['  • None (No ads detected in episode)']),
      ``,
      `------------------------------------------------------------------------`,
      `PRESERVED CLEAN EPISODE SEGMENTS (${keptIntervals.length}):`,
      ...keptIntervals.map(
        (k, idx) =>
          `  • Part ${idx + 1}: [${formatSec(k.start)} - ${formatSec(
            k.end
          )}] Clean Spoken Episode Content (${formatSec(
            Math.max(0, k.end - k.start)
          )})`
      ),
      ``,
    ];

    const uploadedTranscript = await upsertBufferToGoogleDrive(
      accessToken,
      driveHierarchy.transcriptShowFolderId,
      transcriptFileName,
      'text/plain; charset=utf-8',
      Buffer.from(transcriptReportLines.join('\n'), 'utf-8')
    );
    transcriptDriveId = uploadedTranscript.id;
    transcriptDriveLink = uploadedTranscript.webViewLink;
  } catch (trErr) {
    console.warn('Transcript Drive upload warning:', trErr);
  }

  let rssAutoUpdatedCount = 0;
  try {
    rssAutoUpdatedCount = await autoUpdateSavedRssFeedsAfterCut(
      ctx,
      cleanDuration,
      uploadedClean.id
    );
  } catch (rssErr) {
    console.warn('Stage 4 autoUpdateSavedRssFeedsAfterCut warning:', rssErr);
  }

  const prefixLabel = completionPrefixNote ? `${completionPrefixNote} · ` : '';
  const rssNote =
    rssAutoUpdatedCount > 0
      ? ` · ${rssAutoUpdatedCount} RSS feed${rssAutoUpdatedCount === 1 ? '' : 's'} auto-updated`
      : '';

  await updateProgress(
    {
      status: 'completed',
      recoveryAvailable: false,
      approvalRequired: false,
      pendingApprovalCount: 0,
      adReviewPendingCount: 0,
      stage: `${prefixLabel}Completed · Saved to "/${outputFolderName}/Shows/${driveHierarchy.showName}" (${tokenSavingsPct}% AI tokens saved · ${stage1MatchedCount} Stage 1 auto-matched · ${learnedSignaturesCount} new signatures learned${rssNote})`.slice(
        0,
        500
      ),
      cleanDriveFileId: uploadedClean.id,
      cleanDriveFileLink: uploadedClean.webViewLink,
      cleanFileName: uploadedClean.name,
    ...(originalDriveId ? { originalDriveFileId: originalDriveId } : {}),
    ...(originalDriveLink ? { originalDriveFileLink: originalDriveLink } : {}),
    ...(transcriptDriveId ? { transcriptDriveFileId: transcriptDriveId } : {}),
    ...(transcriptDriveLink
      ? { transcriptDriveFileLink: transcriptDriveLink }
      : {}),
    showDriveFolderLink: driveHierarchy.showFolderLink,
    adSignaturesDriveFolderLink: driveHierarchy.adSignaturesShowFolderLink,
    ...(finalArtworkUrl ? { artworkUrl: finalArtworkUrl } : {}),
    originalDurationSec: totalDurationSec,
    cleanDurationSec: cleanDuration,
    strippedSeconds,
    ...(removedAdTimestamps.length > 0 ? { removedAdTimestamps } : {}),
    ...(Array.isArray(job.stage3WindowMappings) &&
    job.stage3WindowMappings.length > 0
      ? { stage3WindowMappings: job.stage3WindowMappings.slice(0, 50) }
      : {}),
    candidateClipsCount,
    candidateDurationSec,
    stage1MatchedCount,
    learnedSignaturesCount,
    tokenSavingsPct,
    estimatedTokensUsed,
    estimatedFullFileTokens,
  },
  {
    phase: 'stage4',
    percent: 100,
    subLabel: 'Completed & saved to Google Drive',
    detail: `${sortedSegments.length} ad cut(s) · ${tokenSavingsPct}% AI tokens saved`,
    waitingOn: 'Done',
    hitsFound: sortedSegments.length,
  });

  await cleanupTmpFilesList(tmpFilesToClean);
}

/**
 * Stage 2 Learn-First AI Ad Sweep & Precision Boundary Zoom:
 * - Pass 1 (`gemini-3.1-flash-lite`): Scans non-Stage-1 spans in ~5-min silence-aligned chunks
 * - Pass 2 (`gemini-4-hydrogen`): Precision-zooms each candidate with ±10s context + word anchors
 * - Pauses at Stage 3 (`awaiting_ad_review`) when ads exist, or completes Stage 4 directly if clean.
 */
async function runStage2AiSweepAndZoom(
  ctx: PendingJobContext
): Promise<{ retainedForPause: boolean }> {
  const { job } = ctx;
  let retainedForPause = false;

  const updateProgress = async (
    patch: Partial<ServerPipelineJobState>,
    progressPatch?: Partial<JobLiveProgress> & { phase: PipelinePhaseKey }
  ): Promise<void> => {
    Object.assign(job, patch);
    if (progressPatch) {
      applyJobProgressInMemory(job, progressPatch);
    } else {
      pipelineJobsMap.set(job.jobId, { ...job });
    }
    await syncJobToFirestoreRest(job, ctx.firebaseIdToken);
  };

  const ensureCtxDriveFolders = async (
    targetShow: string
  ): Promise<PendingJobContext['driveHierarchy']> => {
    const cleanShow = sanitizeDriveEntryName(targetShow, 'General Podcasts');
    if (ctx.driveHierarchyCreated && ctx.driveHierarchy.showName === cleanShow) {
      return ctx.driveHierarchy;
    }
    ctx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
      ctx.accessToken,
      ctx.targetFolderId || 'root',
      ctx.outputFolderName || 'PodCut Studio Library',
      cleanShow
    );
    ctx.driveHierarchyCreated = true;
    await updateProgress({
      showName: ctx.driveHierarchy.showName,
      showDriveFolderLink: ctx.driveHierarchy.showFolderLink,
      adSignaturesDriveFolderLink:
        ctx.driveHierarchy.adSignaturesShowFolderLink,
    });
    return ctx.driveHierarchy;
  };

  const pass1Candidates: Array<{
    startSec: number;
    endSec: number;
    confidence: number;
    reason: string;
    clipStartSec: number;
    clipEndSec: number;
    startOffsetSec: number;
    endOffsetSec: number;
  }> = [];
  const debugMappings: string[] = [];
  let totalScannedSec = 0;
  let scannedClipsCount = 0;

  await updateProgress(
    {
      status: 'running',
      adReviewPendingCount: 0,
      approvalRequired: false,
      stage:
        'Stage 2 (Pass 1): Detecting silence boundaries & building 5-minute scan chunks',
    },
    {
      phase: 'stage2',
      percent: 29,
      subLabel: 'Detecting silence valleys & planning 5-min chunks',
      detail: 'Analyzing audio gaps locally with FFmpeg',
      waitingOn: 'FFmpeg',
      hitsFound: ctx.verifiedAdSegments.length,
    }
  );

  const silencePoints = await detectSilenceTimestampsWithFfmpeg(
    ctx.tmpInputPath,
    ctx.totalDurationSec
  );
  const chunkSpans = buildChunkedNonExcludedSpans({
    totalDurationSec: ctx.totalDurationSec,
    excludedRanges: ctx.verifiedAdSegments,
    silencePoints,
    targetChunkSec: 300,
    overlapSec: 25,
  });

  totalScannedSec = Number(
    chunkSpans
      .reduce((acc, c) => acc + Math.max(0, c.clipEndSec - c.clipStartSec), 0)
      .toFixed(1)
  );
  scannedClipsCount = chunkSpans.length;

  const initialPass1Mode: AiModelMode =
    ctx.aiModelMode || job.aiModelMode || 'balanced';
  const initialPass1Label =
    initialPass1Mode === 'groq' ? 'Groq Whisper + Llama' : 'Gemini Flash-Lite';

  await updateProgress(
    {
      candidateClipsCount: scannedClipsCount,
      candidateDurationSec: totalScannedSec,
      stage:
        chunkSpans.length > 0
          ? `Stage 2 (Pass 1): Scanning ${chunkSpans.length} chunk(s) (${formatSec(
              totalScannedSec
            )}) with ${initialPass1Label}`
          : 'Stage 2 (0 AI Tokens): 100% of episode matched Stage 1 Ad Signatures!',
    },
    chunkSpans.length > 0
      ? {
          phase: 'stage2',
          percent: 30,
          subLabel: `Pass 1: Ready to scan ${chunkSpans.length} chunk(s) (${formatSec(totalScannedSec)})`,
          detail: 'Preparing first chunk with FFmpeg',
          waitingOn: 'FFmpeg',
          subCurrent: 0,
          subTotal: chunkSpans.length,
          hitsFound: ctx.verifiedAdSegments.length,
        }
      : {
          phase: 'stage2',
          percent: 74,
          subLabel: 'Bypassed AI scan (100% Stage 1 matched)',
          detail: '0 AI tokens needed for this episode',
          waitingOn: 'Stage 1 Bypass',
          hitsFound: ctx.verifiedAdSegments.length,
        }
  );

  // Fallback intro show-name check if opening chunk doesn't cover first 15s
  const openingCoversFirst15 = Boolean(
    chunkSpans[0] &&
      chunkSpans[0].clipStartSec <= 1.0 &&
      chunkSpans[0].clipEndSec - chunkSpans[0].clipStartSec >=
        Math.min(15, ctx.totalDurationSec)
  );
  if (ctx.showNameNeedsIntroFallback && !openingCoversFirst15) {
    const introDur = Math.max(
      2,
      Math.min(15, Number(ctx.totalDurationSec.toFixed(1)))
    );
    const introWavPath = `${ctx.safePrefix}_intro15.wav`;
    ctx.tmpFilesToClean.push(introWavPath);
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          '0',
          '-t',
          String(introDur),
          '-i',
          ctx.tmpInputPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          introWavPath,
        ],
        { timeout: 25000 }
      );
      if (fs.existsSync(introWavPath)) {
        const detected = await detectShowNameFromIntroClipWithGemini(
          introWavPath,
          introDur
        );
        if (detected) {
          job.showName = sanitizeDriveEntryName(detected, 'General Podcasts');
        }
      }
    } catch (introErr) {
      console.warn('Intro 15s WAV show-name detection warning:', introErr);
    }
    ctx.showNameNeedsIntroFallback = false;
    await ensureCtxDriveFolders(job.showName || 'General Podcasts');
  }

  const chunkKey = chunkSpans
    .map((c) => `${c.clipStartSec.toFixed(1)}-${c.clipEndSec.toFixed(1)}`)
    .join('|');
  const completedPass1Set = new Set<number>();
  if (ctx.pass1Checkpoint && ctx.pass1Checkpoint.chunkKey === chunkKey) {
    pass1Candidates.push(...ctx.pass1Checkpoint.candidates);
    debugMappings.push(...ctx.pass1Checkpoint.debugMappings);
    for (const doneIdx of ctx.pass1Checkpoint.completedIndices) {
      completedPass1Set.add(doneIdx);
    }
  } else {
    ctx.pass1Checkpoint = {
      chunkKey,
      completedIndices: [],
      candidates: [],
      debugMappings: [],
    };
  }

  for (let idx = 0; idx < chunkSpans.length; idx++) {
    const ch = chunkSpans[idx];
    const chunkRangeLabel = `${formatSec(ch.clipStartSec)}–${formatSec(ch.clipEndSec)}`;
    if (completedPass1Set.has(idx)) {
      applyJobProgressInMemory(job, {
        phase: 'stage2',
        percent:
          30 + Math.round(((idx + 1) / Math.max(1, chunkSpans.length)) * 24),
        subLabel: `Pass 1: Resuming past cached chunk ${idx + 1} of ${chunkSpans.length} (${chunkRangeLabel})`,
        detail: `${ctx.verifiedAdSegments.length + pass1Candidates.length} hit(s) preserved`,
        waitingOn: 'Checkpoint',
        subCurrent: idx + 1,
        subTotal: chunkSpans.length,
        hitsFound: ctx.verifiedAdSegments.length + pass1Candidates.length,
      });
      continue;
    }

    const chunkDur = Math.max(
      2,
      Number((ch.clipEndSec - ch.clipStartSec).toFixed(2))
    );
    const chunkMp3Path = `${ctx.safePrefix}_chunk_${idx}.mp3`;
    ctx.tmpFilesToClean.push(chunkMp3Path);

    applyJobProgressInMemory(job, {
      phase: 'stage2',
      percent: 30 + Math.round((idx / Math.max(1, chunkSpans.length)) * 24),
      subLabel: `Pass 1: Slicing chunk ${idx + 1} of ${chunkSpans.length} (${chunkRangeLabel})`,
      detail: `Encoding audio slice with FFmpeg · ${
        ctx.verifiedAdSegments.length + pass1Candidates.length
      } hit(s) found so far`,
      waitingOn: 'FFmpeg',
      subCurrent: idx + 1,
      subTotal: chunkSpans.length,
      hitsFound: ctx.verifiedAdSegments.length + pass1Candidates.length,
    });

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(ch.clipStartSec),
        '-t',
        String(chunkDur),
        '-i',
        ctx.tmpInputPath,
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '32k',
        chunkMp3Path,
      ],
      { timeout: 45000 }
    );

    if (!fs.existsSync(chunkMp3Path)) continue;

    const isOpening = ch.clipStartSec <= 1.0;
    const askIntroShowName =
      Boolean(ctx.showNameNeedsIntroFallback) && idx === 0 && isOpening;

    const pass1Mode: AiModelMode =
      ctx.aiModelMode || job.aiModelMode || 'balanced';
    const pass1ModelLabel =
      pass1Mode === 'groq' ? 'Groq Whisper + Llama' : 'Gemini Flash-Lite';

    await updateProgress(
      {
        stage: `Stage 2 (Pass 1): Scanning chunk ${idx + 1}/${
          chunkSpans.length
        } (${chunkRangeLabel})`,
      },
      {
        phase: 'stage2',
        percent:
          30 + Math.round(((idx + 0.25) / Math.max(1, chunkSpans.length)) * 24),
        subLabel: `Pass 1: Scanning chunk ${idx + 1} of ${chunkSpans.length} (${chunkRangeLabel})`,
        detail: `Scanning audio for ads · ${
          ctx.verifiedAdSegments.length + pass1Candidates.length
        } hit(s) found so far`,
        waitingOn: pass1ModelLabel,
        subCurrent: idx + 1,
        subTotal: chunkSpans.length,
        hitsFound: ctx.verifiedAdSegments.length + pass1Candidates.length,
      }
    );

    const result = await scanAudioClipWithGeminiPass1(
      chunkMp3Path,
      'audio/mp3',
      chunkDur,
      `Episode Chunk ${idx + 1}/${chunkSpans.length} (${chunkRangeLabel})`,
      isOpening,
      askIntroShowName,
      pass1Mode
    );

    applyJobProgressInMemory(job, {
      phase: 'stage2',
      percent:
        30 + Math.round(((idx + 1) / Math.max(1, chunkSpans.length)) * 24),
      subLabel: `Pass 1: Finished chunk ${idx + 1} of ${chunkSpans.length} (${chunkRangeLabel})`,
      detail: `${result.ads.length} candidate(s) flagged in chunk`,
      waitingOn: pass1ModelLabel,
      subCurrent: idx + 1,
      subTotal: chunkSpans.length,
      hitsFound:
        ctx.verifiedAdSegments.length +
        pass1Candidates.length +
        result.ads.length,
    });

    if (askIntroShowName) {
      if (result.detected_show_name) {
        job.showName = sanitizeDriveEntryName(
          result.detected_show_name,
          'General Podcasts'
        );
      }
      ctx.showNameNeedsIntroFallback = false;
      await ensureCtxDriveFolders(job.showName || 'General Podcasts');
    }

    if (result.ads.length === 0) {
      debugMappings.push(
        `[Pass1 chunk=${formatSec(ch.clipStartSec)}..${formatSec(
          ch.clipEndSec
        )}] clean (ads: [])`.slice(0, 300)
      );
    } else {
      for (const adItem of result.ads) {
        const masterStart = Number(
          Math.max(0, ch.clipStartSec + adItem.start_offset_sec).toFixed(2)
        );
        const masterEnd = Number(
          Math.min(
            ctx.totalDurationSec,
            ch.clipStartSec + adItem.end_offset_sec
          ).toFixed(2)
        );
        if (masterEnd - masterStart < 10.0) continue;

        debugMappings.push(
          `[Pass1 chunk=${ch.clipStartSec.toFixed(1)}s..${ch.clipEndSec.toFixed(
            1
          )}s] rough=${masterStart.toFixed(1)}s..${masterEnd.toFixed(
            1
          )}s (${Math.round(adItem.confidence * 100)}%): ${adItem.reason}`.slice(
            0,
            300
          )
        );

        pass1Candidates.push({
          startSec: masterStart,
          endSec: masterEnd,
          confidence: adItem.confidence,
          reason: adItem.reason,
          clipStartSec: ch.clipStartSec,
          clipEndSec: ch.clipEndSec,
          startOffsetSec: adItem.start_offset_sec,
          endOffsetSec: adItem.end_offset_sec,
        });
      }
    }

    completedPass1Set.add(idx);
    if (ctx.pass1Checkpoint) {
      ctx.pass1Checkpoint.completedIndices = Array.from(completedPass1Set).sort(
        (a, b) => a - b
      );
      ctx.pass1Checkpoint.candidates = [...pass1Candidates];
      ctx.pass1Checkpoint.debugMappings = [...debugMappings];
    }

    if (idx < chunkSpans.length - 1) {
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  const subtractStage1Spans = (
    startSec: number,
    endSec: number,
    minSubDurSec: number
  ): Array<{ startSec: number; endSec: number }> => {
    let remaining: Array<{ startSec: number; endSec: number }> = [
      { startSec, endSec },
    ];
    for (const s1 of ctx.verifiedAdSegments) {
      const next: Array<{ startSec: number; endSec: number }> = [];
      for (const seg of remaining) {
        if (s1.endTime <= seg.startSec || s1.startTime >= seg.endSec) {
          next.push(seg);
          continue;
        }
        if (s1.startTime - seg.startSec >= minSubDurSec) {
          next.push({ startSec: seg.startSec, endSec: s1.startTime });
        }
        if (seg.endSec - s1.endTime >= minSubDurSec) {
          next.push({ startSec: s1.endTime, endSec: seg.endSec });
        }
      }
      remaining = next;
      if (remaining.length === 0) break;
    }
    return remaining;
  };

  // Deduplicate overlapping Pass 1 hits across chunk seam overlaps before Pass 2 Zoom
  // while keeping distinct back-to-back ads separate so Pass 2A never drops the second spot.
  pass1Candidates.sort((a, b) => a.startSec - b.startSec);
  const roughMerged: typeof pass1Candidates = [];
  for (const cand of pass1Candidates) {
    const uncoveredSpans = subtractStage1Spans(cand.startSec, cand.endSec, 2.0);
    for (const sub of uncoveredSpans) {
      const prev = roughMerged[roughMerged.length - 1];
      const overlapsPrev = prev && sub.startSec < prev.endSec - 0.5;
      const isTinyContinuation =
        prev &&
        sub.startSec <= prev.endSec + 1.5 &&
        Math.max(prev.endSec, sub.endSec) - prev.startSec <= 45.0;
      if (prev && (overlapsPrev || isTinyContinuation)) {
        prev.endSec = Math.max(prev.endSec, sub.endSec);
        if (cand.confidence > prev.confidence) {
          prev.confidence = cand.confidence;
        }
        if (
          cand.reason &&
          !prev.reason.toLowerCase().includes(cand.reason.toLowerCase())
        ) {
          prev.reason = `${prev.reason} | ${cand.reason}`.slice(0, 400);
        }
      } else if (sub.endSec - sub.startSec >= 10.0) {
        roughMerged.push({
          ...cand,
          startSec: Number(sub.startSec.toFixed(2)),
          endSec: Number(sub.endSec.toFixed(2)),
        });
      }
    }
  }

  // PASS 2A + 2B: Spot Separation Zoom + Dual-Edge 16s Micro-Zoom anchored to DSP PCM pauses
  const getNearbyPauseTimestamps = (
    targetSec: number,
    radiusSec = 4.0
  ): number[] => {
    const winStart = Math.max(0, targetSec - radiusSec);
    const winEnd = Math.min(ctx.totalDurationSec, targetSec + radiusSec);
    const valleys = detectPauseValleysInPcmWindow(
      ctx.scanPcmWavBuf,
      8000,
      winStart,
      winEnd,
      0.1
    );
    return valleys
      .sort(
        (a, b) =>
          Math.abs(a.midSec - targetSec) - Math.abs(b.midSec - targetSec)
      )
      .slice(0, 6)
      .map((v) => Number(v.midSec.toFixed(2)))
      .sort((a, b) => a - b);
  };

  const hasCleanPauseNear = (
    targetSec: number,
    maxDistSec = 0.45,
    minPauseSec = 0.18
  ): boolean => {
    const winStart = Math.max(0, targetSec - maxDistSec - 0.5);
    const winEnd = Math.min(ctx.totalDurationSec, targetSec + maxDistSec + 0.5);
    const valleys = detectPauseValleysInPcmWindow(
      ctx.scanPcmWavBuf,
      8000,
      winStart,
      winEnd,
      minPauseSec
    );
    return valleys.some(
      (v) =>
        (targetSec >= v.startSec - maxDistSec &&
          targetSec <= v.endSec + maxDistSec) ||
        Math.abs(v.midSec - targetSec) <= maxDistSec
    );
  };

  const rawZoomedAds: Array<{
    category: string;
    label: string;
    startSec: number;
    endSec: number;
    clipStartSec: number;
    clipEndSec: number;
    startOffsetSec: number;
    endOffsetSec: number;
    beforeAdWords: string;
    firstAdWords: string;
    lastAdWords: string;
    afterAdWords: string;
    startEdgeQuality: 'clean-pause' | 'tight-review';
    endEdgeQuality: 'clean-pause' | 'tight-review';
    startEdgeNote: string;
    endEdgeNote: string;
    confidence: number;
    reason: string;
  }> = [];

  const aiModelMode: AiModelMode =
    ctx.aiModelMode || job.aiModelMode || 'balanced';
  const pass2ModelLabel =
    aiModelMode === 'groq'
      ? 'Groq Whisper + Llama'
      : aiModelMode === 'flash-lite'
      ? 'Gemini Flash-Lite'
      : 'Gemini 4';

  if (roughMerged.length > 0) {
    await updateProgress(
      {
        stage: `Stage 2 (Pass 2A/2B): Splitting spots & micro-zooming edges for ${roughMerged.length} ad break(s) with ${pass2ModelLabel}`,
      },
      {
        phase: 'stage2',
        percent: 55,
        subLabel: `Pass 2: Zooming ${roughMerged.length} flagged ad break(s)`,
        detail: 'Separating back-to-back spots & refining edges',
        waitingOn: pass2ModelLabel,
        subCurrent: 0,
        subTotal: roughMerged.length,
        hitsFound: ctx.verifiedAdSegments.length + roughMerged.length,
      }
    );
  }

  for (let idx = 0; idx < roughMerged.length; idx++) {
    const rough = roughMerged[idx];
    const ZOOM_PAD_SEC = 20.0;
    let rawZoomStart = Math.max(0, rough.startSec - ZOOM_PAD_SEC);
    let rawZoomEnd = Math.min(ctx.totalDurationSec, rough.endSec + ZOOM_PAD_SEC);

    // Clamp Pass 2A zoom padding against adjacent roughMerged breaks so back-to-back breaks
    // do not reach deep into the neighboring ad break.
    if (idx > 0) {
      const prevRough = roughMerged[idx - 1];
      if (prevRough.endSec <= rough.startSec + 1.0 && prevRough.endSec > rawZoomStart) {
        rawZoomStart = Math.max(
          rawZoomStart,
          Math.min(rough.startSec, prevRough.endSec - 2.0)
        );
      }
    }
    if (idx < roughMerged.length - 1) {
      const nextRough = roughMerged[idx + 1];
      if (nextRough.startSec >= rough.endSec - 1.0 && nextRough.startSec < rawZoomEnd) {
        rawZoomEnd = Math.min(
          rawZoomEnd,
          Math.max(rough.endSec, nextRough.startSec + 2.0)
        );
      }
    }

    // Prevent Pass 2A zoom padding from reaching deep inside an adjacent Stage 1 signature hit
    // and re-detecting the already-matched signature as a duplicate "new" spot.
    for (const s1 of ctx.verifiedAdSegments) {
      if (s1.endTime <= rough.startSec + 1.0 && s1.endTime > rawZoomStart) {
        rawZoomStart = Math.max(rawZoomStart, Math.min(rough.startSec, s1.endTime - 1.0));
      }
      if (s1.startTime >= rough.endSec - 1.0 && s1.startTime < rawZoomEnd) {
        rawZoomEnd = Math.min(rawZoomEnd, Math.max(rough.endSec, s1.startTime + 1.0));
      }
    }

    const zoomStartSec = Number(rawZoomStart.toFixed(2));
    const zoomEndSec = Number(rawZoomEnd.toFixed(2));
    const zoomDur = Math.max(2, Number((zoomEndSec - zoomStartSec).toFixed(2)));
    const zoomWavPath = `${ctx.safePrefix}_pass2_zoom_${idx}.wav`;
    ctx.tmpFilesToClean.push(zoomWavPath);

    applyJobProgressInMemory(job, {
      phase: 'stage2',
      percent: 55 + Math.round((idx / Math.max(1, roughMerged.length)) * 19),
      subLabel: `Pass 2: Zooming ad break ${idx + 1} of ${roughMerged.length} (${formatSec(rough.startSec)}–${formatSec(rough.endSec)})`,
      detail: 'Extracting ±10s high-precision zoom clip with FFmpeg',
      waitingOn: 'FFmpeg',
      subCurrent: idx + 1,
      subTotal: roughMerged.length,
      hitsFound: ctx.verifiedAdSegments.length + rawZoomedAds.length,
    });

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(zoomStartSec),
        '-t',
        String(zoomDur),
        '-i',
        ctx.tmpInputPath,
        '-ac',
        '1',
        '-ar',
        '16000',
        zoomWavPath,
      ],
      { timeout: 30000 }
    );

    if (!fs.existsSync(zoomWavPath)) continue;

    totalScannedSec = Number((totalScannedSec + zoomDur).toFixed(1));
    scannedClipsCount++;

    const approxStartInClip = Math.max(0, rough.startSec - zoomStartSec);
    const approxEndInClip = Math.min(zoomDur, rough.endSec - zoomStartSec);

    applyJobProgressInMemory(job, {
      phase: 'stage2',
      percent:
        55 + Math.round(((idx + 0.3) / Math.max(1, roughMerged.length)) * 19),
      subLabel: `Pass 2: Zooming ad break ${idx + 1} of ${roughMerged.length} (${formatSec(zoomStartSec)}–${formatSec(zoomEndSec)})`,
      detail: 'Separating spots & locating approximate edges',
      waitingOn: pass2ModelLabel,
      subCurrent: idx + 1,
      subTotal: roughMerged.length,
      hitsFound: ctx.verifiedAdSegments.length + rawZoomedAds.length,
    });

    const zoomedAds = await zoomBoundaryWithGeminiPass2(
      zoomWavPath,
      zoomDur,
      approxStartInClip,
      approxEndInClip,
      `Zoom #${idx + 1} (${formatSec(zoomStartSec)}–${formatSec(zoomEndSec)})`,
      rough.reason,
      aiModelMode
    );

    if (zoomedAds.length === 0) {
      debugMappings.push(
        `[Pass2 zoom=${formatSec(zoomStartSec)}..${formatSec(
          zoomEndSec
        )}] dismissed false positive (pure dialogue)`.slice(0, 300)
      );
      continue;
    }

    for (let sIdx = 0; sIdx < zoomedAds.length; sIdx++) {
      const z = zoomedAds[sIdx];
      let pass2Start = Math.max(0, zoomStartSec + z.start_offset_sec);
      const pass2End = Math.min(
        ctx.totalDurationSec,
        zoomStartSec + z.end_offset_sec
      );
      if (pass2End - pass2Start < 10.0) continue;

      // Opening Pre-Roll Guard:
      // If Pass 1 flagged an opening pre-roll ad starting right at 0:00 (rough.startSec <= 1.5, confidence >= 0.85)
      // and Pass 2A confirmed an ad in the opening window, do not let Pass 2A trim off the first 15-25s of a host-read
      // ad setup before the sponsor brand name is first spoken.
      if (
        sIdx === 0 &&
        rough.startSec <= 1.5 &&
        rough.confidence >= 0.85 &&
        zoomStartSec <= 0.5 &&
        pass2Start > 0.35 &&
        pass2Start <= Math.min(30.0, (rough.endSec - rough.startSec) * 0.65)
      ) {
        pass2Start = 0;
      }

      const prevSpot = sIdx > 0 ? zoomedAds[sIdx - 1] : null;
      const nextSpot = sIdx < zoomedAds.length - 1 ? zoomedAds[sIdx + 1] : null;
      const prevConfirmedSpot =
        !prevSpot && rawZoomedAds.length > 0
          ? rawZoomedAds[rawZoomedAds.length - 1]
          : null;
      const adjacentPrevConfirmed =
        prevConfirmedSpot && prevConfirmedSpot.endSec <= pass2Start + 6.0
          ? prevConfirmedSpot
          : null;

      // Also check if an already-matched Stage 1 signature sits immediately before or after this spot
      // so Pass 2B edge refinement treats it as a back-to-back seam and never expands into the Stage 1 ad.
      const adjacentPrevStage1 = !prevSpot
        ? ctx.verifiedAdSegments.find(
            (s1) =>
              s1.endTime <= pass2Start + 2.0 &&
              pass2Start - s1.endTime <= 4.0
          )
        : undefined;
      const adjacentNextStage1 = !nextSpot
        ? ctx.verifiedAdSegments.find(
            (s1) =>
              s1.startTime >= pass2End - 2.0 &&
              s1.startTime - pass2End <= 4.0
          )
        : undefined;

      const prevSpotLabel =
        prevSpot?.sponsor_or_spot_label ||
        adjacentPrevConfirmed?.label ||
        (adjacentPrevStage1
          ? adjacentPrevStage1.label
              .replace(/\s*\[Stage 1 Auto-Match\]$/i, '')
              .trim()
          : undefined);
      const nextSpotLabel =
        nextSpot?.sponsor_or_spot_label ||
        (adjacentNextStage1
          ? adjacentNextStage1.label
              .replace(/\s*\[Stage 1 Auto-Match\]$/i, '')
              .trim()
          : undefined);
      const minAllowedStart = prevSpot
        ? Math.max(0, zoomStartSec + prevSpot.start_offset_sec + 0.5)
        : adjacentPrevConfirmed
        ? Math.max(0, adjacentPrevConfirmed.endSec - 0.25)
        : adjacentPrevStage1
        ? Math.max(0, adjacentPrevStage1.endTime - 0.35)
        : 0;
      const maxAllowedEnd = nextSpot
        ? Math.min(
            ctx.totalDurationSec,
            zoomStartSec + nextSpot.end_offset_sec - 0.5
          )
        : adjacentNextStage1
        ? Math.min(ctx.totalDurationSec, adjacentNextStage1.startTime + 0.35)
        : ctx.totalDurationSec;

      let refinedStart = Math.max(minAllowedStart, pass2Start);
      let refinedEnd = Math.min(maxAllowedEnd, pass2End);
      let startUtteranceLocked = false;
      let endUtteranceLocked = false;
      let beforeAdWords = z.before_ad_words;
      let firstAdWords = z.first_ad_words;
      let lastAdWords = z.last_ad_words;
      let afterAdWords = z.after_ad_words;
      let startEdgeQuality: 'clean-pause' | 'tight-review' = 'clean-pause';
      let endEdgeQuality: 'clean-pause' | 'tight-review' = 'clean-pause';
      let startEdgeNote = '';
      let endEdgeNote = '';

      // PASS 2B-START: Zero-Drift Utterance-Sliced Opening Edge Refinement (+ auto-expansion for missed starts)
      if (pass2Start <= 0.35) {
        refinedStart = 0;
        startUtteranceLocked = true;
        startEdgeQuality = 'clean-pause';
        startEdgeNote = 'Starts at episode opening (0:00)';
      } else {
        const EDGE_HALF_SEC = 10.0;
        // If Pass 1 had high confidence (>= 0.88) and Pass 2A shrank the opening boundary inward by > 6s,
        // start Pass 2B centered closer to Pass 1's opening boundary so host-read lead-ins aren't skipped.
        let centerStart =
          sIdx === 0 &&
          rough.confidence >= 0.88 &&
          pass2Start > rough.startSec + 6.0 &&
          rough.startSec >= minAllowedStart
            ? Math.max(minAllowedStart, (rough.startSec + pass2Start) / 2)
            : pass2Start;
        for (let expandPass = 0; expandPass < 4; expandPass++) {
          const edgeWinStart = Number(
            Math.max(minAllowedStart, centerStart - EDGE_HALF_SEC).toFixed(2)
          );
          const edgeWinEnd = Number(
            Math.min(
              Math.min(ctx.totalDurationSec, pass2End - 0.3),
              centerStart + EDGE_HALF_SEC
            ).toFixed(2)
          );
          const edgeDur = Number((edgeWinEnd - edgeWinStart).toFixed(2));
          if (edgeDur < 1.5) break;

          const edgeStartWavPath = `${ctx.safePrefix}_pass2b_s_${idx}_${sIdx}_${expandPass}.wav`;
          ctx.tmpFilesToClean.push(edgeStartWavPath);

          try {
            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-hide_banner',
                '-loglevel',
                'error',
                '-ss',
                String(edgeWinStart),
                '-t',
                String(edgeDur),
                '-i',
                ctx.tmpInputPath,
                '-ac',
                '1',
                '-ar',
                '16000',
                edgeStartWavPath,
              ],
              { timeout: 25000 }
            );

            if (!fs.existsSync(edgeStartWavPath)) break;
            totalScannedSec = Number((totalScannedSec + edgeDur).toFixed(1));
            scannedClipsCount++;

            applyJobProgressInMemory(job, {
              phase: 'stage2',
              percent:
                55 +
                Math.round(((idx + 0.55) / Math.max(1, roughMerged.length)) * 19),
              subLabel: `Pass 2: Refining opening edge on break ${idx + 1}/${roughMerged.length} (spot ${sIdx + 1}/${zoomedAds.length})`,
              detail: `Aligning cut to spoken-word pause (${formatSec(edgeWinStart)}–${formatSec(edgeWinEnd)})`,
              waitingOn: pass2ModelLabel,
              subCurrent: idx + 1,
              subTotal: roughMerged.length,
              hitsFound: ctx.verifiedAdSegments.length + rawZoomedAds.length,
            });

            const startRef = await refineAdEdgeByUtterancesWithGemini({
              edge: 'start',
              edgeWavPath: edgeStartWavPath,
              clipDurationSec: edgeDur,
              roughBoundaryInClipSec: Math.max(
                0,
                Math.min(edgeDur, centerStart - edgeWinStart)
              ),
              sponsorLabel: z.sponsor_or_spot_label || 'commercial spot',
              adjacentSpotLabel: prevSpotLabel,
              windowLabel: `Start Edge #${idx + 1}.${sIdx + 1} (${formatSec(
                edgeWinStart
              )}–${formatSec(edgeWinEnd)})`,
              aiModelMode,
            });

            if (!startRef) break;

            if (
              startRef.needsExpansion &&
              edgeWinStart > minAllowedStart + 0.5 &&
              expandPass < 3
            ) {
              // Ad was already playing at the very start of the window -> expand 14s earlier!
              centerStart = Math.max(minAllowedStart, edgeWinStart - 4.0);
              continue;
            }

            const candidateStart = Math.max(
              minAllowedStart,
              Math.min(
                ctx.totalDurationSec,
                edgeWinStart + startRef.boundarySec
              )
            );
            if (startRef.adDetectedInWindow && candidateStart < pass2End - 0.6) {
              refinedStart = candidateStart;
              startUtteranceLocked = true;
            }
            if (startRef.keptHostWords) beforeAdWords = startRef.keptHostWords;
            if (startRef.adEdgeWords) firstAdWords = startRef.adEdgeWords;
            startEdgeQuality = startRef.edgeQuality;
            startEdgeNote = startRef.edgeNote;
            break;
          } catch (edgeErr) {
            console.warn('Pass 2B utterance start refinement fallback:', edgeErr);
            break;
          }
        }
      }

      // PASS 2B-END: Zero-Drift Utterance-Sliced Closing Edge Refinement (+ auto-expansion for missed ends)
      if (pass2End >= ctx.totalDurationSec - 0.35) {
        refinedEnd = ctx.totalDurationSec;
        endUtteranceLocked = true;
        endEdgeQuality = 'clean-pause';
        endEdgeNote = 'Runs cleanly to episode end';
      } else {
        const EDGE_HALF_SEC = 10.0;
        let centerEnd =
          sIdx === zoomedAds.length - 1 &&
          rough.confidence >= 0.88 &&
          pass2End < rough.endSec - 6.0 &&
          rough.endSec <= maxAllowedEnd
            ? Math.min(maxAllowedEnd, (pass2End + rough.endSec) / 2)
            : pass2End;
        for (let expandPass = 0; expandPass < 4; expandPass++) {
          const edgeWinStart = Number(
            Math.max(
              Math.max(0, refinedStart + 0.3),
              centerEnd - EDGE_HALF_SEC
            ).toFixed(2)
          );
          const edgeWinEnd = Number(
            Math.min(maxAllowedEnd, centerEnd + EDGE_HALF_SEC).toFixed(2)
          );
          const edgeDur = Number((edgeWinEnd - edgeWinStart).toFixed(2));
          if (edgeDur < 1.5) break;

          const edgeEndWavPath = `${ctx.safePrefix}_pass2b_e_${idx}_${sIdx}_${expandPass}.wav`;
          ctx.tmpFilesToClean.push(edgeEndWavPath);

          try {
            await execFileAsync(
              'ffmpeg',
              [
                '-y',
                '-hide_banner',
                '-loglevel',
                'error',
                '-ss',
                String(edgeWinStart),
                '-t',
                String(edgeDur),
                '-i',
                ctx.tmpInputPath,
                '-ac',
                '1',
                '-ar',
                '16000',
                edgeEndWavPath,
              ],
              { timeout: 25000 }
            );

            if (!fs.existsSync(edgeEndWavPath)) break;
            totalScannedSec = Number((totalScannedSec + edgeDur).toFixed(1));
            scannedClipsCount++;

            applyJobProgressInMemory(job, {
              phase: 'stage2',
              percent:
                55 +
                Math.round(((idx + 0.8) / Math.max(1, roughMerged.length)) * 19),
              subLabel: `Pass 2: Refining closing edge on break ${idx + 1}/${roughMerged.length} (spot ${sIdx + 1}/${zoomedAds.length})`,
              detail: `Aligning return to episode content (${formatSec(edgeWinStart)}–${formatSec(edgeWinEnd)})`,
              waitingOn: pass2ModelLabel,
              subCurrent: idx + 1,
              subTotal: roughMerged.length,
              hitsFound: ctx.verifiedAdSegments.length + rawZoomedAds.length,
            });

            const endRef = await refineAdEdgeByUtterancesWithGemini({
              edge: 'end',
              edgeWavPath: edgeEndWavPath,
              clipDurationSec: edgeDur,
              roughBoundaryInClipSec: Math.max(
                0,
                Math.min(edgeDur, centerEnd - edgeWinStart)
              ),
              sponsorLabel: z.sponsor_or_spot_label || 'commercial spot',
              adjacentSpotLabel: nextSpotLabel,
              windowLabel: `End Edge #${idx + 1}.${sIdx + 1} (${formatSec(
                edgeWinStart
              )}–${formatSec(edgeWinEnd)})`,
              aiModelMode,
            });

            if (!endRef) break;

            if (
              endRef.needsExpansion &&
              edgeWinEnd < maxAllowedEnd - 0.5 &&
              expandPass < 3
            ) {
              // Ad was still playing at the very end of the window -> expand 14s later!
              centerEnd = Math.min(maxAllowedEnd, edgeWinEnd + 4.0);
              continue;
            }

            const candidateEnd = Math.max(
              0,
              Math.min(maxAllowedEnd, edgeWinStart + endRef.boundarySec)
            );
            if (endRef.adDetectedInWindow && candidateEnd > refinedStart + 0.6) {
              refinedEnd = candidateEnd;
              endUtteranceLocked = true;
            }
            if (endRef.adEdgeWords) lastAdWords = endRef.adEdgeWords;
            if (endRef.keptHostWords) afterAdWords = endRef.keptHostWords;
            endEdgeQuality = endRef.edgeQuality;
            endEdgeNote = endRef.edgeNote;
            break;
          } catch (edgeErr) {
            console.warn('Pass 2B utterance end refinement fallback:', edgeErr);
            break;
          }
        }
      }

      if (refinedEnd <= refinedStart + 0.6) {
        refinedStart = pass2Start;
        refinedEnd = pass2End;
        startUtteranceLocked = false;
        endUtteranceLocked = false;
      }

      // Only apply micro-silence fallback snapping if utterance refinement could not lock an exact PCM pause
      const finalStart = startUtteranceLocked
        ? refinedStart
        : snapCutBoundaryToMicroSilence(
            ctx.scanPcmWavBuf,
            8000,
            refinedStart,
            ctx.totalDurationSec,
            0.3,
            'inward-start'
          );
      const finalEnd = endUtteranceLocked
        ? refinedEnd
        : snapCutBoundaryToMicroSilence(
            ctx.scanPcmWavBuf,
            8000,
            refinedEnd,
            ctx.totalDurationSec,
            0.3,
            'inward-end'
          );
      const masterStartSec = Number(finalStart.toFixed(2));
      const masterEndSec = Number(
        (finalEnd > finalStart + 0.6 ? finalEnd : refinedEnd).toFixed(2)
      );

      if (masterEndSec - masterStartSec < 10.0) continue;

      debugMappings.push(
        `[Pass2A/2B zoom=${zoomStartSec.toFixed(1)}s..${zoomEndSec.toFixed(
          1
        )}s] spot="${z.sponsor_or_spot_label || z.spot_type}" master=${masterStartSec.toFixed(
          2
        )}s..${masterEndSec.toFixed(2)}s [${startEdgeQuality}/${endEdgeQuality}] (${Math.round(
          z.confidence * 100
        )}%): ${z.reason}`.slice(0, 300)
      );

      const lowerReason = z.reason.toLowerCase();
      const isThemeOrMusic =
        z.spot_type === 'ad-bumper' ||
        lowerReason.includes('theme') ||
        lowerReason.includes('jingle') ||
        lowerReason.includes('music bumper');
      const category =
        masterStartSec <= Math.min(180, ctx.totalDurationSec * 0.25)
          ? isThemeOrMusic
            ? 'intro-music'
            : 'pre-roll-ad'
          : masterEndSec >= ctx.totalDurationSec - 120
          ? isThemeOrMusic
            ? 'outro-music'
            : 'post-roll-ad'
          : 'mid-roll-ad';

      const defaultLabel =
        z.spot_type === 'ad-bumper'
          ? 'Ad Break Bumper'
          : category === 'intro-music'
          ? 'Opening Theme Bumper'
          : category === 'outro-music'
          ? 'Closing Theme / Outro'
          : category === 'pre-roll-ad'
          ? 'Pre-Roll Commercial / Sponsor'
          : category === 'post-roll-ad'
          ? 'Post-Roll Ad / Closing CTA'
          : 'Mid-Roll Commercial Break';

      const cleanSponsorLabel = (z.sponsor_or_spot_label || '').trim();
      const label =
        cleanSponsorLabel &&
        cleanSponsorLabel.length >= 2 &&
        !/^(ad|commercial|spot|unknown)$/i.test(cleanSponsorLabel)
          ? cleanSponsorLabel.slice(0, 90)
          : defaultLabel;

      rawZoomedAds.push({
        category,
        label,
        startSec: masterStartSec,
        endSec: masterEndSec,
        clipStartSec: zoomStartSec,
        clipEndSec: zoomEndSec,
        startOffsetSec: Number((masterStartSec - zoomStartSec).toFixed(2)),
        endOffsetSec: Number((masterEndSec - zoomStartSec).toFixed(2)),
        beforeAdWords,
        firstAdWords,
        lastAdWords,
        afterAdWords,
        startEdgeQuality,
        endEdgeQuality,
        startEdgeNote,
        endEdgeNote,
        confidence: Number(z.confidence.toFixed(2)),
        reason: z.reason,
      });
    }
  }

  ctx.candidateClipsCount = scannedClipsCount;
  ctx.candidateDurationSec = totalScannedSec;

  rawZoomedAds.sort((a, b) => a.startSec - b.startSec);
  const dedupedAiAds: typeof rawZoomedAds = [];
  for (const rawItem of rawZoomedAds) {
    const uncoveredSpans = subtractStage1Spans(
      rawItem.startSec,
      rawItem.endSec,
      1.2
    );
    for (const sub of uncoveredSpans) {
      const item = {
        ...rawItem,
        startSec: Number(sub.startSec.toFixed(2)),
        endSec: Number(sub.endSec.toFixed(2)),
      };
      const prev = dedupedAiAds[dedupedAiAds.length - 1];
      if (prev && item.startSec < prev.endSec - 0.8) {
        // Genuine overlapping duplicate across chunk seams -> merge
        if (item.confidence > prev.confidence) {
          prev.startSec = Math.min(prev.startSec, item.startSec);
          prev.endSec = Math.max(prev.endSec, item.endSec);
          prev.confidence = item.confidence;
          prev.reason = item.reason;
          if (item.label) prev.label = item.label;
          if (item.beforeAdWords) prev.beforeAdWords = item.beforeAdWords;
          if (item.firstAdWords) prev.firstAdWords = item.firstAdWords;
          if (item.lastAdWords) prev.lastAdWords = item.lastAdWords;
          if (item.afterAdWords) prev.afterAdWords = item.afterAdWords;
        } else {
          prev.endSec = Math.max(prev.endSec, item.endSec);
          if (item.lastAdWords) prev.lastAdWords = item.lastAdWords;
          if (item.afterAdWords) prev.afterAdWords = item.afterAdWords;
          prev.endEdgeQuality = item.endEdgeQuality;
          prev.endEdgeNote = item.endEdgeNote;
        }
      } else {
        // Preserve back-to-back separated spots cleanly without overlap
        const adjusted = { ...item };
        if (prev && adjusted.startSec < prev.endSec) {
          adjusted.startSec = prev.endSec;
        }
        if (adjusted.endSec - adjusted.startSec >= 10.0) {
          dedupedAiAds.push(adjusted);
        }
      }
    }
  }

  // Same-Episode Acoustic Repeat Check (0 extra AI tokens):
  // Fingerprint every confirmed Stage 2 ad (>= 8s) and scan the episode's 8kHz PCM buffer
  // so if the exact same ad aired a second time later/earlier in the episode (and Pass 1
  // drifted on its timestamp), it is caught automatically before Stage 3 review opens.
  if (ctx.scanPcmWavBuf && dedupedAiAds.length > 0) {
    const baseVerifiedAds = [...dedupedAiAds];
    const tempRepeatSigs: ServerAdSignature[] = [];
    const sourceAdBySigId = new Map<string, (typeof dedupedAiAds)[number]>();

    baseVerifiedAds.forEach((ad, idx) => {
      const adDur = ad.endSec - ad.startSec;
      const isSponsorAd =
        ad.category === 'pre-roll-ad' ||
        ad.category === 'mid-roll-ad' ||
        ad.category === 'post-roll-ad';
      if (!isSponsorAd || adDur < 8.0 || ad.confidence < 0.8) return;
      try {
        const fp = extractServerPcmAcousticFingerprint(
          ctx.scanPcmWavBuf!,
          8000,
          ad.startSec,
          ad.endSec
        );
        const tempSigId = `same-ep-repeat-${idx}`;
        tempRepeatSigs.push({
          signatureId: tempSigId,
          ownerId: job.ownerId,
          showName: job.showName || 'General Podcasts',
          label: ad.label,
          category: ad.category,
          durationSec: fp.durationSec,
          fingerprintHash: fp.fingerprintHash,
          headFingerprint: fp.headFingerprint,
          tailFingerprint: fp.tailFingerprint,
          fullFingerprint: fp.fullFingerprint,
          hitCount: 1,
          sourceType: 'stage3-auto',
        });
        sourceAdBySigId.set(tempSigId, ad);
      } catch {
        // ignore fingerprint error on individual clip
      }
    });

    if (tempRepeatSigs.length > 0) {
      const repeatHits = scanEpisodeAgainstSavedSignatures(
        ctx.scanPcmWavBuf,
        8000,
        ctx.totalDurationSec,
        tempRepeatSigs
      );

      for (const hit of repeatHits) {
        const srcAd = sourceAdBySigId.get(hit.signature.signatureId);
        if (!srcAd) continue;
        const hitDur = Math.max(1.0, hit.endTime - hit.startTime);

        const overlapsStage1 = ctx.verifiedAdSegments.some(
          (s1) =>
            Math.max(
              0,
              Math.min(hit.endTime, s1.endTime) -
                Math.max(hit.startTime, s1.startTime)
            ) >
            0.25 * Math.min(hitDur, Math.max(1.0, s1.endTime - s1.startTime))
        );
        if (overlapsStage1) continue;

        const overlapsStage2 = dedupedAiAds.some(
          (a2) =>
            Math.max(
              0,
              Math.min(hit.endTime, a2.endSec) -
                Math.max(hit.startTime, a2.startSec)
            ) >
            0.25 * Math.min(hitDur, Math.max(1.0, a2.endSec - a2.startSec))
        );
        if (overlapsStage2) continue;

        const snappedRepeatStart = Number(
          snapCutBoundaryToMicroSilence(
            ctx.scanPcmWavBuf,
            8000,
            hit.startTime + (hit.seamHeadTrimSec ? hit.seamHeadTrimSec * 0.5 : 0),
            ctx.totalDurationSec,
            0.4,
            'inward-start'
          ).toFixed(2)
        );
        const snappedRepeatEnd = Number(
          snapCutBoundaryToMicroSilence(
            ctx.scanPcmWavBuf,
            8000,
            hit.endTime - (hit.seamTailTrimSec ? hit.seamTailTrimSec * 0.5 : 0),
            ctx.totalDurationSec,
            0.4,
            'inward-end'
          ).toFixed(2)
        );
        if (snappedRepeatEnd <= snappedRepeatStart + 4.0) continue;

        const repStartClean =
          snappedRepeatStart <= 0.35 ||
          hasCleanPauseNear(snappedRepeatStart, 0.45, 0.16);
        const repEndClean =
          snappedRepeatEnd >= ctx.totalDurationSec - 0.35 ||
          hasCleanPauseNear(snappedRepeatEnd, 0.45, 0.16);
        const repCategory =
          snappedRepeatStart <= Math.min(180, ctx.totalDurationSec * 0.25)
            ? 'pre-roll-ad'
            : snappedRepeatEnd >= ctx.totalDurationSec - 120
            ? 'post-roll-ad'
            : 'mid-roll-ad';

        debugMappings.push(
          `[Stage2 Same-Episode Repeat] spot="${srcAd.label}" matched at ${snappedRepeatStart.toFixed(
            2
          )}s..${snappedRepeatEnd.toFixed(2)}s (${Math.round(
            hit.confidence * 100
          )}% spectral match to ${srcAd.startSec.toFixed(
            1
          )}s..${srcAd.endSec.toFixed(1)}s)`.slice(0, 300)
        );

        dedupedAiAds.push({
          category: repCategory,
          label: srcAd.label,
          startSec: snappedRepeatStart,
          endSec: snappedRepeatEnd,
          clipStartSec: Math.max(0, Number((snappedRepeatStart - 10).toFixed(2))),
          clipEndSec: Math.min(
            ctx.totalDurationSec,
            Number((snappedRepeatEnd + 10).toFixed(2))
          ),
          startOffsetSec: Number(
            (
              snappedRepeatStart -
              Math.max(0, Number((snappedRepeatStart - 10).toFixed(2)))
            ).toFixed(2)
          ),
          endOffsetSec: Number(
            (
              snappedRepeatEnd -
              Math.max(0, Number((snappedRepeatStart - 10).toFixed(2)))
            ).toFixed(2)
          ),
          beforeAdWords: '',
          firstAdWords: srcAd.firstAdWords,
          lastAdWords: srcAd.lastAdWords,
          afterAdWords: '',
          startEdgeQuality: repStartClean ? 'clean-pause' : 'tight-review',
          endEdgeQuality: repEndClean ? 'clean-pause' : 'tight-review',
          startEdgeNote: repStartClean
            ? 'Clean acoustic pause before repeated ad'
            : 'Same-episode repeat start — verify seam',
          endEdgeNote: repEndClean
            ? 'Clean acoustic pause after repeated ad'
            : 'Same-episode repeat end — verify seam',
          confidence: Number(hit.confidence.toFixed(2)),
          reason: `Same-episode acoustic repeat of "${srcAd.label}" (${Math.round(
            hit.confidence * 100
          )}% spectral match to ${formatSec(srcAd.startSec)}–${formatSec(
            srcAd.endSec
          )} · 0 extra AI tokens)`,
        });
      }

      dedupedAiAds.sort((a, b) => a.startSec - b.startSec);
    }
  }

  if (debugMappings.length > 0) {
    job.stage3WindowMappings = debugMappings.slice(0, 50);
  }
  if (!ctx.driveHierarchyCreated) {
    await ensureCtxDriveFolders(job.showName || 'General Podcasts');
  }

  const combinedItems: FinalAdReviewServerItem[] = [];

  ctx.verifiedAdSegments.forEach((s1, idx) => {
    const startSec = Number(s1.startTime.toFixed(2));
    const endSec = Number(s1.endTime.toFixed(2));
    const dur = Number(Math.max(0.5, endSec - startSec).toFixed(1));
    const sigStartClean =
      startSec <= 0.35 || hasCleanPauseNear(startSec, 0.45, 0.16);
    const sigEndClean =
      endSec >= ctx.totalDurationSec - 0.35 ||
      hasCleanPauseNear(endSec, 0.45, 0.16);

    combinedItems.push({
      itemId: `sig-${idx}-${Math.round(s1.startTime * 10)}`,
      source: 'signature',
      category: s1.category || 'mid-roll-ad',
      label: s1.label.replace(/\s*\[Stage 1 Auto-Match\]$/i, '').trim(),
      startSec,
      endSec,
      durationSec: dur,
      confidence: s1.confidence ?? 0.9,
      reason: s1.reason,
      signatureId: s1.signatureId,
      startEdgeQuality: sigStartClean ? 'clean-pause' : 'tight-review',
      endEdgeQuality: sigEndClean ? 'clean-pause' : 'tight-review',
      ...(sigStartClean
        ? {}
        : {
            startEdgeNote:
              'Signature start touches continuous audio — double-check seam',
          }),
      ...(sigEndClean
        ? {}
        : {
            endEdgeNote:
              'Signature end touches continuous audio — double-check seam',
          }),
      nearbyStartPauses: getNearbyPauseTimestamps(startSec, 4.0),
      nearbyEndPauses: getNearbyPauseTimestamps(endSec, 4.0),
    });
  });

  for (let idx = 0; idx < dedupedAiAds.length; idx++) {
    const aiAd = dedupedAiAds[idx];
    const dur = Number(Math.max(0.5, aiAd.endSec - aiAd.startSec).toFixed(1));
    const itemId = `ai-${idx}-${Math.round(aiAd.startSec * 10)}-${Date.now().toString(
      36
    )}`;

    applyJobProgressInMemory(job, {
      phase: 'stage3',
      percent: 75 + Math.round(((idx + 1) / Math.max(1, dedupedAiAds.length)) * 8),
      subLabel: `Preparing preview clip ${idx + 1} of ${dedupedAiAds.length}`,
      detail: `Rendering Stage 3 review audio (${aiAd.label})`,
      waitingOn: 'FFmpeg',
      subCurrent: idx + 1,
      subTotal: dedupedAiAds.length,
      hitsFound: ctx.verifiedAdSegments.length + dedupedAiAds.length,
    });

    let previewWavPath: string | undefined;
    try {
      const tmpPrev = `${ctx.safePrefix}_ad_prev_${idx}.wav`;
      ctx.tmpFilesToClean.push(tmpPrev);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(aiAd.startSec),
          '-t',
          String(Math.max(1, dur)),
          '-i',
          ctx.tmpInputPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          tmpPrev,
        ],
        { timeout: 25000 }
      );
      if (fs.existsSync(tmpPrev)) previewWavPath = tmpPrev;
    } catch {
      // non-fatal; master-preview endpoint slices live
    }

    combinedItems.push({
      itemId,
      source: 'ai',
      category: aiAd.category,
      label: aiAd.label,
      startSec: aiAd.startSec,
      endSec: aiAd.endSec,
      durationSec: dur,
      confidence: aiAd.confidence,
      reason: aiAd.reason,
      ...(aiAd.beforeAdWords ? { beforeAdWords: aiAd.beforeAdWords } : {}),
      ...(aiAd.firstAdWords ? { firstAdWords: aiAd.firstAdWords } : {}),
      ...(aiAd.lastAdWords ? { lastAdWords: aiAd.lastAdWords } : {}),
      ...(aiAd.afterAdWords ? { afterAdWords: aiAd.afterAdWords } : {}),
      startEdgeQuality: aiAd.startEdgeQuality,
      endEdgeQuality: aiAd.endEdgeQuality,
      ...(aiAd.startEdgeNote ? { startEdgeNote: aiAd.startEdgeNote } : {}),
      ...(aiAd.endEdgeNote ? { endEdgeNote: aiAd.endEdgeNote } : {}),
      nearbyStartPauses: getNearbyPauseTimestamps(aiAd.startSec, 4.0),
      nearbyEndPauses: getNearbyPauseTimestamps(aiAd.endSec, 4.0),
      clipStartSec: aiAd.clipStartSec,
      clipEndSec: aiAd.clipEndSec,
      startOffsetSec: aiAd.startOffsetSec,
      endOffsetSec: aiAd.endOffsetSec,
      previewWavPath,
    });
  }

  combinedItems.sort((a, b) => a.startSec - b.startSec);
  // Flag back-to-back spots within 1.5s of each other & clear false tight warnings on internal ad-to-ad seams
  for (let i = 0; i < combinedItems.length - 1; i++) {
    const curr = combinedItems[i];
    const next = combinedItems[i + 1];
    if (next.startSec - curr.endSec <= 1.5) {
      curr.isBackToBackSpot = true;
      next.isBackToBackSpot = true;
      if (
        curr.endEdgeQuality === 'tight-review' &&
        curr.source === 'signature'
      ) {
        curr.endEdgeQuality = 'clean-pause';
        curr.endEdgeNote = 'Back-to-back ad seam (renders gapless)';
      }
      if (
        next.startEdgeQuality === 'tight-review' &&
        next.source === 'signature'
      ) {
        next.startEdgeQuality = 'clean-pause';
        next.startEdgeNote = 'Back-to-back ad seam (renders gapless)';
      }
    }
  }

  ctx.stage3AdReviewItems = combinedItems;
  ctx.lastTouchedMs = Date.now();

  const tightEdgeItemsCount = combinedItems.filter(
    (it) =>
      it.startEdgeQuality === 'tight-review' ||
      it.endEdgeQuality === 'tight-review'
  ).length;

  if (combinedItems.length > 0) {
    retainedForPause = true;
    pendingJobsMap.set(job.jobId, ctx);
    await updateProgress(
      {
        status: 'awaiting_ad_review',
        candidateClipsCount: scannedClipsCount,
        candidateDurationSec: totalScannedSec,
        adReviewPendingCount: combinedItems.length,
        approvalRequired: true,
        pendingApprovalCount: combinedItems.length,
        ...(debugMappings.length > 0
          ? { stage3WindowMappings: debugMappings.slice(0, 50) }
          : {}),
        stage: `Review Flagged Ads · Confirm & trim ${combinedItems.length} flagged ad(s) (${ctx.verifiedAdSegments.length} Stage 1 signature, ${dedupedAiAds.length} Stage 2 AI${
          tightEdgeItemsCount > 0
            ? ` · ${tightEdgeItemsCount} tight edge(s) flagged`
            : ''
        })`,
      },
      {
        phase: 'stage3',
        percent: 84,
        subLabel: `Ready for Ad Review (${combinedItems.length} flagged ad(s))`,
        detail: `${ctx.verifiedAdSegments.length} Stage 1 · ${dedupedAiAds.length} Stage 2 AI${
          tightEdgeItemsCount > 0
            ? ` · ${tightEdgeItemsCount} tight edge(s)`
            : ''
        }`,
        waitingOn: 'Your Review',
        subCurrent: combinedItems.length,
        subTotal: combinedItems.length,
        hitsFound: combinedItems.length,
      }
    );
    return { retainedForPause: true };
  }

  ctx.learnedSignaturesCount = 0;
  await finalizeStage4AndUploadToDrive(
    ctx,
    [],
    'Clean Episode (No Ads Detected)'
  );
  return { retainedForPause: false };
}

/**
 * Clean 2-Stage Ad Detection & Removal Pipeline Worker:
 * Stage 1: Saved Ad Signatures Scan (v2 spectral FFT + strict v1 fallback, 0 AI tokens)
 * Stage 2: AI Ad Detection on remaining audio (Pass 1 Flash-Lite sweep + Pass 2 Gemini 4 boundary zoom)
 * Review & Learn: Pause to trim/confirm flagged ads & save approved ads as signatures, then cut & upload to Drive + sync RSS.
 */
async function runFourStagePipelineWorker(params: {
  job: ServerPipelineJobState;
  accessToken: string;
  firebaseIdToken?: string;
  targetFolderId: string;
  outputFolderName: string;
}): Promise<void> {
  const { job, accessToken, firebaseIdToken, targetFolderId, outputFolderName } =
    params;

  const tmpDir = os.tmpdir();
  const safePrefix = path.join(
    tmpDir,
    `podcut_${job.jobId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  );
  const tmpFilesToClean: string[] = [];
  let jobCtx: PendingJobContext | null = null;
  let retainTmpForPause = false;

  const updateProgress = async (
    patch: Partial<ServerPipelineJobState>,
    progressPatch?: Partial<JobLiveProgress> & { phase: PipelinePhaseKey }
  ): Promise<void> => {
    Object.assign(job, patch);
    if (progressPatch) {
      applyJobProgressInMemory(job, progressPatch);
    } else {
      pipelineJobsMap.set(job.jobId, { ...job });
    }
    await syncJobToFirestoreRest(job, firebaseIdToken);
  };

  try {
    let audioBuffer: Buffer;
    let mimeType = 'audio/mpeg';
    let tmpInputPath = `${safePrefix}_source.mp3`;
    let showNameNeedsIntroFallback = false;

    let resolvedArtworkHint = job.artworkUrl;
    let sourceAudioPath = '';
    let resolvedCoverJpgPath: string | undefined;

    if (job.inputType === 'url') {
      await updateProgress(
        {
          status: 'running',
          stage: 'Resolving podcast URL & inspecting redirects',
        },
        {
          phase: 'ingest',
          percent: 4,
          subLabel: 'Downloading episode from podcast URL',
          detail: 'Following redirects & fetching audio stream',
          waitingOn: 'Podcast Host',
          hitsFound: 0,
        }
      );

      const resolved = await resolveAndFetchPodcastAudioFromUrl(
        job.sourceUrl,
        accessToken
      );
      audioBuffer = resolved.audioBuffer;
      mimeType = resolved.mimeType;
      if (!resolvedArtworkHint && resolved.artworkUrl) {
        resolvedArtworkHint = resolved.artworkUrl;
      }

      const extMatch = resolved.fileName.match(/\.(mp3|m4a|wav|ogg|aac|webm)$/i);
      const sourceExt = extMatch ? extMatch[0].toLowerCase() : '.mp3';
      tmpInputPath = `${safePrefix}_source${sourceExt}`;
      sourceAudioPath = tmpInputPath;
      tmpFilesToClean.push(tmpInputPath);
      await fs.promises.writeFile(tmpInputPath, audioBuffer);

      await updateProgress(
        {
          status: 'running',
          stage: 'Extracting podcast metadata (embedded tags & directory lookup)',
        },
        {
          phase: 'ingest',
          percent: 9,
          subLabel: 'Inspecting embedded tags & podcast directory',
          detail: `Downloaded ${(audioBuffer.length / (1024 * 1024)).toFixed(1)} MB · Resolving show & network`,
          waitingOn: 'Metadata Lookup',
          hitsFound: 0,
        }
      );

      const waterfall = await runPodcastMetadataWaterfallSteps1To3({
        tmpFilePath: tmpInputPath,
        sourceUrl: job.sourceUrl,
        finalAudioUrl: resolved.resolvedAudioUrl,
        sourceHostnames: resolved.sourceHostnames,
        contentDispositionFilename: resolved.contentDispositionFilename,
        initialFileName: resolved.fileName,
        initialShowName: resolved.showName,
        initialEpisodeTitle: resolved.episodeTitle,
        userCustomShowName: job.hasCustomShowName ? job.showName : undefined,
        userCustomEpisodeTitle: job.hasCustomEpisodeTitle
          ? job.episodeTitle
          : undefined,
        extraGenericHosts: resolved.sourceHostnames,
      });

      showNameNeedsIntroFallback =
        !job.hasCustomShowName && !waterfall.showNameResolved;

      const resolvedEffectiveShow = job.hasCustomShowName
        ? sanitizeDriveEntryName(job.showName || '', 'General Podcasts')
        : waterfall.showNameResolved
        ? sanitizeDriveEntryName(waterfall.showName, 'General Podcasts')
        : 'General Podcasts';

      const resolvedEffectiveEpisode = job.hasCustomEpisodeTitle
        ? job.episodeTitle
        : waterfall.episodeTitle;

      await updateProgress(
        {
          status: 'running',
          stage: 'Downloaded audio & resolved podcast metadata',
          showName: resolvedEffectiveShow,
          networkName: waterfall.networkName,
          ...(resolvedArtworkHint ? { artworkUrl: resolvedArtworkHint } : {}),
          episodeTitle: resolvedEffectiveEpisode,
          originalFileName: resolved.fileName,
        },
        {
          phase: 'ingest',
          percent: 11,
          subLabel: `Resolved "${resolvedEffectiveShow}"`,
          detail: waterfall.networkName
            ? `Network: ${waterfall.networkName} · Preparing Drive folders`
            : 'Preparing Drive workspace & canonical audio decode',
          waitingOn: 'Google Drive',
          hitsFound: 0,
        }
      );
    } else {
      await updateProgress(
        {
          status: 'running',
          stage: 'Downloading audio from Google Drive',
        },
        {
          phase: 'ingest',
          percent: 5,
          subLabel: 'Downloading source audio from Google Drive',
          detail: job.originalFileName || job.episodeTitle,
          waitingOn: 'Google Drive',
          hitsFound: 0,
        }
      );

      if (!job.showName && job.episodeTitle.includes(' - ')) {
        const parts = job.episodeTitle.split(' - ');
        if (parts[0].trim().length >= 2) {
          job.showName = parts[0].trim();
          job.episodeTitle = parts.slice(1).join(' - ').trim() || job.episodeTitle;
        }
      }

      const dlRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          job.driveFileId || ''
        )}?alt=media&supportsAllDrives=true`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!dlRes.ok) {
        const errText = await dlRes.text();
        throw new Error(
          `Google Drive download failed (${dlRes.status}): ${errText}`
        );
      }
      audioBuffer = Buffer.from(await dlRes.arrayBuffer());

      const extMatch = (job.originalFileName || '').match(
        /\.(mp3|m4a|wav|ogg|aac|webm)$/i
      );
      const sourceExt = extMatch ? extMatch[0].toLowerCase() : '.mp3';
      tmpInputPath = `${safePrefix}_source${sourceExt}`;
      sourceAudioPath = tmpInputPath;
      tmpFilesToClean.push(tmpInputPath);
      await fs.promises.writeFile(tmpInputPath, audioBuffer);

      const tags = await extractEmbeddedAudioTagsWithFfprobe(tmpInputPath);
      if (!job.hasCustomShowName && isUnresolvedOrGenericShowName(job.showName)) {
        if (tags.showName) job.showName = tags.showName;
        if (!job.hasCustomEpisodeTitle && tags.episodeTitle) {
          job.episodeTitle = tags.episodeTitle;
        }
        showNameNeedsIntroFallback = isUnresolvedOrGenericShowName(job.showName);
      }
      const inferredDriveNetwork = inferPodcastNetworkName({
        publisherTag: tags.publisherTag,
        showName: job.showName,
      });
      if (inferredDriveNetwork) {
        job.networkName = inferredDriveNetwork;
      }
    }

    const effectiveShowName = sanitizeDriveEntryName(
      job.showName || 'General Podcasts',
      'General Podcasts'
    );
    job.showName = effectiveShowName;

    let driveHierarchy: PendingJobContext['driveHierarchy'] = {
      rootFolderId: '',
      rootFolderLink: '',
      showFolderId: '',
      showFolderLink: '',
      transcriptShowFolderId: '',
      transcriptShowFolderLink: '',
      adSignaturesShowFolderId: '',
      adSignaturesShowFolderLink: '',
      showName: effectiveShowName,
    };
    let driveHierarchyCreated = false;

    if (!showNameNeedsIntroFallback) {
      driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
        accessToken,
        targetFolderId || 'root',
        outputFolderName || 'PodCut Studio Library',
        effectiveShowName
      );
      driveHierarchyCreated = true;
      try {
        const artRes = await resolveCohesiveShowArtwork({
          showName: driveHierarchy.showName,
          artworkUrlHint: resolvedArtworkHint,
          accessToken,
          showFolderId: driveHierarchy.showFolderId,
          sourceAudioPath,
          safePrefix,
          tmpFilesToClean,
        });
        if (artRes.artworkUrl) resolvedArtworkHint = artRes.artworkUrl;
        if (artRes.coverJpgPath) resolvedCoverJpgPath = artRes.coverJpgPath;
      } catch (artErr) {
        console.warn('Non-fatal initial show artwork lookup warning:', artErr);
      }
      await updateProgress({
        showName: driveHierarchy.showName,
        showDriveFolderLink: driveHierarchy.showFolderLink,
        adSignaturesDriveFolderLink: driveHierarchy.adSignaturesShowFolderLink,
        ...(resolvedArtworkHint ? { artworkUrl: resolvedArtworkHint } : {}),
      });
    }

    // Decode source audio ONCE into a canonical zero-PTS PCM WAV master on /tmp so
    // Pass 1, Pass 2, Stage 3 Previews, and Stage 4 Cuts are 100% sample-aligned.
    applyJobProgressInMemory(job, {
      phase: 'ingest',
      percent: 12,
      subLabel: 'Decoding canonical 44.1kHz master WAV',
      detail: 'Sample-aligning audio timeline locally with FFmpeg',
      waitingOn: 'FFmpeg',
      hitsFound: 0,
    });
    const tmpMasterWavPath = `${safePrefix}_master.wav`;
    tmpFilesToClean.push(tmpMasterWavPath);
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          tmpInputPath,
          '-vn',
          '-ar',
          '44100',
          '-c:a',
          'pcm_s16le',
          '-rf64',
          'auto',
          tmpMasterWavPath,
        ],
        { timeout: 240000 }
      );
      if (fs.existsSync(tmpMasterWavPath)) {
        const masterStat = await fs.promises.stat(tmpMasterWavPath);
        if (masterStat.size > 1024) {
          tmpInputPath = tmpMasterWavPath;
        }
      }
    } catch (masterDecodeErr) {
      console.warn(
        'Canonical PCM master WAV decode fallback to source file:',
        masterDecodeErr
      );
    }

    const probedDurationSec = await getExactDurationWithFfprobe(tmpInputPath);
    const totalDurationSec =
      probedDurationSec && probedDurationSec > 1.0
        ? probedDurationSec
        : Math.max(10, Math.round(audioBuffer.length / 16000));

    // =========================================================================
    // STAGE 1 (0 AI Tokens): Saved Ad Signatures Scan
    // =========================================================================
    await updateProgress(
      {
        originalDurationSec: totalDurationSec,
        stage: `Stage 1 (Saved Signatures · 0 AI Tokens): Scanning episode against learned Ad Signatures (${job.showName})`,
      },
      {
        phase: 'stage1',
        percent: 15,
        subLabel: 'Building 8kHz acoustic scan buffer',
        detail: `Episode duration: ${formatSec(totalDurationSec)}`,
        waitingOn: 'FFmpeg',
        hitsFound: 0,
      }
    );

    const SCAN_SAMPLE_RATE = 8000;
    const tmpScanWavPath = `${safePrefix}_scan_8k.wav`;
    tmpFilesToClean.push(tmpScanWavPath);
    let scanPcmWavBuf: Buffer | null = null;
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          tmpInputPath,
          '-ac',
          '1',
          '-ar',
          String(SCAN_SAMPLE_RATE),
          tmpScanWavPath,
        ],
        { timeout: 150000 }
      );
      if (fs.existsSync(tmpScanWavPath)) {
        scanPcmWavBuf = await fs.promises.readFile(tmpScanWavPath);
      }
    } catch (scanConvErr) {
      console.error('Stage 1 8kHz PCM conversion failed:', scanConvErr);
    }

    applyJobProgressInMemory(job, {
      phase: 'stage1',
      percent: 16,
      subLabel: 'Loading saved Ad Signatures',
      detail: 'Ordering Same-Show → Same-Network → Global',
      waitingOn: 'Firestore',
      hitsFound: 0,
    });

    const savedSignatures = await fetchUserAdSignaturesRest(
      job.ownerId,
      firebaseIdToken,
      showNameNeedsIntroFallback ? '' : job.showName || '',
      job.networkName || ''
    );

    const sameShowSigCount = savedSignatures.filter(
      (s) => s.matchTier === 'same-show'
    ).length;
    const sameNetworkSigCount = savedSignatures.filter(
      (s) => s.matchTier === 'same-network'
    ).length;
    const globalSigCount =
      savedSignatures.length - sameShowSigCount - sameNetworkSigCount;

    const bookendCueSigCount = savedSignatures.filter(
      (s) =>
        (s.matchTier === 'same-show' || s.matchTier === 'same-network') &&
        getSignatureBookendRole(s.label) !== null
    ).length;

    const tierBreakdownLabel = `${
      bookendCueSigCount > 0 ? `${bookendCueSigCount} Bookend Cue(s) First · ` : ''
    }${sameShowSigCount} Same-Show · ${sameNetworkSigCount} ${
      job.networkName || 'Network'
    } · ${globalSigCount} Global`;

    if (savedSignatures.length > 0 && !scanPcmWavBuf) {
      console.warn(
        `[Stage 1] Skipping ${savedSignatures.length} signature(s) for ${job.jobId}: 8kHz PCM scan buffer could not be created.`
      );
      await updateProgress(
        {
          stage:
            'Stage 1 warning: 8kHz scan audio unavailable — continuing to Stage 2 AI scan',
        },
        {
          phase: 'stage1',
          percent: 26,
          subLabel: '8kHz scan buffer failed — Stage 1 skipped',
          detail: `${savedSignatures.length} signature(s) could not be scanned locally`,
          waitingOn: 'FFmpeg',
          hitsFound: 0,
        }
      );
    } else if (savedSignatures.length > 0) {
      await updateProgress(
        {
          stage: `Stage 1 (Saved Signatures · 0 AI Tokens): ${
            bookendCueSigCount > 0
              ? `Scanning ${bookendCueSigCount} Bookend Audio Cue(s) FIRST → `
              : 'Checking '
          }${sameShowSigCount} Same-Show → ${sameNetworkSigCount} ${
            job.networkName ? `${job.networkName} Network` : 'Same-Network'
          } → ${globalSigCount} Global signature(s)`,
        },
        {
          phase: 'stage1',
          percent: 17,
          subLabel:
            bookendCueSigCount > 0
              ? `Scanning ${bookendCueSigCount} Bookend Cue(s) in front...`
              : `Scanning 0 / ${savedSignatures.length} signature(s)`,
          detail: tierBreakdownLabel,
          waitingOn: 'Local Matcher',
          subCurrent: 0,
          subTotal: savedSignatures.length,
          hitsFound: 0,
        }
      );
    }

    const verifiedAdSegments: PendingJobContext['verifiedAdSegments'] = [];
    let stage1MatchedCount = 0;

    if (scanPcmWavBuf && savedSignatures.length > 0) {
      const stage1Matches = scanEpisodeAgainstSavedSignatures(
        scanPcmWavBuf,
        SCAN_SAMPLE_RATE,
        totalDurationSec,
        savedSignatures,
        ({ checked, total, matchedCount }) => {
          applyJobProgressInMemory(job, {
            phase: 'stage1',
            percent: 17 + Math.round((checked / Math.max(1, total)) * 10),
            subLabel: `Scanning ${checked} / ${total} signature(s)`,
            detail: `${tierBreakdownLabel} · ${matchedCount} match(es)`,
            waitingOn: 'Local Matcher',
            subCurrent: checked,
            subTotal: total,
            hitsFound: matchedCount,
          });
        }
      );

      for (const m of stage1Matches) {
        stage1MatchedCount++;

        if (m.isBookendBracket) {
          const cleanEntryName =
            stripBookendRolePrefix(m.signature.label) || 'Entry Cue';
          const cleanExitName = m.secondarySignature
            ? stripBookendRolePrefix(m.secondarySignature.label) || 'Exit Cue'
            : cleanEntryName;
          const entryTimeStr = m.entryCueRange
            ? `${formatSec(m.entryCueRange.startTime)}–${formatSec(
                m.entryCueRange.endTime
              )}`
            : formatSec(m.startTime);
          const exitTimeStr = m.exitCueRange
            ? `${formatSec(m.exitCueRange.startTime)}–${formatSec(
                m.exitCueRange.endTime
              )}`
            : formatSec(m.endTime);

          verifiedAdSegments.push({
            category: m.signature.category || 'mid-roll-ad',
            label: `Mid-Roll Break (Bookend Cues: ${cleanEntryName} → ${cleanExitName}) [Stage 1 Auto-Match]`,
            startTime: Number(m.startTime.toFixed(2)),
            endTime: Number(m.endTime.toFixed(2)),
            signatureId: m.signature.signatureId,
            confidence: m.confidence,
            reason: `Stage 1 Bookend Audio Cue Bracket (Entry tone ${entryTimeStr} → Exit tone ${exitTimeStr} · ${Math.round(
              m.confidence * 100
            )}% tone match · Entire break cut with 0 AI tokens)`,
          });

          const entryForIncrement =
            m.signature.matchTier === 'same-show' &&
            job.networkName &&
            !m.signature.networkName
              ? { ...m.signature, networkName: job.networkName }
              : m.signature;
          await incrementAdSignatureHitCountRest(
            job.ownerId,
            firebaseIdToken,
            entryForIncrement
          );

          if (m.secondarySignature) {
            const exitForIncrement =
              m.secondarySignature.matchTier === 'same-show' &&
              job.networkName &&
              !m.secondarySignature.networkName
                ? { ...m.secondarySignature, networkName: job.networkName }
                : m.secondarySignature;
            await incrementAdSignatureHitCountRest(
              job.ownerId,
              firebaseIdToken,
              exitForIncrement
            );
          }
          continue;
        }

        const tierDesc =
          m.signature.matchTier === 'same-show'
            ? 'Same Show'
            : m.signature.matchTier === 'same-network'
            ? `Same Network: ${m.signature.networkName || job.networkName || 'Network'}`
            : 'Global';

        let snappedStart = m.startTime;
        let snappedEnd = m.endTime;
        if (m.seamHeadTrimSec && m.seamHeadTrimSec > 0) {
          snappedStart = snapCutBoundaryToMicroSilence(
            scanPcmWavBuf,
            SCAN_SAMPLE_RATE,
            m.startTime + m.seamHeadTrimSec * 0.5,
            totalDurationSec,
            Math.max(0.35, m.seamHeadTrimSec * 0.7),
            'inward-start'
          );
        }
        if (m.seamTailTrimSec && m.seamTailTrimSec > 0) {
          snappedEnd = snapCutBoundaryToMicroSilence(
            scanPcmWavBuf,
            SCAN_SAMPLE_RATE,
            m.endTime - m.seamTailTrimSec * 0.5,
            totalDurationSec,
            Math.max(0.35, m.seamTailTrimSec * 0.7),
            'inward-end'
          );
        }
        if (snappedEnd <= snappedStart + 2.0) {
          snappedStart = m.startTime;
          snappedEnd = m.endTime;
        }

        const usedSeamAlign = Boolean(
          (m.seamHeadTrimSec && m.seamHeadTrimSec > 0) ||
            (m.seamTailTrimSec && m.seamTailTrimSec > 0)
        );

        verifiedAdSegments.push({
          category: m.signature.category || 'mid-roll-ad',
          label: `${m.signature.label} [Stage 1 Auto-Match]`,
          startTime: Number(snappedStart.toFixed(2)),
          endTime: Number(snappedEnd.toFixed(2)),
          signatureId: m.signature.signatureId,
          confidence: m.confidence,
          reason: `Stage 1 ${tierDesc} Signature Match (${Math.round(
            m.confidence * 100
          )}% similarity${
            usedSeamAlign ? ' · back-to-back seam aligned' : ''
          } · Show: ${m.signature.showName})`,
        });

        const sigForHitIncrement =
          m.signature.matchTier === 'same-show' &&
          job.networkName &&
          !m.signature.networkName
            ? { ...m.signature, networkName: job.networkName }
            : m.signature;

        await incrementAdSignatureHitCountRest(
          job.ownerId,
          firebaseIdToken,
          sigForHitIncrement
        );
      }
    }

    const nowMs = Date.now();
    jobCtx = {
      createdAtMs: nowMs,
      lastTouchedMs: nowMs,
      job,
      accessToken,
      firebaseIdToken,
      targetFolderId: targetFolderId || 'root',
      outputFolderName: outputFolderName || 'PodCut Studio Library',
      tmpInputPath,
      tmpFilesToClean,
      safePrefix,
      audioBuffer,
      mimeType,
      totalDurationSec,
      scanPcmWavBuf,
      stage3AdReviewItems: [],
      driveHierarchy,
      driveHierarchyCreated,
      showNameNeedsIntroFallback,
      networkName: job.networkName,
      ...(resolvedArtworkHint ? { artworkUrl: resolvedArtworkHint } : {}),
      ...(resolvedCoverJpgPath ? { coverJpgPath: resolvedCoverJpgPath } : {}),
      ...(sourceAudioPath ? { sourceAudioPath } : {}),
      verifiedAdSegments,
      candidateClipsCount: 0,
      candidateDurationSec: 0,
      stage1MatchedCount,
      learnedSignaturesCount: 0,
      aiModelMode: job.aiModelMode || 'balanced',
    };

    await updateProgress(
      {
        stage1MatchedCount,
        stage:
          stage1MatchedCount > 0
            ? `Stage 2 (AI Detection): ${stage1MatchedCount} saved ad(s) matched in Stage 1 · Scanning remaining audio for new ads`
            : 'Stage 2 (AI Detection): Scanning episode for new ads',
      },
      {
        phase: 'stage2',
        percent: 28,
        subLabel:
          stage1MatchedCount > 0
            ? `Stage 1 matched ${stage1MatchedCount} ad(s) · Starting Stage 2`
            : 'Starting Stage 2 AI ad detection',
        detail: 'Preparing silence-aligned scan chunks',
        waitingOn: 'FFmpeg',
        hitsFound: stage1MatchedCount,
      }
    );

    const stage2Outcome = await runStage2AiSweepAndZoom(jobCtx);
    if (stage2Outcome.retainedForPause) {
      retainTmpForPause = true;
    }
  } catch (err: unknown) {
    const rawErrMsg =
      err instanceof Error
        ? err.message
        : 'Unexpected error during 4-stage ad-stripping pipeline.';
    const errMsg = formatGeminiPipelineErrorForUi(rawErrMsg);
    const highDemand = isGeminiHighDemandError(rawErrMsg);

    if (jobCtx && fs.existsSync(jobCtx.tmpInputPath)) {
      console.info(
        `4-Stage Pipeline paused cleanly for job ${job.jobId} (AI Recovery ready): ${errMsg}`
      );
      if (!jobCtx.driveHierarchy.showFolderId) {
        try {
          jobCtx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
            accessToken,
            targetFolderId || 'root',
            outputFolderName || 'PodCut Studio Library',
            sanitizeDriveEntryName(
              job.showName || 'General Podcasts',
              'General Podcasts'
            )
          );
          jobCtx.driveHierarchyCreated = true;
        } catch (hierErr) {
          console.warn('Recovery Drive hierarchy warning:', hierErr);
        }
      }
      retainTmpForPause = true;
      jobCtx.lastTouchedMs = Date.now();
      pendingJobsMap.set(job.jobId, jobCtx);
      await updateProgress(
        {
          status: 'running',
          adReviewPendingCount: 0,
          recoveryAvailable: true,
          isHighDemandError: highDemand,
          retryScheduledAt: undefined,
          stage: highDemand
            ? `AI Quota / High Demand · Paused (${jobCtx.verifiedAdSegments.length} confirmed) — Retry Later or Check Billing`
            : `AI Recovery Required · Pipeline paused (${jobCtx.verifiedAdSegments.length} confirmed)`,
          errorMessage: errMsg,
        },
        {
          phase: job.progress?.phase || 'stage2',
          percent: job.progress?.percent ?? 40,
          subLabel: highDemand
            ? 'Paused due to Gemini quota / high demand'
            : 'Paused · AI recovery ready',
          detail: `${jobCtx.verifiedAdSegments.length} confirmed ad(s) kept · Chunks & audio cached`,
          waitingOn: 'Retry / Recovery',
          hitsFound: jobCtx.verifiedAdSegments.length,
        }
      );
    } else {
      console.error(`4-Stage Pipeline error for job ${job.jobId}:`, err);
      await updateProgress({
        status: 'failed',
        adReviewPendingCount: 0,
        recoveryAvailable: false,
        isHighDemandError: highDemand,
        retryScheduledAt: undefined,
        stage: `Failed: ${errMsg}`.slice(0, 500),
        errorMessage: errMsg,
      });
    }
  } finally {
    if (!retainTmpForPause) {
      await cleanupTmpFilesList(tmpFilesToClean);
    }
  }
}

/**
 * Resumes Stage 2 AI ad detection directly on a paused PendingJobContext
 * using the already-downloaded & decoded master audio and Stage 1 hits.
 */
async function resumeStage2AiForPendingJob(jobId: string): Promise<void> {
  cancelScheduledRetryTimer(jobId);
  const ctx = pendingJobsMap.get(jobId);
  if (!ctx) return;

  const { job } = ctx;
  const updateProgress = async (
    patch: Partial<ServerPipelineJobState>,
    progressPatch?: Partial<JobLiveProgress> & { phase: PipelinePhaseKey }
  ): Promise<void> => {
    Object.assign(job, patch);
    if (progressPatch) {
      applyJobProgressInMemory(job, progressPatch);
    } else {
      pipelineJobsMap.set(job.jobId, { ...job });
    }
    await syncJobToFirestoreRest(job, ctx.firebaseIdToken);
  };

  if (!fs.existsSync(ctx.tmpInputPath)) {
    pendingJobsMap.delete(jobId);
    await updateProgress({
      status: 'failed',
      recoveryAvailable: false,
      retryScheduledAt: undefined,
      stage: 'Failed: Cached episode audio expired — please tap Re-Run',
      errorMessage:
        'Cached episode audio on the server expired before retry. Tap Re-Run to process fresh.',
    });
    return;
  }

  const attemptNum = (job.retryAttemptCount || 0) + 1;
  ctx.lastTouchedMs = Date.now();
  await updateProgress(
    {
      status: 'running',
      recoveryAvailable: false,
      retryScheduledAt: undefined,
      retryAttemptCount: attemptNum,
      errorMessage: undefined,
      stage: `Retrying Stage 2 AI Detection (Attempt #${attemptNum}) using cached episode audio...`,
    },
    {
      phase: 'stage2',
      percent: 28,
      subLabel: `Retrying Stage 2 (Attempt #${attemptNum})`,
      detail: 'Using cached master audio on server',
      waitingOn: 'FFmpeg',
      hitsFound: ctx.verifiedAdSegments.length,
    }
  );

  let retainedForPause = false;
  try {
    const stage2Outcome = await runStage2AiSweepAndZoom(ctx);
    retainedForPause = stage2Outcome.retainedForPause;
    if (!retainedForPause) {
      pendingJobsMap.delete(jobId);
      await cleanupTmpFilesList(ctx.tmpFilesToClean);
    } else {
      ctx.lastTouchedMs = Date.now();
    }
  } catch (err: unknown) {
    const rawErrMsg =
      err instanceof Error
        ? err.message
        : 'Unexpected error while retrying Stage 2 AI detection.';
    const errMsg = formatGeminiPipelineErrorForUi(rawErrMsg);
    const highDemand = isGeminiHighDemandError(rawErrMsg);

    if (fs.existsSync(ctx.tmpInputPath)) {
      console.info(
        `Stage 2 AI retry #${attemptNum} paused cleanly for ${jobId}: ${errMsg}`
      );
      ctx.lastTouchedMs = Date.now();
      pendingJobsMap.set(jobId, ctx);
      await updateProgress(
        {
          status: 'running',
          adReviewPendingCount: 0,
          recoveryAvailable: true,
          isHighDemandError: highDemand,
          retryScheduledAt: undefined,
          stage: highDemand
            ? `AI Quota / High Demand · Paused after Retry #${attemptNum} — Retry Later or Check Billing`
            : `AI Recovery Required · Retry #${attemptNum} paused`,
          errorMessage: errMsg,
        },
        {
          phase: job.progress?.phase || 'stage2',
          percent: job.progress?.percent ?? 40,
          subLabel: highDemand
            ? `Paused after Retry #${attemptNum} (quota / high demand)`
            : `Paused after Retry #${attemptNum}`,
          detail: `${ctx.verifiedAdSegments.length} confirmed ad(s) kept · Chunks & audio cached`,
          waitingOn: 'Retry / Recovery',
          hitsFound: ctx.verifiedAdSegments.length,
        }
      );
    } else {
      console.error(`Stage 2 AI retry #${attemptNum} error for ${jobId}:`, err);
      pendingJobsMap.delete(jobId);
      await updateProgress({
        status: 'failed',
        adReviewPendingCount: 0,
        recoveryAvailable: false,
        isHighDemandError: highDemand,
        retryScheduledAt: undefined,
        stage: `Failed: ${errMsg}`.slice(0, 500),
        errorMessage: errMsg,
      });
      await cleanupTmpFilesList(ctx.tmpFilesToClean);
    }
  }
}

export function registerPipelineRoutes(app: Express): void {
  startTmpFileSweeper();

  // Inspect a podcast RSS/Atom feed (or Apple Podcasts/webpage feed link) and list playable episodes
  app.post('/api/rss/inspect', async (req, res) => {
    try {
      const { url } = req.body as { url?: string };
      const trimmed = typeof url === 'string' ? url.trim() : '';
      if (!trimmed) {
        return res
          .status(400)
          .json({ error: 'Please provide an RSS feed URL to inspect.' });
      }
      const feed = await inspectPodcastRssFeed(trimmed);
      return res.json({ ok: true, feed });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not inspect that RSS feed URL.';
      const status =
        msg.includes('Only http://') ||
        msg.includes('Blocked private') ||
        msg.includes('Invalid URL') ||
        msg.includes('points directly to a single audio')
          ? 400
          : 502;
      return res.status(status).json({ error: msg });
    }
  });

  // Start the 4-Stage Asynchronous Server-Side Pipeline (URL Resolver OR Google Drive File)
  app.post('/api/pipeline/start', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Please sign in with Google first so PodCut Studio can save the cleaned episode to your Google Drive.',
        });
      }

      const {
        jobId: clientJobId,
        ownerId = '',
        firebaseIdToken,
        inputType = 'url',
        sourceUrl = '',
        driveFileId,
        showName,
        artworkUrl,
        episodeTitle,
        customEpisodeTitle,
        originalFileName,
        saveOriginalToDrive = false,
        targetFolderId = 'root',
        outputFolderName = 'PodCut Studio Library',
        delayMinutes = 0,
        aiModelMode: rawAiModelMode,
      } = req.body as {
        jobId?: string;
        ownerId?: string;
        firebaseIdToken?: string;
        inputType?: 'url' | 'drive';
        sourceUrl?: string;
        driveFileId?: string;
        showName?: string;
        artworkUrl?: string;
        episodeTitle?: string;
        customEpisodeTitle?: string;
        originalFileName?: string;
        saveOriginalToDrive?: boolean;
        targetFolderId?: string;
        outputFolderName?: string;
        delayMinutes?: number;
        aiModelMode?: AiModelMode;
      };
      const aiModelMode: AiModelMode =
        rawAiModelMode === 'groq'
          ? 'groq'
          : rawAiModelMode === 'flash-lite'
          ? 'flash-lite'
          : 'balanced';

      if (inputType === 'url' && !sourceUrl.trim()) {
        return res
          .status(400)
          .json({ error: 'Please provide a podcast URL to resolve and strip.' });
      }
      if (inputType === 'drive' && !driveFileId) {
        return res.status(400).json({
          error: 'Please select a Google Drive audio file to process.',
        });
      }

      const jobId = (clientJobId || `job-${Date.now()}`)
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 128);

      const safeDelayMin =
        typeof delayMinutes === 'number' && Number.isFinite(delayMinutes)
          ? Math.max(0, Math.min(180, Math.round(delayMinutes)))
          : 0;
      const scheduledAtMs =
        safeDelayMin > 0 ? Date.now() + safeDelayMin * 60_000 : undefined;

      const initialStage =
        safeDelayMin > 0
          ? `Scheduled Retry · Starting in ${safeDelayMin} min`
          : inputType === 'url'
          ? 'Resolving podcast URL'
          : 'Queued for Google Drive download';

      const explicitEpisodeTitle = customEpisodeTitle?.trim();
      const explicitShowName =
        showName &&
        showName.trim() &&
        showName.trim().toLowerCase() !== 'general podcasts'
          ? showName.trim().slice(0, 300)
          : undefined;
      const explicitArtworkUrl =
        typeof artworkUrl === 'string' && /^https?:\/\//i.test(artworkUrl.trim())
          ? artworkUrl.trim().slice(0, 1024)
          : undefined;

      const newJob: ServerPipelineJobState = {
        jobId,
        ownerId,
        inputType: inputType === 'drive' ? 'drive' : 'url',
        sourceUrl:
          inputType === 'url'
            ? sourceUrl.trim()
            : `drive://file/${driveFileId}`,
        ...(driveFileId ? { driveFileId } : {}),
        ...(explicitShowName
          ? { showName: explicitShowName, hasCustomShowName: true }
          : {}),
        ...(explicitArtworkUrl ? { artworkUrl: explicitArtworkUrl } : {}),
        status: 'queued',
        stage: initialStage,
        progress: {
          phase: 'ingest',
          percent: safeDelayMin > 0 ? 0 : 2,
          subLabel:
            safeDelayMin > 0
              ? `Scheduled to start in ${safeDelayMin} min`
              : initialStage,
          detail:
            inputType === 'url'
              ? 'Waiting to resolve podcast URL'
              : 'Waiting to download from Google Drive',
          waitingOn: safeDelayMin > 0 ? 'Schedule Timer' : 'Server Queue',
          hitsFound: 0,
          jobStartedAt: Date.now(),
          phaseStartedAt: Date.now(),
        },
        episodeTitle: (
          explicitEpisodeTitle ||
          episodeTitle ||
          sourceUrl ||
          'Podcast Episode'
        ).slice(0, 300),
        ...(explicitEpisodeTitle ? { hasCustomEpisodeTitle: true } : {}),
        ...(originalFileName ? { originalFileName } : {}),
        saveOriginalToDrive: Boolean(saveOriginalToDrive),
        aiModelMode,
        ...(scheduledAtMs ? { retryScheduledAt: scheduledAtMs } : {}),
      };

      pipelineJobsMap.set(jobId, newJob);

      const launchWorker = () => {
        cancelScheduledRetryTimer(jobId);
        scheduledStartCallbacksMap.delete(jobId);
        const curJob = pipelineJobsMap.get(jobId) || newJob;
        if (curJob.status === 'cancelled') return;
        curJob.retryScheduledAt = undefined;
        curJob.stage =
          inputType === 'url'
            ? 'Resolving podcast URL'
            : 'Queued for Google Drive download';
        applyJobProgressInMemory(curJob, {
          phase: 'ingest',
          percent: 3,
          subLabel: curJob.stage,
          detail: 'Starting pipeline worker',
          waitingOn: inputType === 'url' ? 'Podcast Host' : 'Google Drive',
          jobStartedAt: Date.now(),
        });
        void runFourStagePipelineWorker({
          job: curJob,
          accessToken,
          firebaseIdToken,
          targetFolderId: targetFolderId || 'root',
          outputFolderName: outputFolderName.trim() || 'PodCut Studio Library',
        });
      };

      if (safeDelayMin > 0) {
        if (ownerId && firebaseIdToken) {
          void fetchUserAdSignaturesRest(
            ownerId,
            firebaseIdToken,
            explicitShowName || '',
            ''
          ).catch(() => {});
        }
        scheduledStartCallbacksMap.set(jobId, launchWorker);
        const timer = setTimeout(() => {
          launchWorker();
        }, safeDelayMin * 60_000);
        timer.unref();
        scheduledRetryTimersMap.set(jobId, timer);
        void syncJobToFirestoreRest(newJob, firebaseIdToken);
      } else {
        launchWorker();
      }

      return res.json({ jobId, job: newJob });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to queue 4-stage podcast ad-stripping job.';
      return res.status(500).json({ error: msg });
    }
  });

  // Live server status of all 4-stage pipeline jobs
  app.get('/api/pipeline/jobs', (_req, res) => {
    const jobs = Array.from(pipelineJobsMap.values()).sort((a, b) =>
      b.jobId.localeCompare(a.jobId)
    );
    return res.json({ jobs });
  });

  // Signed master audio sub-range WAV stream for Stage 3 Ad Review playback
  app.get('/api/pipeline/jobs/:jobId/master-preview', async (req, res) => {
    const jobId = req.params.jobId;
    if (
      !verifyTempMediaToken(`preview:${jobId}`, req.query.exp, req.query.sig)
    ) {
      return res.status(403).json({
        error: 'Invalid or expired signed media token for ad preview.',
      });
    }

    const ctx = pendingJobsMap.get(jobId);
    if (!ctx) {
      return res.status(404).json({
        error: 'No active ad review session found for this job.',
      });
    }
    ctx.lastTouchedMs = Date.now();

    try {
      const rawStart = Number(req.query.start);
      const rawEnd = Number(req.query.end);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
        return res.status(400).json({
          error: 'Valid start and end query timestamps are required.',
        });
      }

      const startSec = Math.max(
        0,
        Math.min(Math.max(0, ctx.totalDurationSec - 0.5), rawStart)
      );
      const endSec = Math.min(
        ctx.totalDurationSec,
        Math.max(startSec + 0.5, rawEnd)
      );
      const dur = Math.min(
        180,
        Math.max(0.5, Number((endSec - startSec).toFixed(2)))
      );

      const rawCutAt =
        req.query.cutAt !== undefined ? Number(req.query.cutAt) : NaN;
      const hasCutPip =
        Number.isFinite(rawCutAt) &&
        rawCutAt > startSec + 0.15 &&
        rawCutAt < endSec - 0.15;

      const matchingCached = !hasCutPip
        ? (ctx.stage3AdReviewItems || []).find(
            (item) =>
              item.previewWavPath &&
              fs.existsSync(item.previewWavPath) &&
              Math.abs(item.startSec - startSec) < 0.01 &&
              Math.abs(item.endSec - endSec) < 0.01
          )
        : undefined;

      let wavPath = matchingCached?.previewWavPath;
      if (!wavPath || !fs.existsSync(wavPath)) {
        const pipSuffix = hasCutPip
          ? `_pip_${Math.round(rawCutAt * 1000)}`
          : '';
        const previewPath = `${ctx.safePrefix}_master_prev_${Math.round(
          startSec * 1000
        )}_${Math.round(endSec * 1000)}${pipSuffix}.wav`;
        ctx.tmpFilesToClean.push(previewPath);

        if (hasCutPip) {
          const preDur = Math.max(0.1, Number((rawCutAt - startSec).toFixed(3)));
          const postDur = Math.max(0.1, Number((endSec - rawCutAt).toFixed(3)));
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-hide_banner',
              '-loglevel',
              'error',
              '-ss',
              startSec.toFixed(3),
              '-t',
              preDur.toFixed(3),
              '-i',
              ctx.tmpInputPath,
              '-f',
              'lavfi',
              '-i',
              'sine=frequency=880:sample_rate=16000:duration=0.065',
              '-ss',
              rawCutAt.toFixed(3),
              '-t',
              postDur.toFixed(3),
              '-i',
              ctx.tmpInputPath,
              '-filter_complex',
              '[0:a]aformat=sample_rates=16000:channel_layouts=mono[a0];[1:a]volume=0.18,afade=t=in:st=0:d=0.01,afade=t=out:st=0.05:d=0.015,aformat=sample_rates=16000:channel_layouts=mono[pip];[2:a]aformat=sample_rates=16000:channel_layouts=mono[a2];[a0][pip][a2]concat=n=3:v=0:a=1[out]',
              '-map',
              '[out]',
              '-ac',
              '1',
              '-ar',
              '16000',
              previewPath,
            ],
            { timeout: 30000 }
          );
        } else {
          await execFileAsync(
            'ffmpeg',
            [
              '-y',
              '-hide_banner',
              '-loglevel',
              'error',
              '-ss',
              startSec.toFixed(3),
              '-t',
              dur.toFixed(3),
              '-i',
              ctx.tmpInputPath,
              '-ac',
              '1',
              '-ar',
              '16000',
              previewPath,
            ],
            { timeout: 30000 }
          );
        }
        wavPath = previewPath;
      }

      if (!wavPath || !fs.existsSync(wavPath)) {
        return res.status(404).json({ error: 'Preview WAV clip unavailable.' });
      }
      const buf = await fs.promises.readFile(wavPath);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buf);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to stream master interval preview.';
      return res.status(500).json({ error: msg });
    }
  });

  // Live 5-second crossfaded Join Preview — uses the EXACT same -ss/-t/acrossfade FFmpeg pipeline as Stage 4!
  app.get('/api/pipeline/jobs/:jobId/join-preview', async (req, res) => {
    const jobId = req.params.jobId;
    if (
      !verifyTempMediaToken(`preview:${jobId}`, req.query.exp, req.query.sig)
    ) {
      return res.status(403).json({
        error: 'Invalid or expired signed media token for join preview.',
      });
    }

    const ctx = pendingJobsMap.get(jobId);
    if (!ctx) {
      return res.status(404).json({
        error: 'No active ad review session found for this job.',
      });
    }
    ctx.lastTouchedMs = Date.now();

    try {
      const rawStart = Number(req.query.start);
      const rawEnd = Number(req.query.end);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
        return res.status(400).json({
          error: 'Valid start and end query timestamps are required.',
        });
      }

      const startSec = Math.max(0, Math.min(ctx.totalDurationSec, rawStart));
      const endSec = Math.max(
        startSec,
        Math.min(ctx.totalDurationSec, rawEnd)
      );

      const preStart = Math.max(0, startSec - 2.5);
      const preDur = Math.max(0, startSec - preStart);
      const postEnd = Math.min(ctx.totalDurationSec, endSec + 2.5);
      const postDur = Math.max(0, postEnd - endSec);

      const joinPath = `${ctx.safePrefix}_join_prev_${Math.round(
        startSec * 1000
      )}_${Math.round(endSec * 1000)}.wav`;
      ctx.tmpFilesToClean.push(joinPath);

      if (preDur >= 0.25 && postDur >= 0.25) {
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            preStart.toFixed(3),
            '-t',
            preDur.toFixed(3),
            '-i',
            ctx.tmpInputPath,
            '-ss',
            endSec.toFixed(3),
            '-t',
            postDur.toFixed(3),
            '-i',
            ctx.tmpInputPath,
            '-filter_complex',
            '[0:a][1:a]acrossfade=d=0.03:c1=tri:c2=tri[out]',
            '-map',
            '[out]',
            '-ac',
            '1',
            '-ar',
            '16000',
            joinPath,
          ],
          { timeout: 30000 }
        );
      } else if (postDur >= 0.25) {
        const soloEnd = Math.min(ctx.totalDurationSec, endSec + 3.5);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            endSec.toFixed(3),
            '-t',
            Math.max(0.5, soloEnd - endSec).toFixed(3),
            '-i',
            ctx.tmpInputPath,
            '-ac',
            '1',
            '-ar',
            '16000',
            joinPath,
          ],
          { timeout: 30000 }
        );
      } else if (preDur >= 0.25) {
        const soloStart = Math.max(0, startSec - 3.5);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            soloStart.toFixed(3),
            '-t',
            Math.max(0.5, startSec - soloStart).toFixed(3),
            '-i',
            ctx.tmpInputPath,
            '-ac',
            '1',
            '-ar',
            '16000',
            joinPath,
          ],
          { timeout: 30000 }
        );
      } else {
        return res
          .status(400)
          .json({ error: 'Selected cut spans the entire episode.' });
      }

      if (!fs.existsSync(joinPath)) {
        return res
          .status(404)
          .json({ error: 'Join preview WAV clip unavailable.' });
      }
      const buf = await fs.promises.readFile(joinPath);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buf);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to render live join preview.';
      return res.status(500).json({ error: msg });
    }
  });

  // Stage 3 Ad Review payload
  app.get('/api/pipeline/jobs/:jobId/ad-review', (req, res) => {
    const ctx = pendingJobsMap.get(req.params.jobId);
    if (!ctx) {
      return res.status(404).json({
        error: 'No active Ad Review session found for this job.',
      });
    }
    ctx.lastTouchedMs = Date.now();

    const { exp, sig } = signTempMediaToken(`preview:${ctx.job.jobId}`);
    const items = (ctx.stage3AdReviewItems || []).map(
      ({ previewWavPath: _p, ...rest }) => ({
        ...rest,
        originalStartSec: rest.startSec,
        originalEndSec: rest.endSec,
        selectedForCut: true,
        saveAsSignature: rest.source === 'ai',
        signedPreviewUrl: `/api/pipeline/jobs/${encodeURIComponent(
          ctx.job.jobId
        )}/master-preview?start=${encodeURIComponent(
          String(rest.startSec)
        )}&end=${encodeURIComponent(String(rest.endSec))}&exp=${exp}&sig=${sig}`,
      })
    );

    return res.json({
      job: ctx.job,
      totalDurationSec: ctx.totalDurationSec,
      previewExp: exp,
      previewSig: sig,
      items,
    });
  });

  // Final Cut, Signature Learning, Drive Upsert & RSS Auto-Update
  app.post('/api/pipeline/jobs/:jobId/finish', async (req, res) => {
    const jobId = req.params.jobId;
    const ctx = pendingJobsMap.get(jobId);
    if (!ctx) {
      return res.status(404).json({
        error: 'Ad review session not found or has already been finalized.',
      });
    }
    ctx.lastTouchedMs = Date.now();

    try {
      const authHeader = req.headers.authorization || '';
      const freshToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (freshToken) {
        ctx.accessToken = freshToken;
      }

      const {
        items = [],
        showName,
        episodeTitle,
        firebaseIdToken,
      } = req.body as {
        items?: Array<{
          itemId: string;
          cut: boolean;
          saveAsSignature?: boolean;
          learnBookendCues?: boolean;
          bookendCueMode?:
            | 'entry_and_exit'
            | 'shared_both'
            | 'entry_only'
            | 'exit_only';
          bookendCueWindowSec?: number;
          label?: string;
          category?: string;
          startSec?: number;
          endSec?: number;
          manuallyNudged?: boolean;
        }>;
        showName?: string;
        episodeTitle?: string;
        firebaseIdToken?: string;
      };

      if (firebaseIdToken) {
        ctx.firebaseIdToken = firebaseIdToken;
      }

      if (typeof episodeTitle === 'string' && episodeTitle.trim()) {
        ctx.job.episodeTitle = episodeTitle.trim().slice(0, 300);
        ctx.job.hasCustomEpisodeTitle = true;
      }

      if (typeof showName === 'string' && showName.trim()) {
        const sanitizedShow = sanitizeDriveEntryName(
          showName.trim(),
          'General Podcasts'
        );
        if (sanitizedShow !== ctx.job.showName || !ctx.driveHierarchyCreated) {
          if (sanitizedShow !== ctx.job.showName) {
            ctx.coverJpgPath = undefined;
            ctx.artworkUrl = undefined;
            ctx.job.artworkUrl = undefined;
          }
          ctx.job.showName = sanitizedShow;
          ctx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
            ctx.accessToken,
            ctx.targetFolderId || 'root',
            ctx.outputFolderName || 'PodCut Studio Library',
            sanitizedShow
          );
          ctx.driveHierarchyCreated = true;
          ctx.job.showDriveFolderLink = ctx.driveHierarchy.showFolderLink;
          ctx.job.adSignaturesDriveFolderLink =
            ctx.driveHierarchy.adSignaturesShowFolderLink;
        }
      } else if (!ctx.driveHierarchyCreated) {
        ctx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
          ctx.accessToken,
          ctx.targetFolderId || 'root',
          ctx.outputFolderName || 'PodCut Studio Library',
          sanitizeDriveEntryName(
            ctx.job.showName || 'General Podcasts',
            'General Podcasts'
          )
        );
        ctx.driveHierarchyCreated = true;
      }

      const decisionMap = new Map(
        (Array.isArray(items) ? items : []).map((it) => [String(it.itemId), it])
      );

      const finalSegmentsToStrip: Array<{
        category: string;
        label: string;
        startTime: number;
        endTime: number;
        reason: string;
        manuallyNudged?: boolean;
      }> = [];
      let newlyLearned = 0;

      for (const item of ctx.stage3AdReviewItems || []) {
        const dec = decisionMap.get(item.itemId);
        const shouldCut = dec ? Boolean(dec.cut) : true;
        if (!shouldCut) {
          continue;
        }

        const effectiveStart =
          typeof dec?.startSec === 'number' && Number.isFinite(dec.startSec)
            ? Math.max(0, Math.min(ctx.totalDurationSec, dec.startSec))
            : item.startSec;
        const effectiveEnd =
          typeof dec?.endSec === 'number' && Number.isFinite(dec.endSec)
            ? Math.min(
                ctx.totalDurationSec,
                Math.max(effectiveStart, dec.endSec)
              )
            : item.endSec;

        if (effectiveEnd <= effectiveStart + 0.5) continue;

        const effectiveLabel =
          (dec?.label || item.label).trim().slice(0, 200) || item.label;
        const effectiveCategory = (
          dec?.category ||
          item.category ||
          'mid-roll-ad'
        )
          .trim()
          .slice(0, 64);

        const wasTrimmedByUser =
          Boolean(dec?.manuallyNudged) ||
          Math.abs(effectiveStart - item.startSec) >= 0.05 ||
          Math.abs(effectiveEnd - item.endSec) >= 0.05;

        finalSegmentsToStrip.push({
          category: effectiveCategory,
          label: effectiveLabel,
          startTime: effectiveStart,
          endTime: effectiveEnd,
          manuallyNudged: wasTrimmedByUser,
          reason:
            item.source === 'signature'
              ? `Verified Signature Cut (${item.reason})`
              : `Confirmed Stage 2 AI Cut (${item.reason})`,
        });

        if (item.source === 'ai' && dec?.saveAsSignature) {
          applyJobProgressInMemory(ctx.job, {
            phase: 'stage4',
            percent: 86,
            subLabel: `Learning signature: ${effectiveLabel}`,
            detail: 'Saving fingerprint to Firestore & Drive',
            waitingOn: 'Firestore & Drive',
            hitsFound: finalSegmentsToStrip.length,
          });
          const isNew = await incorporateApprovedAdSignature(
            ctx,
            {
              category: effectiveCategory,
              label: effectiveLabel,
              startTime: effectiveStart,
              endTime: effectiveEnd,
              reason: item.reason,
              respectManualTrim: wasTrimmedByUser,
              previewWavPath: wasTrimmedByUser
                ? undefined
                : item.previewWavPath,
            },
            'manual-ui'
          );
          if (isNew) newlyLearned++;
        }

        if (dec?.learnBookendCues) {
          const cueWinSec = Math.max(
            1.2,
            Math.min(8.0, Number(dec.bookendCueWindowSec) || 3.0)
          );
          const cueMode = dec.bookendCueMode || 'entry_and_exit';
          const showBase = ctx.job.showName || 'Podcast';
          const segDur = effectiveEnd - effectiveStart;

          if (
            (cueMode === 'entry_and_exit' || cueMode === 'entry_only') &&
            segDur >= cueWinSec
          ) {
            const entryEnd = Math.min(effectiveEnd, effectiveStart + cueWinSec);
            const entryLabel = formatBookendRolePrefix(
              'entry',
              `${showBase} Midroll Entry Tone`
            );
            applyJobProgressInMemory(ctx.job, {
              phase: 'stage4',
              percent: 87,
              subLabel: `Learning Bookend Entry Cue (${cueWinSec.toFixed(1)}s)`,
              detail: 'Saving entry tone fingerprint to run first in Stage 1',
              waitingOn: 'Firestore & Drive',
              hitsFound: finalSegmentsToStrip.length,
            });
            const isNewEntry = await incorporateApprovedAdSignature(
              ctx,
              {
                category: effectiveCategory,
                label: entryLabel,
                startTime: effectiveStart,
                endTime: entryEnd,
                reason: `Bookend Entry Audio Cue (${formatSec(
                  effectiveStart
                )}–${formatSec(entryEnd)})`,
                respectManualTrim: true,
              },
              'manual-ui'
            );
            if (isNewEntry) newlyLearned++;
          }

          if (
            (cueMode === 'entry_and_exit' || cueMode === 'exit_only') &&
            segDur >= cueWinSec
          ) {
            const exitStart = Math.max(
              effectiveStart,
              effectiveEnd - cueWinSec
            );
            const exitLabel = formatBookendRolePrefix(
              'exit',
              `${showBase} Midroll Exit Tone`
            );
            applyJobProgressInMemory(ctx.job, {
              phase: 'stage4',
              percent: 88,
              subLabel: `Learning Bookend Exit Cue (${cueWinSec.toFixed(1)}s)`,
              detail: 'Saving exit tone fingerprint to run first in Stage 1',
              waitingOn: 'Firestore & Drive',
              hitsFound: finalSegmentsToStrip.length,
            });
            const isNewExit = await incorporateApprovedAdSignature(
              ctx,
              {
                category: effectiveCategory,
                label: exitLabel,
                startTime: exitStart,
                endTime: effectiveEnd,
                reason: `Bookend Exit Audio Cue (${formatSec(
                  exitStart
                )}–${formatSec(effectiveEnd)})`,
                respectManualTrim: true,
              },
              'manual-ui'
            );
            if (isNewExit) newlyLearned++;
          }

          if (cueMode === 'shared_both' && segDur >= cueWinSec) {
            const sharedEnd = Math.min(
              effectiveEnd,
              effectiveStart + cueWinSec
            );
            const sharedLabel = formatBookendRolePrefix(
              'both',
              `${showBase} Midroll Shared Bookend Tone`
            );
            applyJobProgressInMemory(ctx.job, {
              phase: 'stage4',
              percent: 87,
              subLabel: `Learning Shared Bookend Cue (${cueWinSec.toFixed(1)}s)`,
              detail:
                'Saving shared entry/exit tone fingerprint to run first in Stage 1',
              waitingOn: 'Firestore & Drive',
              hitsFound: finalSegmentsToStrip.length,
            });
            const isNewShared = await incorporateApprovedAdSignature(
              ctx,
              {
                category: effectiveCategory,
                label: sharedLabel,
                startTime: effectiveStart,
                endTime: sharedEnd,
                reason: `Shared Bookend Entry/Exit Audio Cue (${formatSec(
                  effectiveStart
                )}–${formatSec(sharedEnd)})`,
                respectManualTrim: true,
              },
              'manual-ui'
            );
            if (isNewShared) newlyLearned++;
          }
        }
      }

      ctx.learnedSignaturesCount =
        (ctx.learnedSignaturesCount || 0) + newlyLearned;
      await finalizeStage4AndUploadToDrive(
        ctx,
        finalSegmentsToStrip,
        finalSegmentsToStrip.length > 0
          ? 'Ads Removed'
          : 'Reviewed (No Cuts Applied)'
      );
      pendingJobsMap.delete(jobId);

      return res.json({
        ok: true,
        job: ctx.job,
        cutCount: finalSegmentsToStrip.length,
        newlyLearned,
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to remove ads and upload clean episode.';
      return res.status(500).json({ error: msg });
    }
  });

  // Resolve a paused job: Scrap or Save As-Is to Google Drive
  app.post('/api/pipeline/jobs/:jobId/resolve', async (req, res) => {
    const jobId = req.params.jobId;
    const ctx = pendingJobsMap.get(jobId);
    if (!ctx) {
      return res.status(404).json({
        error: 'Session not found or has already been resolved/scrapped.',
      });
    }
    ctx.lastTouchedMs = Date.now();

    try {
      const authHeader = req.headers.authorization || '';
      const freshToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (freshToken) {
        ctx.accessToken = freshToken;
      }

      const { action, firebaseIdToken, showName, episodeTitle } = req.body as {
        action?: 'scrap' | 'save-as-is';
        firebaseIdToken?: string;
        showName?: string;
        episodeTitle?: string;
      };

      if (firebaseIdToken) {
        ctx.firebaseIdToken = firebaseIdToken;
      }

      if (typeof episodeTitle === 'string' && episodeTitle.trim()) {
        ctx.job.episodeTitle = episodeTitle.trim().slice(0, 300);
        ctx.job.hasCustomEpisodeTitle = true;
      }

      if (typeof showName === 'string' && showName.trim()) {
        const sanitizedShow = sanitizeDriveEntryName(
          showName.trim(),
          'General Podcasts'
        );
        if (sanitizedShow !== ctx.job.showName) {
          ctx.coverJpgPath = undefined;
          ctx.artworkUrl = undefined;
          ctx.job.artworkUrl = undefined;
          ctx.job.showName = sanitizedShow;
          if (action === 'save-as-is') {
            ctx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
              ctx.accessToken,
              ctx.targetFolderId || 'root',
              ctx.outputFolderName || 'PodCut Studio Library',
              sanitizedShow
            );
            ctx.driveHierarchyCreated = true;
            ctx.job.showDriveFolderLink = ctx.driveHierarchy.showFolderLink;
            ctx.job.adSignaturesDriveFolderLink =
              ctx.driveHierarchy.adSignaturesShowFolderLink;
          }
        }
      }

      if (action === 'scrap') {
        cancelScheduledRetryTimer(jobId);
        scheduledStartCallbacksMap.delete(jobId);
        pendingJobsMap.delete(jobId);
        Object.assign(ctx.job, {
          status: 'cancelled',
          recoveryAvailable: false,
          retryScheduledAt: undefined,
          approvalRequired: false,
          pendingApprovalCount: 0,
          adReviewPendingCount: 0,
          stage: 'Scrapped by user after review / recovery pause',
        });
        pipelineJobsMap.set(jobId, { ...ctx.job });
        await syncJobToFirestoreRest(ctx.job, ctx.firebaseIdToken);
        await cleanupTmpFilesList(ctx.tmpFilesToClean);
        return res.json({ ok: true, job: ctx.job });
      }

      if (action === 'save-as-is') {
        cancelScheduledRetryTimer(jobId);
        scheduledStartCallbacksMap.delete(jobId);
        ctx.job.retryScheduledAt = undefined;
        if (!ctx.driveHierarchyCreated) {
          ctx.driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
            ctx.accessToken,
            ctx.targetFolderId || 'root',
            ctx.outputFolderName || 'PodCut Studio Library',
            sanitizeDriveEntryName(
              ctx.job.showName || 'General Podcasts',
              'General Podcasts'
            )
          );
          ctx.driveHierarchyCreated = true;
        }
        await finalizeStage4AndUploadToDrive(
          ctx,
          ctx.verifiedAdSegments,
          'Saved As-Is'
        );
        pendingJobsMap.delete(jobId);
        return res.json({ ok: true, job: ctx.job });
      }

      return res.status(400).json({
        error: 'Invalid action. Expected scrap or save-as-is.',
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Failed to resolve paused job.';
      return res.status(500).json({ error: msg });
    }
  });

  // Retry Stage 2 AI Detection immediately OR schedule a delayed automatic retry (1–180 minutes)
  app.post('/api/pipeline/jobs/:jobId/retry-ai', async (req, res) => {
    const jobId = req.params.jobId;
    const {
      delayMinutes = 0,
      cancelSchedule = false,
      firebaseIdToken,
      aiModelMode: rawAiModelMode,
    } = (req.body || {}) as {
      delayMinutes?: number;
      cancelSchedule?: boolean;
      firebaseIdToken?: string;
      aiModelMode?: AiModelMode;
    };
    const requestedAiModelMode: AiModelMode | undefined =
      rawAiModelMode === 'groq'
        ? 'groq'
        : rawAiModelMode === 'flash-lite'
        ? 'flash-lite'
        : rawAiModelMode === 'balanced'
        ? 'balanced'
        : undefined;

    const authHeader = req.headers.authorization || '';
    const freshToken = authHeader.replace(/^Bearer\s+/i, '').trim();

    // Case 1: Job is waiting on a scheduled delayed /start callback
    const scheduledStartCb = scheduledStartCallbacksMap.get(jobId);
    const queuedJob = pipelineJobsMap.get(jobId);
    if (scheduledStartCb && queuedJob && !pendingJobsMap.has(jobId)) {
      if (requestedAiModelMode) {
        queuedJob.aiModelMode = requestedAiModelMode;
      }
      cancelScheduledRetryTimer(jobId);
      if (cancelSchedule) {
        scheduledStartCallbacksMap.delete(jobId);
        queuedJob.status = 'cancelled';
        queuedJob.retryScheduledAt = undefined;
        queuedJob.stage = 'Scheduled retry cancelled by user';
        pipelineJobsMap.set(jobId, { ...queuedJob });
        await syncJobToFirestoreRest(queuedJob, firebaseIdToken);
        return res.json({ ok: true, mode: 'cancelled', job: queuedJob });
      }
      const safeDelayMin =
        typeof delayMinutes === 'number' && Number.isFinite(delayMinutes)
          ? Math.max(0, Math.min(180, Math.round(delayMinutes)))
          : 0;
      if (safeDelayMin <= 0) {
        scheduledStartCb();
        return res.json({
          ok: true,
          mode: 'immediate',
          job: pipelineJobsMap.get(jobId) || queuedJob,
        });
      }
      const nextAt = Date.now() + safeDelayMin * 60_000;
      queuedJob.retryScheduledAt = nextAt;
      queuedJob.stage = `Scheduled Retry · Starting in ${safeDelayMin} min`;
      pipelineJobsMap.set(jobId, { ...queuedJob });
      const timer = setTimeout(() => {
        scheduledStartCb();
      }, safeDelayMin * 60_000);
      timer.unref();
      scheduledRetryTimersMap.set(jobId, timer);
      await syncJobToFirestoreRest(queuedJob, firebaseIdToken);
      return res.json({
        ok: true,
        mode: 'scheduled',
        retryScheduledAt: nextAt,
        job: queuedJob,
      });
    }

    // Case 2: Job is paused in AI Recovery with cached audio in pendingJobsMap
    const ctx = pendingJobsMap.get(jobId);
    if (!ctx) {
      return res.status(404).json({
        error:
          'Cached AI recovery session expired. Use Re-Run or schedule a fresh delayed retry instead.',
      });
    }

    ctx.lastTouchedMs = Date.now();
    if (freshToken) {
      ctx.accessToken = freshToken;
    }
    if (firebaseIdToken) {
      ctx.firebaseIdToken = firebaseIdToken;
    }
    if (requestedAiModelMode) {
      ctx.aiModelMode = requestedAiModelMode;
      ctx.job.aiModelMode = requestedAiModelMode;
    }

    cancelScheduledRetryTimer(jobId);

    if (cancelSchedule) {
      ctx.job.retryScheduledAt = undefined;
      ctx.job.recoveryAvailable = true;
      ctx.job.stage =
        'Scheduled retry cancelled · Paused — Retry Now or Schedule Later';
      pipelineJobsMap.set(jobId, { ...ctx.job });
      await syncJobToFirestoreRest(ctx.job, ctx.firebaseIdToken);
      return res.json({ ok: true, mode: 'cancelled', job: ctx.job });
    }

    const safeDelayMin =
      typeof delayMinutes === 'number' && Number.isFinite(delayMinutes)
        ? Math.max(0, Math.min(180, Math.round(delayMinutes)))
        : 0;

    if (safeDelayMin <= 0) {
      ctx.job.retryScheduledAt = undefined;
      ctx.job.recoveryAvailable = false;
      ctx.job.stage = 'Resuming Stage 2 AI Detection now...';
      pipelineJobsMap.set(jobId, { ...ctx.job });
      void resumeStage2AiForPendingJob(jobId);
      return res.json({ ok: true, mode: 'immediate', job: ctx.job });
    }

    const retryAtMs = Date.now() + safeDelayMin * 60_000;
    ctx.job.retryScheduledAt = retryAtMs;
    ctx.job.recoveryAvailable = true;
    ctx.job.stage = `Scheduled AI Retry in ${safeDelayMin} min · Audio cached on server`;
    applyJobProgressInMemory(ctx.job, {
      phase: ctx.job.progress?.phase || 'stage2',
      percent: ctx.job.progress?.percent ?? 40,
      subLabel: `Scheduled AI retry in ${safeDelayMin} min`,
      detail: 'Audio cached on server · Will resume automatically',
      waitingOn: 'Schedule Timer',
      hitsFound: ctx.verifiedAdSegments.length,
    });
    await syncJobToFirestoreRest(ctx.job, ctx.firebaseIdToken);

    const timer = setTimeout(() => {
      void resumeStage2AiForPendingJob(jobId);
    }, safeDelayMin * 60_000);
    timer.unref();
    scheduledRetryTimersMap.set(jobId, timer);

    return res.json({
      ok: true,
      mode: 'scheduled',
      retryScheduledAt: retryAtMs,
      job: ctx.job,
    });
  });

  // 0-Token Re-Cut from Saved Cut Log:
  // Re-renders a completed job's clean MP3 directly from its already-approved removedAdTimestamps
  // without running Stage 1 or Stage 2 AI, and uploads under the full non-truncated episode title.
  app.post('/api/pipeline/recut-from-saved-log', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error: 'Google Drive access token required to restore clean MP3.',
        });
      }

      const {
        jobId,
        inputType = 'url',
        sourceUrl = '',
        driveFileId = '',
        showName = 'General Podcasts',
        artworkUrl = '',
        episodeTitle = 'Podcast Episode',
        originalFileName = '',
        saveOriginalToDrive = false,
        outputFolderName = 'PodCut Studio Library',
        targetFolderId = 'root',
        removedAdTimestamps = [],
        stage1MatchedCount = 0,
        learnedSignaturesCount = 0,
        candidateClipsCount = 0,
        candidateDurationSec = 0,
        firebaseIdToken,
      } = (req.body || {}) as {
        jobId?: string;
        inputType?: 'url' | 'drive';
        sourceUrl?: string;
        driveFileId?: string;
        showName?: string;
        artworkUrl?: string;
        episodeTitle?: string;
        originalFileName?: string;
        saveOriginalToDrive?: boolean;
        outputFolderName?: string;
        targetFolderId?: string;
        removedAdTimestamps?: string[];
        stage1MatchedCount?: number;
        learnedSignaturesCount?: number;
        candidateClipsCount?: number;
        candidateDurationSec?: number;
        firebaseIdToken?: string;
      };

      const parseClockToSec = (clock: string): number | null => {
        const parts = clock
          .trim()
          .split(':')
          .map((p) => Number(p));
        if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
        if (parts.length === 2) {
          return parts[0] * 60 + parts[1];
        }
        if (parts.length === 3) {
          return parts[0] * 3600 + parts[1] * 60 + parts[2];
        }
        return null;
      };

      const parsedSegments: Array<{
        category: string;
        label: string;
        startTime: number;
        endTime: number;
        reason: string;
      }> = [];

      for (const rawLine of Array.isArray(removedAdTimestamps)
        ? removedAdTimestamps
        : []) {
        const m = String(rawLine).match(
          /^\[([0-9:.\s]+)\s*-\s*([0-9:.\s]+)\]\s*([^:]+):\s*(.*)$/
        );
        if (!m) continue;
        const startSec = parseClockToSec(m[1]);
        const endSec = parseClockToSec(m[2]);
        if (
          startSec === null ||
          endSec === null ||
          endSec <= startSec + 0.2
        ) {
          continue;
        }
        parsedSegments.push({
          category: 'mid-roll-ad',
          label: m[3].trim() || 'Confirmed Ad Cut',
          startTime: startSec,
          endTime: endSec,
          reason: m[4].trim() || 'Restored from saved cut log',
        });
      }

      if (parsedSegments.length === 0) {
        return res.status(400).json({
          error:
            'No valid [MM:SS - MM:SS] cut timestamps found in this job’s saved cut log.',
        });
      }

      const activeJobId =
        (jobId && jobId.trim()) ||
        `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const existingServerJob = pipelineJobsMap.get(activeJobId);
      const ownerId =
        existingServerJob?.ownerId ||
        extractUidFromFirebaseJwt(firebaseIdToken) ||
        'anonymous';

      const jobState: ServerPipelineJobState = existingServerJob || {
        jobId: activeJobId,
        ownerId,
        inputType: inputType === 'drive' ? 'drive' : 'url',
        sourceUrl: sourceUrl || '',
        ...(driveFileId ? { driveFileId } : {}),
        status: 'running',
        stage: 'Restoring Clean MP3 from saved cut timestamps (0 AI tokens)...',
        showName: showName || 'General Podcasts',
        ...(typeof artworkUrl === 'string' && /^https?:\/\//i.test(artworkUrl.trim())
          ? { artworkUrl: artworkUrl.trim().slice(0, 1024) }
          : {}),
        episodeTitle: episodeTitle || 'Podcast Episode',
        hasCustomShowName: true,
        hasCustomEpisodeTitle: true,
        ...(originalFileName ? { originalFileName } : {}),
        saveOriginalToDrive: Boolean(saveOriginalToDrive),
        stage1MatchedCount: Number(stage1MatchedCount) || 0,
        learnedSignaturesCount: Number(learnedSignaturesCount) || 0,
        candidateClipsCount: Number(candidateClipsCount) || 0,
        candidateDurationSec: Number(candidateDurationSec) || 0,
        removedAdTimestamps,
      };

      jobState.status = 'running';
      jobState.episodeTitle = episodeTitle || jobState.episodeTitle;
      jobState.showName = showName || jobState.showName;
      jobState.stage =
        'Restoring Clean MP3 from saved cut timestamps (0 AI tokens)...';
      applyJobProgressInMemory(jobState, {
        phase: 'stage4',
        percent: 50,
        subLabel: 'Downloading source audio for 0-token re-cut',
        detail: `Applying ${parsedSegments.length} saved cut timestamp(s)`,
        waitingOn: inputType === 'drive' ? 'Google Drive' : 'Podcast Host',
        hitsFound: parsedSegments.length,
        jobStartedAt: Date.now(),
      });
      await syncJobToFirestoreRest(jobState, firebaseIdToken);

      void (async () => {
        const safePrefix = path.join(
          os.tmpdir(),
          `podcut_recut_${activeJobId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        );
        const tmpFilesToClean: string[] = [];
        try {
          let audioBuffer: Buffer;
          let mimeType = 'audio/mpeg';
          let tmpInputPath = `${safePrefix}_source.mp3`;

          if (jobState.inputType === 'url' && jobState.sourceUrl) {
            const resolved = await resolveAndFetchPodcastAudioFromUrl(
              jobState.sourceUrl,
              accessToken
            );
            audioBuffer = resolved.audioBuffer;
            mimeType = resolved.mimeType;
            const extMatch = resolved.fileName.match(
              /\.(mp3|m4a|wav|ogg|aac|webm)$/i
            );
            const sourceExt = extMatch ? extMatch[0].toLowerCase() : '.mp3';
            tmpInputPath = `${safePrefix}_source${sourceExt}`;
          } else if (jobState.driveFileId) {
            const dlRes = await fetch(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                jobState.driveFileId
              )}?alt=media&supportsAllDrives=true`,
              {
                headers: { Authorization: `Bearer ${accessToken}` },
              }
            );
            if (!dlRes.ok) {
              throw new Error(
                `Could not download source Drive file (${dlRes.status}).`
              );
            }
            audioBuffer = Buffer.from(await dlRes.arrayBuffer());
          } else {
            throw new Error(
              'Missing sourceUrl or driveFileId to re-cut this episode.'
            );
          }

          tmpFilesToClean.push(tmpInputPath);
          await fs.promises.writeFile(tmpInputPath, audioBuffer);

          const probedDur = await getExactDurationWithFfprobe(tmpInputPath);
          const totalDurationSec =
            probedDur && probedDur > 1
              ? probedDur
              : Math.max(
                  ...parsedSegments.map((s) => s.endTime + 10),
                  600
                );

          const effectiveShow = sanitizeDriveEntryName(
            jobState.showName || 'General Podcasts',
            'General Podcasts'
          );
          const driveHierarchy = await ensureNestedDriveWorkspaceHierarchy(
            accessToken,
            targetFolderId || 'root',
            outputFolderName || 'PodCut Studio Library',
            effectiveShow
          );

          const tempCtx: PendingJobContext = {
            createdAtMs: Date.now(),
            lastTouchedMs: Date.now(),
            job: jobState,
            accessToken,
            firebaseIdToken,
            outputFolderName: outputFolderName || 'PodCut Studio Library',
            targetFolderId: targetFolderId || 'root',
            tmpInputPath,
            tmpFilesToClean,
            safePrefix,
            audioBuffer,
            mimeType,
            totalDurationSec,
            scanPcmWavBuf: null,
            stage3AdReviewItems: [],
            driveHierarchy,
            driveHierarchyCreated: true,
            ...(jobState.artworkUrl ? { artworkUrl: jobState.artworkUrl } : {}),
            sourceAudioPath: tmpInputPath,
            verifiedAdSegments: [],
            candidateClipsCount: Number(candidateClipsCount) || 0,
            candidateDurationSec: Number(candidateDurationSec) || 0,
            stage1MatchedCount: Number(stage1MatchedCount) || 0,
            learnedSignaturesCount: Number(learnedSignaturesCount) || 0,
          };

          await finalizeStage4AndUploadToDrive(
            tempCtx,
            parsedSegments,
            'Restored from Saved Cut Log (0 AI Tokens)'
          );
        } catch (recutErr: unknown) {
          const msg =
            recutErr instanceof Error
              ? recutErr.message
              : 'Failed to re-cut episode from saved log.';
          jobState.status = 'failed';
          jobState.errorMessage = msg;
          jobState.stage = `Restore failed: ${msg}`.slice(0, 500);
          pipelineJobsMap.set(activeJobId, { ...jobState });
          await syncJobToFirestoreRest(jobState, firebaseIdToken);
          await cleanupTmpFilesList(tmpFilesToClean);
        }
      })();

      return res.json({ ok: true, job: jobState });
    } catch (err: unknown) {
      return res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Failed to start 0-token restore.',
      });
    }
  });

  // Cached iTunes / Apple Podcasts show artwork lookup for consistent UI & RSS thumbnails
  app.get('/api/artwork/resolve', async (req, res) => {
    try {
      const showName = String(req.query.showName || '').trim();
      if (!showName || isUnresolvedOrGenericShowName(showName)) {
        return res.json({ artworkUrl: null });
      }
      const artworkUrl = await lookupShowArtworkUrlFromItunes(showName);
      return res.json({ artworkUrl: artworkUrl || null });
    } catch {
      return res.json({ artworkUrl: null });
    }
  });

  // Built-in isolated audio cues catalog & instant WAV preview streaming
  app.get('/api/signatures/built-in-cues', (_req, res) => {
    return res.json({ cues: BUILT_IN_BOOKEND_CUES });
  });

  app.get('/api/signatures/built-in-cues/:signatureId/audio', async (req, res) => {
    const sigId = String(req.params.signatureId || '').trim();
    const resolved = resolveBuiltInCueWavPath(sigId);
    if (!resolved) {
      return res.status(404).json({ error: 'Built-in audio cue not found.' });
    }
    try {
      const buf = await fs.promises.readFile(resolved.wavPath);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader(
        'X-Signature-Audio-Name',
        encodeURIComponent(resolved.cue.audioFileName)
      );
      return res.send(buf);
    } catch {
      return res.status(500).json({ error: 'Failed to read built-in cue WAV.' });
    }
  });

  // Sync/Export Saved Firestore Ad Signatures into Google Drive /[rootFolderName]/Ad Signatures/[Show_Name]
  app.post('/api/signatures/sync-to-drive', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Please sign in with Google first to sync Ad Signatures to your Google Drive.',
        });
      }

      const {
        rootFolderName = 'PodCut Studio Library',
        parentFolderId = 'root',
        signatures = [],
      } = req.body as {
        rootFolderName?: string;
        parentFolderId?: string;
        signatures?: Array<{
          signatureId: string;
          showName: string;
          label: string;
          category: string;
          durationSec: number;
          fingerprintHash: string;
          headFingerprint: string;
          tailFingerprint: string;
          fullFingerprint: string;
          hitCount: number;
        }>;
      };

      if (!Array.isArray(signatures) || signatures.length === 0) {
        return res.status(400).json({
          error: 'No saved Ad Signatures provided to sync to Google Drive.',
        });
      }

      const syncedResults: Array<{
        signatureId: string;
        showName: string;
        fileLink: string;
        folderLink: string;
      }> = [];

      const byShow = new Map<string, typeof signatures>();
      for (const sig of signatures) {
        const sh = sanitizeDriveEntryName(
          sig.showName || 'General Podcasts',
          'General Podcasts'
        );
        const list = byShow.get(sh) || [];
        list.push(sig);
        byShow.set(sh, list);
      }

      let rootFolderLink = '';
      let prunedCount = 0;
      const activeIdSet = new Set(signatures.map((s) => s.signatureId));

      for (const [showName, showSigs] of byShow.entries()) {
        const hierarchy = await ensureNestedDriveWorkspaceHierarchy(
          accessToken,
          parentFolderId || 'root',
          rootFolderName || 'PodCut Studio Library',
          showName
        );
        rootFolderLink = hierarchy.rootFolderLink;

        try {
          const existingQ = encodeURIComponent(
            `'${hierarchy.adSignaturesShowFolderId}' in parents and trashed = false`
          );
          const existingRes = await fetch(
            `https://www.googleapis.com/drive/v3/files?q=${existingQ}&pageSize=100&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (existingRes.ok) {
            const existingData = (await existingRes.json()) as {
              files?: Array<{ id: string; name: string }>;
            };
            const folderFiles = existingData.files || [];
            for (const f of folderFiles) {
              if (!f.name.endsWith('_signature.json')) continue;
              try {
                const jsonRes = await fetch(
                  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                    f.id
                  )}?alt=media&supportsAllDrives=true`,
                  { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                if (!jsonRes.ok) continue;
                const parsedJson = (await jsonRes.json()) as {
                  signatureId?: string;
                  adClipDriveFileId?: string;
                };
                if (
                  parsedJson.signatureId &&
                  !activeIdSet.has(parsedJson.signatureId)
                ) {
                  await fetch(
                    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                      f.id
                    )}?supportsAllDrives=true`,
                    {
                      method: 'PATCH',
                      headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({ trashed: true }),
                    }
                  );
                  prunedCount++;

                  const expectedClipName = f.name.replace(
                    /_signature\.json$/i,
                    '_ad_clip.wav'
                  );
                  const clipIdsToTrash = new Set<string>();
                  if (parsedJson.adClipDriveFileId) {
                    clipIdsToTrash.add(parsedJson.adClipDriveFileId);
                  }
                  const siblingClip = folderFiles.find(
                    (c) => c.name === expectedClipName
                  );
                  if (siblingClip) {
                    clipIdsToTrash.add(siblingClip.id);
                  }
                  for (const clipId of clipIdsToTrash) {
                    await fetch(
                      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                        clipId
                      )}?supportsAllDrives=true`,
                      {
                        method: 'PATCH',
                        headers: {
                          Authorization: `Bearer ${accessToken}`,
                          'Content-Type': 'application/json',
                        },
                        body: JSON.stringify({ trashed: true }),
                      }
                    ).catch(() => {});
                  }
                }
              } catch {
                // Skip unreadable json
              }
            }
          }
        } catch (pruneErr) {
          console.warn('Drive signature prune warning:', pruneErr);
        }

        for (const sig of showSigs) {
          const safeBase = sanitizeDriveEntryName(
            `${showName} - ${sig.label} (${sig.durationSec}s)`,
            sig.signatureId
          ).replace(/\s+/g, '_');

          let adClipDriveFileId: string | undefined;
          let adClipFileName: string | undefined;
          const builtInWav = resolveBuiltInCueWavPath(
            sig.signatureId,
            sig.label,
            sig.fingerprintHash
          );
          if (builtInWav) {
            try {
              const wavBuf = await fs.promises.readFile(builtInWav.wavPath);
              const clipName = `${safeBase}_ad_clip.wav`;
              const uploadedClip = await upsertBufferToGoogleDrive(
                accessToken,
                hierarchy.adSignaturesShowFolderId,
                clipName,
                'audio/wav',
                wavBuf
              );
              adClipDriveFileId = uploadedClip.id;
              adClipFileName = clipName;
            } catch (clipUploadErr) {
              console.warn('Built-in cue WAV Drive upload warning:', clipUploadErr);
            }
          }

          const jsonBuf = Buffer.from(
            JSON.stringify(
              {
                ...sig,
                ...(adClipDriveFileId ? { adClipDriveFileId, adClipFileName } : {}),
                exportedAt: new Date().toISOString(),
              },
              null,
              2
            ),
            'utf-8'
          );

          const uploaded = await uploadBufferToGoogleDrive(
            accessToken,
            hierarchy.adSignaturesShowFolderId,
            `${safeBase}_signature.json`,
            'application/json; charset=utf-8',
            jsonBuf
          );

          syncedResults.push({
            signatureId: sig.signatureId,
            showName,
            fileLink: uploaded.webViewLink,
            folderLink: hierarchy.adSignaturesShowFolderLink,
          });
        }
      }

      return res.json({
        syncedCount: syncedResults.length,
        prunedCount,
        rootFolderLink,
        results: syncedResults,
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to sync Ad Signatures to Google Drive.';
      return res.status(500).json({ error: msg });
    }
  });

  // Trash/remove a deleted Ad Signature (_signature.json + _ad_clip.wav) from Google Drive
  app.post('/api/signatures/delete-from-drive', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Google Drive authorization token required to remove files from Google Drive.',
        });
      }

      const {
        signatureId = '',
        driveSignatureFileLink,
        showName = '',
        label = '',
      } = req.body as {
        signatureId?: string;
        driveSignatureFileLink?: string;
        showName?: string;
        label?: string;
      };

      const driveHeaders = { Authorization: `Bearer ${accessToken}` };
      const fileIdsToTrash = new Set<string>();

      if (driveSignatureFileLink) {
        const idMatch =
          driveSignatureFileLink.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
          driveSignatureFileLink.match(/[?&]id=([a-zA-Z0-9_-]+)/);
        const sigFileId = idMatch?.[1];
        if (sigFileId) {
          fileIdsToTrash.add(sigFileId);
          const metaRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              sigFileId
            )}?fields=id,name,parents&supportsAllDrives=true`,
            { headers: driveHeaders }
          );
          if (metaRes.ok) {
            const meta = (await metaRes.json()) as {
              name?: string;
              parents?: string[];
            };
            if (meta.name?.endsWith('.json')) {
              try {
                const jsonRes = await fetch(
                  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                    sigFileId
                  )}?alt=media&supportsAllDrives=true`,
                  { headers: driveHeaders }
                );
                if (jsonRes.ok) {
                  const sigJson = (await jsonRes.json()) as {
                    adClipDriveFileId?: string;
                  };
                  if (sigJson.adClipDriveFileId) {
                    fileIdsToTrash.add(sigJson.adClipDriveFileId);
                  }
                }
              } catch {
                // ignore
              }
            }
            if (meta.parents?.[0] && meta.name) {
              const expectedClipName = meta.name.replace(
                /_signature\.json$/i,
                '_ad_clip.wav'
              );
              const q = encodeURIComponent(
                `'${meta.parents[0]}' in parents and name = '${expectedClipName.replace(
                  /'/g,
                  "\\'"
                )}' and trashed = false`
              );
              const clipSearch = await fetch(
                `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                { headers: driveHeaders }
              );
              if (clipSearch.ok) {
                const clipData = (await clipSearch.json()) as {
                  files?: Array<{ id: string }>;
                };
                for (const c of clipData.files || []) {
                  fileIdsToTrash.add(c.id);
                }
              }
            }
          }
        }
      }

      if (signatureId) {
        const q = encodeURIComponent(
          "name contains '_signature.json' and trashed = false"
        );
        const searchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=50&fields=files(id,name,parents)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (searchRes.ok) {
          const searchData = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; parents?: string[] }>;
          };
          const cleanShow = showName.toLowerCase().slice(0, 20);
          const cleanLabel = label.toLowerCase().slice(0, 20);
          for (const candidate of searchData.files || []) {
            if (fileIdsToTrash.has(candidate.id)) continue;
            const lower = candidate.name.toLowerCase();
            if (
              lower.includes(signatureId.toLowerCase()) ||
              (cleanShow && lower.includes(cleanShow.replace(/\s+/g, '_'))) ||
              (cleanLabel && lower.includes(cleanLabel.replace(/\s+/g, '_')))
            ) {
              try {
                const jsonRes = await fetch(
                  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                    candidate.id
                  )}?alt=media&supportsAllDrives=true`,
                  { headers: driveHeaders }
                );
                if (!jsonRes.ok) continue;
                const parsed = (await jsonRes.json()) as {
                  signatureId?: string;
                  adClipDriveFileId?: string;
                };
                if (parsed.signatureId === signatureId) {
                  fileIdsToTrash.add(candidate.id);
                  if (parsed.adClipDriveFileId) {
                    fileIdsToTrash.add(parsed.adClipDriveFileId);
                  }
                }
              } catch {
                // ignore
              }
            }
          }
        }
      }

      let removedCount = 0;
      for (const id of fileIdsToTrash) {
        const trashRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            id
          )}?supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ trashed: true }),
          }
        );
        if (trashRes.ok) {
          removedCount++;
        }
      }

      return res.json({ ok: true, removedCount });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to remove Ad Signature files from Google Drive.';
      return res.status(500).json({ error: msg });
    }
  });

  // Stream the isolated _ad_clip.wav from Google Drive or built-in cue storage for an Ad Signature
  app.post('/api/signatures/audio', async (req, res) => {
    try {
      const {
        driveSignatureFileLink,
        showName = '',
        label = '',
        signatureId = '',
      } = req.body as {
        driveSignatureFileLink?: string;
        showName?: string;
        label?: string;
        signatureId?: string;
      };

      const builtInFast = resolveBuiltInCueWavPath(signatureId, label);
      if (builtInFast && !driveSignatureFileLink) {
        const wavBuf = await fs.promises.readFile(builtInFast.wavPath);
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader(
          'X-Signature-Audio-Name',
          encodeURIComponent(builtInFast.cue.audioFileName)
        );
        return res.send(wavBuf);
      }

      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        if (builtInFast) {
          const wavBuf = await fs.promises.readFile(builtInFast.wavPath);
          res.setHeader('Content-Type', 'audio/wav');
          res.setHeader(
            'X-Signature-Audio-Name',
            encodeURIComponent(builtInFast.cue.audioFileName)
          );
          return res.send(wavBuf);
        }
        return res.status(401).json({
          error:
            'Please sign in with Google to stream saved Ad Signature audio clips from Google Drive.',
        });
      }

      const driveHeaders = { Authorization: `Bearer ${accessToken}` };

      let targetClipFileId: string | null = null;
      let targetClipMime = 'audio/wav';
      let targetClipName = `${signatureId || 'ad_signature'}_ad_clip.wav`;

      if (driveSignatureFileLink) {
        const idMatch =
          driveSignatureFileLink.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
          driveSignatureFileLink.match(/[?&]id=([a-zA-Z0-9_-]+)/);
        const sigFileId = idMatch?.[1];
        if (sigFileId) {
          const metaRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              sigFileId
            )}?fields=id,name,parents,mimeType&supportsAllDrives=true`,
            { headers: driveHeaders }
          );
          if (metaRes.ok) {
            const meta = (await metaRes.json()) as {
              id?: string;
              name?: string;
              parents?: string[];
            };

            if (meta.name?.endsWith('.json')) {
              try {
                const jsonRes = await fetch(
                  `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                    sigFileId
                  )}?alt=media&supportsAllDrives=true`,
                  { headers: driveHeaders }
                );
                if (jsonRes.ok) {
                  const sigJson = (await jsonRes.json()) as {
                    adClipDriveFileId?: string;
                    adClipFileName?: string;
                  };
                  if (sigJson.adClipDriveFileId) {
                    targetClipFileId = sigJson.adClipDriveFileId;
                    if (sigJson.adClipFileName) {
                      targetClipName = sigJson.adClipFileName;
                    }
                  }
                }
              } catch {
                // fallback to sibling lookup
              }
            }

            if (!targetClipFileId && meta.parents?.[0]) {
              const parentId = meta.parents[0];
              const expectedClipName = (meta.name || '').replace(
                /_signature\.json$/i,
                '_ad_clip.wav'
              );
              const listQ = encodeURIComponent(
                `'${parentId}' in parents and name contains '_ad_clip.wav' and trashed = false`
              );
              const listRes = await fetch(
                `https://www.googleapis.com/drive/v3/files?q=${listQ}&pageSize=50&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                { headers: driveHeaders }
              );
              if (listRes.ok) {
                const listData = (await listRes.json()) as {
                  files?: Array<{ id: string; name: string; mimeType?: string }>;
                };
                const folderClips = listData.files || [];
                const exactMatch = folderClips.find(
                  (f) => f.name === expectedClipName
                );
                if (exactMatch) {
                  targetClipFileId = exactMatch.id;
                  targetClipName = exactMatch.name;
                  targetClipMime = exactMatch.mimeType || 'audio/wav';
                } else if (folderClips.length > 0) {
                  const labelTokens = label
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, ' ')
                    .split(/\s+/)
                    .filter((t) => t.length >= 3);
                  let best = folderClips[0];
                  let bestScore = -1;
                  for (const candidate of folderClips) {
                    const lowerName = candidate.name.toLowerCase();
                    let score = 0;
                    for (const tok of labelTokens) {
                      if (lowerName.includes(tok)) score++;
                    }
                    if (score > bestScore) {
                      bestScore = score;
                      best = candidate;
                    }
                  }
                  if (bestScore > 0 || folderClips.length === 1) {
                    targetClipFileId = best.id;
                    targetClipName = best.name;
                    targetClipMime = best.mimeType || 'audio/wav';
                  }
                }
              }
            }
          }
        }
      }

      if (!targetClipFileId) {
        const searchQ = encodeURIComponent(
          "name contains '_ad_clip.wav' and trashed = false"
        );
        const searchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${searchQ}&pageSize=50&orderBy=modifiedTime desc&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (searchRes.ok) {
          const searchData = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; mimeType?: string }>;
          };
          const allClips = searchData.files || [];
          const showTokens = showName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter((t) => t.length >= 3);
          const labelTokens = label
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .split(/\s+/)
            .filter((t) => t.length >= 3);

          let bestMatch: { id: string; name: string; mimeType?: string } | null =
            null;
          let bestScore = 0;
          for (const candidate of allClips) {
            const lowerName = candidate.name.toLowerCase();
            let score = 0;
            for (const tok of showTokens) {
              if (lowerName.includes(tok)) score += 2;
            }
            for (const tok of labelTokens) {
              if (lowerName.includes(tok)) score += 3;
            }
            if (score > bestScore) {
              bestScore = score;
              bestMatch = candidate;
            }
          }
          if (bestMatch && bestScore >= 2) {
            targetClipFileId = bestMatch.id;
            targetClipName = bestMatch.name;
            targetClipMime = bestMatch.mimeType || 'audio/wav';
          }
        }
      }

      if (!targetClipFileId) {
        const builtInWav = resolveBuiltInCueWavPath(signatureId, label);
        if (builtInWav) {
          const wavBuf = await fs.promises.readFile(builtInWav.wavPath);
          res.setHeader('Content-Type', 'audio/wav');
          res.setHeader(
            'X-Signature-Audio-Name',
            encodeURIComponent(builtInWav.cue.audioFileName)
          );
          return res.send(wavBuf);
        }
        return res.status(404).json({
          error:
            'No isolated _ad_clip.wav audio file was found in Google Drive for this signature.',
        });
      }

      const audioDownloadRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          targetClipFileId
        )}?alt=media&supportsAllDrives=true`,
        { headers: driveHeaders }
      );

      if (!audioDownloadRes.ok) {
        return res.status(audioDownloadRes.status).json({
          error: `Could not download Drive audio clip (HTTP ${audioDownloadRes.status}).`,
        });
      }

      const audioBuf = Buffer.from(await audioDownloadRes.arrayBuffer());
      res.setHeader('Content-Type', targetClipMime || 'audio/wav');
      res.setHeader(
        'X-Signature-Audio-Name',
        encodeURIComponent(targetClipName)
      );
      return res.send(audioBuf);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to stream registered Ad Signature audio from Google Drive.';
      return res.status(500).json({ error: msg });
    }
  });

  // Clear PodCut Studio root Drive folder contents (supports dryRun preview before user-confirmed deletion)
  app.post('/api/drive/clear-library-contents', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Google Drive authorization token required to clear PodCut Studio folder contents.',
        });
      }

      const {
        folderName,
        dryRun = false,
        permanent = true,
        clearServerJobs = false,
        firebaseIdToken,
      } = req.body as {
        folderName?: string;
        dryRun?: boolean;
        permanent?: boolean;
        clearServerJobs?: boolean;
        firebaseIdToken?: string;
      };

      const safeFolderName = sanitizeDriveEntryName(
        folderName || '',
        'PodCut Studio Library'
      );
      const escapedName = safeFolderName.replace(/'/g, "\\'");
      const driveHeaders = { Authorization: `Bearer ${accessToken}` };

      const clearMatchingServerJobs = async (): Promise<number> => {
        if (!clearServerJobs) return 0;
        let clearedCount = 0;
        const uid = extractUidFromFirebaseJwt(firebaseIdToken);
        if (uid) {
          for (const [jId, ctx] of Array.from(pendingJobsMap.entries())) {
            if (ctx.job.ownerId === uid) {
              cancelScheduledRetryTimer(jId);
              scheduledStartCallbacksMap.delete(jId);
              pendingJobsMap.delete(jId);
              await cleanupTmpFilesList(ctx.tmpFilesToClean);
              clearedCount++;
            }
          }
          for (const [jId, pJob] of Array.from(pipelineJobsMap.entries())) {
            if (pJob.ownerId === uid) {
              cancelScheduledRetryTimer(jId);
              scheduledStartCallbacksMap.delete(jId);
              pipelineJobsMap.delete(jId);
              clearedCount++;
            }
          }
        }
        return clearedCount;
      };

      let rootFolder: { id: string; name: string; webViewLink?: string } | null =
        null;

      for (const queryString of [
        `'root' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${escapedName}' and trashed = false`,
        `mimeType = 'application/vnd.google-apps.folder' and name = '${escapedName}' and trashed = false`,
      ]) {
        const searchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
            queryString
          )}&orderBy=createdTime%20asc&fields=files(id,name,webViewLink,createdTime,appProperties)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (searchRes.ok) {
          const data = (await searchRes.json()) as {
            files?: Array<{
              id: string;
              name: string;
              webViewLink?: string;
              createdTime?: string;
              appProperties?: Record<string, string>;
            }>;
          };
          if (data.files && data.files.length > 0) {
            rootFolder = sortDriveFolderCandidates(data.files)[0];
            break;
          }
        }
      }

      if (!rootFolder) {
        if (dryRun) {
          return res.json({
            ok: true,
            found: false,
            folderName: safeFolderName,
            itemCount: 0,
            folderCount: 0,
            fileCount: 0,
            items: [],
          });
        }

        const clearedServerJobsCount = await clearMatchingServerJobs();
        const createdId = await getOrCreateDriveOutputFolder(
          accessToken,
          'root',
          safeFolderName
        );
        return res.json({
          ok: true,
          found: true,
          createdEmptyFolder: true,
          folderId: createdId,
          folderName: safeFolderName,
          folderLink: `https://drive.google.com/drive/folders/${createdId}`,
          permanent: Boolean(permanent),
          removedCount: 0,
          permanentlyDeletedCount: 0,
          trashedFallbackCount: 0,
          trashedCount: 0,
          trashedFoldersCount: 0,
          trashedFilesCount: 0,
          failedCount: 0,
          clearedServerJobsCount,
        });
      }

      const folderLink =
        rootFolder.webViewLink ||
        `https://drive.google.com/drive/folders/${rootFolder.id}`;

      const listDirectChildren = async (
        parentId: string,
        includeTrashed = false
      ) => {
        const children: Array<{
          id: string;
          name: string;
          isFolder: boolean;
        }> = [];
        let pageToken = '';
        const qRaw = includeTrashed
          ? `'${parentId}' in parents`
          : `'${parentId}' in parents and trashed = false`;
        do {
          const q = encodeURIComponent(qRaw);
          const url = `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&fields=nextPageToken,files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true${
            pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''
          }`;
          const listRes = await fetch(url, { headers: driveHeaders });
          if (!listRes.ok) break;
          const listData = (await listRes.json()) as {
            nextPageToken?: string;
            files?: Array<{ id: string; name: string; mimeType: string }>;
          };
          for (const f of listData.files || []) {
            children.push({
              id: f.id,
              name: f.name,
              isFolder: f.mimeType === 'application/vnd.google-apps.folder',
            });
          }
          pageToken = listData.nextPageToken || '';
        } while (pageToken && children.length < 500);
        return children;
      };

      const directChildren = await listDirectChildren(rootFolder.id, false);
      const folderCount = directChildren.filter((c) => c.isFolder).length;
      const fileCount = directChildren.length - folderCount;

      if (dryRun) {
        return res.json({
          ok: true,
          found: true,
          folderId: rootFolder.id,
          folderName: rootFolder.name || safeFolderName,
          folderLink,
          itemCount: directChildren.length,
          folderCount,
          fileCount,
          items: directChildren.slice(0, 100),
        });
      }

      let removedCount = 0;
      let permanentlyDeletedCount = 0;
      let trashedFallbackCount = 0;
      let removedFoldersCount = 0;
      let removedFilesCount = 0;
      let failedCount = 0;

      const tryRemoveItem = async (
        item: { id: string; name: string; isFolder: boolean },
        depth = 0,
        quietIfAlreadyTrashed = false
      ): Promise<void> => {
        if (permanent) {
          const delRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              item.id
            )}?supportsAllDrives=true`,
            {
              method: 'DELETE',
              headers: driveHeaders,
            }
          );
          if (delRes.ok) {
            if (!quietIfAlreadyTrashed) {
              removedCount++;
              permanentlyDeletedCount++;
              if (item.isFolder) removedFoldersCount++;
              else removedFilesCount++;
            }
            return;
          }
        }

        if (quietIfAlreadyTrashed) return;

        if (item.isFolder && depth < 3) {
          const nested = await listDirectChildren(item.id, Boolean(permanent));
          for (const sub of nested) {
            await tryRemoveItem(sub, depth + 1, false);
          }
          if (permanent) {
            const retryDel = await fetch(
              `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                item.id
              )}?supportsAllDrives=true`,
              {
                method: 'DELETE',
                headers: driveHeaders,
              }
            );
            if (retryDel.ok) {
              removedCount++;
              permanentlyDeletedCount++;
              removedFoldersCount++;
              return;
            }
          }
        }

        const patchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            item.id
          )}?supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: {
              ...driveHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ trashed: true }),
          }
        );

        if (patchRes.ok) {
          removedCount++;
          trashedFallbackCount++;
          if (item.isFolder) removedFoldersCount++;
          else removedFilesCount++;
          return;
        }

        failedCount++;
      };

      for (const child of directChildren) {
        await tryRemoveItem(child, 0, false);
      }

      if (permanent) {
        const allChildren = await listDirectChildren(rootFolder.id, true);
        const activeIds = new Set(directChildren.map((c) => c.id));
        for (const extraChild of allChildren) {
          if (!activeIds.has(extraChild.id)) {
            await tryRemoveItem(extraChild, 0, true);
          }
        }
      }

      const clearedServerJobsCount = await clearMatchingServerJobs();

      return res.json({
        ok: true,
        found: true,
        folderId: rootFolder.id,
        folderName: rootFolder.name || safeFolderName,
        folderLink,
        permanent: Boolean(permanent),
        removedCount,
        permanentlyDeletedCount,
        trashedFallbackCount,
        trashedCount: removedCount,
        trashedFoldersCount: removedFoldersCount,
        trashedFilesCount: removedFilesCount,
        failedCount,
        clearedServerJobsCount,
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to clear PodCut Studio Google Drive folder contents.';
      return res.status(500).json({ error: msg });
    }
  });
}
