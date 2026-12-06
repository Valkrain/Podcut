import crypto from 'crypto';
import type { ServerAdSignature } from './types.ts';
import { findWavDataChunk } from './utils.ts';

/**
 * Computes mean-centered Pearson correlation (-1..1) between two equal-length numeric slices.
 * Returns 0 if either slice is flat/silent (stdDev < minStd) so dead air NEVER matches anything.
 */
export function computeStrictPearsonCorrelation(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  offsetA: number,
  offsetB: number,
  len: number,
  minStd = 0.04
): number {
  if (len < 4) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < len; i++) {
    sumA += a[offsetA + i];
    sumB += b[offsetB + i];
  }
  const meanA = sumA / len;
  const meanB = sumB / len;
  let num = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < len; i++) {
    const da = a[offsetA + i] - meanA;
    const db = b[offsetB + i] - meanB;
    num += da * db;
    varA += da * da;
    varB += db * db;
  }
  const stdA = Math.sqrt(varA / len);
  const stdB = Math.sqrt(varB / len);
  if (stdA < minStd || stdB < minStd) return 0;
  return Math.max(-1, Math.min(1, num / Math.sqrt(varA * varB)));
}

const FP_FFT_N = 128;
const FP_BANDS = 4;
const FP_HOP_SEC = 0.1;

const FP_HANN_128 = (() => {
  const w = new Float32Array(FP_FFT_N);
  for (let i = 0; i < FP_FFT_N; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FP_FFT_N - 1)));
  }
  return w;
})();

const FP_BITREV_128 = (() => {
  const rev = new Uint8Array(FP_FFT_N);
  for (let i = 0; i < FP_FFT_N; i++) {
    let x = i;
    let y = 0;
    for (let b = 0; b < 7; b++) {
      y = (y << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = y;
  }
  return rev;
})();

function compute128Fft4BandLogEnergy(
  pcmWavBuf: Buffer,
  dataOffset: number,
  startSample: number,
  totalSamples: number,
  re: Float32Array,
  im: Float32Array,
  outBands: Float32Array,
  outOffset: number
): void {
  for (let i = 0; i < FP_FFT_N; i++) {
    const sIdx = startSample + i;
    let sample = 0;
    if (sIdx >= 0 && sIdx < totalSamples) {
      const bytePos = dataOffset + sIdx * 2;
      if (bytePos + 1 < pcmWavBuf.length) {
        sample = pcmWavBuf.readInt16LE(bytePos) / 32768;
      }
    }
    const rIdx = FP_BITREV_128[i];
    re[rIdx] = sample * FP_HANN_128[i];
    im[rIdx] = 0;
  }

  for (let size = 2; size <= FP_FFT_N; size <<= 1) {
    const half = size >> 1;
    const stepAngle = (-2 * Math.PI) / size;
    const wStepRe = Math.cos(stepAngle);
    const wStepIm = Math.sin(stepAngle);
    for (let i = 0; i < FP_FFT_N; i += size) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const tRe = wRe * re[vIdx] - wIm * im[vIdx];
        const tIm = wRe * im[vIdx] + wIm * re[vIdx];
        re[vIdx] = re[uIdx] - tRe;
        im[vIdx] = im[uIdx] - tIm;
        re[uIdx] += tRe;
        im[uIdx] += tIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }

  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  for (let k = 2; k <= 5; k++) b0 += re[k] * re[k] + im[k] * im[k];
  for (let k = 6; k <= 13; k++) b1 += re[k] * re[k] + im[k] * im[k];
  for (let k = 14; k <= 29; k++) b2 += re[k] * re[k] + im[k] * im[k];
  for (let k = 30; k <= 62; k++) b3 += re[k] * re[k] + im[k] * im[k];

  outBands[outOffset] += Math.log10(b0 / 4 + 1e-8);
  outBands[outOffset + 1] += Math.log10(b1 / 8 + 1e-8);
  outBands[outOffset + 2] += Math.log10(b2 / 16 + 1e-8);
  outBands[outOffset + 3] += Math.log10(b3 / 33 + 1e-8);
}

export function buildEpisodeSpectralFrames(
  pcmWavBuf: Buffer,
  sampleRate: number
): { frames: Float32Array; numFrames: number; hopSec: number } {
  const { dataOffset, dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(1, Math.floor(dataBytes / 2));
  const hopSamples = Math.max(1, Math.round(sampleRate * FP_HOP_SEC));
  const numFrames = Math.max(1, Math.floor(totalSamples / hopSamples));
  const frames = new Float32Array(numFrames * FP_BANDS);
  const re = new Float32Array(FP_FFT_N);
  const im = new Float32Array(FP_FFT_N);
  const subOffsetA = Math.floor(hopSamples * 0.2);
  const subOffsetB = Math.floor(hopSamples * 0.6);

  for (let f = 0; f < numFrames; f++) {
    const baseSample = f * hopSamples;
    const outOff = f * FP_BANDS;
    compute128Fft4BandLogEnergy(
      pcmWavBuf, dataOffset, baseSample + subOffsetA, totalSamples, re, im, frames, outOff
    );
    compute128Fft4BandLogEnergy(
      pcmWavBuf, dataOffset, baseSample + subOffsetB, totalSamples, re, im, frames, outOff
    );
    frames[outOff] *= 0.5;
    frames[outOff + 1] *= 0.5;
    frames[outOff + 2] *= 0.5;
    frames[outOff + 3] *= 0.5;
  }

  return { frames, numFrames, hopSec: FP_HOP_SEC };
}

function sampleSpectralWindowBandMajorInto(
  frames: Float32Array,
  numFrames: number,
  hopSec: number,
  winStart: number,
  winEnd: number,
  targetFrames: number,
  out: Float32Array
): Float32Array {
  const spanSec = Math.max(0.1, winEnd - winStart);
  for (let i = 0; i < targetFrames; i++) {
    const tSec = winStart + ((i + 0.5) / targetFrames) * spanSec;
    const fFloat = tSec / hopSec;
    const f0 = Math.max(0, Math.min(numFrames - 1, Math.floor(fFloat)));
    const f1 = Math.min(numFrames - 1, f0 + 1);
    const frac = Math.max(0, Math.min(1, fFloat - f0));
    const off0 = f0 * FP_BANDS;
    const off1 = f1 * FP_BANDS;
    for (let b = 0; b < FP_BANDS; b++) {
      out[b * targetFrames + i] =
        frames[off0 + b] * (1 - frac) + frames[off1 + b] * frac;
    }
  }
  return out;
}

function sampleSpectralWindowBandMajor(
  frames: Float32Array,
  numFrames: number,
  hopSec: number,
  winStart: number,
  winEnd: number,
  targetFrames: number
): Float32Array {
  return sampleSpectralWindowBandMajorInto(
    frames,
    numFrames,
    hopSec,
    winStart,
    winEnd,
    targetFrames,
    new Float32Array(FP_BANDS * targetFrames)
  );
}

function encodeV2BandMajorHex(
  bandMajor: Float32Array,
  targetFrames: number
): string {
  const chars: string[] = [];
  for (let b = 0; b < FP_BANDS; b++) {
    const base = b * targetFrames;
    let sum = 0;
    for (let i = 0; i < targetFrames; i++) sum += bandMajor[base + i];
    const mean = sum / targetFrames;
    let sq = 0;
    for (let i = 0; i < targetFrames; i++) {
      const d = bandMajor[base + i] - mean;
      sq += d * d;
    }
    const std = Math.max(0.25, Math.sqrt(sq / targetFrames));
    for (let i = 0; i < targetFrames; i++) {
      const z = (bandMajor[base + i] - mean) / std;
      const q = Math.max(0, Math.min(15, Math.round(((z + 2.5) / 5.0) * 15)));
      chars.push(q.toString(16));
    }
  }
  return `v2:${chars.join('')}`;
}

function decodeV2BandMajorHex(
  fpStr: string
): { values: Float32Array; targetFrames: number } | null {
  if (!fpStr || !fpStr.startsWith('v2:')) return null;
  const hex = fpStr.slice(3).trim();
  if (hex.length < 16 || hex.length % FP_BANDS !== 0) return null;
  const targetFrames = hex.length / FP_BANDS;
  const values = new Float32Array(hex.length);
  for (let i = 0; i < hex.length; i++) {
    const v = parseInt(hex[i], 16);
    values[i] = Number.isFinite(v) ? v / 15 : 0.5;
  }
  return { values, targetFrames };
}

interface V2SpectralMatchStats {
  meanR: number;
  minBandR: number;
  secondMinBandR: number;
  top3MeanR: number;
  voiceCoreMeanR: number;
}

function compareV2BandMajorSubslice(
  vecA: Float32Array,
  strideA: number,
  offsetFramesA: number,
  vecB: Float32Array,
  strideB: number,
  offsetFramesB: number,
  sliceFrames: number,
  minStd = 0.065
): V2SpectralMatchStats {
  const r0 = computeStrictPearsonCorrelation(
    vecA,
    vecB,
    offsetFramesA,
    offsetFramesB,
    sliceFrames,
    minStd
  );
  const r1 = computeStrictPearsonCorrelation(
    vecA,
    vecB,
    strideA + offsetFramesA,
    strideB + offsetFramesB,
    sliceFrames,
    minStd
  );
  const r2 = computeStrictPearsonCorrelation(
    vecA,
    vecB,
    strideA * 2 + offsetFramesA,
    strideB * 2 + offsetFramesB,
    sliceFrames,
    minStd
  );
  const r3 = computeStrictPearsonCorrelation(
    vecA,
    vecB,
    strideA * 3 + offsetFramesA,
    strideB * 3 + offsetFramesB,
    sliceFrames,
    minStd
  );

  let s0 = r0;
  let s1 = r1;
  let s2 = r2;
  let s3 = r3;
  if (s0 > s1) { const tmp = s0; s0 = s1; s1 = tmp; }
  if (s2 > s3) { const tmp = s2; s2 = s3; s3 = tmp; }
  if (s0 > s2) { const tmp = s0; s0 = s2; s2 = tmp; }
  if (s1 > s3) { const tmp = s1; s1 = s3; s3 = tmp; }
  if (s1 > s2) { const tmp = s1; s1 = s2; s2 = tmp; }

  return {
    meanR: (r0 + r1 + r2 + r3) / 4,
    minBandR: s0,
    secondMinBandR: s1,
    top3MeanR: (s1 + s2 + s3) / 3,
    voiceCoreMeanR: (r1 + r2) / 2,
  };
}

function compareV2BandMajorVectors(
  vecA: Float32Array,
  vecB: Float32Array,
  targetFrames: number,
  minStd = 0.065
): V2SpectralMatchStats {
  return compareV2BandMajorSubslice(
    vecA,
    targetFrames,
    0,
    vecB,
    targetFrames,
    0,
    targetFrames,
    minStd
  );
}

function extractLegacyV1AcousticFingerprint(
  pcmWavBuf: Buffer,
  sampleRate: number,
  startSec: number,
  endSec: number
): { headVec: number[]; tailVec: number[]; fullVec: number[] } {
  const { dataOffset, dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(1, Math.floor(dataBytes / 2));
  const totalDur = totalSamples / sampleRate;
  const s = Math.max(0, Math.min(totalDur - 0.5, startSec));
  const e = Math.max(s + 0.5, Math.min(totalDur, endSec));
  const headEnd = Math.min(e, s + 3.0);
  const tailStart = Math.max(s, e - 3.0);

  const computeWindowVector = (
    winStart: number,
    winEnd: number,
    numBins: number
  ): number[] => {
    const startSample = Math.max(
      0,
      Math.min(totalSamples - 1, Math.floor(winStart * sampleRate))
    );
    const endSample = Math.max(
      startSample + 1,
      Math.min(totalSamples, Math.floor(winEnd * sampleRate))
    );
    const spanSamples = Math.max(1, endSample - startSample);
    const samplesPerBin = Math.max(1, Math.floor(spanSamples / numBins));
    const energyBins = new Array<number>(numBins).fill(0.05);
    const centroidBins = new Array<number>(numBins).fill(0.05);

    for (let b = 0; b < numBins; b++) {
      const bStart = startSample + b * samplesPerBin;
      const bEnd = Math.min(endSample, bStart + samplesPerBin);
      let sumSq = 0;
      let zc = 0;
      let hfDiff = 0;
      let count = 0;
      let prevSample = 0;

      for (let idx = bStart; idx < bEnd; idx += 2) {
        const bytePos = dataOffset + idx * 2;
        if (bytePos + 1 >= pcmWavBuf.length) break;
        const val = pcmWavBuf.readInt16LE(bytePos) / 32768;
        sumSq += val * val;
        if (count > 0) {
          hfDiff += Math.abs(val - prevSample);
          if ((val >= 0) !== (prevSample >= 0)) zc++;
        }
        prevSample = val;
        count++;
      }

      energyBins[b] = Math.sqrt(sumSq / Math.max(1, count));
      centroidBins[b] = Math.min(
        1,
        (zc / Math.max(1, count)) * 0.65 + (hfDiff / Math.max(1, count)) * 0.35
      );
    }

    const normalizeArr = (arr: number[]) => {
      let maxV = 0.001;
      for (const v of arr) if (v > maxV) maxV = v;
      return arr.map((v) =>
        Number(Math.max(0, Math.min(1, v / maxV)).toFixed(3))
      );
    };

    return [...normalizeArr(energyBins), ...normalizeArr(centroidBins)];
  };

  return {
    headVec: computeWindowVector(s, headEnd, 12),
    tailVec: computeWindowVector(tailStart, e, 12),
    fullVec: computeWindowVector(s, e, 16),
  };
}

/**
 * Extracts a high-precision v2 4-band log-spectral acoustic fingerprint
 * (40x4 head, 40x4 tail, 96x4 full = 704 gain/EQ-invariant spectral coordinates).
 */
export function extractServerPcmAcousticFingerprint(
  pcmWavBuf: Buffer,
  sampleRate: number,
  startSec: number,
  endSec: number
): {
  durationSec: number;
  fingerprintHash: string;
  headFingerprint: string;
  tailFingerprint: string;
  fullFingerprint: string;
} {
  const { dataBytes } = findWavDataChunk(pcmWavBuf);
  const totalSamples = Math.max(1, Math.floor(dataBytes / 2));
  const totalDur = totalSamples / sampleRate;
  const s = Math.max(0, Math.min(totalDur - 0.5, startSec));
  const e = Math.max(s + 0.5, Math.min(totalDur, endSec));
  const clipDur = Number((e - s).toFixed(2));

  const { frames, numFrames, hopSec } = buildEpisodeSpectralFrames(
    pcmWavBuf,
    sampleRate
  );

  const headEnd = Math.min(e, s + 4.0);
  const tailStart = Math.max(s, e - 4.0);

  const headFingerprint = encodeV2BandMajorHex(
    sampleSpectralWindowBandMajor(frames, numFrames, hopSec, s, headEnd, 40),
    40
  );
  const tailFingerprint = encodeV2BandMajorHex(
    sampleSpectralWindowBandMajor(frames, numFrames, hopSec, tailStart, e, 40),
    40
  );
  const fullFingerprint = encodeV2BandMajorHex(
    sampleSpectralWindowBandMajor(frames, numFrames, hopSec, s, e, 96),
    96
  );

  const durBucket = Math.round(clipDur * 2);
  const digest = crypto
    .createHash('sha1')
    .update(`${durBucket}|${headFingerprint}|${tailFingerprint}|${fullFingerprint}`)
    .digest('hex')
    .slice(0, 16);

  return {
    durationSec: clipDur,
    fingerprintHash: `fp2-${durBucket}-${digest}`,
    headFingerprint,
    tailFingerprint,
    fullFingerprint,
  };
}

export type BookendCueRole = 'entry' | 'exit' | 'both';

export function getSignatureBookendRole(
  label?: string | null
): BookendCueRole | null {
  const raw = String(label || '').trim();
  if (/^\[BOOKEND_ENTRY\]/i.test(raw)) return 'entry';
  if (/^\[BOOKEND_EXIT\]/i.test(raw)) return 'exit';
  if (/^\[BOOKEND_BOTH\]/i.test(raw)) return 'both';
  return null;
}

export function stripBookendRolePrefix(label?: string | null): string {
  return String(label || '')
    .replace(/^\[BOOKEND_(?:ENTRY|EXIT|BOTH)\]\s*/i, '')
    .trim();
}

export function formatBookendRolePrefix(
  role: BookendCueRole,
  baseLabel: string
): string {
  const clean = stripBookendRolePrefix(baseLabel) || 'Midroll Audio Cue';
  const tag =
    role === 'entry'
      ? '[BOOKEND_ENTRY]'
      : role === 'exit'
      ? '[BOOKEND_EXIT]'
      : '[BOOKEND_BOTH]';
  return `${tag} ${clean}`.slice(0, 280);
}

interface BookendCueOccurrence {
  signature: ServerAdSignature;
  role: BookendCueRole;
  startTime: number;
  endTime: number;
  confidence: number;
}

function normalizeBandMajorInPlaceToUnit(
  bandMajor: Float32Array,
  targetFrames: number,
  out: Float32Array
): Float32Array {
  for (let b = 0; b < FP_BANDS; b++) {
    const base = b * targetFrames;
    let sum = 0;
    for (let i = 0; i < targetFrames; i++) sum += bandMajor[base + i];
    const mean = sum / targetFrames;
    let sq = 0;
    for (let i = 0; i < targetFrames; i++) {
      const d = bandMajor[base + i] - mean;
      sq += d * d;
    }
    const std = Math.max(0.25, Math.sqrt(sq / targetFrames));
    for (let i = 0; i < targetFrames; i++) {
      const z = (bandMajor[base + i] - mean) / std;
      out[base + i] = Math.max(0, Math.min(1, (z + 2.5) / 5.0));
    }
  }
  return out;
}

function computeUnitBandMajorMae(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 1;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / n;
}

function scanSingleBookendCueOccurrences(
  spectral: { frames: Float32Array; numFrames: number; hopSec: number },
  totalDurationSec: number,
  sig: ServerAdSignature,
  role: BookendCueRole
): BookendCueOccurrence[] {
  const sigDur = Math.max(0.7, Math.min(15.0, sig.durationSec));
  if (sigDur > totalDurationSec - 2.0) return [];

  const sigHead = decodeV2BandMajorHex(sig.headFingerprint);
  const sigFull = decodeV2BandMajorHex(sig.fullFingerprint);
  if (!sigHead || !sigFull) return [];

  const candHeadBuf = new Float32Array(FP_BANDS * sigHead.targetFrames);
  const candHeadNorm = new Float32Array(FP_BANDS * sigHead.targetFrames);
  const candFullBuf = new Float32Array(FP_BANDS * sigFull.targetFrames);
  const candFullNorm = new Float32Array(FP_BANDS * sigFull.targetFrames);
  const headDur = Math.min(sigDur, 4.0);
  const maxStart = Math.max(0, totalDurationSec - sigDur);

  const coarsePeaks: number[] = [];
  for (let t = 0; t <= maxStart + 0.05; t += 0.12) {
    sampleSpectralWindowBandMajorInto(
      spectral.frames,
      spectral.numFrames,
      spectral.hopSec,
      t,
      t + headDur,
      sigHead.targetFrames,
      candHeadBuf
    );
    normalizeBandMajorInPlaceToUnit(
      candHeadBuf,
      sigHead.targetFrames,
      candHeadNorm
    );
    const hStats = compareV2BandMajorVectors(
      sigHead.values,
      candHeadNorm,
      sigHead.targetFrames,
      0.045
    );
    const hMae = computeUnitBandMajorMae(sigHead.values, candHeadNorm);
    const coarseOk =
      hMae <= 0.145 &&
      ((hStats.meanR >= 0.56 && hStats.minBandR >= 0.22) ||
        (hStats.top3MeanR >= 0.64 && hStats.secondMinBandR >= 0.36));
    if (coarseOk) {
      if (
        coarsePeaks.length === 0 ||
        t - coarsePeaks[coarsePeaks.length - 1] > Math.max(0.6, sigDur * 0.4)
      ) {
        coarsePeaks.push(t);
      }
    }
  }

  const rawHits: BookendCueOccurrence[] = [];
  const durDeltas = [0, -0.08, 0.08];

  for (const peakT of coarsePeaks) {
    const fineStart = Math.max(0, peakT - 0.35);
    const fineEnd = Math.min(maxStart, peakT + 0.35);
    let bestT = peakT;
    let bestDur = sigDur;
    let bestScore = -1;
    let bestMae = 1;
    let bestStats: V2SpectralMatchStats | null = null;

    for (let ft = fineStart; ft <= fineEnd + 0.001; ft += 0.04) {
      for (const dd of durDeltas) {
        const testDur = Math.max(0.65, sigDur + dd);
        if (ft + testDur > totalDurationSec) continue;
        sampleSpectralWindowBandMajorInto(
          spectral.frames,
          spectral.numFrames,
          spectral.hopSec,
          ft,
          ft + testDur,
          sigFull.targetFrames,
          candFullBuf
        );
        normalizeBandMajorInPlaceToUnit(
          candFullBuf,
          sigFull.targetFrames,
          candFullNorm
        );
        const fStats = compareV2BandMajorVectors(
          sigFull.values,
          candFullNorm,
          sigFull.targetFrames,
          0.045
        );
        const fMae = computeUnitBandMajorMae(sigFull.values, candFullNorm);
        const score = Math.max(fStats.meanR, fStats.top3MeanR * 0.96);
        if (score > bestScore) {
          bestScore = score;
          bestMae = fMae;
          bestStats = fStats;
          bestT = ft;
          bestDur = testDur;
        }
      }
    }

    if (!bestStats) continue;
    const tonePassed =
      bestMae <= 0.095 &&
      ((bestScore >= 0.81 && bestStats.secondMinBandR >= 0.56) ||
        (bestScore >= 0.85 &&
          bestStats.top3MeanR >= 0.86 &&
          bestStats.secondMinBandR >= 0.45));

    if (tonePassed) {
      rawHits.push({
        signature: sig,
        role,
        startTime: Number(bestT.toFixed(2)),
        endTime: Number(Math.min(totalDurationSec, bestT + bestDur).toFixed(2)),
        confidence: Number(Math.min(0.999, bestScore).toFixed(3)),
      });
    }
  }

  rawHits.sort((a, b) => b.confidence - a.confidence);
  const nonOverlapping: BookendCueOccurrence[] = [];
  for (const hit of rawHits) {
    const overlaps = nonOverlapping.some(
      (m) =>
        Math.abs(hit.startTime - m.startTime) < Math.max(1.2, sigDur * 0.65)
    );
    if (!overlaps) {
      nonOverlapping.push(hit);
    }
  }

  let filteredHits = nonOverlapping;
  if (filteredHits.length > 14) {
    const highConf = filteredHits.filter((h) => h.confidence >= 0.88);
    if (highConf.length >= 1 && highConf.length <= 12) {
      filteredHits = highConf;
    } else {
      console.warn(
        `[Stage 1 Bookend Guardrail] Ignored noisy bookend cue "${sig.label}" (${sig.signatureId}) — matched ${nonOverlapping.length} times.`
      );
      return [];
    }
  }

  return filteredHits
    .slice(0, 10)
    .sort((a, b) => a.startTime - b.startTime);
}

/**
 * Stage 1 Matcher:
 * Phase 1A (Runs First): Rapid Bookend Audio Cue Detection & Mid-Roll Bracketing.
 * Phase 1B: Coarse-to-fine 4-band spectral Pearson matcher for v2 signatures
 * (automatically skipping any time ranges already bracketed by Phase 1A bookend cues).
 */
export function scanEpisodeAgainstSavedSignatures(
  pcmWavBuf: Buffer,
  sampleRate: number,
  totalDurationSec: number,
  signatures: ServerAdSignature[],
  onProgress?: (info: {
    checked: number;
    total: number;
    matchedCount: number;
  }) => void
): Array<{
  signature: ServerAdSignature;
  secondarySignature?: ServerAdSignature;
  isBookendBracket?: boolean;
  entryCueRange?: { startTime: number; endTime: number };
  exitCueRange?: { startTime: number; endTime: number };
  startTime: number;
  endTime: number;
  confidence: number;
  seamHeadTrimSec?: number;
  seamTailTrimSec?: number;
}> {
  if (signatures.length === 0 || totalDurationSec < 4) return [];

  const MAX_HITS_PER_SIGNATURE = 4;
  const DEGENERATE_HITS_ABORT_LIMIT = 6;
  const MAX_STAGE1_COVERAGE_RATIO = 0.45;
  const MIN_BOOKEND_BREAK_SEC = 10.0;
  const MAX_BOOKEND_BREAK_SEC = 540.0; // up to 9 minutes between entry and exit tones

  const hasV2 = signatures.some((s) => s.headFingerprint.startsWith('v2:'));
  const spectral = hasV2
    ? buildEpisodeSpectralFrames(pcmWavBuf, sampleRate)
    : null;

  const matched: Array<{
    signature: ServerAdSignature;
    secondarySignature?: ServerAdSignature;
    isBookendBracket?: boolean;
    entryCueRange?: { startTime: number; endTime: number };
    exitCueRange?: { startTime: number; endTime: number };
    startTime: number;
    endTime: number;
    confidence: number;
    seamHeadTrimSec?: number;
    seamTailTrimSec?: number;
  }> = [];

  // Partition signatures so Bookend Cues run FIRST at the very front of Stage 1
  const bookendCues: Array<{ sig: ServerAdSignature; role: BookendCueRole }> =
    [];
  const regularSignatures: ServerAdSignature[] = [];

  for (const sig of signatures) {
    const role = getSignatureBookendRole(sig.label);
    if (role) {
      // Only run bookend cues belonging to the same show or same network
      if (sig.matchTier === 'same-show' || sig.matchTier === 'same-network') {
        bookendCues.push({ sig, role });
      }
    } else {
      regularSignatures.push(sig);
    }
  }

  const totalSigs = bookendCues.length + regularSignatures.length;
  let checkedCount = 0;
  let lastReportedChecked = 0;
  let lastReportedMatched = 0;

  // ===========================================================================
  // PHASE 1A (FRONT OF STAGE 1): Detect Entry & Exit Audio Cues and Bracket Mid-Rolls
  // ===========================================================================
  if (spectral && bookendCues.length > 0) {
    const entryPool: BookendCueOccurrence[] = [];
    const exitPool: BookendCueOccurrence[] = [];

    for (const { sig, role } of bookendCues) {
      checkedCount++;
      const hits = scanSingleBookendCueOccurrences(
        spectral,
        totalDurationSec,
        sig,
        role
      );
      for (const h of hits) {
        if (role === 'entry' || role === 'both') {
          entryPool.push(h);
        }
        if (role === 'exit' || role === 'both') {
          exitPool.push(h);
        }
      }
    }

    // If user only saved Entry cues (or only Exit cues) and the podcast uses that same tone on both ends,
    // allow pairing consecutive occurrences of that single cue as entry -> exit.
    if (entryPool.length >= 2 && exitPool.length === 0) {
      exitPool.push(...entryPool);
    } else if (exitPool.length >= 2 && entryPool.length === 0) {
      entryPool.push(...exitPool);
    }

    const dedupeCuePool = (
      pool: BookendCueOccurrence[]
    ): BookendCueOccurrence[] => {
      const byConf = [...pool].sort((a, b) => b.confidence - a.confidence);
      const kept: BookendCueOccurrence[] = [];
      for (const item of byConf) {
        if (
          !kept.some((k) => Math.abs(k.startTime - item.startTime) < 1.2)
        ) {
          kept.push(item);
        }
      }
      return kept.sort((a, b) => a.startTime - b.startTime);
    };

    const sortedEntries = dedupeCuePool(entryPool);
    const sortedExits = dedupeCuePool(exitPool);
    const allSortedCues = dedupeCuePool([...sortedEntries, ...sortedExits]);
    const consumedExitIndices = new Set<number>();
    let lastBracketEndSec = -10;
    const MAX_CONSECUTIVE_SPOT_GAP_SEC = 165.0; // max gap between back-to-back spots in a multi-spot break

    for (let eIdx = 0; eIdx < sortedEntries.length; eIdx++) {
      const entryHit = sortedEntries[eIdx];
      if (entryHit.startTime < lastBracketEndSec + 2.0) {
        continue;
      }

      // Find the earliest valid Exit Cue after this Entry Cue
      let chosenExitIdx = -1;
      for (let xIdx = 0; xIdx < sortedExits.length; xIdx++) {
        if (consumedExitIndices.has(xIdx)) continue;
        const exitHit = sortedExits[xIdx];
        if (exitHit.startTime < entryHit.endTime + 4.0) continue;
        const spanDur = exitHit.endTime - entryHit.startTime;
        if (
          spanDur >= MIN_BOOKEND_BREAK_SEC &&
          spanDur <= MAX_BOOKEND_BREAK_SEC
        ) {
          chosenExitIdx = xIdx;
          break;
        }
      }

      if (chosenExitIdx === -1) continue;

      // Chain contiguous cues in a multi-spot mid-roll break:
      // If additional Exit Cues occur later within MAX_BOOKEND_BREAK_SEC and every consecutive cue
      // inside [entryHit, candidateExit] is separated by <= MAX_CONSECUTIVE_SPOT_GAP_SEC,
      // extend the bracket to the final Exit Cue of this contiguous mid-roll cluster.
      for (let xIdx = chosenExitIdx + 1; xIdx < sortedExits.length; xIdx++) {
        if (consumedExitIndices.has(xIdx)) continue;
        const candExit = sortedExits[xIdx];
        const totalSpan = candExit.endTime - entryHit.startTime;
        if (totalSpan > MAX_BOOKEND_BREAK_SEC) break;

        // Verify that from entryHit to candExit there is no gap > MAX_CONSECUTIVE_SPOT_GAP_SEC between cues
        let chainPrevEnd = entryHit.endTime;
        let chainContinuous = true;
        for (const c of allSortedCues) {
          if (c.startTime <= entryHit.startTime + 0.5) continue;
          if (c.endTime > candExit.endTime + 0.5) break;
          if (c.startTime - chainPrevEnd > MAX_CONSECUTIVE_SPOT_GAP_SEC) {
            chainContinuous = false;
            break;
          }
          chainPrevEnd = Math.max(chainPrevEnd, c.endTime);
        }

        if (
          chainContinuous &&
          candExit.startTime - chainPrevEnd <= MAX_CONSECUTIVE_SPOT_GAP_SEC
        ) {
          consumedExitIndices.add(chosenExitIdx);
          chosenExitIdx = xIdx;
        } else {
          break;
        }
      }

      const exitHit = sortedExits[chosenExitIdx];

      // Guard against a stray false-positive Entry Cue isolated far (>165s) before the true Entry Cue
      let isolatedStrayEntry = false;
      for (let nextE = eIdx + 1; nextE < sortedEntries.length; nextE++) {
        const candEntry = sortedEntries[nextE];
        if (candEntry.endTime >= exitHit.startTime - 4.0) break;
        // Check if there is any cue between entryHit and candEntry within 165s
        const hasBridgeCue = allSortedCues.some(
          (c) =>
            c.startTime > entryHit.endTime + 2.0 &&
            c.startTime <= entryHit.endTime + MAX_CONSECUTIVE_SPOT_GAP_SEC &&
            c.endTime <= candEntry.endTime + 0.5
        );
        if (
          !hasBridgeCue &&
          candEntry.startTime - entryHit.endTime > MAX_CONSECUTIVE_SPOT_GAP_SEC &&
          exitHit.endTime - candEntry.startTime >= MIN_BOOKEND_BREAK_SEC
        ) {
          isolatedStrayEntry = true;
          break;
        }
      }
      if (isolatedStrayEntry) {
        continue;
      }

      consumedExitIndices.add(chosenExitIdx);
      lastBracketEndSec = exitHit.endTime;

      const avgConf = Number(
        ((entryHit.confidence + exitHit.confidence) / 2).toFixed(3)
      );
      matched.push({
        signature: entryHit.signature,
        secondarySignature:
          exitHit.signature.signatureId !== entryHit.signature.signatureId
            ? exitHit.signature
            : undefined,
        isBookendBracket: true,
        entryCueRange: {
          startTime: entryHit.startTime,
          endTime: entryHit.endTime,
        },
        exitCueRange: {
          startTime: exitHit.startTime,
          endTime: exitHit.endTime,
        },
        startTime: entryHit.startTime,
        endTime: exitHit.endTime,
        confidence: avgConf,
      });
    }

    if (onProgress) {
      lastReportedChecked = checkedCount;
      lastReportedMatched = matched.length;
      onProgress({
        checked: checkedCount,
        total: Math.max(1, totalSigs),
        matchedCount: matched.length,
      });
    }
  }

  // ===========================================================================
  // PHASE 1B: Full-Ad Saved Signatures (Skips Any Span Already Bracketed Above)
  // ===========================================================================
  for (const sig of regularSignatures) {
    checkedCount++;
    try {
      const sigDur = Math.max(1.0, Math.min(totalDurationSec, sig.durationSec));
      if (sigDur < 4.0 || sigDur > totalDurationSec) {
        continue;
      }

    const candidateHits: Array<{
      startTime: number;
      endTime: number;
      confidence: number;
      seamHeadTrimSec?: number;
      seamTailTrimSec?: number;
    }> = [];

    const isV2 =
      sig.headFingerprint.startsWith('v2:') &&
      sig.tailFingerprint.startsWith('v2:') &&
      sig.fullFingerprint.startsWith('v2:');

    if (isV2 && spectral) {
      const sigHead = decodeV2BandMajorHex(sig.headFingerprint);
      const sigTail = decodeV2BandMajorHex(sig.tailFingerprint);
      const sigFull = decodeV2BandMajorHex(sig.fullFingerprint);
      if (!sigHead || !sigTail || !sigFull) continue;

      const candHeadBuf = new Float32Array(FP_BANDS * sigHead.targetFrames);
      const candTailBuf = new Float32Array(FP_BANDS * sigTail.targetFrames);
      const candFullBuf = new Float32Array(FP_BANDS * sigFull.targetFrames);

      const headDur = Math.min(sigDur, 4.0);
      const tailDur = Math.min(sigDur, 4.0);
      const durSlack = Math.min(2.5, Math.max(1.2, sigDur * 0.06));
      const maxStart = Math.max(0, totalDurationSec - Math.max(3.5, sigDur - durSlack));

      // For full sponsor ads (sigDur >= 10s), allow inner-head & inner-tail subslice
      // matching that ignores the outer 0.8s (8 frames of 40) where back-to-back ad
      // splices, transition chimes, or crossfade tails occur.
      const allowSeamMargin =
        sigDur >= 10.0 &&
        sigHead.targetFrames >= 32 &&
        sigTail.targetFrames >= 32 &&
        sigFull.targetFrames >= 64;
      const headMarginFrames = allowSeamMargin
        ? Math.min(8, Math.floor(sigHead.targetFrames * 0.2))
        : 0;
      const headInnerFrames = sigHead.targetFrames - headMarginFrames;
      const headMarginSec =
        headDur * (headMarginFrames / Math.max(1, sigHead.targetFrames));

      const tailMarginFrames = allowSeamMargin
        ? Math.min(8, Math.floor(sigTail.targetFrames * 0.2))
        : 0;
      const tailInnerFrames = sigTail.targetFrames - tailMarginFrames;
      const tailMarginSec =
        tailDur * (tailMarginFrames / Math.max(1, sigTail.targetFrames));

      const evalHeadCandidate = (
        tPos: number
      ): {
        score: number;
        stats: V2SpectralMatchStats;
        usedInnerSeam: boolean;
      } => {
        sampleSpectralWindowBandMajorInto(
          spectral.frames,
          spectral.numFrames,
          spectral.hopSec,
          tPos,
          tPos + headDur,
          sigHead.targetFrames,
          candHeadBuf
        );
        const fullH = compareV2BandMajorVectors(
          sigHead.values,
          candHeadBuf,
          sigHead.targetFrames,
          0.065
        );
        const fullScore = Math.max(fullH.meanR, fullH.top3MeanR * 0.96);

        if (!allowSeamMargin || headMarginFrames <= 0) {
          return { score: fullScore, stats: fullH, usedInnerSeam: false };
        }

        const innerH = compareV2BandMajorSubslice(
          sigHead.values,
          sigHead.targetFrames,
          headMarginFrames,
          candHeadBuf,
          sigHead.targetFrames,
          headMarginFrames,
          headInnerFrames,
          0.065
        );
        const innerScore = Math.max(innerH.meanR, innerH.top3MeanR * 0.96);
        // Only prefer inner-head seam match when it meaningfully outperforms the outer edge
        if (innerScore > fullScore + 0.04 && innerScore >= 0.56) {
          return {
            score: innerScore * 0.985,
            stats: innerH,
            usedInnerSeam: true,
          };
        }
        return { score: fullScore, stats: fullH, usedInnerSeam: false };
      };

      const coarsePeaks: number[] = [];
      for (let t = 0; t <= maxStart + 0.05; t += 0.25) {
        if (
          sigDur > 1.5 &&
          matched.some(
            (m) => t + 0.5 >= m.startTime && t + sigDur - 0.5 <= m.endTime
          )
        ) {
          continue;
        }
        const hEval = evalHeadCandidate(t);
        const hStats = hEval.stats;
        const coarseOk =
          (hStats.meanR >= 0.48 && hStats.minBandR >= 0.18) ||
          (hStats.top3MeanR >= 0.55 &&
            hStats.secondMinBandR >= 0.34 &&
            hStats.voiceCoreMeanR >= 0.50);
        if (coarseOk) {
          if (coarsePeaks.length === 0 || t - coarsePeaks[coarsePeaks.length - 1] > 1.2) {
            coarsePeaks.push(t);
          }
        }
      }

      for (const peakT of coarsePeaks) {
        let bestT = peakT;
        let bestHeadScore = -1;
        let bestHeadStats: V2SpectralMatchStats | null = null;
        let bestHeadUsedInnerSeam = false;
        const fineStart = Math.max(0, peakT - 0.6);
        const fineEnd = Math.min(maxStart, peakT + 0.6);
        for (let ft = fineStart; ft <= fineEnd + 0.001; ft += 0.1) {
          const hEval = evalHeadCandidate(ft);
          if (hEval.score > bestHeadScore) {
            bestHeadScore = hEval.score;
            bestHeadStats = hEval.stats;
            bestHeadUsedInnerSeam = hEval.usedInnerSeam;
            bestT = ft;
          }
        }

        if (
          !bestHeadStats ||
          bestHeadScore < 0.56 ||
          bestHeadStats.voiceCoreMeanR < 0.52 ||
          bestHeadStats.secondMinBandR < 0.25
        ) {
          continue;
        }

        let winStart = Number(bestT.toFixed(1));
        const nominalEnd = Math.min(totalDurationSec, bestT + sigDur);
        const endSearchMin = Math.max(
          winStart + Math.max(3.5, sigDur * 0.78),
          nominalEnd - durSlack
        );
        const endSearchMax = Math.min(totalDurationSec, nominalEnd + durSlack);

        let bestWinEnd = Number(nominalEnd.toFixed(1));
        let bestTailScore = -1;
        let bestTailBiasedScore = -1;
        let bestTailStats: V2SpectralMatchStats | null = null;
        let bestTailUsedInnerSeam = false;

        const evalTailAtEnd = (
          candEnd: number
        ): {
          tScore: number;
          biasedScore: number;
          tStats: V2SpectralMatchStats;
          endSec: number;
          usedInnerSeam: boolean;
        } | null => {
          const tStart = Math.max(winStart, candEnd - tailDur);
          if (candEnd - tStart < 1.5) return null;
          sampleSpectralWindowBandMajorInto(
            spectral.frames,
            spectral.numFrames,
            spectral.hopSec,
            tStart,
            candEnd,
            sigTail.targetFrames,
            candTailBuf
          );
          const fullT = compareV2BandMajorVectors(
            sigTail.values,
            candTailBuf,
            sigTail.targetFrames,
            0.065
          );
          let tScore = Math.max(fullT.meanR, fullT.top3MeanR * 0.96);
          let tStats = fullT;
          let usedInnerSeam = false;

          if (allowSeamMargin && tailMarginFrames > 0) {
            const innerT = compareV2BandMajorSubslice(
              sigTail.values,
              sigTail.targetFrames,
              0,
              candTailBuf,
              sigTail.targetFrames,
              0,
              tailInnerFrames,
              0.065
            );
            const innerScore = Math.max(innerT.meanR, innerT.top3MeanR * 0.96);
            if (innerScore > tScore + 0.04 && innerScore >= 0.60) {
              tScore = innerScore * 0.985;
              tStats = innerT;
              usedInnerSeam = true;
            }
          }

          const nominalBias = Math.abs(candEnd - nominalEnd) < 0.15 ? 0.005 : 0;
          return {
            tScore,
            biasedScore: tScore + nominalBias,
            tStats,
            endSec: Number(candEnd.toFixed(1)),
            usedInnerSeam,
          };
        };

        for (let ce = endSearchMin; ce <= endSearchMax + 0.001; ce += 0.2) {
          const res = evalTailAtEnd(ce);
          if (res && res.biasedScore > bestTailBiasedScore) {
            bestTailBiasedScore = res.biasedScore;
            bestTailScore = res.tScore;
            bestTailStats = res.tStats;
            bestWinEnd = res.endSec;
            bestTailUsedInnerSeam = res.usedInnerSeam;
          }
        }
        const tailRefineMin = Math.max(endSearchMin, bestWinEnd - 0.3);
        const tailRefineMax = Math.min(endSearchMax, bestWinEnd + 0.3);
        for (let ce = tailRefineMin; ce <= tailRefineMax + 0.001; ce += 0.1) {
          const res = evalTailAtEnd(ce);
          if (res && res.biasedScore > bestTailBiasedScore) {
            bestTailBiasedScore = res.biasedScore;
            bestTailScore = res.tScore;
            bestTailStats = res.tStats;
            bestWinEnd = res.endSec;
            bestTailUsedInnerSeam = res.usedInnerSeam;
          }
        }

        if (
          !bestTailStats ||
          bestTailScore < 0.60 ||
          bestTailStats.voiceCoreMeanR < 0.64 ||
          bestTailStats.secondMinBandR < 0.20
        ) {
          continue;
        }

        let winEnd = Math.min(totalDurationSec, bestWinEnd);
        if (winEnd - winStart < 3.5) continue;

        sampleSpectralWindowBandMajorInto(
          spectral.frames,
          spectral.numFrames,
          spectral.hopSec,
          winStart,
          winEnd,
          sigFull.targetFrames,
          candFullBuf
        );
        const fullStats = compareV2BandMajorVectors(
          sigFull.values,
          candFullBuf,
          sigFull.targetFrames,
          0.065
        );
        let effectiveFullScore = Math.max(
          fullStats.meanR,
          fullStats.top3MeanR * 0.97
        );
        let fullPassed =
          effectiveFullScore >= 0.75 &&
          fullStats.secondMinBandR >= 0.56 &&
          fullStats.voiceCoreMeanR >= 0.72;

        // Back-to-back seam inner-core fallback: for ads >= 10s, compare the interior ~86%
        // of sigFull (skipping outer ~6 frames = ~1.0s on each edge) and test small ±0.6s
        // alignment nudges so a seam chime/crossfade at the start or end never breaks full-body correlation.
        if (!fullPassed && allowSeamMargin) {
          const edgeSkipFrames = Math.min(
            7,
            Math.max(4, Math.round((1.0 / sigDur) * sigFull.targetFrames))
          );
          const coreFrames = sigFull.targetFrames - edgeSkipFrames * 2;
          if (coreFrames >= 48) {
            const startNudges = [0, -0.2, 0.2, -0.4, 0.4, -0.6, 0.6];
            const endNudges = [0, -0.2, 0.2, -0.4, 0.4];
            let bestCoreScore = effectiveFullScore;
            let bestCorePassed = false;
            let bestNudgedStart = winStart;
            let bestNudgedEnd = winEnd;

            for (const ds of startNudges) {
              const candS = Math.max(0, winStart + ds);
              for (const de of endNudges) {
                const candE = Math.min(totalDurationSec, winEnd + de);
                if (candE - candS < Math.max(6.0, sigDur * 0.82)) continue;
                sampleSpectralWindowBandMajorInto(
                  spectral.frames,
                  spectral.numFrames,
                  spectral.hopSec,
                  candS,
                  candE,
                  sigFull.targetFrames,
                  candFullBuf
                );
                const coreStats = compareV2BandMajorSubslice(
                  sigFull.values,
                  sigFull.targetFrames,
                  edgeSkipFrames,
                  candFullBuf,
                  sigFull.targetFrames,
                  edgeSkipFrames,
                  coreFrames,
                  0.065
                );
                const coreScore = Math.max(
                  coreStats.meanR,
                  coreStats.top3MeanR * 0.97
                );
                if (
                  coreScore >= 0.75 &&
                  coreStats.secondMinBandR >= 0.54 &&
                  coreStats.voiceCoreMeanR >= 0.72 &&
                  coreScore > bestCoreScore
                ) {
                  bestCoreScore = coreScore;
                  bestCorePassed = true;
                  bestNudgedStart = Number(candS.toFixed(1));
                  bestNudgedEnd = Number(candE.toFixed(1));
                }
              }
            }

            if (bestCorePassed) {
              effectiveFullScore = bestCoreScore;
              fullPassed = true;
              winStart = bestNudgedStart;
              winEnd = bestNudgedEnd;
            }
          }
        }

        // Anchored split-half fallback: handles DAI mid-ad pauses/splices where head+tail align at 1.0x speed
        // while a 0.5-2.0s pause/edit in the middle de-correlates linear full-clip stretching.
        if (!fullPassed && sigDur >= 10.0 && sigFull.targetFrames >= 48) {
          const halfFrames = Math.max(
            24,
            Math.floor(sigFull.targetFrames * 0.44)
          );
          const halfDur = sigDur * (halfFrames / sigFull.targetFrames);
          const innerSkip = allowSeamMargin ? 4 : 0;
          const cmpFrames = halfFrames - innerSkip;
          if (winEnd - winStart >= halfDur + 1.5 && cmpFrames >= 18) {
            const halfABuf = new Float32Array(FP_BANDS * halfFrames);
            const halfBBuf = new Float32Array(FP_BANDS * halfFrames);
            sampleSpectralWindowBandMajorInto(
              spectral.frames,
              spectral.numFrames,
              spectral.hopSec,
              winStart,
              winStart + halfDur,
              halfFrames,
              halfABuf
            );
            sampleSpectralWindowBandMajorInto(
              spectral.frames,
              spectral.numFrames,
              spectral.hopSec,
              winEnd - halfDur,
              winEnd,
              halfFrames,
              halfBBuf
            );
            const halfAStats = compareV2BandMajorSubslice(
              sigFull.values,
              sigFull.targetFrames,
              innerSkip,
              halfABuf,
              halfFrames,
              innerSkip,
              cmpFrames,
              0.065
            );
            const halfBStats = compareV2BandMajorSubslice(
              sigFull.values,
              sigFull.targetFrames,
              sigFull.targetFrames - halfFrames,
              halfBBuf,
              halfFrames,
              0,
              cmpFrames,
              0.065
            );
            const halfAScore = Math.max(
              halfAStats.meanR,
              halfAStats.top3MeanR * 0.96
            );
            const halfBScore = Math.max(
              halfBStats.meanR,
              halfBStats.top3MeanR * 0.96
            );
            if (
              halfAScore >= 0.72 &&
              halfAStats.secondMinBandR >= 0.48 &&
              halfAStats.voiceCoreMeanR >= 0.68 &&
              halfBScore >= 0.72 &&
              halfBStats.secondMinBandR >= 0.48 &&
              halfBStats.voiceCoreMeanR >= 0.68
            ) {
              effectiveFullScore = Math.max(
                effectiveFullScore,
                (halfAScore + halfBScore) / 2
              );
              fullPassed = true;
            }
          }
        }

        if (!fullPassed) {
          continue;
        }

        const combinedConf =
          bestHeadScore * 0.22 + bestTailScore * 0.22 + effectiveFullScore * 0.56;
        if (combinedConf >= 0.76) {
          candidateHits.push({
            startTime: winStart,
            endTime: winEnd,
            confidence: Number(Math.min(0.999, combinedConf).toFixed(3)),
            seamHeadTrimSec: bestHeadUsedInnerSeam
              ? Number(headMarginSec.toFixed(2))
              : 0,
            seamTailTrimSec: bestTailUsedInnerSeam
              ? Number(tailMarginSec.toFixed(2))
              : 0,
          });
        }
      }
    } else {
      const parseVec = (s: string) =>
        s.split(',').map((n) => Number(n)).filter((n) => Number.isFinite(n));
      const sigHeadVec = parseVec(sig.headFingerprint);
      const sigTailVec = parseVec(sig.tailFingerprint);
      const sigFullVec = parseVec(sig.fullFingerprint);
      if (sigHeadVec.length < 16 || sigTailVec.length < 16 || sigFullVec.length < 24) {
        continue;
      }

      const evalLegacyPair = (a: number[], b: number[]) => {
        const len = Math.min(a.length, b.length);
        const half = Math.floor(len / 2);
        const rEnergy = computeStrictPearsonCorrelation(a, b, 0, 0, half, 0.06);
        const rCentroid = computeStrictPearsonCorrelation(a, b, half, half, half, 0.05);
        let absDiff = 0;
        for (let i = 0; i < half * 2; i++) absDiff += Math.abs(a[i] - b[i]);
        return { rEnergy, rCentroid, meanAbsDiff: absDiff / Math.max(1, half * 2) };
      };

      const maxStart = Math.max(0, totalDurationSec - sigDur);
      const coarsePeaks: number[] = [];
      for (let t = 0; t <= maxStart + 0.1; t += 0.5) {
        if (
          sigDur > 1.5 &&
          matched.some(
            (m) => t + 0.5 >= m.startTime && t + sigDur - 0.5 <= m.endTime
          )
        ) {
          continue;
        }
        const cand = extractLegacyV1AcousticFingerprint(
          pcmWavBuf, sampleRate, t, Math.min(totalDurationSec, t + sigDur)
        );
        const h = evalLegacyPair(sigHeadVec, cand.headVec);
        if (h.rEnergy >= 0.7 && h.rCentroid >= 0.6 && h.meanAbsDiff <= 0.18) {
          if (coarsePeaks.length === 0 || t - coarsePeaks[coarsePeaks.length - 1] > 1.5) {
            coarsePeaks.push(t);
          }
        }
      }

      for (const peakT of coarsePeaks) {
        let bestHit: { startTime: number; endTime: number; confidence: number } | null = null;
        const fineStart = Math.max(0, peakT - 0.6);
        const fineEnd = Math.min(maxStart, peakT + 0.6);
        for (let ft = fineStart; ft <= fineEnd + 0.01; ft += 0.2) {
          const winStart = Number(ft.toFixed(1));
          const winEnd = Number(Math.min(totalDurationSec, ft + sigDur).toFixed(1));
          const cand = extractLegacyV1AcousticFingerprint(
            pcmWavBuf, sampleRate, winStart, winEnd
          );
          const h = evalLegacyPair(sigHeadVec, cand.headVec);
          if (h.rEnergy < 0.8 || h.rCentroid < 0.72 || h.meanAbsDiff > 0.14) continue;
          const tl = evalLegacyPair(sigTailVec, cand.tailVec);
          if (tl.rEnergy < 0.8 || tl.rCentroid < 0.72 || tl.meanAbsDiff > 0.14) continue;
          const fl = evalLegacyPair(sigFullVec, cand.fullVec);
          if (fl.rEnergy < 0.84 || fl.rCentroid < 0.78 || fl.meanAbsDiff > 0.14) continue;
          const combined =
            (h.rEnergy * 0.6 + h.rCentroid * 0.4) * 0.25 +
            (tl.rEnergy * 0.6 + tl.rCentroid * 0.4) * 0.2 +
            (fl.rEnergy * 0.6 + fl.rCentroid * 0.4) * 0.55;
          if (combined >= 0.85 && (!bestHit || combined > bestHit.confidence)) {
            bestHit = {
              startTime: winStart,
              endTime: winEnd,
              confidence: Number(Math.min(0.999, combined).toFixed(3)),
            };
          }
        }
        if (bestHit) candidateHits.push(bestHit);
      }
    }

    candidateHits.sort((a, b) => b.confidence - a.confidence);
    const nonOverlappingForSig: Array<{
      startTime: number;
      endTime: number;
      confidence: number;
      seamHeadTrimSec?: number;
      seamTailTrimSec?: number;
    }> = [];
    for (const hit of candidateHits) {
      const overlapsSelf = nonOverlappingForSig.some(
        (m) =>
          Math.max(
            0,
            Math.min(hit.endTime, m.endTime) - Math.max(hit.startTime, m.startTime)
          ) >
          0.3 * sigDur
      );
      if (!overlapsSelf) nonOverlappingForSig.push(hit);
    }

    if (nonOverlappingForSig.length > DEGENERATE_HITS_ABORT_LIMIT) {
      console.warn(
        `[Stage 1 Guardrail] Ignored noisy/degenerate signature "${sig.label}" (${sig.signatureId}) — matched ${nonOverlappingForSig.length} times.`
      );
      continue;
    }

    let acceptedForSig = 0;
    for (const hit of nonOverlappingForSig) {
      if (acceptedForSig >= MAX_HITS_PER_SIGNATURE) break;
      const overlapsExisting = matched.some(
        (m) =>
          Math.max(
            0,
            Math.min(hit.endTime, m.endTime) - Math.max(hit.startTime, m.startTime)
          ) >
          0.3 * Math.min(sigDur, m.endTime - m.startTime)
      );
      if (overlapsExisting) continue;
      matched.push({
        signature: sig,
        startTime: hit.startTime,
        endTime: hit.endTime,
        confidence: hit.confidence,
        seamHeadTrimSec: hit.seamHeadTrimSec,
        seamTailTrimSec: hit.seamTailTrimSec,
      });
      acceptedForSig++;
    }

    } finally {
      if (
        onProgress &&
        (checkedCount === totalSigs ||
          checkedCount - lastReportedChecked >= 20 ||
          matched.length !== lastReportedMatched)
      ) {
        lastReportedChecked = checkedCount;
        lastReportedMatched = matched.length;
        onProgress({
          checked: checkedCount,
          total: totalSigs,
          matchedCount: matched.length,
        });
      }
    }
  }

  if (totalDurationSec >= 90 && matched.length > 0) {
    const totalMatchedSec = matched.reduce(
      (acc, m) => acc + Math.max(0, m.endTime - m.startTime),
      0
    );
    if (totalMatchedSec > totalDurationSec * MAX_STAGE1_COVERAGE_RATIO) {
      matched.sort((a, b) => b.confidence - a.confidence);
      let keptSec = 0;
      const pruned: typeof matched = [];
      for (const m of matched) {
        const dur = Math.max(0, m.endTime - m.startTime);
        if (keptSec + dur <= totalDurationSec * MAX_STAGE1_COVERAGE_RATIO) {
          pruned.push(m);
          keptSec += dur;
        }
      }
      return pruned.sort((a, b) => a.startTime - b.startTime);
    }
  }

  return matched.sort((a, b) => a.startTime - b.startTime);
}
