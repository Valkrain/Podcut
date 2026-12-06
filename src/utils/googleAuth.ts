import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import {
  Firestore,
  getFirestore,
  initializeFirestore,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  AdSignature,
  PodcastPipelineJob,
  SegmentCategory,
} from '../types/podcast';

export const SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.file',
];

const app = initializeApp(firebaseConfig);
let firestoreInstance: Firestore;
try {
  firestoreInstance = initializeFirestore(
    app,
    { experimentalForceLongPolling: true },
    firebaseConfig.firestoreDatabaseId
  );
} catch {
  firestoreInstance = getFirestore(app, firebaseConfig.firestoreDatabaseId);
}
export const db = firestoreInstance;
export const auth = getAuth(app);

// Validate connection to Firestore on startup
async function testConnection(attempt = 1): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return testConnection(attempt + 1);
      }
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}

// Flag & promise deduplication to prevent concurrent Sign-In popups
let isSigningIn = false;
let inFlightSignInPromise: Promise<{
  user: User;
  accessToken: string;
  hasWriteScope: boolean;
} | null> | null = null;
// Cache the access token in memory only (never in localStorage/sessionStorage)
let cachedAccessToken: string | null = null;
const accessTokenListeners = new Set<(token: string | null) => void>();

function notifyAccessTokenListeners(token: string | null): void {
  cachedAccessToken = token;
  for (const listener of accessTokenListeners) {
    try {
      listener(token);
    } catch {
      // ignore subscriber errors
    }
  }
}

export const getCachedAccessToken = (): string | null => cachedAccessToken;

export const clearCachedAccessToken = (): void => {
  notifyAccessTokenListeners(null);
};

export const subscribeToAccessToken = (
  listener: (token: string | null) => void
): (() => void) => {
  accessTokenListeners.add(listener);
  return () => {
    accessTokenListeners.delete(listener);
  };
};

export const initAuth = (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) => {
  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else if (!isSigningIn) {
        notifyAccessTokenListeners(null);
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      notifyAccessTokenListeners(null);
      if (onAuthFailure) onAuthFailure();
    }
  });
};

function getFirebaseErrorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : '';
}

function formatAuthSignInError(error: unknown): Error {
  const code = getFirebaseErrorCode(error);
  if (code === 'auth/popup-blocked') {
    return new Error(
      'Your browser blocked the Google Sign-In popup. Please allow popups for this site in your browser settings and tap Sign In again.'
    );
  }
  if (
    code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request'
  ) {
    return new Error(
      'Google Sign-In popup was closed before completing. Tap Sign In again to connect Google Drive.'
    );
  }
  if (code === 'auth/unauthorized-domain') {
    return new Error(
      `This domain (${window.location.hostname}) is not authorized in Firebase Authentication yet. Reload the page or add it in Firebase Console → Authentication → Settings → Authorized domains.`
    );
  }
  if (error instanceof Error) return error;
  return new Error('Google Sign-In failed. Please try again.');
}

export const googleSignIn = async (): Promise<{
  user: User;
  accessToken: string;
  hasWriteScope: boolean;
} | null> => {
  if (inFlightSignInPromise) {
    return inFlightSignInPromise;
  }

  inFlightSignInPromise = (async () => {
    try {
      isSigningIn = true;
      const freshProvider = new GoogleAuthProvider();
      for (const scope of SCOPES) {
        freshProvider.addScope(scope);
      }
      freshProvider.setCustomParameters({
        include_granted_scopes: 'true',
      });

      const result = await signInWithPopup(auth, freshProvider);
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (!credential?.accessToken) {
        throw new Error('Failed to obtain Google Drive OAuth access token.');
      }

      const token = credential.accessToken;
      notifyAccessTokenListeners(token);
      const hasWriteScope = await checkTokenHasDriveWriteScope(token);
      return {
        user: result.user,
        accessToken: token,
        hasWriteScope,
      };
    } catch (error: unknown) {
      const code = getFirebaseErrorCode(error);
      if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request'
      ) {
        console.info('Google Sign-In popup closed before completing.');
        return null;
      }
      console.error('Google Sign-In error:', error);
      throw formatAuthSignInError(error);
    } finally {
      isSigningIn = false;
      inFlightSignInPromise = null;
    }
  })();

  return inFlightSignInPromise;
};

export const checkTokenHasDriveWriteScope = async (
  token: string
): Promise<boolean> => {
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(
        token
      )}`
    );
    if (!res.ok) return true;
    const data = await res.json();
    const granted = String(data.scope || '');
    return (
      granted.includes('drive.file') ||
      granted.includes('auth/drive ') ||
      granted.endsWith('auth/drive')
    );
  } catch {
    return true;
  }
};

export const getAccessToken = async (): Promise<string | null> => {
  return cachedAccessToken;
};

export const getFirebaseIdToken = async (): Promise<string | null> => {
  if (!auth.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken();
  } catch {
    return null;
  }
};

export const logout = async () => {
  await auth.signOut();
  notifyAccessTokenListeners(null);
};

// Defensive payload truncation & validation helpers synchronized with firebase-blueprint.json
function sanitizeString(val: string | undefined, maxLen: number): string {
  return String(val || '').slice(0, maxLen);
}

/**
 * Immediately creates a Firestore job document in /jobs/{jobId} when a URL or Drive file is submitted.
 */
export async function createFirestorePodcastJob(params: {
  jobId: string;
  inputType: 'url' | 'drive';
  sourceUrl: string;
  driveFileId?: string;
  showName?: string;
  artworkUrl?: string;
  episodeTitle: string;
  saveOriginalToDrive: boolean;
  stage?: string;
}): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validJobId = params.jobId
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
  const path = `jobs/${validJobId}`;

  const docPayload: Record<string, unknown> = {
    jobId: validJobId,
    ownerId: currentUser.uid,
    inputType: params.inputType === 'drive' ? 'drive' : 'url',
    sourceUrl: sanitizeString(params.sourceUrl, 2048),
    status: 'queued',
    stage: sanitizeString(
      params.stage ||
        (params.inputType === 'url'
          ? 'Resolving podcast URL'
          : 'Queued for Google Drive download'),
      500
    ),
    episodeTitle:
      sanitizeString(params.episodeTitle, 300) || 'Podcast Episode',
    saveOriginalToDrive: Boolean(params.saveOriginalToDrive),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  if (params.driveFileId) {
    docPayload.driveFileId = sanitizeString(params.driveFileId, 256);
  }
  if (params.showName && params.showName.trim()) {
    docPayload.showName = sanitizeString(params.showName.trim(), 300);
  }
  if (params.artworkUrl && params.artworkUrl.trim()) {
    docPayload.artworkUrl = sanitizeString(params.artworkUrl.trim(), 1024);
  }

  try {
    await setDoc(doc(db, 'jobs', validJobId), docPayload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

/**
 * Updates an active Firestore job document with stage progress or final completion results.
 */
export async function updateFirestorePodcastJob(
  jobId: string,
  updates: Partial<PodcastPipelineJob>
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validJobId = jobId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const path = `jobs/${validJobId}`;

  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (updates.status) payload.status = updates.status;
  if (updates.stage) payload.stage = sanitizeString(updates.stage, 500);
  if (updates.showName !== undefined)
    payload.showName = sanitizeString(updates.showName, 300);
  if (updates.artworkUrl !== undefined)
    payload.artworkUrl = sanitizeString(updates.artworkUrl, 1024);
  if (updates.episodeTitle)
    payload.episodeTitle = sanitizeString(updates.episodeTitle, 300);
  if (updates.originalFileName !== undefined)
    payload.originalFileName = sanitizeString(updates.originalFileName, 300);
  if (updates.cleanDriveFileId !== undefined)
    payload.cleanDriveFileId = sanitizeString(updates.cleanDriveFileId, 256);
  if (updates.cleanDriveFileLink !== undefined)
    payload.cleanDriveFileLink = sanitizeString(
      updates.cleanDriveFileLink,
      1024
    );
  if (updates.cleanFileName !== undefined)
    payload.cleanFileName = sanitizeString(updates.cleanFileName, 300);
  if (updates.originalDriveFileId !== undefined)
    payload.originalDriveFileId = sanitizeString(
      updates.originalDriveFileId,
      256
    );
  if (updates.originalDriveFileLink !== undefined)
    payload.originalDriveFileLink = sanitizeString(
      updates.originalDriveFileLink,
      1024
    );
  if (updates.transcriptDriveFileId !== undefined)
    payload.transcriptDriveFileId = sanitizeString(
      updates.transcriptDriveFileId,
      256
    );
  if (updates.transcriptDriveFileLink !== undefined)
    payload.transcriptDriveFileLink = sanitizeString(
      updates.transcriptDriveFileLink,
      1024
    );
  if (updates.showDriveFolderLink !== undefined)
    payload.showDriveFolderLink = sanitizeString(
      updates.showDriveFolderLink,
      1024
    );
  if (updates.adSignaturesDriveFolderLink !== undefined)
    payload.adSignaturesDriveFolderLink = sanitizeString(
      updates.adSignaturesDriveFolderLink,
      1024
    );
  if (typeof updates.originalDurationSec === 'number')
    payload.originalDurationSec = Math.max(0, updates.originalDurationSec);
  if (typeof updates.cleanDurationSec === 'number')
    payload.cleanDurationSec = Math.max(0, updates.cleanDurationSec);
  if (typeof updates.strippedSeconds === 'number')
    payload.strippedSeconds = Math.max(0, updates.strippedSeconds);
  if (typeof updates.adReviewPendingCount === 'number')
    payload.adReviewPendingCount = Math.max(0, updates.adReviewPendingCount);
  if (
    Array.isArray(updates.removedAdTimestamps) &&
    updates.removedAdTimestamps.length > 0
  ) {
    payload.removedAdTimestamps = updates.removedAdTimestamps
      .slice(0, 50)
      .map((s) => sanitizeString(s, 300));
  }
  if (
    Array.isArray(updates.stage3WindowMappings) &&
    updates.stage3WindowMappings.length > 0
  ) {
    payload.stage3WindowMappings = updates.stage3WindowMappings
      .slice(0, 50)
      .map((s) => sanitizeString(s, 300));
  }
  if (typeof updates.candidateClipsCount === 'number')
    payload.candidateClipsCount = Math.max(0, updates.candidateClipsCount);
  if (typeof updates.candidateDurationSec === 'number')
    payload.candidateDurationSec = Math.max(0, updates.candidateDurationSec);
  if (typeof updates.stage1MatchedCount === 'number')
    payload.stage1MatchedCount = Math.max(0, updates.stage1MatchedCount);
  if (typeof updates.learnedSignaturesCount === 'number')
    payload.learnedSignaturesCount = Math.max(
      0,
      updates.learnedSignaturesCount
    );
  if (typeof updates.tokenSavingsPct === 'number')
    payload.tokenSavingsPct = Math.max(
      0,
      Math.min(100, updates.tokenSavingsPct)
    );
  if (typeof updates.estimatedTokensUsed === 'number')
    payload.estimatedTokensUsed = Math.max(0, updates.estimatedTokensUsed);
  if (typeof updates.estimatedFullFileTokens === 'number')
    payload.estimatedFullFileTokens = Math.max(
      0,
      updates.estimatedFullFileTokens
    );
  if (updates.errorMessage !== undefined)
    payload.errorMessage = sanitizeString(updates.errorMessage, 1000);

  const docRef = doc(db, 'jobs', validJobId);

  try {
    const existingSnap = await getDocFromServer(docRef);
    if (!existingSnap.exists()) return;

    const existingData = existingSnap.data() as Partial<PodcastPipelineJob>;
    // Respect Firestore terminal state lock: completed, failed, and cancelled jobs are immutable
    if (
      existingData.status === 'completed' ||
      existingData.status === 'failed' ||
      existingData.status === 'cancelled'
    ) {
      return;
    }

    // Skip redundant writes if status, stage, pause counts, and output links have not changed
    if (
      existingData.status === updates.status &&
      existingData.stage === updates.stage &&
      (existingData.cleanDriveFileId || '') === (updates.cleanDriveFileId || '') &&
      (existingData.artworkUrl || '') === (updates.artworkUrl ?? existingData.artworkUrl ?? '') &&
      (existingData.adReviewPendingCount ?? 0) ===
        (updates.adReviewPendingCount ?? existingData.adReviewPendingCount ?? 0)
    ) {
      return;
    }

    await updateDoc(docRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Subscribes to the current user's Firestore podcast pipeline jobs in real time.
 */
export function subscribeToUserPodcastJobs(
  userId: string,
  onJobsChange: (jobs: PodcastPipelineJob[]) => void
): () => void {
  const path = 'jobs';
  const q = query(collection(db, path), where('ownerId', '==', userId));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: PodcastPipelineJob[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as PodcastPipelineJob);
      });
      list.sort((a, b) => b.jobId.localeCompare(a.jobId));
      onJobsChange(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/**
 * Deletes an orphaned or cancelled job document from /jobs/{jobId}.
 */
export async function deleteFirestorePodcastJob(jobId: string): Promise<void> {
  if (!auth.currentUser) return;
  const validJobId = String(jobId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
  if (!validJobId) return;
  const path = `jobs/${validJobId}`;
  try {
    await deleteDoc(doc(db, 'jobs', validJobId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Saves or deduplicates a learned acoustic AdSignature in /users/{uid}/ad_signatures/{signatureId}.
 */
export async function saveAdSignatureToFirestore(params: {
  showName: string;
  networkName?: string;
  label: string;
  category: SegmentCategory;
  durationSec: number;
  fingerprintHash: string;
  headFingerprint: string;
  tailFingerprint: string;
  fullFingerprint: string;
  sourceType: 'stage3-auto' | 'manual-ui';
  driveSignatureFileLink?: string;
}): Promise<{ signatureId: string; deduplicated: boolean }> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in with Google to save Ad Signatures.');
  }

  const cleanHash = params.fingerprintHash
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 100);
  const signatureId = `sig-${cleanHash || Date.now()}`;
  const path = `users/${currentUser.uid}/ad_signatures/${signatureId}`;
  const docRef = doc(db, 'users', currentUser.uid, 'ad_signatures', signatureId);

  try {
    const existingSnap = await getDoc(docRef);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as AdSignature;
      const cleanNetwork = sanitizeString(
        params.networkName || existingData.networkName || '',
        150
      ).trim();
      await updateDoc(docRef, {
        hitCount: Math.min(1000000, (existingData.hitCount || 0) + 1),
        label: sanitizeString(params.label || existingData.label, 300),
        showName: sanitizeString(params.showName || existingData.showName, 300),
        ...(cleanNetwork ? { networkName: cleanNetwork } : {}),
        ...(params.driveSignatureFileLink
          ? {
              driveSignatureFileLink: sanitizeString(
                params.driveSignatureFileLink,
                1024
              ),
            }
          : {}),
        lastMatchedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return { signatureId, deduplicated: true };
    }

    const clampedDur = Math.max(
      0.5,
      Math.min(1800, Number(params.durationSec.toFixed(2)))
    );

    const payload: Record<string, unknown> = {
      signatureId,
      ownerId: currentUser.uid,
      showName:
        sanitizeString(params.showName, 300) || 'Global / Network Sponsor',
      label: sanitizeString(params.label, 300) || 'Confirmed Ad / Jingle',
      category: params.category || 'mid-roll-ad',
      durationSec: clampedDur,
      fingerprintHash: sanitizeString(params.fingerprintHash, 128),
      headFingerprint: sanitizeString(params.headFingerprint, 1024),
      tailFingerprint: sanitizeString(params.tailFingerprint, 1024),
      fullFingerprint: sanitizeString(params.fullFingerprint, 2048),
      hitCount: 0,
      sourceType:
        params.sourceType === 'manual-ui' ? 'manual-ui' : 'stage3-auto',
      lastMatchedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const cleanNewNetwork = sanitizeString(params.networkName || '', 150).trim();
    if (cleanNewNetwork) {
      payload.networkName = cleanNewNetwork;
    }

    if (params.driveSignatureFileLink) {
      payload.driveSignatureFileLink = sanitizeString(
        params.driveSignatureFileLink,
        1024
      );
    }

    await setDoc(docRef, payload);
    return { signatureId, deduplicated: false };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Deletes a saved AdSignature (false positive removal) from /users/{uid}/ad_signatures/{signatureId}.
 */
export async function deleteAdSignatureFromFirestore(
  signatureId: string
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validId = signatureId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const path = `users/${currentUser.uid}/ad_signatures/${validId}`;
  try {
    await deleteDoc(
      doc(db, 'users', currentUser.uid, 'ad_signatures', validId)
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Updates allowed mutable metadata fields (hitCount, label) on an existing saved AdSignature
 * in /users/{uid}/ad_signatures/{signatureId}, strictly compliant with firestore.rules.
 */
export async function updateAdSignatureMetadataInFirestore(
  signatureId: string,
  updates: { hitCount?: number; label?: string; networkName?: string }
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validId = signatureId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const path = `users/${currentUser.uid}/ad_signatures/${validId}`;
  const docRef = doc(db, 'users', currentUser.uid, 'ad_signatures', validId);

  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (typeof updates.hitCount === 'number' && Number.isFinite(updates.hitCount)) {
    payload.hitCount = Math.max(
      0,
      Math.min(1000000, Math.round(updates.hitCount))
    );
  }
  if (typeof updates.label === 'string' && updates.label.trim()) {
    payload.label = sanitizeString(updates.label.trim(), 300);
  }
  if (typeof updates.networkName === 'string' && updates.networkName.trim()) {
    payload.networkName = sanitizeString(updates.networkName.trim(), 150);
  }

  try {
    await updateDoc(docRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

/**
 * Subscribes to the user's saved AdSignature library in real time.
 */
export function subscribeToUserAdSignatures(
  userId: string,
  onSignaturesChange: (signatures: AdSignature[]) => void
): () => void {
  const path = `users/${userId}/ad_signatures`;
  const q = query(
    collection(db, 'users', userId, 'ad_signatures'),
    where('ownerId', '==', userId)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: AdSignature[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as AdSignature);
      });
      list.sort((a, b) => (b.hitCount || 0) - (a.hitCount || 0));
      onSignaturesChange(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/**
 * Creates or updates a user-scoped custom RSS feed in /users/{uid}/rss_feeds/{feedId}.
 */
export async function saveCustomRssFeedToFirestore(params: {
  feedId?: string;
  title: string;
  description: string;
  author: string;
  category: string;
  language: string;
  artworkUrl?: string;
  folderId: string;
  folderName: string;
  selectionMode: 'folder' | 'files';
  fileIds?: string[];
  episodeCount: number;
  rssFileName: string;
  driveFileId?: string;
  driveFileLink?: string;
  driveDirectDownloadUrl?: string;
}): Promise<string> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('Please sign in with Google to save custom RSS feeds.');
  }

  const cleanFeedId = (params.feedId || `rss-${Date.now()}`)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
  const path = `users/${currentUser.uid}/rss_feeds/${cleanFeedId}`;
  const docRef = doc(db, 'users', currentUser.uid, 'rss_feeds', cleanFeedId);

  const boundedFileIds = Array.isArray(params.fileIds)
    ? params.fileIds
        .map((id) => sanitizeString(id, 256))
        .filter(Boolean)
        .slice(0, 200)
    : [];

  const normalizedLang = sanitizeString(params.language || 'en-us', 16).trim();
  const safeLanguage = normalizedLang.length >= 2 ? normalizedLang : 'en-us';

  const commonFields: Record<string, unknown> = {
    title: sanitizeString(params.title, 200).trim() || 'Custom Podcast RSS Feed',
    description: sanitizeString(params.description, 1000),
    author: sanitizeString(params.author, 200),
    category: sanitizeString(params.category, 100),
    language: safeLanguage,
    folderId: sanitizeString(params.folderId, 256).trim() || 'root',
    folderName: sanitizeString(params.folderName, 300).trim() || 'Google Drive',
    selectionMode: params.selectionMode === 'files' ? 'files' : 'folder',
    fileIds: boundedFileIds,
    episodeCount: Math.max(0, Math.min(500, Math.round(params.episodeCount))),
    rssFileName:
      sanitizeString(params.rssFileName, 300).trim() || 'podcast_feed.xml',
    updatedAt: serverTimestamp(),
  };

  if (params.artworkUrl !== undefined) {
    commonFields.artworkUrl = sanitizeString(params.artworkUrl, 1024);
  }
  if (params.driveFileId !== undefined) {
    commonFields.driveFileId = sanitizeString(params.driveFileId, 256);
  }
  if (params.driveFileLink !== undefined) {
    commonFields.driveFileLink = sanitizeString(params.driveFileLink, 1024);
  }
  if (params.driveDirectDownloadUrl !== undefined) {
    commonFields.driveDirectDownloadUrl = sanitizeString(
      params.driveDirectDownloadUrl,
      1024
    );
  }

  try {
    if (params.feedId) {
      const existingSnap = await getDoc(docRef);
      if (existingSnap.exists()) {
        await updateDoc(docRef, commonFields);
        return cleanFeedId;
      }
    }

    await setDoc(docRef, {
      feedId: cleanFeedId,
      ownerId: currentUser.uid,
      ...commonFields,
      createdAt: serverTimestamp(),
    });
    return cleanFeedId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Deletes a saved custom RSS feed from /users/{uid}/rss_feeds/{feedId}.
 */
export async function deleteCustomRssFeedFromFirestore(
  feedId: string
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validId = feedId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const path = `users/${currentUser.uid}/rss_feeds/${validId}`;
  try {
    await deleteDoc(doc(db, 'users', currentUser.uid, 'rss_feeds', validId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Subscribes in real time to the signed-in user's saved custom RSS feeds.
 */
export function subscribeToUserCustomRssFeeds(
  userId: string,
  onFeedsChange: (feeds: Array<import('../types/podcast').CustomRssFeed>) => void
): () => void {
  const path = `users/${userId}/rss_feeds`;
  const q = query(
    collection(db, 'users', userId, 'rss_feeds'),
    where('ownerId', '==', userId)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Array<import('../types/podcast').CustomRssFeed> = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as import('../types/podcast').CustomRssFeed);
      });
      list.sort((a, b) => b.feedId.localeCompare(a.feedId));
      onFeedsChange(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

/**
 * Deterministically derives a clean Firestore ID from a podcast RSS feed URL.
 */
export function deriveSourceFeedId(feedUrl: string): string {
  const normalized = String(feedUrl || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  return `src-${slug || 'feed'}-${hex}`.slice(0, 128);
}

/**
 * Creates or updates a saved external podcast source RSS feed in /users/{uid}/saved_source_feeds/{sourceFeedId}.
 */
export async function saveSourceRssFeedToFirestore(params: {
  sourceFeedId?: string;
  feedUrl: string;
  showName: string;
  feedDescription?: string;
  artworkUrl?: string;
  episodeCount?: number;
  processedEpisodeIds?: string[];
}): Promise<string> {
  const currentUser = auth.currentUser;
  const cleanFeedId = (
    params.sourceFeedId || deriveSourceFeedId(params.feedUrl)
  )
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
  if (!currentUser) {
    return cleanFeedId;
  }

  const path = `users/${currentUser.uid}/saved_source_feeds/${cleanFeedId}`;
  const docRef = doc(
    db,
    'users',
    currentUser.uid,
    'saved_source_feeds',
    cleanFeedId
  );

  try {
    const existingSnap = await getDoc(docRef);
    const existingData = existingSnap.exists()
      ? (existingSnap.data() as import('../types/podcast').SavedSourceFeed)
      : null;

    const mergedEpisodeIds = Array.from(
      new Set([
        ...(Array.isArray(params.processedEpisodeIds)
          ? params.processedEpisodeIds
          : []),
        ...(Array.isArray(existingData?.processedEpisodeIds)
          ? existingData.processedEpisodeIds
          : []),
      ])
    )
      .map((id) => sanitizeString(id, 256).trim())
      .filter((id) => id.length > 0)
      .slice(0, 100);

    const safeFeedUrl =
      sanitizeString(
        params.feedUrl || existingData?.feedUrl || '',
        2048
      ).trim() || 'https://example.com/feed.xml';
    const safeShowName =
      sanitizeString(
        params.showName || existingData?.showName || '',
        300
      ).trim() || 'Podcast RSS Feed';
    const rawEpisodeCount =
      typeof params.episodeCount === 'number' &&
      Number.isFinite(params.episodeCount)
        ? params.episodeCount
        : existingData?.episodeCount ?? 0;
    const safeEpisodeCount = Math.max(
      0,
      Math.min(2000, Math.round(rawEpisodeCount))
    );

    const commonFields: Record<string, unknown> = {
      feedUrl: safeFeedUrl,
      showName: safeShowName,
      episodeCount: safeEpisodeCount,
      processedEpisodeIds: mergedEpisodeIds,
      lastBrowsedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const desc =
      params.feedDescription !== undefined
        ? params.feedDescription
        : existingData?.feedDescription;
    if (desc !== undefined) {
      commonFields.feedDescription = sanitizeString(desc, 1000);
    }

    const art =
      params.artworkUrl !== undefined
        ? params.artworkUrl
        : existingData?.artworkUrl;
    if (art !== undefined && art.trim()) {
      commonFields.artworkUrl = sanitizeString(art.trim(), 1024);
    }

    if (existingSnap.exists()) {
      await updateDoc(docRef, commonFields);
      return cleanFeedId;
    }

    await setDoc(docRef, {
      sourceFeedId: cleanFeedId,
      ownerId: currentUser.uid,
      ...commonFields,
      createdAt: serverTimestamp(),
    });
    return cleanFeedId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Deletes a saved external podcast source RSS feed from /users/{uid}/saved_source_feeds/{sourceFeedId}.
 */
export async function deleteSavedSourceRssFeedFromFirestore(
  sourceFeedId: string
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser) return;

  const validId = sourceFeedId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
  const path = `users/${currentUser.uid}/saved_source_feeds/${validId}`;
  try {
    await deleteDoc(
      doc(db, 'users', currentUser.uid, 'saved_source_feeds', validId)
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Subscribes in real time to the signed-in user's saved external podcast RSS feeds.
 */
export function subscribeToUserSavedSourceFeeds(
  userId: string,
  onFeedsChange: (
    feeds: Array<import('../types/podcast').SavedSourceFeed>
  ) => void
): () => void {
  const path = `users/${userId}/saved_source_feeds`;
  const q = query(
    collection(db, 'users', userId, 'saved_source_feeds'),
    where('ownerId', '==', userId)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Array<import('../types/podcast').SavedSourceFeed> = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as import('../types/podcast').SavedSourceFeed);
      });
      list.sort((a, b) => a.showName.localeCompare(b.showName));
      onFeedsChange(list);
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export interface FullFirestoreWipeSummary {
  deletedJobs: number;
  deletedSignatures: number;
  deletedFeeds: number;
  deletedShowProfiles: number;
  deletedCandidateVoices: number;
}

/**
 * Deletes ALL Firestore records belonging to the signed-in user:
 * /jobs, /users/{uid}/ad_signatures, /users/{uid}/rss_feeds, /users/{uid}/saved_source_feeds,
 * and /users/{uid}/show_profiles/{showSlug} (deleting nested candidate_voices first to satisfy Master Gate rules).
 */
export async function clearAllUserFirestoreData(
  userId: string
): Promise<FullFirestoreWipeSummary> {
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== userId) {
    throw new Error('Please sign in with Google before clearing your PodCut Studio data.');
  }

  let deletedJobs = 0;
  let deletedSignatures = 0;
  let deletedFeeds = 0;
  let deletedShowProfiles = 0;
  let deletedCandidateVoices = 0;

  // 1. Delete all user jobs
  const jobsPath = 'jobs';
  let jobsSnap;
  try {
    jobsSnap = await getDocs(
      query(collection(db, 'jobs'), where('ownerId', '==', userId))
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, jobsPath);
  }
  await Promise.all(
    jobsSnap.docs.map(async (d) => {
      try {
        await deleteDoc(d.ref);
        deletedJobs++;
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `jobs/${d.id}`);
      }
    })
  );

  // 2. Delete all saved Ad Signatures
  const sigsPath = `users/${userId}/ad_signatures`;
  let sigsSnap;
  try {
    sigsSnap = await getDocs(
      query(
        collection(db, 'users', userId, 'ad_signatures'),
        where('ownerId', '==', userId)
      )
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, sigsPath);
  }
  await Promise.all(
    sigsSnap.docs.map(async (d) => {
      try {
        await deleteDoc(d.ref);
        deletedSignatures++;
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `${sigsPath}/${d.id}`);
      }
    })
  );

  // 3. Delete all saved Custom RSS Feeds
  const feedsPath = `users/${userId}/rss_feeds`;
  let feedsSnap;
  try {
    feedsSnap = await getDocs(
      query(
        collection(db, 'users', userId, 'rss_feeds'),
        where('ownerId', '==', userId)
      )
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, feedsPath);
  }
  await Promise.all(
    feedsSnap.docs.map(async (d) => {
      try {
        await deleteDoc(d.ref);
        deletedFeeds++;
      } catch (error) {
        handleFirestoreError(error, OperationType.DELETE, `${feedsPath}/${d.id}`);
      }
    })
  );

  // 3b. Delete all saved Source RSS Feeds
  const sourceFeedsPath = `users/${userId}/saved_source_feeds`;
  let sourceFeedsSnap;
  try {
    sourceFeedsSnap = await getDocs(
      query(
        collection(db, 'users', userId, 'saved_source_feeds'),
        where('ownerId', '==', userId)
      )
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, sourceFeedsPath);
  }
  await Promise.all(
    sourceFeedsSnap.docs.map(async (d) => {
      try {
        await deleteDoc(d.ref);
        deletedFeeds++;
      } catch (error) {
        handleFirestoreError(
          error,
          OperationType.DELETE,
          `${sourceFeedsPath}/${d.id}`
        );
      }
    })
  );

  // 4. Delete candidate_voices subcollection docs BEFORE parent show_profiles docs
  const profilesPath = `users/${userId}/show_profiles`;
  let profilesSnap;
  try {
    profilesSnap = await getDocs(
      query(
        collection(db, 'users', userId, 'show_profiles'),
        where('ownerId', '==', userId)
      )
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, profilesPath);
  }

  for (const profileDoc of profilesSnap.docs) {
    const candPath = `${profilesPath}/${profileDoc.id}/candidate_voices`;
    let candSnap;
    try {
      candSnap = await getDocs(
        query(
          collection(
            db,
            'users',
            userId,
            'show_profiles',
            profileDoc.id,
            'candidate_voices'
          ),
          where('ownerId', '==', userId)
        )
      );
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, candPath);
    }

    await Promise.all(
      candSnap.docs.map(async (candDoc) => {
        try {
          await deleteDoc(candDoc.ref);
          deletedCandidateVoices++;
        } catch (error) {
          handleFirestoreError(
            error,
            OperationType.DELETE,
            `${candPath}/${candDoc.id}`
          );
        }
      })
    );

    try {
      await deleteDoc(profileDoc.ref);
      deletedShowProfiles++;
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `${profilesPath}/${profileDoc.id}`
      );
    }
  }

  return {
    deletedJobs,
    deletedSignatures,
    deletedFeeds,
    deletedShowProfiles,
    deletedCandidateVoices,
  };
}
