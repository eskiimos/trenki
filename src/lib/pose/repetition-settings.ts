import type { Segment } from './segments';

export interface RepetitionSettings {
  targetCount: number;
  sampleStartMs: number;
  sampleEndMs: number;
  sourceFingerprint?: string;
}

export const MAX_REPETITION_TARGET = 999;
export const MIN_REPETITION_SAMPLE_MS = 500;
export const MAX_REPETITION_MS = 45000;

export function parseRepetitionSettings(
  raw: unknown, range: Pick<Segment, 'startMs' | 'endMs'>,
): RepetitionSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { targetCount, sampleStartMs, sampleEndMs, sourceFingerprint } = raw as RepetitionSettings;
  if (!Number.isSafeInteger(targetCount) || targetCount < 1 || targetCount > MAX_REPETITION_TARGET
    || !Number.isSafeInteger(sampleStartMs) || !Number.isSafeInteger(sampleEndMs)
    || sampleStartMs < range.startMs || sampleEndMs > range.endMs
    || sampleEndMs - sampleStartMs < MIN_REPETITION_SAMPLE_MS
    || sampleEndMs - sampleStartMs > MAX_REPETITION_MS) return null;
  if (sourceFingerprint !== undefined && (typeof sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(sourceFingerprint))) return null;
  return { targetCount, sampleStartMs, sampleEndMs, ...(sourceFingerprint ? { sourceFingerprint } : {}) };
}
