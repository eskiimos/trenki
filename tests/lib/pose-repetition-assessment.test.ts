import { describe, expect, it } from 'vitest';
import { prepareAssessmentReference, type AssessedAngles, type PreparedAssessmentReference } from '@/lib/pose/assessment';
import { ASSESSMENT_ANGLES, assessmentPreset } from '@/lib/pose/assessment-settings';
import { createRepetitionCounter, observeRepetition, prepareRepetitionTemplates, type RepetitionTemplate } from '@/lib/pose/repetition-assessment';
import {
  advanceRepetitionPlayback, createRepetitionWorkout, discardRepetitionAttempt, finishRepetitionSeek, finishRepetitionSet,
  isRepetitionPreroll, observeRepetitionPlayback, prepareRepetitionRetry,
  recordRepetitionFrame, startRepetitionSet, summarizeRepetitionWorkout,
} from '@/lib/pose/repetition-workout';
import { bindRepetitionSource, repetitionSourceFingerprint } from '@/lib/pose/reference-repetitions';
import { keepRepetitionSegments } from '@/lib/pose/repetition-segments';
import { editSegmentRange, moveSegmentBoundary } from '@/lib/pose/segment-editor';
import { parseSegments, type Segment } from '@/lib/pose/segments';

const SAMPLE = [0, 0, .08, .22, .45, .68, .87, 1, 1, .95, .76, .52, .31, .12, 0, 0];
const segment: Segment = {
  startMs: 1000, endMs: 6000, repetitions: { targetCount: 2, sampleStartMs: 1000, sampleEndMs: 2500 },
  assessment: {
    ...assessmentPreset(), profile: 'custom',
    weights: { kneeL: 2, kneeR: 0, hipL: 1, hipR: 0, shoulderL: 0, shoulderR: 0, elbowL: 0, elbowR: 0, trunk: 0 },
    requiredAngles: ['kneeL', 'hipL'],
  },
};

function angles(progress: number, side = 'L', hipVisible = true): AssessedAngles {
  return {
    ...Object.fromEntries(ASSESSMENT_ANGLES.map(key => [key, null])),
    ['knee' + side]: 170 - 74 * progress,
    ['hip' + side]: hipVisible ? 166 - 51 * progress ** 2 : null,
  } as AssessedAngles;
}

function reference(movement = SAMPLE): PreparedAssessmentReference {
  const frames = movement.map((progress, index) => ({ timeMs: 1000 + index * 100, hasPose: true, angles: angles(progress) }));
  return { durationMs: 6000, frames, times: frames.map(frame => [frame.timeMs]), segments: [segment] };
}

function getTemplate(): RepetitionTemplate {
  const template = prepareRepetitionTemplates(reference()).get(segment.startMs);
  expect(template).toBeDefined();
  return template!;
}

function countCycle(template: RepetitionTemplate, intervalMs: number, amplitude = 1, mirror = false, hipVisible = true) {
  const counter = createRepetitionCounter();
  return SAMPLE.flatMap((progress, index) =>
    observeRepetition(counter, template, angles(progress * amplitude, mirror ? 'R' : 'L', hipVisible),
      index * intervalMs, mirror ? 'opposite' : 'same') ?? []);
}

describe('self-paced repetitions', () => {
  it('counts the same cycle at different camera speeds with comparable quality and correct mirrored side', () => {
    const template = getTemplate();
    const fast = countCycle(template, 65);
    const slow = countCycle(template, 230, 1, true);
    expect(fast).toHaveLength(1);
    expect(slow).toHaveLength(1);
    expect(fast[0]!.score).toBeGreaterThanOrEqual(90);
    expect(slow[0]!.score).toBe(fast[0]!.score);
  });

  it('counts full cycles from a shifted neutral pose and scores the deviation separately', () => {
    const template = getTemplate();
    const counter = createRepetitionCounter();
    const cycles = [...SAMPLE, ...SAMPLE];
    const results = cycles.flatMap((progress, index) => {
      const pose = angles(progress);
      pose.kneeL! -= 8;
      return observeRepetition(counter, template, pose, index * 100, 'same') ?? [];
    });
    expect(results).toHaveLength(2);
    expect(results.every(result => result.score !== null)).toBe(true);
    expect(results[0]!.score).toBeLessThan(countCycle(template, 100)[0]!.score!);
  });

  it.each([2000, 3000])('counts the same shallow cycle in %ims at a fixed camera frame rate', durationMs => {
    const counter = createRepetitionCounter();
    const template = getTemplate();
    const results = [];
    for (let ms = 0; ms <= durationMs + 200; ms += 100) {
      const height = ms <= durationMs ? (1 - Math.cos(2 * Math.PI * ms / durationMs)) / 2 : 0;
      const result = observeRepetition(counter, template, angles(.4 * height), ms, 'same');
      if (result) results.push(result);
    }
    expect(results).toHaveLength(1);
  });

  it('holds a set with zero fresh frames even when playback crosses it in one tick', () => {
    const session = createRepetitionWorkout();
    const template = getTemplate();
    const next = { ...segment, startMs: 6000, endMs: 9000 };
    const plans = [{ segment, template, target: 2 }, { segment: next, template, target: 3 }];
    const tick = (ms: number) => observeRepetitionPlayback(session, plans, ms, 10000, 1, false);
    expect(tick(500)).toBe('unchanged');
    expect(tick(6100)).toBe('waiting');
    expect(session.current?.result).toMatchObject({ startMs: 1000, count: 0, target: 2 });
    finishRepetitionSet(session);
    expect(tick(6100)).toBe('started');
    expect(session.current?.result).toMatchObject({ startMs: 6000, count: 0, target: 3 });
    expect(tick(9000)).toBe('waiting');
    finishRepetitionSet(session);
    expect(summarizeRepetitionWorkout(session.completed.values())).toMatchObject({ count: 0, target: 5, sets: 2 });

    discardRepetitionAttempt(session);
    expect(tick(9500)).toBe('unchanged');
  });

  it('gives a smaller full repetition lower quality, and withholds quality if a required joint is hidden', () => {
    const template = getTemplate();
    const full = countCycle(template, 100)[0]!;
    const shallow = countCycle(template, 100, .55);
    expect(shallow).toHaveLength(1);
    expect(shallow[0]!.score).toBeLessThan(full.score! - 10);
    expect(countCycle(template, 100, 1, false, false)).toEqual([{ score: null }]);
  });

  it('preserves a short but observed turnaround at five frames per second', () => {
    const template = getTemplate();
    const counter = createRepetitionCounter();
    const trace = [0, .18, .58, .98, .36, 0, 0];
    const results = trace.flatMap((value, i) => observeRepetition(counter, template, angles(value), i * 200, 'same') ?? []);
    expect(results).toHaveLength(1);
    expect(results[0]!.score).toBeGreaterThan(80);
  });

  it('counts a cycle with two observed movement poses and a return at low frame rates', () => {
    const template = getTemplate();
    const countSparseCycle = (trace: number[]) => {
      const counter = createRepetitionCounter();
      return trace.flatMap((value, i) => observeRepetition(counter, template, angles(value), i * 300, 'same') ?? []);
    };

    expect(countSparseCycle([0, .56, .96, 0])).toEqual([{ score: null }]);
    expect(countSparseCycle([0, .96, 0])).toEqual([]);
  });

  it('does not count chatter, a half cycle, or a return after the driver joint disappears', () => {
    const template = getTemplate();
    const counter = createRepetitionCounter();
    const hidden = Object.fromEntries(ASSESSMENT_ANGLES.map(key => [key, null])) as AssessedAngles;
    const trace = [...Array(10).fill(0.03), .3, .7, 1, null, null, null, null, null, null, .65, .3, .06, 0];
    const results = trace.flatMap((value, i) => observeRepetition(counter, template, value === null ? hidden : angles(value), i * 100, 'same') ?? []);
    expect(results).toEqual([]);
  });

  it('falls back to the timed matcher for still or multi-cycle templates', () => {
    expect(prepareRepetitionTemplates(reference(SAMPLE.map(() => .1))).size).toBe(0);
    expect(prepareRepetitionTemplates(reference([0, .15, .55, 1, 1, .5, .15, 0, .15, .55, 1, 1, .5, .15, 0, 0])).size).toBe(0);
  });

  it('keeps earlier work outside a selected repeat even when preparation begins inside that work', () => {
    const session = createRepetitionWorkout();
    const template = getTemplate();
    const first = { segment, template, target: 2 };
    const next = {
      segment: { ...segment, startMs: 6000, endMs: 10000, repetitions: { targetCount: 2, sampleStartMs: 6500, sampleEndMs: 8000 } },
      template,
      target: 2,
    };
    prepareRepetitionRetry(session, { seekToMs: 1700, segmentStartMs: next.segment.startMs });
    discardRepetitionAttempt(session, 1700);
    discardRepetitionAttempt(session, 1710);
    finishRepetitionSeek(session);

    expect(isRepetitionPreroll(session, 5500)).toBe(true);
    startRepetitionSet(session, first);
    expect(session.current).toBeNull();
    expect(advanceRepetitionPlayback(session, 6000, 10000, 1, false)).toBe('unchanged');
    expect(isRepetitionPreroll(session, 6000)).toBe(false);
    startRepetitionSet(session, next);
    expect(session.current?.plan.segment.startMs).toBe(6000);

    // A later manual rewind to the same point should assess the exercise there.
    discardRepetitionAttempt(session, 1700);
    expect(isRepetitionPreroll(session, 1700)).toBe(false);
    startRepetitionSet(session, first);
    expect(session.current?.plan.segment.startMs).toBe(1000);
  });

  it('keeps the previous result if a repeated set is abandoned before it finishes', () => {
    const session = createRepetitionWorkout();
    const plan = { segment, template: getTemplate(), target: 2 };
    startRepetitionSet(session, plan);
    SAMPLE.forEach((value, i) => recordRepetitionFrame(session, angles(value), i * 100, 'same', true));
    finishRepetitionSet(session);
    discardRepetitionAttempt(session);
    startRepetitionSet(session, plan);
    expect(session.current?.result.count).toBe(0);
    discardRepetitionAttempt(session);
    expect(summarizeRepetitionWorkout(session.completed.values())).toMatchObject({ target: 2, count: 1, sets: 1 });
  });

  it('can finish on the camera while the player is paused before the native end', () => {
    const session = createRepetitionWorkout();
    startRepetitionSet(session, { segment, template: getTemplate(), target: 2 });
    const feed = (offset: number) => SAMPLE.forEach((value, i) => recordRepetitionFrame(session, angles(value), offset + i * 100, 'same', true));
    feed(0);
    expect(advanceRepetitionPlayback(session, 5700, 6000, 1, false)).toBe('unchanged');
    expect(advanceRepetitionPlayback(session, 5850, 6000, 1, false)).toBe('waiting');
    expect(session.current?.result.count).toBe(1);
    feed(1600);
    expect(session.current?.result.count).toBe(2);

    finishRepetitionSet(session);
    startRepetitionSet(session, { segment, template: getTemplate(), target: 2 });
    expect(session.current).toBeNull();
    expect(summarizeRepetitionWorkout(session.completed.values())).toMatchObject({ target: 2, count: 2, scored: 2, sets: 1 });

    discardRepetitionAttempt(session);
    startRepetitionSet(session, { segment, template: getTemplate(), target: 2 });
    feed(4000);
    finishRepetitionSet(session);
    expect(summarizeRepetitionWorkout(session.completed.values())).toMatchObject({ target: 2, count: 1, sets: 1 });
  });
});

describe('repetition annotation', () => {
  it('keeps adjacent annotated sets distinct and rejects invalid quantities and bounds', () => {
    const next = {
      ...segment, startMs: 6000, endMs: 10000,
      repetitions: { targetCount: 2, sampleStartMs: 6400, sampleEndMs: 8200 },
    };
    expect(parseSegments([segment, next], 10000)).toEqual([segment, next]);
    expect(parseSegments([{ ...segment, repetitions: { ...segment.repetitions, targetCount: 2.5 } }], 10000)).toBeNull();
    expect(parseSegments([{ ...segment, repetitions: { ...segment.repetitions, sampleEndMs: 6300 } }], 10000)).toBeNull();
    expect(editSegmentRange([segment], 0, 1700, 6100, 10000)).toHaveProperty('error');
    expect(moveSegmentBoundary([segment], 0, 'end', 2000, 10000)[0]!.endMs).toBe(2500);
  });

  it('retains the manually configured range on reanalysis of the same recording only', () => {
    const auto = [{ startMs: 0, endMs: 11000 }];
    const source = repetitionSourceFingerprint('/video/squat.mp4');
    const saved = bindRepetitionSource([segment], source);
    expect(keepRepetitionSegments(auto, saved, 11000, source)).toEqual([...saved, { startMs: 6000, endMs: 11000 }]);
    expect(keepRepetitionSegments(auto, saved, 11000, repetitionSourceFingerprint('/video/replacement.mp4'))).toEqual(auto);
  });

  it('recovers the rest of a historical reference when only its last sample exceeded the true duration', () => {
    const durationMs = 99980;
    const final = {
      startMs: 98000, endMs: 100000,
      repetitions: { targetCount: 3, sampleStartMs: 98300, sampleEndMs: 100000 },
    };
    const doc = { v: 1, model: 'pose_landmarker_heavy' as const, fps: 10, durationMs, width: 640, height: 360, frames: [[0], [99900]] };
    expect(parseSegments([segment, final], durationMs)).toBeNull();
    expect(prepareAssessmentReference(doc, [segment, final]).segments).toEqual([
      segment, { startMs: 98000, endMs: durationMs },
    ]);
    expect(keepRepetitionSegments([{ startMs: 0, endMs: durationMs }], [segment, final], durationMs))
      .toContainEqual(segment);
  });
});
