/** Keep admin seeks inside both the reference and the actual media when metadata is available. */
export function clampReferenceSeek(ms: number, durationMs: number, mediaDurationSec = NaN): number {
  const referenceEnd = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const end = Number.isFinite(mediaDurationSec) && mediaDurationSec >= 0
    ? Math.min(referenceEnd, mediaDurationSec * 1000)
    : referenceEnd;
  return Number.isFinite(ms) ? Math.max(0, Math.min(end, ms)) : 0;
}

export const MUTED_RESUME_MESSAGE = 'Видео продолжилось без звука. Звук тренера можно включить в плеере.';

/** Keep the trainer's sound when allowed. Browsers can permit a muted retry after rejecting audible autoplay. */
export async function playRecoveredVideo(video: Pick<HTMLMediaElement, 'play' | 'muted'>, isCurrent: () => boolean) {
  if (!isCurrent()) return 'cancelled';
  try {
    await video.play();
    return 'playing';
  } catch (error) {
    if (!isCurrent()) return 'cancelled';
    if (!(error instanceof Error) || error.name !== 'NotAllowedError' || video.muted) throw error;
  }

  video.muted = true;
  try {
    await video.play();
    return 'muted';
  } catch (error) {
    if (isCurrent()) video.muted = false;
    throw error;
  }
}
