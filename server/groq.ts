import fs from 'fs';
import path from 'path';
import type { Pass2ZoomedSpot } from './gemini.ts';
import { isUnresolvedOrGenericShowName } from './utils.ts';

export const GROQ_WHISPER_PRIMARY_MODEL = 'whisper-large-v3-turbo';
export const GROQ_WHISPER_BACKUP_MODEL = 'whisper-large-v3';

export const GROQ_PREFERRED_CHAT_MODELS: readonly string[] = [
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
  'meta-llama/llama-4-scout-17b-16e-instruct',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'qwen/qwen3-32b',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
];

export function parseGroqRetryAfterMs(
  errText: string,
  retryAfterHeader?: string | null
): number | null {
  if (retryAfterHeader) {
    const hdrSec = Number(retryAfterHeader.trim());
    if (Number.isFinite(hdrSec) && hdrSec > 0) {
      return Math.round(hdrSec * 1000);
    }
  }
  const match = errText.match(
    /try\s+again\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+(?:\.\d+)?)(ms|s)/i
  );
  if (match) {
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const val = Number(match[3] || 0);
    const unit = (match[4] || 's').toLowerCase();
    const totalMs =
      h * 3600_000 + m * 60_000 + (unit === 'ms' ? val : val * 1000);
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return Math.round(totalMs);
    }
  }
  return null;
}

export function hasGroqApiKey(): boolean {
  return Boolean((process.env.GROQ_API_KEY || '').trim());
}

export function getGroqApiKey(): string {
  const key = (process.env.GROQ_API_KEY || '').trim();
  if (!key) {
    throw new Error(
      'GROQ_API_KEY is not configured. Add your free Groq API key in AI Studio Settings > Secrets as GROQ_API_KEY.'
    );
  }
  return key;
}

let cachedGroqModelIds: { ids: string[]; expiresAtMs: number } | null = null;
const sessionDisabledGroqModels = new Set<string>();

/**
 * Queries `https://api.groq.com/openai/v1/models` using the server's `GROQ_API_KEY`
 * to discover the exact model IDs enabled on the user's Groq account.
 */
export async function fetchAvailableGroqModelIds(
  forceRefresh = false
): Promise<string[]> {
  if (
    !forceRefresh &&
    cachedGroqModelIds &&
    Date.now() < cachedGroqModelIds.expiresAtMs &&
    cachedGroqModelIds.ids.length > 0
  ) {
    return cachedGroqModelIds.ids;
  }

  const apiKey = getGroqApiKey();
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (!res.ok) {
      return [...GROQ_PREFERRED_CHAT_MODELS];
    }
    const payload = (await res.json()) as {
      data?: Array<{ id?: unknown; active?: unknown }>;
    };
    const ids = Array.isArray(payload.data)
      ? payload.data
          .filter((m) => m && typeof m.id === 'string' && m.active !== false)
          .map((m) => String(m.id).trim())
          .filter(Boolean)
      : [];

    if (ids.length > 0) {
      cachedGroqModelIds = {
        ids,
        expiresAtMs: Date.now() + 30 * 60_000,
      };
      return ids;
    }
  } catch {
    // Fallback to static preferred list if /models fetch fails transiently
  }
  return [...GROQ_PREFERRED_CHAT_MODELS];
}

export function rankGroqChatModelsFromCatalog(catalogIds: string[]): string[] {
  const nonChatPattern =
    /whisper|tts|playai|orpheus|guard|safeguard|embed|rerank|moderation/i;
  const chatCapable = catalogIds.filter(
    (id) => !nonChatPattern.test(id) && !sessionDisabledGroqModels.has(id)
  );

  const ordered: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (id: string) => {
    if (!id || seen.has(id) || sessionDisabledGroqModels.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };

  // 1. Exact preferred hits present in the live catalog
  for (const pref of GROQ_PREFERRED_CHAT_MODELS) {
    if (chatCapable.includes(pref)) {
      pushUnique(pref);
    }
  }

  // 2. High-priority families in live catalog (gpt-oss-20b first for higher TPM headroom, then 120b, llama-4, qwen, llama-3)
  const familyPatterns = [
    /gpt-oss-20b/i,
    /gpt-oss-120b/i,
    /gpt-oss/i,
    /llama-4.*scout/i,
    /llama-4.*maverick/i,
    /llama-4/i,
    /qwen.*32b|qwen3/i,
    /llama-3\.3/i,
    /llama-3\.1/i,
    /llama/i,
    /deepseek/i,
    /kimi/i,
    /gemma/i,
  ];
  for (const pattern of familyPatterns) {
    for (const id of chatCapable) {
      if (pattern.test(id)) {
        pushUnique(id);
      }
    }
  }

  // 3. Any remaining chat-capable models from the catalog
  for (const id of chatCapable) {
    pushUnique(id);
  }

  // 4. Fallback if catalog was empty
  if (ordered.length === 0) {
    for (const pref of GROQ_PREFERRED_CHAT_MODELS) {
      pushUnique(pref);
    }
  }

  return ordered.slice(0, 6);
}

export function rankGroqWhisperModelsFromCatalog(
  catalogIds: string[]
): string[] {
  const whisperFromCatalog = catalogIds.filter(
    (id) => /whisper/i.test(id) && !sessionDisabledGroqModels.has(id)
  );
  const ordered: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (id: string) => {
    if (!id || seen.has(id) || sessionDisabledGroqModels.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };

  for (const pref of [GROQ_WHISPER_PRIMARY_MODEL, GROQ_WHISPER_BACKUP_MODEL]) {
    if (whisperFromCatalog.includes(pref)) {
      pushUnique(pref);
    }
  }
  for (const id of whisperFromCatalog) {
    pushUnique(id);
  }
  if (ordered.length === 0) {
    pushUnique(GROQ_WHISPER_PRIMARY_MODEL);
    pushUnique(GROQ_WHISPER_BACKUP_MODEL);
  }
  return ordered;
}

/**
 * Extracts a JSON object from LLM text even if wrapped in `<think>...</think>` tags
 * or markdown code fences.
 */
export function extractJsonObjectFromLlmText<T>(rawContent: string): T {
  const withoutThink = String(rawContent || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  const strippedFences = withoutThink
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  try {
    return JSON.parse(strippedFences) as T;
  } catch {
    const firstBrace = strippedFences.indexOf('{');
    const lastBrace = strippedFences.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const candidate = strippedFences.slice(firstBrace, lastBrace + 1);
      return JSON.parse(candidate) as T;
    }
    throw new Error(
      `Groq response did not contain valid JSON: ${strippedFences.slice(0, 140)}`
    );
  }
}

export interface GroqWhisperSegment {
  id: number;
  start: number;
  end: number;
  text: string;
}

export interface GroqWhisperTranscription {
  text: string;
  durationSec: number;
  segments: GroqWhisperSegment[];
}

/**
 * Transcribes a base64-encoded audio clip (MP3 or WAV) using Groq's Whisper endpoint
 * (`whisper-large-v3-turbo` / `whisper-large-v3`) with `verbose_json` segment timestamps.
 */
export async function transcribeAudioBase64WithGroqWhisper(
  audioBase64: string,
  mimeType: string,
  clipDurationSec = 180
): Promise<GroqWhisperTranscription> {
  const apiKey = getGroqApiKey();
  const clipBuf = Buffer.from(audioBase64, 'base64');
  const normMime: 'audio/mp3' | 'audio/wav' =
    mimeType.includes('wav') ? 'audio/wav' : 'audio/mp3';
  const ext = normMime === 'audio/wav' ? 'wav' : 'mp3';
  const fileName = `clip.${ext}`;

  const catalogIds = await fetchAvailableGroqModelIds();
  const whisperModels = rankGroqWhisperModelsFromCatalog(catalogIds);

  let lastErr: unknown;
  for (const whisperModel of whisperModels) {
    let tryNextWhisperModel = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const form = new FormData();
        const blob = new Blob([clipBuf], { type: normMime });
        form.append('file', blob, fileName);
        form.append('model', whisperModel);
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');

        const res = await fetch(
          'https://api.groq.com/openai/v1/audio/transcriptions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
            },
            body: form,
          }
        );

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (res.status === 404) {
            sessionDisabledGroqModels.add(whisperModel);
            tryNextWhisperModel = true;
          }
          throw new Error(
            `Groq Whisper HTTP ${res.status} (${whisperModel}): ${errBody.slice(
              0,
              240
            )}`
          );
        }

        const data = (await res.json()) as {
          text?: unknown;
          duration?: unknown;
          segments?: Array<{
            id?: unknown;
            start?: unknown;
            end?: unknown;
            text?: unknown;
          }>;
        };

        const actualDur = Math.max(
          1,
          Number(data.duration) || clipDurationSec
        );
        const segments: GroqWhisperSegment[] = Array.isArray(data.segments)
          ? data.segments
              .map((seg, idx) => {
                const start = Math.max(
                  0,
                  Math.min(actualDur, Number(seg.start) || 0)
                );
                const end = Math.max(
                  start,
                  Math.min(actualDur, Number(seg.end) || start)
                );
                const text = String(seg.text || '').trim();
                return {
                  id: typeof seg.id === 'number' ? seg.id : idx,
                  start: Number(start.toFixed(2)),
                  end: Number(end.toFixed(2)),
                  text,
                };
              })
              .filter((seg) => seg.text.length > 0 && seg.end > seg.start)
          : [];

        return {
          text: String(data.text || '').trim(),
          durationSec: actualDur,
          segments,
        };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('401') || msg.includes('403')) {
          break;
        }
        if (tryNextWhisperModel || msg.includes('404')) {
          tryNextWhisperModel = true;
          break;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 2500 * attempt));
        } else {
          tryNextWhisperModel = true;
        }
      }
    }
    if (!tryNextWhisperModel) break;
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Transcribes an audio clip using Groq's Whisper endpoint (`whisper-large-v3-turbo` / `whisper-large-v3`)
 * with `verbose_json` segment timestamps.
 */
export async function transcribeAudioClipWithGroqWhisper(
  clipPath: string,
  mimeType: 'audio/mp3' | 'audio/wav',
  clipDurationSec: number
): Promise<GroqWhisperTranscription> {
  const apiKey = getGroqApiKey();
  const clipBuf = await fs.promises.readFile(clipPath);
  const ext = mimeType === 'audio/wav' ? 'wav' : 'mp3';
  const fileName = path.basename(clipPath) || `clip.${ext}`;

  const catalogIds = await fetchAvailableGroqModelIds();
  const whisperModels = rankGroqWhisperModelsFromCatalog(catalogIds);

  let lastErr: unknown;
  for (const whisperModel of whisperModels) {
    let tryNextWhisperModel = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const form = new FormData();
        const blob = new Blob([clipBuf], { type: mimeType });
        form.append('file', blob, fileName);
        form.append('model', whisperModel);
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');

        const res = await fetch(
          'https://api.groq.com/openai/v1/audio/transcriptions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
            },
            body: form,
          }
        );

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          if (res.status === 404) {
            sessionDisabledGroqModels.add(whisperModel);
            tryNextWhisperModel = true;
          }
          throw new Error(
            `Groq Whisper HTTP ${res.status} (${whisperModel}): ${errBody.slice(
              0,
              240
            )}`
          );
        }

        const data = (await res.json()) as {
          text?: unknown;
          duration?: unknown;
          segments?: Array<{
            id?: unknown;
            start?: unknown;
            end?: unknown;
            text?: unknown;
          }>;
        };

        const segments: GroqWhisperSegment[] = Array.isArray(data.segments)
          ? data.segments
              .map((seg, idx) => {
                const start = Math.max(
                  0,
                  Math.min(clipDurationSec, Number(seg.start) || 0)
                );
                const end = Math.max(
                  start,
                  Math.min(clipDurationSec, Number(seg.end) || start)
                );
                const text = String(seg.text || '').trim();
                return {
                  id: typeof seg.id === 'number' ? seg.id : idx,
                  start: Number(start.toFixed(2)),
                  end: Number(end.toFixed(2)),
                  text,
                };
              })
              .filter((seg) => seg.text.length > 0 && seg.end > seg.start)
          : [];

        return {
          text: String(data.text || '').trim(),
          durationSec: Number(data.duration) || clipDurationSec,
          segments,
        };
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('401') || msg.includes('403')) {
          break;
        }
        if (tryNextWhisperModel || msg.includes('404')) {
          tryNextWhisperModel = true;
          break;
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 2500 * attempt));
        } else {
          tryNextWhisperModel = true;
        }
      }
    }
    if (!tryNextWhisperModel) break;
  }

  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Calls Groq Chat Completions using dynamically discovered active models from the user's
 * Groq catalog (falling back seamlessly if a model doesn't support `response_format: json_object`
 * or returns 404/429).
 */
export async function callGroqChatJson<T>(params: {
  systemPrompt: string;
  userPrompt: string;
  modelFailures?: Array<{ model: string; error: unknown }>;
}): Promise<T> {
  const apiKey = getGroqApiKey();
  const catalogIds = await fetchAvailableGroqModelIds();
  const models = rankGroqChatModelsFromCatalog(catalogIds);
  let lastErr: unknown;

  for (const model of models) {
    let tryBackupModel = false;
    let useJsonFormatParam = true;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const bodyPayload: Record<string, unknown> = {
          model,
          temperature: 0.1,
          messages: [
            {
              role: 'system',
              content: `${params.systemPrompt}\nIMPORTANT: Respond with a valid JSON object only, with no markdown fences or extra commentary.`,
            },
            { role: 'user', content: params.userPrompt },
          ],
        };
        if (useJsonFormatParam) {
          bodyPayload.response_format = { type: 'json_object' };
        }

        const res = await fetch(
          'https://api.groq.com/openai/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(bodyPayload),
          }
        );

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          // If the model rejects `response_format: json_object` with HTTP 400, retry immediately without it
          if (
            res.status === 400 &&
            useJsonFormatParam &&
            /response_format|json_object|json/i.test(errBody)
          ) {
            useJsonFormatParam = false;
            attempt--;
            continue;
          }
          if (res.status === 404) {
            sessionDisabledGroqModels.add(model);
          }
          if (res.status === 429) {
            const retryAfterHeader = res.headers.get('retry-after');
            const parsedWaitMs = parseGroqRetryAfterMs(
              errBody,
              retryAfterHeader
            );
            const isRequestTooLarge = /request too large/i.test(errBody);
            const isDailyLimit =
              /tokens per day|requests per day|\btpd\b|\brpd\b/i.test(
                errBody
              ) ||
              (parsedWaitMs !== null && parsedWaitMs > 120_000);

            if (!isRequestTooLarge && !isDailyLimit && attempt < maxAttempts) {
              const waitMs = Math.min(
                45_000,
                Math.max(4000, (parsedWaitMs ?? 12_000 * attempt) + 1200)
              );
              console.info(
                `[Groq Rate Limit] ${model} hit per-minute rate/token limit — waiting ${(
                  waitMs / 1000
                ).toFixed(1)}s before retry ${attempt + 1}/${maxAttempts}...`
              );
              await new Promise((r) => setTimeout(r, waitMs));
              continue;
            }
          }
          throw new Error(
            `Groq HTTP ${res.status} (${model}): ${errBody.slice(0, 320)}`
          );
        }

        const data = (await res.json()) as {
          choices?: Array<{
            message?: { content?: string };
          }>;
        };
        const rawText = data.choices?.[0]?.message?.content || '{}';
        return extractJsonObjectFromLlmText<T>(rawText);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('401') || msg.includes('403')) {
          params.modelFailures?.push({ model: `groq/${model}`, error: err });
          break;
        }
        if (msg.includes('404')) {
          // Do not clutter the error banner with 404s when auto-probing backup models unless all fail
          tryBackupModel = true;
          break;
        }
        params.modelFailures?.push({ model: `groq/${model}`, error: err });
        if (msg.includes('429') || msg.includes('503')) {
          tryBackupModel = true;
          break;
        }
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 2000));
        } else {
          tryBackupModel = true;
        }
      }
    }
    if (!tryBackupModel) break;
  }

  if (lastErr && params.modelFailures && params.modelFailures.length === 0) {
    params.modelFailures.push({ model: 'groq/chat', error: lastErr });
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export function formatWhisperSegmentsForPrompt(
  segments: GroqWhisperSegment[]
): string {
  if (segments.length === 0) {
    return '[No spoken words detected in clip]';
  }
  const merged: Array<{ start: number; end: number; text: string }> = [];
  for (const seg of segments) {
    const cleanText = seg.text.replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    const prev = merged[merged.length - 1];
    if (
      prev &&
      seg.start - prev.end <= 0.8 &&
      seg.end - prev.start <= 10.0 &&
      prev.text.length + cleanText.length <= 160
    ) {
      prev.end = seg.end;
      prev.text = `${prev.text} ${cleanText}`;
    } else {
      merged.push({
        start: seg.start,
        end: seg.end,
        text: cleanText,
      });
    }
  }
  return merged
    .map((s) => `[${s.start.toFixed(1)}-${s.end.toFixed(1)}] ${s.text}`)
    .join('\n');
}

/**
 * Stage 2 Pass 1 fallback using Groq Whisper + Groq Chat LLM.
 */
export async function scanAudioClipWithGroqPass1(
  clipPath: string,
  mimeType: 'audio/mp3' | 'audio/wav',
  clipDurationSec: number,
  windowLabel: string,
  isOpeningClip: boolean,
  detectShowNameFromIntro = false,
  modelFailures?: Array<{ model: string; error: unknown }>
): Promise<{
  ads: Array<{
    start_offset_sec: number;
    end_offset_sec: number;
    confidence: number;
    reason: string;
  }>;
  detected_show_name?: string | null;
}> {
  let transcription: GroqWhisperTranscription;
  try {
    transcription = await transcribeAudioClipWithGroqWhisper(
      clipPath,
      mimeType,
      clipDurationSec
    );
  } catch (err) {
    modelFailures?.push({
      model: `groq/${GROQ_WHISPER_PRIMARY_MODEL}`,
      error: err,
    });
    throw err;
  }

  if (transcription.segments.length === 0 && !transcription.text) {
    return {
      ads: [],
      ...(detectShowNameFromIntro ? { detected_show_name: null } : {}),
    };
  }

  const transcriptLines = formatWhisperSegmentsForPrompt(
    transcription.segments
  );

  const systemPrompt = `You are a precision podcast ad detector analyzing timestamped speech segments from a ${clipDurationSec.toFixed(
    1
  )}-second podcast audio clip (${windowLabel}).
Return strict JSON matching:
{
  "ads": [
    {
      "start_offset_sec": number,
      "end_offset_sec": number,
      "confidence": number,
      "reason": string
    }
  ]${detectShowNameFromIntro ? ',\n  "detected_show_name": string | null' : ''}
}`;

  const userPrompt = `Analyze this timestamped transcript of a ${clipDurationSec.toFixed(
    1
  )}s podcast segment (${windowLabel}).
Find EVERY commercial advertisement, host-read sponsor pitch, pre-roll/mid-roll/post-roll promo, "brought to you by" / promo-code / sponsor-URL mention, or end-of-episode Call-To-Action (subscribe/rate/Patreon/credits).
Rules:
1. Use the exact segment timestamps (start_offset_sec, end_offset_sec) relative to this ${clipDurationSec.toFixed(
    1
  )}s clip.
2. MINIMUM 10-SECOND DURATION (IGNORE SHORT BANTER / JOKES / ROLEPLAY): Real podcast ads are at least 10 seconds long (typically 15–90 seconds). NEVER flag brief (< 10 second) jokes, casual brand mentions, or in-character RPG/story banter as an ad!
3. Watch closely for genuine multi-sentence mid-episode sponsor reads (10+ seconds), topic pivots into product/service pitches, promo URLs/codes ("dot com", "use code"), and calls to action.
4. Do NOT include spoken host transition segues like "we'll be right back after a quick break" or "welcome back to the show" inside the ad cut—only cut the actual sponsor pitch or commercial.
5. If the clip is 100% genuine podcast conversation with no ads >= 10s, return "ads": [].${
    isOpeningClip
      ? '\n6. Opening clip check: set start_offset_sec to 0.0 only if an ad actually begins right at the start of the clip.'
      : ''
  }${
    detectShowNameFromIntro
      ? '\n7. Set "detected_show_name" to the official podcast show name if introduced by the hosts, or null if unclear.'
      : ''
  }

TIMESTAMPED TRANSCRIPT:
${transcriptLines}`;

  const parsed = await callGroqChatJson<{
    ads?: Array<{
      start_offset_sec?: unknown;
      end_offset_sec?: unknown;
      confidence?: unknown;
      reason?: unknown;
    }>;
    detected_show_name?: unknown;
  }>({
    systemPrompt,
    userPrompt,
    modelFailures,
  });

  const validAds = Array.isArray(parsed.ads)
    ? parsed.ads
        .map((item) => {
          const startOff = Math.max(
            0,
            Math.min(clipDurationSec, Number(item.start_offset_sec) || 0)
          );
          const endOff = Math.max(
            0,
            Math.min(clipDurationSec, Number(item.end_offset_sec) || 0)
          );
          const conf = Math.max(0, Math.min(1, Number(item.confidence) || 0));
          return {
            start_offset_sec: Number(startOff.toFixed(2)),
            end_offset_sec: Number(endOff.toFixed(2)),
            confidence: conf,
            reason: String(
              item.reason || 'Suspected commercial / sponsor segment (Groq)'
            ),
          };
        })
        .filter(
          (ad) =>
            ad.confidence >= 0.5 &&
            ad.end_offset_sec - ad.start_offset_sec >= 10.0
        )
    : [];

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
    ...(detectShowNameFromIntro ? { detected_show_name: detectedShow } : {}),
  };
}

/**
 * Stage 2 Pass 2A fallback using Groq Whisper + Groq Chat LLM to separate back-to-back spots
 * and locate exact flanking spoken words in a zoomed WAV clip.
 */
export async function zoomBoundaryWithGroqPass2(
  zoomWavPath: string,
  clipDurationSec: number,
  approxStartInClip: number,
  approxEndInClip: number,
  windowLabel: string,
  pass1Reason: string,
  modelFailures?: Array<{ model: string; error: unknown }>
): Promise<Pass2ZoomedSpot[]> {
  let transcription: GroqWhisperTranscription;
  try {
    transcription = await transcribeAudioClipWithGroqWhisper(
      zoomWavPath,
      'audio/wav',
      clipDurationSec
    );
  } catch (err) {
    modelFailures?.push({
      model: `groq/${GROQ_WHISPER_PRIMARY_MODEL}`,
      error: err,
    });
    throw err;
  }

  if (transcription.segments.length === 0 && !transcription.text) {
    return [];
  }

  const transcriptLines = formatWhisperSegmentsForPrompt(
    transcription.segments
  );

  const systemPrompt = `You are a precision podcast ad boundary editor analyzing timestamped Whisper segments for a ${clipDurationSec.toFixed(
    1
  )}s zoomed audio window (${windowLabel}).
Return strict JSON matching:
{
  "ads": [
    {
      "start_offset_sec": number,
      "end_offset_sec": number,
      "sponsor_or_spot_label": string,
      "spot_type": "spoken-ad" | "ad-bumper" | "closing-cta",
      "before_ad_words": string,
      "first_ad_words": string,
      "last_ad_words": string,
      "after_ad_words": string,
      "confidence": number,
      "reason": string
    }
  ]
}`;

  const userPrompt = `Precision Ad Boundary & Spot Separation Zoom (${clipDurationSec.toFixed(
    1
  )}s clip · ${windowLabel}).
Rough scan flagged a candidate near ${approxStartInClip.toFixed(
    1
  )}s to ${approxEndInClip.toFixed(1)}s (${pass1Reason}).
This zoomed clip includes surrounding context before and after the suspected ad break.
Rules:
1. SPLIT BACK-TO-BACK SPOTS: If multiple distinct sponsors run back-to-back, return each distinct spot as its own item in "ads" with non-overlapping start_offset_sec..end_offset_sec and a clear "sponsor_or_spot_label". Never drop a second back-to-back ad!
2. COMPLETE HOST-READ AD COVERAGE: Host-read ads often start with a 10–25s host setup, skit, or story hook before naming the sponsor brand, and continue with closing promo-code reminders after the first URL. Include the ENTIRE host-read ad from the first sentence of the ad setup/hook to the final word of the promo.
3. EPISODE OPENING (0.0s) PRE-ROLL RULE: If this clip starts at 0:00 of the episode inside a pre-roll commercial or host-read sponsor ad, set start_offset_sec to 0.0.
4. KEEP SPOKEN HOST SEGUES: Do NOT include brief transition sentences like "We'll be right back after a quick break" or "Welcome back to the show" inside start_offset_sec..end_offset_sec.
5. ZERO CONVERSATION BLEED: Trim off genuine episode story/interview/gameplay dialogue.
6. Provide exact 4-6 word quotes for "before_ad_words", "first_ad_words", "last_ad_words", and "after_ad_words".
7. MINIMUM 10-SECOND AD FLOOR (NO SHORT BANTER): Every returned spot MUST be at least 10 seconds long (end_offset_sec - start_offset_sec >= 10.0). Never flag brief (< 10s) jokes, casual brand mentions, or in-character roleplay banter as an ad; if there is no real >= 10s ad or CTA, return "ads": [].

TIMESTAMPED TRANSCRIPT:
${transcriptLines}`;

  const parsed = await callGroqChatJson<{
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
  }>({
    systemPrompt,
    userPrompt,
    modelFailures,
  });

  if (!Array.isArray(parsed.ads)) return [];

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
      const conf = Math.max(0, Math.min(1, Number(item.confidence) || 0));
      const rawType = String(item.spot_type || 'spoken-ad').trim();
      const spotType: 'spoken-ad' | 'ad-bumper' | 'closing-cta' =
        rawType === 'ad-bumper' || rawType === 'closing-cta'
          ? rawType
          : 'spoken-ad';
      return {
        start_offset_sec: Number(startOff.toFixed(2)),
        end_offset_sec: Number(endOff.toFixed(2)),
        sponsor_or_spot_label: String(item.sponsor_or_spot_label || 'Sponsor Ad')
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
          item.reason || pass1Reason || 'Precision-trimmed ad segment (Groq)'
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
