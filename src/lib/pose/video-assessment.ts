import { effectiveVideoTrackingEnabled } from './coaching-settings';
import { parseSegments, type Segment } from './segments';

interface VideoReference {
  segments: unknown;
  durationSec: number;
  frameCount: number;
  updatedAt: Date;
}

interface AssessmentVideo {
  isPublished: boolean;
  tags: string[];
  videoTags: { tag: { name: string } }[];
  poseTrackingEnabled: boolean | null;
  poseReference: VideoReference | null;
}

export type VideoAssessment =
  | { kind: 'camera' }
  | { kind: 'reference'; version: string; segments: Segment[]; frameCount: number; durationMs: number };

export const videoAssessmentSelect = {
  isPublished: true,
  tags: true,
  videoTags: { select: { tag: { select: { name: true } } } },
  poseTrackingEnabled: true,
} as const;

// Reference summaries store duration rounded to a tenth of a second.
export const REFERENCE_DURATION_TOLERANCE_MS = 50;

export const assessmentReferenceSelect = {
  segments: true,
  durationSec: true,
  frameCount: true,
  updatedAt: true,
} as const;

export function videoAssessment(video: AssessmentVideo, sourceFingerprint?: string): VideoAssessment | null {
  const tags = [...video.tags, ...video.videoTags.map(({ tag }) => tag.name)];
  if (!video.isPublished || !effectiveVideoTrackingEnabled(video.poseTrackingEnabled, tags)) return null;

  const reference = video.poseReference;
  if (!reference) return { kind: 'camera' };
  const durationMs = Math.round(reference.durationSec * 1000);
  const segments = parseSegments(reference.segments ?? [], durationMs + REFERENCE_DURATION_TOLERANCE_MS);
  if (!segments?.some(segment => segment.assessment?.enabled !== false)) return null;

  return {
    kind: 'reference',
    version: reference.updatedAt.toISOString(),
    segments: segments.map(({ repetitions, ...segment }) => {
      if (!repetitions || (repetitions.sourceFingerprint && repetitions.sourceFingerprint !== sourceFingerprint)) return segment;
      const { targetCount, sampleStartMs, sampleEndMs } = repetitions;
      return { ...segment, repetitions: { targetCount, sampleStartMs, sampleEndMs } };
    }),
    frameCount: reference.frameCount,
    durationMs,
  };
}
