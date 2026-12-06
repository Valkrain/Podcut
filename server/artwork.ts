import fs from 'fs';
import {
  tryGrantDriveAnyoneReadPermission,
  upsertBufferToGoogleDrive,
} from './drive.ts';
import {
  assertSafePublicHttpUrl,
  execFileAsync,
  isUnresolvedOrGenericShowName,
} from './utils.ts';

const ITUNES_ARTWORK_CACHE_TTL_HIT_MS = 24 * 60 * 60 * 1000;
const ITUNES_ARTWORK_CACHE_TTL_MISS_MS = 30 * 60 * 1000;

const itunesArtworkCache = new Map<
  string,
  { url: string | null; cachedAtMs: number }
>();
const inFlightItunesLookups = new Map<string, Promise<string | null>>();

export function normalizeArtworkShowKey(showName: string): string {
  return String(showName || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function upgradeItunesArtworkSize(rawUrl?: string): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  const upgraded = trimmed.replace(
    /\/(\d{2,4})x\1bb(\.[a-z0-9]+)$/i,
    '/600x600bb$2'
  );
  try {
    return assertSafePublicHttpUrl(upgraded).toString();
  } catch {
    return null;
  }
}

function scoreItunesPodcastTitleMatch(query: string, candidateTitle: string): number {
  const qNorm = normalizeArtworkShowKey(query);
  const cNorm = normalizeArtworkShowKey(candidateTitle);
  if (!qNorm || !cNorm) return 0;
  if (qNorm === cNorm) return 100;
  if (cNorm.startsWith(qNorm) || qNorm.startsWith(cNorm)) return 88;
  if (cNorm.includes(qNorm) || qNorm.includes(cNorm)) return 76;

  const qWords = qNorm.split(' ').filter((w) => w.length >= 2);
  const cWords = new Set(cNorm.split(' ').filter((w) => w.length >= 2));
  if (qWords.length === 0 || cWords.size === 0) return 0;

  let overlap = 0;
  for (const w of qWords) {
    if (cWords.has(w)) overlap++;
  }
  const recall = overlap / qWords.length;
  const precision = overlap / cWords.size;
  return Math.round((recall * 0.7 + precision * 0.3) * 75);
}

/**
 * Looks up official podcast show cover artwork via the Apple Podcasts / iTunes
 * Search API (`entity=podcast`), caching hits for 24h in memory.
 */
export async function lookupShowArtworkUrlFromItunes(
  showName: string
): Promise<string | null> {
  const trimmed = String(showName || '').trim();
  if (!trimmed || isUnresolvedOrGenericShowName(trimmed)) {
    return null;
  }

  const cacheKey = normalizeArtworkShowKey(trimmed);
  if (!cacheKey) return null;

  const cached = itunesArtworkCache.get(cacheKey);
  if (cached) {
    const ttl = cached.url
      ? ITUNES_ARTWORK_CACHE_TTL_HIT_MS
      : ITUNES_ARTWORK_CACHE_TTL_MISS_MS;
    if (Date.now() - cached.cachedAtMs < ttl) {
      return cached.url;
    }
  }

  const existingPromise = inFlightItunesLookups.get(cacheKey);
  if (existingPromise) return existingPromise;

  const lookupPromise = (async (): Promise<string | null> => {
    try {
      const apiUrl = `https://itunes.apple.com/search?media=podcast&entity=podcast&term=${encodeURIComponent(
        trimmed
      )}&limit=8`;
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': 'PodCutStudio/1.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        itunesArtworkCache.set(cacheKey, {
          url: null,
          cachedAtMs: Date.now(),
        });
        return null;
      }

      const json = (await res.json()) as {
        results?: Array<{
          collectionName?: string;
          trackName?: string;
          artworkUrl600?: string;
          artworkUrl100?: string;
        }>;
      };
      const results = Array.isArray(json.results) ? json.results : [];
      let bestScore = -1;
      let bestUrl: string | null = null;

      for (const item of results) {
        const candidateUrl = upgradeItunesArtworkSize(
          item.artworkUrl600 || item.artworkUrl100
        );
        if (!candidateUrl) continue;
        const candidateTitle = String(
          item.collectionName || item.trackName || ''
        );
        const score = scoreItunesPodcastTitleMatch(trimmed, candidateTitle);
        if (score > bestScore) {
          bestScore = score;
          bestUrl = candidateUrl;
        }
      }

      // Require a solid title match so unrelated search hits don't pollute show artwork
      const finalUrl = bestScore >= 40 ? bestUrl : null;
      itunesArtworkCache.set(cacheKey, {
        url: finalUrl,
        cachedAtMs: Date.now(),
      });
      return finalUrl;
    } catch {
      itunesArtworkCache.set(cacheKey, {
        url: null,
        cachedAtMs: Date.now(),
      });
      return null;
    } finally {
      inFlightItunesLookups.delete(cacheKey);
    }
  })();

  inFlightItunesLookups.set(cacheKey, lookupPromise);
  return lookupPromise;
}

function isLikelyImageBuffer(buf: Buffer, contentType = ''): boolean {
  if (!buf || buf.length < 256) return false;
  const ct = contentType.toLowerCase();
  if (ct.startsWith('image/') && !ct.includes('svg')) return true;
  // JPEG SOI
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PNG signature
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return true;
  }
  // RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return true;
  }
  return false;
}

async function fetchPublicImageBuffer(
  rawUrl: string
): Promise<{ buffer: Buffer; validatedUrl: string } | null> {
  try {
    const safeUrl = assertSafePublicHttpUrl(rawUrl.trim());
    const res = await fetch(safeUrl.toString(), {
      headers: {
        'User-Agent': 'PodCutStudio/1.0',
        Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024 || !isLikelyImageBuffer(buf, ct)) {
      return null;
    }
    const finalUrl = assertSafePublicHttpUrl(
      res.url || safeUrl.toString()
    ).toString();
    return { buffer: buf, validatedUrl: finalUrl };
  } catch {
    return null;
  }
}

async function normalizeImageBufferToBaselineJpeg(
  rawImagePath: string,
  outJpgPath: string
): Promise<Buffer | null> {
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        rawImagePath,
        '-vf',
        "scale='min(1400,iw)':'min(1400,ih)':force_original_aspect_ratio=decrease",
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '3',
        outJpgPath,
      ],
      { timeout: 30000 }
    );
    if (fs.existsSync(outJpgPath)) {
      const buf = await fs.promises.readFile(outJpgPath);
      if (buf.length >= 256) return buf;
    }
  } catch {
    // non-fatal
  }
  return null;
}

async function extractEmbeddedAttachedPicFromAudio(
  sourceAudioPath: string,
  outRawPath: string
): Promise<boolean> {
  if (!sourceAudioPath || !fs.existsSync(sourceAudioPath)) return false;
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        sourceAudioPath,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-f',
        'image2',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '3',
        outRawPath,
      ],
      { timeout: 25000 }
    );
    if (fs.existsSync(outRawPath)) {
      const stat = await fs.promises.stat(outRawPath);
      return stat.size >= 256;
    }
  } catch {
    // Most episodes without embedded art exit non-zero on -map 0:v:0
  }
  return false;
}

interface DriveFolderImageEntry {
  id: string;
  name: string;
}

async function findExistingShowCoverInDrive(
  accessToken: string,
  showFolderId: string
): Promise<DriveFolderImageEntry | null> {
  if (!accessToken || !showFolderId) return null;
  try {
    const q = encodeURIComponent(
      `'${showFolderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`
    );
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      files?: Array<{ id: string; name: string; mimeType?: string }>;
    };
    const files = Array.isArray(data.files) ? data.files : [];
    const imageExts = /\.(jpg|jpeg|png|webp)$/i;
    const imageFiles = files.filter(
      (f) =>
        imageExts.test(f.name || '') ||
        String(f.mimeType || '')
          .toLowerCase()
          .startsWith('image/')
    );
    if (imageFiles.length === 0) return null;

    const exactCover =
      imageFiles.find((f) => /^cover\.(jpg|jpeg|png|webp)$/i.test(f.name)) ||
      imageFiles.find((f) =>
        /(cover|artwork|folder|logo|thumb)/i.test(f.name)
      ) ||
      imageFiles[0];
    return { id: exactCover.id, name: exactCover.name };
  } catch {
    return null;
  }
}

/**
 * Resolves cohesive per-show artwork once per show and caches `/Shows/[Show_Name]/cover.jpg`
 * on Google Drive so every episode of the show shares identical cover art & ID3 image bytes.
 *
 * Waterfall:
 * 1. Existing cover image in Drive `/Shows/[Show_Name]` (cover.jpg / cover.* / artwork.*)
 * 2. Official URL hint (RSS `<itunes:image>` / Apple Podcasts `artworkUrl600`)
 * 3. iTunes / Apple Podcasts Search API lookup by `showName`
 * 4. Embedded ID3 `attached_pic` stream inside the source audio file
 */
export async function resolveCohesiveShowArtwork(params: {
  showName: string;
  artworkUrlHint?: string;
  accessToken: string;
  showFolderId?: string;
  sourceAudioPath?: string;
  safePrefix: string;
  tmpFilesToClean: string[];
}): Promise<{
  artworkUrl?: string;
  coverJpgPath?: string;
  driveCoverFileId?: string;
}> {
  const {
    showName,
    artworkUrlHint,
    accessToken,
    showFolderId,
    sourceAudioPath,
    safePrefix,
    tmpFilesToClean,
  } = params;

  const cleanShow = String(showName || '').trim();
  const isGenericShow = isUnresolvedOrGenericShowName(cleanShow);
  const hintTrimmed = String(artworkUrlHint || '').trim();

  const coverJpgPath = `${safePrefix}_show_cover.jpg`;
  const tmpRawArtPath = `${safePrefix}_raw_art.img`;
  tmpFilesToClean.push(coverJpgPath, tmpRawArtPath);

  let publicArtworkUrl: string | undefined;
  let driveCoverFileId: string | undefined;
  let coverReadyOnDisk = false;

  // Resolve a clean public URL first if available (for fast UI/RSS display alongside Drive cache)
  if (hintTrimmed) {
    try {
      publicArtworkUrl = assertSafePublicHttpUrl(hintTrimmed).toString();
    } catch {
      publicArtworkUrl = undefined;
    }
  }

  // 1. Check Drive `/Shows/[Show_Name]` for existing cached `cover.jpg`
  if (accessToken && showFolderId) {
    const existingCover = await findExistingShowCoverInDrive(
      accessToken,
      showFolderId
    );
    if (existingCover?.id) {
      driveCoverFileId = existingCover.id;
      try {
        const dlRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            existingCover.id
          )}?alt=media&supportsAllDrives=true`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(15000),
          }
        );
        if (dlRes.ok) {
          const buf = Buffer.from(await dlRes.arrayBuffer());
          if (buf.length >= 256) {
            await fs.promises.writeFile(tmpRawArtPath, buf);
            const normalized = await normalizeImageBufferToBaselineJpeg(
              tmpRawArtPath,
              coverJpgPath
            );
            if (normalized) {
              coverReadyOnDisk = true;
            }
          }
        }
      } catch {
        // continue to fallback sources if Drive read hiccuped
      }

      if (!publicArtworkUrl && !isGenericShow) {
        const itunesUrl = await lookupShowArtworkUrlFromItunes(cleanShow);
        if (itunesUrl) {
          publicArtworkUrl = itunesUrl;
        }
      }
      if (!publicArtworkUrl && existingCover.id) {
        await tryGrantDriveAnyoneReadPermission(accessToken, existingCover.id);
        publicArtworkUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
          existingCover.id
        )}&export=view`;
      }

      if (coverReadyOnDisk) {
        return {
          ...(publicArtworkUrl ? { artworkUrl: publicArtworkUrl } : {}),
          coverJpgPath,
          ...(driveCoverFileId ? { driveCoverFileId } : {}),
        };
      }
    }
  }

  // 2. Fetch from artworkUrlHint (RSS <itunes:image> / Apple Podcasts)
  let resolvedCoverBuf: Buffer | null = null;
  if (publicArtworkUrl) {
    const downloaded = await fetchPublicImageBuffer(publicArtworkUrl);
    if (downloaded) {
      publicArtworkUrl = downloaded.validatedUrl;
      await fs.promises.writeFile(tmpRawArtPath, downloaded.buffer);
      resolvedCoverBuf = await normalizeImageBufferToBaselineJpeg(
        tmpRawArtPath,
        coverJpgPath
      );
      if (resolvedCoverBuf) coverReadyOnDisk = true;
    }
  }

  // 3. Lookup show via Apple Podcasts / iTunes directory if needed
  if (!coverReadyOnDisk && !isGenericShow) {
    const itunesUrl = await lookupShowArtworkUrlFromItunes(cleanShow);
    if (itunesUrl) {
      if (!publicArtworkUrl) publicArtworkUrl = itunesUrl;
      const downloaded = await fetchPublicImageBuffer(itunesUrl);
      if (downloaded) {
        publicArtworkUrl = downloaded.validatedUrl;
        await fs.promises.writeFile(tmpRawArtPath, downloaded.buffer);
        resolvedCoverBuf = await normalizeImageBufferToBaselineJpeg(
          tmpRawArtPath,
          coverJpgPath
        );
        if (resolvedCoverBuf) coverReadyOnDisk = true;
      }
    }
  }

  // 4. Fallback: extract embedded attached_pic from the source audio file
  if (!coverReadyOnDisk && sourceAudioPath) {
    const extracted = await extractEmbeddedAttachedPicFromAudio(
      sourceAudioPath,
      tmpRawArtPath
    );
    if (extracted) {
      resolvedCoverBuf = await normalizeImageBufferToBaselineJpeg(
        tmpRawArtPath,
        coverJpgPath
      );
      if (resolvedCoverBuf) coverReadyOnDisk = true;
    }
  }

  // Cache normalized `cover.jpg` once in Drive `/Shows/[Show_Name]/cover.jpg`
  if (
    coverReadyOnDisk &&
    resolvedCoverBuf &&
    accessToken &&
    showFolderId &&
    !isGenericShow
  ) {
    try {
      const uploadedCover = await upsertBufferToGoogleDrive(
        accessToken,
        showFolderId,
        'cover.jpg',
        'image/jpeg',
        resolvedCoverBuf
      );
      driveCoverFileId = uploadedCover.id;
      await tryGrantDriveAnyoneReadPermission(accessToken, uploadedCover.id);
      if (!publicArtworkUrl) {
        publicArtworkUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
          uploadedCover.id
        )}&export=view`;
      }
    } catch (uploadErr) {
      console.warn('Drive cover.jpg cache upload warning:', uploadErr);
    }
  }

  return {
    ...(publicArtworkUrl ? { artworkUrl: publicArtworkUrl } : {}),
    ...(coverReadyOnDisk ? { coverJpgPath } : {}),
    ...(driveCoverFileId ? { driveCoverFileId } : {}),
  };
}

/**
 * Runs a fast lossless (`-c:a copy`) ID3v2.3 mux pass AFTER duration verification
 * so cleaned MP3 files always embed the show's cohesive cover art and clean metadata
 * without ever risking FFmpeg audio-filter failures during cutting/crossfading.
 */
export async function embedCoverArtAndTagsIntoMp3(params: {
  mp3Path: string;
  coverJpgPath?: string;
  showName: string;
  episodeTitle: string;
  safePrefix: string;
  tmpFilesToClean: string[];
}): Promise<Buffer | null> {
  const { mp3Path, coverJpgPath, showName, episodeTitle, safePrefix, tmpFilesToClean } =
    params;
  if (!mp3Path || !fs.existsSync(mp3Path)) return null;

  const hasCover = Boolean(coverJpgPath && fs.existsSync(coverJpgPath));
  const taggedPath = `${safePrefix}_tagged_clean.mp3`;
  tmpFilesToClean.push(taggedPath);

  const cleanShow = String(showName || 'Podcast').trim() || 'Podcast';
  const cleanTitle = String(episodeTitle || 'Podcast Episode').trim() || 'Podcast Episode';

  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    mp3Path,
  ];
  if (hasCover && coverJpgPath) {
    args.push('-i', coverJpgPath, '-map', '0:a', '-map', '1:0', '-c:v', 'mjpeg');
    args.push(
      '-metadata:s:v',
      'title=Album cover',
      '-metadata:s:v',
      'comment=Cover (front)'
    );
  } else {
    args.push('-map', '0:a');
  }
  args.push(
    '-c:a',
    'copy',
    '-id3v2_version',
    '3',
    '-metadata',
    `artist=${cleanShow}`,
    '-metadata',
    `album_artist=${cleanShow}`,
    '-metadata',
    `album=${cleanShow}`,
    '-metadata',
    `title=${cleanTitle}`,
    taggedPath
  );

  try {
    await execFileAsync('ffmpeg', args, { timeout: 45000 });
    if (fs.existsSync(taggedPath)) {
      const stat = await fs.promises.stat(taggedPath);
      if (stat.size > 1024) {
        return await fs.promises.readFile(taggedPath);
      }
    }
  } catch (err) {
    console.warn('Non-fatal ID3 cover-art/tag mux warning:', err);
  }
  return null;
}
