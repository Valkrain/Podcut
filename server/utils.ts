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

const PODCAST_HOSTING_NETWORK_PATTERNS: Array<{
  pattern: RegExp;
  networkName: string;
}> = [
  { pattern: /(?:^|\.)megaphone\.fm$/i, networkName: 'Megaphone' },
  { pattern: /(?:^|\.)acast\.com$/i, networkName: 'Acast' },
  { pattern: /(?:^|\.)art19\.com$/i, networkName: 'ART19' },
  { pattern: /(?:^|\.)omnycontent\.com$/i, networkName: 'Omny Studio' },
  { pattern: /(?:^|\.)omny\.fm$/i, networkName: 'Omny Studio' },
  { pattern: /(?:^|\.)simplecast\.com$/i, networkName: 'Simplecast' },
  { pattern: /(?:^|\.)spreaker\.com$/i, networkName: 'Spreaker' },
  { pattern: /(?:^|\.)audioboom\.com$/i, networkName: 'Audioboom' },
  { pattern: /(?:^|\.)libsyn(?:pro)?\.com$/i, networkName: 'Libsyn' },
  { pattern: /(?:^|\.)transistor\.fm$/i, networkName: 'Transistor' },
  { pattern: /(?:^|\.)podbean\.com$/i, networkName: 'Podbean' },
  { pattern: /(?:^|\.)anchor\.fm$/i, networkName: 'Spotify / Anchor' },
  { pattern: /(?:^|\.)podcasters\.spotify\.com$/i, networkName: 'Spotify / Anchor' },
  { pattern: /(?:^|\.)wondery\.(?:com|fm)$/i, networkName: 'Wondery' },
  { pattern: /(?:^|\.)wonderynetwork\.com$/i, networkName: 'Wondery' },
  { pattern: /(?:^|\.)(?:npr\.org|nprdmp\.com)$/i, networkName: 'NPR' },
  { pattern: /(?:^|\.)(?:prx\.org|dovetail\.prx\.org)$/i, networkName: 'PRX' },
  { pattern: /(?:^|\.)(?:iheart\.com|ihr\.fm)$/i, networkName: 'iHeartPodcasts' },
  { pattern: /(?:^|\.)buzzsprout\.com$/i, networkName: 'Buzzsprout' },
  { pattern: /(?:^|\.)captivate\.fm$/i, networkName: 'Captivate' },
  { pattern: /(?:^|\.)blubrry\.com$/i, networkName: 'Blubrry' },
  { pattern: /(?:^|\.)castos\.com$/i, networkName: 'Castos' },
  { pattern: /(?:^|\.)podomatic\.com$/i, networkName: 'Podomatic' },
  { pattern: /(?:^|\.)audiomeans\.fr$/i, networkName: 'Audiomeans' },
  { pattern: /(?:^|\.)substack\.com$/i, networkName: 'Substack' },
  { pattern: /(?:^|\.)patreon(?:usercontent)?\.com$/i, networkName: 'Patreon' },
  { pattern: /(?:^|\.)bbc\.co\.uk$/i, networkName: 'BBC' },
  { pattern: /(?:^|\.)abc\.net\.au$/i, networkName: 'ABC' },
  { pattern: /(?:^|\.)cbc\.ca$/i, networkName: 'CBC' },
  { pattern: /(?:^|\.)voxmedia\.com$/i, networkName: 'Vox Media' },
  { pattern: /(?:^|\.)slate\.com$/i, networkName: 'Slate' },
  { pattern: /(?:^|\.)nytimes\.com$/i, networkName: 'New York Times' },
  { pattern: /(?:^|\.)pushkin\.fm$/i, networkName: 'Pushkin' },
  { pattern: /(?:^|\.)earwolf\.com$/i, networkName: 'Earwolf' },
  { pattern: /(?:^|\.)maximumfun\.org$/i, networkName: 'Maximum Fun' },
  { pattern: /(?:^|\.)relay\.fm$/i, networkName: 'Relay FM' },
  { pattern: /(?:^|\.)twit\.tv$/i, networkName: 'TWiT' },
];

const KNOWN_NETWORK_TEXT_PATTERNS: Array<{
  pattern: RegExp;
  networkName: string;
}> = [
  { pattern: /\bmegaphone\b/i, networkName: 'Megaphone' },
  { pattern: /\bacast\b/i, networkName: 'Acast' },
  { pattern: /\bart19\b/i, networkName: 'ART19' },
  { pattern: /\bomny\s*studio\b/i, networkName: 'Omny Studio' },
  { pattern: /\bsimplecast\b/i, networkName: 'Simplecast' },
  { pattern: /\bspreaker\b/i, networkName: 'Spreaker' },
  { pattern: /\baudioboom\b/i, networkName: 'Audioboom' },
  { pattern: /\blibsyn\b/i, networkName: 'Libsyn' },
  { pattern: /\bwondery\b/i, networkName: 'Wondery' },
  { pattern: /\bnpr\b/i, networkName: 'NPR' },
  { pattern: /\bprx\b/i, networkName: 'PRX' },
  { pattern: /\biheart(?:podcasts|radio|media)?\b/i, networkName: 'iHeartPodcasts' },
  { pattern: /\bpushkin\b/i, networkName: 'Pushkin' },
  { pattern: /\bgimlet\b/i, networkName: 'Gimlet' },
  { pattern: /\bcrooked\s+media\b/i, networkName: 'Crooked Media' },
  { pattern: /\bvox\s+media\b/i, networkName: 'Vox Media' },
  { pattern: /\bslate\b/i, networkName: 'Slate' },
  { pattern: /\bearwolf\b/i, networkName: 'Earwolf' },
  { pattern: /\bmaximum\s+fun\b/i, networkName: 'Maximum Fun' },
  { pattern: /\brelay\s+fm\b/i, networkName: 'Relay FM' },
  { pattern: /\bmultitude\b/i, networkName: 'Multitude' },
  { pattern: /\bcbc\b/i, networkName: 'CBC' },
  { pattern: /\bbbc\b/i, networkName: 'BBC' },
  { pattern: /\bnew\s+york\s+times\b/i, networkName: 'New York Times' },
];

export function inferPodcastNetworkName(params: {
  sourceUrl?: string;
  finalAudioUrl?: string;
  sourceHostnames?: string[];
  publisherTag?: string;
  itunesArtistName?: string;
  showName?: string;
}): string | undefined {
  const hostCandidates: string[] = [];
  const collectHostFromUrl = (raw?: string) => {
    if (!raw) return;
    try {
      const parsed = new URL(raw);
      if (parsed.hostname) hostCandidates.push(parsed.hostname.toLowerCase());
      const embeddedHosts = raw.match(/(?:megaphone\.fm|acast\.com|art19\.com|omnycontent\.com|omny\.fm|simplecast\.com|spreaker\.com|audioboom\.com|libsyn\.com|transistor\.fm|podbean\.com|anchor\.fm|wondery\.com|prx\.org)/gi);
      if (embeddedHosts) {
        for (const h of embeddedHosts) hostCandidates.push(h.toLowerCase());
      }
    } catch {
      // ignore invalid URL
    }
  };

  // Prefer final resolved CDN URL over tracker redirects when multiple exist
  collectHostFromUrl(params.finalAudioUrl);
  for (const h of params.sourceHostnames || []) {
    if (h && typeof h === 'string') hostCandidates.push(h.trim().toLowerCase());
  }
  collectHostFromUrl(params.sourceUrl);

  for (const host of hostCandidates) {
    for (const entry of PODCAST_HOSTING_NETWORK_PATTERNS) {
      if (entry.pattern.test(host)) {
        return entry.networkName;
      }
    }
  }

  const normShow = (params.showName || '').trim().toLowerCase();
  const checkTextNetwork = (raw?: string, requireKnownPattern = false): string | undefined => {
    const clean = (raw || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2) return undefined;
    if (isUnresolvedOrGenericShowName(clean)) return undefined;
    if (normShow && clean.toLowerCase() === normShow) return undefined;
    for (const entry of KNOWN_NETWORK_TEXT_PATTERNS) {
      if (entry.pattern.test(clean)) return entry.networkName;
    }
    if (!requireKnownPattern) {
      return clean.slice(0, 150);
    }
    return undefined;
  };

  const fromTag = checkTextNetwork(params.publisherTag, false);
  if (fromTag) return fromTag;

  const fromArtist = checkTextNetwork(params.itunesArtistName, true);
  if (fromArtist) return fromArtist;

  return undefined;
}

export async function extractEmbeddedAudioTagsWithFfprobe(
  filePath: string
): Promise<{ showName?: string; episodeTitle?: string; publisherTag?: string }> {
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

    const publisherCandidates = [
      tagsLower['network'],
      tagsLower['publisher'],
      tagsLower['tpub'],
      tagsLower['organization'],
    ];
    const discoveredPublisher = publisherCandidates.find(
      (c) => c && !isUnresolvedOrGenericShowName(c)
    );

    return {
      ...(discoveredShow ? { showName: discoveredShow.slice(0, 150) } : {}),
      ...(discoveredTitle ? { episodeTitle: discoveredTitle } : {}),
      ...(discoveredPublisher
        ? { publisherTag: discoveredPublisher.slice(0, 150) }
        : {}),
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
}): Promise<{ showName?: string; episodeTitle?: string; artistName?: string }> {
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
          artistName?: string;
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
        artistName?: string;
        score: number;
      } | null = null;

      for (const item of results) {
        const col = (item.collectionName || '').trim();
        const trk = (item.trackName || '').trim();
        const art = (item.artistName || '').trim();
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
            artistName: art || undefined,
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
          ...(bestMatch.artistName
            ? { artistName: bestMatch.artistName.slice(0, 150) }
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
  sourceHostnames?: string[];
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
  networkName?: string;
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
    ? params.contentDispositionFilename.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, '').trim()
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

  let publisherTag: string | undefined;
  let itunesArtistName: string | undefined;

  if (needShowAfterStep1 || needEpAfterStep1) {
    const tags = await extractEmbeddedAudioTagsWithFfprobe(params.tmpFilePath);
    publisherTag = tags.publisherTag;
    if (!hasUserShow && isUnresolvedOrGenericShowName(showName, hosts) && tags.showName) {
      showName = tags.showName;
    }
    if (!hasUserEp && tags.episodeTitle) {
      episodeTitle = tags.episodeTitle;
    }
  } else {
    // Even if show & title are known, quickly check embedded publisher/network tag if no CDN host resolved it
    const hostNetwork = inferPodcastNetworkName({
      sourceUrl: params.sourceUrl,
      finalAudioUrl: params.finalAudioUrl,
      sourceHostnames: params.sourceHostnames || hosts,
      showName,
    });
    if (!hostNetwork) {
      const tags = await extractEmbeddedAudioTagsWithFfprobe(params.tmpFilePath);
      publisherTag = tags.publisherTag;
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
    itunesArtistName = itunesMeta.artistName;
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
        ? params.initialFileName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, '').trim()
        : '') ||
      'Podcast Episode';
  }

  const networkName = inferPodcastNetworkName({
    sourceUrl: params.sourceUrl,
    finalAudioUrl: params.finalAudioUrl,
    sourceHostnames: params.sourceHostnames || hosts,
    publisherTag,
    itunesArtistName,
    showName,
  });

  return {
    showName: showName.slice(0, 150),
    episodeTitle: episodeTitle.slice(0, 200),
    showNameResolved,
    ...(networkName ? { networkName } : {}),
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
    // Only clamp microscopic <=120ms opening slivers; never silently wipe out real spoken intros
    if (start <= 0.12) start = 0;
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
      // Only merge overlapping cuts or microscopic <=150ms slivers so brief host bridges are never deleted
      if (r.start <= prev.end + 0.15) {
        prev.end = Math.max(prev.end, r.end);
      } else {
        merged.push({ ...r });
      }
    }
  }

  const kept: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const m of merged) {
    if (m.start > cursor + 0.12) {
      kept.push({ start: cursor, end: m.start });
    }
    cursor = Math.max(cursor, m.end);
  }
  if (cursor < totalDuration - 0.12) {
    kept.push({ start: cursor, end: totalDuration });
  }
  return kept;
}

export interface PcmPauseValley {
  startSec: number;
  endSec: number;
  midSec: number;
  durationSec: number;
  minRms: number;
}

/**
 * Finds genuine low-energy pause valleys (>= minPauseSec continuous quiet frames)
 * inside a PCM WAV window using an adaptive noise floor so noisy studios and quiet
 * podcasts alike yield accurate word/clause boundary pause timestamps.
 */
export function detectPauseValleysInPcmWindow(
  pcmWavBuf: Buffer | null,
  sampleRate: number,
  windowStartSec: number,
  windowEndSec: number,
  minPauseSec = 0.08
): PcmPauseValley[] {
  if (!pcmWavBuf || pcmWavBuf.length < 256 || windowEndSec <= windowStartSec + 0.1) {
    return [];
  }
  const { dataOffset, dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(1, Math.floor(dataBytes / 2));
  const startSample = Math.max(0, Math.floor(windowStartSec * sampleRate));
  const endSample = Math.min(totalSamples - 1, Math.ceil(windowEndSec * sampleRate));
  const winSamples = Math.max(40, Math.round(0.02 * sampleRate));
  const hopSamples = Math.max(20, Math.round(0.01 * sampleRate));

  if (endSample - startSample <= winSamples * 2) {
    return [];
  }

  const frames: Array<{ centerSample: number; rms: number }> = [];
  for (let s = startSample; s <= endSample - winSamples; s += hopSamples) {
    let sumSq = 0;
    for (let k = 0; k < winSamples; k++) {
      const bytePos = dataOffset + (s + k) * 2;
      if (bytePos + 1 >= pcmWavBuf.length) break;
      const val = pcmWavBuf.readInt16LE(bytePos) / 32768;
      sumSq += val * val;
    }
    frames.push({
      centerSample: s + Math.floor(winSamples / 2),
      rms: Math.sqrt(sumSq / winSamples),
    });
  }

  if (frames.length < 4) return [];

  const sortedRms = frames.map((f) => f.rms).sort((a, b) => a - b);
  const p20 = sortedRms[Math.floor(sortedRms.length * 0.2)] ?? 0.01;
  const p75 = sortedRms[Math.floor(sortedRms.length * 0.75)] ?? 0.08;
  // Adaptive silence ceiling sits comfortably between background floor and spoken energy
  const adaptiveThreshold = Math.max(
    0.008,
    Math.min(0.055, Math.max(p20 * 1.65, p75 * 0.24))
  );

  const valleys: PcmPauseValley[] = [];
  let runStartIdx = -1;

  const flushRun = (endIdx: number) => {
    if (runStartIdx < 0) return;
    const first = frames[runStartIdx];
    const last = frames[endIdx];
    const dur = (last.centerSample - first.centerSample) / sampleRate + 0.02;
    if (dur >= minPauseSec) {
      let bestMinRms = Infinity;
      let bestSample = Math.round((first.centerSample + last.centerSample) / 2);
      for (let i = runStartIdx; i <= endIdx; i++) {
        if (frames[i].rms < bestMinRms) {
          bestMinRms = frames[i].rms;
          bestSample = frames[i].centerSample;
        }
      }
      valleys.push({
        startSec: Number((first.centerSample / sampleRate).toFixed(3)),
        endSec: Number((last.centerSample / sampleRate).toFixed(3)),
        midSec: Number((bestSample / sampleRate).toFixed(3)),
        durationSec: Number(dur.toFixed(3)),
        minRms: Number(bestMinRms.toFixed(5)),
      });
    }
    runStartIdx = -1;
  };

  for (let i = 0; i < frames.length; i++) {
    if (frames[i].rms <= adaptiveThreshold) {
      if (runStartIdx < 0) runStartIdx = i;
    } else if (runStartIdx >= 0) {
      flushRun(i - 1);
    }
  }
  if (runStartIdx >= 0) {
    flushRun(frames.length - 1);
  }

  return valleys;
}

/**
 * Refines a cut timestamp to the best low-energy pause valley (>= 80ms) or lowest
 * RMS micro-silence and nearest zero-crossing so edits never chop mid-word or click.
 * Supports optional directional bias ('inward-start' / 'inward-end') to stay inside
 * the ad and never creep outward into adjacent host conversation.
 */
export function snapCutBoundaryToMicroSilence(
  pcmWavBuf: Buffer | null,
  sampleRate: number,
  targetSec: number,
  totalDurationSec: number,
  halfWindowSec = 0.35,
  direction: 'both' | 'inward-start' | 'inward-end' = 'both'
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

  const backAllowance =
    direction === 'inward-start'
      ? Math.min(0.06, halfWindowSec * 0.25)
      : halfWindowSec;
  const forwardAllowance =
    direction === 'inward-end'
      ? Math.min(0.06, halfWindowSec * 0.25)
      : halfWindowSec;

  const searchStartSec = Math.max(0, targetSec - backAllowance);
  const searchEndSec = Math.min(totalDurationSec, targetSec + forwardAllowance);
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

  // Prefer true continuous pause valleys (>= 80ms) over brief consonant dips inside speech
  const valleys = detectPauseValleysInPcmWindow(
    pcmWavBuf,
    sampleRate,
    searchStartSec,
    searchEndSec,
    0.08
  );

  let bestCenterSample = Math.round(targetSec * sampleRate);

  if (valleys.length > 0) {
    let bestScore = Infinity;
    for (const v of valleys) {
      const dist = Math.abs(v.midSec - targetSec);
      // Favor close, longer quiet pauses
      const score = dist - Math.min(0.18, v.durationSec * 0.35);
      if (score < bestScore) {
        bestScore = score;
        bestCenterSample = Math.round(v.midSec * sampleRate);
      }
    }
  } else {
    let minRms = Infinity;
    for (
      let s = startSample;
      s <= endSample - rmsWinSamples;
      s += stepSamples
    ) {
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
 * Slices a 16-bit mono PCM WAV buffer in pure JS RAM into a standalone RIFF WAV Buffer
 * with zero FFmpeg subprocess overhead and exact sample-level alignment.
 */
export function extractPcm16MonoSliceAsWavBuffer(
  pcmWavBuf: Buffer,
  sampleRate: number,
  sliceStartSec: number,
  sliceEndSec: number
): Buffer {
  const { dataOffset, dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(0, Math.floor(dataBytes / 2));
  const startSample = Math.max(
    0,
    Math.min(totalSamples, Math.floor(sliceStartSec * sampleRate))
  );
  const endSample = Math.max(
    startSample,
    Math.min(totalSamples, Math.ceil(sliceEndSec * sampleRate))
  );
  const byteStart = dataOffset + startSample * 2;
  const byteEnd = Math.min(pcmWavBuf.length, dataOffset + endSample * 2);
  const pcmPayload = pcmWavBuf.subarray(byteStart, Math.max(byteStart, byteEnd));
  const payloadLen = pcmPayload.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payloadLen, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM linear
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payloadLen, 40);

  return Buffer.concat([header, pcmPayload]);
}

export interface AcousticUtteranceSlice {
  index: number; // 1-based clip number sent to Gemini
  startSec: number; // relative to the edge clip start
  endSec: number; // relative to the edge clip start
  leadingPauseStartSec: number;
  leadingPauseEndSec: number;
  leadingPauseDurSec: number;
  trailingPauseStartSec: number;
  trailingPauseEndSec: number;
  trailingPauseDurSec: number;
  wavBase64: string;
}

/**
 * Partitions a 16 kHz mono PCM WAV edge window into discrete, sample-exact acoustic
 * utterances cut strictly at DSP-measured PCM silence valleys.
 * This eliminates LLM wall-clock timestamp drift by letting Gemini classify each discrete
 * audio clip directly rather than guessing timestamps inside continuous audio.
 */
export function buildAcousticUtteranceSlices(
  pcmWavBuf: Buffer,
  sampleRate: number,
  clipDurationSec: number,
  options?: {
    rangeStartSec?: number;
    rangeEndSec?: number;
    minPauseSec?: number;
    minSliceSec?: number;
    maxSliceSec?: number;
    maxSlices?: number;
  }
): AcousticUtteranceSlice[] {
  const rangeStart = Math.max(0, options?.rangeStartSec ?? 0);
  const rangeEnd = Math.min(clipDurationSec, options?.rangeEndSec ?? clipDurationSec);
  const span = rangeEnd - rangeStart;
  if (span <= 0.15) return [];

  const minPauseSec = options?.minPauseSec ?? 0.11;
  const minSliceSec = options?.minSliceSec ?? 0.65;
  const maxSliceSec = options?.maxSliceSec ?? 3.6;
  const maxSlices = options?.maxSlices ?? 12;

  let valleys = detectPauseValleysInPcmWindow(
    pcmWavBuf,
    sampleRate,
    rangeStart,
    rangeEnd,
    minPauseSec
  );
  if (valleys.length < 2 && minPauseSec > 0.06) {
    valleys = detectPauseValleysInPcmWindow(
      pcmWavBuf,
      sampleRate,
      rangeStart,
      rangeEnd,
      0.06
    );
  }

  // Keep valleys strictly interior to the range
  const interiorValleys = valleys.filter(
    (v) => v.midSec > rangeStart + 0.15 && v.midSec < rangeEnd - 0.15
  );

  // Build candidate cut points (anchored to pause valleys)
  interface CutPoint {
    t: number;
    pauseStart: number;
    pauseEnd: number;
    pauseDur: number;
  }

  const chosenCuts: CutPoint[] = [];
  for (const v of interiorValleys) {
    const prevT =
      chosenCuts.length > 0 ? chosenCuts[chosenCuts.length - 1].t : rangeStart;
    if (v.midSec - prevT < minSliceSec) {
      // Keep the longer/quieter pause if two pauses are too close together
      if (
        chosenCuts.length > 0 &&
        v.durationSec > chosenCuts[chosenCuts.length - 1].pauseDur
      ) {
        chosenCuts[chosenCuts.length - 1] = {
          t: v.midSec,
          pauseStart: v.startSec,
          pauseEnd: v.endSec,
          pauseDur: v.durationSec,
        };
      }
      continue;
    }
    if (rangeEnd - v.midSec < minSliceSec * 0.7) {
      continue;
    }
    chosenCuts.push({
      t: v.midSec,
      pauseStart: v.startSec,
      pauseEnd: v.endSec,
      pauseDur: v.durationSec,
    });
  }

  // Build initial spans from chosen pause cuts
  interface RawSpan {
    start: number;
    end: number;
    leadPause: CutPoint | null;
    trailPause: CutPoint | null;
  }

  const buildSpans = (cuts: CutPoint[]): RawSpan[] => {
    const out: RawSpan[] = [];
    let cur = rangeStart;
    let prevCut: CutPoint | null = null;
    for (const c of cuts) {
      out.push({ start: cur, end: c.t, leadPause: prevCut, trailPause: c });
      cur = c.t;
      prevCut = c;
    }
    out.push({ start: cur, end: rangeEnd, leadPause: prevCut, trailPause: null });
    return out;
  };

  let spans = buildSpans(chosenCuts);

  // Subdivide any continuous speech/music span exceeding maxSliceSec at its lowest-RMS dip
  const refinedCuts: CutPoint[] = [...chosenCuts];
  for (const sp of spans) {
    const spDur = sp.end - sp.start;
    if (spDur > maxSliceSec) {
      const pieces = Math.ceil(spDur / maxSliceSec);
      const fineValleys = detectPauseValleysInPcmWindow(
        pcmWavBuf,
        sampleRate,
        sp.start + 0.3,
        sp.end - 0.3,
        0.04
      );
      for (let p = 1; p < pieces; p++) {
        const idealT = sp.start + (spDur * p) / pieces;
        // Prefer a fine micro-pause within ±0.8s of idealT; otherwise snap to lowest-RMS point
        let bestFine: PcmPauseValley | null = null;
        let bestDist = Infinity;
        for (const fv of fineValleys) {
          const d = Math.abs(fv.midSec - idealT);
          if (d <= 0.85 && d < bestDist) {
            bestDist = d;
            bestFine = fv;
          }
        }
        if (bestFine) {
          refinedCuts.push({
            t: bestFine.midSec,
            pauseStart: bestFine.startSec,
            pauseEnd: bestFine.endSec,
            pauseDur: bestFine.durationSec,
          });
        } else {
          const snapped = snapCutBoundaryToMicroSilence(
            pcmWavBuf,
            sampleRate,
            idealT,
            clipDurationSec,
            0.35,
            'both'
          );
          refinedCuts.push({
            t: snapped,
            pauseStart: snapped,
            pauseEnd: snapped,
            pauseDur: 0,
          });
        }
      }
    }
  }

  // Sort & deduplicate cuts, capping total slices to maxSlices by dropping weakest cuts first
  refinedCuts.sort((a, b) => a.t - b.t);
  const dedupCuts: CutPoint[] = [];
  for (const c of refinedCuts) {
    if (
      c.t <= rangeStart + 0.15 ||
      c.t >= rangeEnd - 0.15
    ) {
      continue;
    }
    if (
      dedupCuts.length === 0 ||
      c.t - dedupCuts[dedupCuts.length - 1].t >= Math.min(0.3, minSliceSec * 0.6)
    ) {
      dedupCuts.push(c);
    }
  }

  while (dedupCuts.length + 1 > maxSlices) {
    let weakestIdx = 0;
    let weakestPause = Infinity;
    for (let i = 0; i < dedupCuts.length; i++) {
      if (dedupCuts[i].pauseDur < weakestPause) {
        weakestPause = dedupCuts[i].pauseDur;
        weakestIdx = i;
      }
    }
    dedupCuts.splice(weakestIdx, 1);
  }

  spans = buildSpans(dedupCuts);

  return spans.map((sp, idx) => {
    const wavSlice = extractPcm16MonoSliceAsWavBuffer(
      pcmWavBuf,
      sampleRate,
      sp.start,
      sp.end
    );
    return {
      index: idx + 1,
      startSec: Number(sp.start.toFixed(3)),
      endSec: Number(sp.end.toFixed(3)),
      leadingPauseStartSec: Number((sp.leadPause?.pauseStart ?? sp.start).toFixed(3)),
      leadingPauseEndSec: Number((sp.leadPause?.pauseEnd ?? sp.start).toFixed(3)),
      leadingPauseDurSec: Number((sp.leadPause?.pauseDur ?? 0).toFixed(3)),
      trailingPauseStartSec: Number((sp.trailPause?.pauseStart ?? sp.end).toFixed(3)),
      trailingPauseEndSec: Number((sp.trailPause?.pauseEnd ?? sp.end).toFixed(3)),
      trailingPauseDurSec: Number((sp.trailPause?.pauseDur ?? 0).toFixed(3)),
      wavBase64: wavSlice.toString('base64'),
    };
  });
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
  artworkUrl?: string;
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
        episodeTitle: rawName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, ''),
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
        episodeTitle: rawName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, ''),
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
    artworkUrl?: string;
  } => {
    let showName: string | undefined;
    let episodeTitle: string | undefined;
    let artworkUrl: string | undefined;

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
      const rssItunesArt =
        channelBeforeItem.match(
          /<itunes:image\b[^>]*\b(?:href|url)\s*=\s*["']([^"']+)["']/i
        )?.[1] ||
        channelBeforeItem.match(
          /<image\b[^>]*>[\s\S]*?<url[^>]*>([\s\S]*?)<\/url>[\s\S]*?<\/image>/i
        )?.[1] ||
        channelBeforeItem.match(
          /<media:thumbnail\b[^>]*\burl\s*=\s*["']([^"']+)["']/i
        )?.[1];
      artworkUrl = safeResolveUrl(
        rssItunesArt ? stripTags(rssItunesArt) : undefined,
        baseUrl
      );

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
        return {
          candidateUrl: resolvedEnclosure,
          showName,
          episodeTitle,
          ...(artworkUrl ? { artworkUrl } : {}),
        };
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
    if (!artworkUrl) {
      const ogImageMatch =
        text.match(
          /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i
        ) ||
        text.match(
          /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i
        );
      artworkUrl = safeResolveUrl(ogImageMatch?.[1], baseUrl);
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
      ...(artworkUrl ? { artworkUrl } : {}),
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
              artworkUrl600?: string;
              artworkUrl100?: string;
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
          let appleArtworkUrl = safeResolveUrl(
            showEntry?.artworkUrl600 ||
              showEntry?.artworkUrl100?.replace(
                /\/(\d{2,4})x\1bb(\.[a-z0-9]+)$/i,
                '/600x600bb$2'
              ),
            parsedUrl
          );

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
                  appleArtworkUrl = appleArtworkUrl || feedExtracted.artworkUrl;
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
                urlPathName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, '') ||
                'Podcast_Episode';
              return {
                audioBuffer: audioBuf,
                fileName: cdFilename || `${epTitle.replace(/\s+/g, '_')}${ext}`,
                showName: (appleShowName || '').slice(0, 120),
                episodeTitle: epTitle,
                ...(appleArtworkUrl ? { artworkUrl: appleArtworkUrl } : {}),
                mimeType: audioMime.startsWith('audio/') ? audioMime : 'audio/mpeg',
                resolvedAudioUrl: finalEpUrl,
                contentDispositionFilename: cdFilename,
                sourceHostnames: [host, safeEpUrl.hostname.toLowerCase(), finalEpHost].filter(Boolean),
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
    const rawSlugPart =
      parsedUrl.pathname
        .split('/')
        .filter(Boolean)
        .pop() || '';
    const isGenericFeedSlug =
      /^(?:rss|feed|podcast|atom|index|episodes)(?:\.(?:xml|rss|atom))?$/i.test(
        rawSlugPart
      );
    const slugHint = isGenericFeedSlug
      ? undefined
      : rawSlugPart.replace(/[-_]+/g, ' ');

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
              artworkUrl: feedExtracted.artworkUrl || extracted.artworkUrl,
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
    sourceHostnames.push(safeAudioUrl.hostname.toLowerCase());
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
      discoveredTitle || urlPathName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, '') || 'Podcast_Episode';
    const finalName = cdFilename || `${epTitle.replace(/\s+/g, '_')}${ext}`;

    return {
      audioBuffer: audioBuf,
      fileName: finalName,
      showName: discoveredShowName,
      episodeTitle: epTitle,
      ...(extracted.artworkUrl ? { artworkUrl: extracted.artworkUrl } : {}),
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
    episodeTitle: fileName.replace(/\.(mp3|wav|m4a|ogg|aac|flac|webm|mp4|opus|wma|aiff|txt)$/i, ''),
    mimeType: cleanMime.startsWith('audio/') ? cleanMime : 'audio/mpeg',
    resolvedAudioUrl: finalInitialUrl.toString(),
    contentDispositionFilename: cdFilename,
    sourceHostnames,
  };
}

export interface RssFeedEpisodeCandidate {
  id: string;
  title: string;
  audioUrl: string;
  pubDate?: string;
  publishedAtMs?: number;
  durationSec?: number;
  durationLabel?: string;
  episodeNumber?: string;
  seasonNumber?: string;
  summary?: string;
  mimeType?: string;
  byteLength?: number;
}

export interface InspectedRssFeedResult {
  feedUrl: string;
  showName: string;
  feedDescription?: string;
  artworkUrl?: string;
  totalItemCount: number;
  episodes: RssFeedEpisodeCandidate[];
}

function parseItunesDurationToSec(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
    const secs = Math.round(Number(cleaned));
    return Number.isFinite(secs) && secs > 0 ? secs : undefined;
  }
  const parts = cleaned.split(':').map((p) => Number(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 3) {
    const total = parts[0] * 3600 + parts[1] * 60 + Math.round(parts[2]);
    return total > 0 ? total : undefined;
  }
  if (parts.length === 2) {
    const total = parts[0] * 60 + Math.round(parts[1]);
    return total > 0 ? total : undefined;
  }
  return undefined;
}

/**
 * Fetches and parses an RSS/Atom podcast feed (or resolves an Apple Podcasts /
 * webpage link to its underlying RSS feed) and returns all playable episodes
 * so the user can browse, filter, and pick specific episodes to queue.
 */
export async function inspectPodcastRssFeed(
  rawUrl: string
): Promise<InspectedRssFeedResult> {
  const decodeFeedEntities = (val: string): string =>
    val
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      })
      .replace(/&#(\d+);/g, (_, dec) => {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : '';
      })
      .replace(/\s+/g, ' ')
      .trim();

  const fetchHeaders: Record<string, string> = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept:
      'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.8, */*;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  const safeResolveFeedLink = (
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

  const extractAttr = (tagStr: string, attrName: string): string | undefined => {
    const re = new RegExp(
      `\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
      'i'
    );
    const m = tagStr.match(re);
    return m?.[1] ?? m?.[2];
  };

  let targetFeedUrl = assertSafePublicHttpUrl(rawUrl.trim());
  let appleShowNameFallback = '';
  let appleArtworkFallback: string | undefined;

  // Support Apple Podcasts show links by resolving their canonical RSS feedUrl
  if (targetFeedUrl.hostname.toLowerCase() === 'podcasts.apple.com') {
    const showIdMatch = targetFeedUrl.pathname.match(/\/id(\d+)/i);
    if (showIdMatch?.[1]) {
      const lookupRes = await fetch(
        `https://itunes.apple.com/lookup?id=${showIdMatch[1]}&entity=podcast`,
        { headers: fetchHeaders, signal: AbortSignal.timeout(15000) }
      );
      if (lookupRes.ok) {
        const lookupJson = (await lookupRes.json()) as {
          results?: Array<{
            kind?: string;
            collectionName?: string;
            feedUrl?: string;
            artworkUrl600?: string;
            artworkUrl100?: string;
          }>;
        };
        const showEntry = (lookupJson.results || []).find((r) => r.feedUrl);
        if (showEntry?.feedUrl) {
          targetFeedUrl = assertSafePublicHttpUrl(showEntry.feedUrl);
          if (showEntry.collectionName) {
            appleShowNameFallback = showEntry.collectionName.trim();
          }
          const rawAppleArt =
            showEntry.artworkUrl600 ||
            showEntry.artworkUrl100?.replace(
              /\/(\d{2,4})x\1bb(\.[a-z0-9]+)$/i,
              '/600x600bb$2'
            );
          appleArtworkFallback = safeResolveFeedLink(rawAppleArt, targetFeedUrl);
        }
      }
    }
  }

  let feedRes = await fetch(targetFeedUrl.toString(), {
    headers: fetchHeaders,
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  if (!feedRes.ok) {
    throw new Error(
      `Could not load RSS feed (HTTP ${feedRes.status} ${feedRes.statusText}).`
    );
  }

  let finalFeedUrl = assertSafePublicHttpUrl(
    feedRes.url || targetFeedUrl.toString()
  );
  const contentType = (feedRes.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('audio/') || contentType.startsWith('video/')) {
    throw new Error(
      'That URL points directly to a single audio file rather than a multi-episode RSS feed.'
    );
  }

  let xmlText = await feedRes.text();
  let itemBlocks = xmlText.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  let entryBlocks =
    itemBlocks.length === 0
      ? xmlText.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || []
      : [];

  // If the pasted URL was an HTML podcast page, follow its <link rel="alternate" type="application/rss+xml">
  if (itemBlocks.length === 0 && entryBlocks.length === 0) {
    const rssAltMatch =
      xmlText.match(
        /<link[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]+href=["']([^"']+)["']/i
      ) ||
      xmlText.match(
        /<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/(?:rss|atom)\+xml["']/i
      );
    const altFeedUrl = safeResolveFeedLink(rssAltMatch?.[1], finalFeedUrl);
    if (altFeedUrl) {
      const altRes = await fetch(altFeedUrl, {
        headers: fetchHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(25000),
      });
      if (altRes.ok) {
        finalFeedUrl = assertSafePublicHttpUrl(altRes.url || altFeedUrl);
        xmlText = await altRes.text();
        itemBlocks = xmlText.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
        entryBlocks =
          itemBlocks.length === 0
            ? xmlText.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || []
            : [];
      }
    }
  }

  const blocks = itemBlocks.length > 0 ? itemBlocks : entryBlocks;
  const isAtom = itemBlocks.length === 0 && entryBlocks.length > 0;

  if (blocks.length === 0) {
    throw new Error(
      'No RSS episodes (<item> entries) were found at that URL. Check that it is a valid podcast RSS feed URL.'
    );
  }

  const firstBlockIdx = xmlText.search(isAtom ? /<entry[\s>]/i : /<item[\s>]/i);
  const channelHeader = firstBlockIdx > 0 ? xmlText.slice(0, firstBlockIdx) : '';

  const channelTitleMatch = channelHeader.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawShowName = channelTitleMatch?.[1]
    ? decodeFeedEntities(channelTitleMatch[1]).slice(0, 140)
    : '';
  const showName =
    (rawShowName &&
    !isUnresolvedOrGenericShowName(rawShowName, [finalFeedUrl.hostname])
      ? rawShowName
      : appleShowNameFallback) || finalFeedUrl.hostname;

  const channelDescMatch =
    channelHeader.match(/<itunes:summary[^>]*>([\s\S]*?)<\/itunes:summary>/i) ||
    channelHeader.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
    channelHeader.match(/<subtitle[^>]*>([\s\S]*?)<\/subtitle>/i);
  const feedDescription = channelDescMatch?.[1]
    ? decodeFeedEntities(channelDescMatch[1]).slice(0, 260)
    : undefined;

  const itunesImageTag = channelHeader.match(/<itunes:image\b[^>]*>/i)?.[0];
  const mediaThumbTag = channelHeader.match(/<media:thumbnail\b[^>]*>/i)?.[0];
  const channelImageUrlMatch = channelHeader.match(
    /<image\b[^>]*>[\s\S]*?<url[^>]*>([\s\S]*?)<\/url>[\s\S]*?<\/image>/i
  );
  const rawFeedArtwork =
    (itunesImageTag
      ? extractAttr(itunesImageTag, 'href') || extractAttr(itunesImageTag, 'url')
      : undefined) ||
    (channelImageUrlMatch?.[1]
      ? decodeFeedEntities(channelImageUrlMatch[1])
      : undefined) ||
    (mediaThumbTag ? extractAttr(mediaThumbTag, 'url') : undefined);
  const artworkUrl =
    safeResolveFeedLink(rawFeedArtwork, finalFeedUrl) || appleArtworkFallback;

  const seenAudioUrls = new Set<string>();
  const episodes: RssFeedEpisodeCandidate[] = [];
  const MAX_RETURNED_EPISODES = 500;

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx];

    let enclosureTag =
      block.match(/<enclosure\b[^>]*>/i)?.[0] ||
      block.match(/<media:content\b[^>]*>/i)?.[0] ||
      '';
    if (!enclosureTag && isAtom) {
      const atomLinks = block.match(/<link\b[^>]*>/gi) || [];
      enclosureTag =
        atomLinks.find((lnk) =>
          /\brel\s*=\s*["']enclosure["']/i.test(lnk)
        ) || '';
    }

    const rawAudioAttr =
      (enclosureTag
        ? extractAttr(enclosureTag, 'url') || extractAttr(enclosureTag, 'href')
        : undefined) ||
      block.match(
        /<media:content[^>]+url=["']([^"']+)["']/i
      )?.[1];

    const resolvedAudioUrl = safeResolveFeedLink(rawAudioAttr, finalFeedUrl);
    if (!resolvedAudioUrl || seenAudioUrls.has(resolvedAudioUrl)) continue;
    seenAudioUrls.add(resolvedAudioUrl);

    const mimeType = enclosureTag
      ? extractAttr(enclosureTag, 'type')?.trim()
      : undefined;
    const lenRaw = enclosureTag
      ? Number(extractAttr(enclosureTag, 'length'))
      : NaN;
    const byteLength =
      Number.isFinite(lenRaw) && lenRaw > 0 ? lenRaw : undefined;

    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const cleanedTitle = titleMatch?.[1]
      ? decodeFeedEntities(titleMatch[1])
          .replace(/[\x00-\x1f]/g, '')
          .slice(0, 160)
      : '';
    const title = cleanedTitle || `Episode ${idx + 1}`;

    const pubDateMatch =
      block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i) ||
      block.match(/<published[^>]*>([\s\S]*?)<\/published>/i) ||
      block.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i);
    const pubDateRaw = pubDateMatch?.[1]
      ? decodeFeedEntities(pubDateMatch[1])
      : undefined;
    const parsedTime = pubDateRaw ? Date.parse(pubDateRaw) : NaN;
    const publishedAtMs = Number.isFinite(parsedTime) ? parsedTime : undefined;

    const durMatch = block.match(
      /<itunes:duration[^>]*>([\s\S]*?)<\/itunes:duration>/i
    );
    const durationSec = parseItunesDurationToSec(
      durMatch?.[1] ? decodeFeedEntities(durMatch[1]) : undefined
    );
    const durationLabel = durationSec
      ? formatItunesDuration(durationSec)
      : undefined;

    const epNumMatch = block.match(
      /<itunes:episode[^>]*>([\s\S]*?)<\/itunes:episode>/i
    );
    const seasonNumMatch = block.match(
      /<itunes:season[^>]*>([\s\S]*?)<\/itunes:season>/i
    );
    const episodeNumber = epNumMatch?.[1]
      ? decodeFeedEntities(epNumMatch[1]).slice(0, 16)
      : undefined;
    const seasonNumber = seasonNumMatch?.[1]
      ? decodeFeedEntities(seasonNumMatch[1]).slice(0, 16)
      : undefined;

    const summaryMatch =
      block.match(/<itunes:summary[^>]*>([\s\S]*?)<\/itunes:summary>/i) ||
      block.match(/<description[^>]*>([\s\S]*?)<\/description>/i) ||
      block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    const summary = summaryMatch?.[1]
      ? decodeFeedEntities(summaryMatch[1]).slice(0, 200)
      : undefined;

    const guidMatch = block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i);
    const rawGuid = guidMatch?.[1]
      ? decodeFeedEntities(guidMatch[1])
      : resolvedAudioUrl;
    const idHash = crypto
      .createHash('sha1')
      .update(`${idx}:${rawGuid}`)
      .digest('hex')
      .slice(0, 12);

    episodes.push({
      id: `ep-${idx}-${idHash}`,
      title,
      audioUrl: resolvedAudioUrl,
      ...(pubDateRaw ? { pubDate: pubDateRaw } : {}),
      ...(publishedAtMs ? { publishedAtMs } : {}),
      ...(durationSec ? { durationSec } : {}),
      ...(durationLabel ? { durationLabel } : {}),
      ...(episodeNumber ? { episodeNumber } : {}),
      ...(seasonNumber ? { seasonNumber } : {}),
      ...(summary ? { summary } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(byteLength ? { byteLength } : {}),
    });

    if (episodes.length >= MAX_RETURNED_EPISODES) {
      break;
    }
  }

  if (episodes.length === 0) {
    throw new Error(
      'Found RSS items, but none contained a valid public audio enclosure URL.'
    );
  }

  return {
    feedUrl: finalFeedUrl.toString(),
    showName,
    ...(feedDescription ? { feedDescription } : {}),
    ...(artworkUrl ? { artworkUrl } : {}),
    totalItemCount: blocks.length,
    episodes,
  };
}
