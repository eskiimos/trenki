import { createHash } from 'node:crypto';
import type { Segment } from './segments';

export const repetitionSourceFingerprint = (videoUrl: string) => createHash('sha256').update(videoUrl).digest('hex');

export function bindRepetitionSource(segments: Segment[], fingerprint: string): Segment[] {
  return segments.map(segment => segment.repetitions
    ? { ...segment, repetitions: { ...segment.repetitions, sourceFingerprint: fingerprint } }
    : segment);
}
