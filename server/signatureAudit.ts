import type { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Type } from '@google/genai';
import {
  ensureNestedDriveWorkspaceHierarchy,
  sanitizeDriveEntryName,
  uploadBufferToGoogleDrive,
} from './drive.ts';
import { extractServerPcmAcousticFingerprint } from './fingerprint.ts';
import {
  buildCombinedGeminiFailureMessage,
  classifyGeminiError,
  computeGeminiRetryWaitMs,
  getGeminiClient,
  hasGeminiApiKey,
  markGeminiModelDailyCooldown,
  resolveAvailableGeminiTargets,
} from './gemini.ts';
import {
  GROQ_WHISPER_PRIMARY_MODEL,
  callGroqChatJson,
  formatWhisperSegmentsForPrompt,
  hasGroqApiKey,
  transcribeAudioBase64WithGroqWhisper,
} from './groq.ts';
import type { AiModelMode, ServerAdSignature } from './types.ts';
import {
  cleanupTmpFilesList,
  execFileAsync,
  getExactDurationWithFfprobe,
  signTempMediaToken,
  snapCutBoundaryToMicroSilence,
  verifyTempMediaToken,
} from './utils.ts';

export type SignatureBoundaryStatus =
  | 'crisp'
  | 'needs-trim'
  | 'incomplete-start'
  | 'incomplete-end'
  | 'incomplete-both'
  | 'not-an-ad'
  | 'no-audio';

export interface SignatureInspectionResult {
  signatureId: string;
  showName: string;
  label: string;
  category: string;
  durationSec: number;
  hitCount: number;
  hasAudio: boolean;
  isV2Fingerprint: boolean;
  driveSignatureFileLink?: string;
  sponsorOrJingleName: string;
  suggestedCleanLabel: string;
  transcriptStart: string;
  transcriptEnd: string;
  fullSummary: string;
  hasMissingBeginning: boolean;
  hasMissingEnding: boolean;
  hasConversationBleedStart: boolean;
  hasConversationBleedEnd: boolean;
  recommendedTrimStartSec: number;
  recommendedTrimEndSec: number;
  trimmedDurationSec: number;
  boundaryStatus: SignatureBoundaryStatus;
  boundaryNotes: string;
  confidence: number;
}

export interface SignatureDuplicateGroup {
  groupId: string;
  groupTitle: string;
  keepSignatureId: string;
  removeSignatureIds: string[];
  reason: string;
  combinedHitCount: number;
  audioVerified: boolean;
}

interface AuditSessionEntry {
  sessionId: string;
  createdAtMs: number;
  lastTouchedMs: number;
  tmpFiles: string[];
  clipWavBySigId: Map<string, string>;
  clipDurBySigId: Map<string, number>;
  sigMetaById: Map<string, AuditInputSignature>;
}

export interface AuditInputSignature {
  signatureId: string;
  showName: string;
  label: string;
  category: string;
  durationSec: number;
  fingerprintHash?: string;
  headFingerprint?: string;
  tailFingerprint?: string;
  fullFingerprint?: string;
  hitCount: number;
  sourceType?: 'stage3-auto' | 'manual-ui';
  driveSignatureFileLink?: string;
}

const auditSessionsMap = new Map<string, AuditSessionEntry>();
const AUDIT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
let auditSweeperStarted = false;

function startAuditSessionSweeper(): void {
  if (auditSweeperStarted) return;
  auditSweeperStarted = true;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of Array.from(auditSessionsMap.entries())) {
      if (now - entry.lastTouchedMs > AUDIT_SESSION_TTL_MS) {
        auditSessionsMap.delete(sid);
        void cleanupTmpFilesList(entry.tmpFiles);
      }
    }
  }, 10 * 60 * 1000);
  timer.unref();
}

/**
 * Converts multimodal Gemini parts (text + inlineData audio) into a timestamped
 * Whisper transcript prompt and executes a structured JSON call via Groq.
 */
async function callGroqStructuredJsonFromParts<T>(params: {
  parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  >;
  responseSchema: Record<string, unknown>;
  contextLabel: string;
  modelFailures: Array<{ model: string; error: unknown }>;
}): Promise<T> {
  const promptBlocks: string[] = [];
  let clipCounter = 0;

  for (const part of params.parts) {
    if ('text' in part) {
      promptBlocks.push(part.text);
    } else if ('inlineData' in part && part.inlineData?.data) {
      clipCounter++;
      try {
        const transcription = await transcribeAudioBase64WithGroqWhisper(
          part.inlineData.data,
          part.inlineData.mimeType || 'audio/mp3'
        );
        const segText = formatWhisperSegmentsForPrompt(transcription.segments);
        promptBlocks.push(
          `--- TRANSCRIBED AUDIO CLIP #${clipCounter} (duration: ${transcription.durationSec.toFixed(
            2
          )}s) ---\nFull Text: ${
            transcription.text || '[no spoken words]'
          }\nTimestamped Segments:\n${segText}\n--- END AUDIO CLIP #${clipCounter} ---`
        );
      } catch (whisperErr) {
        params.modelFailures.push({
          model: `groq/${GROQ_WHISPER_PRIMARY_MODEL}`,
          error: whisperErr,
        });
        throw whisperErr;
      }
    }
  }

  const schemaProps =
    (params.responseSchema as { properties?: Record<string, unknown> })
      ?.properties || {};
  const requiredFields =
    (params.responseSchema as { required?: string[] })?.required ||
    Object.keys(schemaProps);

  const systemPrompt = `You are a precision podcast ad signature auditor (${params.contextLabel}).
Return a single valid JSON object containing these required fields: ${requiredFields.join(
    ', '
  )}.
Follow the JSON field types defined in this schema specification:
${JSON.stringify(params.responseSchema)}`;

  const userPrompt = promptBlocks.join('\n\n');

  return await callGroqChatJson<T>({
    systemPrompt,
    userPrompt,
    modelFailures: params.modelFailures,
  });
}

/**
 * Helper to call Gemini with exponential backoff and model fallback
 * (`gemini-4-hydrogen` / `gemini-3.1-flash-lite`), plus automatic Groq Whisper + Chat fallback.
 */
async function callGeminiStructuredJson<T>(params: {
  parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  >;
  responseSchema: Record<string, unknown>;
  contextLabel: string;
  aiModelMode?: AiModelMode;
}): Promise<T> {
  const modelFailures: Array<{ model: string; error: unknown }> = [];
  let lastErr: unknown;

  if (params.aiModelMode === 'groq' && hasGroqApiKey()) {
    try {
      return await callGroqStructuredJsonFromParts<T>({
        parts: params.parts,
        responseSchema: params.responseSchema,
        contextLabel: params.contextLabel,
        modelFailures,
      });
    } catch (groqErr) {
      lastErr = groqErr;
      if (!hasGeminiApiKey()) {
        const detail =
          modelFailures.length > 0
            ? buildCombinedGeminiFailureMessage(modelFailures)
            : lastErr instanceof Error
            ? lastErr.message
            : String(lastErr);
        throw new Error(`${params.contextLabel} failed: ${detail}`);
      }
    }
  }

  const ai = getGeminiClient();
  const targets = resolveAvailableGeminiTargets(
    params.aiModelMode === 'flash-lite' || params.aiModelMode === 'groq'
      ? [
          { model: 'gemini-3.1-flash-lite', maxAttempts: 4 },
          { model: 'gemini-4-hydrogen', maxAttempts: 1 },
        ]
      : [
          { model: 'gemini-4-hydrogen', maxAttempts: 2 },
          { model: 'gemini-3.1-flash-lite', maxAttempts: 3 },
        ]
  );

  for (const target of targets) {
    let tryBackup = false;
    for (let attempt = 1; attempt <= target.maxAttempts; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model: target.model,
          contents: { parts: params.parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: params.responseSchema,
          },
        });
        const rawText = (response.text ?? '{}')
          .replace(/^```json\s*/i, '')
          .replace(/^```\s*/i, '')
          .replace(/\s*```$/, '')
          .trim();
        return JSON.parse(rawText) as T;
      } catch (err: unknown) {
        lastErr = err;
        modelFailures.push({ model: target.model, error: err });
        const errInfo = classifyGeminiError(err);

        if (errInfo.isAuthOrConfigFatal) break;
        if (errInfo.isModelNotFound) {
          tryBackup = true;
          break;
        }
        if (errInfo.isDailyQuotaExhausted) {
          markGeminiModelDailyCooldown(target.model, errInfo.retryAfterMs);
          tryBackup = true;
          break;
        }
        if (attempt < target.maxAttempts) {
          const backoffMs = computeGeminiRetryWaitMs(errInfo, attempt, 35000);
          await new Promise((r) => setTimeout(r, backoffMs));
        } else if (errInfo.isRateLimitOrTransient) {
          tryBackup = true;
        }
      }
    }
    if (!tryBackup) break;
  }

  if (params.aiModelMode !== 'groq' && hasGroqApiKey()) {
    try {
      console.info(
        `[Signature Audit Fallback] Gemini models exhausted (${params.contextLabel}) — failing over to Groq Whisper + Chat.`
      );
      return await callGroqStructuredJsonFromParts<T>({
        parts: params.parts,
        responseSchema: params.responseSchema,
        contextLabel: params.contextLabel,
        modelFailures,
      });
    } catch (groqErr) {
      lastErr = groqErr;
    }
  }

  const detail =
    modelFailures.length > 0
      ? buildCombinedGeminiFailureMessage(modelFailures)
      : lastErr instanceof Error
      ? lastErr.message
      : String(lastErr);
  throw new Error(`${params.contextLabel} failed: ${detail}`);
}

/**
 * Resolves and downloads the isolated `_ad_clip.wav` from Google Drive for a saved signature.
 */
export async function downloadSignatureClipFromDrive(
  accessToken: string,
  sig: {
    signatureId: string;
    showName?: string;
    label?: string;
    driveSignatureFileLink?: string;
  },
  cachedAllDriveClips?: Array<{ id: string; name: string; mimeType?: string }>
): Promise<{ buffer: Buffer; clipFileId: string; clipName: string } | null> {
  if (!accessToken) return null;
  const driveHeaders = { Authorization: `Bearer ${accessToken}` };

  let targetClipFileId: string | null = null;
  let targetClipName = `${sig.signatureId || 'ad_signature'}_ad_clip.wav`;

  try {
    if (sig.driveSignatureFileLink) {
      const idMatch =
        sig.driveSignatureFileLink.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
        sig.driveSignatureFileLink.match(/[?&]id=([a-zA-Z0-9_-]+)/);
      const sigFileId = idMatch?.[1];
      if (sigFileId) {
        const metaRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            sigFileId
          )}?fields=id,name,parents,mimeType&supportsAllDrives=true`,
          { headers: driveHeaders }
        );
        if (metaRes.ok) {
          const meta = (await metaRes.json()) as {
            name?: string;
            parents?: string[];
          };
          if (meta.name?.endsWith('.json')) {
            try {
              const jsonRes = await fetch(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
                  sigFileId
                )}?alt=media&supportsAllDrives=true`,
                { headers: driveHeaders }
              );
              if (jsonRes.ok) {
                const sigJson = (await jsonRes.json()) as {
                  adClipDriveFileId?: string;
                  adClipFileName?: string;
                };
                if (sigJson.adClipDriveFileId) {
                  targetClipFileId = sigJson.adClipDriveFileId;
                  if (sigJson.adClipFileName) {
                    targetClipName = sigJson.adClipFileName;
                  }
                }
              }
            } catch {
              // fallback to sibling lookup
            }
          }

          if (!targetClipFileId && meta.parents?.[0]) {
            const parentId = meta.parents[0];
            const expectedClipName = (meta.name || '').replace(
              /_signature\.json$/i,
              '_ad_clip.wav'
            );
            const listQ = encodeURIComponent(
              `'${parentId}' in parents and name contains '_ad_clip.wav' and trashed = false`
            );
            const listRes = await fetch(
              `https://www.googleapis.com/drive/v3/files?q=${listQ}&pageSize=50&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
              { headers: driveHeaders }
            );
            if (listRes.ok) {
              const listData = (await listRes.json()) as {
                files?: Array<{ id: string; name: string }>;
              };
              const folderClips = listData.files || [];
              const exact = folderClips.find((f) => f.name === expectedClipName);
              if (exact) {
                targetClipFileId = exact.id;
                targetClipName = exact.name;
              }
            }
          }
        }
      }
    }

    if (!targetClipFileId) {
      let allClips = cachedAllDriveClips;
      if (!allClips) {
        const searchQ = encodeURIComponent(
          "name contains '_ad_clip.wav' and trashed = false"
        );
        const searchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${searchQ}&pageSize=100&orderBy=modifiedTime desc&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (searchRes.ok) {
          const searchData = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; mimeType?: string }>;
          };
          allClips = searchData.files || [];
        } else {
          allClips = [];
        }
      }

      const showTokens = String(sig.showName || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3);
      const labelTokens = String(sig.label || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3);

      let bestMatch: { id: string; name: string } | null = null;
      let bestScore = 0;
      for (const candidate of allClips) {
        const lowerName = candidate.name.toLowerCase();
        let score = 0;
        for (const tok of showTokens) {
          if (lowerName.includes(tok)) score += 2;
        }
        for (const tok of labelTokens) {
          if (lowerName.includes(tok)) score += 3;
        }
        if (score > bestScore) {
          bestScore = score;
          bestMatch = candidate;
        }
      }
      if (bestMatch && bestScore >= 3) {
        targetClipFileId = bestMatch.id;
        targetClipName = bestMatch.name;
      }
    }

    if (!targetClipFileId) return null;

    const audioRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        targetClipFileId
      )}?alt=media&supportsAllDrives=true`,
      { headers: driveHeaders }
    );
    if (!audioRes.ok) return null;
    const buffer = Buffer.from(await audioRes.arrayBuffer());
    if (buffer.length < 128) return null;
    return { buffer, clipFileId: targetClipFileId, clipName: targetClipName };
  } catch {
    return null;
  }
}

/**
 * Trashes a signature's `_signature.json` and `_ad_clip.wav` files from Google Drive.
 */
export async function trashSignatureFilesFromDrive(
  accessToken: string,
  sig: {
    signatureId?: string;
    driveSignatureFileLink?: string;
  }
): Promise<number> {
  if (!accessToken || !sig.driveSignatureFileLink) return 0;
  const driveHeaders = { Authorization: `Bearer ${accessToken}` };
  const idsToTrash = new Set<string>();

  try {
    const idMatch =
      sig.driveSignatureFileLink.match(/\/d\/([a-zA-Z0-9_-]+)/) ||
      sig.driveSignatureFileLink.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    const sigFileId = idMatch?.[1];
    if (!sigFileId) return 0;

    idsToTrash.add(sigFileId);
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
        sigFileId
      )}?fields=id,name,parents&supportsAllDrives=true`,
      { headers: driveHeaders }
    );
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as {
        name?: string;
        parents?: string[];
      };
      if (meta.name?.endsWith('.json')) {
        try {
          const jsonRes = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
              sigFileId
            )}?alt=media&supportsAllDrives=true`,
            { headers: driveHeaders }
          );
          if (jsonRes.ok) {
            const parsed = (await jsonRes.json()) as {
              adClipDriveFileId?: string;
            };
            if (parsed.adClipDriveFileId) {
              idsToTrash.add(parsed.adClipDriveFileId);
            }
          }
        } catch {
          // ignore
        }
      }
      if (meta.parents?.[0] && meta.name) {
        const expectedClipName = meta.name.replace(
          /_signature\.json$/i,
          '_ad_clip.wav'
        );
        const q = encodeURIComponent(
          `'${meta.parents[0]}' in parents and name = '${expectedClipName.replace(
            /'/g,
            "\\'"
          )}' and trashed = false`
        );
        const clipRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: driveHeaders }
        );
        if (clipRes.ok) {
          const clipData = (await clipRes.json()) as {
            files?: Array<{ id: string }>;
          };
          for (const c of clipData.files || []) {
            idsToTrash.add(c.id);
          }
        }
      }
    }

    let trashed = 0;
    for (const fileId of idsToTrash) {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          fileId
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
      if (res.ok) trashed++;
    }
    return trashed;
  } catch {
    return 0;
  }
}

/**
 * Encodes a local WAV file into a compact 16 kHz mono MP3 for fast Gemini audio inspection.
 */
async function encodeCompactMp3ForGemini(
  wavPath: string,
  mp3Path: string
): Promise<{ base64: string; mimeType: 'audio/mp3' | 'audio/wav' }> {
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        wavPath,
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '24k',
        mp3Path,
      ],
      { timeout: 25000 }
    );
    if (fs.existsSync(mp3Path)) {
      const buf = await fs.promises.readFile(mp3Path);
      if (buf.length > 100) {
        return { base64: buf.toString('base64'), mimeType: 'audio/mp3' };
      }
    }
  } catch {
    // fallback to WAV directly
  }
  const wavBuf = await fs.promises.readFile(wavPath);
  return { base64: wavBuf.toString('base64'), mimeType: 'audio/wav' };
}

/**
 * Uses Gemini (`gemini-4-hydrogen`) to inspect a single saved ad signature audio clip:
 * checks exact beginning/ending crispness, detects truncated starts/ends, identifies
 * leading/trailing host conversation or dead air, and recommends crisp trim bounds.
 */
export async function inspectSignatureClipWithGemini(params: {
  audioBase64: string;
  mimeType: 'audio/mp3' | 'audio/wav';
  durationSec: number;
  showName: string;
  label: string;
  category: string;
  aiModelMode?: AiModelMode;
}): Promise<{
  sponsorOrJingleName: string;
  suggestedCleanLabel: string;
  transcriptStart: string;
  transcriptEnd: string;
  fullSummary: string;
  hasMissingBeginning: boolean;
  hasMissingEnding: boolean;
  hasConversationBleedStart: boolean;
  hasConversationBleedEnd: boolean;
  recommendedTrimStartSec: number;
  recommendedTrimEndSec: number;
  boundaryStatus: SignatureBoundaryStatus;
  boundaryNotes: string;
  confidence: number;
}> {
  const dur = Math.max(0.5, Number(params.durationSec.toFixed(2)));
  const promptText = `You are a precision podcast ad signature auditor.
Inspect this ${dur.toFixed(1)}-second saved ad/jingle audio clip from the show "${params.showName}" (current label: "${params.label}", category: "${params.category}").

Your job is to verify whether this clip captures the EXACT, CRISP beginning and ending of the advertisement or theme bumper — with zero missing opening/closing words and zero host conversation bleed.

Evaluate carefully:
1. "sponsorOrJingleName": Exact brand/sponsor or jingle name heard (e.g., "BetterHelp", "Shopify", "Opening Theme Jingle", "Network Pre-Roll Promo").
2. "suggestedCleanLabel": Short, descriptive signature label (e.g., "BetterHelp - 10% Off Sponsor Read" or "Opening Theme Music").
3. "transcriptStart": Exact first 8-12 spoken words at the start of the clip (or "[music/jingle]" if instrumental).
4. "transcriptEnd": Exact last 8-12 spoken words at the end of the clip (or "[music/jingle]" if instrumental).
5. "fullSummary": Concise 1-sentence summary of what this ad/jingle promotes and any promo code/URL mentioned.
6. "hasMissingBeginning": true ONLY if the ad/jingle cuts in abruptly mid-word, mid-sentence, or clearly misses the real start of the ad/jingle.
7. "hasMissingEnding": true ONLY if the ad/jingle cuts off abruptly mid-word, mid-sentence, or stops before the call-to-action/URL/jingle finishes.
8. "hasConversationBleedStart": true if there is normal podcast host/guest conversation, laughter, or >1.0s of dead air BEFORE the ad starts.
9. "hasConversationBleedEnd": true if there is normal podcast host/guest conversation, laughter, or >1.0s of dead air AFTER the ad finishes.
10. "recommendedTrimStartSec": Exact timestamp (0.0 to ${dur.toFixed(2)}) inside this clip where the actual ad/jingle begins cleanly. Use 0.0 if the start is already clean.
11. "recommendedTrimEndSec": Exact timestamp (0.0 to ${dur.toFixed(2)}) inside this clip where the actual ad/jingle finishes cleanly. Use ${dur.toFixed(2)} if the end is already clean.
12. "isNotAnAd": true ONLY if the entire clip is genuine normal podcast conversation/interview with NO commercial, sponsor read, promo, CTA, or music bumper.
13. "boundaryNotes": 1 clear plain-language sentence explaining the beginning/ending quality or what needs trimming.
14. "confidence": 0.0 to 1.0 confidence in your assessment.`;

  const schema = {
    type: Type.OBJECT,
    properties: {
      sponsorOrJingleName: { type: Type.STRING },
      suggestedCleanLabel: { type: Type.STRING },
      transcriptStart: { type: Type.STRING },
      transcriptEnd: { type: Type.STRING },
      fullSummary: { type: Type.STRING },
      hasMissingBeginning: { type: Type.BOOLEAN },
      hasMissingEnding: { type: Type.BOOLEAN },
      hasConversationBleedStart: { type: Type.BOOLEAN },
      hasConversationBleedEnd: { type: Type.BOOLEAN },
      recommendedTrimStartSec: { type: Type.NUMBER },
      recommendedTrimEndSec: { type: Type.NUMBER },
      isNotAnAd: { type: Type.BOOLEAN },
      boundaryNotes: { type: Type.STRING },
      confidence: { type: Type.NUMBER },
    },
    required: [
      'sponsorOrJingleName',
      'suggestedCleanLabel',
      'transcriptStart',
      'transcriptEnd',
      'fullSummary',
      'hasMissingBeginning',
      'hasMissingEnding',
      'hasConversationBleedStart',
      'hasConversationBleedEnd',
      'recommendedTrimStartSec',
      'recommendedTrimEndSec',
      'isNotAnAd',
      'boundaryNotes',
      'confidence',
    ],
  };

  const parsed = await callGeminiStructuredJson<{
    sponsorOrJingleName?: string;
    suggestedCleanLabel?: string;
    transcriptStart?: string;
    transcriptEnd?: string;
    fullSummary?: string;
    hasMissingBeginning?: boolean;
    hasMissingEnding?: boolean;
    hasConversationBleedStart?: boolean;
    hasConversationBleedEnd?: boolean;
    recommendedTrimStartSec?: number;
    recommendedTrimEndSec?: number;
    isNotAnAd?: boolean;
    boundaryNotes?: string;
    confidence?: number;
  }>({
    parts: [
      {
        inlineData: {
          mimeType: params.mimeType,
          data: params.audioBase64,
        },
      },
      { text: promptText },
    ],
    responseSchema: schema,
    contextLabel: `Signature boundary audit (${params.label})`,
    aiModelMode: params.aiModelMode,
  });

  const hasMissingBeginning = Boolean(parsed.hasMissingBeginning);
  const hasMissingEnding = Boolean(parsed.hasMissingEnding);
  const hasConversationBleedStart = Boolean(parsed.hasConversationBleedStart);
  const hasConversationBleedEnd = Boolean(parsed.hasConversationBleedEnd);
  const isNotAnAd = Boolean(parsed.isNotAnAd);

  let trimStart = Math.max(
    0,
    Math.min(dur - 1.5, Number(parsed.recommendedTrimStartSec) || 0)
  );
  let trimEnd = Math.min(
    dur,
    Math.max(trimStart + 1.5, Number(parsed.recommendedTrimEndSec) || dur)
  );

  // Only recommend a trim if we are meaningfully tightening bleed/silence (>= 0.4s)
  const startShave = trimStart;
  const endShave = dur - trimEnd;
  const meaningfulTrim =
    (hasConversationBleedStart && startShave >= 0.4) ||
    (hasConversationBleedEnd && endShave >= 0.4) ||
    startShave >= 0.7 ||
    endShave >= 0.7;

  if (!meaningfulTrim || trimEnd - trimStart < 1.5) {
    trimStart = 0;
    trimEnd = dur;
  }

  let boundaryStatus: SignatureBoundaryStatus = 'crisp';
  if (isNotAnAd) {
    boundaryStatus = 'not-an-ad';
  } else if (meaningfulTrim && !hasMissingBeginning && !hasMissingEnding) {
    boundaryStatus = 'needs-trim';
  } else if (hasMissingBeginning && hasMissingEnding) {
    boundaryStatus = 'incomplete-both';
  } else if (hasMissingBeginning) {
    boundaryStatus = 'incomplete-start';
  } else if (hasMissingEnding) {
    boundaryStatus = 'incomplete-end';
  } else if (meaningfulTrim) {
    boundaryStatus = 'needs-trim';
  }

  return {
    sponsorOrJingleName: String(
      parsed.sponsorOrJingleName || params.label || 'Unknown Ad'
    )
      .trim()
      .slice(0, 120),
    suggestedCleanLabel: String(
      parsed.suggestedCleanLabel || params.label || 'Ad Signature'
    )
      .trim()
      .slice(0, 180),
    transcriptStart: String(parsed.transcriptStart || '').trim().slice(0, 220),
    transcriptEnd: String(parsed.transcriptEnd || '').trim().slice(0, 220),
    fullSummary: String(parsed.fullSummary || '').trim().slice(0, 300),
    hasMissingBeginning,
    hasMissingEnding,
    hasConversationBleedStart,
    hasConversationBleedEnd,
    recommendedTrimStartSec: Number(trimStart.toFixed(2)),
    recommendedTrimEndSec: Number(trimEnd.toFixed(2)),
    boundaryStatus,
    boundaryNotes: String(
      parsed.boundaryNotes ||
        (boundaryStatus === 'crisp'
          ? 'Clean start and end boundaries verified.'
          : 'Review recommended.')
    )
      .trim()
      .slice(0, 320),
    confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0.8)),
  };
}

/**
 * Compares all inspected saved signatures with Gemini to identify duplicate groups —
 * especially duplicates where one signature is missing its beginning or ending compared
 * to a more complete version of the same ad/jingle. When a candidate group has audio clips
 * available, Gemini verifies them directly by listening to the clips side by side.
 */
async function compareAllSignaturesForDuplicatesWithGemini(
  inspections: SignatureInspectionResult[],
  compactAudioBySigId: Map<
    string,
    { base64: string; mimeType: 'audio/mp3' | 'audio/wav' }
  >,
  aiModelMode: AiModelMode = 'balanced'
): Promise<SignatureDuplicateGroup[]> {
  if (inspections.length < 2) return [];

  const rosterText = inspections
    .map(
      (ins, idx) =>
        `[${idx + 1}] id="${ins.signatureId}" | show="${ins.showName}" | label="${
          ins.label
        }" | dur=${ins.durationSec.toFixed(1)}s | hits=${ins.hitCount} | v2=${
          ins.isV2Fingerprint
        } | status=${ins.boundaryStatus} | missingStart=${
          ins.hasMissingBeginning
        } | missingEnd=${ins.hasMissingEnding} | sponsor="${
          ins.sponsorOrJingleName
        }" | starts="${ins.transcriptStart}" | ends="${
          ins.transcriptEnd
        }" | summary="${ins.fullSummary}"`
    )
    .join('\n');

  const comparePrompt = `You are deduplicating a podcast listener's saved Ad Signature library to prevent bloat and ensure every kept signature captures the EXACT beginning and ending of its ad.

Here are all ${inspections.length} saved ad signatures:
${rosterText}

Task: Find EVERY group of 2 or more signatures that represent the SAME advertisement, sponsor read, promo, or theme jingle — INCLUDING partial/truncated duplicates where one clip is missing the beginning or ending of another clip!
Rules:
1. Two signatures are duplicates if they are the same commercial/spot/jingle (even if saved under slightly different labels, slightly different durations, or across different shows for network-inserted ads, OR if one is a shorter clipped subset of the other missing its opening/closing seconds).
2. Do NOT group genuinely different ads (e.g., two completely different sponsors, or two totally different scripts/recordings for the same sponsor with different promo details).
3. Inside each duplicate group, pick the SINGLE BEST "keepSignatureId":
   - STRONGLY prefer the signature with BOTH a complete beginning (missingStart=false) AND a complete ending (missingEnd=false).
   - Never keep a truncated clip missing its beginning or ending over a full-length version of the same ad.
   - Prefer crisp or cleanly trimmable boundaries, v2=true fingerprints, and higher hit counts on ties.
4. Put all other redundant/partial signature IDs from that group into "removeSignatureIds".
5. Write a clear, concise "reason" explaining why the kept signature is better and which edges were missing or duplicated.
6. If there are NO duplicates at all, return "groups": [].`;

  const groupSchema = {
    type: Type.OBJECT,
    properties: {
      groups: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            groupTitle: { type: Type.STRING },
            keepSignatureId: { type: Type.STRING },
            removeSignatureIds: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            reason: { type: Type.STRING },
          },
          required: [
            'groupTitle',
            'keepSignatureId',
            'removeSignatureIds',
            'reason',
          ],
        },
      },
    },
    required: ['groups'],
  };

  const rough = await callGeminiStructuredJson<{
    groups?: Array<{
      groupTitle?: string;
      keepSignatureId?: string;
      removeSignatureIds?: string[];
      reason?: string;
    }>;
  }>({
    parts: [{ text: comparePrompt }],
    responseSchema: groupSchema,
    contextLabel: 'Cross-signature duplicate comparison',
    aiModelMode,
  });

  const byId = new Map(inspections.map((i) => [i.signatureId, i]));
  const rawGroups = Array.isArray(rough.groups) ? rough.groups : [];
  const verifiedGroups: SignatureDuplicateGroup[] = [];
  const alreadyAssigned = new Set<string>();

  for (let gIdx = 0; gIdx < rawGroups.length; gIdx++) {
    const g = rawGroups[gIdx];
    const memberIds = Array.from(
      new Set(
        [
          String(g.keepSignatureId || '').trim(),
          ...(Array.isArray(g.removeSignatureIds)
            ? g.removeSignatureIds.map((x) => String(x || '').trim())
            : []),
        ].filter((id) => id && byId.has(id) && !alreadyAssigned.has(id))
      )
    );
    if (memberIds.length < 2) continue;

    let keepId = memberIds.includes(String(g.keepSignatureId || '').trim())
      ? String(g.keepSignatureId).trim()
      : memberIds[0];
    let removeIds = memberIds.filter((id) => id !== keepId);
    let reason = String(g.reason || 'Duplicate ad signature detected.').trim();
    let groupTitle = String(
      g.groupTitle || byId.get(keepId)?.sponsorOrJingleName || 'Duplicate Ad'
    ).trim();
    let audioVerified = false;

    // Ear-level multimodal audio verification when >=2 members have audio clips (up to 5 clips)
    const audioMembers = memberIds
      .filter((id) => compactAudioBySigId.has(id))
      .slice(0, 5);
    if (audioMembers.length >= 2) {
      try {
        const audioParts: Array<
          | { text: string }
          | { inlineData: { mimeType: string; data: string } }
        > = [];
        for (let mIdx = 0; mIdx < audioMembers.length; mIdx++) {
          const mid = audioMembers[mIdx];
          const ins = byId.get(mid)!;
          const clip = compactAudioBySigId.get(mid)!;
          audioParts.push({
            text: `AUDIO CLIP #${mIdx + 1}: signatureId="${mid}" | label="${
              ins.label
            }" | duration=${ins.durationSec.toFixed(1)}s | hitCount=${
              ins.hitCount
            }`,
          });
          audioParts.push({
            inlineData: {
              mimeType: clip.mimeType,
              data: clip.base64,
            },
          });
        }
        audioParts.push({
          text: `Listen closely to these ${audioMembers.length} saved ad signature clips side by side.
Confirm:
1. Are they actually the SAME underlying advertisement/jingle recording (including where one is a truncated/clipped version missing its beginning or ending)?
2. If YES ("areSameAd": true), choose the SINGLE most complete, crispest clip as "keepSignatureId" (the one with the fullest exact beginning and ending, NOT cut off early or starting late) and list all redundant/partial clip IDs in "removeSignatureIds".
3. If they are actually DIFFERENT ads/scripts that should both be kept, set "areSameAd": false.`,
        });

        const verifyRes = await callGeminiStructuredJson<{
          areSameAd?: boolean;
          keepSignatureId?: string;
          removeSignatureIds?: string[];
          reason?: string;
        }>({
          parts: audioParts,
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              areSameAd: { type: Type.BOOLEAN },
              keepSignatureId: { type: Type.STRING },
              removeSignatureIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              reason: { type: Type.STRING },
            },
            required: [
              'areSameAd',
              'keepSignatureId',
              'removeSignatureIds',
              'reason',
            ],
          },
          contextLabel: `Side-by-side audio verification (${groupTitle})`,
          aiModelMode,
        });

        if (verifyRes.areSameAd === false) {
          // Gemini listened to the actual audio and confirmed they are distinct ads!
          continue;
        }
        audioVerified = true;
        if (
          verifyRes.keepSignatureId &&
          memberIds.includes(verifyRes.keepSignatureId)
        ) {
          keepId = verifyRes.keepSignatureId;
          const verifiedRemoves = Array.isArray(verifyRes.removeSignatureIds)
            ? verifyRes.removeSignatureIds.filter(
                (id) => id !== keepId && memberIds.includes(id)
              )
            : [];
          removeIds =
            verifiedRemoves.length > 0
              ? verifiedRemoves
              : memberIds.filter((id) => id !== keepId);
        }
        if (verifyRes.reason?.trim()) {
          reason = verifyRes.reason.trim();
        }
      } catch (verifyErr) {
        console.warn('Side-by-side duplicate audio verification fallback:', verifyErr);
      }
    }

    if (removeIds.length === 0) continue;

    const finalMembers = [keepId, ...removeIds];
    finalMembers.forEach((id) => alreadyAssigned.add(id));

    const combinedHitCount = finalMembers.reduce(
      (sum, id) => sum + (byId.get(id)?.hitCount || 0),
      0
    );

    verifiedGroups.push({
      groupId: `dup-${gIdx + 1}-${keepId.slice(-8)}`,
      groupTitle: groupTitle.slice(0, 140),
      keepSignatureId: keepId,
      removeSignatureIds: removeIds,
      reason: reason.slice(0, 360),
      combinedHitCount,
      audioVerified,
    });
  }

  return verifiedGroups;
}

/**
 * Dedicated Pre-Save Verification Guard called before saving a newly approved ad signature:
 * 1) Inspects the candidate audio clip with Gemini to trim any leading/trailing host bleed or dead air.
 * 2) Compares the candidate against existing saved signatures for the same show (downloading up to 6
 *    existing clips from Drive) so partial duplicates missing beginnings/endings are prevented, and
 *    more complete new captures upgrade/replace older truncated signatures!
 */
export async function verifyCandidateSignatureBeforeSave(params: {
  accessToken: string;
  candidateWavPath: string;
  candidateStartSec: number;
  candidateEndSec: number;
  showName: string;
  label: string;
  category: string;
  existingSignatures: ServerAdSignature[];
  tmpPrefix: string;
  tmpFilesToClean: string[];
  aiModelMode?: AiModelMode;
}): Promise<{
  action: 'save-new' | 'duplicate-keep-existing' | 'replace-existing';
  adjustedStartSec: number;
  adjustedEndSec: number;
  suggestedLabel?: string;
  matchedExistingSig?: ServerAdSignature;
  supersededSignatures: ServerAdSignature[];
  note: string;
}> {
  const rawDur = Math.max(
    0.5,
    Number((params.candidateEndSec - params.candidateStartSec).toFixed(2))
  );

  // 1. Inspect candidate boundaries with Gemini
  const candMp3Path = `${params.tmpPrefix}_presave_cand.mp3`;
  params.tmpFilesToClean.push(candMp3Path);
  const candAudio = await encodeCompactMp3ForGemini(
    params.candidateWavPath,
    candMp3Path
  );

  const inspection = await inspectSignatureClipWithGemini({
    audioBase64: candAudio.base64,
    mimeType: candAudio.mimeType,
    durationSec: rawDur,
    showName: params.showName,
    label: params.label,
    category: params.category,
    aiModelMode: params.aiModelMode,
  });

  // Tighten boundaries if Gemini found host conversation bleed or dead air
  let adjustedStartSec = params.candidateStartSec;
  let adjustedEndSec = params.candidateEndSec;
  if (
    inspection.boundaryStatus === 'needs-trim' &&
    inspection.recommendedTrimEndSec - inspection.recommendedTrimStartSec >= 1.5
  ) {
    adjustedStartSec = Number(
      (params.candidateStartSec + inspection.recommendedTrimStartSec).toFixed(2)
    );
    adjustedEndSec = Number(
      (params.candidateStartSec + inspection.recommendedTrimEndSec).toFixed(2)
    );
  }

  const isGenericLabel =
    /^(pre-roll|mid-roll|post-roll|opening theme|closing theme|confirmed ad)/i.test(
      params.label.trim()
    );
  const suggestedLabel =
    isGenericLabel && inspection.suggestedCleanLabel
      ? inspection.suggestedCleanLabel
      : undefined;

  // 2. Compare candidate against existing saved signatures for this show (plus top global hits)
  const normShow = params.showName.trim().toLowerCase();
  const relevantExisting = params.existingSignatures
    .filter(
      (s) =>
        s.showName.trim().toLowerCase() === normShow ||
        Math.abs(s.durationSec - rawDur) <= Math.max(15, rawDur * 0.65)
    )
    .slice(0, 6);

  if (relevantExisting.length === 0) {
    return {
      action: 'save-new',
      adjustedStartSec,
      adjustedEndSec,
      suggestedLabel,
      supersededSignatures: [],
      note: inspection.boundaryNotes,
    };
  }

  // Download audio clips for existing signatures from Drive so Gemini can compare ear-to-ear
  const existingParts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];
  const attachedExisting: ServerAdSignature[] = [];

  for (let i = 0; i < relevantExisting.length; i++) {
    const ex = relevantExisting[i];
    const dl = await downloadSignatureClipFromDrive(params.accessToken, ex);
    if (!dl) continue;
    const exWavPath = `${params.tmpPrefix}_presave_ex_${i}.wav`;
    const exMp3Path = `${params.tmpPrefix}_presave_ex_${i}.mp3`;
    params.tmpFilesToClean.push(exWavPath, exMp3Path);
    await fs.promises.writeFile(exWavPath, dl.buffer);
    const exAudio = await encodeCompactMp3ForGemini(exWavPath, exMp3Path);
    attachedExisting.push(ex);
    existingParts.push({
      text: `EXISTING SIGNATURE #${attachedExisting.length}: signatureId="${
        ex.signatureId
      }" | show="${ex.showName}" | label="${
        ex.label
      }" | duration=${ex.durationSec.toFixed(1)}s | hitCount=${ex.hitCount}`,
    });
    existingParts.push({
      inlineData: {
        mimeType: exAudio.mimeType,
        data: exAudio.base64,
      },
    });
  }

  if (attachedExisting.length === 0) {
    return {
      action: 'save-new',
      adjustedStartSec,
      adjustedEndSec,
      suggestedLabel,
      supersededSignatures: [],
      note: inspection.boundaryNotes,
    };
  }

  const compareParts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [
    {
      text: `NEW CANDIDATE AD SIGNATURE: show="${params.showName}" | label="${
        params.label
      }" | duration=${rawDur.toFixed(1)}s | missingStart=${
        inspection.hasMissingBeginning
      } | missingEnd=${inspection.hasMissingEnding}`,
    },
    {
      inlineData: {
        mimeType: candAudio.mimeType,
        data: candAudio.base64,
      },
    },
    ...existingParts,
    {
      text: `Compare the NEW CANDIDATE AD SIGNATURE against the ${attachedExisting.length} EXISTING SAVED SIGNATURES above.
Goal: Prevent duplicate bloat (especially duplicates with missing beginnings or missing endings) and ensure crisp full-ad signatures.
Choose one "decision":
- "duplicate-keep-existing": The candidate is the SAME ad/jingle as one of the existing signatures, AND that existing signature is already equal or MORE complete (e.g., candidate is missing its beginning or ending, or is basically identical). Set "matchedSignatureId" to that existing signatureId.
- "replace-existing": The candidate is the SAME ad/jingle as one or more existing signatures, AND the NEW candidate is noticeably MORE COMPLETE or crisper (e.g., the existing signature was missing its beginning or ending, while the new candidate captures the full ad!). List the partial/inferior existing ID(s) in "replaceSignatureIds".
- "save-new": The candidate is a genuinely different ad/jingle not represented in the existing signatures.`,
    },
  ];

  const cmp = await callGeminiStructuredJson<{
    decision?: 'save-new' | 'duplicate-keep-existing' | 'replace-existing';
    matchedSignatureId?: string | null;
    replaceSignatureIds?: string[];
    reason?: string;
  }>({
    parts: compareParts,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        decision: { type: Type.STRING },
        matchedSignatureId: { type: Type.STRING, nullable: true },
        replaceSignatureIds: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        reason: { type: Type.STRING },
      },
      required: ['decision', 'reason'],
    },
    contextLabel: 'Pre-save duplicate & completeness verification',
    aiModelMode: params.aiModelMode,
  });

  const exById = new Map(attachedExisting.map((s) => [s.signatureId, s]));

  if (
    cmp.decision === 'duplicate-keep-existing' &&
    cmp.matchedSignatureId &&
    exById.has(cmp.matchedSignatureId)
  ) {
    return {
      action: 'duplicate-keep-existing',
      adjustedStartSec,
      adjustedEndSec,
      suggestedLabel,
      matchedExistingSig: exById.get(cmp.matchedSignatureId),
      supersededSignatures: [],
      note: String(
        cmp.reason || 'Matched more complete existing saved signature.'
      ),
    };
  }

  if (cmp.decision === 'replace-existing') {
    const toReplace = (cmp.replaceSignatureIds || [])
      .map((id) => exById.get(id))
      .filter((s): s is ServerAdSignature => Boolean(s));
    if (toReplace.length > 0) {
      return {
        action: 'replace-existing',
        adjustedStartSec,
        adjustedEndSec,
        suggestedLabel,
        supersededSignatures: toReplace,
        note: String(
          cmp.reason ||
            'New candidate is more complete than older partial signature.'
        ),
      };
    }
  }

  return {
    action: 'save-new',
    adjustedStartSec,
    adjustedEndSec,
    suggestedLabel,
    supersededSignatures: [],
    note: String(cmp.reason || inspection.boundaryNotes),
  };
}

/**
 * Registers the dedicated Gemini Signature Audit & Deduplication Express routes:
 * - POST /api/signatures/audit
 * - GET  /api/signatures/audit/:sessionId/preview
 * - POST /api/signatures/audit/:sessionId/apply-trim
 * - DELETE /api/signatures/audit/:sessionId
 */
export function registerSignatureAuditRoutes(app: Express): void {
  startAuditSessionSweeper();

  // Run full Gemini Signature Verification, Boundary Quality & Duplicate Audit
  app.post('/api/signatures/audit', async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error:
            'Google Drive authorization is required so Gemini can listen to your saved ad signature clips.',
        });
      }

      const {
        signatures = [],
        showFilter = 'all',
        aiModelMode: rawAiModelMode,
      } = req.body as {
        signatures?: AuditInputSignature[];
        showFilter?: string;
        aiModelMode?: AiModelMode;
      };
      const aiModelMode: AiModelMode =
        rawAiModelMode === 'groq'
          ? 'groq'
          : rawAiModelMode === 'flash-lite'
          ? 'flash-lite'
          : 'balanced';

      const targetSigs = (Array.isArray(signatures) ? signatures : [])
        .filter((s) => s && s.signatureId)
        .filter((s) =>
          showFilter && showFilter !== 'all' ? s.showName === showFilter : true
        )
        .slice(0, 30);

      if (targetSigs.length === 0) {
        return res.status(400).json({
          error: 'No saved ad signatures found to audit.',
        });
      }

      const sessionId = `audit-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const tmpPrefix = path.join(os.tmpdir(), `podcut_${sessionId}`);
      const tmpFiles: string[] = [];
      const clipWavBySigId = new Map<string, string>();
      const clipDurBySigId = new Map<string, number>();
      const sigMetaById = new Map<string, AuditInputSignature>();
      const compactAudioBySigId = new Map<
        string,
        { base64: string; mimeType: 'audio/mp3' | 'audio/wav' }
      >();

      // Fetch Drive clip index once so fallback lookups are super fast
      let cachedAllDriveClips: Array<{
        id: string;
        name: string;
        mimeType?: string;
      }> = [];
      try {
        const searchQ = encodeURIComponent(
          "name contains '_ad_clip.wav' and trashed = false"
        );
        const searchRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q=${searchQ}&pageSize=100&orderBy=modifiedTime desc&fields=files(id,name,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        );
        if (searchRes.ok) {
          const searchData = (await searchRes.json()) as {
            files?: Array<{ id: string; name: string; mimeType?: string }>;
          };
          cachedAllDriveClips = searchData.files || [];
        }
      } catch {
        // non-fatal
      }

      const inspections: SignatureInspectionResult[] = [];

      // Inspect each signature clip (concurrency 3 for fast turnaround without hitting rate limits)
      const inspectOne = async (
        sig: AuditInputSignature,
        idx: number
      ): Promise<SignatureInspectionResult> => {
        sigMetaById.set(sig.signatureId, sig);
        const isV2 = Boolean(sig.headFingerprint?.startsWith('v2:'));
        const dl = await downloadSignatureClipFromDrive(
          accessToken,
          sig,
          cachedAllDriveClips
        );

        if (!dl) {
          return {
            signatureId: sig.signatureId,
            showName: sig.showName,
            label: sig.label,
            category: sig.category,
            durationSec: sig.durationSec,
            hitCount: sig.hitCount || 0,
            hasAudio: false,
            isV2Fingerprint: isV2,
            driveSignatureFileLink: sig.driveSignatureFileLink,
            sponsorOrJingleName: sig.label,
            suggestedCleanLabel: sig.label,
            transcriptStart: '',
            transcriptEnd: '',
            fullSummary:
              'Audio clip not found in Google Drive (inspected from metadata only).',
            hasMissingBeginning: false,
            hasMissingEnding: false,
            hasConversationBleedStart: false,
            hasConversationBleedEnd: false,
            recommendedTrimStartSec: 0,
            recommendedTrimEndSec: sig.durationSec,
            trimmedDurationSec: sig.durationSec,
            boundaryStatus: 'no-audio',
            boundaryNotes:
              'No _ad_clip.wav found on Drive — metadata checked for duplicate names only.',
            confidence: 0.4,
          };
        }

        const wavPath = `${tmpPrefix}_${idx}_orig.wav`;
        const mp3Path = `${tmpPrefix}_${idx}_gem.mp3`;
        tmpFiles.push(wavPath, mp3Path);
        await fs.promises.writeFile(wavPath, dl.buffer);

        const probedDur = await getExactDurationWithFfprobe(wavPath);
        const effectiveDur =
          probedDur && probedDur >= 0.5 ? probedDur : sig.durationSec;

        clipWavBySigId.set(sig.signatureId, wavPath);
        clipDurBySigId.set(sig.signatureId, effectiveDur);

        const compact = await encodeCompactMp3ForGemini(wavPath, mp3Path);
        compactAudioBySigId.set(sig.signatureId, compact);

        const aiRes = await inspectSignatureClipWithGemini({
          audioBase64: compact.base64,
          mimeType: compact.mimeType,
          durationSec: effectiveDur,
          showName: sig.showName,
          label: sig.label,
          category: sig.category,
          aiModelMode,
        });

        const trimmedDur = Number(
          Math.max(
            0.5,
            aiRes.recommendedTrimEndSec - aiRes.recommendedTrimStartSec
          ).toFixed(2)
        );

        return {
          signatureId: sig.signatureId,
          showName: sig.showName,
          label: sig.label,
          category: sig.category,
          durationSec: Number(effectiveDur.toFixed(2)),
          hitCount: sig.hitCount || 0,
          hasAudio: true,
          isV2Fingerprint: isV2,
          driveSignatureFileLink: sig.driveSignatureFileLink,
          sponsorOrJingleName: aiRes.sponsorOrJingleName,
          suggestedCleanLabel: aiRes.suggestedCleanLabel,
          transcriptStart: aiRes.transcriptStart,
          transcriptEnd: aiRes.transcriptEnd,
          fullSummary: aiRes.fullSummary,
          hasMissingBeginning: aiRes.hasMissingBeginning,
          hasMissingEnding: aiRes.hasMissingEnding,
          hasConversationBleedStart: aiRes.hasConversationBleedStart,
          hasConversationBleedEnd: aiRes.hasConversationBleedEnd,
          recommendedTrimStartSec: aiRes.recommendedTrimStartSec,
          recommendedTrimEndSec: aiRes.recommendedTrimEndSec,
          trimmedDurationSec: trimmedDur,
          boundaryStatus: aiRes.boundaryStatus,
          boundaryNotes: aiRes.boundaryNotes,
          confidence: aiRes.confidence,
        };
      };

      const CONCURRENCY = 3;
      for (let i = 0; i < targetSigs.length; i += CONCURRENCY) {
        const batch = targetSigs.slice(i, i + CONCURRENCY);
        const batchResults = await Promise.all(
          batch.map((sig, offset) => inspectOne(sig, i + offset))
        );
        inspections.push(...batchResults);
      }

      // Cross-signature Gemini duplicate & completeness comparison
      const duplicateGroups = await compareAllSignaturesForDuplicatesWithGemini(
        inspections,
        compactAudioBySigId,
        aiModelMode
      );

      const nowMs = Date.now();
      auditSessionsMap.set(sessionId, {
        sessionId,
        createdAtMs: nowMs,
        lastTouchedMs: nowMs,
        tmpFiles,
        clipWavBySigId,
        clipDurBySigId,
        sigMetaById,
      });

      const { exp, sig: previewSig } = signTempMediaToken(`audit:${sessionId}`);

      const duplicateRemoveSet = new Set(
        duplicateGroups.flatMap((g) => g.removeSignatureIds)
      );
      const needsTrimCount = inspections.filter(
        (i) =>
          !duplicateRemoveSet.has(i.signatureId) &&
          i.boundaryStatus === 'needs-trim'
      ).length;
      const incompleteCount = inspections.filter(
        (i) =>
          !duplicateRemoveSet.has(i.signatureId) &&
          (i.boundaryStatus === 'incomplete-start' ||
            i.boundaryStatus === 'incomplete-end' ||
            i.boundaryStatus === 'incomplete-both' ||
            i.boundaryStatus === 'not-an-ad')
      ).length;
      const crispCount = inspections.filter(
        (i) =>
          !duplicateRemoveSet.has(i.signatureId) && i.boundaryStatus === 'crisp'
      ).length;

      return res.json({
        sessionId,
        previewExp: String(exp),
        previewSig,
        summary: {
          totalChecked: inspections.length,
          withAudioCount: inspections.filter((i) => i.hasAudio).length,
          duplicateGroupsCount: duplicateGroups.length,
          duplicatesToRemoveCount: duplicateRemoveSet.size,
          needsTrimCount,
          incompleteCount,
          crispCount,
        },
        inspections,
        duplicateGroups,
      });
    } catch (err: unknown) {
      console.error('Signature audit error:', err);
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to audit saved ad signatures with Gemini.';
      return res.status(500).json({ error: msg });
    }
  });

  // Signed preview stream for original or trimmed signature audio inside the Audit Modal
  app.get('/api/signatures/audit/:sessionId/preview', async (req, res) => {
    const sessionId = req.params.sessionId;
    if (
      !verifyTempMediaToken(`audit:${sessionId}`, req.query.exp, req.query.sig)
    ) {
      return res.status(403).json({ error: 'Invalid or expired preview token.' });
    }
    const entry = auditSessionsMap.get(sessionId);
    if (!entry) {
      return res.status(404).json({ error: 'Audit session expired.' });
    }
    entry.lastTouchedMs = Date.now();

    const signatureId = String(req.query.signatureId || '').trim();
    const wavPath = entry.clipWavBySigId.get(signatureId);
    if (!wavPath || !fs.existsSync(wavPath)) {
      return res.status(404).json({ error: 'Audio clip unavailable.' });
    }

    try {
      const startParam = Number(req.query.start);
      const endParam = Number(req.query.end);
      const totalDur = entry.clipDurBySigId.get(signatureId) || 30;

      if (
        Number.isFinite(startParam) &&
        Number.isFinite(endParam) &&
        endParam > startParam + 0.3 &&
        (startParam > 0.05 || endParam < totalDur - 0.05)
      ) {
        const s = Math.max(0, Math.min(totalDur - 0.5, startParam));
        const e = Math.min(totalDur, Math.max(s + 0.5, endParam));
        const slicePath = `${wavPath}_trim_${Math.round(s * 10)}_${Math.round(
          e * 10
        )}.wav`;
        entry.tmpFiles.push(slicePath);
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            String(s),
            '-t',
            String(Number((e - s).toFixed(2))),
            '-i',
            wavPath,
            '-ac',
            '1',
            '-ar',
            '16000',
            slicePath,
          ],
          { timeout: 20000 }
        );
        if (fs.existsSync(slicePath)) {
          const buf = await fs.promises.readFile(slicePath);
          res.setHeader('Content-Type', 'audio/wav');
          return res.send(buf);
        }
      }

      const origBuf = await fs.promises.readFile(wavPath);
      res.setHeader('Content-Type', 'audio/wav');
      return res.send(origBuf);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Unable to stream preview clip.';
      return res.status(500).json({ error: msg });
    }
  });

  // Trim a signature clip, snap to micro-silence, re-extract v2 spectral fingerprint, and upload to Drive
  app.post('/api/signatures/audit/:sessionId/apply-trim', async (req, res) => {
    const sessionId = req.params.sessionId;
    const entry = auditSessionsMap.get(sessionId);
    if (!entry) {
      return res.status(404).json({
        error: 'Audit session expired. Please re-run the signature audit.',
      });
    }
    entry.lastTouchedMs = Date.now();

    try {
      const authHeader = req.headers.authorization || '';
      const accessToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!accessToken) {
        return res.status(401).json({
          error: 'Google Drive authorization required to save trimmed signature.',
        });
      }

      const {
        signatureId = '',
        trimStartSec = 0,
        trimEndSec = 0,
        label,
        showName,
        category,
        rootFolderName = 'PodCut Studio Library',
      } = req.body as {
        signatureId?: string;
        trimStartSec?: number;
        trimEndSec?: number;
        label?: string;
        showName?: string;
        category?: string;
        rootFolderName?: string;
      };

      const wavPath = entry.clipWavBySigId.get(signatureId);
      const origMeta = entry.sigMetaById.get(signatureId);
      const totalDur = entry.clipDurBySigId.get(signatureId) || origMeta?.durationSec || 0;
      if (!wavPath || !fs.existsSync(wavPath) || !origMeta) {
        return res.status(404).json({
          error: 'Original audio clip not found in audit session.',
        });
      }

      // Decode to 8kHz mono PCM for micro-silence snapping + v2 spectral fingerprinting
      const scan8kPath = `${wavPath}_8k.wav`;
      entry.tmpFiles.push(scan8kPath);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          wavPath,
          '-ac',
          '1',
          '-ar',
          '8000',
          scan8kPath,
        ],
        { timeout: 25000 }
      );
      const pcm8kBuf = await fs.promises.readFile(scan8kPath);

      const clampedStart = Math.max(
        0,
        Math.min(Math.max(0, totalDur - 1.0), Number(trimStartSec) || 0)
      );
      const clampedEnd = Math.min(
        totalDur,
        Math.max(clampedStart + 1.0, Number(trimEndSec) || totalDur)
      );

      const snappedStart = snapCutBoundaryToMicroSilence(
        pcm8kBuf,
        8000,
        clampedStart,
        totalDur,
        0.25
      );
      const snappedEnd = snapCutBoundaryToMicroSilence(
        pcm8kBuf,
        8000,
        clampedEnd,
        totalDur,
        0.25
      );
      const finalStart = Number(snappedStart.toFixed(2));
      const finalEnd = Number(
        (snappedEnd > snappedStart + 1.0 ? snappedEnd : clampedEnd).toFixed(2)
      );

      const fp = extractServerPcmAcousticFingerprint(
        pcm8kBuf,
        8000,
        finalStart,
        finalEnd
      );

      // Slice crisp 16kHz WAV for Drive _ad_clip.wav + local cache
      const trimmed16kPath = `${wavPath}_crisp_${Date.now()}.wav`;
      entry.tmpFiles.push(trimmed16kPath);
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(finalStart),
          '-t',
          String(Math.max(1, Number((finalEnd - finalStart).toFixed(2)))),
          '-i',
          wavPath,
          '-ac',
          '1',
          '-ar',
          '16000',
          trimmed16kPath,
        ],
        { timeout: 25000 }
      );
      const trimmedWavBuf = await fs.promises.readFile(trimmed16kPath);

      const effectiveShow = sanitizeDriveEntryName(
        showName || origMeta.showName || 'General Podcasts',
        'General Podcasts'
      );
      const effectiveLabel =
        String(label || origMeta.label || 'Trimmed Ad Signature')
          .trim()
          .slice(0, 200) || 'Trimmed Ad Signature';
      const effectiveCategory = category || origMeta.category || 'mid-roll-ad';

      const hierarchy = await ensureNestedDriveWorkspaceHierarchy(
        accessToken,
        'root',
        rootFolderName || 'PodCut Studio Library',
        effectiveShow
      );

      const safeClipBase = sanitizeDriveEntryName(
        `${effectiveShow} - ${effectiveLabel} (${fp.durationSec}s)`,
        fp.fingerprintHash
      ).replace(/\s+/g, '_');

      const uploadedClip = await uploadBufferToGoogleDrive(
        accessToken,
        hierarchy.adSignaturesShowFolderId,
        `${safeClipBase}_ad_clip.wav`,
        'audio/wav',
        trimmedWavBuf
      );

      const cleanHash = fp.fingerprintHash
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 100);
      const newSignatureId = `sig-${cleanHash || Date.now()}`;

      const sigJsonBuf = Buffer.from(
        JSON.stringify(
          {
            signatureId: newSignatureId,
            showName: effectiveShow,
            label: effectiveLabel,
            category: effectiveCategory,
            durationSec: fp.durationSec,
            fingerprintHash: fp.fingerprintHash,
            headFingerprint: fp.headFingerprint,
            tailFingerprint: fp.tailFingerprint,
            fullFingerprint: fp.fullFingerprint,
            sourceType: origMeta.sourceType || 'manual-ui',
            adClipDriveFileId: uploadedClip.id,
            adClipDriveFileLink: uploadedClip.webViewLink,
            trimmedFromSignatureId: signatureId,
            exportedAt: new Date().toISOString(),
          },
          null,
          2
        ),
        'utf-8'
      );

      const uploadedSigJson = await uploadBufferToGoogleDrive(
        accessToken,
        hierarchy.adSignaturesShowFolderId,
        `${safeClipBase}_signature.json`,
        'application/json; charset=utf-8',
        sigJsonBuf
      );

      // Trash old untrimmed Drive files if this created a new hash/signatureId
      if (origMeta.driveSignatureFileLink) {
        await trashSignatureFilesFromDrive(accessToken, origMeta).catch(
          () => 0
        );
      }

      return res.json({
        ok: true,
        oldSignatureId: signatureId,
        newSignature: {
          signatureId: newSignatureId,
          showName: effectiveShow,
          label: effectiveLabel,
          category: effectiveCategory,
          durationSec: fp.durationSec,
          fingerprintHash: fp.fingerprintHash,
          headFingerprint: fp.headFingerprint,
          tailFingerprint: fp.tailFingerprint,
          fullFingerprint: fp.fullFingerprint,
          sourceType: origMeta.sourceType || 'manual-ui',
          driveSignatureFileLink: uploadedSigJson.webViewLink,
        },
        trimmedWavBase64: trimmedWavBuf.toString('base64'),
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Failed to apply crisp trim & re-fingerprint signature.';
      return res.status(500).json({ error: msg });
    }
  });

  // Clean up audit session temp files on modal close
  app.delete('/api/signatures/audit/:sessionId', async (req, res) => {
    const sessionId = req.params.sessionId;
    const entry = auditSessionsMap.get(sessionId);
    if (entry) {
      auditSessionsMap.delete(sessionId);
      await cleanupTmpFilesList(entry.tmpFiles);
    }
    return res.json({ ok: true });
  });
}
