import { normalizeSegments, parseSegments, SEGMENT_DEFAULTS, MAX_SEGMENTS, type Segment } from './segments';

/** Keep manually annotated sets for the same recording and fill the remaining gaps automatically. */
export function keepRepetitionSegments(
  detected: Segment[], previous: unknown, durationMs: number, fingerprint?: string,
): Segment[] {
  const valid = parseSegments(previous ?? [], durationMs, { discardOutOfBoundsSamples: true }) ?? [];
  const marked = valid.filter(segment => segment.repetitions
    && (fingerprint === undefined || segment.repetitions.sourceFingerprint === fingerprint));
  if (!marked.length) return detected;

  const gaps: Segment[] = [];
  for (const { startMs, endMs } of detected) {
    let cursor = startMs;
    for (const set of marked) {
      if (set.endMs <= cursor) continue;
      if (set.startMs >= endMs) break;
      if (set.startMs - cursor >= SEGMENT_DEFAULTS.minSegmentMs) gaps.push({ startMs: cursor, endMs: set.startMs });
      cursor = Math.max(cursor, set.endMs);
    }
    if (endMs - cursor >= SEGMENT_DEFAULTS.minSegmentMs) gaps.push({ startMs: cursor, endMs });
  }
  return normalizeSegments([...marked, ...gaps.slice(0, MAX_SEGMENTS - marked.length)], durationMs);
}
