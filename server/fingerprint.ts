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

function sampleSpectralWindowBandMajor(
  frames: Float32Array,
  numFrames: number,
  hopSec: number,
  winStart: number,
  winEnd: number,
  targetFrames: number
): Float32Array {
  const out = new Float32Array(FP_BANDS * targetFrames);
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

function compareV2BandMajorVectors(
  vecA: Float32Array,
  vecB: Float32Array,
  targetFrames: number,
  minStd = 0.08
): { meanR: number; minBandR: number } {
  let sumR = 0;
  let minBandR = 1;
  for (let b = 0; b < FP_BANDS; b++) {
    const off = b * targetFrames;
    const r = computeStrictPearsonCorrelation(
      vecA,
      vecB,
      off,
      off,
      targetFrames,
      minStd
    );
    sumR += r;
    if (r < minBandR) minBandR = r;
  }
  return { meanR: sumR / FP_BANDS, minBandR };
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

/**
 * Stage 1 Matcher: Coarse-to-fine 4-band spectral Pearson matcher for v2 signatures
 * plus strict split-half Pearson validation for legacy v1 signatures, with hard
 * per-signature and episode-coverage false-positive guardrails.
 */
export function scanEpisodeAgainstSavedSignatures(
  pcmWavBuf: Buffer,
  sampleRate: number,
  totalDurationSec: number,
  signatures: ServerAdSignature[]
): Array<{
  signature: ServerAdSignature;
  startTime: number;
  endTime: number;
  confidence: number;
}> {
  if (signatures.length === 0 || totalDurationSec < 4) return [];

  const MAX_HITS_PER_SIGNATURE = 4;
  const DEGENERATE_HITS_ABORT_LIMIT = 6;
  const MAX_STAGE1_COVERAGE_RATIO = 0.45;

  const hasV2 = signatures.some((s) => s.headFingerprint.startsWith('v2:'));
  const spectral = hasV2
    ? buildEpisodeSpectralFrames(pcmWavBuf, sampleRate)
    : null;

  const matched: Array<{
    signature: ServerAdSignature;
    startTime: number;
    endTime: number;
    confidence: number;
  }> = [];

  for (const sig of signatures) {
    const sigDur = Math.max(1.0, Math.min(totalDurationSec, sig.durationSec));
    if (sigDur < 4.0 || sigDur > totalDurationSec) continue;

    const candidateHits: Array<{
      startTime: number;
      endTime: number;
      confidence: number;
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

      const headDur = Math.min(sigDur, 4.0);
      const tailDur = Math.min(sigDur, 4.0);
      const maxStart = Math.max(0, totalDurationSec - sigDur);

      const coarsePeaks: number[] = [];
      for (let t = 0; t <= maxStart + 0.05; t += 0.3) {
        const candHead = sampleSpectralWindowBandMajor(
          spectral.frames, spectral.numFrames, spectral.hopSec, t, t + headDur, sigHead.targetFrames
        );
        const { meanR: headR, minBandR: headMinR } = compareV2BandMajorVectors(
          sigHead.values, candHead, sigHead.targetFrames, 0.08
        );
        if (headR >= 0.5 && headMinR >= 0.3) {
          if (coarsePeaks.length === 0 || t - coarsePeaks[coarsePeaks.length - 1] > 1.2) {
            coarsePeaks.push(t);
          }
        }
      }

      for (const peakT of coarsePeaks) {
        let bestT = peakT;
        let bestHeadR = -1;
        const fineStart = Math.max(0, peakT - 0.5);
        const fineEnd = Math.min(maxStart, peakT + 0.5);
        for (let ft = fineStart; ft <= fineEnd + 0.001; ft += 0.1) {
          const candHead = sampleSpectralWindowBandMajor(
            spectral.frames, spectral.numFrames, spectral.hopSec, ft, ft + headDur, sigHead.targetFrames
          );
          const { meanR } = compareV2BandMajorVectors(
            sigHead.values, candHead, sigHead.targetFrames, 0.08
          );
          if (meanR > bestHeadR) {
            bestHeadR = meanR;
            bestT = ft;
          }
        }

        if (bestHeadR < 0.68) continue;

        const winStart = Number(bestT.toFixed(1));
        const winEnd = Number(Math.min(totalDurationSec, bestT + sigDur).toFixed(1));

        const candTail = sampleSpectralWindowBandMajor(
          spectral.frames, spectral.numFrames, spectral.hopSec,
          Math.max(winStart, winEnd - tailDur), winEnd, sigTail.targetFrames
        );
        const { meanR: tailR, minBandR: tailMinR } = compareV2BandMajorVectors(
          sigTail.values, candTail, sigTail.targetFrames, 0.08
        );
        if (tailR < 0.65 || tailMinR < 0.42) continue;

        const candFull = sampleSpectralWindowBandMajor(
          spectral.frames, spectral.numFrames, spectral.hopSec, winStart, winEnd, sigFull.targetFrames
        );
        const { meanR: fullR, minBandR: fullMinR } = compareV2BandMajorVectors(
          sigFull.values, candFull, sigFull.targetFrames, 0.08
        );
        if (fullR < 0.75 || fullMinR < 0.58) continue;

        const combinedConf = bestHeadR * 0.25 + tailR * 0.2 + fullR * 0.55;
        if (combinedConf >= 0.76) {
          candidateHits.push({
            startTime: winStart,
            endTime: winEnd,
            confidence: Number(Math.min(0.999, combinedConf).toFixed(3)),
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
      });
      acceptedForSig++;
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
