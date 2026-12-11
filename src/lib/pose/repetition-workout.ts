import type { AssessedAngles, AssessmentSideMode } from './assessment';
import { createRepetitionCounter, observeRepetition, type RepetitionCounter, type RepetitionTemplate } from './repetition-assessment';
import type { RepeatDestination } from './repeat-offer';
import type { Segment } from './segments';

export interface RepetitionPlan {
  segment: Segment;
  template: RepetitionTemplate;
  target: number;
}

export interface RepetitionSetResult {
  startMs: number;
  target: number;
  count: number;
  scored: number;
  scoreTotal: number;
  lastScore: number | null;
}

interface Attempt {
  plan: RepetitionPlan;
  counter: RepetitionCounter;
  result: RepetitionSetResult;
  waiting: boolean;
  visible: boolean | null;
}

export interface RepetitionWorkout {
  current: Attempt | null;
  previousMediaMs: number | null;
  completed: Map<number, RepetitionSetResult>;
  releasedStartMs: number | null;
  repeat: (RepeatDestination & { seeking: boolean }) | null;
}

export const createRepetitionWorkout = (): RepetitionWorkout => ({
  current: null, previousMediaMs: null, completed: new Map(), releasedStartMs: null, repeat: null,
});

export function startRepetitionSet(workout: RepetitionWorkout, plan: RepetitionPlan): void {
  if (workout.current || workout.releasedStartMs === plan.segment.startMs
    || isRepetitionPreroll(workout, plan.segment.startMs)) return;
  workout.current = {
    plan, counter: createRepetitionCounter(), waiting: false, visible: null,
    result: { startMs: plan.segment.startMs, target: plan.target, count: 0, scored: 0, scoreTotal: 0, lastScore: null },
  };
}

export function recordRepetitionFrame(
  workout: RepetitionWorkout, angles: AssessedAngles, timeMs: number, side: AssessmentSideMode, visible: boolean,
): boolean {
  const attempt = workout.current;
  if (!attempt) return false;
  const visibilityChanged = attempt.visible !== visible;
  attempt.visible = visible;
  const repetition = observeRepetition(attempt.counter, attempt.plan.template, angles, timeMs, side);
  if (!repetition) return visibilityChanged;
  const { score } = repetition;
  const previous = attempt.result;
  attempt.result = {
    ...previous, count: previous.count + 1, lastScore: score,
    scored: previous.scored + (score === null ? 0 : 1), scoreTotal: previous.scoreTotal + (score ?? 0),
  };
  return true;
}

export function finishRepetitionSet(workout: RepetitionWorkout): RepetitionSetResult | null {
  const attempt = workout.current;
  if (!attempt) return null;
  workout.completed.delete(attempt.result.startMs);
  workout.completed.set(attempt.result.startMs, attempt.result);
  workout.releasedStartMs = attempt.result.startMs;
  workout.current = null;
  return attempt.result;
}

export function discardRepetitionAttempt(workout: RepetitionWorkout, positionMs?: number): void {
  workout.current = null;
  workout.releasedStartMs = null;
  workout.previousMediaMs = null;
  const repeat = workout.repeat;
  // A browser can emit several seeking events for the same requested destination.
  if (!repeat?.seeking || positionMs === undefined || Math.abs(positionMs - repeat.seekToMs) > 100) {
    workout.repeat = null;
  }
}

export function prepareRepetitionRetry(workout: RepetitionWorkout, destination: RepeatDestination): void {
  discardRepetitionAttempt(workout);
  workout.repeat = { ...destination, seeking: true };
}

export function finishRepetitionSeek(workout: RepetitionWorkout): void {
  if (workout.repeat) workout.repeat.seeking = false;
}

export function isRepetitionPreroll(workout: RepetitionWorkout, positionMs: number): boolean {
  const repeat = workout.repeat;
  return !!repeat && positionMs < repeat.segmentStartMs;
}

export function interruptRepetitionMotion(workout: RepetitionWorkout, unavailable: boolean): boolean {
  const attempt = workout.current;
  if (!attempt) return false;
  attempt.counter = createRepetitionCounter();
  if (!unavailable || attempt.visible === false) return false;
  attempt.visible = false;
  return true;
}

export function advanceRepetitionPlayback(
  workout: RepetitionWorkout, positionMs: number, durationMs: number, playbackRate: number, ended: boolean,
): 'unchanged' | 'finished' | 'waiting' {
  const attempt = workout.current;
  if (!attempt || attempt.waiting) return 'unchanged';
  const { segment } = attempt.plan;
  // Leave time before the native ended event when the last exercise reaches the end of the video.
  const finalLeadMs = 180 * Math.max(1, playbackRate);
  const boundary = durationMs > 0 && durationMs - segment.endMs <= finalLeadMs
    ? Math.min(segment.endMs, Math.max(segment.startMs + 1, durationMs - finalLeadMs))
    : segment.endMs;
  if (positionMs < boundary && !ended) return 'unchanged';
  if (attempt.result.count >= attempt.result.target) {
    finishRepetitionSet(workout);
    return 'finished';
  }
  attempt.waiting = true;
  return 'waiting';
}

/** The media clock starts sets even if the detector has no camera frames. */
export function observeRepetitionPlayback(
  workout: RepetitionWorkout, plans: Iterable<RepetitionPlan>, positionMs: number,
  durationMs: number, playbackRate: number, ended: boolean,
): 'unchanged' | 'started' | 'finished' | 'waiting' {
  if (!Number.isFinite(positionMs) || workout.current?.waiting || workout.repeat?.seeking) return 'unchanged';
  const fromMs = workout.previousMediaMs ?? positionMs;
  const hadAttempt = !!workout.current;
  if (!hadAttempt) {
    for (const plan of plans) {
      const { startMs, endMs } = plan.segment;
      if (startMs > positionMs) break;
      if (endMs <= fromMs) continue;
      startRepetitionSet(workout, plan);
      if (workout.current) break;
    }
  }
  const attempt = workout.current;
  const outcome = advanceRepetitionPlayback(workout, positionMs, durationMs, playbackRate, ended);
  // Preserve the boundary when one media tick crosses into the next set.
  workout.previousMediaMs = attempt && (outcome === 'finished' || outcome === 'waiting')
    ? Math.min(positionMs, attempt.plan.segment.endMs) : positionMs;
  return outcome === 'unchanged' && attempt && !hadAttempt
    ? 'started' : outcome;
}

export function summarizeRepetitionWorkout(results: Iterable<RepetitionSetResult>) {
  let target = 0, count = 0, scored = 0, scoreTotal = 0, sets = 0;
  for (const result of results) {
    target += result.target;
    count += result.count;
    scored += result.scored;
    scoreTotal += result.scoreTotal;
    sets++;
  }
  return { target, count, scored, sets, score: scored ? Math.round(scoreTotal / scored) : null };
}
