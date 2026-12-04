import type { DriveWorkspaceHierarchy } from './types.ts';

export function sanitizeDriveEntryName(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return cleaned || fallback;
}

export async function getOrCreateDriveOutputFolder(
  accessToken: string,
  parentFolderId: string,
  subfolderName: string
): Promise<string> {
  const safeName = subfolderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = encodeURIComponent(
    `'${parentFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${safeName}' and trashed = false`
  );
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (searchRes.ok) {
    const data = (await searchRes.json()) as { files?: Array<{ id: string }> };
    if (data.files && data.files.length > 0) {
      return data.files[0].id;
    }
  }

  const createRes = await fetch(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: subfolderName,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentFolderId && parentFolderId !== 'root'
          ? { parents: [parentFolderId] }
          : {}),
      }),
    }
  );

  if (createRes.ok) {
    const created = (await createRes.json()) as { id: string };
    return created.id;
  }

  // Fallback to My Drive root if drive.file scope blocks creating inside an unowned parent folder
  if (parentFolderId && parentFolderId !== 'root') {
    const rootQuery = encodeURIComponent(
      `'root' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${safeName}' and trashed = false`
    );
    const rootSearchRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${rootQuery}&fields=files(id,name)`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (rootSearchRes.ok) {
      const rootData = (await rootSearchRes.json()) as {
        files?: Array<{ id: string }>;
      };
      if (rootData.files && rootData.files.length > 0) {
        return rootData.files[0].id;
      }
    }

    const rootCreateRes = await fetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: subfolderName,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });

    if (rootCreateRes.ok) {
      const rootCreated = (await rootCreateRes.json()) as { id: string };
      return rootCreated.id;
    }
  }

  const errText = await createRes.text();
  if (errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
    throw new Error(
      'Your Google sign-in token only has Read-Only permission. Log out, click "Sign in with Google" again, and check ALL permission boxes on the Google screen.'
    );
  }
  throw new Error(`Unable to create output folder in Google Drive: ${errText}`);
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
  const safeRootName = sanitizeDriveEntryName(
    rootFolderName,
    'PodCut Studio Library'
  );
  const safeShowName = sanitizeDriveEntryName(rawShowName, 'General Podcasts');

  const rootFolderId = await getOrCreateDriveOutputFolder(
    accessToken,
    parentFolderId || 'root',
    safeRootName
  );

  const [showsRootId, transcriptsRootId, adSignaturesRootId] =
    await Promise.all([
      getOrCreateDriveOutputFolder(accessToken, rootFolderId, 'Shows'),
      getOrCreateDriveOutputFolder(accessToken, rootFolderId, 'Transcripts'),
      getOrCreateDriveOutputFolder(accessToken, rootFolderId, 'Ad Signatures'),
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
