'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AssessedAngles, AssessmentSideMode, PreparedAssessmentReference } from '@/lib/pose/assessment';
import { OPPOSITE } from '@/lib/pose/assessment-settings';
import type { RepeatDestination } from '@/lib/pose/repeat-offer';
import { prepareRepetitionTemplates } from '@/lib/pose/repetition-assessment';
import {
  advanceRepetitionPlayback, createRepetitionWorkout, discardRepetitionAttempt, finishRepetitionSet,
  finishRepetitionSeek, interruptRepetitionMotion, isRepetitionPreroll, prepareRepetitionRetry,
  recordRepetitionFrame, startRepetitionSet, summarizeRepetitionWorkout,
  type RepetitionPlan, type RepetitionSetResult, type RepetitionWorkout,
} from '@/lib/pose/repetition-workout';
import { playRecoveredVideo } from '@/lib/pose/reference-playback';

export interface RepetitionVideoControls {
  isWaiting: () => boolean;
  blocksCompletion: () => boolean;
  continueEarly: () => boolean;
  prepareRepeat: (destination: RepeatDestination) => void;
  isRepeatPreroll: (positionMs: number) => boolean;
}

interface Options {
  reference: PreparedAssessmentReference | null;
  enabled: boolean;
  side: AssessmentSideMode;
  videoRef: RefObject<HTMLVideoElement | null>;
  controlsRef?: RefObject<RepetitionVideoControls | null>;
  onHeldSetFinished: (startMs: number) => void;
  onDeferredEnd: () => void;
  onResumeMuted: () => void;
  onResumeBlocked: () => void;
}

function readWorkout(workout: RepetitionWorkout) {
  const { current, completed } = workout;
  return {
    active: current?.result ?? null,
    previous: current ? null : Array.from(completed.values()).at(-1) ?? null,
    waiting: current?.waiting ?? false,
    visible: current?.visible ?? null,
    repeatStartMs: workout.repeat?.segmentStartMs ?? null,
    summary: summarizeRepetitionWorkout(completed.values()),
  };
}

export type RepetitionWorkoutView = ReturnType<typeof readWorkout>;

export function useRepetitionWorkout(options: Options) {
  const { reference, enabled, side, videoRef, controlsRef } = options;
  const callbacks = useRef(options);
  useEffect(() => { callbacks.current = options; }, [options]);

  const plans = useMemo(() => {
    const templates = prepareRepetitionTemplates(reference);
    const result = new Map<number, RepetitionPlan>();
    for (const segment of reference?.segments ?? []) {
      const template = templates.get(segment.startMs);
      if (template && segment.repetitions) result.set(segment.startMs, { segment, template, target: segment.repetitions.targetCount });
    }
    return result;
  }, [reference]);
  const workout = useRef(createRepetitionWorkout());
  const revision = useRef(0);
  const [view, setView] = useState(() => readWorkout(createRepetitionWorkout()));
  const refresh = useCallback(() => setView(readWorkout(workout.current)), []);

  const reset = useCallback(() => {
    revision.current++;
    workout.current = createRepetitionWorkout();
    refresh();
  }, [refresh]);

  const seek = useCallback((positionMs?: number) => {
    revision.current++;
    discardRepetitionAttempt(workout.current, positionMs);
    refresh();
  }, [refresh]);

  const prepareRepeat = useCallback((destination: RepeatDestination) => {
    if (!enabled || !plans.size) {
      seek();
      return;
    }
    revision.current++;
    prepareRepetitionRetry(workout.current, destination);
    refresh();
  }, [enabled, plans.size, refresh, seek]);

  const isRepeatPreroll = useCallback((positionMs: number) => isRepetitionPreroll(workout.current, positionMs), []);

  const interrupt = useCallback((unavailable = false) => {
    if (interruptRepetitionMotion(workout.current, unavailable)) refresh();
  }, [refresh]);

  const finish = useCallback(() => {
    revision.current++;
    if (finishRepetitionSet(workout.current)) refresh();
    return summarizeRepetitionWorkout(workout.current.completed.values());
  }, [refresh]);

  const isWaiting = useCallback(() => workout.current.current?.waiting === true, []);
  const blocksCompletion = useCallback(() => {
    const attempt = workout.current.current;
    const video = videoRef.current;
    return !!attempt && !!video && (attempt.waiting
      || attempt.plan.segment.endMs >= video.duration * 1000 - 500);
  }, [videoRef]);

  const continueEarly = useCallback(() => {
    const video = videoRef.current;
    if (!video || !isWaiting() || video.seeking || document.hidden) return false;
    const result = finishRepetitionSet(workout.current)!;
    refresh();
    callbacks.current.onHeldSetFinished(result.startMs);
    if (video.ended || (Number.isFinite(video.duration) && video.currentTime >= video.duration)) {
      callbacks.current.onDeferredEnd();
    } else {
      const atRevision = ++revision.current;
      const isCurrent = () => revision.current === atRevision && videoRef.current === video && !video.seeking && !document.hidden;
      void playRecoveredVideo(video, isCurrent)
        .then(outcome => { if (outcome === 'muted' && video.muted && isCurrent()) callbacks.current.onResumeMuted(); })
        .catch(() => { if (isCurrent()) callbacks.current.onResumeBlocked(); });
    }
    return true;
  }, [isWaiting, refresh, videoRef]);

  useEffect(() => {
    if (!controlsRef || !enabled || !plans.size) return;
    const controls = { isWaiting, blocksCompletion, continueEarly, prepareRepeat, isRepeatPreroll };
    controlsRef.current = controls;
    return () => { if (controlsRef.current === controls) controlsRef.current = null; };
  }, [blocksCompletion, continueEarly, controlsRef, enabled, isRepeatPreroll, isWaiting, plans.size, prepareRepeat]);

  const observeMedia = useCallback((video: HTMLVideoElement, ended: boolean) => {
    if (document.hidden || video.seeking || (!ended && video.paused)) return;
    const result = advanceRepetitionPlayback(workout.current, video.currentTime * 1000, video.duration * 1000, video.playbackRate, ended);
    if (result === 'unchanged') return;
    refresh();
    if (result === 'waiting' && !ended) video.pause();
  }, [refresh]);

  useEffect(() => {
    if (!enabled || !plans.size) return;
    const video = videoRef.current;
    if (!video) return;
    const playbackRevision = revision;
    let animationFrame = 0;
    const tick = () => {
      observeMedia(video, false);
      if (!video.paused && !video.ended) animationFrame = requestAnimationFrame(tick);
    };
    const start = () => {
      cancelAnimationFrame(animationFrame);
      tick();
    };
    const onTime = () => observeMedia(video, false);
    const end = () => observeMedia(video, true);
    const seeked = () => finishRepetitionSeek(workout.current);
    video.addEventListener('playing', start);
    video.addEventListener('timeupdate', onTime, true);
    video.addEventListener('ended', end, true);
    video.addEventListener('seeked', seeked, true);
    if (!video.paused) start();
    return () => {
      cancelAnimationFrame(animationFrame);
      video.removeEventListener('playing', start);
      video.removeEventListener('timeupdate', onTime, true);
      video.removeEventListener('ended', end, true);
      video.removeEventListener('seeked', seeked, true);
      playbackRevision.current++;
    };
  }, [enabled, observeMedia, plans.size, videoRef]);

  const planAt = useCallback((segmentStartMs: number | undefined) =>
    segmentStartMs === undefined ? undefined : plans.get(segmentStartMs), [plans]);

  const sample = useCallback((segmentStartMs: number | undefined, angles: AssessedAngles, timeMs: number) => {
    const state = workout.current;
    if (!state.current?.waiting) {
      const plan = planAt(segmentStartMs);
      if (!plan) return;
      if (state.current && state.current.plan.segment.startMs !== plan.segment.startMs) return;
      if (!state.current) {
        startRepetitionSet(state, plan);
        if (!state.current) return;
        refresh();
      }
    }
    const attempt = state.current!;
    const joint = attempt.plan.template.key;
    const visible = angles[side === 'opposite' ? OPPOSITE[joint] : joint] !== null;
    if (recordRepetitionFrame(state, angles, timeMs, side, visible)) refresh();
    if (attempt.waiting && attempt.result.count >= attempt.result.target) continueEarly();
  }, [continueEarly, planAt, refresh, side]);

  return { view, planAt, sample, isWaiting, blocksCompletion, continueEarly, prepareRepeat, isRepeatPreroll, interrupt, seek, reset, finish };
}

export const repetitionScore = (result: RepetitionSetResult) =>
  result.scored ? Math.round(result.scoreTotal / result.scored) : null;
