import type { Express } from 'express';
import { lookupShowArtworkUrlFromItunes } from './artwork.ts';
import {
  getOrCreateDriveOutputFolder,
  sanitizeDriveEntryName,
  tryGrantDriveAnyoneReadPermission,
  updateDriveFileMediaBuffer,
  uploadBufferToGoogleDrive,
} from './drive.ts';
import { getFirebaseProjectMeta } from './firestore.ts';
import type { PendingJobContext, RssXmlEpisodeInput } from './types.ts';
import { formatItunesDuration } from './utils.ts';

export function escapeXml(value: string): string {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function inferAudioMimeType(fileName: string, rawMime?: string): string {
  const lowerName = (fileName || '').toLowerCase();
  const lowerMime = (rawMime || '').toLowerCase();
  if (lowerName.endsWith('.mp3') || lowerMime.includes('mpeg')) {
    return 'audio/mpeg';
  }
  if (
    lowerName.endsWith('.m4a') ||
    lowerMime.includes('mp4') ||
    lowerMime.includes('m4a')
  ) {
    return 'audio/mp4';
  }
  if (lowerName.endsWith('.wav') || lowerMime.includes('wav')) {
    return 'audio/wav';
  }
  if (lowerName.endsWith('.ogg') || lowerMime.includes('ogg')) {
    return 'audio/ogg';
  }
  if (lowerName.endsWith('.aac') || lowerMime.includes('aac')) {
    return 'audio/aac';
  }
  if (lowerName.endsWith('.flac') || lowerMime.includes('flac')) {
    return 'audio/flac';
  }
  if (lowerMime.startsWith('audio/')) return lowerMime;
  return 'audio/mpeg';
}

export function inferCleanEpisodeTitleFromDriveName(fileName: string): string {
  const withoutExt = String(fileName || 'Podcast Episode')
    .replace(/\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i, '')
    .replace(/_clean$/i, '')
    .trim();
  return withoutExt || 'Podcast Episode';
}

export function buildPodcastRssXmlContent(params: {
  feedTitle: string;
  feedAuthor: string;
  feedDescription: string;
  feedCategory: string;
  feedLanguage: string;
  folderId: string;
  artworkUrl?: string;
  episodes: RssXmlEpisodeInput[];
}): string {
  const {
    feedTitle,
    feedAuthor,
    feedDescription,
    feedCategory,
    feedLanguage,
    folderId,
    artworkUrl,
    episodes,
  } = params;

  const buildDateUtc = new Date().toUTCString();
  const channelLink = folderId
    ? `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`
    : 'https://drive.google.com/';

  const itemBlocks = episodes
    .map((ep, index) => {
      const directAudioUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
        ep.fileId
      )}&export=download&confirm=t`;
      const webViewUrl = `https://drive.google.com/file/d/${encodeURIComponent(
        ep.fileId
      )}/view`;
      const parsedDate = new Date(ep.modifiedTime);
      const orderedMs =
        (Number.isNaN(parsedDate.getTime())
          ? Date.now()
          : parsedDate.getTime()) -
        index * 1000;
      const pubDate = new Date(orderedMs).toUTCString();
      const enclosureLength = ep.sizeBytes > 0 ? ep.sizeBytes : 1048576;
      const durationLine =
        typeof ep.durationSec === 'number' && ep.durationSec > 0
          ? `\n      <itunes:duration>${formatItunesDuration(
              ep.durationSec
            )}</itunes:duration>`
          : '';

      return `    <item>
      <title>${escapeXml(ep.title)}</title>
      <link>${escapeXml(webViewUrl)}</link>
      <guid isPermaLink="false">${escapeXml(`podcut-drive-${ep.fileId}`)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <description>${escapeXml(ep.description)}</description>
      <itunes:title>${escapeXml(ep.title)}</itunes:title>
      <itunes:author>${escapeXml(feedAuthor)}</itunes:author>
      <itunes:summary>${escapeXml(ep.description)}</itunes:summary>${durationLine}
      <enclosure url="${escapeXml(directAudioUrl)}" length="${enclosureLength}" type="${escapeXml(
        ep.mimeType
      )}" />
    </item>`;
    })
    .join('\n');

  const artworkXml = artworkUrl
    ? `    <image>
      <url>${escapeXml(artworkUrl)}</url>
      <title>${escapeXml(feedTitle)}</title>
      <link>${escapeXml(channelLink)}</link>
    </image>
    <itunes:image href="${escapeXml(artworkUrl)}" />\n`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${escapeXml(feedTitle)}</title>
    <link>${escapeXml(channelLink)}</link>
    <description>${escapeXml(feedDescription)}</description>
    <language>${escapeXml(feedLanguage)}</language>
    <lastBuildDate>${escapeXml(buildDateUtc)}</lastBuildDate>
    <generator>PodCut Studio Drive-to-RSS Exporter</generator>
    <itunes:author>${escapeXml(feedAuthor)}</itunes:author>
    <itunes:summary>${escapeXml(feedDescription)}</itunes:summary>
    <itunes:explicit>false</itunes:explicit>
    <itunes:category text="${escapeXml(feedCategory)}" />
${artworkXml}${itemBlocks}
  </channel>
</rss>
`;
}

/**
 * Automatically rebuilds and PATCHes any saved Custom RSS Feed XML in Google Drive + Firestore
 * whenever a clean episode finishes Stage 4 upload into its matching Drive show folder.
 */
export async function autoUpdateSavedRssFeedsAfterCut(
  ctx: PendingJobContext,
  cleanDurationSec: number,
  cleanAudioDriveId: string
): Promise<number> {
  if (!ctx.job.ownerId || !ctx.firebaseIdToken || !ctx.accessToken) return 0;

  const { projectId, databaseId } = getFirebaseProjectMeta();
  const listUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${ctx.job.ownerId}/rss_feeds?pageSize=100`;
  const listRes = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${ctx.firebaseIdToken}` },
  });
  if (!listRes.ok) return 0;

  const listData = (await listRes.json()) as {
    documents?: Array<{
      name: string;
      fields?: Record<string, Record<string, unknown>>;
    }>;
  };
  const docs = Array.isArray(listData.documents) ? listData.documents : [];
  if (docs.length === 0) return 0;

  const targetFolderId = ctx.driveHierarchy.showFolderId;
  const targetShowNameLower = ctx.driveHierarchy.showName.trim().toLowerCase();
  const matchingDocs = docs.filter((docItem) => {
    const f = docItem.fields;
    if (!f) return false;
    const folderIdVal = String(f.folderId?.stringValue || '').trim();
    const folderNameVal = String(f.folderName?.stringValue || '')
      .trim()
      .toLowerCase();
    const selMode = String(f.selectionMode?.stringValue || 'folder');
    if (targetFolderId && folderIdVal === targetFolderId) return true;
    if (
      selMode === 'folder' &&
      targetShowNameLower &&
      folderNameVal === targetShowNameLower
    ) {
      return true;
    }
    return false;
  });

  if (matchingDocs.length === 0) return 0;

  await tryGrantDriveAnyoneReadPermission(ctx.accessToken, cleanAudioDriveId);

  let updatedFeeds = 0;
  const audioExts = /\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i;

  for (const docItem of matchingDocs) {
    const f = docItem.fields || {};
    const feedId = String(f.feedId?.stringValue || '').trim();
    if (!feedId) continue;

    const folderId = String(f.folderId?.stringValue || targetFolderId || '');
    const folderName = String(
      f.folderName?.stringValue || ctx.driveHierarchy.showName
    );
    const selectionMode = String(f.selectionMode?.stringValue || 'folder');
    const feedTitle = String(f.title?.stringValue || folderName);
    const feedDescription = String(f.description?.stringValue || '');
    const feedAuthor = String(
      f.author?.stringValue || 'PodCut Studio Drive Feed'
    );
    const feedCategory = String(f.category?.stringValue || 'Technology');
    const feedLanguage = String(f.language?.stringValue || 'en-us');
    let artworkUrl = String(f.artworkUrl?.stringValue || '').trim();
    const rssFileName = String(
      f.rssFileName?.stringValue || 'custom_podcast_rss_feed.xml'
    );
    let existingDriveFileId = String(f.driveFileId?.stringValue || '');
    let existingDriveFileLink = String(f.driveFileLink?.stringValue || '');
    let existingDirectUrl = String(f.driveDirectDownloadUrl?.stringValue || '');

    let resolvedEpisodes: RssXmlEpisodeInput[] = [];

    if (selectionMode === 'folder' && folderId) {
      const q = encodeURIComponent(
        `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
      );
      const driveListRes = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=200&fields=files(id,name,mimeType,size,modifiedTime,description)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
        { headers: { Authorization: `Bearer ${ctx.accessToken}` } }
      );
      if (!driveListRes.ok) continue;
      const driveListJson = (await driveListRes.json()) as {
        files?: Array<{
          id: string;
          name: string;
          mimeType?: string;
          size?: string | number;
          modifiedTime?: string;
          description?: string;
        }>;
      };
      const rawFiles = Array.isArray(driveListJson.files)
        ? driveListJson.files
        : [];
      resolvedEpisodes = rawFiles
        .filter((rf) => {
          const mime = String(rf.mimeType || '').toLowerCase();
          const name = String(rf.name || '');
          return (
            (mime.startsWith('audio/') ||
              audioExts.test(name) ||
              mime.includes('mpeg') ||
              mime.includes('ogg') ||
              mime.includes('wav')) &&
            !/_original\.mp3$/i.test(name)
          );
        })
        .map((rf) => {
          const name = String(rf.name || 'Episode.mp3');
          return {
            fileId: String(rf.id),
            fileName: name,
            title: inferCleanEpisodeTitleFromDriveName(name),
            mimeType: inferAudioMimeType(name, rf.mimeType),
            sizeBytes: Math.max(0, Number(rf.size) || 0),
            modifiedTime: rf.modifiedTime || new Date().toISOString(),
            description:
              String(rf.description || '').trim() ||
              `${inferCleanEpisodeTitleFromDriveName(name)} from ${folderName}`,
            ...(rf.id === cleanAudioDriveId && cleanDurationSec > 0
              ? { durationSec: cleanDurationSec }
              : {}),
          };
        })
        .sort(
          (a, b) =>
            new Date(b.modifiedTime).getTime() -
            new Date(a.modifiedTime).getTime()
        );

      if (!artworkUrl) {
        const imageExts = /\.(jpg|jpeg|png|webp)$/i;
        const coverImage =
          rawFiles.find(
            (rf) =>
              imageExts.test(rf.name || '') &&
              /(cover|artwork|folder|logo|thumb)/i.test(rf.name || '')
          ) || rawFiles.find((rf) => imageExts.test(rf.name || ''));
        if (ctx.artworkUrl || ctx.job.artworkUrl) {
          artworkUrl = String(ctx.artworkUrl || ctx.job.artworkUrl || '').trim();
        } else if (coverImage?.id) {
          await tryGrantDriveAnyoneReadPermission(
            ctx.accessToken,
            coverImage.id
          );
          artworkUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
            coverImage.id
          )}&export=view`;
        } else {
          const itunesFallback = await lookupShowArtworkUrlFromItunes(
            feedTitle || folderName
          );
          if (itunesFallback) {
            artworkUrl = itunesFallback;
          }
        }
      }
    } else {
      continue;
    }

    if (resolvedEpisodes.length === 0) continue;

    const xmlContent = buildPodcastRssXmlContent({
      feedTitle,
      feedAuthor,
      feedDescription:
        feedDescription ||
        `Custom podcast RSS feed for "${folderName}" (${
          resolvedEpisodes.length
        } episode${resolvedEpisodes.length === 1 ? '' : 's'}).`,
      feedCategory,
      feedLanguage,
      folderId,
      artworkUrl,
      episodes: resolvedEpisodes.slice(0, 200),
    });
    const xmlBuffer = Buffer.from(xmlContent, 'utf-8');

    let uploadedXml: { id: string; name: string; webViewLink: string } | null =
      null;
    if (existingDriveFileId) {
      uploadedXml = await updateDriveFileMediaBuffer(
        ctx.accessToken,
        existingDriveFileId,
        rssFileName,
        'application/xml',
        xmlBuffer
      );
    }
    if (!uploadedXml) {
      const safeRootName = sanitizeDriveEntryName(
        ctx.outputFolderName,
        'PodCut Studio Library'
      );
      const rootFolderId = await getOrCreateDriveOutputFolder(
        ctx.accessToken,
        'root',
        safeRootName
      );
      const rssParentId = await getOrCreateDriveOutputFolder(
        ctx.accessToken,
        rootFolderId,
        'RSS Feeds'
      );
      uploadedXml = await uploadBufferToGoogleDrive(
        ctx.accessToken,
        rssParentId,
        rssFileName,
        'application/xml',
        xmlBuffer
      );
      await tryGrantDriveAnyoneReadPermission(ctx.accessToken, uploadedXml.id);
    }

    existingDriveFileId = uploadedXml.id;
    existingDriveFileLink = uploadedXml.webViewLink;
    existingDirectUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
      uploadedXml.id
    )}&export=download&confirm=t`;

    const nextFields: Record<string, unknown> = {
      feedId: f.feedId || { stringValue: feedId },
      ownerId: f.ownerId || { stringValue: ctx.job.ownerId },
      title: { stringValue: feedTitle.slice(0, 200) },
      description: { stringValue: feedDescription.slice(0, 1000) },
      author: { stringValue: feedAuthor.slice(0, 200) },
      category: { stringValue: feedCategory.slice(0, 100) },
      language: {
        stringValue:
          feedLanguage.length >= 2 ? feedLanguage.slice(0, 16) : 'en-us',
      },
      folderId: { stringValue: folderId.slice(0, 256) },
      folderName: { stringValue: folderName.slice(0, 300) },
      selectionMode: { stringValue: 'folder' },
      episodeCount: {
        integerValue: String(
          Math.max(0, Math.min(500, resolvedEpisodes.length))
        ),
      },
      rssFileName: { stringValue: rssFileName.slice(0, 300) },
      driveFileId: { stringValue: existingDriveFileId.slice(0, 256) },
      driveFileLink: { stringValue: existingDriveFileLink.slice(0, 1024) },
      driveDirectDownloadUrl: {
        stringValue: existingDirectUrl.slice(0, 1024),
      },
    };
    if (f.createdAt) nextFields.createdAt = f.createdAt;
    if (artworkUrl) {
      nextFields.artworkUrl = { stringValue: artworkUrl.slice(0, 1024) };
    } else if (f.artworkUrl) {
      nextFields.artworkUrl = f.artworkUrl;
    }
    if (f.fileIds) nextFields.fileIds = f.fileIds;

    const commitRes = await fetch(
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents:commit`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.firebaseIdToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          writes: [
            {
              update: {
                name: docItem.name,
                fields: nextFields,
              },
              updateTransforms: [
                { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
              ],
            },
          ],
        }),
      }
    );

    if (commitRes.ok) {
      updatedFeeds++;
    }
  }

  return updatedFeeds;
}

export function registerRssRoutes(app: Express): void {
  app.post('/api/rss/export', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Google Drive authorization token required to export a Drive folder or files to RSS.',
        });
      }

      const {
        folderId = '',
        folderName = 'Google Drive Podcasts',
        selectionMode = 'folder',
        episodes = [],
        sortOrder = 'newest',
        title = '',
        description = '',
        author = '',
        category = 'Technology',
        language = 'en-us',
        artworkUrl = '',
        makeFilesPublic = true,
        saveXmlToDrive = true,
        saveLocation = 'library-rss-folder',
        outputFolderName = 'PodCut Studio Library',
        existingDriveFileId = '',
      } = req.body as {
        folderId?: string;
        folderName?: string;
        selectionMode?: 'folder' | 'files';
        episodes?: Array<{
          fileId: string;
          name?: string;
          title?: string;
          mimeType?: string;
          sizeBytes?: number;
          modifiedTime?: string;
          description?: string;
          durationSec?: number;
        }>;
        sortOrder?: 'newest' | 'oldest' | 'name-asc' | 'name-desc';
        title?: string;
        description?: string;
        author?: string;
        category?: string;
        language?: string;
        artworkUrl?: string;
        makeFilesPublic?: boolean;
        saveXmlToDrive?: boolean;
        saveLocation?: 'source-folder' | 'library-rss-folder';
        outputFolderName?: string;
        existingDriveFileId?: string;
      };

      const driveHeaders = { Authorization: `Bearer ${accessToken}` };
      const audioExts = /\.(mp3|wav|m4a|ogg|aac|webm|flac)$/i;
      const imageExts = /\.(jpg|jpeg|png|webp)$/i;

      let resolvedFolderName =
        String(folderName || '').trim() || 'Drive Podcasts';
      let discoveredArtworkUrl = String(artworkUrl || '').trim();
      let resolvedEpisodes: RssXmlEpisodeInput[] = [];

      if (selectionMode === 'folder') {
        if (!folderId.trim()) {
          return res.status(400).json({
            error: 'Please select a Google Drive folder before exporting to RSS.',
          });
        }

        try {
          const folderMetaRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              folderId
            )}?fields=id,name&supportsAllDrives=true`,
            { headers: driveHeaders }
          );
          if (folderMetaRes.ok) {
            const folderMeta = (await folderMetaRes.json()) as { name?: string };
            if (folderMeta.name) {
              resolvedFolderName = folderMeta.name;
            }
          }
        } catch {
          // non-fatal
        }

        const q = encodeURIComponent(
          `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
        );
        const listRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=200&fields=files(id,name,mimeType,size,modifiedTime,description)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );

        if (listRes.status === 401 || listRes.status === 403) {
          return res.status(listRes.status).json({
            error:
              'Your Google Drive session lacks permission to read this folder. Please sign in again.',
          });
        }

        if (!listRes.ok) {
          const errText = await listRes.text();
          return res.status(500).json({
            error: `Failed to scan Google Drive folder (${listRes.status}): ${errText.slice(
              0,
              200
            )}`,
          });
        }

        const listData = (await listRes.json()) as {
          files?: Array<{
            id: string;
            name: string;
            mimeType?: string;
            size?: string | number;
            modifiedTime?: string;
            description?: string;
          }>;
        };
        const rawFiles = Array.isArray(listData.files) ? listData.files : [];

        if (!discoveredArtworkUrl) {
          const coverImage =
            rawFiles.find(
              (f) =>
                imageExts.test(f.name || '') &&
                /(cover|artwork|folder|logo|thumb)/i.test(f.name || '')
            ) || rawFiles.find((f) => imageExts.test(f.name || ''));
          if (coverImage?.id) {
            if (makeFilesPublic) {
              await tryGrantDriveAnyoneReadPermission(
                accessToken,
                coverImage.id
              );
            }
            discoveredArtworkUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
              coverImage.id
            )}&export=view`;
          }
        }

        const overrideMap = new Map<
          string,
          { title?: string; description?: string; orderIndex: number }
        >();
        episodes.forEach((ep, idx) => {
          if (ep.fileId) {
            overrideMap.set(ep.fileId, {
              title: ep.title,
              description: ep.description,
              orderIndex: idx,
            });
          }
        });

        resolvedEpisodes = rawFiles
          .filter((f) => {
            const mime = String(f.mimeType || '').toLowerCase();
            const name = String(f.name || '');
            return (
              mime.startsWith('audio/') ||
              audioExts.test(name) ||
              mime.includes('mpeg') ||
              mime.includes('ogg') ||
              mime.includes('wav')
            );
          })
          .map((f) => {
            const override = overrideMap.get(f.id);
            const fileName = String(f.name || 'Episode.mp3');
            return {
              fileId: String(f.id),
              fileName,
              title:
                override?.title?.trim() ||
                inferCleanEpisodeTitleFromDriveName(fileName),
              mimeType: inferAudioMimeType(fileName, f.mimeType),
              sizeBytes: Math.max(0, Number(f.size) || 0),
              modifiedTime: f.modifiedTime || new Date().toISOString(),
              description:
                override?.description?.trim() ||
                String(f.description || '').trim() ||
                `${inferCleanEpisodeTitleFromDriveName(
                  fileName
                )} from ${resolvedFolderName}`,
            };
          });

        if (sortOrder === 'newest') {
          resolvedEpisodes.sort(
            (a, b) =>
              new Date(b.modifiedTime).getTime() -
              new Date(a.modifiedTime).getTime()
          );
        } else if (sortOrder === 'oldest') {
          resolvedEpisodes.sort(
            (a, b) =>
              new Date(a.modifiedTime).getTime() -
              new Date(b.modifiedTime).getTime()
          );
        } else if (sortOrder === 'name-asc') {
          resolvedEpisodes.sort((a, b) => a.title.localeCompare(b.title));
        } else if (sortOrder === 'name-desc') {
          resolvedEpisodes.sort((a, b) => b.title.localeCompare(a.title));
        }
      } else {
        const picked = Array.isArray(episodes)
          ? episodes.filter((e) => e && e.fileId)
          : [];
        if (picked.length === 0) {
          return res.status(400).json({
            error:
              'Please select at least one audio file to generate your custom RSS feed.',
          });
        }

        const limitedPicked = picked.slice(0, 200);
        for (const ep of limitedPicked) {
          let fileName = String(ep.name || '').trim();
          let rawMime = ep.mimeType;
          let sizeBytes = Math.max(0, Number(ep.sizeBytes) || 0);
          let modifiedTime = ep.modifiedTime;
          let driveDesc = ep.description;

          if (!fileName || !sizeBytes || !modifiedTime) {
            try {
              const metaRes = await fetch(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                  ep.fileId
                )}?fields=id,name,mimeType,size,modifiedTime,description&supportsAllDrives=true`,
                { headers: driveHeaders }
              );
              if (metaRes.ok) {
                const meta = (await metaRes.json()) as {
                  name?: string;
                  mimeType?: string;
                  size?: string | number;
                  modifiedTime?: string;
                  description?: string;
                };
                if (!fileName && meta.name) fileName = meta.name;
                if (!rawMime && meta.mimeType) rawMime = meta.mimeType;
                if (!sizeBytes && meta.size) sizeBytes = Number(meta.size) || 0;
                if (!modifiedTime && meta.modifiedTime) {
                  modifiedTime = meta.modifiedTime;
                }
                if (!driveDesc && meta.description) driveDesc = meta.description;
              }
            } catch {
              // keep fallback
            }
          }

          const finalFileName =
            fileName || `episode_${ep.fileId.slice(0, 8)}.mp3`;
          resolvedEpisodes.push({
            fileId: String(ep.fileId),
            fileName: finalFileName,
            title:
              String(ep.title || '').trim() ||
              inferCleanEpisodeTitleFromDriveName(finalFileName),
            mimeType: inferAudioMimeType(finalFileName, rawMime),
            sizeBytes,
            modifiedTime: modifiedTime || new Date().toISOString(),
            description:
              String(driveDesc || '').trim() ||
              `${inferCleanEpisodeTitleFromDriveName(
                finalFileName
              )} from ${resolvedFolderName}`,
            ...(typeof ep.durationSec === 'number' && ep.durationSec > 0
              ? { durationSec: ep.durationSec }
              : {}),
          });
        }
      }

      if (resolvedEpisodes.length === 0) {
        return res.status(400).json({
          error: `No supported audio files (.mp3, .wav, .m4a, .ogg, .aac) were found in "${resolvedFolderName}".`,
        });
      }

      resolvedEpisodes = resolvedEpisodes.slice(0, 200);

      const shareWarnings: Array<{
        fileId: string;
        fileName: string;
        reason: string;
      }> = [];
      let publicEpisodeCount = 0;

      if (makeFilesPublic) {
        for (const ep of resolvedEpisodes) {
          const permResult = await tryGrantDriveAnyoneReadPermission(
            accessToken,
            ep.fileId
          );
          if (permResult.ok) {
            publicEpisodeCount += 1;
          } else {
            shareWarnings.push({
              fileId: ep.fileId,
              fileName: ep.fileName,
              reason:
                permResult.error ||
                'Pre-existing Drive file requires manual "Anyone with the link" sharing in Google Drive.',
            });
          }
        }
      }

      const feedTitle = String(title || '').trim() || resolvedFolderName;
      if (!discoveredArtworkUrl) {
        const itunesArt = await lookupShowArtworkUrlFromItunes(
          feedTitle || resolvedFolderName
        );
        if (itunesArt) {
          discoveredArtworkUrl = itunesArt;
        }
      }
      const feedAuthor =
        String(author || '').trim() || 'PodCut Studio Drive Feed';
      const feedDescription =
        String(description || '').trim() ||
        `Custom podcast RSS feed generated from Google Drive folder "${resolvedFolderName}" (${
          resolvedEpisodes.length
        } episode${resolvedEpisodes.length === 1 ? '' : 's'}).`;
      const feedCategory = String(category || '').trim() || 'Technology';
      const feedLanguage = String(language || '').trim() || 'en-us';
      const safeSlug = sanitizeDriveEntryName(feedTitle, 'custom_podcast_feed')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      const rssFileName = `${safeSlug || 'custom_podcast'}_rss_feed.xml`;

      const xmlContent = buildPodcastRssXmlContent({
        feedTitle,
        feedAuthor,
        feedDescription,
        feedCategory,
        feedLanguage,
        folderId,
        artworkUrl: discoveredArtworkUrl,
        episodes: resolvedEpisodes,
      });

      let driveFileId = '';
      let driveFileLink = '';
      let driveDirectDownloadUrl = '';
      let xmlPublicAccessGranted = false;
      let savedFolderLabel = '';

      if (saveXmlToDrive) {
        const xmlBuffer = Buffer.from(xmlContent, 'utf-8');
        let uploadedXml: { id: string; name: string; webViewLink: string } | null =
          null;

        if (existingDriveFileId) {
          uploadedXml = await updateDriveFileMediaBuffer(
            accessToken,
            existingDriveFileId,
            rssFileName,
            'application/xml',
            xmlBuffer
          );
          if (uploadedXml) {
            savedFolderLabel = 'Updated existing Drive RSS XML file in-place';
          }
        }

        if (!uploadedXml) {
          if (saveLocation === 'source-folder' && folderId) {
            try {
              uploadedXml = await uploadBufferToGoogleDrive(
                accessToken,
                folderId,
                rssFileName,
                'application/xml',
                xmlBuffer
              );
              savedFolderLabel = `/${resolvedFolderName}`;
            } catch {
              uploadedXml = null;
            }
          }

          if (!uploadedXml) {
            const safeRootName = sanitizeDriveEntryName(
              outputFolderName,
              'PodCut Studio Library'
            );
            const rootFolderId = await getOrCreateDriveOutputFolder(
              accessToken,
              'root',
              safeRootName
            );
            const targetParentId = await getOrCreateDriveOutputFolder(
              accessToken,
              rootFolderId,
              'RSS Feeds'
            );
            uploadedXml = await uploadBufferToGoogleDrive(
              accessToken,
              targetParentId,
              rssFileName,
              'application/xml',
              xmlBuffer
            );
            savedFolderLabel = `/${safeRootName}/RSS Feeds`;
          }
        }

        driveFileId = uploadedXml.id;
        driveFileLink = uploadedXml.webViewLink;
        driveDirectDownloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
          uploadedXml.id
        )}&export=download&confirm=t`;

        if (makeFilesPublic) {
          const xmlPerm = await tryGrantDriveAnyoneReadPermission(
            accessToken,
            uploadedXml.id
          );
          xmlPublicAccessGranted = xmlPerm.ok;
        }
      }

      return res.json({
        success: true,
        feedTitle,
        folderId: folderId || '',
        folderName: resolvedFolderName,
        selectionMode,
        rssFileName,
        episodeCount: resolvedEpisodes.length,
        episodes: resolvedEpisodes,
        artworkUrl: discoveredArtworkUrl,
        xmlContent,
        driveFileId,
        driveFileLink,
        driveDirectDownloadUrl,
        savedFolderLabel,
        xmlPublicAccessGranted,
        publicEpisodeCount,
        shareWarnings,
      });
    } catch (error: unknown) {
      console.error('RSS export error:', error);
      const message =
        error instanceof Error
          ? error.message
          : 'Failed to export Google Drive folder to RSS.';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/rss/export-opml', async (req, res) => {
    try {
      const {
        title = 'PodCut Studio Custom Podcast Feeds',
        ownerName = '',
        feeds = [],
        saveToDrive = false,
        makePublic = true,
        outputFolderName = 'PodCut Studio Library',
        fileName = '',
      } = req.body as {
        title?: string;
        ownerName?: string;
        feeds?: Array<{
          title: string;
          description?: string;
          xmlUrl: string;
          htmlUrl?: string;
          category?: string;
        }>;
        saveToDrive?: boolean;
        makePublic?: boolean;
        outputFolderName?: string;
        fileName?: string;
      };

      const validFeeds = Array.isArray(feeds)
        ? feeds.filter(
            (f) =>
              f &&
              typeof f.xmlUrl === 'string' &&
              f.xmlUrl.trim().length > 0 &&
              typeof f.title === 'string' &&
              f.title.trim().length > 0
          )
        : [];

      if (validFeeds.length === 0) {
        return res.status(400).json({
          error:
            'Please include at least one RSS feed with a published XML URL to export OPML.',
        });
      }

      const nowUtc = new Date().toUTCString();
      const docTitle =
        String(title || '').trim() || 'PodCut Studio Custom Podcast Feeds';
      const ownerLine = String(ownerName || '').trim()
        ? `    <ownerName>${escapeXml(String(ownerName).trim())}</ownerName>\n`
        : '';

      const normalizeDriveXmlUrl = (raw: string): string => {
        const trimmed = raw.trim();
        const ucMatch = trimmed.match(
          /^https?:\/\/drive\.google\.com\/uc\?(?:.*&)?id=([a-zA-Z0-9_-]+)/i
        );
        if (ucMatch?.[1]) {
          return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
            ucMatch[1]
          )}&export=download&confirm=t`;
        }
        return trimmed;
      };

      const outlineLines = validFeeds
        .slice(0, 500)
        .map((f) => {
          const resolvedXmlUrl = normalizeDriveXmlUrl(f.xmlUrl);
          const attrs: string[] = [
            'type="rss"',
            `text="${escapeXml(f.title.trim())}"`,
            `title="${escapeXml(f.title.trim())}"`,
            `xmlUrl="${escapeXml(resolvedXmlUrl)}"`,
          ];
          if (f.description?.trim()) {
            attrs.push(`description="${escapeXml(f.description.trim())}"`);
          }
          if (f.htmlUrl?.trim()) {
            attrs.push(`htmlUrl="${escapeXml(f.htmlUrl.trim())}"`);
          }
          if (f.category?.trim()) {
            attrs.push(`category="${escapeXml(f.category.trim())}"`);
          }
          return `    <outline ${attrs.join(' ')} />`;
        })
        .join('\n');

      const opmlContent = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>${escapeXml(docTitle)}</title>
    <dateCreated>${escapeXml(nowUtc)}</dateCreated>
    <dateModified>${escapeXml(nowUtc)}</dateModified>
${ownerLine}  </head>
  <body>
${outlineLines}
  </body>
</opml>
`;

      const safeSlug = sanitizeDriveEntryName(
        fileName || docTitle,
        'podcut_podcast_feeds'
      )
        .toLowerCase()
        .replace(/\.opml$/i, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      const opmlFileName = `${safeSlug || 'podcut_podcast_feeds'}.opml`;

      let driveFileId = '';
      let driveFileLink = '';
      let driveDirectDownloadUrl = '';
      let savedFolderLabel = '';

      if (saveToDrive) {
        const authHeader = req.headers.authorization || '';
        const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
        if (!accessToken) {
          return res.status(401).json({
            error:
              'Google Drive authorization token required to save OPML to Drive.',
          });
        }

        const safeRootName = sanitizeDriveEntryName(
          outputFolderName,
          'PodCut Studio Library'
        );
        const rootFolderId = await getOrCreateDriveOutputFolder(
          accessToken,
          'root',
          safeRootName
        );
        const rssFolderId = await getOrCreateDriveOutputFolder(
          accessToken,
          rootFolderId,
          'RSS Feeds'
        );

        const uploaded = await uploadBufferToGoogleDrive(
          accessToken,
          rssFolderId,
          opmlFileName,
          'text/x-opml',
          Buffer.from(opmlContent, 'utf-8')
        );

        driveFileId = uploaded.id;
        driveFileLink = uploaded.webViewLink;
        driveDirectDownloadUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
          uploaded.id
        )}&export=download&confirm=t`;
        savedFolderLabel = `/${safeRootName}/RSS Feeds`;

        if (makePublic) {
          await tryGrantDriveAnyoneReadPermission(accessToken, uploaded.id);
        }
      }

      return res.json({
        success: true,
        fileName: opmlFileName,
        feedCount: validFeeds.length,
        opmlContent,
        driveFileId,
        driveFileLink,
        driveDirectDownloadUrl,
        savedFolderLabel,
      });
    } catch (error: unknown) {
      console.error('OPML export error:', error);
      const message =
        error instanceof Error ? error.message : 'Failed to export OPML file.';
      return res.status(500).json({ error: message });
    }
  });
}
