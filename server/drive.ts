import type { DriveWorkspaceHierarchy } from './types.ts';

export function sanitizeDriveEntryName(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return cleaned || fallback;
}

interface DriveFolderCandidate {
  id: string;
  name: string;
  createdTime?: string;
  appProperties?: Record<string, string>;
}

export class DriveParentNotWritableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveParentNotWritableError';
  }
}

const folderOpLocks = new Map<string, Promise<unknown>>();

async function withFolderOpLock<T>(
  lockKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = folderOpLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current, () => current);
  folderOpLocks.set(lockKey, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (folderOpLocks.get(lockKey) === chained) {
      folderOpLocks.delete(lockKey);
    }
  }
}

export function normalizeDriveFolderMatchKey(name: string): string {
  return String(name || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function sortDriveFolderCandidates(
  candidates: DriveFolderCandidate[]
): DriveFolderCandidate[] {
  return [...candidates].sort((a, b) => {
    const aManaged = a.appProperties?.podcutManaged === '1' ? 1 : 0;
    const bManaged = b.appProperties?.podcutManaged === '1' ? 1 : 0;
    if (aManaged !== bManaged) return bManaged - aManaged;
    const aTime = a.createdTime ? Date.parse(a.createdTime) : Number.MAX_SAFE_INTEGER;
    const bTime = b.createdTime ? Date.parse(b.createdTime) : Number.MAX_SAFE_INTEGER;
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
      return aTime - bTime;
    }
    return a.id.localeCompare(b.id);
  });
}

async function findMatchingDriveFolders(
  accessToken: string,
  parentFolderId: string,
  subfolderName: string
): Promise<DriveFolderCandidate[]> {
  const safeParent = parentFolderId || 'root';
  const safeName = subfolderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const fields = encodeURIComponent(
    'files(id,name,createdTime,appProperties)'
  );

  // 1. Fast exact-name lookup ordered oldest-first
  const exactQ = encodeURIComponent(
    `'${safeParent}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${safeName}' and trashed = false`
  );
  const exactRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${exactQ}&orderBy=createdTime%20asc&pageSize=50&fields=${fields}&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (exactRes.ok) {
    const data = (await exactRes.json()) as {
      files?: DriveFolderCandidate[];
    };
    if (Array.isArray(data.files) && data.files.length > 0) {
      return sortDriveFolderCandidates(data.files);
    }
  }

  // 2. Case-insensitive / whitespace-normalized fallback inside parent so
  // slightly differing show capitalization never creates duplicate show folders
  const targetKey = normalizeDriveFolderMatchKey(subfolderName);
  if (!targetKey) return [];

  const listQ = encodeURIComponent(
    `'${safeParent}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );
  const listRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${listQ}&orderBy=createdTime%20asc&pageSize=200&fields=${fields}&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (listRes.ok) {
    const listData = (await listRes.json()) as {
      files?: DriveFolderCandidate[];
    };
    const normMatches = (listData.files || []).filter(
      (f) => normalizeDriveFolderMatchKey(f.name) === targetKey
    );
    if (normMatches.length > 0) {
      return sortDriveFolderCandidates(normMatches);
    }
  }

  return [];
}

async function createDriveFolderRaw(
  accessToken: string,
  parentFolderId: string,
  subfolderName: string
): Promise<{ ok: true; id: string } | { ok: false; status: number; errText: string }> {
  const createRes = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: subfolderName,
        mimeType: 'application/vnd.google-apps.folder',
        appProperties: { podcutManaged: '1' },
        ...(parentFolderId && parentFolderId !== 'root'
          ? { parents: [parentFolderId] }
          : {}),
      }),
    }
  );

  if (createRes.ok) {
    const created = (await createRes.json()) as { id: string };
    return { ok: true, id: created.id };
  }

  const errText = await createRes.text();
  return { ok: false, status: createRes.status, errText };
}

export async function getOrCreateDriveOutputFolder(
  accessToken: string,
  parentFolderId: string,
  subfolderName: string,
  options?: { allowRootFallback?: boolean }
): Promise<string> {
  const safeParent = parentFolderId || 'root';
  const cleanName = sanitizeDriveEntryName(subfolderName, 'PodCut Studio Library');
  const lockKey = `${safeParent}::${normalizeDriveFolderMatchKey(cleanName)}`;

  return withFolderOpLock(lockKey, async () => {
    const existing = await findMatchingDriveFolders(
      accessToken,
      safeParent,
      cleanName
    );
    if (existing.length > 0) {
      return existing[0].id;
    }

    const created = await createDriveFolderRaw(
      accessToken,
      safeParent,
      cleanName
    );
    if (created.ok) {
      return created.id;
    }

    if (created.errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
      throw new Error(
        'Your Google sign-in token only has Read-Only permission. Log out, click "Sign in with Google" again, and check ALL permission boxes on the Google screen.'
      );
    }

    if (
      safeParent !== 'root' &&
      (created.status === 403 || created.status === 404)
    ) {
      if (options?.allowRootFallback) {
        const rootExisting = await findMatchingDriveFolders(
          accessToken,
          'root',
          cleanName
        );
        if (rootExisting.length > 0) {
          return rootExisting[0].id;
        }
        const rootCreated = await createDriveFolderRaw(
          accessToken,
          'root',
          cleanName
        );
        if (rootCreated.ok) {
          return rootCreated.id;
        }
      }
      throw new DriveParentNotWritableError(
        `Drive folder "${cleanName}" cannot be created inside parent "${safeParent}" (${created.status}): ${created.errText}`
      );
    }

    throw new Error(
      `Unable to create output folder "${cleanName}" in Google Drive: ${created.errText}`
    );
  });
}

export async function uploadBufferToGoogleDrive(
  accessToken: string,
  parentFolderId: string,
  fileName: string,
  mimeType: string,
  fileBuffer: Buffer
): Promise<{ id: string; name: string; webViewLink: string }> {
  const boundary = `podcut_boundary_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2)}`;
  const metadataPart = JSON.stringify({
    name: fileName,
    parents: [parentFolderId],
  });

  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf-8'
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf-8');
  const multipartBody = Buffer.concat([preamble, fileBuffer, epilogue]);

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
        'Content-Length': String(multipartBody.length),
      },
      body: multipartBody,
    }
  );

  if (!uploadRes.ok) {
    const errText = await uploadRes.text();
    throw new Error(`Drive upload failed (${uploadRes.status}): ${errText}`);
  }

  const data = (await uploadRes.json()) as {
    id: string;
    name: string;
    webViewLink?: string;
  };
  return {
    id: data.id,
    name: data.name,
    webViewLink:
      data.webViewLink ||
      `https://drive.google.com/file/d/${encodeURIComponent(data.id)}/view`,
  };
}

/**
 * Upserts a file in a Google Drive folder by exact filename:
 * overwrites the newest existing copy in place via PATCH and trashes older duplicates
 * so re-runs never leave stale uncut files alongside newly rendered MP3s.
 */
export async function upsertBufferToGoogleDrive(
  accessToken: string,
  parentFolderId: string,
  fileName: string,
  mimeType: string,
  fileBuffer: Buffer
): Promise<{ id: string; name: string; webViewLink: string }> {
  try {
    const escapedName = fileName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = encodeURIComponent(
      `'${parentFolderId}' in parents and name = '${escapedName}' and trashed = false`
    );
    const listRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime%20desc&fields=files(id,name,webViewLink)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (listRes.ok) {
      const listData = (await listRes.json()) as {
        files?: Array<{ id: string; name: string; webViewLink?: string }>;
      };
      const matches = Array.isArray(listData.files) ? listData.files : [];
      if (matches.length > 0) {
        const primary = matches[0];
        const patched = await updateDriveFileMediaBuffer(
          accessToken,
          primary.id,
          fileName,
          mimeType,
          fileBuffer
        );
        if (patched) {
          for (let i = 1; i < matches.length; i++) {
            try {
              await fetch(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                  matches[i].id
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
            } catch {
              // ignore non-fatal duplicate trash warning
            }
          }
          return patched;
        }
      }
    }
  } catch (upsertLookupErr) {
    console.warn('Drive upsert lookup fallback to fresh upload:', upsertLookupErr);
  }

  return uploadBufferToGoogleDrive(
    accessToken,
    parentFolderId,
    fileName,
    mimeType,
    fileBuffer
  );
}

export async function updateDriveFileMediaBuffer(
  accessToken: string,
  fileId: string,
  fileName: string,
  mimeType: string,
  fileBuffer: Buffer
): Promise<{ id: string; name: string; webViewLink: string } | null> {
  const boundary = `podcut_patch_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2)}`;
  const metadataPart = JSON.stringify({ name: fileName });
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf-8'
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf-8');
  const multipartBody = Buffer.concat([preamble, fileBuffer, epilogue]);

  const patchRes = await fetch(
    `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
      fileId
    )}?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
        'Content-Length': String(multipartBody.length),
      },
      body: multipartBody,
    }
  );

  if (!patchRes.ok) {
    return null;
  }

  const data = (await patchRes.json()) as {
    id: string;
    name: string;
    webViewLink?: string;
  };
  return {
    id: data.id,
    name: data.name,
    webViewLink:
      data.webViewLink ||
      `https://drive.google.com/file/d/${encodeURIComponent(data.id)}/view`,
  };
}

export async function tryGrantDriveAnyoneReadPermission(
  accessToken: string,
  fileId: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const permRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        fileId
      )}/permissions?supportsAllDrives=true`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ role: 'reader', type: 'anyone' }),
      }
    );
    if (permRes.ok) return { ok: true };
    const errText = await permRes.text();
    return {
      ok: false,
      error: `HTTP ${permRes.status}: ${errText.slice(0, 180)}`,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Permission update failed',
    };
  }
}

/**
 * Ensures the nested Google Drive workspace hierarchy exists:
 *   /[Root_Library_Folder]
 *     ├── /Shows/[Show_Name]
 *     ├── /Transcripts/[Show_Name]
 *     └── /Ad Signatures/[Show_Name]
 */
export async function ensureNestedDriveWorkspaceHierarchy(
  accessToken: string,
  parentFolderId: string,
  rootFolderName: string,
  rawShowName: string
): Promise<DriveWorkspaceHierarchy> {
  const safeParent = parentFolderId || 'root';
  const safeRootName = sanitizeDriveEntryName(
    rootFolderName,
    'PodCut Studio Library'
  );
  const safeShowName = sanitizeDriveEntryName(rawShowName, 'General Podcasts');

  const resolved = await withFolderOpLock(
    `${safeParent}::${normalizeDriveFolderMatchKey(safeRootName)}`,
    async () => {
      const candidates = await findMatchingDriveFolders(
        accessToken,
        safeParent,
        safeRootName
      );

      for (const cand of candidates) {
        try {
          const [showsRootId, transcriptsRootId, adSignaturesRootId] =
            await Promise.all([
              getOrCreateDriveOutputFolder(accessToken, cand.id, 'Shows'),
              getOrCreateDriveOutputFolder(accessToken, cand.id, 'Transcripts'),
              getOrCreateDriveOutputFolder(
                accessToken,
                cand.id,
                'Ad Signatures'
              ),
            ]);
          const [
            showFolderId,
            transcriptShowFolderId,
            adSignaturesShowFolderId,
          ] = await Promise.all([
            getOrCreateDriveOutputFolder(accessToken, showsRootId, safeShowName),
            getOrCreateDriveOutputFolder(
              accessToken,
              transcriptsRootId,
              safeShowName
            ),
            getOrCreateDriveOutputFolder(
              accessToken,
              adSignaturesRootId,
              safeShowName
            ),
          ]);
          return {
            rootFolderId: cand.id,
            showFolderId,
            transcriptShowFolderId,
            adSignaturesShowFolderId,
          };
        } catch (err) {
          if (err instanceof DriveParentNotWritableError) {
            continue;
          }
          throw err;
        }
      }

      const createdRoot = await createDriveFolderRaw(
        accessToken,
        safeParent,
        safeRootName
      );
      if (!createdRoot.ok) {
        if (createdRoot.errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
          throw new Error(
            'Your Google sign-in token only has Read-Only permission. Log out, click "Sign in with Google" again, and check ALL permission boxes on the Google screen.'
          );
        }
        throw new Error(
          `Unable to create root library folder "${safeRootName}" in Google Drive: ${createdRoot.errText}`
        );
      }

      const [showsRootId, transcriptsRootId, adSignaturesRootId] =
        await Promise.all([
          getOrCreateDriveOutputFolder(accessToken, createdRoot.id, 'Shows'),
          getOrCreateDriveOutputFolder(
            accessToken,
            createdRoot.id,
            'Transcripts'
          ),
          getOrCreateDriveOutputFolder(
            accessToken,
            createdRoot.id,
            'Ad Signatures'
          ),
        ]);
      const [showFolderId, transcriptShowFolderId, adSignaturesShowFolderId] =
        await Promise.all([
          getOrCreateDriveOutputFolder(accessToken, showsRootId, safeShowName),
          getOrCreateDriveOutputFolder(
            accessToken,
            transcriptsRootId,
            safeShowName
          ),
          getOrCreateDriveOutputFolder(
            accessToken,
            adSignaturesRootId,
            safeShowName
          ),
        ]);
      return {
        rootFolderId: createdRoot.id,
        showFolderId,
        transcriptShowFolderId,
        adSignaturesShowFolderId,
      };
    }
  );

  const {
    rootFolderId,
    showFolderId,
    transcriptShowFolderId,
    adSignaturesShowFolderId,
  } = resolved;

  const toFolderLink = (id: string) =>
    `https://drive.google.com/drive/folders/${encodeURIComponent(id)}`;

  return {
    rootFolderId,
    rootFolderLink: toFolderLink(rootFolderId),
    showName: safeShowName,
    showFolderId,
    showFolderLink: toFolderLink(showFolderId),
    transcriptShowFolderId,
    transcriptShowFolderLink: toFolderLink(transcriptShowFolderId),
    adSignaturesShowFolderId,
    adSignaturesShowFolderLink: toFolderLink(adSignaturesShowFolderId),
  };
}
