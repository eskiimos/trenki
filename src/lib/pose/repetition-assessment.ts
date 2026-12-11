import { angleScore, assessmentAngles, type AssessedAngles, type AssessmentSideMode, type PreparedAssessmentReference } from './assessment';
import { ASSESSMENT_ANGLES, OPPOSITE, assessmentPreset, type AssessmentAngleKey, type AssessmentSettings } from './assessment-settings';
import { frameIndexAt, type PoseReferenceDoc } from './reference';
import { MAX_REPETITION_MS, MIN_REPETITION_SAMPLE_MS } from './repetition-settings';
import type { Segment } from './segments';

interface AngleSample { timeMs: number; angles: AssessedAngles }
interface DriverSample extends AngleSample { value: number }
type PhaseSample = Partial<AssessedAngles>;

const MIN_PHASE_SAMPLES = 5;
const MIN_EXCURSION_DEG = 15;
const MIN_COVERAGE = 0.75;
const MAX_CAPTURE_GAP_MS = 550;
const SMOOTHING_WINDOW_MS = 330;
const PHASE_STEPS = 8;

interface Driver {
  key: AssessmentAngleKey;
  direction: 1 | -1;
  start: number;
  end: number;
  peakIndex: number;
  excursion: number;
  samples: DriverSample[];
}

export interface RepetitionTemplate {
  key: AssessmentAngleKey;
  direction: 1 | -1;
  start: number;
  end: number;
  excursion: number;
  settings: AssessmentSettings;
  phases: PhaseSample[];
}

export type RepetitionTemplates = ReadonlyMap<number, RepetitionTemplate>;

function sampleRange(times: number[][], startMs: number, endMs: number): [number, number] {
  const first = frameIndexAt(times, startMs);
  const last = frameIndexAt(times, endMs);
  if (first < 0 || last < 0) return [0, 0];
  return [
    times[first]![0]! < startMs ? first + 1 : first,
    times[last]![0]! > endMs ? last : last + 1,
  ];
}

function middleSample(a: DriverSample, b: DriverSample, c: DriverSample): DriverSample {
  const values = [a.value, b.value, c.value];
  const median = values[0]! + values[1]! + values[2]! - Math.min(...values) - Math.max(...values);
  return [b, a, c].reduce((best, sample) => Math.abs(sample.value - median) < Math.abs(best.value - median) ? sample : best);
}

function findDriver(frames: AngleSample[], key: AssessmentAngleKey): Driver | null {
  const samples = frames.flatMap((sample) => {
    const value = sample.angles[key];
    return value === null ? [] : [{ ...sample, value }];
  });
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || samples.length < MIN_PHASE_SAMPLES || samples.length < frames.length * MIN_COVERAGE
    || first.timeMs - frames[0]!.timeMs > 200 || frames.at(-1)!.timeMs - last.timeMs > 200) return null;
  if (samples.some((sample, index) => index > 0 && sample.timeMs - samples[index - 1]!.timeMs > 350)) return null;

  const filtered = samples.map((sample, index) => middleSample(samples[index - 1] ?? sample, sample, samples[index + 1] ?? sample));
  const smooth = filtered.map(sample => sample.value);
  const start = smooth[0]!, end = smooth.at(-1)!;
  const high = Math.max(...smooth) - Math.max(start, end);
  const low = Math.min(start, end) - Math.min(...smooth);
  const direction = high >= low ? 1 : -1;
  const signal = smooth.map(value => direction * value);
  const neutral = Math.max(direction * start, direction * end);
  const peak = Math.max(...signal);
  const peakIndex = signal.indexOf(peak);
  const excursion = peak - neutral;
  if (excursion < MIN_EXCURSION_DEG || Math.abs(end - start) > excursion * 0.55
    || peakIndex < 2 || peakIndex > samples.length - 3) return null;

  // If the signal returns near its ends and rises again, the selection contains multiple cycles.
  let moving = false;
  let peaks = 0;
  for (const value of signal) {
    if (!moving && value >= neutral + excursion * 0.55) { peaks++; moving = true; }
    else if (value <= neutral + excursion * 0.2) moving = false;
  }
  if (peaks !== 1) return null;

  return {
    key, direction, start: direction * start, end: direction * end, excursion, peakIndex,
    samples: filtered.map((sample, i) => ({ ...sample, timeMs: samples[i]!.timeMs, value: signal[i]! })),
  };
}

/** Sample poses at matching progress through each half of a cycle, independent of speed. */
function samplePhase(samples: DriverSample[], keys: AssessmentAngleKey[], increasing: boolean): PhaseSample[] {
  const start = samples[0]!, end = samples.at(-1)!;
  const result: PhaseSample[] = [start.angles];
  let right = 1;
  for (let step = 1; step < PHASE_STEPS; step++) {
    const target = start.value + (end.value - start.value) * step / PHASE_STEPS;
    while (right < samples.length - 1 && (increasing ? samples[right]!.value < target : samples[right]!.value > target)) right++;
    const a = samples[right - 1]!, b = samples[right]!;
    const ratio = a.value === b.value ? 1 : Math.max(0, Math.min(1, (target - a.value) / (b.value - a.value)));
    const angles: PhaseSample = {};
    for (const key of keys) {
      const first = a.angles[key], second = b.angles[key];
      angles[key] = first !== null && second !== null && b.timeMs - a.timeMs <= MAX_CAPTURE_GAP_MS
        ? first + (second - first) * ratio : null;
    }
    result.push(angles);
  }
  result.push(end.angles);
  return result;
}

function sampleCycle(samples: DriverSample[], peakIndex: number, keys: AssessmentAngleKey[]): PhaseSample[] {
  const opening = samplePhase(samples.slice(0, peakIndex + 1), keys, true);
  const closing = samplePhase(samples.slice(peakIndex), keys, false);
  return opening.concat(closing.slice(1));
}

function visibleAtEnoughPhases(phases: PhaseSample[], key: AssessmentAngleKey): boolean {
  return phases.filter(sample => sample[key] != null).length >= phases.length * MIN_COVERAGE;
}

function buildTemplate(samples: AngleSample[], settings: AssessmentSettings): RepetitionTemplate | null {
  if (settings.enabled === false || samples.length < MIN_PHASE_SAMPLES) return null;
  const keys = ASSESSMENT_ANGLES.filter(key => settings.weights[key] > 0);
  const drivers = keys.flatMap(key => findDriver(samples, key) ?? []);
  drivers.sort((a, b) => b.excursion * Math.sqrt(settings.weights[b.key]) - a.excursion * Math.sqrt(settings.weights[a.key]));
  for (const { key, direction, start, end, excursion, peakIndex, samples: driverSamples } of drivers) {
    const phases = sampleCycle(driverSamples, peakIndex, keys);
    if (!settings.requiredAngles.every(required => visibleAtEnoughPhases(phases, required))) continue;
    return { key, direction, start, end, excursion, phases, settings };
  }
  return null;
}

export function previewRepetitionTemplate(doc: PoseReferenceDoc, segment: Segment): RepetitionTemplate | null {
  if (!segment.repetitions) return null;
  const { sampleStartMs, sampleEndMs } = segment.repetitions;
  const [first, last] = sampleRange(doc.frames, sampleStartMs, sampleEndMs);
  const samples = doc.frames.slice(first, last).map(frame => ({ timeMs: frame[0]!, angles: assessmentAngles(frame) }));
  return buildTemplate(samples, segment.assessment ?? assessmentPreset());
}

export function prepareRepetitionTemplates(reference: PreparedAssessmentReference | null): RepetitionTemplates {
  const templates = new Map<number, RepetitionTemplate>();
  if (!reference) return templates;
  for (const segment of reference.segments) {
    if (!segment.repetitions) continue;
    const { sampleStartMs, sampleEndMs } = segment.repetitions;
    const [first, last] = sampleRange(reference.times, sampleStartMs, sampleEndMs);
    const template = buildTemplate(reference.frames.slice(first, last), segment.assessment ?? assessmentPreset());
    if (template) templates.set(segment.startMs, template);
  }
  return templates;
}

export interface RepetitionResult { score: number | null }
export interface RepetitionCounter {
  anchor: DriverSample | null;
  cycle: DriverSample[];
  peakIndex: number;
  recent: DriverSample[];
  lastVisibleMs: number | null;
}

export function createRepetitionCounter(): RepetitionCounter {
  return { anchor: null, cycle: [], peakIndex: 0, recent: [], lastVisibleMs: null };
}

function scoreCycle(template: RepetitionTemplate, samples: DriverSample[], peakIndex: number): number | null {
  const { weights, requiredAngles, toleranceDeg } = template.settings;
  const keys = ASSESSMENT_ANGLES.filter(key => weights[key] > 0);
  const camera = sampleCycle(samples, peakIndex, keys);
  let poseScore = 0, matchedWeight = 0, expectedWeight = 0;
  const pairedPhases: PhaseSample[] = [];
  for (const [index, reference] of template.phases.entries()) {
    const matched: PhaseSample = {};
    pairedPhases.push(matched);
    for (const key of keys) {
      const expected = reference[key], measured = camera[index]![key];
      if (expected == null) continue;
      expectedWeight += weights[key];
      if (measured == null) continue;
      matched[key] = measured;
      matchedWeight += weights[key];
      poseScore += angleScore(Math.abs(expected - measured), toleranceDeg) * weights[key];
    }
  }
  if (!expectedWeight || matchedWeight < expectedWeight * MIN_COVERAGE
    || !requiredAngles.every(key => visibleAtEnoughPhases(pairedPhases, key))) return null;

  const excursion = samples[peakIndex]!.value - Math.max(samples[0]!.value, samples.at(-1)!.value);
  const amplitude = angleScore(Math.abs(template.excursion - excursion), toleranceDeg);
  return Math.round(0.75 * poseScore / matchedWeight + 0.25 * amplitude);
}

/** The athlete must leave the starting pose, reach a turn and return near the end pose. */
export function observeRepetition(
  state: RepetitionCounter, template: RepetitionTemplate, angles: AssessedAngles, timeMs: number, side: AssessmentSideMode,
): RepetitionResult | null {
  if (!Number.isFinite(timeMs)) return null;
  if (state.lastVisibleMs !== null && timeMs <= state.lastVisibleMs) return null;
  if (state.lastVisibleMs !== null && timeMs - state.lastVisibleMs > MAX_CAPTURE_GAP_MS) {
    Object.assign(state, createRepetitionCounter());
  }
  const driverAngle = angles[side === 'opposite' ? OPPOSITE[template.key] : template.key];
  if (driverAngle == null || !Number.isFinite(driverAngle)) return null;

  state.lastVisibleMs = timeMs;
  const measured: DriverSample = {
    timeMs,
    value: template.direction * driverAngle,
    angles: side === 'same' ? angles : Object.fromEntries(ASSESSMENT_ANGLES.map(key => [key, angles[OPPOSITE[key]]])) as AssessedAngles,
  };
  state.recent.push(measured);
  if (state.recent.length > 3) state.recent.shift();
  const point = state.recent.length === 3 && timeMs - state.recent[0]!.timeMs <= SMOOTHING_WINDOW_MS
    ? { ...middleSample(state.recent[0]!, state.recent[1]!, state.recent[2]!), timeMs }
    : measured;

  const neutral = Math.max(template.start, template.end);
  const startSlack = Math.max(8, template.excursion * 0.16);
  const nearStart = point.value <= neutral + startSlack && point.value >= Math.min(template.start, template.end) - 25;
  const anchor = state.anchor;
  if (!anchor || timeMs - anchor.timeMs > MAX_REPETITION_MS) {
    state.anchor = nearStart ? point : null;
    state.cycle = [];
    return null;
  }
  if (state.cycle.length === 0) {
    if (point.value - anchor.value >= Math.max(7, template.excursion * 0.13)) {
      state.cycle = [anchor, point];
      state.peakIndex = 1;
    } else if (nearStart && point.value <= anchor.value + 1) {
      // Refresh the resting timestamp without following small steps into the movement.
      state.anchor = point.value < anchor.value ? point : { ...anchor, timeMs };
    }
    return null;
  }

  state.cycle.push(point);
  const { cycle } = state;
  if (point.value > cycle[state.peakIndex]!.value) state.peakIndex = cycle.length - 1;
  const peakIndex = state.peakIndex;
  const peak = cycle[peakIndex]!.value;
  // Count a return to the athlete's own starting pose. Score against the trainer separately.
  const returnSlack = Math.max(6, template.excursion * 0.1);
  const expectedShift = Math.max(0, template.end - template.start);
  if (point.value > anchor.value + expectedShift + returnSlack
    || peak - point.value < Math.max(returnSlack, (peak - anchor.value) * 0.35)) return null;
  state.anchor = point;
  state.cycle = [];
  const baseline = anchor.value + expectedShift;
  const excursion = cycle[peakIndex]!.value - baseline;
  const evidence = cycle.filter(sample => sample.value - baseline >= Math.max(6, template.excursion * 0.13)).length;
  if (evidence < 2 || timeMs - anchor.timeMs < MIN_REPETITION_SAMPLE_MS
    || peakIndex === 0 || peakIndex === cycle.length - 1
    || excursion < Math.max(10, template.excursion * 0.3)) return null;
  // Two motion samples between the endpoints confirm a cycle. Scoring needs more phase detail.
  return { score: cycle.length >= MIN_PHASE_SAMPLES ? scoreCycle(template, cycle, peakIndex) : null };
}
