/**
 * Formats a duration in seconds as MM:SS or MM:SS.d (or H:MM:SS for long episodes).
 */
export function formatTimecode(
  seconds: number,
  includeDeciseconds = true
): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const dec = Math.floor((safe - Math.floor(safe)) * 10);

  const mm = hours > 0 ? String(mins).padStart(2, '0') : String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const base = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  return includeDeciseconds ? `${base}.${dec}` : base;
}
