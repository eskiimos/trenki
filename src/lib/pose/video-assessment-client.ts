import { prepareAssessmentReference } from './assessment';
import type { PoseReferenceDoc } from './reference';
import { REFERENCE_DURATION_TOLERANCE_MS, type VideoAssessment } from './video-assessment';

export async function loadVideoAssessment(
  videoId: string,
  metadata: Extract<VideoAssessment, { kind: 'reference' }>,
  signal: AbortSignal,
) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Для оценки движений обновите браузер.');
  }
  const version = encodeURIComponent(metadata.version);
  const response = await fetch(`/api/videos/${encodeURIComponent(videoId)}/assessment?version=${version}`, {
    cache: 'no-store', signal,
  });
  if (!response.ok || !response.body) {
    const failure = await response.json().catch(() => null);
    throw new Error(failure?.error || 'Не удалось загрузить эталон.');
  }
  const document = new Response(response.body.pipeThrough(new DecompressionStream('gzip')));
  const doc: PoseReferenceDoc = await document.json();
  signal.throwIfAborted();
  if (!doc || Math.abs(doc.durationMs - metadata.durationMs) > REFERENCE_DURATION_TOLERANCE_MS
    || doc.frames?.length !== metadata.frameCount) {
    throw new Error('Эталон обновился. Откройте видео заново.');
  }
  return { doc, prepared: prepareAssessmentReference(doc, metadata.segments) };
}
