import { assessmentAngles, type AssessedAngles } from './assessment';
import { ASSESSMENT_ANGLES, OPPOSITE, type AssessmentAngleKey, type AssessmentSettings } from './assessment-settings';
import { hasPose } from './reference';

/** Pause thresholds for confirmed tracking loss and inactivity. */
export const TRAINING_GUARD = {
  missingMs: 5000,
  stationaryMs: 5000,
  windowMs: 1200,
  minimumWindowMs: 600,
  referenceExcursionDeg: 8,
  cameraExcursionDeg: 3,
  maximumGapMs: 1200,
  maximumReferenceDistanceMs: 200,
} as const;

export type TrainingPauseReason = 'missing' | 'stationary';
const RESUME_COUNTDOWN_MS = 3000;
const STATIONARY_RECOVERY_MS = 500;

export interface TrainingRecovery {
  reason: TrainingPauseReason;
  stoppedFrame: number[];
  visibleSince: number | null;
  previousAt: number | null;
  moved: boolean;
}

export function createTrainingRecovery(reason: TrainingPauseReason, stoppedFrame: number[]): TrainingRecovery {
  return { reason, stoppedFrame, visibleSince: null, previousAt: null, moved: false };
}

function observeCamera(frame: number[], settings: AssessmentSettings, sideMode: 'same' | 'opposite', suppliedAngles?: AssessedAngles) {
  const angles = suppliedAngles ?? assessmentAngles(frame);
  const keys = ASSESSMENT_ANGLES.filter(key => settings.weights[key] > 0);
  const keyFor = (key: AssessmentAngleKey) => sideMode === 'opposite' ? OPPOSITE[key] : key;
  const weight = keys.reduce((sum, key) => sum + settings.weights[key], 0);
  const shown = keys.reduce((sum, key) => angles[keyFor(key)] === null ? sum : sum + settings.weights[key], 0);
  const usable = hasPose(frame)
    && settings.requiredAngles.every(key => settings.weights[key] <= 0 || angles[keyFor(key)] !== null)
    && shown >= weight * 0.75
    && weight > 0;
  return { angles, keys, keyFor, weight, usable };
}

export function resetTrainingRecovery(recovery: TrainingRecovery): void {
  recovery.visibleSince = null;
  recovery.previousAt = null;
  recovery.moved = false;
}

/** null waits for visibility or motion, 3–1 counts visible seconds and 0 allows playback. */
export function advanceTrainingRecovery(
  recovery: TrainingRecovery, frame: number[], timestampMs: number,
  settings: AssessmentSettings, sideMode: 'same' | 'opposite',
): number | null {
  if (!Number.isFinite(timestampMs) || timestampMs < 0 || settings.enabled === false) {
    resetTrainingRecovery(recovery);
    return null;
  }
  const previous = recovery.previousAt;
  if (previous !== null && timestampMs <= previous) return null;
  const camera = observeCamera(frame, settings, sideMode);
  recovery.previousAt = timestampMs;
  if (!camera.usable) {
    resetTrainingRecovery(recovery);
    recovery.reason = 'missing';
    return null;
  }
  if (previous === null || timestampMs - previous > TRAINING_GUARD.maximumGapMs) {
    recovery.visibleSince = null;
    recovery.moved = false;
  }
  recovery.visibleSince ??= timestampMs;
  if (recovery.reason === 'stationary' && !recovery.moved) {
    const stopped = assessmentAngles(recovery.stoppedFrame);
    let delta = 0, weight = 0;
    for (const key of camera.keys) {
      const current = camera.angles[camera.keyFor(key)], before = stopped[camera.keyFor(key)];
      if (current === null || before === null) continue;
      delta += Math.abs(current - before) * settings.weights[key];
      weight += settings.weights[key];
    }
    recovery.moved = weight >= camera.weight * 0.75 && delta / weight > TRAINING_GUARD.cameraExcursionDeg;
  }
  const visibleMs = timestampMs - recovery.visibleSince;
  if (recovery.reason === 'stationary') {
    return recovery.moved && visibleMs >= STATIONARY_RECOVERY_MS ? 0 : null;
  }
  return Math.max(0, Math.ceil((RESUME_COUNTDOWN_MS - visibleMs) / 1000));
}
type MotionSample = { time: number; reference: AssessedAngles | null; camera: AssessedAngles };
export interface TrainingGuardState {
  signature: string | null;
  previous: { timestampMs: number; mediaMs: number } | null;
  samples: MotionSample[];
  missingSinceMs: number | null;
  stationarySinceMs: number | null;
}

export function createTrainingGuardState(): TrainingGuardState {
  return { signature: null, previous: null, samples: [], missingSinceMs: null, stationarySinceMs: null };
}

export function resetTrainingGuard(state: TrainingGuardState): void {
  Object.assign(state, createTrainingGuardState());
}

export interface TrainingGuardInput {
  cameraFrame: number[];
  cameraAngles?: AssessedAngles;
  referenceFrame?: number[];
  settings: AssessmentSettings;
  timestampMs: number;
  mediaMs: number;
  playbackRate?: number;
  sideMode?: 'same' | 'opposite';
  /** Running + tracked exercise, with no buffering, seek, hidden tab or theory. */
  enabled: boolean;
  /** Include segment identity and settings so timers cannot cross exercise boundaries. */
  signature: string;
  /** Self-paced work uses camera motion alone until the goal is reached. */
  stationaryPolicy?: 'athlete' | 'off';
}

export interface TrainingGuardResult {
  reason: TrainingPauseReason | null;
  missingMs: number;
  stationaryMs: number;
  referenceMoving: boolean;
}

const noPause = (): TrainingGuardResult => ({ reason: null, missingMs: 0, stationaryMs: 0, referenceMoving: false });

/** Updates bounded state using capture wall time; callers pause playback on a returned reason. */
export function evaluateTrainingGuard(state: TrainingGuardState, input: TrainingGuardInput): TrainingGuardResult {
  const { timestampMs: now, mediaMs, settings } = input;
  const rate = input.playbackRate ?? 1;
  if (!input.enabled || settings.enabled === false
    || !Number.isFinite(now) || now < 0 || !Number.isFinite(mediaMs) || mediaMs < 0 || !Number.isFinite(rate) || rate <= 0) {
    resetTrainingGuard(state);
    return noPause();
  }
  if (state.signature !== input.signature) resetTrainingGuard(state);
  const previous = state.previous;
  if (previous) {
    const elapsed = now - previous.timestampMs;
    const videoElapsed = mediaMs - previous.mediaMs;
    if (elapsed <= 0 || elapsed > TRAINING_GUARD.maximumGapMs || videoElapsed <= 0
      || Math.abs(videoElapsed - elapsed * rate) > 350) resetTrainingGuard(state);
  }
  state.signature = input.signature;
  state.previous = { timestampMs: now, mediaMs };
  const {
    angles: camera, keys: enabledAngles, keyFor: cameraKey, weight: enabledWeight, usable: usableCamera,
  } = observeCamera(input.cameraFrame, settings, input.sideMode ?? 'same', input.cameraAngles);
  if (enabledWeight === 0) {
    resetTrainingGuard(state);
    return noPause();
  }
  if (!usableCamera) {
    state.samples = [];
    state.stationarySinceMs = null;
    state.missingSinceMs ??= now;
    const missingMs = now - state.missingSinceMs;
    return { ...noPause(), missingMs, reason: missingMs >= TRAINING_GUARD.missingMs ? 'missing' : null };
  }
  state.missingSinceMs = null;
  if (input.stationaryPolicy === 'off') {
    state.samples = [];
    state.stationarySinceMs = null;
    return noPause();
  }
  const selfPaced = input.stationaryPolicy === 'athlete';
  const rawReference = input.referenceFrame;
  const reference = !selfPaced && rawReference && hasPose(rawReference) && Math.abs(rawReference[0] - mediaMs) <= TRAINING_GUARD.maximumReferenceDistanceMs
    ? assessmentAngles(rawReference) : null;
  const comparable = enabledAngles.filter(key => camera[cameraKey(key)] !== null && (selfPaced || reference?.[key] != null));
  const comparableWeight = comparable.reduce((sum, key) => sum + settings.weights[key], 0);
  const referenceUsable = selfPaced || (reference && settings.requiredAngles.every(key => settings.weights[key] <= 0 || reference[key] !== null));
  if (!referenceUsable || comparableWeight / enabledWeight < 0.75) {
    state.samples = [];
    state.stationarySinceMs = null;
    return noPause();
  }
  const alignedCamera = Object.fromEntries(ASSESSMENT_ANGLES.map(key => [key, camera[cameraKey(key)]])) as AssessedAngles;
  state.samples.push({ time: now, camera: alignedCamera, reference });
  state.samples = state.samples.filter(sample => now - sample.time <= TRAINING_GUARD.windowMs).slice(-60);
  if (state.samples.length < 3 || now - state.samples[0].time < TRAINING_GUARD.minimumWindowMs) {
    state.stationarySinceMs = null;
    return noPause();
  }
  // Range rather than accumulated frame-to-frame noise keeps noisy static holds static.
  const excursion = (kind: 'camera' | 'reference') => {
    let sum = 0, weight = 0;
    for (const key of comparable) {
      const values = state.samples.map(sample => sample[kind]?.[key] ?? null).filter((value): value is number => value !== null);
      if (values.length !== state.samples.length) continue;
      sum += (Math.max(...values) - Math.min(...values)) * settings.weights[key];
      weight += settings.weights[key];
    }
    return weight >= enabledWeight * 0.75 ? sum / weight : null;
  };
  const teacherMotion = selfPaced ? null : excursion('reference');
  const learnerMotion = excursion('camera');
  const referenceMoving = teacherMotion !== null && teacherMotion >= TRAINING_GUARD.referenceExcursionDeg;
  if ((!referenceMoving && !selfPaced) || learnerMotion === null || learnerMotion > TRAINING_GUARD.cameraExcursionDeg) {
    state.stationarySinceMs = null;
    return { ...noPause(), referenceMoving };
  }
  state.stationarySinceMs ??= now;
  const stationaryMs = now - state.stationarySinceMs;
  return { reason: stationaryMs >= TRAINING_GUARD.stationaryMs ? 'stationary' : null, missingMs: 0, stationaryMs, referenceMoving };
}
