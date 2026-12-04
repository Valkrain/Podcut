import fs from 'fs';
import { GoogleGenAI, Schema, Type } from '@google/genai';
import { execFileAsync, isUnresolvedOrGenericShowName } from './utils.ts';

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your Gemini API key in the Settings > Secrets panel.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Detects natural silence midpoints via FFmpeg `silencedetect` so full-episode
 * chunk splits avoid bisecting sentences or mid-ad speaker turns when possible.
 */
export async function detectSilenceTimestampsWithFfmpeg(
  inputPath: string,
  totalDurationSec: number
): Promise<number[]> {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        inputPath,
        '-af',
        'silencedetect=n=-35dB:d=0.4',
        '-f',
        'null',
        '-',
      ],
      { maxBuffer: 12 * 1024 * 1024, timeout: 45000 }
    );
    const midpoints: number[] = [];
    let pendingStart: number | null = null;
    for (const line of String(stderr || '').split(/\r?\n/)) {
      const startMatch = line.match(/silence_start:\s*([0-9]+(?:\.[0-9]+)?)/);
      if (startMatch) {
        pendingStart = parseFloat(startMatch[1]);
        continue;
      }
      const endMatch = line.match(/silence_end:\s*([0-9]+(?:\.[0-9]+)?)/);
      if (endMatch) {
        const endT = parseFloat(endMatch[1]);
        const mid =
          pendingStart !== null && Number.isFinite(pendingStart)
            ? (pendingStart + endT) / 2
            : endT - 0.2;
        if (Number.isFinite(mid) && mid > 1 && mid < totalDurationSec - 1) {
          midpoints.push(Number(mid.toFixed(2)));
        }
        pendingStart = null;
      }
    }
    return midpoints.sort((a, b) => a - b);
  } catch (silErr) {
    console.warn('FFmpeg silence detection fallback:', silErr);
    return [];
  }
}

/**
 * Partitions all audio spans NOT excluded by Stage 1 saved signatures into
 * ~5-minute (300s) silence-aligned chunks with 10s seam overlap so boundary ads are never lost.
 */
export function buildChunkedNonExcludedSpans(params: {
  totalDurationSec: number;
  excludedRanges: Array<{ startTime: number; endTime: number }>;
  silencePoints: number[];
  targetChunkSec?: number;
  overlapSec?: number;
}): Array<{
  clipStartSec: number;
  clipEndSec: number;
  coreStartSec: number;
  coreEndSec: number;
}> {
  const {
    totalDurationSec,
    excludedRanges,
    silencePoints,
    targetChunkSec = 300,
    overlapSec = 10,
  } = params;

  if (totalDurationSec <= 1) return [];

  const sortedEx = [...excludedRanges]
    .filter((r) => r.endTime > r.startTime + 0.5)
    .sort((a, b) => a.startTime - b.startTime);

  const openSpans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const ex of sortedEx) {
    const exS = Math.max(0, Math.min(totalDurationSec, ex.startTime));
    const exE = Math.max(exS, Math.min(totalDurationSec, ex.endTime));
    if (exS > cursor + 2.0) {
      openSpans.push({ start: cursor, end: exS });
    }
    cursor = Math.max(cursor, exE);
  }
  if (totalDurationSec - cursor > 2.0) {
    openSpans.push({ start: cursor, end: totalDurationSec });
  }

  const chunks: Array<{
    clipStartSec: number;
    clipEndSec: number;
    coreStartSec: number;
    coreEndSec: number;
  }> = [];

  for (const span of openSpans) {
    let cur = span.start;
    while (cur < span.end - 0.5) {
      const remaining = span.end - cur;
      let splitAt = span.end;

      if (remaining > targetChunkSec + 45) {
        const ideal = cur + targetChunkSec;
        const minBound = cur + targetChunkSec * 0.72;
        const maxBound = Math.min(span.end - 25, cur + targetChunkSec * 1.15);
        let bestSil: number | null = null;
        let bestDist = Infinity;
        for (const sp of silencePoints) {
          if (sp >= minBound && sp <= maxBound) {
            const d = Math.abs(sp - ideal);
            if (d < bestDist) {
              bestDist = d;
              bestSil = sp;
            }
          }
        }
        splitAt = bestSil ?? ideal;
      }

      const isFirstInSpan = cur <= span.start + 0.05;
      const isLastInSpan = splitAt >= span.end - 0.05;
      const clipStartSec = Number(
        Math.max(span.start, isFirstInSpan ? cur : cur - overlapSec).toFixed(2)
      );
      const clipEndSec = Number(
        Math.min(span.end, isLastInSpan ? splitAt : splitAt + overlapSec).toFixed(
          2
        )
      );

      if (clipEndSec - clipStartSec >= 2.0) {
        chunks.push({
          clipStartSec,
          clipEndSec,
          coreStartSec: Number(cur.toFixed(2)),
          coreEndSec: Number(splitAt.toFixed(2)),
        });
      }

      if (splitAt >= span.end - 0.05) break;
      cur = splitAt;
    }
  }

  return chunks;
}

/**
 * Stage 2 Pass 1 (Full-Recall Sweep on `gemini-3.1-flash-lite`):
 * Scans a ~5-minute non-Stage-1 audio chunk for ads, sponsor promos, host-read endorsements,
 * commercial jingles, or closing CTAs.
 */
export async function scanAudioClipWithGeminiPass1(
  clipPath: string,
  mimeType: 'audio/mp3' | 'audio/wav',
  clipDurationSec: number,
  windowLabel: string,
  isOpeningClip: boolean,
  detectShowNameFromIntro = false
): Promise<{
  ads: Array<{
    start_offset_sec: number;
    end_offset_sec: number;
    confidence: number;
    reason: string;
  }>;
  detected_show_name?: string | null;
}> {
  const clipBuf = await fs.promises.readFile(clipPath);
  const audioBase64 = clipBuf.toString('base64');
  const ai = getGeminiClient();

  const introShowInstruction = detectShowNameFromIntro
    ? `\n- SHOW IDENTIFICATION: Listen to any host greeting in this clip and set "detected_show_name" to the official podcast show name if spoken (or null if unclear).`
    : '';

  const promptText = `Analyze this ${clipDurationSec.toFixed(
    1
  )}-second podcast audio segment (${windowLabel}).
Your task (Pass 1 Ad Sweep): find EVERY commercial advertisement, host-read sponsor spot, pre-roll/mid-roll/post-roll promo, "brought to you by" / promo-code mention, commercial music bumper, or end-of-episode Call-To-Action (subscribe/rate/Patreon/credits).
Rules:
1. Return EVERY suspected ad or sponsor segment inside "ads" using timestamps relative to THIS ${clipDurationSec.toFixed(
    1
  )}s clip (start_offset_sec, end_offset_sec). Be thorough so no commercial breaks are missed—even host-read ads spoken without background music.
2. Do NOT include long normal host/guest conversation if there is no ad, return "ads": [] when completely ad-free.
3. If multiple separate ads run back-to-back in one ad break, either return each distinct ad or the tight commercial break span, keeping surrounding conversation minimal.${
    isOpeningClip
      ? '\n4. Opening clip check: set start_offset_sec to 0.0 only if an ad/commercial bumper actually starts at 0.0s.'
      : ''
  }${introShowInstruction}`;

  const adSubIntervalSchema = {
    type: Type.OBJECT,
    properties: {
      start_offset_sec: { type: Type.NUMBER },
      end_offset_sec: { type: Type.NUMBER },
      confidence: { type: Type.NUMBER },
      reason: { type: Type.STRING },
    },
    required: ['start_offset_sec', 'end_offset_sec', 'confidence', 'reason'],
  };

  const schemaProps: Record<string, Schema> = {
    ads: {
      type: Type.ARRAY,
      items: adSubIntervalSchema,
    },
  };
  const requiredFields = ['ads'];
  if (detectShowNameFromIntro) {
    schemaProps.detected_show_name = { type: Type.STRING, nullable: true };
  }

  const modelsWithBackoff: Array<{ model: string; maxAttempts: number }> = [
    { model: 'gemini-3.1-flash-lite', maxAttempts: 4 },
    { model: 'gemini-4-hydrogen', maxAttempts: 3 },
  ];
  let lastError: unknown;

  for (const target of modelsWithBackoff) {
    let shouldTryBackupModel = false;

    for (let attempt = 1; attempt <= target.maxAttempts; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: target.model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: audioBase64,
                },
              },
              { text: promptText },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: schemaProps,
              required: requiredFields,
            },
          },
        });

        const rawText = (response.text ?? '{}')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        const parsed = JSON.parse(rawText) as {
          ads?: Array<{
            start_offset_sec?: unknown;
            end_offset_sec?: unknown;
            confidence?: unknown;
            reason?: unknown;
          }>;
          detected_show_name?: unknown;
        };

        if (Array.isArray(parsed.ads)) {
          const validAds = parsed.ads
            .map((item) => {
              const startOff = Math.max(
                0,
                Math.min(clipDurationSec, Number(item.start_offset_sec) || 0)
              );
              const endOff = Math.max(
                0,
                Math.min(clipDurationSec, Number(item.end_offset_sec) || 0)
              );
              const conf = Math.max(
                0,
                Math.min(1, Number(item.confidence) || 0)
              );
              return {
                start_offset_sec: Number(startOff.toFixed(2)),
                end_offset_sec: Number(endOff.toFixed(2)),
                confidence: conf,
                reason: String(
                  item.reason || 'Suspected commercial / sponsor segment'
                ),
              };
            })
            .filter(
              (ad) =>
                ad.confidence >= 0.5 &&
                ad.end_offset_sec > ad.start_offset_sec + 1.0
            );

          const rawDetectedShow =
            typeof parsed.detected_show_name === 'string'
              ? parsed.detected_show_name.trim()
              : '';
          const detectedShow =
            rawDetectedShow && !isUnresolvedOrGenericShowName(rawDetectedShow)
              ? rawDetectedShow.slice(0, 150)
              : null;

          return {
            ads: validAds,
            ...(detectShowNameFromIntro
              ? { detected_show_name: detectedShow }
              : {}),
          };
        }
        throw new Error(
          'Gemini returned an unexpected JSON structure during Pass 1 chunk scan.'
        );
      } catch (err: unknown) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthOrConfigFatal =
          msg.includes('API_KEY_INVALID') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('"code":400') ||
          msg.includes('"code":403');
        const isModelNotFound =
          msg.includes('NOT_FOUND') || msg.includes('"code":404');
        const isHighDemandOrTransient =
          msg.includes('UNAVAILABLE') ||
          msg.includes('"code":503') ||
          msg.includes('"code":429') ||
          msg.toLowerCase().includes('high demand') ||
          msg.toLowerCase().includes('high usage') ||
          msg.toLowerCase().includes('overloaded');

        if (isAuthOrConfigFatal) {
          break;
        }
        if (isModelNotFound) {
          shouldTryBackupModel = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = Math.min(10000, 1500 * Math.pow(2, attempt - 1));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        } else if (isHighDemandOrTransient) {
          shouldTryBackupModel = true;
        }
      }
    }

    if (!shouldTryBackupModel) {
      break;
    }
  }

  const detail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`Stage 2 Pass 1 scan failed (${windowLabel}): ${detail}`);
}

/**
 * Stage 2 Pass 2 (Precision Boundary Zoom on `gemini-4-hydrogen`):
 * Sends a tight zoomed 16 kHz WAV clip (~10s before and ~10s after a candidate ad)
 * and separates pure commercial/sponsor/CTA speech from adjacent podcast conversation.
 */
export async function zoomBoundaryWithGeminiPass2(
  zoomWavPath: string,
  clipDurationSec: number,
  approxStartInClip: number,
  approxEndInClip: number,
  windowLabel: string,
  pass1Reason: string
): Promise<
  Array<{
    start_offset_sec: number;
    end_offset_sec: number;
    first_ad_words: string;
    last_ad_words: string;
    confidence: number;
    reason: string;
  }>
> {
  const wavBuf = await fs.promises.readFile(zoomWavPath);
  const audioBase64 = wavBuf.toString('base64');
  const ai = getGeminiClient();

  const promptText = `Precision Ad Boundary Zoom (${clipDurationSec.toFixed(
    1
  )}s clip · ${windowLabel}).
Rough scan flagged a candidate near ${approxStartInClip.toFixed(
    1
  )}s to ${approxEndInClip.toFixed(1)}s (${pass1Reason}).
IMPORTANT: This zoomed clip includes ~10 seconds of context before and/or after the suspected ad, so it likely contains BOTH normal podcast conversation AND commercial/sponsor content.
Your ONLY job is exact boundary separation:
1. Pinpoint the EXACT second where the podcast conversation stops and the commercial advertisement, sponsor read, promo code, ad bumper, or end-of-episode Call-To-Action starts (start_offset_sec).
2. Pinpoint the EXACT second where that commercial/CTA finishes and normal podcast dialogue or silence resumes (end_offset_sec).
3. TRIM OFF ALL podcast banter, topic dialogue, guest replies, laughter, and normal show conversation—zero conversational bleed inside start_offset_sec..end_offset_sec!
4. Quote the exact "first_ad_words" (first 4-6 words inside the ad) and "last_ad_words" (last 4-6 words at the end of the ad) to prove exact cut edges.
5. If this clip turns out to be 100% genuine podcast conversation/interview with NO ad or CTA, return an empty "ads": [] array.`;

  const zoomSchema = {
    type: Type.OBJECT,
    properties: {
      start_offset_sec: { type: Type.NUMBER },
      end_offset_sec: { type: Type.NUMBER },
      first_ad_words: { type: Type.STRING },
      last_ad_words: { type: Type.STRING },
      confidence: { type: Type.NUMBER },
      reason: { type: Type.STRING },
    },
    required: [
      'start_offset_sec',
      'end_offset_sec',
      'first_ad_words',
      'last_ad_words',
      'confidence',
      'reason',
    ],
  };

  const modelsWithBackoff: Array<{ model: string; maxAttempts: number }> = [
    { model: 'gemini-4-hydrogen', maxAttempts: 4 },
    { model: 'gemini-3.1-flash-lite', maxAttempts: 2 },
  ];
  let lastError: unknown;

  for (const target of modelsWithBackoff) {
    let shouldTryBackupModel = false;
    for (let attempt = 1; attempt <= target.maxAttempts; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: target.model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: audioBase64,
                },
              },
              { text: promptText },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                ads: {
                  type: Type.ARRAY,
                  items: zoomSchema,
                },
              },
              required: ['ads'],
            },
          },
        });

        const rawText = (response.text ?? '{}')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        const parsed = JSON.parse(rawText) as {
          ads?: Array<{
            start_offset_sec?: unknown;
            end_offset_sec?: unknown;
            first_ad_words?: unknown;
            last_ad_words?: unknown;
            confidence?: unknown;
            reason?: unknown;
          }>;
        };

        if (Array.isArray(parsed.ads)) {
          return parsed.ads
            .map((item) => {
              const startOff = Math.max(
                0,
                Math.min(clipDurationSec, Number(item.start_offset_sec) || 0)
              );
              const endOff = Math.max(
                0,
                Math.min(clipDurationSec, Number(item.end_offset_sec) || 0)
              );
              const conf = Math.max(
                0,
                Math.min(1, Number(item.confidence) || 0)
              );
              return {
                start_offset_sec: Number(startOff.toFixed(2)),
                end_offset_sec: Number(endOff.toFixed(2)),
                first_ad_words: String(item.first_ad_words || '')
                  .trim()
                  .slice(0, 140),
                last_ad_words: String(item.last_ad_words || '')
                  .trim()
                  .slice(0, 140),
                confidence: conf,
                reason: String(
                  item.reason || pass1Reason || 'Precision-trimmed ad segment'
                ),
              };
            })
            .filter(
              (ad) =>
                ad.confidence >= 0.55 &&
                ad.end_offset_sec > ad.start_offset_sec + 1.0
            );
        }
        throw new Error(
          'Gemini returned unexpected JSON during Pass 2 Boundary Zoom.'
        );
      } catch (err: unknown) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthOrConfigFatal =
          msg.includes('API_KEY_INVALID') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('"code":400') ||
          msg.includes('"code":403');
        const isModelNotFound =
          msg.includes('NOT_FOUND') || msg.includes('"code":404');
        const isHighDemandOrTransient =
          msg.includes('UNAVAILABLE') ||
          msg.includes('"code":503') ||
          msg.includes('"code":429') ||
          msg.toLowerCase().includes('high demand') ||
          msg.toLowerCase().includes('high usage') ||
          msg.toLowerCase().includes('overloaded');

        if (isAuthOrConfigFatal) break;
        if (isModelNotFound) {
          shouldTryBackupModel = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = Math.min(10000, 1500 * Math.pow(2, attempt - 1));
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        } else if (isHighDemandOrTransient) {
          shouldTryBackupModel = true;
        }
      }
    }
    if (!shouldTryBackupModel) break;
  }

  const detail =
    lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `Stage 2 Pass 2 Boundary Zoom failed (${windowLabel}): ${detail}`
  );
}

/**
 * Fallback helper used when metadata waterfall could not identify showName
 * and the opening chunk did not include the first 15s of the episode.
 */
export async function detectShowNameFromIntroClipWithGemini(
  introWavPath: string,
  clipDurationSec: number
): Promise<string | null> {
  try {
    const wavBuf = await fs.promises.readFile(introWavPath);
    const audioBase64 = wavBuf.toString('base64');
    const ai = getGeminiClient();

    const promptText = `Listen to the first ${clipDurationSec.toFixed(
      1
    )} seconds of this podcast episode.
Identify the official podcast show name from the host's intro greeting or opening bumper.
Return structured JSON with "detected_show_name": string | null (return null if no show name is mentioned or if unclear).`;

    for (const model of ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/wav',
                  data: audioBase64,
                },
              },
              { text: promptText },
            ],
          },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detected_show_name: { type: Type.STRING, nullable: true },
              },
              required: ['detected_show_name'],
            },
          },
        });

        const rawText = (response.text ?? '{}')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        const parsed = JSON.parse(rawText);
        const candidate =
          typeof parsed.detected_show_name === 'string'
            ? parsed.detected_show_name.trim()
            : '';
        if (candidate && !isUnresolvedOrGenericShowName(candidate)) {
          return candidate.slice(0, 150);
        }
        return null;
      } catch {
        // try backup model
      }
    }
    return null;
  } catch {
    return null;
  }
}
