import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BUILT_IN_BOOKEND_CUES } from './builtInCues/builtInBookendCues.ts';
import type { ServerAdSignature, ServerPipelineJobState } from './types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIREBASE_CONFIG_PATH = path.join(
  __dirname,
  '..',
  'firebase-applet-config.json'
);

export function getFirebaseProjectMeta(): {
  projectId: string;
  databaseId: string;
} {
  try {
    const raw = fs.readFileSync(FIREBASE_CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      projectId: parsed.projectId || 'gen-lang-client-0154138626',
      databaseId: parsed.firestoreDatabaseId || '(default)',
    };
  } catch {
    return {
      projectId: 'gen-lang-client-0154138626',
      databaseId: '(default)',
    };
  }
}

export function extractUidFromFirebaseJwt(firebaseIdToken?: string): string {
  if (!firebaseIdToken) return '';
  try {
    const parts = firebaseIdToken.split('.');
    if (parts.length < 2) return '';
    const payloadJson = Buffer.from(
      parts[1].replace(/-/g, '+').replace(/_/g, '/'),
      'base64'
    ).toString('utf8');
    const payload = JSON.parse(payloadJson) as {
      user_id?: string;
      sub?: string;
    };
    return String(payload.user_id || payload.sub || '').replace(
      /[^a-zA-Z0-9_-]/g,
      ''
    );
  } catch {
    return '';
  }
}


/**
 * Synchronizes background server job state to Firestore /jobs/{jobId} using the
 * user's Firebase ID token and server REQUEST_TIME transform, preserving exact
 * firestore.rules schema compatibility.
 */
export async function syncJobToFirestoreRest(
  job: ServerPipelineJobState,
  firebaseIdToken?: string
): Promise<void> {
  if (!firebaseIdToken || !job.ownerId) return;
  try {
    const { projectId, databaseId } = getFirebaseProjectMeta();
    const docPath = `projects/${projectId}/databases/${databaseId}/documents/jobs/${job.jobId}`;

    const getRes = await fetch(
      `https://firestore.googleapis.com/v1/${docPath}`,
      {
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      }
    );
    if (!getRes.ok) return;
    const existingDoc = (await getRes.json()) as {
      fields?: Record<string, { stringValue?: string }>;
    };
    const existingCreatedAt = existingDoc.fields?.createdAt;
    if (!existingCreatedAt) return;
    const existingStatus = existingDoc.fields?.status?.stringValue;
    if (
      existingStatus === 'completed' ||
      existingStatus === 'failed' ||
      existingStatus === 'cancelled'
    ) {
      return;
    }

    const fields: Record<string, unknown> = {
      jobId: existingDoc.fields?.jobId || {
        stringValue: job.jobId.slice(0, 128),
      },
      ownerId: existingDoc.fields?.ownerId || {
        stringValue: job.ownerId.slice(0, 128),
      },
      inputType: existingDoc.fields?.inputType || {
        stringValue: job.inputType,
      },
      sourceUrl: existingDoc.fields?.sourceUrl || {
        stringValue: (job.sourceUrl || '').slice(0, 2048),
      },
      status: { stringValue: job.status },
      stage: { stringValue: (job.stage || 'Processing').slice(0, 500) },
      episodeTitle: {
        stringValue: (job.episodeTitle || 'Podcast Episode').slice(0, 300),
      },
      saveOriginalToDrive: existingDoc.fields?.saveOriginalToDrive || {
        booleanValue: Boolean(job.saveOriginalToDrive),
      },
      createdAt: existingCreatedAt,
    };

    if (existingDoc.fields?.driveFileId) {
      fields.driveFileId = existingDoc.fields.driveFileId;
    } else if (job.driveFileId) {
      fields.driveFileId = { stringValue: job.driveFileId.slice(0, 256) };
    }
    if (job.showName !== undefined) {
      fields.showName = { stringValue: job.showName.slice(0, 300) };
    }
    if (job.artworkUrl !== undefined) {
      fields.artworkUrl = { stringValue: job.artworkUrl.slice(0, 1024) };
    }
    if (job.originalFileName !== undefined) {
      fields.originalFileName = {
        stringValue: job.originalFileName.slice(0, 300),
      };
    }
    if (job.cleanDriveFileId !== undefined) {
      fields.cleanDriveFileId = {
        stringValue: job.cleanDriveFileId.slice(0, 256),
      };
    }
    if (job.cleanDriveFileLink !== undefined) {
      fields.cleanDriveFileLink = {
        stringValue: job.cleanDriveFileLink.slice(0, 1024),
      };
    }
    if (job.cleanFileName !== undefined) {
      fields.cleanFileName = { stringValue: job.cleanFileName.slice(0, 300) };
    }
    if (job.originalDriveFileId !== undefined) {
      fields.originalDriveFileId = {
        stringValue: job.originalDriveFileId.slice(0, 256),
      };
    }
    if (job.originalDriveFileLink !== undefined) {
      fields.originalDriveFileLink = {
        stringValue: job.originalDriveFileLink.slice(0, 1024),
      };
    }
    if (job.transcriptDriveFileId !== undefined) {
      fields.transcriptDriveFileId = {
        stringValue: job.transcriptDriveFileId.slice(0, 256),
      };
    }
    if (job.transcriptDriveFileLink !== undefined) {
      fields.transcriptDriveFileLink = {
        stringValue: job.transcriptDriveFileLink.slice(0, 1024),
      };
    }
    if (job.showDriveFolderLink !== undefined) {
      fields.showDriveFolderLink = {
        stringValue: job.showDriveFolderLink.slice(0, 1024),
      };
    }
    if (job.adSignaturesDriveFolderLink !== undefined) {
      fields.adSignaturesDriveFolderLink = {
        stringValue: job.adSignaturesDriveFolderLink.slice(0, 1024),
      };
    }
    if (typeof job.originalDurationSec === 'number') {
      fields.originalDurationSec = { doubleValue: job.originalDurationSec };
    }
    if (typeof job.cleanDurationSec === 'number') {
      fields.cleanDurationSec = { doubleValue: job.cleanDurationSec };
    }
    if (typeof job.strippedSeconds === 'number') {
      fields.strippedSeconds = { doubleValue: job.strippedSeconds };
    }
    if (typeof job.adReviewPendingCount === 'number') {
      fields.adReviewPendingCount = {
        integerValue: String(job.adReviewPendingCount),
      };
    }
    if (
      Array.isArray(job.removedAdTimestamps) &&
      job.removedAdTimestamps.length > 0
    ) {
      fields.removedAdTimestamps = {
        arrayValue: {
          values: job.removedAdTimestamps.slice(0, 50).map((s) => ({
            stringValue: String(s).slice(0, 300),
          })),
        },
      };
    }
    if (
      Array.isArray(job.stage3WindowMappings) &&
      job.stage3WindowMappings.length > 0
    ) {
      fields.stage3WindowMappings = {
        arrayValue: {
          values: job.stage3WindowMappings.slice(0, 50).map((s) => ({
            stringValue: String(s).slice(0, 300),
          })),
        },
      };
    }
    if (typeof job.candidateClipsCount === 'number') {
      fields.candidateClipsCount = {
        integerValue: String(job.candidateClipsCount),
      };
    }
    if (typeof job.candidateDurationSec === 'number') {
      fields.candidateDurationSec = { doubleValue: job.candidateDurationSec };
    }
    if (typeof job.stage1MatchedCount === 'number') {
      fields.stage1MatchedCount = {
        integerValue: String(job.stage1MatchedCount),
      };
    }
    if (typeof job.learnedSignaturesCount === 'number') {
      fields.learnedSignaturesCount = {
        integerValue: String(job.learnedSignaturesCount),
      };
    }
    if (typeof job.tokenSavingsPct === 'number') {
      fields.tokenSavingsPct = { doubleValue: job.tokenSavingsPct };
    }
    if (typeof job.estimatedTokensUsed === 'number') {
      fields.estimatedTokensUsed = {
        integerValue: String(job.estimatedTokensUsed),
      };
    }
    if (typeof job.estimatedFullFileTokens === 'number') {
      fields.estimatedFullFileTokens = {
        integerValue: String(job.estimatedFullFileTokens),
      };
    }
    if (job.errorMessage !== undefined) {
      fields.errorMessage = {
        stringValue: job.errorMessage.slice(0, 1000),
      };
    }

    const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:commit`;
    await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docPath,
              fields,
            },
            updateTransforms: [
              {
                fieldPath: 'updatedAt',
                setToServerValue: 'REQUEST_TIME',
              },
            ],
          },
        ],
      }),
    });
  } catch (e) {
    console.warn('Firestore REST sync warning:', e);
  }
}

export const STAGE1_MAX_SIGNATURE_FETCH_LIMIT = 2000;

const cachedUserSignaturesMap = new Map<
  string,
  { signatures: ServerAdSignature[]; updatedAtMs: number }
>();

const dismissedBuiltInIdsByOwner = new Map<string, Set<string>>();

function normalizeShowMatchKey(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function mergeBuiltInCuesForShow(
  signatures: ServerAdSignature[],
  currentShowName: string,
  ownerId: string
): ServerAdSignature[] {
  const normCurrentShow = normalizeShowMatchKey(currentShowName);
  if (!normCurrentShow) return signatures;

  const existingIds = new Set(signatures.map((s) => s.signatureId));
  const existingHashes = new Set(
    signatures.map((s) => s.fingerprintHash).filter(Boolean)
  );
  const dismissed = dismissedBuiltInIdsByOwner.get(ownerId);

  const additions: ServerAdSignature[] = [];
  for (const cue of BUILT_IN_BOOKEND_CUES) {
    const normCueShow = normalizeShowMatchKey(cue.showName);
    if (!normCueShow || normCurrentShow !== normCueShow) continue;
    if (dismissed?.has(cue.signatureId)) continue;
    if (
      existingIds.has(cue.signatureId) ||
      existingHashes.has(cue.fingerprintHash)
    ) {
      continue;
    }
    additions.push({
      ...cue,
      ownerId: ownerId || cue.ownerId,
      showName: currentShowName.trim() || cue.showName,
    });
  }

  return additions.length > 0 ? [...signatures, ...additions] : signatures;
}

function getCachedPrioritizedSignatures(
  ownerId: string,
  currentShowName: string,
  currentNetworkName = ''
): ServerAdSignature[] {
  const cached = cachedUserSignaturesMap.get(ownerId);
  const merged = mergeBuiltInCuesForShow(
    cached?.signatures || [],
    currentShowName,
    ownerId
  );
  if (merged.length === 0) return [];
  return prioritizeAdSignaturesByTier(
    merged,
    currentShowName,
    currentNetworkName
  ).ordered;
}

const GENERIC_SHOW_NAMES_FOR_NETWORK = new Set([
  '',
  'general podcasts',
  'global / network sponsor',
  'unknown',
  'unknown show',
  'unknown podcast',
]);

export function prioritizeAdSignaturesByTier(
  signatures: ServerAdSignature[],
  currentShowName: string,
  currentNetworkName?: string
): {
  ordered: ServerAdSignature[];
  sameShowCount: number;
  sameNetworkCount: number;
  globalCount: number;
} {
  const normShow = (currentShowName || '').trim().toLowerCase();
  const normNetwork = (currentNetworkName || '').trim().toLowerCase();

  // Propagate known networkName across sibling signatures of the same show
  // so legacy signatures saved before networkName existed still join Tier 2.
  const showToNetworkMap = new Map<string, string>();
  if (normShow && !GENERIC_SHOW_NAMES_FOR_NETWORK.has(normShow) && normNetwork) {
    showToNetworkMap.set(normShow, (currentNetworkName || '').trim());
  }
  for (const sig of signatures) {
    const sigShow = (sig.showName || '').trim().toLowerCase();
    const sigNet = (sig.networkName || '').trim();
    if (
      sigShow &&
      !GENERIC_SHOW_NAMES_FOR_NETWORK.has(sigShow) &&
      sigNet &&
      !showToNetworkMap.has(sigShow)
    ) {
      showToNetworkMap.set(sigShow, sigNet);
    }
  }

  let sameShowCount = 0;
  let sameNetworkCount = 0;
  let globalCount = 0;

  const enriched = signatures.map((sig) => {
    const sigShow = (sig.showName || '').trim().toLowerCase();
    const effectiveNet = (
      sig.networkName ||
      showToNetworkMap.get(sigShow) ||
      ''
    ).trim();
    const sigNetLower = effectiveNet.toLowerCase();

    let matchTier: 'same-show' | 'same-network' | 'global' = 'global';
    if (
      normShow.length > 0 &&
      !GENERIC_SHOW_NAMES_FOR_NETWORK.has(normShow) &&
      sigShow === normShow
    ) {
      matchTier = 'same-show';
      sameShowCount++;
    } else if (normNetwork.length > 0 && sigNetLower === normNetwork) {
      matchTier = 'same-network';
      sameNetworkCount++;
    } else {
      globalCount++;
    }

    return {
      ...sig,
      ...(effectiveNet ? { networkName: effectiveNet } : {}),
      matchTier,
    };
  });

  const tierRank = (tier?: ServerAdSignature['matchTier']): number => {
    if (tier === 'same-show') return 3;
    if (tier === 'same-network') return 2;
    return 1;
  };

  const isBookendLabel = (lbl?: string): number =>
    /^\[BOOKEND_(?:ENTRY|EXIT|BOTH)\]/i.test(String(lbl || '').trim()) ? 1 : 0;

  enriched.sort((a, b) => {
    const rankDiff = tierRank(b.matchTier) - tierRank(a.matchTier);
    if (rankDiff !== 0) return rankDiff;
    const bookendDiff = isBookendLabel(b.label) - isBookendLabel(a.label);
    if (bookendDiff !== 0) return bookendDiff;
    const hitDiff = (b.hitCount || 0) - (a.hitCount || 0);
    if (hitDiff !== 0) return hitDiff;
    return a.signatureId.localeCompare(b.signatureId);
  });

  return {
    ordered: enriched,
    sameShowCount,
    sameNetworkCount,
    globalCount,
  };
}

export async function fetchUserAdSignaturesRest(
  ownerId: string,
  firebaseIdToken: string | undefined,
  currentShowName: string,
  currentNetworkName = ''
): Promise<ServerAdSignature[]> {
  if (!ownerId) return [];
  if (!firebaseIdToken) {
    const fallback = getCachedPrioritizedSignatures(
      ownerId,
      currentShowName,
      currentNetworkName
    );
    if (fallback.length > 0) {
      console.warn(
        `[Stage 1 Firestore] Missing Firebase ID token for ${ownerId}; using ${fallback.length} cached ad signature(s).`
      );
    }
    return fallback;
  }
  try {
    const { projectId, databaseId } = getFirebaseProjectMeta();
    const runQueryUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${encodeURIComponent(
      ownerId
    )}:runQuery`;

    const res = await fetch(runQueryUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'ad_signatures' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'ownerId' },
              op: 'EQUAL',
              value: { stringValue: ownerId },
            },
          },
          limit: STAGE1_MAX_SIGNATURE_FETCH_LIMIT,
        },
      }),
    });
    if (!res.ok) {
      const fallback = getCachedPrioritizedSignatures(
        ownerId,
        currentShowName,
        currentNetworkName
      );
      console.warn(
        `[Stage 1 Firestore] Signature fetch returned HTTP ${res.status} for ${ownerId}; using ${fallback.length} cached signature(s).`
      );
      return fallback;
    }
    const rows = (await res.json()) as Array<{
      document?: {
        fields?: Record<string, Record<string, unknown>>;
      };
    }>;
    if (!Array.isArray(rows)) {
      return getCachedPrioritizedSignatures(
        ownerId,
        currentShowName,
        currentNetworkName
      );
    }

    const getStr = (
      f: Record<string, Record<string, unknown>>,
      k: string
    ): string => String(f[k]?.stringValue || '');
    const getNum = (
      f: Record<string, Record<string, unknown>>,
      k: string
    ): number => Number(f[k]?.doubleValue ?? f[k]?.integerValue ?? 0) || 0;

    const parsed: ServerAdSignature[] = [];
    for (const row of rows) {
      const f = row.document?.fields;
      if (!f) continue;
      const sigId = getStr(f, 'signatureId');
      const headFp = getStr(f, 'headFingerprint');
      const tailFp = getStr(f, 'tailFingerprint');
      const fullFp = getStr(f, 'fullFingerprint');
      const dur = getNum(f, 'durationSec');
      const driveLink = getStr(f, 'driveSignatureFileLink');
      const networkName = getStr(f, 'networkName').trim();
      if (!sigId || !headFp || !fullFp || dur < 0.5) continue;

      parsed.push({
        signatureId: sigId,
        ownerId: getStr(f, 'ownerId') || ownerId,
        showName: getStr(f, 'showName') || 'Global / Network Sponsor',
        ...(networkName ? { networkName } : {}),
        label: getStr(f, 'label') || 'Saved Ad Signature',
        category: getStr(f, 'category') || 'mid-roll-ad',
        durationSec: dur,
        fingerprintHash: getStr(f, 'fingerprintHash'),
        headFingerprint: headFp,
        tailFingerprint: tailFp,
        fullFingerprint: fullFp,
        hitCount: Math.max(0, Math.round(getNum(f, 'hitCount'))),
        sourceType:
          getStr(f, 'sourceType') === 'manual-ui' ? 'manual-ui' : 'stage3-auto',
        ...(driveLink ? { driveSignatureFileLink: driveLink } : {}),
        createdAtRaw: f.createdAt,
      });
    }

    cachedUserSignaturesMap.set(ownerId, {
      signatures: parsed,
      updatedAtMs: Date.now(),
    });

    const mergedWithBuiltIns = mergeBuiltInCuesForShow(
      parsed,
      currentShowName,
      ownerId
    );

    return prioritizeAdSignaturesByTier(
      mergedWithBuiltIns,
      currentShowName,
      currentNetworkName
    ).ordered;
  } catch (e) {
    console.warn('fetchUserAdSignaturesRest warning:', e);
    return getCachedPrioritizedSignatures(
      ownerId,
      currentShowName,
      currentNetworkName
    );
  }
}

export async function incrementAdSignatureHitCountRest(
  ownerId: string,
  firebaseIdToken: string | undefined,
  sig: ServerAdSignature
): Promise<void> {
  if (!ownerId || !firebaseIdToken || !sig.createdAtRaw) return;
  try {
    const { projectId, databaseId } = getFirebaseProjectMeta();
    const docPath = `projects/${projectId}/databases/${databaseId}/documents/users/${ownerId}/ad_signatures/${sig.signatureId}`;
    const newHitCount = Math.min(1000000, (sig.hitCount || 0) + 1);

    const fields: Record<string, unknown> = {
      signatureId: { stringValue: sig.signatureId.slice(0, 128) },
      ownerId: { stringValue: ownerId.slice(0, 128) },
      showName: { stringValue: sig.showName.slice(0, 300) },
      label: { stringValue: sig.label.slice(0, 300) },
      category: { stringValue: sig.category.slice(0, 32) },
      durationSec: { doubleValue: sig.durationSec },
      fingerprintHash: { stringValue: sig.fingerprintHash.slice(0, 128) },
      headFingerprint: { stringValue: sig.headFingerprint.slice(0, 1024) },
      tailFingerprint: { stringValue: sig.tailFingerprint.slice(0, 1024) },
      fullFingerprint: { stringValue: sig.fullFingerprint.slice(0, 2048) },
      hitCount: { integerValue: String(newHitCount) },
      sourceType: { stringValue: sig.sourceType },
      createdAt: sig.createdAtRaw,
    };
    if (sig.networkName && sig.networkName.trim()) {
      fields.networkName = {
        stringValue: sig.networkName.trim().slice(0, 150),
      };
    }
    if (sig.driveSignatureFileLink) {
      fields.driveSignatureFileLink = {
        stringValue: sig.driveSignatureFileLink.slice(0, 1024),
      };
    }

    const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:commit`;
    await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docPath,
              fields,
            },
            updateTransforms: [
              {
                fieldPath: 'lastMatchedAt',
                setToServerValue: 'REQUEST_TIME',
              },
              {
                fieldPath: 'updatedAt',
                setToServerValue: 'REQUEST_TIME',
              },
            ],
          },
        ],
      }),
    });
  } catch (e) {
    console.warn('incrementAdSignatureHitCountRest warning:', e);
  }
}

export async function saveOrDeduplicateAdSignatureRest(
  ownerId: string,
  firebaseIdToken: string | undefined,
  params: {
    showName: string;
    networkName?: string;
    label: string;
    category: string;
    durationSec: number;
    fingerprintHash: string;
    headFingerprint: string;
    tailFingerprint: string;
    fullFingerprint: string;
    driveSignatureFileLink?: string;
    sourceType?: 'stage3-auto' | 'manual-ui';
  }
): Promise<boolean> {
  if (!ownerId || !firebaseIdToken) return false;
  try {
    const { projectId, databaseId } = getFirebaseProjectMeta();
    const cleanHash = params.fingerprintHash
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 100);
    const signatureId = `sig-${cleanHash || Date.now()}`;
    const docPath = `projects/${projectId}/databases/${databaseId}/documents/users/${ownerId}/ad_signatures/${signatureId}`;

    const getRes = await fetch(
      `https://firestore.googleapis.com/v1/${docPath}`,
      {
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      }
    );

    if (getRes.ok) {
      const existingDoc = (await getRes.json()) as {
        fields?: Record<string, Record<string, unknown>>;
      };
      if (existingDoc.fields?.createdAt) {
        const prevHits =
          Number(
            existingDoc.fields.hitCount?.integerValue ??
              existingDoc.fields.hitCount?.doubleValue ??
              0
          ) || 0;
        const prevDriveLink = String(
          existingDoc.fields.driveSignatureFileLink?.stringValue || ''
        );
        const existingSourceType =
          existingDoc.fields.sourceType?.stringValue === 'manual-ui'
            ? 'manual-ui'
            : 'stage3-auto';
        const existingCategory = String(
          existingDoc.fields.category?.stringValue ||
            params.category ||
            'mid-roll-ad'
        );
        const existingDurationSec =
          Number(
            existingDoc.fields.durationSec?.doubleValue ??
              existingDoc.fields.durationSec?.integerValue ??
              params.durationSec
          ) || params.durationSec;
        const existingFingerprintHash = String(
          existingDoc.fields.fingerprintHash?.stringValue ||
            params.fingerprintHash
        ).slice(0, 128);
        const existingHeadFp = String(
          existingDoc.fields.headFingerprint?.stringValue ||
            params.headFingerprint
        ).slice(0, 1024);
        const existingTailFp = String(
          existingDoc.fields.tailFingerprint?.stringValue ||
            params.tailFingerprint
        ).slice(0, 1024);
        const existingFullFp = String(
          existingDoc.fields.fullFingerprint?.stringValue ||
            params.fullFingerprint
        ).slice(0, 2048);

        const existingNetwork = String(
          existingDoc.fields.networkName?.stringValue || ''
        ).trim();
        const effectiveNetwork = (
          params.networkName ||
          existingNetwork ||
          ''
        )
          .trim()
          .slice(0, 150);

        await incrementAdSignatureHitCountRest(ownerId, firebaseIdToken, {
          signatureId,
          ownerId,
          showName: (params.showName || 'Global / Network Sponsor').slice(0, 300),
          ...(effectiveNetwork ? { networkName: effectiveNetwork } : {}),
          label: (params.label || 'Confirmed Ad Segment').slice(0, 300),
          category: existingCategory,
          durationSec: existingDurationSec,
          fingerprintHash: existingFingerprintHash,
          headFingerprint: existingHeadFp,
          tailFingerprint: existingTailFp,
          fullFingerprint: existingFullFp,
          hitCount: prevHits,
          sourceType: existingSourceType,
          ...(params.driveSignatureFileLink || prevDriveLink
            ? {
                driveSignatureFileLink:
                  params.driveSignatureFileLink || prevDriveLink,
              }
            : {}),
          createdAtRaw: existingDoc.fields.createdAt,
        });
        return false;
      }
    }

    const clampedDur = Math.max(
      0.5,
      Math.min(1800, Number(params.durationSec.toFixed(2)))
    );
    const validCat = [
      'pre-roll-ad',
      'mid-roll-ad',
      'post-roll-ad',
      'intro-music',
      'outro-music',
    ].includes(params.category)
      ? params.category
      : 'mid-roll-ad';

    const effectiveSourceType =
      params.sourceType === 'manual-ui' ? 'manual-ui' : 'stage3-auto';

    const fields: Record<string, unknown> = {
      signatureId: { stringValue: signatureId },
      ownerId: { stringValue: ownerId.slice(0, 128) },
      showName: {
        stringValue: (params.showName || 'Global / Network Sponsor').slice(
          0,
          300
        ),
      },
      label: {
        stringValue: (params.label || 'Confirmed Ad Segment').slice(0, 300),
      },
      category: { stringValue: validCat },
      durationSec: { doubleValue: clampedDur },
      fingerprintHash: { stringValue: params.fingerprintHash.slice(0, 128) },
      headFingerprint: { stringValue: params.headFingerprint.slice(0, 1024) },
      tailFingerprint: { stringValue: params.tailFingerprint.slice(0, 1024) },
      fullFingerprint: { stringValue: params.fullFingerprint.slice(0, 2048) },
      hitCount: { integerValue: '0' },
      sourceType: { stringValue: effectiveSourceType },
    };

    const cleanNetwork = (params.networkName || '').trim().slice(0, 150);
    if (cleanNetwork) {
      fields.networkName = { stringValue: cleanNetwork };
    }

    if (params.driveSignatureFileLink) {
      fields.driveSignatureFileLink = {
        stringValue: params.driveSignatureFileLink.slice(0, 1024),
      };
    }

    const commitUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:commit`;
    const commitRes = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docPath,
              fields,
            },
            currentDocument: {
              exists: false,
            },
            updateTransforms: [
              {
                fieldPath: 'lastMatchedAt',
                setToServerValue: 'REQUEST_TIME',
              },
              {
                fieldPath: 'createdAt',
                setToServerValue: 'REQUEST_TIME',
              },
              {
                fieldPath: 'updatedAt',
                setToServerValue: 'REQUEST_TIME',
              },
            ],
          },
        ],
      }),
    });
    if (commitRes.ok) {
      const existingCache = cachedUserSignaturesMap.get(ownerId);
      if (existingCache) {
        const filtered = existingCache.signatures.filter(
          (s) => s.signatureId !== signatureId
        );
        filtered.push({
          signatureId,
          ownerId,
          showName: (params.showName || 'Global / Network Sponsor').slice(0, 300),
          ...(cleanNetwork ? { networkName: cleanNetwork } : {}),
          label: (params.label || 'Confirmed Ad Segment').slice(0, 300),
          category: validCat,
          durationSec: clampedDur,
          fingerprintHash: params.fingerprintHash.slice(0, 128),
          headFingerprint: params.headFingerprint.slice(0, 1024),
          tailFingerprint: params.tailFingerprint.slice(0, 1024),
          fullFingerprint: params.fullFingerprint.slice(0, 2048),
          hitCount: 0,
          sourceType: effectiveSourceType,
          ...(params.driveSignatureFileLink
            ? { driveSignatureFileLink: params.driveSignatureFileLink.slice(0, 1024) }
            : {}),
        });
        cachedUserSignaturesMap.set(ownerId, {
          signatures: filtered,
          updatedAtMs: Date.now(),
        });
      }
    }
    return commitRes.ok;
  } catch (e) {
    console.warn('saveOrDeduplicateAdSignatureRest warning:', e);
    return false;
  }
}

export async function deleteAdSignatureRest(
  ownerId: string,
  firebaseIdToken: string | undefined,
  signatureId: string
): Promise<boolean> {
  if (!ownerId || !firebaseIdToken || !signatureId) return false;
  try {
    const cleanId = signatureId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
    if (!cleanId) return false;
    const { projectId, databaseId } = getFirebaseProjectMeta();
    const docUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${encodeURIComponent(
      ownerId
    )}/ad_signatures/${encodeURIComponent(cleanId)}`;
    const res = await fetch(docUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (res.ok) {
      let dismissed = dismissedBuiltInIdsByOwner.get(ownerId);
      if (!dismissed) {
        dismissed = new Set<string>();
        dismissedBuiltInIdsByOwner.set(ownerId, dismissed);
      }
      dismissed.add(cleanId);

      const existingCache = cachedUserSignaturesMap.get(ownerId);
      if (existingCache) {
        cachedUserSignaturesMap.set(ownerId, {
          signatures: existingCache.signatures.filter(
            (s) => s.signatureId !== cleanId
          ),
          updatedAtMs: Date.now(),
        });
      }
    }
    return res.ok;
  } catch (e) {
    console.warn('deleteAdSignatureRest warning:', e);
    return false;
  }
}

