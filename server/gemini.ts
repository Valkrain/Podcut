import fs from 'fs';
import { GoogleGenAI, Schema, Type } from '@google/genai';
import type { AiModelMode } from './types.ts';
import {
  hasGroqApiKey,
  scanAudioClipWithGroqPass1,
  zoomBoundaryWithGroqPass2,
} from './groq.ts';
import {
  type AcousticUtteranceSlice,
  buildAcousticUtteranceSlices,
  execFileAsync,
  isUnresolvedOrGenericShowName,
} from './utils.ts';

export function hasGeminiApiKey(): boolean {
  return Boolean((process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim());
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.API_KEY || '').trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please select or add your Gemini API key in the AI Studio Settings > Secrets panel.'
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

const dailyQuotaCooldownUntilMs = new Map<string, number>();

export function parseGeminiRetryAfterMs(msg: string): number | null {
  const jsonMatch = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (jsonMatch) {
    const sec = Number(jsonMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  }
  const textMatch = msg.match(
    /(?:retry|try\s+again)\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+(?:\.\d+)?)(ms|s)/i
  );
  if (textMatch) {
    const h = Number(textMatch[1] || 0);
    const m = Number(textMatch[2] || 0);
    const val = Number(textMatch[3] || 0);
    const unit = (textMatch[4] || 's').toLowerCase();
    const totalMs =
      h * 3600_000 + m * 60_000 + (unit === 'ms' ? val : val * 1000);
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return Math.round(totalMs);
    }
  }
  return null;
}

export function classifyGeminiError(err: unknown): {
  msg: string;
  isAuthOrConfigFatal: boolean;
  isModelNotFound: boolean;
  isDailyQuotaExhausted: boolean;
  isRateLimitOrTransient: boolean;
  retryAfterMs: number | null;
} {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  const isAuthOrConfigFatal =
    msg.includes('API_KEY_INVALID') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('"code":400') ||
    msg.includes('"code":403');
  const isModelNotFound =
    msg.includes('NOT_FOUND') ||
    msg.includes('"code":404') ||
    msg.includes('HTTP 404');
  const retryAfterMs = parseGeminiRetryAfterMs(msg);
  const is429OrQuota =
    msg.includes('"code":429') ||
    msg.includes('HTTP 429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('rate limit') ||
    lower.includes('quota');
  const isDailyQuotaExhausted =
    is429OrQuota &&
    (lower.includes('per day') ||
      lower.includes('perday') ||
      lower.includes('free_tier_requests') ||
      (retryAfterMs !== null && retryAfterMs > 120_000));
  const isRateLimitOrTransient =
    is429OrQuota ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('"code":503') ||
    msg.includes('HTTP 503') ||
    lower.includes('high demand') ||
    lower.includes('high usage') ||
    lower.includes('overloaded');

  return {
    msg,
    isAuthOrConfigFatal,
    isModelNotFound,
    isDailyQuotaExhausted,
    isRateLimitOrTransient,
    retryAfterMs,
  };
}

export function isGeminiModelInDailyCooldown(model: string): boolean {
  const until = dailyQuotaCooldownUntilMs.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    dailyQuotaCooldownUntilMs.delete(model);
    return false;
  }
  return true;
}

export function markGeminiModelDailyCooldown(
  model: string,
  retryAfterMs?: number | null
): void {
  const safeDurationMs =
    retryAfterMs && retryAfterMs > 60_000
      ? Math.min(12 * 3600_000, retryAfterMs)
      : 6 * 3600_000;
  dailyQuotaCooldownUntilMs.set(model, Date.now() + safeDurationMs);
  console.info(
    `[Gemini Quota] ${model} reached daily free-tier limit — failing over to backup model for ${Math.round(
      safeDurationMs / 60_000
    )} min.`
  );
}

export function resolveAvailableGeminiTargets(
  targets: Array<{ model: string; maxAttempts: number }>
): Array<{ model: string; maxAttempts: number }> {
  const available = targets.filter((t) => !isGeminiModelInDailyCooldown(t.model));
  if (available.length > 0) return available;
  return targets.length > 0 ? [{ model: targets[0].model, maxAttempts: 1 }] : [];
}

export function computeGeminiRetryWaitMs(
  errInfo: ReturnType<typeof classifyGeminiError>,
  attempt: number,
  maxWaitMs = 35000
): number {
  if (
    errInfo.retryAfterMs !== null &&
    errInfo.retryAfterMs > 0 &&
    errInfo.retryAfterMs <= maxWaitMs
  ) {
    return Math.min(maxWaitMs, Math.max(2000, errInfo.retryAfterMs + 1200));
  }
  if (errInfo.msg.includes('"code":429') || errInfo.msg.includes('RESOURCE_EXHAUSTED')) {
    return Math.min(maxWaitMs, 6000 * attempt);
  }
  return Math.min(10000, 1500 * Math.pow(2, attempt - 1));
}

function formatRetryWaitNote(retryAfterMs: number | null): string {
  if (!retryAfterMs || retryAfterMs <= 0) return '';
  if (retryAfterMs > 120_000) {
    const totalMins = Math.round(retryAfterMs / 60_000);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return hrs > 0 ? `resets in ~${hrs}h ${mins}m` : `resets in ~${mins}m`;
  }
  return `retry in ~${Math.max(1, Math.round(retryAfterMs / 1000))}s`;
}

export function summarizeGeminiAttemptFailure(model: string, err: unknown): string {
  const errInfo = classifyGeminiError(err);
  const lower = errInfo.msg.toLowerCase();
  const waitNote = formatRetryWaitNote(errInfo.retryAfterMs);
  const limitMatch = errInfo.msg.match(/"quotaValue"\s*:\s*"([^"]+)"|limit[:\s]+(\d+)/i);
  const limitVal = limitMatch?.[1] || limitMatch?.[2] || '';

  if (errInfo.isAuthOrConfigFatal) {
    return `${model}: API key or permission error`;
  }
  if (errInfo.isModelNotFound) {
    return `${model}: model unavailable (404 NOT_FOUND)`;
  }
  if (lower.includes('request too large')) {
    return `${model}: prompt exceeded model per-request token limit${
      limitVal ? ` (limit ${limitVal})` : ''
    }`;
  }
  if (errInfo.isDailyQuotaExhausted) {
    const details = [limitVal ? `limit ${limitVal}/day` : 'daily free-tier limit', waitNote]
      .filter(Boolean)
      .join(', ');
    return `${model}: daily quota exhausted (${details})`;
  }
  if (
    errInfo.msg.includes('"code":429') ||
    errInfo.msg.includes('HTTP 429') ||
    errInfo.msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    const isTokenLimit =
      lower.includes('token') ||
      lower.includes('tpm') ||
      lower.includes('input_token');
    const kind = isTokenLimit
      ? 'per-minute token limit'
      : 'per-minute rate/quota limit';
    const details = [limitVal ? `limit ${limitVal}` : '', waitNote]
      .filter(Boolean)
      .join(', ');
    return `${model}: ${kind}${details ? ` (${details})` : ''}`;
  }
  if (errInfo.isRateLimitOrTransient) {
    return `${model}: temporary high demand / unavailable`;
  }
  return `${model}: ${errInfo.msg.slice(0, 140)}`;
}

export function buildCombinedGeminiFailureMessage(
  failures: Array<{ model: string; error: unknown }>
): string {
  const seenModels = new Set<string>();
  const parts: string[] = [];
  for (const entry of failures) {
    if (seenModels.has(entry.model)) continue;
    seenModels.add(entry.model);
    parts.push(summarizeGeminiAttemptFailure(entry.model, entry.error));
  }
  if (parts.length === 0) return 'Unknown Gemini error.';
  return `[Models tried] ${parts.join(' · ')}`;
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
 * ~5-minute (300s) silence-aligned chunks with 25s seam overlap so mid-roll ads near seams are never missed.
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
    overlapSec = 25,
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
  detectShowNameFromIntro = false,
  aiModelMode: AiModelMode = 'balanced'
): Promise<{
  ads: Array<{
    start_offset_sec: number;
    end_offset_sec: number;
    confidence: number;
    reason: string;
  }>;
  detected_show_name?: string | null;
}> {
  const modelFailures: Array<{ model: string; error: unknown }> = [];

  if (aiModelMode === 'groq' && hasGroqApiKey()) {
    try {
      return await scanAudioClipWithGroqPass1(
        clipPath,
        mimeType,
        clipDurationSec,
        windowLabel,
        isOpeningClip,
        detectShowNameFromIntro,
        modelFailures
      );
    } catch (groqErr) {
      if (!hasGeminiApiKey()) {
        const detail =
          modelFailures.length > 0
            ? buildCombinedGeminiFailureMessage(modelFailures)
            : groqErr instanceof Error
            ? groqErr.message
            : String(groqErr);
        throw new Error(`Stage 2 Pass 1 scan failed (${windowLabel}): ${detail}`);
      }
    }
  }

  const clipBuf = await fs.promises.readFile(clipPath);
  const audioBase64 = clipBuf.toString('base64');
  const ai = getGeminiClient();

  const introShowInstruction = detectShowNameFromIntro
    ? `\n- SHOW IDENTIFICATION: Listen to any host greeting in this clip and set "detected_show_name" to the official podcast show name if spoken (or null if unclear).`
    : '';

  const promptText = `Analyze this ${clipDurationSec.toFixed(
    1
  )}-second podcast audio segment (${windowLabel}).
Your task (Pass 1 Ad Sweep): find EVERY commercial advertisement, host-read sponsor spot, pre-roll/mid-roll/post-roll promo, "brought to you by" / promo-code / sponsor-URL mention, commercial music bumper, or end-of-episode Call-To-Action (subscribe/rate/Patreon/credits).
Rules:
1. Return EVERY suspected ad or sponsor segment inside "ads" using timestamps relative to THIS ${clipDurationSec.toFixed(
    1
  )}s clip (start_offset_sec, end_offset_sec).
2. MINIMUM 10-SECOND DURATION (IGNORE SHORT BANTER / JOKES / ROLEPLAY): Every real ad or sponsor segment is at least 10 seconds long (typically 15–90 seconds). NEVER flag brief (< 10 second) jokes, casual brand name-drops, pop-culture references, or in-character RPG/story dialogue (such as character names, game items, dice rolls, or comedic tangents) as an ad!
3. MID-ROLL & HOST-READ VIGILANCE: Mid-episode ads often lack background music or appear suddenly mid-conversation—watch closely for genuine multi-sentence product/service pitches (10+ seconds), transition phrases ("we'll be right back", "quick break", "thanks to [Brand]"), promo URLs/codes ("go to ... dot com"), second-person calls to action ("try it today"), or abrupt mic/EQ/loudness shifts from dynamically inserted ads.
4. Do NOT include normal host/guest conversation if there is no ad; return "ads": [] when completely ad-free.
5. If multiple separate ads run back-to-back in one ad break, either return each distinct ad (>= 10s each) or the full commercial break span, keeping surrounding conversation minimal.${
    isOpeningClip
      ? '\n6. Opening clip check: set start_offset_sec to 0.0 only if an ad/commercial bumper actually starts at 0.0s.'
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

  const modelsWithBackoff = resolveAvailableGeminiTargets([
    { model: 'gemini-3.1-flash-lite', maxAttempts: 4 },
    { model: 'gemini-4-hydrogen', maxAttempts: 2 },
  ]);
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
                ad.end_offset_sec - ad.start_offset_sec >= 10.0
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
        modelFailures.push({ model: target.model, error: err });
        const errInfo = classifyGeminiError(err);

        if (errInfo.isAuthOrConfigFatal) {
          break;
        }
        if (errInfo.isModelNotFound) {
          shouldTryBackupModel = true;
          break;
        }
        if (errInfo.isDailyQuotaExhausted) {
          markGeminiModelDailyCooldown(target.model, errInfo.retryAfterMs);
          shouldTryBackupModel = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = computeGeminiRetryWaitMs(errInfo, attempt, 35000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        } else if (errInfo.isRateLimitOrTransient) {
          shouldTryBackupModel = true;
        }
      }
    }

    if (!shouldTryBackupModel) {
      break;
    }
  }

  if (aiModelMode !== 'groq' && hasGroqApiKey()) {
    try {
      console.info(
        `[Stage 2 Fallback] Gemini models exhausted on Pass 1 (${windowLabel}) — failing over to Groq Whisper + Llama.`
      );
      return await scanAudioClipWithGroqPass1(
        clipPath,
        mimeType,
        clipDurationSec,
        windowLabel,
        isOpeningClip,
        detectShowNameFromIntro,
        modelFailures
      );
    } catch (groqErr) {
      lastError = groqErr;
    }
  }

  const detail =
    modelFailures.length > 0
      ? buildCombinedGeminiFailureMessage(modelFailures)
      : lastError instanceof Error
      ? lastError.message
      : String(lastError);
  throw new Error(`Stage 2 Pass 1 scan failed (${windowLabel}): ${detail}`);
}

export interface Pass2ZoomedSpot {
  start_offset_sec: number;
  end_offset_sec: number;
  sponsor_or_spot_label: string;
  spot_type: 'spoken-ad' | 'ad-bumper' | 'closing-cta';
  before_ad_words: string;
  first_ad_words: string;
  last_ad_words: string;
  after_ad_words: string;
  confidence: number;
  reason: string;
}

/**
 * Stage 2 Pass 2A (Spot Separation & Bumper/Segue Boundary Zoom on `gemini-4-hydrogen`):
 * Sends a zoomed 16 kHz WAV clip (~10s before and ~10s after a candidate ad region)
 * to separate back-to-back spots, strip commercial ad bumpers, and preserve spoken host segues.
 */
export async function zoomBoundaryWithGeminiPass2(
  zoomWavPath: string,
  clipDurationSec: number,
  approxStartInClip: number,
  approxEndInClip: number,
  windowLabel: string,
  pass1Reason: string,
  aiModelMode: AiModelMode = 'balanced'
): Promise<Pass2ZoomedSpot[]> {
  const modelFailures: Array<{ model: string; error: unknown }> = [];

  if (aiModelMode === 'groq' && hasGroqApiKey()) {
    try {
      return await zoomBoundaryWithGroqPass2(
        zoomWavPath,
        clipDurationSec,
        approxStartInClip,
        approxEndInClip,
        windowLabel,
        pass1Reason,
        modelFailures
      );
    } catch (groqErr) {
      if (!hasGeminiApiKey()) {
        const detail =
          modelFailures.length > 0
            ? buildCombinedGeminiFailureMessage(modelFailures)
            : groqErr instanceof Error
            ? groqErr.message
            : String(groqErr);
        throw new Error(
          `Stage 2 Pass 2 Boundary Zoom failed (${windowLabel}): ${detail}`
        );
      }
    }
  }

  const wavBuf = await fs.promises.readFile(zoomWavPath);
  const audioBase64 = wavBuf.toString('base64');
  const ai = getGeminiClient();

  const promptText = `Precision Ad Boundary & Spot Separation Zoom (${clipDurationSec.toFixed(
    1
  )}s clip · ${windowLabel}).
Rough scan flagged a candidate near ${approxStartInClip.toFixed(
    1
  )}s to ${approxEndInClip.toFixed(1)}s (${pass1Reason}).
IMPORTANT: This zoomed clip includes surrounding context before and/or after the suspected ad break, so it may contain BOTH normal podcast conversation AND one or more commercials.
Follow these strict editorial rules:
1. SPLIT BACK-TO-BACK SPOTS: If multiple distinct commercials or sponsors run back-to-back inside this break (e.g., Sponsor A followed by Sponsor B, or a commercial bumper followed by a sponsor read), return EACH distinct spot as its own separate ordered item in "ads" with non-overlapping start_offset_sec..end_offset_sec and a clear "sponsor_or_spot_label" (e.g. "Squarespace", "BetterHelp", "Ad Break Music Bumper"). Never drop a second back-to-back ad!
2. COMPLETE HOST-READ AD COVERAGE (DO NOT WAIT FOR BRAND NAME): Host-read ads frequently begin with a 10–25 second host setup, skit, personal anecdote, or problem-hook BEFORE the sponsor's brand name is first spoken, and often continue with extra talking points, promo-code reminders, or disclaimers after the first URL. Include the ENTIRE host-read ad from the very first sentence of the ad setup/hook to the very last word of the sponsor pitch — never start the cut 15–25s late just because the brand name wasn't mentioned in the opening hook!
3. EPISODE OPENING (0.0s) PRE-ROLL RULE: When this clip starts at 0:00 of the episode and begins inside a pre-roll commercial or host-read sponsor ad, set start_offset_sec to 0.0 so no opening ad seconds are left behind at the start of the file.
4. STRIP COMMERCIAL AD BUMPERS, KEEP SPOKEN HOST SEGUES:
   - DO INCLUDE commercial music bumpers, ad-break stingers, or network chime beds ("spot_type": "ad-bumper") inside "ads" so they get cleanly stripped.
   - DO NOT INCLUDE brief spoken host transition sentences like "We'll be right back after a quick break" or "Welcome back to the show" inside start_offset_sec..end_offset_sec.
5. ZERO CONVERSATION BLEED: Trim off genuine episode story/interview/gameplay conversation outside the ad break.
6. QUOTE FLANKING ANCHORS FOR EVERY SPOT:
   - "before_ad_words": last 4-6 words spoken right BEFORE this spot begins (or "[silence]" / "[start of clip]" / "[previous ad]").
   - "first_ad_words": exact first 4-6 words (or sound cue like "[upbeat ad jingle]") INSIDE this spot.
   - "last_ad_words": exact last 4-6 words (or sound cue) at the very end of this spot.
   - "after_ad_words": first 4-6 words spoken right AFTER this spot ends (or "[silence]" / "[end of clip]" / "[next ad]").
7. Set "spot_type" to "spoken-ad" (normal sponsor read or dynamically inserted commercial), "ad-bumper" (ad-break music stinger/chime), or "closing-cta" (subscribe/rate/Patreon outro).
8. MINIMUM 10-SECOND AD FLOOR (NO SHORT BANTER): Every returned spot MUST be at least 10 seconds long (end_offset_sec - start_offset_sec >= 10.0). Never flag brief (< 10s) jokes, casual brand mentions, or in-character roleplay/gameplay banter as an ad. If this clip turns out to be podcast conversation, jokes, or banter with NO real >= 10s ad or CTA, return an empty "ads": [] array.`;

  const zoomSchema = {
    type: Type.OBJECT,
    properties: {
      start_offset_sec: { type: Type.NUMBER },
      end_offset_sec: { type: Type.NUMBER },
      sponsor_or_spot_label: { type: Type.STRING },
      spot_type: {
        type: Type.STRING,
        enum: ['spoken-ad', 'ad-bumper', 'closing-cta'],
      },
      before_ad_words: { type: Type.STRING },
      first_ad_words: { type: Type.STRING },
      last_ad_words: { type: Type.STRING },
      after_ad_words: { type: Type.STRING },
      confidence: { type: Type.NUMBER },
      reason: { type: Type.STRING },
    },
    required: [
      'start_offset_sec',
      'end_offset_sec',
      'sponsor_or_spot_label',
      'spot_type',
      'before_ad_words',
      'first_ad_words',
      'last_ad_words',
      'after_ad_words',
      'confidence',
      'reason',
    ],
  };

  const modelsWithBackoff = resolveAvailableGeminiTargets(
    aiModelMode === 'flash-lite' || aiModelMode === 'groq'
      ? [
          { model: 'gemini-3.1-flash-lite', maxAttempts: 4 },
          { model: 'gemini-4-hydrogen', maxAttempts: 1 },
        ]
      : [
          { model: 'gemini-4-hydrogen', maxAttempts: 3 },
          { model: 'gemini-3.1-flash-lite', maxAttempts: 3 },
        ]
  );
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
            sponsor_or_spot_label?: unknown;
            spot_type?: unknown;
            before_ad_words?: unknown;
            first_ad_words?: unknown;
            last_ad_words?: unknown;
            after_ad_words?: unknown;
            confidence?: unknown;
            reason?: unknown;
          }>;
        };

        if (Array.isArray(parsed.ads)) {
          return parsed.ads
            .map((item): Pass2ZoomedSpot => {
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
              const rawType = String(item.spot_type || 'spoken-ad').trim();
              const spotType: 'spoken-ad' | 'ad-bumper' | 'closing-cta' =
                rawType === 'ad-bumper' || rawType === 'closing-cta'
                  ? rawType
                  : 'spoken-ad';
              return {
                start_offset_sec: Number(startOff.toFixed(2)),
                end_offset_sec: Number(endOff.toFixed(2)),
                sponsor_or_spot_label: String(item.sponsor_or_spot_label || '')
                  .trim()
                  .slice(0, 80),
                spot_type: spotType,
                before_ad_words: String(item.before_ad_words || '')
                  .trim()
                  .slice(0, 140),
                first_ad_words: String(item.first_ad_words || '')
                  .trim()
                  .slice(0, 140),
                last_ad_words: String(item.last_ad_words || '')
                  .trim()
                  .slice(0, 140),
                after_ad_words: String(item.after_ad_words || '')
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
                ad.end_offset_sec - ad.start_offset_sec >= 10.0
            )
            .sort((a, b) => a.start_offset_sec - b.start_offset_sec);
        }
        throw new Error(
          'Gemini returned unexpected JSON during Pass 2 Boundary Zoom.'
        );
      } catch (err: unknown) {
        lastError = err;
        modelFailures.push({ model: target.model, error: err });
        const errInfo = classifyGeminiError(err);

        if (errInfo.isAuthOrConfigFatal) break;
        if (errInfo.isModelNotFound) {
          shouldTryBackupModel = true;
          break;
        }
        if (errInfo.isDailyQuotaExhausted) {
          markGeminiModelDailyCooldown(target.model, errInfo.retryAfterMs);
          shouldTryBackupModel = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = computeGeminiRetryWaitMs(errInfo, attempt, 35000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        } else if (errInfo.isRateLimitOrTransient) {
          shouldTryBackupModel = true;
        }
      }
    }
    if (!shouldTryBackupModel) break;
  }

  if (aiModelMode !== 'groq' && hasGroqApiKey()) {
    try {
      console.info(
        `[Stage 2 Fallback] Gemini models exhausted on Pass 2 Zoom (${windowLabel}) — failing over to Groq Whisper + Llama.`
      );
      return await zoomBoundaryWithGroqPass2(
        zoomWavPath,
        clipDurationSec,
        approxStartInClip,
        approxEndInClip,
        windowLabel,
        pass1Reason,
        modelFailures
      );
    } catch (groqErr) {
      lastError = groqErr;
    }
  }

  const detail =
    modelFailures.length > 0
      ? buildCombinedGeminiFailureMessage(modelFailures)
      : lastError instanceof Error
      ? lastError.message
      : String(lastError);
  throw new Error(
    `Stage 2 Pass 2 Boundary Zoom failed (${windowLabel}): ${detail}`
  );
}

export type EdgeTransitionType =
  | 'clean-pause'
  | 'tight-speech'
  | 'host-segue-adjacent'
  | 'back-to-back-ad';

export type UtteranceClass =
  | 'conversation'
  | 'ad'
  | 'other-ad'
  | 'silence'
  | 'mixed';

interface ClassifiedUtterance {
  clipIndex: number;
  label: UtteranceClass;
  isHostSegue: boolean;
  transcript: string;
}

export interface UtteranceEdgeRefinementResult {
  boundarySec: number; // exact sample-aligned offset inside the edge WAV clip
  needsExpansion: boolean; // true if ad still runs past the outer boundary of this clip
  transitionType: EdgeTransitionType;
  edgeQuality: 'clean-pause' | 'tight-review';
  keptHostWords: string;
  adEdgeWords: string;
  edgeNote: string;
  adDetectedInWindow: boolean;
}

async function classifyUtteranceSlicesWithGemini(params: {
  ai: GoogleGenAI;
  slices: AcousticUtteranceSlice[];
  edge: 'start' | 'end';
  sponsorLabel: string;
  adjacentSpotLabel?: string;
  windowLabel: string;
  isSubSlicePass: boolean;
  aiModelMode?: AiModelMode;
}): Promise<ClassifiedUtterance[] | null> {
  const {
    ai,
    slices,
    edge,
    sponsorLabel,
    adjacentSpotLabel,
    windowLabel,
    isSubSlicePass,
    aiModelMode = 'balanced',
  } = params;

  if (slices.length === 0) return null;

  const adjacentHint = adjacentSpotLabel
    ? `\n- Note: Another separate commercial spot ("${adjacentSpotLabel}") sits right next to "${sponsorLabel}". Label audio belonging to that OTHER commercial as "other-ad", and audio belonging to "${sponsorLabel}" as "ad".`
    : '';

  const introText = `Audio Edge Precision Classifier (${
    isSubSlicePass ? 'Sub-Second Micro-Zoom · ' : ''
  }${edge.toUpperCase()} edge of "${sponsorLabel || 'commercial spot'}" · ${windowLabel}).
The audio window has been cut at real acoustic pauses into ${
    slices.length
  } short, sequential clips: CLIP 1 through CLIP ${slices.length}.
Listen to EVERY clip in order and classify EACH clip strictly as ONE of:
- "conversation": Genuine episode narrative/interview/gameplay dialogue OR a brief spoken transition sentence right outside the break like "We'll be right back after a quick break" or "Welcome back to the show".
- "ad": Commercial advertisement, host-read sponsor pitch (INCLUDING the host's 10–25s opening ad anecdote, skit, or problem-setup sentences before "${
    sponsorLabel || 'the sponsor'
  }" is named by brand, as well as closing promo-code/URL/disclaimer sentences), commercial ad-break music bumper/stinger, or closing CTA.
- "other-ad": A clearly separate, different sponsor/commercial running back-to-back next to this spot.
- "silence": Pure silence or quiet room tone with no speech or commercial music.
- "mixed": ONLY when THIS SINGLE CLIP literally contains BOTH genuine episode conversation AND commercial ad/bumper inside the SAME clip!

CRITICAL RULES:
1. HOST-READ AD ANECDOTES ARE "ad": In host-read ads, the podcast hosts speak in their normal voices and often spend 10–25 seconds setting up a scenario or joke before saying "${
    sponsorLabel || 'the brand name'
  }". Those host-spoken ad setup/pitch clips MUST be labeled "ad", NOT "conversation"!
2. NEVER classify genuine episode story/interview/gameplay dialogue as "ad". If genuine episode dialogue appears in a clip alongside an ad, label that clip "mixed".
3. Commercial ad-break music bumpers/stingers with NO episode conversation MUST be labeled "ad".
4. Transcribe the exact spoken words (or sound cue like "[ad music bumper]" / "[silence]") in "transcript" for every clip.
5. Set "is_host_segue": true only if the clip is a brief transition sentence like "we'll be right back" or "welcome back".${adjacentHint}`;

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [{ text: introText }];

  for (const sl of slices) {
    parts.push({
      text: `CLIP ${sl.index} (${sl.startSec.toFixed(2)}s–${sl.endSec.toFixed(
        2
      )}s, dur ${(sl.endSec - sl.startSec).toFixed(2)}s):`,
    });
    parts.push({
      inlineData: {
        mimeType: 'audio/wav',
        data: sl.wavBase64,
      },
    });
  }

  parts.push({
    text: `Return JSON with "clips" containing EXACTLY ${slices.length} entries for clip_index 1..${slices.length}.`,
  });

  const clipSchema = {
    type: Type.OBJECT,
    properties: {
      clip_index: { type: Type.INTEGER },
      label: {
        type: Type.STRING,
        enum: ['conversation', 'ad', 'other-ad', 'silence', 'mixed'],
      },
      is_host_segue: { type: Type.BOOLEAN },
      transcript: { type: Type.STRING },
    },
    required: ['clip_index', 'label', 'is_host_segue', 'transcript'],
  };

  const modelsWithBackoff = resolveAvailableGeminiTargets(
    aiModelMode === 'flash-lite'
      ? [
          { model: 'gemini-3.1-flash-lite', maxAttempts: 3 },
          { model: 'gemini-4-hydrogen', maxAttempts: 1 },
        ]
      : [
          { model: 'gemini-4-hydrogen', maxAttempts: 2 },
          { model: 'gemini-3.1-flash-lite', maxAttempts: 3 },
        ]
  );

  for (const target of modelsWithBackoff) {
    let shouldTryBackup = false;
    for (let attempt = 1; attempt <= target.maxAttempts; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: target.model,
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                clips: {
                  type: Type.ARRAY,
                  items: clipSchema,
                },
              },
              required: ['clips'],
            },
          },
        });

        const rawText = (response.text ?? '{}')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        const parsed = JSON.parse(rawText) as {
          clips?: Array<{
            clip_index?: unknown;
            label?: unknown;
            is_host_segue?: unknown;
            transcript?: unknown;
          }>;
        };

        if (!Array.isArray(parsed.clips) || parsed.clips.length === 0) {
          throw new Error('Empty clips array from utterance classifier.');
        }

        const byIdx = new Map<number, ClassifiedUtterance>();
        for (const c of parsed.clips) {
          const ci = Math.round(Number(c.clip_index));
          if (ci < 1 || ci > slices.length) continue;
          const rawLab = String(c.label || 'conversation').trim();
          const label: UtteranceClass =
            rawLab === 'ad' ||
            rawLab === 'other-ad' ||
            rawLab === 'silence' ||
            rawLab === 'mixed'
              ? rawLab
              : 'conversation';
          byIdx.set(ci, {
            clipIndex: ci,
            label,
            isHostSegue: Boolean(c.is_host_segue),
            transcript: String(c.transcript || '')
              .trim()
              .slice(0, 140),
          });
        }

        // Build complete ordered array 1..slices.length (safe default: 'conversation')
        const ordered: ClassifiedUtterance[] = slices.map((sl) => {
          return (
            byIdx.get(sl.index) || {
              clipIndex: sl.index,
              label: 'conversation',
              isHostSegue: false,
              transcript: '',
            }
          );
        });
        return ordered;
      } catch (err: unknown) {
        const errInfo = classifyGeminiError(err);

        if (errInfo.isAuthOrConfigFatal) return null;
        if (errInfo.isModelNotFound) {
          shouldTryBackup = true;
          break;
        }
        if (errInfo.isDailyQuotaExhausted) {
          markGeminiModelDailyCooldown(target.model, errInfo.retryAfterMs);
          shouldTryBackup = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = computeGeminiRetryWaitMs(errInfo, attempt, 25000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        } else if (errInfo.isRateLimitOrTransient) {
          shouldTryBackup = true;
        }
      }
    }
    if (!shouldTryBackup) break;
  }
  return null;
}

/**
 * Stage 2 Pass 2B (Zero-Drift Utterance-Sliced Edge Refinement on `gemini-4-hydrogen`):
 * Cuts the ~20s 16 kHz mono WAV edge window strictly at DSP-measured PCM silence valleys,
 * sends all discrete clips as interleaved audio parts in ONE Gemini call so Gemini NEVER
 * guesses wall-clock timestamps, and automatically micro-zooms any 'mixed' seam clip down
 * to ~0.45s sub-slices.
 */
export async function refineAdEdgeByUtterancesWithGemini(params: {
  edge: 'start' | 'end';
  edgeWavPath: string;
  clipDurationSec: number;
  roughBoundaryInClipSec: number;
  sponsorLabel: string;
  adjacentSpotLabel?: string;
  windowLabel: string;
  aiModelMode?: AiModelMode;
}): Promise<UtteranceEdgeRefinementResult | null> {
  const {
    edge,
    edgeWavPath,
    clipDurationSec,
    roughBoundaryInClipSec,
    sponsorLabel,
    adjacentSpotLabel,
    windowLabel,
    aiModelMode = 'balanced',
  } = params;

  if (aiModelMode === 'groq') {
    // Groq Pass 2A + local PCM micro-silence snapping already aligns boundaries without Gemini calls
    return null;
  }

  try {
    const wavBuf = await fs.promises.readFile(edgeWavPath);
    const ai = getGeminiClient();

    const slices = buildAcousticUtteranceSlices(
      wavBuf,
      16000,
      clipDurationSec,
      {
        minPauseSec: 0.11,
        minSliceSec: 0.65,
        maxSliceSec: 3.4,
        maxSlices: 12,
      }
    );
    if (slices.length === 0) return null;

    const classified = await classifyUtteranceSlicesWithGemini({
      ai,
      slices,
      edge,
      sponsorLabel,
      adjacentSpotLabel,
      windowLabel,
      isSubSlicePass: false,
      aiModelMode,
    });
    if (!classified || classified.length !== slices.length) return null;

    // Locate the anchor 'ad' clip closest to the expected ad side of roughBoundaryInClipSec
    const adIndices: number[] = [];
    for (let i = 0; i < classified.length; i++) {
      if (classified[i].label === 'ad') adIndices.push(i);
    }

    if (adIndices.length === 0) {
      // Check if any clip was 'mixed' near the rough boundary
      const mixedIdx = classified.findIndex((c) => c.label === 'mixed');
      if (mixedIdx < 0) {
        return {
          boundarySec: roughBoundaryInClipSec,
          needsExpansion: false,
          transitionType: 'clean-pause',
          edgeQuality: 'tight-review',
          keptHostWords: '',
          adEdgeWords: '',
          edgeNote:
            'No clear ad speech found in edge window — please verify cut bounds',
          adDetectedInWindow: false,
        };
      }
      adIndices.push(mixedIdx);
    }

    // Choose anchor ad clip biased toward the interior of the ad
    let anchorIdx = adIndices[0];
    let bestAnchorScore = Infinity;
    for (const idx of adIndices) {
      const mid = (slices[idx].startSec + slices[idx].endSec) / 2;
      const sidePenalty =
        edge === 'start'
          ? mid < roughBoundaryInClipSec - 2.0
            ? 2.0
            : 0
          : mid > roughBoundaryInClipSec + 2.0
          ? 2.0
          : 0;
      const dist = Math.abs(mid - roughBoundaryInClipSec) + sidePenalty;
      if (dist < bestAnchorScore) {
        bestAnchorScore = dist;
        anchorIdx = idx;
      }
    }

    if (edge === 'start') {
      // Walk leftward across contiguous 'ad' and 'silence' clips to find the TRUE opening of the ad
      let firstAdIdx = anchorIdx;
      let cursor = anchorIdx - 1;
      while (cursor >= 0) {
        const lab = classified[cursor].label;
        if (lab === 'ad') {
          firstAdIdx = cursor;
          cursor--;
        } else if (lab === 'silence') {
          cursor--;
        } else {
          break;
        }
      }

      // Check if the ad was already playing at the very beginning of the 20s window
      const hasNonAdBefore = classified
        .slice(0, firstAdIdx)
        .some((c) => c.label !== 'silence');
      if (!hasNonAdBefore) {
        return {
          boundarySec: slices[firstAdIdx].startSec,
          needsExpansion: true,
          transitionType: 'clean-pause',
          edgeQuality: 'clean-pause',
          keptHostWords: '',
          adEdgeWords: classified[firstAdIdx].transcript,
          edgeNote: 'Ad already playing at window start — expanding earlier',
          adDetectedInWindow: true,
        };
      }

      // Find the immediately preceding non-silence clip
      let prevIdx = firstAdIdx - 1;
      while (prevIdx >= 0 && classified[prevIdx].label === 'silence') {
        prevIdx--;
      }

      const prevClip = prevIdx >= 0 ? classified[prevIdx] : null;
      const prevSlice = prevIdx >= 0 ? slices[prevIdx] : null;
      const firstAdSlice = slices[firstAdIdx];
      const firstAdClass = classified[firstAdIdx];

      // CASE 1: Immediately preceding clip is 'mixed' -> micro-sub-slice THAT clip down to ~0.45s!
      if (prevClip && prevSlice && prevClip.label === 'mixed') {
        const subSlices = buildAcousticUtteranceSlices(
          wavBuf,
          16000,
          clipDurationSec,
          {
            rangeStartSec: prevSlice.startSec,
            rangeEndSec: prevSlice.endSec,
            minPauseSec: 0.04,
            minSliceSec: 0.35,
            maxSliceSec: 0.65,
            maxSlices: 8,
          }
        );

        let refinedSec = firstAdSlice.startSec;
        let keptWords = prevClip.transcript;
        let adWords = firstAdClass.transcript;

        if (subSlices.length >= 2) {
          const subClassified = await classifyUtteranceSlicesWithGemini({
            ai,
            slices: subSlices,
            edge: 'start',
            sponsorLabel,
            adjacentSpotLabel,
            windowLabel: `${windowLabel} · sub-zoom`,
            isSubSlicePass: true,
            aiModelMode,
          });
          if (subClassified && subClassified.length === subSlices.length) {
            // Protect conversation: cut ONLY starting at the first pure 'ad' sub-slice AFTER all 'conversation'/'mixed' sub-slices
            let lastUnsafeSub = -1;
            for (let k = 0; k < subClassified.length; k++) {
              if (
                subClassified[k].label === 'conversation' ||
                subClassified[k].label === 'mixed' ||
                subClassified[k].label === 'other-ad'
              ) {
                lastUnsafeSub = k;
              }
            }
            const firstSafeAdSub = subClassified.findIndex(
              (c, k) => k > lastUnsafeSub && c.label === 'ad'
            );
            if (firstSafeAdSub >= 0) {
              refinedSec = subSlices[firstSafeAdSub].startSec;
              if (lastUnsafeSub >= 0 && subClassified[lastUnsafeSub].transcript) {
                keptWords = subClassified[lastUnsafeSub].transcript;
              }
              if (subClassified[firstSafeAdSub].transcript) {
                adWords = subClassified[firstSafeAdSub].transcript;
              }
            } else {
              // Mixed clip still had speech at its very end -> start cut cleanly at next full ad clip
              refinedSec = firstAdSlice.startSec;
            }
          }
        }

        return {
          boundarySec: Number(refinedSec.toFixed(3)),
          needsExpansion: false,
          transitionType: 'tight-speech',
          edgeQuality: 'tight-review',
          keptHostWords: keptWords,
          adEdgeWords: adWords,
          edgeNote:
            'Tight transition — host speech met ad without pause; zoomed to 0.5s slices (verify join)',
          adDetectedInWindow: true,
        };
      }

      // CASE 2: Clean boundary separated by a measured PCM pause (or silence clip)
      let boundarySec = firstAdSlice.startSec;
      const hadSilenceClipBetween = prevIdx < firstAdIdx - 1;
      if (hadSilenceClipBetween && prevSlice) {
        // Place cut safely after host speech finishes and just before ad begins
        boundarySec = Math.min(
          firstAdSlice.startSec,
          Math.max(prevSlice.endSec + 0.06, firstAdSlice.startSec - 0.04)
        );
      } else if (firstAdSlice.leadingPauseDurSec >= 0.14) {
        // Inside the real PCM pause: bias slightly toward ad side so host trailing syllable is 100% safe
        boundarySec = Math.min(
          firstAdSlice.leadingPauseEndSec - 0.03,
          firstAdSlice.startSec + 0.03
        );
      }

      const isBackToBack = prevClip?.label === 'other-ad';
      const isHostSegue = Boolean(prevClip?.isHostSegue);
      const hasCleanPause =
        hadSilenceClipBetween || firstAdSlice.leadingPauseDurSec >= 0.14;

      const transitionType: EdgeTransitionType = isBackToBack
        ? 'back-to-back-ad'
        : isHostSegue
        ? 'host-segue-adjacent'
        : hasCleanPause
        ? 'clean-pause'
        : 'tight-speech';

      const edgeQuality: 'clean-pause' | 'tight-review' =
        transitionType === 'clean-pause' || transitionType === 'back-to-back-ad'
          ? 'clean-pause'
          : 'tight-review';

      const edgeNote = isBackToBack
        ? 'Back-to-back transition from previous commercial'
        : isHostSegue
        ? 'Spoken host segue kept right before ad — verify seam'
        : hasCleanPause
        ? `Clean ${Math.max(
            firstAdSlice.leadingPauseDurSec,
            hadSilenceClipBetween ? 0.4 : 0
          ).toFixed(2)}s acoustic pause before ad`
        : 'Minimal pause before ad start — verify join';

      return {
        boundarySec: Number(boundarySec.toFixed(3)),
        needsExpansion: false,
        transitionType,
        edgeQuality,
        keptHostWords: prevClip?.transcript || '',
        adEdgeWords: firstAdClass.transcript || '',
        edgeNote,
        adDetectedInWindow: true,
      };
    } else {
      // edge === 'end': walk rightward across contiguous 'ad' and 'silence' clips to find TRUE closing of the ad
      let lastAdIdx = anchorIdx;
      let cursor = anchorIdx + 1;
      while (cursor < classified.length) {
        const lab = classified[cursor].label;
        if (lab === 'ad') {
          lastAdIdx = cursor;
          cursor++;
        } else if (lab === 'silence') {
          cursor++;
        } else {
          break;
        }
      }

      // Check if the ad is STILL playing at the very end of the 20s window
      const hasNonAdAfter = classified
        .slice(lastAdIdx + 1)
        .some((c) => c.label !== 'silence');
      if (!hasNonAdAfter) {
        return {
          boundarySec: slices[lastAdIdx].endSec,
          needsExpansion: true,
          transitionType: 'clean-pause',
          edgeQuality: 'clean-pause',
          keptHostWords: '',
          adEdgeWords: classified[lastAdIdx].transcript,
          edgeNote: 'Ad still playing at window end — expanding later',
          adDetectedInWindow: true,
        };
      }

      // Find the immediately following non-silence clip
      let nextIdx = lastAdIdx + 1;
      while (
        nextIdx < classified.length &&
        classified[nextIdx].label === 'silence'
      ) {
        nextIdx++;
      }

      const nextClip = nextIdx < classified.length ? classified[nextIdx] : null;
      const nextSlice = nextIdx < classified.length ? slices[nextIdx] : null;
      const lastAdSlice = slices[lastAdIdx];
      const lastAdClass = classified[lastAdIdx];

      // CASE 1: Immediately following clip is 'mixed' -> micro-sub-slice THAT clip down to ~0.45s!
      if (nextClip && nextSlice && nextClip.label === 'mixed') {
        const subSlices = buildAcousticUtteranceSlices(
          wavBuf,
          16000,
          clipDurationSec,
          {
            rangeStartSec: nextSlice.startSec,
            rangeEndSec: nextSlice.endSec,
            minPauseSec: 0.04,
            minSliceSec: 0.35,
            maxSliceSec: 0.65,
            maxSlices: 8,
          }
        );

        let refinedSec = lastAdSlice.endSec;
        let adWords = lastAdClass.transcript;
        let keptWords = nextClip.transcript;

        if (subSlices.length >= 2) {
          const subClassified = await classifyUtteranceSlicesWithGemini({
            ai,
            slices: subSlices,
            edge: 'end',
            sponsorLabel,
            adjacentSpotLabel,
            windowLabel: `${windowLabel} · sub-zoom`,
            isSubSlicePass: true,
            aiModelMode,
          });
          if (subClassified && subClassified.length === subSlices.length) {
            // Protect returning conversation: stop cut BEFORE the first 'conversation'/'mixed'/'other-ad' sub-slice
            let firstUnsafeSub = subClassified.findIndex(
              (c) =>
                c.label === 'conversation' ||
                c.label === 'mixed' ||
                c.label === 'other-ad'
            );
            if (firstUnsafeSub < 0) firstUnsafeSub = subClassified.length;

            let lastSafeAdSub = -1;
            for (let k = firstUnsafeSub - 1; k >= 0; k--) {
              if (subClassified[k].label === 'ad') {
                lastSafeAdSub = k;
                break;
              }
            }
            if (lastSafeAdSub >= 0) {
              refinedSec = subSlices[lastSafeAdSub].endSec;
              if (subClassified[lastSafeAdSub].transcript) {
                adWords = subClassified[lastSafeAdSub].transcript;
              }
              if (
                firstUnsafeSub < subClassified.length &&
                subClassified[firstUnsafeSub].transcript
              ) {
                keptWords = subClassified[firstUnsafeSub].transcript;
              }
            } else {
              // Mixed clip already began with host speech -> end cut cleanly right at end of last pure ad clip
              refinedSec = lastAdSlice.endSec;
            }
          }
        }

        return {
          boundarySec: Number(refinedSec.toFixed(3)),
          needsExpansion: false,
          transitionType: 'tight-speech',
          edgeQuality: 'tight-review',
          keptHostWords: keptWords,
          adEdgeWords: adWords,
          edgeNote:
            'Tight transition — ad ran directly into resuming speech; zoomed to 0.5s slices (verify join)',
          adDetectedInWindow: true,
        };
      }

      // CASE 2: Clean boundary separated by a measured PCM pause (or silence clip)
      let boundarySec = lastAdSlice.endSec;
      const hadSilenceClipBetween = nextIdx > lastAdIdx + 1;
      if (hadSilenceClipBetween && nextSlice) {
        // Place cut right after ad ends with a clean cushion before host resumes
        boundarySec = Math.max(
          lastAdSlice.endSec,
          Math.min(nextSlice.startSec - 0.06, lastAdSlice.endSec + 0.04)
        );
      } else if (lastAdSlice.trailingPauseDurSec >= 0.14) {
        // Inside the real PCM pause: bias slightly toward ad side so host resumption consonant is 100% untouched
        boundarySec = Math.max(
          lastAdSlice.trailingPauseStartSec + 0.03,
          lastAdSlice.endSec - 0.03
        );
      }

      const isBackToBack = nextClip?.label === 'other-ad';
      const isHostSegue = Boolean(nextClip?.isHostSegue);
      const hasCleanPause =
        hadSilenceClipBetween || lastAdSlice.trailingPauseDurSec >= 0.14;

      const transitionType: EdgeTransitionType = isBackToBack
        ? 'back-to-back-ad'
        : isHostSegue
        ? 'host-segue-adjacent'
        : hasCleanPause
        ? 'clean-pause'
        : 'tight-speech';

      const edgeQuality: 'clean-pause' | 'tight-review' =
        transitionType === 'clean-pause' || transitionType === 'back-to-back-ad'
          ? 'clean-pause'
          : 'tight-review';

      const edgeNote = isBackToBack
        ? 'Back-to-back transition into next commercial'
        : isHostSegue
        ? 'Spoken host return segue kept right after ad — verify seam'
        : hasCleanPause
        ? `Clean ${Math.max(
            lastAdSlice.trailingPauseDurSec,
            hadSilenceClipBetween ? 0.4 : 0
          ).toFixed(2)}s acoustic pause after ad`
        : 'Minimal pause before speech resumes — verify join';

      return {
        boundarySec: Number(boundarySec.toFixed(3)),
        needsExpansion: false,
        transitionType,
        edgeQuality,
        keptHostWords: nextClip?.transcript || '',
        adEdgeWords: lastAdClass.transcript || '',
        edgeNote,
        adDetectedInWindow: true,
      };
    }
  } catch (err) {
    console.warn('refineAdEdgeByUtterancesWithGemini fallback:', err);
    return null;
  }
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

    for (const target of resolveAvailableGeminiTargets([
      { model: 'gemini-3.1-flash-lite', maxAttempts: 2 },
      { model: 'gemini-4-hydrogen', maxAttempts: 1 },
    ])) {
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
      } catch (introErr: unknown) {
        const errInfo = classifyGeminiError(introErr);
        if (errInfo.isDailyQuotaExhausted) {
          markGeminiModelDailyCooldown(target.model, errInfo.retryAfterMs);
        }
      }
    }
    if (hasGroqApiKey()) {
      try {
        const groqIntro = await scanAudioClipWithGroqPass1(
          introWavPath,
          'audio/wav',
          clipDurationSec,
          'Opening 15s Show Intro',
          true,
          true
        );
        return groqIntro.detected_show_name || null;
      } catch {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}
