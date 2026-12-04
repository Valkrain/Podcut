import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

export const execFileAsync = promisify(execFile);

const MEDIA_SIGN_SECRET =
  process.env.MEDIA_SIGN_SECRET || crypto.randomBytes(32).toString('hex');

export function signTempMediaToken(
  payload: string,
  ttlSec = 21600
): { exp: number; sig: string } {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = crypto
    .createHmac('sha256', MEDIA_SIGN_SECRET)
    .update(`${payload}:${exp}`)
    .digest('hex');
  return { exp, sig };
}

export function verifyTempMediaToken(
  payload: string,
  expRaw: unknown,
  sigRaw: unknown
): boolean {
  const exp = Number(expRaw);
  const sig = String(sigRaw || '');
  if (
    !Number.isFinite(exp) ||
    exp < Math.floor(Date.now() / 1000) ||
    !/^[a-f0-9]{64}$/i.test(sig)
  ) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', MEDIA_SIGN_SECRET)
    .update(`${payload}:${exp}`)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(
      Buffer.from(sig.toLowerCase(), 'hex'),
      Buffer.from(expected.toLowerCase(), 'hex')
    );
  } catch {
    return false;
  }
}

export function formatSec(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function formatItunesDuration(sec: number): string {
  const total = Math.max(1, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Single canonical RIFF/WAVE 'data' chunk parser shared across all server DSP & audio modules.
 */
export function findWavDataChunk(pcmWavBuf: Buffer): {
  dataOffset: number;
  dataBytes: number;
} {
  if (pcmWavBuf.length < 44) {
    return { dataOffset: 0, dataBytes: 0 };
  }
  if (pcmWavBuf.toString('ascii', 0, 4) === 'RIFF') {
    let pos = 12;
    const limit = Math.min(pcmWavBuf.length - 8, 8192);
    while (pos <= limit) {
      const chunkId = pcmWavBuf.toString('ascii', pos, pos + 4);
      const chunkSize = pcmWavBuf.readUInt32LE(pos + 4);
      if (chunkId === 'data') {
        const dataOffset = pos + 8;
        const avail = Math.max(0, pcmWavBuf.length - dataOffset);
        const dataBytes =
          chunkSize > 0 && chunkSize <= avail ? chunkSize : avail;
        return { dataOffset, dataBytes };
      }
      const nextPos = pos + 8 + chunkSize + (chunkSize & 1);
      if (nextPos <= pos) break;
      pos = nextPos;
    }
  }
  return {
    dataOffset: 44,
    dataBytes: Math.max(0, pcmWavBuf.length - 44),
  };
}

export async function cleanupTmpFilesList(files: string[]): Promise<void> {
  for (const f of files) {
    try {
      if (fs.existsSync(f)) {
        await fs.promises.unlink(f);
      }
    } catch {
      // ignore cleanup warning
    }
  }
}

/**
 * Validates outbound podcast/RSS URLs against non-HTTP schemes, loopback, private LAN,
 * and cloud metadata IP ranges.
 */
export function assertSafePublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please enter a valid http:// or https:// podcast URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS podcast URLs are supported.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isPrivateIpv4 =
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '0.0.0.0';
  const isPrivateIpv6 =
    host === '::1' ||
    host === '::' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal' ||
    isPrivateIpv4 ||
    isPrivateIpv6
  ) {
    throw new Error('Local or private network URLs are not permitted.');
  }
  return parsed;
}

export function parseContentDispositionFilename(
  headerVal?: string | null
): string | undefined {
  if (!headerVal) return undefined;
  const extMatch = headerVal.match(
    /filename\*\s*=\s*(?:UTF-8|iso-8859-1)?'[^']*'([^;\r\n]+)/i
  );
  let raw = extMatch?.[1];
  if (!raw) {
    const stdMatch =
      headerVal.match(/filename\s*=\s*"([^"]+)"/i) ||
      headerVal.match(/filename\s*=\s*([^;\r\n]+)/i);
    raw = stdMatch?.[1];
  }
  if (!raw) return undefined;
  raw = raw.trim().replace(/^["']|["']$/g, '');
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep raw filename if invalid percent-encoding
  }
  const base = path.basename(raw).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
  return base || undefined;
}

export function isUnresolvedOrGenericShowName(
  val?: string | null,
  extraGenericHosts: string[] = []
): boolean {
  const trimmed = (val || '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const genericExact = new Set([
    'unknown',
    'unknown artist',
    'unknown show',
    'unknown podcast',
    'various',
    'various artists',
    'general podcasts',
    'podcast',
    'podcasts',
    'apple podcasts',
    'google drive podcast',
    'audio',
    'rss',
    'feed',
    'none',
    'n/a',
    'na',
    'null',
    'untitled',
  ]);
  if (genericExact.has(lower)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (!/\s/.test(trimmed) && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(trimmed)) {
    return true;
  }
  const normHosts = extraGenericHosts
    .map((h) => h.replace(/^www\./i, '').trim().toLowerCase())
    .filter(Boolean);
  return normHosts.includes(lower.replace(/^www\./i, ''));
}

export function isUnresolvedOrGenericEpisodeTitle(
  val?: string | null,
  sourceUrl?: string
): boolean {
  const trimmed = (val || '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const genericTitles = new Set([
    'unknown',
    'untitled',
    'podcast episode',
    'podcast_episode',
    'episode',
    'audio',
    'media',
    'default',
    'master',
    'final',
    'track',
    'download',
    'stream',
  ]);
  if (genericTitles.has(lower)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (sourceUrl && trimmed === sourceUrl.trim()) return true;
  if (/^(?:default|audio|podcast|episode|media)\.(?:mp3|m4a|wav|ogg|aac)/i.test(trimmed)) {
    return true;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return true;
  }
  if (/^[0-9a-f]{16,}$/i.test(trimmed) || /^\d{5,}$/.test(trimmed)) {
    return true;
  }
  if (/(?:^|[_-])[0-9a-f]{16,}(?:[_-]|$)/i.test(trimmed) && !/\s/.test(trimmed)) {
    return true;
  }
  return false;
}

export async function extractEmbeddedAudioTagsWithFfprobe(
  filePath: string
): Promise<{ showName?: string; episodeTitle?: string }> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', filePath],
      { timeout: 15000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      format?: { tags?: Record<string, unknown> };
    };
    const rawTags = parsed.format?.tags;
    if (!rawTags || typeof rawTags !== 'object') return {};

    const tagsLower: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawTags)) {
      if (v !== undefined && v !== null) {
        const cleanVal = String(v).replace(/\s+/g, ' ').trim();
        if (cleanVal) tagsLower[k.toLowerCase()] = cleanVal;
      }
    }

    const showCandidates = [
      tagsLower['artist'],
      tagsLower['album_artist'],
      tagsLower['albumartist'],
      tagsLower['album'],
      tagsLower['podcast'],
      tagsLower['show'],
    ];
    const discoveredShow = showCandidates.find(
      (c) => c && !isUnresolvedOrGenericShowName(c)
    );
    const rawTitle = tagsLower['title'];
    const discoveredTitle =
      rawTitle && !isUnresolvedOrGenericEpisodeTitle(rawTitle)
        ? rawTitle.slice(0, 200)
        : undefined;

    return {
      ...(discoveredShow ? { showName: discoveredShow.slice(0, 150) } : {}),
      ...(discoveredTitle ? { episodeTitle: discoveredTitle } : {}),
    };
  } catch (err) {
    console.warn('ffprobe metadata extraction warning:', err);
    return {};
  }
}

export async function getExactDurationWithFfprobe(
  filePath: string
): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15000 }
    );
    const parsed = parseFloat(String(stdout || '').trim());
    if (Number.isFinite(parsed) && parsed > 1.0) {
      return Number(parsed.toFixed(2));
    }
    return null;
  } catch {
    return null;
  }
}

function cleanSearchTermForItunes(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/\.(mp3|m4a|wav|ogg|aac|opus|flac)(?=[_.\s-]|$)/gi, ' ')
    .replace(/[_+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const stopWords = new Set([
    'episode', 'episodes', 'podcast', 'podcasts', 'audio', 'download',
    'stream', 'media', 'file', 'files', 'track', 'podcast_episode', 'general',
    'default', 'master', 'final', 'mix', 'mixdown', 'mp3', 'm4a', 'wav',
    'ogg', 'aac', 'opus', 'clip', 'cdn', 'public', 'asset', 'assets', 'rss', 'feed',
  ]);

  const looksLikeHash = (w: string): boolean => {
    if (/^[0-9a-f]{10,}$/i.test(w) || /^\d{5,}$/.test(w)) return true;
    if (/[0-9]/.test(w) && /[a-z]/i.test(w) && w.length >= 6) return true;
    if (/[bcdfghjklmnpqrstvwxz]{5,}/i.test(w)) return true;
    return false;
  };

  const words = cleaned
    .split(/[\s-]+/)
    .map((w) => w.replace(/^[^a-zA-Z0-9']+|[^a-zA-Z0-9']+$/g, ''))
    .filter((w) => w.length >= 2 && !looksLikeHash(w));

  const nonStopWords = words.filter(
    (w) => /[a-zA-Z]{3,}/.test(w) && !stopWords.has(w.toLowerCase())
  );
  if (nonStopWords.length === 0) return undefined;
  if (nonStopWords.length === 1 && nonStopWords[0].length < 7) return undefined;

  const finalQuery = words
    .filter((w) => !stopWords.has(w.toLowerCase()) || words.length >= 3)
    .join(' ')
    .slice(0, 120)
    .trim();
  return finalQuery.length >= 6 ? finalQuery : undefined;
}

async function reverseLookupPodcastMetadataFromItunes(params: {
  episodeTitleHint?: string;
  contentDispositionFilename?: string;
  finalAudioUrl?: string;
  initialFileName?: string;
}): Promise<{ showName?: string; episodeTitle?: string }> {
  let finalUrlBase = '';
  if (params.finalAudioUrl) {
    try {
      const p = new URL(params.finalAudioUrl).pathname.split('/').pop() || '';
      finalUrlBase = decodeURIComponent(p);
    } catch {
      // ignore invalid URL
    }
  }

  const candidateRawHints = [
    params.episodeTitleHint,
    params.contentDispositionFilename,
    finalUrlBase,
    params.initialFileName,
  ];
  const searchTerms: string[] = [];
  for (const hint of candidateRawHints) {
    const cleaned = cleanSearchTermForItunes(hint);
    if (cleaned && !searchTerms.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      searchTerms.push(cleaned);
    }
  }

  for (const term of searchTerms.slice(0, 2)) {
    try {
      const apiUrl = `https://itunes.apple.com/search?media=podcast&entity=podcastEpisode&term=${encodeURIComponent(
        term
      )}&limit=10`;
      const res = await fetch(apiUrl, {
        headers: { 'User-Agent': 'PodCutStudio/1.0', Accept: 'application/json' },
      });
      if (!res.ok) continue;

      const json = (await res.json()) as {
        results?: Array<{
          collectionName?: string;
          trackName?: string;
          episodeUrl?: string;
        }>;
      };
      const results = (json.results || []).filter(
        (r) => r.collectionName && !isUnresolvedOrGenericShowName(r.collectionName)
      );
      if (results.length === 0) continue;

      const queryWords = term
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 3);
      const finalFileLower = finalUrlBase
        .replace(/\.(mp3|m4a|wav|ogg|aac|opus)$/i, '')
        .toLowerCase();

      let bestMatch: {
        collectionName: string;
        trackName?: string;
        score: number;
      } | null = null;

      for (const item of results) {
        const col = (item.collectionName || '').trim();
        const trk = (item.trackName || '').trim();
        const epUrl = (item.episodeUrl || '').toLowerCase();
        const resultWordSet = new Set(
          `${col} ${trk}`
            .toLowerCase()
            .split(/[^a-z0-9']+/)
            .filter(Boolean)
        );
        let hits = 0;
        for (const w of queryWords) {
          if (resultWordSet.has(w)) hits++;
        }
        const wordRatio = queryWords.length > 0 ? hits / queryWords.length : 0;
        let score = wordRatio * 10;
        let urlExactMatch = false;

        if (
          finalFileLower.length >= 8 &&
          !/^(?:default|audio|podcast|episode)/.test(finalFileLower) &&
          epUrl &&
          epUrl.includes(finalFileLower)
        ) {
          score += 100;
          urlExactMatch = true;
        } else if (
          params.finalAudioUrl &&
          epUrl &&
          epUrl === params.finalAudioUrl.toLowerCase()
        ) {
          score += 120;
          urlExactMatch = true;
        }

        const enoughOverlap =
          urlExactMatch ||
          (hits >= Math.min(2, queryWords.length) && wordRatio >= 0.6);

        if (enoughOverlap && score >= 6.0 && (!bestMatch || score > bestMatch.score)) {
          bestMatch = {
            collectionName: col,
            trackName: trk || undefined,
            score,
          };
        }
      }

      if (bestMatch) {
        return {
          showName: bestMatch.collectionName.slice(0, 150),
          ...(bestMatch.trackName
            ? { episodeTitle: bestMatch.trackName.slice(0, 200) }
            : {}),
        };
      }
    } catch (err) {
      console.warn('iTunes reverse-lookup warning:', err);
    }
  }
  return {};
}

export async function runPodcastMetadataWaterfallSteps1To3(params: {
  tmpFilePath: string;
  sourceUrl?: string;
  finalAudioUrl?: string;
  contentDispositionFilename?: string;
  initialFileName?: string;
  initialShowName?: string;
  initialEpisodeTitle?: string;
  userCustomShowName?: string;
  userCustomEpisodeTitle?: string;
  extraGenericHosts?: string[];
}): Promise<{
  showName: string;
  episodeTitle: string;
  showNameResolved: boolean;
}> {
  const hasUserShow = Boolean(
    params.userCustomShowName &&
      params.userCustomShowName.trim().length > 0 &&
      params.userCustomShowName.trim().toLowerCase() !== 'general podcasts'
  );
  const hasUserEp = Boolean(
    params.userCustomEpisodeTitle && params.userCustomEpisodeTitle.trim().length > 0
  );

  let showName = hasUserShow
    ? params.userCustomShowName!.trim()
    : (params.initialShowName || '').trim();
  let episodeTitle = hasUserEp
    ? params.userCustomEpisodeTitle!.trim()
    : (params.initialEpisodeTitle || '').trim();

  const cdBase = params.contentDispositionFilename
    ? params.contentDispositionFilename.replace(/\.[^/.]+$/, '').trim()
    : '';
  if (
    !hasUserEp &&
    cdBase &&
    isUnresolvedOrGenericEpisodeTitle(episodeTitle, params.sourceUrl)
  ) {
    episodeTitle = cdBase;
  }

  const hosts = params.extraGenericHosts || [];
  const needShowAfterStep1 = !hasUserShow && isUnresolvedOrGenericShowName(showName, hosts);
  const needEpAfterStep1 =
    !hasUserEp &&
    (isUnresolvedOrGenericEpisodeTitle(episodeTitle, params.sourceUrl) ||
      Boolean(cdBase && episodeTitle === cdBase));

  if (needShowAfterStep1 || needEpAfterStep1) {
    const tags = await extractEmbeddedAudioTagsWithFfprobe(params.tmpFilePath);
    if (!hasUserShow && isUnresolvedOrGenericShowName(showName, hosts) && tags.showName) {
      showName = tags.showName;
    }
    if (!hasUserEp && tags.episodeTitle) {
      episodeTitle = tags.episodeTitle;
    }
  }

  if (!hasUserShow && isUnresolvedOrGenericShowName(showName, hosts)) {
    const itunesMeta = await reverseLookupPodcastMetadataFromItunes({
      episodeTitleHint: !isUnresolvedOrGenericEpisodeTitle(
        episodeTitle,
        params.sourceUrl
      )
        ? episodeTitle
        : undefined,
      contentDispositionFilename: params.contentDispositionFilename,
      finalAudioUrl: params.finalAudioUrl,
      initialFileName: params.initialFileName,
    });
    if (itunesMeta.showName && !isUnresolvedOrGenericShowName(itunesMeta.showName, hosts)) {
      showName = itunesMeta.showName;
    }
    if (
      !hasUserEp &&
      itunesMeta.episodeTitle &&
      (isUnresolvedOrGenericEpisodeTitle(episodeTitle, params.sourceUrl) ||
        (cdBase && episodeTitle === cdBase))
    ) {
      episodeTitle = itunesMeta.episodeTitle;
    }
  }

  const showNameResolved =
    hasUserShow || !isUnresolvedOrGenericShowName(showName, hosts);
  if (!showNameResolved) {
    showName = '';
  }

  if (!episodeTitle || isUnresolvedOrGenericEpisodeTitle(episodeTitle, params.sourceUrl)) {
    episodeTitle =
      cdBase ||
      (!isUnresolvedOrGenericEpisodeTitle(params.initialEpisodeTitle, params.sourceUrl)
        ? params.initialEpisodeTitle?.trim() || ''
        : '') ||
      (params.initialFileName
        ? params.initialFileName.replace(/\.[^/.]+$/, '').trim()
        : '') ||
      'Podcast Episode';
  }

  return {
    showName: showName.slice(0, 150),
    episodeTitle: episodeTitle.slice(0, 200),
    showNameResolved,
  };
}

export function computeServerKeptIntervals(
  totalDuration: number,
  segments: Array<{ category?: string; startTime: number; endTime: number }>,
  options?: {
    adTailPaddingSec?: number;
    completePreRollSweep?: boolean;
  }
): Array<{ start: number; end: number }> {
  const tailPadding =
    typeof options?.adTailPaddingSec === 'number'
      ? Math.max(0, Math.min(5, options.adTailPaddingSec))
      : 0;
  const completePreRollSweep = options?.completePreRollSweep === true;
  const preRollWindowLimit = Math.min(totalDuration * 0.45, 270);
  let latestOpeningCutEnd = 0;

  const normalizedSegments: Array<{ start: number; end: number }> = [];
  for (const s of segments) {
    if (!(s.endTime > s.startTime)) continue;
    const cat = String(s.category || '').toLowerCase();
    const isOpeningSegment =
      s.startTime <= 8.0 && (cat.includes('pre-roll') || cat.includes('intro'));

    let start = Math.max(0, Math.min(totalDuration, Number(s.startTime) || 0));
    const end = Math.max(
      start,
      Math.min(totalDuration, (Number(s.endTime) || 0) + tailPadding)
    );
    if (start <= 2.0) start = 0;
    if (completePreRollSweep && isOpeningSegment && end <= preRollWindowLimit) {
      latestOpeningCutEnd = Math.max(latestOpeningCutEnd, end);
    }
    normalizedSegments.push({ start, end });
  }

  if (completePreRollSweep && latestOpeningCutEnd > 1.0) {
    normalizedSegments.push({
      start: 0,
      end: Math.min(totalDuration - 2, latestOpeningCutEnd),
    });
  }

  const sorted = normalizedSegments.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of sorted) {
    if (merged.length === 0) {
      merged.push({ ...r });
    } else {
      const prev = merged[merged.length - 1];
      if (r.start <= prev.end + 1.5) {
        prev.end = Math.max(prev.end, r.end);
      } else {
        merged.push({ ...r });
      }
    }
  }

  const kept: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const m of merged) {
    if (m.start > cursor + 0.2) {
      kept.push({ start: cursor, end: m.start });
    }
    cursor = Math.max(cursor, m.end);
  }
  if (cursor < totalDuration - 0.2) {
    kept.push({ start: cursor, end: totalDuration });
  }
  return kept;
}

/**
 * Refines a cut timestamp within ±350ms to the lowest RMS energy micro-silence
 * and nearest sample zero-crossing so edits never chop mid-word or click.
 */
export function snapCutBoundaryToMicroSilence(
  pcmWavBuf: Buffer | null,
  sampleRate: number,
  targetSec: number,
  totalDurationSec: number,
  halfWindowSec = 0.35
): number {
  if (
    !pcmWavBuf ||
    pcmWavBuf.length < 256 ||
    targetSec <= 0.05 ||
    targetSec >= totalDurationSec - 0.15
  ) {
    return Number(
      Math.max(0, Math.min(totalDurationSec, targetSec)).toFixed(3)
    );
  }

  const { dataOffset, dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(1, Math.floor(dataBytes / 2));
  const searchStartSec = Math.max(0, targetSec - halfWindowSec);
  const searchEndSec = Math.min(totalDurationSec, targetSec + halfWindowSec);
  const startSample = Math.max(0, Math.floor(searchStartSec * sampleRate));
  const endSample = Math.min(
    totalSamples - 1,
    Math.ceil(searchEndSec * sampleRate)
  );
  const rmsWinSamples = Math.max(40, Math.round(0.02 * sampleRate));
  const stepSamples = Math.max(10, Math.round(0.005 * sampleRate));

  if (endSample - startSample <= rmsWinSamples) {
    return Number(targetSec.toFixed(3));
  }

  let minRms = Infinity;
  let bestCenterSample = Math.round(targetSec * sampleRate);

  for (let s = startSample; s <= endSample - rmsWinSamples; s += stepSamples) {
    let sumSq = 0;
    for (let k = 0; k < rmsWinSamples; k++) {
      const bytePos = dataOffset + (s + k) * 2;
      if (bytePos + 1 >= pcmWavBuf.length) break;
      const val = pcmWavBuf.readInt16LE(bytePos) / 32768;
      sumSq += val * val;
    }
    const rms = Math.sqrt(sumSq / rmsWinSamples);
    if (rms < minRms) {
      minRms = rms;
      bestCenterSample = s + Math.floor(rmsWinSamples / 2);
    }
  }

  const zcRadius = Math.max(8, Math.round(0.01 * sampleRate));
  const zcStart = Math.max(startSample, bestCenterSample - zcRadius);
  const zcEnd = Math.min(totalSamples - 2, bestCenterSample + zcRadius);
  let snappedSample = bestCenterSample;
  let bestZcDist = Infinity;

  for (let idx = zcStart; idx <= zcEnd; idx++) {
    const p1 = dataOffset + idx * 2;
    const p2 = p1 + 2;
    if (p2 + 1 >= pcmWavBuf.length) break;
    const a = pcmWavBuf.readInt16LE(p1);
    const b = pcmWavBuf.readInt16LE(p2);
    if (a === 0 || (a > 0 && b <= 0) || (a < 0 && b >= 0)) {
      const d = Math.abs(idx - bestCenterSample);
      if (d < bestZcDist) {
        bestZcDist = d;
        snappedSample = idx;
      }
    }
  }

  return Number(
    Math.max(0, Math.min(totalDurationSec, snappedSample / sampleRate)).toFixed(3)
  );
}

/**
 * Resolves a podcast webpage, Apple Podcasts link, RSS feed, Google Drive link,
 * or direct MP3/M4A URL into an audio Buffer with SSRF checks on every URL hop.
 */
export async function resolveAndFetchPodcastAudioFromUrl(
  rawUrl: string,
  accessToken?: string
): Promise<{
  audioBuffer: Buffer;
  fileName: string;
  showName: string;
  episodeTitle: string;
  mimeType: string;
  resolvedAudioUrl: string;
  contentDispositionFilename?: string;
  sourceHostnames: string[];
}> {
  const safeDecode = (val: string): string => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };

  const stripTags = (val: string): string =>
    val
      .replace(/<!\[CDATA\[|\]\]>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();

  const parsedUrl = assertSafePublicHttpUrl(rawUrl);
  const host = parsedUrl.hostname.toLowerCase();

  const isDriveHost = host === 'drive.google.com' || host === 'docs.google.com';
  const driveFileMatch =
    rawUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) ||
    (isDriveHost ? rawUrl.match(/[?&]id=([a-zA-Z0-9_-]+)/) : null);

  if (driveFileMatch) {
    const fileId = driveFileMatch[1];
    if (accessToken) {
      const metaRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          fileId
        )}?fields=name,mimeType&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const meta = metaRes.ok
        ? ((await metaRes.json()) as { name?: string; mimeType?: string })
        : {};
      const dlRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          fileId
        )}?alt=media&supportsAllDrives=true`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!dlRes.ok) {
        throw new Error(`Could not download Google Drive file (${dlRes.status}).`);
      }
      const buf = Buffer.from(await dlRes.arrayBuffer());
      const rawName = meta.name || `Drive_Podcast_${fileId.slice(0, 8)}.mp3`;
      return {
        audioBuffer: buf,
        fileName: rawName,
        showName: '',
        episodeTitle: rawName.replace(/\.[^/.]+$/, ''),
        mimeType: meta.mimeType || 'audio/mpeg',
        resolvedAudioUrl: rawUrl,
        contentDispositionFilename: meta.name || undefined,
        sourceHostnames: [host],
      };
    }

    const publicDlUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(
      fileId
    )}&export=download&confirm=t`;
    const publicRes = await fetch(publicDlUrl, { redirect: 'follow' });
    const pubMime = (publicRes.headers.get('content-type') || '').toLowerCase();
    if (publicRes.ok && !pubMime.includes('text/html')) {
      const buf = Buffer.from(await publicRes.arrayBuffer());
      const cdFilename = parseContentDispositionFilename(
        publicRes.headers.get('content-disposition')
      );
      const rawName = cdFilename || `Drive_Podcast_${fileId.slice(0, 8)}.mp3`;
      return {
        audioBuffer: buf,
        fileName: rawName,
        showName: '',
        episodeTitle: rawName.replace(/\.[^/.]+$/, ''),
        mimeType: pubMime.startsWith('audio/') ? pubMime.split(';')[0] : 'audio/mpeg',
        resolvedAudioUrl: publicRes.url || publicDlUrl,
        contentDispositionFilename: cdFilename,
        sourceHostnames: [host],
      };
    }
    throw new Error(
      'This Google Drive link requires authentication. Please sign in with Google or share the file publicly.'
    );
  }

  const fetchHeaders: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept:
      'text/html, application/xhtml+xml, application/xml;q=0.9, application/rss+xml;q=0.9, audio/*;q=0.8, */*;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  const safeResolveUrl = (
    cand: string | undefined,
    base: URL
  ): string | undefined => {
    if (!cand) return undefined;
    const cleaned = cand
      .replace(/\\u002F/gi, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/')
      .replace(/&amp;/g, '&')
      .trim();
    if (
      !cleaned ||
      /^(?:javascript|data|blob|mailto):/i.test(cleaned) ||
      cleaned.includes('{{') ||
      cleaned.includes('${')
    ) {
      return undefined;
    }
    try {
      const resolved = new URL(cleaned, base.toString());
      return assertSafePublicHttpUrl(resolved.toString()).toString();
    } catch {
      return undefined;
    }
  };

  const extractBestAudioFromRssOrHtml = (
    text: string,
    baseUrl: URL,
    preferredTitleOrSlug?: string
  ): {
    candidateUrl?: string;
    rssFeedUrl?: string;
    showName?: string;
    episodeTitle?: string;
  } => {
    let showName: string | undefined;
    let episodeTitle: string | undefined;

    const itemBlocks = text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
    let chosenItem = itemBlocks[0];
    if (chosenItem) {
      const firstIdx = text.search(/<item[\s>]/i);
      const channelBeforeItem = firstIdx > 0 ? text.slice(0, firstIdx) : '';
      const channelTitleMatch = channelBeforeItem.match(
        /<title[^>]*>([\s\S]*?)<\/title>/i
      );
      if (channelTitleMatch?.[1]) {
        const cleanShow = stripTags(channelTitleMatch[1]).slice(0, 120);
        if (cleanShow) showName = cleanShow;
      }

      if (preferredTitleOrSlug) {
        const needle = preferredTitleOrSlug
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();
        const words = needle.split(' ').filter((w) => w.length >= 3);
        if (words.length > 0) {
          let bestScore = 0;
          for (const block of itemBlocks) {
            const titleM = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
            const titleStr = stripTags(titleM?.[1] || '').toLowerCase();
            const linkM = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
            const linkStr = stripTags(linkM?.[1] || '').toLowerCase();
            let hits = 0;
            for (const w of words) {
              if (titleStr.includes(w) || linkStr.includes(w)) hits++;
            }
            const score = hits / words.length;
            if (score > bestScore && score >= 0.45) {
              bestScore = score;
              chosenItem = block;
            }
          }
        }
      }

      const itemTitleMatch = chosenItem.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (itemTitleMatch?.[1]) {
        episodeTitle = stripTags(itemTitleMatch[1])
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
          .slice(0, 140);
      }
      const itemEnclosure =
        chosenItem.match(/<enclosure[^>]+url=["']([^"']+)["']/i)?.[1] ||
        chosenItem.match(/<media:content[^>]+url=["']([^"']+)["']/i)?.[1];
      const resolvedEnclosure = safeResolveUrl(itemEnclosure, baseUrl);
      if (resolvedEnclosure) {
        return { candidateUrl: resolvedEnclosure, showName, episodeTitle };
      }
    }

    const ogTitleMatch =
      text.match(
        /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i
      ) ||
      text.match(
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i
      );
    const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const rawTitle = ogTitleMatch?.[1] || titleMatch?.[1] || '';
    if (rawTitle) {
      episodeTitle = stripTags(rawTitle)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
        .slice(0, 140);
    }

    const ogSiteMatch =
      text.match(
        /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i
      ) ||
      text.match(
        /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i
      );
    if (ogSiteMatch?.[1]) {
      const candidateSite = stripTags(ogSiteMatch[1]).slice(0, 120);
      if (!isUnresolvedOrGenericShowName(candidateSite)) {
        showName = candidateSite;
      }
    }

    const unescapedText = text
      .replace(/\\u002F/gi, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/\\\//g, '/');

    const enclosureMatch =
      unescapedText.match(/<enclosure[^>]+url=["']([^"']+)["']/i) ||
      unescapedText.match(
        /<media:content[^>]+url=["'](https?:\/\/[^"']+\.(?:mp3|m4a|wav|ogg|aac)[^"']*)["']/i
      );
    const metaAudioMatch =
      unescapedText.match(
        /<meta[^>]+(?:property|name)=["'](?:og:audio(?::secure_url)?|twitter:player:stream)["'][^>]+content=["']([^"']+)["']/i
      ) ||
      unescapedText.match(
        /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:audio(?::secure_url)?|twitter:player:stream)["']/i
      );
    const audioTagMatch = unescapedText.match(
      /<(?:audio|source)[^>]+src=["']([^"']+)["']/i
    );
    const dataAttrAudioMatch =
      unescapedText.match(
        /data-(?:audio(?:-url)?|mp3(?:-url)?|episode(?:-audio)?-url|stream(?:-url)?|file|src)=["']([^"']+\.(?:mp3|m4a|wav|ogg|aac|opus)[^"']*)["']/i
      ) ||
      unescapedText.match(
        /<a[^>]+href=["'](https?:\/\/[^"']+\.(?:mp3|m4a|wav|ogg|aac|opus)[^"']*)["']/i
      );
    const jsonAudioFieldMatch = unescapedText.match(
      /["'](?:contentUrl|audioUrl|enclosureUrl|assetUrl|episodeAudioUrl|mediaUrl|streamUrl|mp3Url|audio_url|enclosure_url|media_url)["']\s*:\s*["'](https?:\/\/[^"']+)["']/i
    );
    const rawAudioLinkMatch = unescapedText.match(
      /https?:\/\/[^\s"'<>\\]+\.(?:mp3|m4a|wav|ogg|aac|opus)(?:\?[^\s"'<>\\]*)?/i
    );
    const encodedAudioMatch = !rawAudioLinkMatch
      ? unescapedText.match(
          /https%3A%2F%2F[^\s"'<>\\]+?\.(?:mp3|m4a|wav|ogg|aac|opus)(?:%3F[^\s"'<>\\]*)?/i
        )
      : null;
    const rssAltMatch =
      unescapedText.match(
        /<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]+href=["']([^"']+)["']/i
      ) ||
      unescapedText.match(
        /<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/(?:rss|atom)\+xml["']/i
      );

    const candidateList = [
      enclosureMatch?.[1],
      metaAudioMatch?.[1],
      audioTagMatch?.[1],
      dataAttrAudioMatch?.[1],
      jsonAudioFieldMatch?.[1],
      rawAudioLinkMatch?.[0],
      encodedAudioMatch?.[0] ? safeDecode(encodedAudioMatch[0]) : undefined,
    ];

    let resolvedCandidate: string | undefined;
    for (const cand of candidateList) {
      const resolved = safeResolveUrl(cand, baseUrl);
      if (resolved) {
        resolvedCandidate = resolved;
        break;
      }
    }

    return {
      candidateUrl: resolvedCandidate,
      rssFeedUrl: safeResolveUrl(rssAltMatch?.[1], baseUrl),
      showName,
      episodeTitle,
    };
  };

  // Apple Podcasts fast path
  if (host === 'podcasts.apple.com') {
    const showIdMatch = parsedUrl.pathname.match(/\/id(\d+)/i);
    const episodeIdParam = parsedUrl.searchParams.get('i');
    if (showIdMatch?.[1]) {
      try {
        const lookupRes = await fetch(
          `https://itunes.apple.com/lookup?id=${showIdMatch[1]}&entity=podcastEpisode&limit=200`,
          { headers: fetchHeaders }
        );
        if (lookupRes.ok) {
          const lookupJson = (await lookupRes.json()) as {
            results?: Array<{
              kind?: string;
              trackId?: number;
              collectionName?: string;
              trackName?: string;
              feedUrl?: string;
              episodeUrl?: string;
            }>;
          };
          const results = lookupJson.results || [];
          const showEntry = results.find((r) => r.kind === 'podcast' || r.feedUrl);
          let matchedEp = episodeIdParam
            ? results.find((r) => String(r.trackId) === episodeIdParam && r.episodeUrl)
            : results.find((r) => r.kind === 'podcast-episode' && r.episodeUrl);

          if (!matchedEp && episodeIdParam) {
            try {
              const epLookupRes = await fetch(
                `https://itunes.apple.com/lookup?id=${encodeURIComponent(
                  episodeIdParam
                )}&entity=podcastEpisode`,
                { headers: fetchHeaders }
              );
              if (epLookupRes.ok) {
                const epLookupJson = (await epLookupRes.json()) as {
                  results?: Array<{
                    collectionName?: string;
                    trackName?: string;
                    episodeUrl?: string;
                  }>;
                };
                matchedEp = (epLookupJson.results || []).find((r) => r.episodeUrl);
              }
            } catch {
              // continue to feedUrl fallback
            }
          }

          let directAppleEpUrl = matchedEp?.episodeUrl;
          let appleShowName = showEntry?.collectionName || matchedEp?.collectionName;
          let appleEpTitle = matchedEp?.trackName;

          if (!directAppleEpUrl && showEntry?.feedUrl) {
            try {
              const safeFeedUrl = assertSafePublicHttpUrl(showEntry.feedUrl);
              const feedRes = await fetch(safeFeedUrl.toString(), {
                headers: fetchHeaders,
                redirect: 'follow',
              });
              if (feedRes.ok) {
                const feedText = await feedRes.text();
                const slugHint = parsedUrl.pathname
                  .split('/')
                  .filter(Boolean)
                  .find((seg) => !/^id\d+$/i.test(seg) && seg !== 'podcast')
                  ?.replace(/[-_]+/g, ' ');
                const feedExtracted = extractBestAudioFromRssOrHtml(
                  feedText,
                  safeFeedUrl,
                  slugHint
                );
                if (feedExtracted.candidateUrl) {
                  directAppleEpUrl = feedExtracted.candidateUrl;
                  appleShowName = appleShowName || feedExtracted.showName;
                  appleEpTitle = appleEpTitle || feedExtracted.episodeTitle;
                }
              }
            } catch {
              // fall through to page scrape
            }
          }

          if (directAppleEpUrl) {
            const safeEpUrl = assertSafePublicHttpUrl(directAppleEpUrl);
            const epAudioRes = await fetch(safeEpUrl.toString(), {
              headers: { ...fetchHeaders, Accept: 'audio/*, */*;q=0.8' },
              redirect: 'follow',
            });
            if (epAudioRes.ok) {
              const audioMime =
                (epAudioRes.headers.get('content-type') || '').split(';')[0].trim() ||
                'audio/mpeg';
              const audioBuf = Buffer.from(await epAudioRes.arrayBuffer());
              const finalEpUrl = epAudioRes.url || safeEpUrl.toString();
              const cdFilename = parseContentDispositionFilename(
                epAudioRes.headers.get('content-disposition')
              );
              let finalEpHost = '';
              try {
                finalEpHost = new URL(finalEpUrl).hostname.toLowerCase();
              } catch {
                // ignore
              }
              const urlPathName =
                cdFilename ||
                safeDecode(
                  new URL(finalEpUrl).pathname.split('/').pop() || 'podcast_episode.mp3'
                ).replace(/[^a-zA-Z0-9._ -]/g, '_') ||
                'podcast_episode.mp3';
              const ext = urlPathName.match(/\.(mp3|m4a|wav|ogg|aac)$/i)?.[0] || '.mp3';
              const epTitle =
                (appleEpTitle || '')
                  .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
                  .trim()
                  .slice(0, 140) ||
                urlPathName.replace(/\.[^/.]+$/, '') ||
                'Podcast_Episode';
              return {
                audioBuffer: audioBuf,
                fileName: cdFilename || `${epTitle.replace(/\s+/g, '_')}${ext}`,
                showName: (appleShowName || '').slice(0, 120),
                episodeTitle: epTitle,
                mimeType: audioMime.startsWith('audio/') ? audioMime : 'audio/mpeg',
                resolvedAudioUrl: finalEpUrl,
                contentDispositionFilename: cdFilename,
                sourceHostnames: [host, finalEpHost].filter(Boolean),
              };
            }
          }
        }
      } catch (appleErr) {
        console.warn('Apple Podcasts lookup fallback:', appleErr);
      }
    }
  }

  const initialRes = await fetch(parsedUrl.toString(), {
    headers: fetchHeaders,
    redirect: 'follow',
  });
  if (!initialRes.ok) {
    throw new Error(
      `Failed to fetch URL (HTTP ${initialRes.status} ${initialRes.statusText}).`
    );
  }

  const finalInitialUrl = assertSafePublicHttpUrl(
    initialRes.url || parsedUrl.toString()
  );
  const contentType = (initialRes.headers.get('content-type') || '').toLowerCase();
  const looksLikeAudioMime =
    contentType.startsWith('audio/') || contentType.startsWith('video/');

  let isTextOrXmlOrHtml =
    contentType.includes('text/html') ||
    contentType.includes('xml') ||
    contentType.includes('rss') ||
    contentType.includes('json') ||
    contentType.includes('text/plain');

  let initialBuffer: Buffer | null = null;
  if (!isTextOrXmlOrHtml && !looksLikeAudioMime) {
    initialBuffer = Buffer.from(await initialRes.arrayBuffer());
    const headStr = initialBuffer
      .subarray(0, 512)
      .toString('utf8')
      .trimStart()
      .toLowerCase();
    if (
      headStr.startsWith('<!doctype') ||
      headStr.startsWith('<html') ||
      headStr.startsWith('<?xml') ||
      headStr.startsWith('<rss') ||
      headStr.startsWith('<feed') ||
      headStr.startsWith('{')
    ) {
      isTextOrXmlOrHtml = true;
    }
  }

  const sourceHostnames = [host, finalInitialUrl.hostname.toLowerCase()].filter(Boolean);

  if (isTextOrXmlOrHtml) {
    const pageText = initialBuffer
      ? initialBuffer.toString('utf8')
      : await initialRes.text();
    const slugHint = parsedUrl.pathname
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/[-_]+/g, ' ');

    let extracted = extractBestAudioFromRssOrHtml(pageText, finalInitialUrl, slugHint);

    if (!extracted.candidateUrl && extracted.rssFeedUrl) {
      try {
        const safeRssUrl = assertSafePublicHttpUrl(extracted.rssFeedUrl);
        const feedRes = await fetch(safeRssUrl.toString(), {
          headers: fetchHeaders,
          redirect: 'follow',
        });
        if (feedRes.ok) {
          const feedText = await feedRes.text();
          const feedExtracted = extractBestAudioFromRssOrHtml(
            feedText,
            assertSafePublicHttpUrl(feedRes.url || safeRssUrl.toString()),
            extracted.episodeTitle || slugHint
          );
          if (feedExtracted.candidateUrl) {
            extracted = {
              candidateUrl: feedExtracted.candidateUrl,
              showName: feedExtracted.showName || extracted.showName,
              episodeTitle: extracted.episodeTitle || feedExtracted.episodeTitle,
            };
          }
        }
      } catch (rssErr) {
        console.warn('Alternate RSS feed follow warning:', rssErr);
      }
    }

    const discoveredShowName =
      extracted.showName &&
      !isUnresolvedOrGenericShowName(extracted.showName, sourceHostnames)
        ? extracted.showName
        : '';
    const discoveredTitle = extracted.episodeTitle || '';

    if (!extracted.candidateUrl) {
      throw new Error(
        'Could not find an embedded podcast audio file (.mp3, .m4a, .wav, .ogg) at that webpage or RSS URL. Try pasting the direct episode audio link or RSS feed URL.'
      );
    }

    const safeAudioUrl = assertSafePublicHttpUrl(extracted.candidateUrl);
    const audioRes = await fetch(safeAudioUrl.toString(), {
      headers: fetchHeaders,
      redirect: 'follow',
    });
    if (!audioRes.ok) {
      throw new Error(
        `Found audio URL (${safeAudioUrl.toString()}) but download failed (HTTP ${audioRes.status}).`
      );
    }

    const finalResolvedAudioUrl = assertSafePublicHttpUrl(
      audioRes.url || safeAudioUrl.toString()
    ).toString();
    sourceHostnames.push(new URL(finalResolvedAudioUrl).hostname.toLowerCase());
    const cdFilename = parseContentDispositionFilename(
      audioRes.headers.get('content-disposition')
    );
    const audioMime =
      (audioRes.headers.get('content-type') || '').split(';')[0].trim() ||
      'audio/mpeg';
    const audioBuf = Buffer.from(await audioRes.arrayBuffer());
    const urlPathName =
      cdFilename ||
      safeDecode(
        new URL(finalResolvedAudioUrl).pathname.split('/').pop() || 'podcast_episode.mp3'
      ).replace(/[^a-zA-Z0-9._ -]/g, '_') ||
      'podcast_episode.mp3';
    const ext = urlPathName.match(/\.(mp3|m4a|wav|ogg|aac)$/i)?.[0] || '.mp3';
    const epTitle =
      discoveredTitle || urlPathName.replace(/\.[^/.]+$/, '') || 'Podcast_Episode';
    const finalName = cdFilename || `${epTitle.replace(/\s+/g, '_')}${ext}`;

    return {
      audioBuffer: audioBuf,
      fileName: finalName,
      showName: discoveredShowName,
      episodeTitle: epTitle,
      mimeType: audioMime.startsWith('audio/') ? audioMime : 'audio/mpeg',
      resolvedAudioUrl: finalResolvedAudioUrl,
      contentDispositionFilename: cdFilename,
      sourceHostnames,
    };
  }

  const audioBuf = initialBuffer || Buffer.from(await initialRes.arrayBuffer());
  const cleanMime = contentType.split(';')[0].trim() || 'audio/mpeg';
  const cdFilename = parseContentDispositionFilename(
    initialRes.headers.get('content-disposition')
  );
  const urlPathBase =
    safeDecode(
      finalInitialUrl.pathname.split('/').pop() || 'podcast_episode.mp3'
    ).replace(/[^a-zA-Z0-9._ -]/g, '_') || 'podcast_episode.mp3';
  const rawName = cdFilename || urlPathBase;
  const hasExt = /\.(mp3|m4a|wav|ogg|aac|webm)$/i.test(rawName);
  const mimeExt =
    cleanMime.includes('mp4') || cleanMime.includes('m4a')
      ? '.m4a'
      : cleanMime.includes('wav')
      ? '.wav'
      : cleanMime.includes('ogg')
      ? '.ogg'
      : '.mp3';
  const fileName = hasExt ? rawName : `${rawName}${mimeExt}`;

  return {
    audioBuffer: audioBuf,
    fileName,
    showName: '',
    episodeTitle: fileName.replace(/\.[^/.]+$/, ''),
    mimeType: cleanMime.startsWith('audio/') ? cleanMime : 'audio/mpeg',
    resolvedAudioUrl: finalInitialUrl.toString(),
    contentDispositionFilename: cdFilename,
    sourceHostnames,
  };
}
