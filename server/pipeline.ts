import type { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ensureNestedDriveWorkspaceHierarchy,
  getOrCreateDriveOutputFolder,
  sanitizeDriveEntryName,
  uploadBufferToGoogleDrive,
  upsertBufferToGoogleDrive,
} from './drive.ts';
import {
  extractServerPcmAcousticFingerprint,
  scanEpisodeAgainstSavedSignatures,
} from './fingerprint.ts';
import {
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
  scanAudioClipWithGeminiPass1,
  zoomBoundaryWithGeminiPass2,
} from './gemini.ts';
import { autoUpdateSavedRssFeedsAfterCut } from './rss.ts';
import type {
  FinalAdReviewServerItem,
  PendingJobContext,
  ServerPipelineJobState,
} from './types.ts';
import {
  cleanupTmpFilesList,
  computeServerKeptIntervals,
  execFileAsync,
  extractEmbeddedAudioTagsWithFfprobe,
  formatSec,
  getExactDurationWithFfprobe,
  isUnresolvedOrGenericShowName,
  resolveAndFetchPodcastAudioFromUrl,
  runPodcastMetadataWaterfallSteps1To3,
  signTempMediaToken,
  snapCutBoundaryToMicroSilence,
  verifyTempMediaToken,
} from './utils.ts';

const pipelineJobsMap = new Map<string, ServerPipelineJobState>();
const pendingJobsMap = new Map<string, PendingJobContext>();

const PENDING_JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const SWEEP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

let sweeperStarted = false;
function startTmpFileSweeper(): void {
  if (sweeperStarted) return;
  sweeperStarted = true;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [jobId, ctx] of Array.from(pendingJobsMap.entries())) {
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
        { timeout: 35000 }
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

  const fp = extractServerPcmAcousticFingerprint(
    pcmWavBuf,
    SCAN_SAMPLE_RATE,
    ad.startTime,
    ad.endTime
  );

  const safeClipBase = sanitizeDriveEntryName(
    `${driveHierarchy.showName} - ${ad.label} (${fp.durationSec}s)`,
    fp.fingerprintHash
  ).replace(/\s+/g, '_');

  let uploadedClipId: string | undefined;
  let uploadedClipLink: string | undefined;

  try {
    let wavBuffer: Buffer | null = null;
    if (ad.previewWavPath && fs.existsSync(ad.previewWavPath)) {
      wavBuffer = await fs.promises.readFile(ad.previewWavPath);
    } else if (fs.existsSync(tmpInputPath)) {
      const tmpAdWav = `${safePrefix}_learned_${Date.now()}_${Math.round(
        ad.startTime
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
          String(ad.startTime),
          '-t',
          String(Math.max(1, Number((ad.endTime - ad.startTime).toFixed(1)))),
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
          label: ad.label,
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

  return saveOrDeduplicateAdSignatureRest(job.ownerId, firebaseIdToken, {
    showName: driveHierarchy.showName,
    label: ad.label,
    category: ad.category,
    durationSec: fp.durationSec,
    fingerprintHash: fp.fingerprintHash,
    headFingerprint: fp.headFingerprint,
    tailFingerprint: fp.tailFingerprint,
    fullFingerprint: fp.fullFingerprint,
    driveSignatureFileLink,
    sourceType,
  });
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
    patch: Partial<ServerPipelineJobState>
  ): Promise<void> => {
    Object.assign(job, patch);
    pipelineJobsMap.set(job.jobId, { ...job });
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
        { timeout: 35000 }
      );
      if (fs.existsSync(tmpSnapWav)) {
        ctx.scanPcmWavBuf = await fs.promises.readFile(tmpSnapWav);
      }
    } catch (snapWavErr) {
      console.warn('Stage 4 PCM snap decode warning:', snapWavErr);
    }
  }

  const sortedSegments = [...segmentsToStrip]
    .sort((a, b) => a.startTime - b.startTime)
    .map((seg) => {
      const snappedStart = snapCutBoundaryToMicroSilence(
        ctx.scanPcmWavBuf,
        SNAP_SAMPLE_RATE,
        seg.startTime,
        totalDurationSec,
        0.35
      );
      const snappedEnd = snapCutBoundaryToMicroSilence(
        ctx.scanPcmWavBuf,
        SNAP_SAMPLE_RATE,
        seg.endTime,
        totalDurationSec,
        0.35
      );
      return {
        ...seg,
        startTime: snappedStart,
        endTime: snappedEnd > snappedStart + 0.5 ? snappedEnd : seg.endTime,
      };
    });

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

  await updateProgress({
    learnedSignaturesCount,
    recoveryAvailable: false,
    approvalRequired: false,
    pendingApprovalCount: 0,
    stage:
      'Removing Ads: Snapping micro-silences (±350ms) & rendering clean crossfaded MP3',
  });

  const keptIntervals = computeServerKeptIntervals(
    totalDurationSec,
    sortedSegments,
    {
      adTailPaddingSec: 0,
      completePreRollSweep: false,
    }
  ).filter((k) => k.end - k.start >= 0.25);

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

  let ffmpegCutErrorMsg: string | null = null;
  if (keptIntervals.length > 0 && fs.existsSync(tmpInputPath)) {
    try {
      if (keptIntervals.length === 1) {
        const k0 = keptIntervals[0];
        const dur0 = Math.max(0.25, k0.end - k0.start);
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
            tmpInputPath,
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
          const dur = Math.max(0.25, k.end - k.start);
          ffmpegArgs.push(
            '-ss',
            k.start.toFixed(3),
            '-t',
            dur.toFixed(3),
            '-i',
            tmpInputPath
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
        const concatListPath = `${safePrefix}_concat_list.txt`;
        tmpFilesToClean.push(concatListPath);
        const partLines: string[] = [];
        for (let idx = 0; idx < keptIntervals.length; idx++) {
          const k = keptIntervals[idx];
          const dur = Math.max(0.25, k.end - k.start);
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
              tmpInputPath,
              '-af',
              af,
              '-vn',
              '-c:a',
              'pcm_s16le',
              partPath,
            ],
            { timeout: 60000 }
          );
          partLines.push(`file '${partPath.replace(/'/g, "'\\''")}'`);
        }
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
      }

      if (fs.existsSync(tmpCleanOutPath)) {
        const stat = await fs.promises.stat(tmpCleanOutPath);
        if (stat.size > 1024) {
          cleanBuffer = await fs.promises.readFile(tmpCleanOutPath);
        }
      }
    } catch (filterCutErr) {
      ffmpegCutErrorMsg =
        filterCutErr instanceof Error
          ? filterCutErr.message
          : String(filterCutErr);
      console.error('Stage 4 FFmpeg sample-accurate cut failed:', filterCutErr);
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
    /\.[^/.]+$/,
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

  await updateProgress({
    stage: `Uploading "${cleanFileName}" to Google Drive "/${outputFolderName}/Shows/${driveHierarchy.showName}"`,
  });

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
    await updateProgress({
      stage: `Uploading backup "${originalBackupName}" to "/${outputFolderName}/Shows/${driveHierarchy.showName}"`,
    });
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
    await updateProgress({
      stage: `Uploading "${transcriptFileName}" to "/${outputFolderName}/Transcripts/${driveHierarchy.showName}"`,
    });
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

  await updateProgress({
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
    patch: Partial<ServerPipelineJobState>
  ): Promise<void> => {
    Object.assign(job, patch);
    pipelineJobsMap.set(job.jobId, { ...job });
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

  await updateProgress({
    status: 'running',
    adReviewPendingCount: 0,
    approvalRequired: false,
    stage:
      'Stage 2 (Pass 1): Detecting silence boundaries & building 5-minute scan chunks',
  });

  const silencePoints = await detectSilenceTimestampsWithFfmpeg(
    ctx.tmpInputPath,
    ctx.totalDurationSec
  );
  const chunkSpans = buildChunkedNonExcludedSpans({
    totalDurationSec: ctx.totalDurationSec,
    excludedRanges: ctx.verifiedAdSegments,
    silencePoints,
    targetChunkSec: 300,
    overlapSec: 10,
  });

  totalScannedSec = Number(
    chunkSpans
      .reduce((acc, c) => acc + Math.max(0, c.clipEndSec - c.clipStartSec), 0)
      .toFixed(1)
  );
  scannedClipsCount = chunkSpans.length;

  await updateProgress({
    candidateClipsCount: scannedClipsCount,
    candidateDurationSec: totalScannedSec,
    stage:
      chunkSpans.length > 0
        ? `Stage 2 (Pass 1): Scanning ${chunkSpans.length} chunk(s) (${formatSec(
            totalScannedSec
          )}) with Gemini Flash-Lite`
        : 'Stage 2 (0 AI Tokens): 100% of episode matched Stage 1 Ad Signatures!',
  });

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

  for (let idx = 0; idx < chunkSpans.length; idx++) {
    const ch = chunkSpans[idx];
    const chunkDur = Math.max(
      2,
      Number((ch.clipEndSec - ch.clipStartSec).toFixed(2))
    );
    const chunkMp3Path = `${ctx.safePrefix}_chunk_${idx}.mp3`;
    ctx.tmpFilesToClean.push(chunkMp3Path);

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
        '24k',
        chunkMp3Path,
      ],
      { timeout: 45000 }
    );

    if (!fs.existsSync(chunkMp3Path)) continue;

    const isOpening = ch.clipStartSec <= 1.0;
    const askIntroShowName =
      Boolean(ctx.showNameNeedsIntroFallback) && idx === 0 && isOpening;

    await updateProgress({
      stage: `Stage 2 (Pass 1): Scanning chunk ${idx + 1}/${
        chunkSpans.length
      } (${formatSec(ch.clipStartSec)}–${formatSec(ch.clipEndSec)})`,
    });

    const result = await scanAudioClipWithGeminiPass1(
      chunkMp3Path,
      'audio/mp3',
      chunkDur,
      `Episode Chunk ${idx + 1}/${chunkSpans.length} (${formatSec(
        ch.clipStartSec
      )}–${formatSec(ch.clipEndSec)})`,
      isOpening,
      askIntroShowName
    );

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
      continue;
    }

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
      if (masterEnd <= masterStart + 1.0) continue;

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

  // Deduplicate & merge overlapping Pass 1 hits across chunk seam overlaps before Pass 2 Zoom
  pass1Candidates.sort((a, b) => a.startSec - b.startSec);
  const roughMerged: typeof pass1Candidates = [];
  for (const cand of pass1Candidates) {
    const overlapsStage1 = ctx.verifiedAdSegments.some((s1) => {
      const ov = Math.max(
        0,
        Math.min(cand.endSec, s1.endTime) -
          Math.max(cand.startSec, s1.startTime)
      );
      return (
        ov >=
        0.5 * Math.min(cand.endSec - cand.startSec, s1.endTime - s1.startTime)
      );
    });
    if (overlapsStage1) continue;

    const prev = roughMerged[roughMerged.length - 1];
    if (prev && cand.startSec <= prev.endSec + 2.0) {
      prev.endSec = Math.max(prev.endSec, cand.endSec);
      if (cand.confidence > prev.confidence) {
        prev.confidence = cand.confidence;
        prev.reason = cand.reason;
      }
    } else {
      roughMerged.push({ ...cand });
    }
  }

  // PASS 2: Precision Boundary Zoom (16 kHz WAV [start-10s..end+10s] -> gemini-4-hydrogen)
  const rawZoomedAds: Array<{
    category: string;
    label: string;
    startSec: number;
    endSec: number;
    clipStartSec: number;
    clipEndSec: number;
    startOffsetSec: number;
    endOffsetSec: number;
    firstAdWords: string;
    lastAdWords: string;
    confidence: number;
    reason: string;
  }> = [];

  if (roughMerged.length > 0) {
    await updateProgress({
      stage: `Stage 2 (Pass 2): Precision-zooming ${roughMerged.length} candidate ad boundary(s) with Gemini 4`,
    });
  }

  for (let idx = 0; idx < roughMerged.length; idx++) {
    const rough = roughMerged[idx];
    const ZOOM_PAD_SEC = 10.0;
    const zoomStartSec = Number(
      Math.max(0, rough.startSec - ZOOM_PAD_SEC).toFixed(2)
    );
    const zoomEndSec = Number(
      Math.min(ctx.totalDurationSec, rough.endSec + ZOOM_PAD_SEC).toFixed(2)
    );
    const zoomDur = Math.max(2, Number((zoomEndSec - zoomStartSec).toFixed(2)));
    const zoomWavPath = `${ctx.safePrefix}_pass2_zoom_${idx}.wav`;
    ctx.tmpFilesToClean.push(zoomWavPath);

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

    const zoomedAds = await zoomBoundaryWithGeminiPass2(
      zoomWavPath,
      zoomDur,
      approxStartInClip,
      approxEndInClip,
      `Zoom #${idx + 1} (${formatSec(zoomStartSec)}–${formatSec(zoomEndSec)})`,
      rough.reason
    );

    if (zoomedAds.length === 0) {
      debugMappings.push(
        `[Pass2 zoom=${formatSec(zoomStartSec)}..${formatSec(
          zoomEndSec
        )}] dismissed false positive (pure dialogue)`.slice(0, 300)
      );
      continue;
    }

    for (const z of zoomedAds) {
      const rawMasterStart = Math.max(0, zoomStartSec + z.start_offset_sec);
      const rawMasterEnd = Math.min(
        ctx.totalDurationSec,
        zoomStartSec + z.end_offset_sec
      );

      const snappedStart = snapCutBoundaryToMicroSilence(
        ctx.scanPcmWavBuf,
        8000,
        rawMasterStart,
        ctx.totalDurationSec,
        0.35
      );
      const snappedEnd = snapCutBoundaryToMicroSilence(
        ctx.scanPcmWavBuf,
        8000,
        rawMasterEnd,
        ctx.totalDurationSec,
        0.35
      );
      const masterStartSec = Number(snappedStart.toFixed(2));
      const masterEndSec = Number(
        (snappedEnd > snappedStart + 0.8 ? snappedEnd : rawMasterEnd).toFixed(2)
      );

      if (masterEndSec <= masterStartSec + 1.0) continue;

      debugMappings.push(
        `[Pass2 zoom=${zoomStartSec.toFixed(1)}s..${zoomEndSec.toFixed(
          1
        )}s] master=${masterStartSec.toFixed(2)}s..${masterEndSec.toFixed(
          2
        )}s (${Math.round(z.confidence * 100)}%): ${z.reason}`.slice(0, 300)
      );

      const lowerReason = z.reason.toLowerCase();
      const isThemeOrMusic =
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

      const label =
        category === 'intro-music'
          ? 'Opening Theme Bumper'
          : category === 'outro-music'
          ? 'Closing Theme / Outro'
          : category === 'pre-roll-ad'
          ? 'Pre-Roll Commercial / Sponsor'
          : category === 'post-roll-ad'
          ? 'Post-Roll Ad / Closing CTA'
          : 'Mid-Roll Commercial Break';

      rawZoomedAds.push({
        category,
        label,
        startSec: masterStartSec,
        endSec: masterEndSec,
        clipStartSec: zoomStartSec,
        clipEndSec: zoomEndSec,
        startOffsetSec: z.start_offset_sec,
        endOffsetSec: z.end_offset_sec,
        firstAdWords: z.first_ad_words,
        lastAdWords: z.last_ad_words,
        confidence: Number(z.confidence.toFixed(2)),
        reason: z.reason,
      });
    }
  }

  ctx.candidateClipsCount = scannedClipsCount;
  ctx.candidateDurationSec = totalScannedSec;

  rawZoomedAds.sort((a, b) => a.startSec - b.startSec);
  const dedupedAiAds: typeof rawZoomedAds = [];
  for (const item of rawZoomedAds) {
    const overlapsStage1 = ctx.verifiedAdSegments.some((s1) => {
      const ov = Math.max(
        0,
        Math.min(item.endSec, s1.endTime) -
          Math.max(item.startSec, s1.startTime)
      );
      return (
        ov >=
        0.5 * Math.min(item.endSec - item.startSec, s1.endTime - s1.startTime)
      );
    });
    if (overlapsStage1) continue;

    const prev = dedupedAiAds[dedupedAiAds.length - 1];
    if (prev && item.startSec < prev.endSec - 0.5) {
      if (item.confidence > prev.confidence) {
        prev.startSec = Math.min(prev.startSec, item.startSec);
        prev.endSec = Math.max(prev.endSec, item.endSec);
        prev.confidence = item.confidence;
        prev.reason = item.reason;
        if (item.firstAdWords) prev.firstAdWords = item.firstAdWords;
        if (item.lastAdWords) prev.lastAdWords = item.lastAdWords;
      } else {
        prev.endSec = Math.max(prev.endSec, item.endSec);
      }
    } else {
      dedupedAiAds.push({ ...item });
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
    const dur = Number(Math.max(0.5, s1.endTime - s1.startTime).toFixed(1));
    combinedItems.push({
      itemId: `sig-${idx}-${Math.round(s1.startTime * 10)}`,
      source: 'signature',
      category: s1.category || 'mid-roll-ad',
      label: s1.label.replace(/\s*\[Stage 1 Auto-Match\]$/i, '').trim(),
      startSec: Number(s1.startTime.toFixed(2)),
      endSec: Number(s1.endTime.toFixed(2)),
      durationSec: dur,
      confidence: s1.confidence ?? 0.9,
      reason: s1.reason,
      signatureId: s1.signatureId,
    });
  });

  for (let idx = 0; idx < dedupedAiAds.length; idx++) {
    const aiAd = dedupedAiAds[idx];
    const dur = Number(Math.max(0.5, aiAd.endSec - aiAd.startSec).toFixed(1));
    const itemId = `ai-${idx}-${Math.round(aiAd.startSec * 10)}-${Date.now().toString(
      36
    )}`;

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
      ...(aiAd.firstAdWords ? { firstAdWords: aiAd.firstAdWords } : {}),
      ...(aiAd.lastAdWords ? { lastAdWords: aiAd.lastAdWords } : {}),
      clipStartSec: aiAd.clipStartSec,
      clipEndSec: aiAd.clipEndSec,
      startOffsetSec: aiAd.startOffsetSec,
      endOffsetSec: aiAd.endOffsetSec,
      previewWavPath,
    });
  }

  combinedItems.sort((a, b) => a.startSec - b.startSec);
  ctx.stage3AdReviewItems = combinedItems;
  ctx.lastTouchedMs = Date.now();

  if (combinedItems.length > 0) {
    retainedForPause = true;
    pendingJobsMap.set(job.jobId, ctx);
    await updateProgress({
      status: 'awaiting_ad_review',
      candidateClipsCount: scannedClipsCount,
      candidateDurationSec: totalScannedSec,
      adReviewPendingCount: combinedItems.length,
      approvalRequired: true,
      pendingApprovalCount: combinedItems.length,
      ...(debugMappings.length > 0
        ? { stage3WindowMappings: debugMappings.slice(0, 50) }
        : {}),
      stage: `Review Flagged Ads · Confirm & trim ${combinedItems.length} flagged ad(s) (${ctx.verifiedAdSegments.length} Stage 1 signature, ${dedupedAiAds.length} Stage 2 AI)`,
    });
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
    patch: Partial<ServerPipelineJobState>
  ): Promise<void> => {
    Object.assign(job, patch);
    pipelineJobsMap.set(job.jobId, { ...job });
    await syncJobToFirestoreRest(job, firebaseIdToken);
  };

  try {
    let audioBuffer: Buffer;
    let mimeType = 'audio/mpeg';
    let tmpInputPath = `${safePrefix}_source.mp3`;
    let showNameNeedsIntroFallback = false;

    if (job.inputType === 'url') {
      await updateProgress({
        status: 'running',
        stage: 'Resolving podcast URL & inspecting redirects',
      });

      const resolved = await resolveAndFetchPodcastAudioFromUrl(
        job.sourceUrl,
        accessToken
      );
      audioBuffer = resolved.audioBuffer;
      mimeType = resolved.mimeType;

      const extMatch = resolved.fileName.match(/\.(mp3|m4a|wav|ogg|aac|webm)$/i);
      const sourceExt = extMatch ? extMatch[0].toLowerCase() : '.mp3';
      tmpInputPath = `${safePrefix}_source${sourceExt}`;
      tmpFilesToClean.push(tmpInputPath);
      await fs.promises.writeFile(tmpInputPath, audioBuffer);

      await updateProgress({
        status: 'running',
        stage: 'Extracting podcast metadata (embedded tags & directory lookup)',
      });

      const waterfall = await runPodcastMetadataWaterfallSteps1To3({
        tmpFilePath: tmpInputPath,
        sourceUrl: job.sourceUrl,
        finalAudioUrl: resolved.resolvedAudioUrl,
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

      await updateProgress({
        status: 'running',
        stage: 'Downloaded audio & resolved podcast metadata',
        showName: resolvedEffectiveShow,
        episodeTitle: resolvedEffectiveEpisode,
        originalFileName: resolved.fileName,
      });
    } else {
      await updateProgress({
        status: 'running',
        stage: 'Downloading audio from Google Drive',
      });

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
      tmpFilesToClean.push(tmpInputPath);
      await fs.promises.writeFile(tmpInputPath, audioBuffer);

      if (!job.hasCustomShowName && isUnresolvedOrGenericShowName(job.showName)) {
        const tags = await extractEmbeddedAudioTagsWithFfprobe(tmpInputPath);
        if (tags.showName) job.showName = tags.showName;
        if (!job.hasCustomEpisodeTitle && tags.episodeTitle) {
          job.episodeTitle = tags.episodeTitle;
        }
        showNameNeedsIntroFallback = isUnresolvedOrGenericShowName(job.showName);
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
      await updateProgress({
        showName: driveHierarchy.showName,
        showDriveFolderLink: driveHierarchy.showFolderLink,
        adSignaturesDriveFolderLink: driveHierarchy.adSignaturesShowFolderLink,
      });
    }

    // Decode source audio ONCE into a canonical zero-PTS PCM WAV master on /tmp so
    // Pass 1, Pass 2, Stage 3 Previews, and Stage 4 Cuts are 100% sample-aligned.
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
          '-c:a',
          'pcm_s16le',
          '-rf64',
          'auto',
          tmpMasterWavPath,
        ],
        { timeout: 120000 }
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
    await updateProgress({
      originalDurationSec: totalDurationSec,
      stage: `Stage 1 (Saved Signatures · 0 AI Tokens): Scanning episode against learned Ad Signatures (${job.showName})`,
    });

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
        { timeout: 35000 }
      );
      if (fs.existsSync(tmpScanWavPath)) {
        scanPcmWavBuf = await fs.promises.readFile(tmpScanWavPath);
      }
    } catch (scanConvErr) {
      console.warn('Stage 1 8kHz PCM conversion fallback:', scanConvErr);
    }

    const savedSignatures = await fetchUserAdSignaturesRest(
      job.ownerId,
      firebaseIdToken,
      showNameNeedsIntroFallback ? '' : job.showName || ''
    );

    const verifiedAdSegments: PendingJobContext['verifiedAdSegments'] = [];
    let stage1MatchedCount = 0;

    if (scanPcmWavBuf && savedSignatures.length > 0) {
      const stage1Matches = scanEpisodeAgainstSavedSignatures(
        scanPcmWavBuf,
        SCAN_SAMPLE_RATE,
        totalDurationSec,
        savedSignatures
      );

      for (const m of stage1Matches) {
        stage1MatchedCount++;
        verifiedAdSegments.push({
          category: m.signature.category || 'mid-roll-ad',
          label: `${m.signature.label} [Stage 1 Auto-Match]`,
          startTime: m.startTime,
          endTime: m.endTime,
          signatureId: m.signature.signatureId,
          confidence: m.confidence,
          reason: `Stage 1 Saved Signature Match (${Math.round(
            m.confidence * 100
          )}% similarity · Show: ${m.signature.showName})`,
        });

        await incrementAdSignatureHitCountRest(
          job.ownerId,
          firebaseIdToken,
          m.signature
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
      verifiedAdSegments,
      candidateClipsCount: 0,
      candidateDurationSec: 0,
      stage1MatchedCount,
      learnedSignaturesCount: 0,
    };

    await updateProgress({
      stage1MatchedCount,
      stage:
        stage1MatchedCount > 0
          ? `Stage 2 (AI Detection): ${stage1MatchedCount} saved ad(s) matched in Stage 1 · Scanning remaining audio for new ads`
          : 'Stage 2 (AI Detection): Scanning episode for new ads',
    });

    const stage2Outcome = await runStage2AiSweepAndZoom(jobCtx);
    if (stage2Outcome.retainedForPause) {
      retainTmpForPause = true;
    }
  } catch (err: unknown) {
    console.error(`4-Stage Pipeline error for job ${job.jobId}:`, err);
    const errMsg =
      err instanceof Error
        ? err.message
        : 'Unexpected error during 4-stage ad-stripping pipeline.';

    if (jobCtx && fs.existsSync(jobCtx.tmpInputPath)) {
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
      await updateProgress({
        status: 'running',
        adReviewPendingCount: 0,
        recoveryAvailable: true,
        stage: `AI Recovery Required · Pipeline paused (${jobCtx.verifiedAdSegments.length} confirmed)`,
        errorMessage: errMsg.slice(0, 1000),
      });
    } else {
      await updateProgress({
        status: 'failed',
        adReviewPendingCount: 0,
        recoveryAvailable: false,
        stage: `Failed: ${errMsg}`.slice(0, 500),
        errorMessage: errMsg.slice(0, 1000),
      });
    }
  } finally {
    if (!retainTmpForPause) {
      await cleanupTmpFilesList(tmpFilesToClean);
    }
  }
}

export function registerPipelineRoutes(app: Express): void {
  startTmpFileSweeper();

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
        episodeTitle,
        customEpisodeTitle,
        originalFileName,
        saveOriginalToDrive = false,
        targetFolderId = 'root',
        outputFolderName = 'PodCut Studio Library',
      } = req.body as {
        jobId?: string;
        ownerId?: string;
        firebaseIdToken?: string;
        inputType?: 'url' | 'drive';
        sourceUrl?: string;
        driveFileId?: string;
        showName?: string;
        episodeTitle?: string;
        customEpisodeTitle?: string;
        originalFileName?: string;
        saveOriginalToDrive?: boolean;
        targetFolderId?: string;
        outputFolderName?: string;
      };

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

      const initialStage =
        inputType === 'url'
          ? 'Resolving podcast URL'
          : 'Queued for Google Drive download';

      const explicitEpisodeTitle = customEpisodeTitle?.trim();
      const explicitShowName =
        showName &&
        showName.trim() &&
        showName.trim().toLowerCase() !== 'general podcasts'
          ? showName.trim().slice(0, 300)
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
        status: 'queued',
        stage: initialStage,
        episodeTitle: (
          explicitEpisodeTitle ||
          episodeTitle ||
          sourceUrl ||
          'Podcast Episode'
        ).slice(0, 300),
        ...(explicitEpisodeTitle ? { hasCustomEpisodeTitle: true } : {}),
        ...(originalFileName ? { originalFileName } : {}),
        saveOriginalToDrive: Boolean(saveOriginalToDrive),
      };

      pipelineJobsMap.set(jobId, newJob);

      void runFourStagePipelineWorker({
        job: newJob,
        accessToken,
        firebaseIdToken,
        targetFolderId: targetFolderId || 'root',
        outputFolderName: outputFolderName.trim() || 'PodCut Studio Library',
      });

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

      const matchingCached = (ctx.stage3AdReviewItems || []).find(
        (item) =>
          item.previewWavPath &&
          fs.existsSync(item.previewWavPath) &&
          Math.abs(item.startSec - startSec) < 0.05 &&
          Math.abs(item.endSec - endSec) < 0.05
      );

      let wavPath = matchingCached?.previewWavPath;
      if (!wavPath || !fs.existsSync(wavPath)) {
        const previewPath = `${ctx.safePrefix}_master_prev_${Math.round(
          startSec * 10
        )}_${Math.round(endSec * 10)}.wav`;
        ctx.tmpFilesToClean.push(previewPath);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            String(startSec),
            '-t',
            String(dur),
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
        wavPath = previewPath;
      }

      if (!wavPath || !fs.existsSync(wavPath)) {
        return res.status(404).json({ error: 'Preview WAV clip unavailable.' });
      }
      const buf = await fs.promises.readFile(wavPath);
      res.setHeader('Content-Type', 'audio/wav');
      return res.send(buf);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to stream master interval preview.';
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
          label?: string;
          category?: string;
          startSec?: number;
          endSec?: number;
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

        finalSegmentsToStrip.push({
          category: effectiveCategory,
          label: effectiveLabel,
          startTime: effectiveStart,
          endTime: effectiveEnd,
          reason:
            item.source === 'signature'
              ? `Verified Signature Cut (${item.reason})`
              : `Confirmed Stage 2 AI Cut (${item.reason})`,
        });

        if (item.source === 'ai' && dec?.saveAsSignature) {
          const wasTrimmedByUser =
            Math.abs(effectiveStart - item.startSec) >= 0.05 ||
            Math.abs(effectiveEnd - item.endSec) >= 0.05;
          const isNew = await incorporateApprovedAdSignature(
            ctx,
            {
              category: effectiveCategory,
              label: effectiveLabel,
              startTime: effectiveStart,
              endTime: effectiveEnd,
              reason: item.reason,
              previewWavPath: wasTrimmedByUser
                ? undefined
                : item.previewWavPath,
            },
            'manual-ui'
          );
          if (isNew) newlyLearned++;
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
        pendingJobsMap.delete(jobId);
        Object.assign(ctx.job, {
          status: 'cancelled',
          recoveryAvailable: false,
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

          const jsonBuf = Buffer.from(
            JSON.stringify(
              {
                ...sig,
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

  // Stream the isolated _ad_clip.wav from Google Drive for an Ad Signature
  app.post('/api/signatures/audio', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Please sign in with Google to stream saved Ad Signature audio clips from Google Drive.',
        });
      }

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
              pendingJobsMap.delete(jId);
              await cleanupTmpFilesList(ctx.tmpFilesToClean);
              clearedCount++;
            }
          }
          for (const [jId, pJob] of Array.from(pipelineJobsMap.entries())) {
            if (pJob.ownerId === uid) {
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
          )}&fields=files(id,name,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (searchRes.ok) {
          const data = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; webViewLink?: string }>;
          };
          if (data.files && data.files.length > 0) {
            rootFolder = data.files[0];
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
