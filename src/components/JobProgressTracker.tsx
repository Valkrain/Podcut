import React from 'react';
import { Check, Clock, Loader2, Pause } from 'lucide-react';
import type {
  JobLiveProgress,
  PipelinePhaseKey,
  PodcastPipelineJob,
} from '../types/podcast';

interface JobProgressTrackerProps {
  job: PodcastPipelineJob;
  nowMs: number;
  isRunning: boolean;
  isAwaitingReview: boolean;
  isRecovery: boolean;
  isScheduledRetry: boolean;
}

const PIPELINE_PHASES: Array<{
  key: PipelinePhaseKey;
  label: string;
  shortLabel: string;
}> = [
  { key: 'ingest', label: 'Download & Decode', shortLabel: '1. Download' },
  { key: 'stage1', label: 'Stage 1: Signatures', shortLabel: '2. Signatures' },
  { key: 'stage2', label: 'Stage 2: AI Pass 1 & 2', shortLabel: '3. AI Scan' },
  { key: 'stage3', label: 'Stage 3: Review', shortLabel: '4. Review' },
  { key: 'stage4', label: 'Stage 4: Cut & Upload', shortLabel: '5. Cut & Save' },
];

function formatElapsedCompact(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function deriveFallbackProgress(job: PodcastPipelineJob): JobLiveProgress {
  if (job.progress) return job.progress;

  const st = (job.stage || '').toLowerCase();
  if (job.status === 'awaiting_ad_review') {
    return {
      phase: 'stage3',
      percent: 84,
      subLabel: `Ready for Ad Review (${
        job.adReviewPendingCount || job.pendingApprovalCount || 1
      } flagged ad(s))`,
      detail: job.stage,
      waitingOn: 'Your Review',
      hitsFound: job.adReviewPendingCount || job.pendingApprovalCount || 0,
    };
  }
  if (job.status === 'completed') {
    return {
      phase: 'stage4',
      percent: 100,
      subLabel: 'Completed & saved to Google Drive',
      detail: job.stage,
      waitingOn: 'Done',
    };
  }
  if (st.includes('uploading') || st.includes('removing ads')) {
    return {
      phase: 'stage4',
      percent: st.includes('uploading') ? 94 : 90,
      subLabel: job.stage,
      waitingOn: st.includes('uploading') ? 'Google Drive' : 'FFmpeg',
    };
  }
  if (st.includes('pass 2')) {
    return {
      phase: 'stage2',
      percent: 60,
      subLabel: job.stage,
      waitingOn: 'Gemini 4',
    };
  }
  if (st.includes('stage 2') || st.includes('pass 1')) {
    return {
      phase: 'stage2',
      percent: 38,
      subLabel: job.stage,
      waitingOn: 'Gemini Flash-Lite',
    };
  }
  if (st.includes('stage 1')) {
    return {
      phase: 'stage1',
      percent: 20,
      subLabel: job.stage,
      waitingOn: 'Local Matcher',
    };
  }
  return {
    phase: 'ingest',
    percent: 6,
    subLabel: job.stage || 'Preparing episode...',
    waitingOn: job.inputType === 'drive' ? 'Google Drive' : 'Podcast Host',
  };
}

export const JobProgressTracker: React.FC<JobProgressTrackerProps> = ({
  job,
  nowMs,
  isRunning,
  isAwaitingReview,
  isRecovery,
  isScheduledRetry,
}) => {
  const prog = deriveFallbackProgress(job);
  const activePhaseIdx = Math.max(
    0,
    PIPELINE_PHASES.findIndex((p) => p.key === prog.phase)
  );
  const clampedPct = Math.max(0, Math.min(100, Math.round(prog.percent)));

  const stepElapsedMs =
    typeof prog.phaseStartedAt === 'number' && prog.phaseStartedAt > 0
      ? Math.max(0, nowMs - prog.phaseStartedAt)
      : null;
  const totalElapsedMs =
    typeof prog.jobStartedAt === 'number' && prog.jobStartedAt > 0
      ? Math.max(0, nowMs - prog.jobStartedAt)
      : null;

  const accentBarCls = isAwaitingReview
    ? 'bg-amber-400'
    : isRecovery || isScheduledRetry
    ? 'bg-orange-400'
    : 'bg-sky-400';

  const activeTextCls = isAwaitingReview
    ? 'text-amber-300'
    : isRecovery || isScheduledRetry
    ? 'text-orange-300'
    : 'text-sky-300';

  const hasSubProgress =
    typeof prog.subTotal === 'number' &&
    prog.subTotal > 0 &&
    typeof prog.subCurrent === 'number';

  return (
    <div className="pt-2 space-y-2.5 border-t border-[#532b88]/60">
      {/* 1. Multi-Stage Pipeline Stepper */}
      <div
        className="grid grid-cols-2 sm:grid-cols-5 gap-2 sm:gap-1.5"
        role="list"
        aria-label="Pipeline stages"
      >
        {PIPELINE_PHASES.map((step, idx) => {
          const isDone = idx < activePhaseIdx || job.status === 'completed';
          const isCurrent = idx === activePhaseIdx && job.status !== 'completed';

          const barTone = isDone
            ? 'bg-emerald-400'
            : isCurrent
            ? accentBarCls
            : 'bg-[#361660]';

          const labelTone = isDone
            ? 'text-emerald-300'
            : isCurrent
            ? `${activeTextCls} font-semibold`
            : 'text-purple-300/50';

          return (
            <div key={step.key} role="listitem" className="min-w-0 space-y-1">
              <div className={`h-1.5 rounded-full transition-colors ${barTone}`} />
              <div
                className={`flex items-center gap-1 text-[11px] leading-tight truncate ${labelTone}`}
                title={step.label}
              >
                {isDone && (
                  <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                )}
                {isCurrent && isRunning && (
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                )}
                {isCurrent && !isRunning && (
                  <Pause className="w-3 h-3 shrink-0" />
                )}
                <span className="truncate">{step.shortLabel}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* 2. Weighted 0-100% Progress Bar + Sub-Step Meter */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-purple-100 break-words">
            {prog.subLabel}
          </span>
          <div className="flex items-center gap-2 font-mono text-[11px] text-purple-200/80 tabular-nums shrink-0">
            {hasSubProgress && (
              <>
                <span>
                  {prog.subCurrent}/{prog.subTotal}
                </span>
                <span aria-hidden="true">·</span>
              </>
            )}
            {typeof prog.hitsFound === 'number' && prog.hitsFound > 0 && (
              <>
                <span className="text-amber-300">
                  {prog.hitsFound} ad{prog.hitsFound === 1 ? '' : 's'} found
                </span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className={`font-bold ${activeTextCls}`}>{clampedPct}%</span>
          </div>
        </div>

        <div
          className="w-full h-2 rounded-full bg-[#100420] border border-[#3b1b66] overflow-hidden"
          role="progressbar"
          aria-valuenow={clampedPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`h-full rounded-full transition-all duration-300 ease-out ${accentBarCls}`}
            style={{ width: `${Math.max(2, clampedPct)}%` }}
          />
        </div>
      </div>

      {/* 3. Current Action + Live Step Timer */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-purple-200/75">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {prog.waitingOn && (
            <>
              <span className="text-purple-300/70">Active step:</span>
              <span className={`font-medium ${activeTextCls}`}>
                {prog.waitingOn}
              </span>
              {prog.detail && <span aria-hidden="true">·</span>}
            </>
          )}
          {prog.detail && (
            <span className="text-purple-200/75 truncate max-w-full">
              {prog.detail}
            </span>
          )}
        </div>

        {(stepElapsedMs !== null || totalElapsedMs !== null) && (
          <div className="flex items-center gap-2 font-mono text-[11px] text-purple-200/80 tabular-nums shrink-0">
            <Clock className="w-3 h-3 text-purple-300/70 shrink-0" />
            {stepElapsedMs !== null && isRunning && (
              <span>{formatElapsedCompact(stepElapsedMs)} on step</span>
            )}
            {stepElapsedMs !== null && totalElapsedMs !== null && isRunning && (
              <span aria-hidden="true">·</span>
            )}
            {totalElapsedMs !== null && (
              <span>{formatElapsedCompact(totalElapsedMs)} total</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
