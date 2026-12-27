'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, CameraOff, Pause, Play, RotateCcw, Square, Volume2, VolumeX } from 'lucide-react';
import { AdminButton, AdminCard, SectionTitle, inputStyle } from '@/components/admin/ui';
import { frameIndexAt } from '@/lib/pose/reference';
import { effectiveVideoTrackingEnabled } from '@/lib/pose/coaching-settings';
import { clampReferenceSeek, MUTED_RESUME_MESSAGE, playRecoveredVideo } from '@/lib/pose/reference-playback';
import { createTrainingGuardState, evaluateTrainingGuard } from '@/lib/pose/training-guard';
import { createRepeatOfferState, advanceRepeatOffer, resetRepeatOffers, type RepeatOffer } from '@/lib/pose/repeat-offer';
import {
  accumulateAssessmentSample, assessmentAngles, assessmentSampleDuration, createAssessmentAccumulator,
  prepareAssessmentReference, summarizeAssessment, assessmentSettingsAt, assessmentSummaryReliability,
} from '@/lib/pose/assessment';
import { createTemporalState, evaluateTemporalAssessment, createTempoAccumulator, accumulateTempo, summarizeTempo } from '@/lib/pose/temporal-assessment';
import { createFeedbackState, updateLiveFeedback, highlightPoints, type LiveFeedback } from '@/lib/pose/live-feedback';
import styles from './LiveAssessment.module.css';
import { ASSESSMENT_PROFILES, assessmentPreset, visibleAssessmentPoints } from '@/lib/pose/assessment-settings';
import { advanceReadiness, checkAssessmentReadiness, checkFullBodyReadiness, initialReadiness, READINESS_MAX_GAP_MS } from '@/lib/pose/readiness';
import { containRect, drawSkeleton } from './draw';
import { loadAssessmentReference } from './reference-client';
import { usePoseCamera } from './usePoseCamera';
import { useTrainingRecovery } from './useTrainingRecovery';
import { useAssessmentAudio } from './useAssessmentAudio';
import { useRepetitionWorkout } from './useRepetitionWorkout';
import RepetitionProgress from './RepetitionProgress';

type LoadedReference = Awaited<ReturnType<typeof loadAssessmentReference>>;
type Assessment = ReturnType<typeof evaluateTemporalAssessment>['result'];
type Phase = 'ready' | 'preparing' | 'running' | 'paused' | 'finished';
type VideoStartStatus = 'waiting' | 'starting' | 'tap';
interface Preparation {
  fullBody: boolean;
  briefing: boolean;
  playTimeout: number | null;
  manualOnly: boolean;
  openedCamera: boolean;
  returnPhase: 'ready' | 'paused';
}
const VIDEO_START_TIMEOUT_MS = 8000;
const START_VIDEO_PROMPT = 'Оставайтесь в кадре и нажмите «Начать видео».';
const emptySummary = () => summarizeAssessment(createAssessmentAccumulator());
const percent = (value: number | null) => value === null ? '—' : `${Math.round(value)}%`;
const time = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

function clearPlayTimeout(preparation: Preparation | null) {
  if (preparation?.playTimeout == null) return;
  window.clearTimeout(preparation.playTimeout);
  preparation.playTimeout = null;
}

export default function LiveAssessment({ videoId }: { videoId: string }) {
  const audio = useAssessmentAudio();
  const { recovering, recoveryReason, recoveryCountdown, cancelRecovery, resetRecoveryCountdown, waitForRecovery, recovered } = useTrainingRecovery();
  const [loaded, setLoaded] = useState<LoadedReference | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [phase, setPhase] = useState<Phase>('ready');
  const [live, setLive] = useState<Assessment | null>(null);
  const [summary, setSummary] = useState(emptySummary);
  const [message, setMessage] = useState<string | null>(null);
  const [sideMode, setSideMode] = useState<'same' | 'opposite'>('opposite');
  const [delayMs, setDelayMs] = useState(500);
  const [automaticTiming, setAutomaticTiming] = useState(true);
  const [focusMode, setFocusMode] = useState(false);
  const [feedback, setFeedback] = useState<LiveFeedback | null>(null);
  const [tempo, setTempo] = useState<number | null>(null);
  const [tempoSummary, setTempoSummary] = useState<number | null>(null);
  const [adjustmentMs, setAdjustmentMs] = useState(0);
  const temporalRef = useRef(createTemporalState());
  const tempoAccumulatorRef = useRef(createTempoAccumulator());
  const feedbackStateRef = useRef(createFeedbackState());
  const feedbackRef = useRef<LiveFeedback | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [autoResumeMuted, setAutoResumeMuted] = useState(false);
  const [videoStart, setVideoStart] = useState<VideoStartStatus>('waiting');
  const [positionMs, setPositionMs] = useState(0);
  const [readiness, setReadiness] = useState(initialReadiness);
  const [repeatOffer, setRepeatOffer] = useState<RepeatOffer | null>(null);
  const repeatStateRef = useRef(createRepeatOfferState());
  const completedRepetitionSet = useRef<number | null>(null);
  const guardRef = useRef(createTrainingGuardState());
  const naturalEndRef = useRef(false);
  const trackedBeforeRef = useRef(false);
  const readinessRef = useRef(initialReadiness());
  const rootRef = useRef<HTMLDivElement>(null);
  const trainerRef = useRef<HTMLVideoElement>(null);
  const trainerCanvasRef = useRef<HTMLCanvasElement>(null);
  const phaseRef = useRef<Phase>('ready');
  const playbackIdRef = useRef(0);
  const captureRevisionRef = useRef(0);
  const preparationRef = useRef<Preparation | null>(null);
  const bufferingRef = useRef(false);
  const clockRef = useRef<{ mediaMs: number; capturedAtMs: number } | null>(null);
  const accumulatorRef = useRef(createAssessmentAccumulator());
  const prepared = useMemo(() => loaded?.doc ? prepareAssessmentReference(loaded.doc, loaded.detail.reference?.segments ?? []) : null, [loaded]);
  const videoTrackingEnabled = loaded ? effectiveVideoTrackingEnabled(loaded.detail.video.poseTrackingEnabled, loaded.detail.video.tags) : true;
  const segments = loaded?.detail.reference?.segments ?? [];
  const trackedSegmentAt = (ms: number) => videoTrackingEnabled ? segments.find((segment) => ms >= segment.startMs && ms < segment.endMs && segment.assessment?.enabled !== false) : undefined;
  const hasTrackedSegments = videoTrackingEnabled && segments.some((segment) => segment.assessment?.enabled !== false);
  // Keep the camera preview through the unmarked opening of a tracked lesson.
  const introEndMs = hasTrackedSegments
    ? segments.find(segment => segment.assessment?.enabled !== false)?.startMs ?? 0
    : 0;
  const playingIntro = phase === 'running' && positionMs < introEndMs;
  const currentSegment = trackedSegmentAt(positionMs);
  const {
    view: repetitionView, planAt, sample: sampleRepetitions, isWaiting: waitingForRepetitions, continueEarly,
    prepareRepeat, isRepeatPreroll, interrupt: interruptRepetitions, seek: seekRepetitions, reset: resetRepetitions, finish: finishRepetitions,
  } = useRepetitionWorkout({
    reference: prepared, enabled: hasTrackedSegments, side: sideMode, videoRef: trainerRef,
    onRepetitionSetFinished: startMs => { completedRepetitionSet.current = startMs; setMessage(null); changePhase('running'); },
    onDeferredEnd: () => finish(true),
    onResumeMuted: () => setAutoResumeMuted(true),
    onResumeBlocked: () => { changePhase('paused'); setMessage('Нажмите «Продолжить», чтобы запустить видео.'); },
  });
  const readinessSettings = (ms: number) => {
    const preparationMs = Math.max(ms, repetitionView.repeatStartMs ?? 0);
    const segment = segments.find((segment) => segment.endMs > preparationMs && segment.assessment?.enabled !== false)
      ?? segments.find((segment) => segment.assessment?.enabled !== false);
    return segment?.assessment ?? assessmentPreset();
  };
  const repetitionPlan = planAt(currentSegment?.startMs);
  const preparingRepeat = phase !== 'finished' && repetitionView.repeatStartMs !== null && positionMs < repetitionView.repeatStartMs;
  const trackingActive = hasTrackedSegments && (phase === 'preparing' || playingIntro || repetitionView.waiting || (phase !== 'finished' && !!currentSegment));
  const clearReadiness = useCallback(() => { const next = initialReadiness(); readinessRef.current = next; setReadiness(next); }, []);

  const changePhase = useCallback((next: Phase) => { phaseRef.current = next; setPhase(next); }, []);
  const markBuffering = useCallback((next: boolean) => { bufferingRef.current = next; setBuffering(next); }, []);
  const clearTracking = useCallback(() => {
    guardRef.current = createTrainingGuardState();
    temporalRef.current = createTemporalState(); feedbackStateRef.current = createFeedbackState();
    feedbackRef.current = null; setFeedback(null); setTempo(null); setAdjustmentMs(0); clockRef.current = null;
  }, []);
  const pause = useCallback((preserveRepeat = false) => {
    cancelRecovery();
    if (!waitingForRepetitions()) interruptRepetitions();
    if (!preserveRepeat) { resetRepeatOffers(repeatStateRef.current); setRepeatOffer(null); naturalEndRef.current = false; }
    playbackIdRef.current++; captureRevisionRef.current++;
    const preparation = preparationRef.current;
    preparationRef.current = null;
    clearPlayTimeout(preparation);
    setVideoStart('waiting');
    setPlaying(false);
    trainerRef.current?.pause();
    clockRef.current = null;
    setLive(null);
    clearTracking();
    if (phaseRef.current === 'running') changePhase('paused');
    else if (phaseRef.current === 'preparing') changePhase(preparation?.returnPhase ?? 'ready');
  }, [cancelRecovery, changePhase, clearTracking, interruptRepetitions, waitingForRepetitions]);
  const resetScore = useCallback(() => {
    completedRepetitionSet.current = null;
    resetRepeatOffers(repeatStateRef.current); setRepeatOffer(null); naturalEndRef.current = false;
    accumulatorRef.current = createAssessmentAccumulator();
    tempoAccumulatorRef.current = createTempoAccumulator(); setTempoSummary(null); clearTracking();
    setSummary(emptySummary());
    setLive(null);
  }, [clearTracking]);

  const { videoRef: cameraVideoRef, canvasRef: cameraCanvasRef, status: cameraStatus, error: cameraError, start: startCamera, stop: stopCamera, execution } = usePoseCamera({
    facingMode: 'user',
    requireFacingMode: true,
    trackingEnabled: trackingActive,
    visiblePoints: () => {
      const ms = (trainerRef.current?.currentTime ?? 0) * 1000;
      if (preparationRef.current?.fullBody || (phaseRef.current === 'running' && ms < introEndMs)) return undefined;
      return visibleAssessmentPoints(readinessSettings(ms), sideMode);
    },
    captureContext: () => ({ mediaMs: (trainerRef.current?.currentTime ?? 0) * 1000, rate: trainerRef.current?.playbackRate ?? 1,
      epoch: captureRevisionRef.current, running: phaseRef.current === 'running' && !bufferingRef.current }),
    highlights: () => highlightPoints(feedbackRef.current?.cameraJoints ?? []),
    onFrame: (frame, capturedAtMs, capture) => {
      const video = trainerRef.current;
      if (!capture || capture.epoch !== captureRevisionRef.current || document.hidden) return;
      const preparation = preparationRef.current;
      if (phaseRef.current === 'preparing' && preparation) {
        if (preparation.briefing || !prepared || !video) return;
        const settings = readinessSettings(video.currentTime * 1000);
        const check = preparation.fullBody ? checkFullBodyReadiness(frame) : checkAssessmentReadiness(frame, settings, sideMode);
        const signature = preparation.fullBody ? 'full-body' : JSON.stringify({ settings, sideMode });
        const next = advanceReadiness(readinessRef.current, check, capturedAtMs, signature);
        readinessRef.current = next;
        setReadiness(next);
        if (!preparation.manualOnly && (preparation.fullBody
          ? audio.canStart(next.ready, video.currentTime * 1000 < introEndMs)
          : next.ready)) void playPrepared(video, preparation);
        return;
      }
      if (!prepared || !video || video.seeking) return;
      if (waitingForRepetitions()) {
        sampleRepetitions(undefined, assessmentAngles(frame), capturedAtMs);
        return;
      }
      if (video.ended) return;
      // The playback clock is sampled when the camera image is captured,
      // before asynchronous Worker processing or a seek/pause can change it.
      const mediaMs = capture.mediaMs;
      if (isRepeatPreroll(mediaMs)) return;
      const segment = trackedSegmentAt(mediaMs);
      if (!segment) return;
      const settings = segment.assessment ?? assessmentPreset();
      if (phaseRef.current === 'paused' && video.paused) {
        if (recovered(frame, capturedAtMs, settings, sideMode)) {
          const playbackId = ++playbackIdRef.current;
          markBuffering(false);
          changePhase('running');
          setMessage(null);
          const isCurrent = () => playbackIdRef.current === playbackId && trainerRef.current === video;
          void playRecoveredVideo(video, () => isCurrent() && !document.hidden && !video.seeking)
            .then(result => { if (isCurrent() && result === 'muted' && video.muted) setAutoResumeMuted(true); })
            .catch(() => {
              if (!isCurrent()) return;
              pause();
              setMessage('Нажмите «Продолжить», чтобы запустить видео.');
            });
        }
        return;
      }
      if (phaseRef.current !== 'running' || !capture.running || bufferingRef.current || video.paused || video.readyState < 3) return;
      const plan = planAt(segment.startMs);
      const angles = plan ? assessmentAngles(frame) : undefined;
      const referenceFrame = plan ? undefined : loaded!.doc!.frames[frameIndexAt(loaded!.doc!.frames, mediaMs)];
      const guard = evaluateTrainingGuard(guardRef.current, {
        cameraFrame: frame, cameraAngles: angles, referenceFrame, settings, timestampMs: capturedAtMs,
        mediaMs, playbackRate: capture.rate, sideMode, enabled: true, signature: String(segment.startMs),
        stationaryPolicy: plan ? (repetitionView.active?.startMs === segment.startMs && repetitionView.active.count >= plan.target ? 'off' : 'athlete') : undefined,
      });
      if (guard.reason) {
        pause(); clearReadiness();
        waitForRecovery(guard.reason, frame);
        setMessage(guard.reason === 'missing' ? 'Вернитесь в кадр. Видео продолжится само.'
          : 'Пауза на передышку. Видео продолжится, когда вы снова начнёте двигаться.');
        return;
      }
      if (angles) {
        feedbackRef.current = null;
        sampleRepetitions(segment.startMs, angles, capturedAtMs);
        return;
      }
      const previousProfile = temporalRef.current.signature;
      const aligned = evaluateTemporalAssessment(temporalRef.current, prepared, frame, mediaMs, capturedAtMs, delayMs, sideMode, automaticTiming, capture.rate);
      if (temporalRef.current.signature !== previousProfile) feedbackStateRef.current = createFeedbackState();
      const result = aligned.result;
      const current = { mediaMs, capturedAtMs };
      const elapsed = assessmentSampleDuration(clockRef.current, current, capture.rate);
      clockRef.current = current;
      if (elapsed > 0) {
        accumulateAssessmentSample(accumulatorRef.current, result, elapsed);
        accumulateTempo(tempoAccumulatorRef.current, aligned.tempoScore, elapsed);
      }
      const rules = assessmentSettingsAt(prepared, mediaMs - aligned.delayMs);
      const presentation = updateLiveFeedback(feedbackStateRef.current, result, capturedAtMs, rules.toleranceDeg);
      feedbackRef.current = presentation; setFeedback(presentation);
      setTempo(aligned.tempoScore); setTempoSummary(summarizeTempo(tempoAccumulatorRef.current)); setAdjustmentMs(aligned.adjustmentMs);
      setLive(result);
      setSummary(summarizeAssessment(accumulatorRef.current));
    },
    onUnavailable: (reason) => {
      interruptRepetitions(true);
      if (reason === 'stale' || reason === 'restarting') {
        if (recovering && phaseRef.current === 'paused') { resetRecoveryCountdown(); return; }
        if (phaseRef.current === 'preparing') {
          captureRevisionRef.current++;
          const next = { ...initialReadiness(), message: 'Жду свежий кадр с камеры.' };
          readinessRef.current = next;
          setReadiness(next);
          return;
        }
        // Dropped camera frames cannot establish that the athlete left the frame.
        if (phaseRef.current === 'running') {
          captureRevisionRef.current++;
          clearTracking();
          setLive(null);
          return;
        }
      }
      if (phaseRef.current === 'finished') { pause(); stopCamera(); clearReadiness(); return; }
      const wasTraining = phaseRef.current === 'running' || phaseRef.current === 'paused' || phaseRef.current === 'preparing';
      cancelPreparation();
      setMessage(wasTraining ? 'Запуск прерван. Проверьте камеру и снова нажмите кнопку подготовки или продолжения.' : 'Проверка готовности прервана. Включите камеру снова.');
    },
  });

  const cancelPreparation = useCallback(() => {
    const openedCamera = preparationRef.current?.openedCamera;
    pause();
    clearReadiness();
    setMessage(null);
    if (openedCamera) stopCamera();
  }, [pause, clearReadiness, stopCamera]);

  function hasFreshReadiness() {
    const gate = readinessRef.current;
    return gate.ready && gate.lastFrameMs !== null && performance.now() - gate.lastFrameMs <= READINESS_MAX_GAP_MS && !document.hidden;
  }

  function handleVideoError() {
    cancelPreparation();
    setMessage('Не удалось загрузить видео. Откройте тест заново, чтобы обновить ссылку.');
  }

  async function playPrepared(video: HTMLVideoElement, preparation: Preparation) {
    if (preparation.playTimeout !== null || preparationRef.current !== preparation || !hasFreshReadiness()) return;
    const timeout = window.setTimeout(() => requestTap('Видео загружается дольше обычного.'), VIDEO_START_TIMEOUT_MS);
    const isCurrent = () => preparationRef.current === preparation && preparation.playTimeout === timeout;

    function requestTap(reason: string) {
      if (!isCurrent()) return;
      clearPlayTimeout(preparation);
      preparation.manualOnly = true;
      video.pause();
      setVideoStart('tap');
      setMessage(reason);
    }

    preparation.playTimeout = timeout;
    setVideoStart('starting');
    setMessage(null);
    try {
      await video.play();
    } catch (error) {
      if (!isCurrent()) return;
      if (video.error) {
        handleVideoError();
      } else {
        const blocked = error instanceof Error && error.name === 'NotAllowedError';
        requestTap(blocked && !preparation.manualOnly ? 'Браузер запросил ручной запуск.' : 'Видео не запустилось.');
      }
      return;
    }
    if (!isCurrent()) return;
    if (video.paused) {
      requestTap('Воспроизведение прервалось.');
      return;
    }
    clearPlayTimeout(preparation);
    if (!hasFreshReadiness()) {
      video.pause();
      setVideoStart(preparation.manualOnly ? 'tap' : 'waiting');
      clearReadiness();
      return;
    }
    preparationRef.current = null;
    captureRevisionRef.current++;
    clockRef.current = null;
    setVideoStart('waiting');
    changePhase('running');
    setPlaying(true);
  }

  const observeAudio = audio.observe;
  const needsPlayTap = videoStart === 'tap';
  useEffect(() => {
    if (!hasTrackedSegments) return;
    const video = trainerRef.current;
    const preparation = preparationRef.current;
    const canCount = phase === 'preparing' && cameraStatus === 'ready' && videoStart !== 'starting' && !preparation?.briefing;
    observeAudio({ phase, playing: playing && !!video && !video.paused && !video.seeking && video.readyState >= 3,
      playingIntro, recoveryReason,
      countdown: phase === 'paused' ? recoveryCountdown
        : canCount && !needsPlayTap && readiness.sinceMs !== null && !readiness.ready ? readiness.secondsLeft : null,
      preparingFullBody: preparation?.fullBody,
      readinessMessage: canCount ? (needsPlayTap && readiness.ready ? START_VIDEO_PROMPT : readiness.message) : null, buffering,
      interrupted: !!cameraError || !!message?.startsWith('Запуск прерван.'),
      status: repetitionPlan ? undefined : live?.status, guidance: !repetitionPlan && feedback?.cameraJoints.length ? feedback.message : null });
  }, [observeAudio, hasTrackedSegments, phase, playing, playingIntro, videoStart, needsPlayTap, cameraStatus, readiness, buffering, live?.status, feedback, cameraError, message, recoveryReason, recoveryCountdown, repetitionPlan]);

  useEffect(() => {
    const hide = () => {
      if (!document.hidden || phaseRef.current !== 'preparing') return;
      cancelPreparation();
      setMessage('Запуск прерван. Вернитесь на страницу и снова нажмите кнопку подготовки.');
    };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [cancelPreparation]);

  useEffect(() => {
    const video = trainerRef.current;
    const playbackId = playbackIdRef;
    const preparation = preparationRef;
    return () => {
      playbackId.current++;
      clearPlayTimeout(preparation.current);
      preparation.current = null;
      video?.pause();
    };
  }, [loaded]);

  useEffect(() => {
    const controller = new AbortController();
    loadAssessmentReference(videoId, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setLoaded(data); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setLoadError(e instanceof Error ? e.message : 'Не удалось загрузить эталон'); });
    return () => { controller.abort(); };
  }, [videoId, retry]);

  useEffect(() => {
    if (!focusMode) return;
    const overflow = document.body.style.overflow;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';
    rootRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const exit = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFocusMode(false);
      if (event.key !== 'Tab') return;
      const items = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], video[controls]') ?? [])
        .filter(element => element.getClientRects().length > 0);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener('keydown', exit);
    return () => { document.body.style.overflow = overflow; document.removeEventListener('keydown', exit); previousFocus?.focus(); };
  }, [focusMode]);

  // The trainer overlay follows the media clock, including pauses and seeks.
  useEffect(() => {
    if (!loaded) return;
    let raf = 0;
    let previous = '';
    let lastPositionUpdate = -Infinity;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const video = trainerRef.current;
      const canvas = trainerCanvasRef.current;
      if (!video || !canvas) return;
      const ms = video.currentTime * 1000;
      if (performance.now() - lastPositionUpdate >= 100) {
        lastPositionUpdate = performance.now();
        setPositionMs(ms);
      }
      const segment = trackedSegmentAt(ms);
      const tracked = !!segment;
      if (!tracked && trackedBeforeRef.current) {
        captureRevisionRef.current++;
        clearTracking(); setLive(null); clearReadiness();
      }
      if (phaseRef.current === 'running' && tracked && !trackedBeforeRef.current) {
        captureRevisionRef.current++;
        clearTracking(); clearReadiness();
        if (cameraStatus === 'off') {
          setMessage('Начинается упражнение с биомеханикой. Оценка доступна с камерой.');
        }
      }
      trackedBeforeRef.current = tracked;
      if (!waitingForRepetitions() && !isRepeatPreroll(ms)) {
        const playing = phaseRef.current === 'running' && !video.paused && !video.seeking && !bufferingRef.current;
        const completedSetStartMs = playing ? completedRepetitionSet.current ?? undefined : undefined;
        if (completedSetStartMs !== undefined) completedRepetitionSet.current = null;
        const offer = advanceRepeatOffer(repeatStateRef.current, {
          segments, mediaMs: ms, nowMs: performance.now(), playing, completedSetStartMs,
          enabled: videoTrackingEnabled && !document.hidden, playbackRate: video.playbackRate, ended: naturalEndRef.current,
        });
        setRepeatOffer((previous) => previous?.segmentIndex === offer?.segmentIndex && previous?.shownAtMs === offer?.shownAtMs ? previous : offer);
      }
      if (naturalEndRef.current && phaseRef.current === 'finished' && !repeatStateRef.current.pending && cameraStatus !== 'off') stopCamera();
      const doc = loaded.doc;
      const index = doc ? frameIndexAt(doc.frames, ms) : -1;
      const dpr = window.devicePixelRatio || 1;
      const w = video.clientWidth, h = video.clientHeight;
      const joints = feedbackRef.current?.referenceJoints ?? [];
      const signature = `${index}:${w}:${h}:${dpr}:${joints.join()}:${tracked}:${JSON.stringify(segment?.assessment)}`;
      if (signature === previous) return;
      previous = signature;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const frame = doc?.frames[index];
        drawSkeleton(ctx, frame && Math.abs(frame[0] - ms) <= 150 ? frame : undefined,
          containRect(w, h, video.videoWidth || doc?.width || 640, video.videoHeight || doc?.height || 360), dpr, highlightPoints(joints), tracked ? visibleAssessmentPoints(segment.assessment ?? assessmentPreset()) : []);
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // Media callbacks use refs; re-arm the loop when readiness/camera availability changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, cameraStatus]);

  function finish(natural = false): void {
    if (natural && (waitingForRepetitions() || phaseRef.current === 'finished')) return;
    finishRepetitions();
    if (natural && trainerRef.current) {
      advanceRepeatOffer(repeatStateRef.current, {
        segments, mediaMs: trainerRef.current.currentTime * 1000, nowMs: performance.now(), playing: false,
        enabled: videoTrackingEnabled, ended: true, completedSetStartMs: completedRepetitionSet.current ?? undefined,
      });
    }
    completedRepetitionSet.current = null;
    pause(natural);
    naturalEndRef.current = natural;
    clockRef.current = null;
    changePhase('finished');
    setFocusMode(false);
    setLive(null);
    markBuffering(false);
    if (!natural || !repeatStateRef.current.pending) stopCamera();
    clearReadiness();
  }

  const start = async () => {
    if (continueEarly()) return;
    const video = trainerRef.current;
    if (!video || !loaded || document.hidden || phaseRef.current === 'running') return;
    if (phaseRef.current === 'preparing') {
      const preparation = preparationRef.current;
      if (preparation?.manualOnly) void playPrepared(video, preparation);
      return;
    }
    if (cameraStatus === 'loading') return;
    cancelRecovery();
    if (hasTrackedSegments) audio.unlock();
    const firstStart = phaseRef.current === 'ready' || phaseRef.current === 'finished' || video.ended;
    const returnPhase = phaseRef.current === 'paused' ? 'paused' : 'ready';
    setMessage(null);
    if (phaseRef.current === 'finished' || video.ended) {
      resetRepetitions();
      resetScore();
      setAutoResumeMuted(false);
      video.currentTime = 0;
    }
    naturalEndRef.current = false;
    if (!hasTrackedSegments || (!firstStart && !trackedSegmentAt(video.currentTime * 1000))) {
      clearReadiness(); clearTracking(); changePhase('running');
      const playbackId = ++playbackIdRef.current;
      try { await video.play(); } catch {
        if (playbackIdRef.current !== playbackId) return;
        pause(); setMessage('Не удалось запустить видео. Нажмите кнопку запуска ещё раз.');
      }
      return;
    }
    clearReadiness();
    clockRef.current = null;
    playbackIdRef.current++; captureRevisionRef.current++;
    const preparation: Preparation = {
      fullBody: firstStart, briefing: firstStart, playTimeout: null,
      manualOnly: false, openedCamera: cameraStatus === 'off', returnPhase,
    };
    preparationRef.current = preparation;
    changePhase('preparing');
    // Give the same video the tap and pause it immediately. The pause can
    // reject this play promise. Camera readiness does not depend on it.
    const wasMuted = video.muted;
    video.muted = true;
    void video.play().catch(() => {});
    video.pause();
    video.muted = wasMuted;

    if (preparation.fullBody) {
      observeAudio({
        phase: 'preparing', playing: false, countdown: null, preparingFullBody: true,
        readinessMessage: null, buffering: false, interrupted: false, guidance: null,
      }, () => {
        if (preparationRef.current !== preparation) return;
        preparation.briefing = false;
        captureRevisionRef.current++;
      });
    }
    if (preparation.openedCamera) void startCamera();
  };

  const seekTraining = (targetMs: number, repeatStartMs?: number) => {
    const video = trainerRef.current;
    if (!video || !loaded || video.readyState < 1) return;
    const destination = clampReferenceSeek(targetMs, loaded.doc?.durationMs ?? loaded.detail.video.duration * 1000, video.duration);
    if (repeatStartMs === undefined) seekRepetitions();
    else prepareRepeat({ seekToMs: destination, segmentStartMs: repeatStartMs });
    pause(); resetScore(); clearReadiness();
    changePhase('paused');
    video.currentTime = destination / 1000;
    setPositionMs(destination);
    setMessage(repeatStartMs !== undefined ? 'Повтор подхода: возвращаемся к подготовке. Оценка считается заново.' : 'Перемотка назад: оценка считается заново.');
    void start();
  };

  // Preloading is a browser hint. Let the user's tap start loading/playback,
  // even if the trainer has not emitted loadedmetadata yet.
  const settings = prepared ? readinessSettings(positionMs) : null;
  const canStart = !!loaded && cameraStatus !== 'loading'
    && phase !== 'running' && (phase !== 'preparing' || (needsPlayTap && readiness.ready));
  const reliability = assessmentSummaryReliability(summary);
  const overallScore = reliability.reliable ? summary.score : null;
  const optionsLocked = phase === 'running' || phase === 'paused' || phase === 'preparing';
  const preparationStatus = cameraStatus === 'loading' ? 'Включаю фронтальную камеру и загружаю распознавание…'
    : videoStart === 'starting' ? 'Запускаю видео тренера…'
    : readiness.ready && needsPlayTap ? 'Камера готова. Нажмите «Начать видео».'
    : readiness.sinceMs !== null && !readiness.ready && !needsPlayTap ? `Начинаем через ${readiness.secondsLeft}`
    : readiness.message;
  const statusText = phase === 'finished' ? 'Тест завершён'
    : phase === 'paused' ? 'Пауза'
    : buffering && phase === 'running' ? 'Видео загружается — оценка на паузе'
    : phase === 'running' && preparingRepeat ? 'Подготовьтесь к повтору подхода.'
    : playingIntro ? 'Вступление. Оценка начнётся на первом рабочем отрезке.'
    : phase === 'running' && !currentSegment ? 'Теория или отдых — биомеханика и оценка отключены'
    : phase === 'running' && repetitionPlan ? 'Выполняйте повторения в своём темпе.'
    : phase === 'running' ? feedback?.message || live?.message || 'Определяю положение тела…'
    : !hasTrackedSegments ? 'Просмотр без биомеханики: камера и оценка отключены'
    : cameraStatus === 'loading' ? 'Включаю камеру и загружаю распознавание…'
    : 'Нажмите «Подготовиться и начать», затем отойдите в кадр';

  if (loadError) return <AdminCard tone="danger" role="alert">
    <p style={{ margin: '0 0 12px' }}>{loadError}</p>
    <div className="flex flex-wrap gap-3">
      <AdminButton tone="secondary" onClick={() => { setLoadError(null); setLoaded(null); setRetry((n) => n + 1); }}>Попробовать снова</AdminButton>
      <Link href={`/admin/pose/${videoId}`} style={{ color: 'var(--color-brand)' }}>Открыть эталон</Link>
    </div>
  </AdminCard>;
  if (!loaded) return <p role="status" style={{ color: 'var(--color-muted)' }}>Загружаю видео и эталон…</p>;

  const displayedScore = phase === 'finished' ? overallScore : phase === 'running' ? feedback?.score ?? null : null;
  const displayedTempo = phase === 'finished' ? reliability.reliable ? tempoSummary : null : phase === 'running' ? tempo : null;
  return <div ref={rootRef} role={focusMode ? 'dialog' : undefined} aria-modal={focusMode || undefined} aria-label={focusMode ? 'Тренировка с оценкой' : undefined} className={`${styles.root} ${focusMode ? styles.focus : ''} ${!hasTrackedSegments ? styles.watchOnly : ''}`} data-testid="assessment-root" data-inference-execution={execution ?? 'none'} data-tracking-active={trackingActive}>
    <div className={styles.focusHeader}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{loaded.detail.video.title}</span>
      <AdminButton tone="secondary" onClick={() => setFocusMode(false)}>Выйти из режима</AdminButton>
    </div>
    <div className={styles.normalOnly}>
    <AdminCard>
      <SectionTitle>Выбранное занятие</SectionTitle>
      <div style={{ fontSize: 18, fontWeight: 700 }}>{loaded.detail.video.title}</div>
      <p style={{ color: 'var(--color-muted)', margin: '8px 0 0', fontSize: 13 }}>
        Повторяйте движения тренера. Оценка идёт только в рабочих отрезках; объяснения и паузы не учитываются.
        Камера обрабатывается на вашем устройстве, запись не отправляется на сервер.
      </p>
      {settings && hasTrackedSegments && <p style={{ color: 'var(--color-muted)', fontSize: 13 }}>Профиль оценки: {ASSESSMENT_PROFILES[settings.profile]} · допуск {settings.toleranceDeg}°. <Link href={`/admin/pose/${videoId}`} style={{ textDecoration: 'underline' }}>Настроить отрезки</Link></p>}
      {!hasTrackedSegments && <p role="status" style={{ color: 'var(--color-muted)', marginBottom: 0 }}>
        Это просмотр без биомеханики: камера, оценка и автоматическая пауза по движениям не требуются. <Link href={`/admin/pose/${videoId}`} style={{ textDecoration: 'underline' }}>Настройки видео и отрезков</Link>.
      </p>}
    </AdminCard>
    <div style={{ marginTop: 12 }}><AdminButton tone="secondary" onClick={() => setFocusMode(true)}>Режим тренировки</AdminButton></div>
    {hasTrackedSegments && <p style={{ fontSize: 13, color: 'var(--color-muted)', margin: '12px 0 0' }}>Нажмите «Подготовиться и начать», разрешите доступ к фронтальной камере и отойдите так, чтобы всё тело было в кадре. После трёх секунд устойчивой видимости видео запустится само. Во время отдыха можно подойти к экрану.</p>}
    {hasTrackedSegments && audio.enabled && phase !== 'preparing' && <div style={{ marginTop: 8 }}><AdminButton tone="secondary" icon={Volume2} onClick={audio.test}>Проверить звук</AdminButton></div>}
    </div>

    <div className={`grid grid-cols-1 ${hasTrackedSegments ? 'md:grid-cols-2' : ''} gap-4 ${styles.videoGrid}`}>
      <VideoPanel label={`Тренер · ${time(positionMs)} / ${time(loaded.doc?.durationMs ?? loaded.detail.video.duration * 1000)}`}>
        <video ref={trainerRef} src={loaded.detail.playbackUrl} controls={phase !== 'preparing'} playsInline preload="metadata"
          style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          onError={handleVideoError}
          onVolumeChange={(event) => { if (!event.currentTarget.muted) setAutoResumeMuted(false); }}
          onPlay={() => {
            // Native controls cannot skip the explicitly armed preparation or a held set.
            if (waitingForRepetitions()) { trainerRef.current?.pause(); return; }
            if (phaseRef.current !== 'running' && preparationRef.current?.playTimeout == null) trainerRef.current?.pause();
          }}
          onPause={(event) => {
            if (!event.currentTarget.paused) return;
            setPlaying(false);
            if (waitingForRepetitions()) {
              captureRevisionRef.current++;
              clearTracking(); setLive(null); changePhase('paused');
            } else if (phaseRef.current === 'running' && !event.currentTarget.ended) pause();
          }}
          onWaiting={() => {
            if (!waitingForRepetitions()) interruptRepetitions();
            captureRevisionRef.current++; setPlaying(false); markBuffering(true); clearTracking(); setLive(null);
          }}
          onPlaying={() => { markBuffering(false); if (phaseRef.current === 'running') setPlaying(true); }}
          onRateChange={() => { captureRevisionRef.current++; clearTracking(); }}
          onSeeking={event => {
            seekRepetitions(event.currentTarget.currentTime * 1000);
            cancelRecovery(); captureRevisionRef.current++; clearReadiness(); resetScore();
            setMessage('После перемотки оценка считается заново');
          }}
          onEnded={() => finish(true)}
        />
        <canvas ref={trainerCanvasRef} style={overlayStyle} />
      </VideoPanel>
      {hasTrackedSegments && <VideoPanel label="Фронтальная камера · зеркальное изображение">
        <video ref={cameraVideoRef} muted autoPlay playsInline
          style={{ width: '100%', height: '100%', objectFit: 'contain', transform: 'scaleX(-1)' }} />
        <canvas ref={cameraCanvasRef} style={{ ...overlayStyle, transform: 'scaleX(-1)' }} />
        {cameraStatus === 'ready' && phase === 'preparing' && <div role="status"
          style={{ position: 'absolute', top: 10, left: 10, right: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(0,0,0,0.7)', color: '#fff', textAlign: 'center', fontSize: 16, fontWeight: 700, pointerEvents: 'none' }}>
          {preparationStatus}
        </div>}
        {cameraStatus !== 'ready' && <div role={phase === 'preparing' ? 'status' : undefined} style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: 'var(--color-muted)', padding: 20, textAlign: 'center' }}>
          {cameraStatus === 'loading' ? preparationStatus : 'Камера выключена'}
        </div>}
      </VideoPanel>}
    </div>

    {!preparingRepeat && (repetitionPlan || repetitionView.waiting || !currentSegment || phase === 'finished') && (repetitionView.active || repetitionView.previous) && (
      <AdminCard><RepetitionProgress view={repetitionView} finished={phase === 'finished'} onContinue={continueEarly} /></AdminCard>
    )}
    <div className={styles.focusScore}>
      {hasTrackedSegments && !repetitionPlan && !repetitionView.waiting && (phase !== 'finished' || summary.activeMs > 0) && <div className="flex gap-6 items-center"><Metric label={phase === 'finished' ? 'Итог' : 'Сходство'} value={percent(displayedScore)} /><Metric label="Попадание в темп" value={percent(displayedTempo)} /></div>}
      {phase !== 'preparing' && !repetitionView.waiting && <p role="status" style={{ fontSize: 13, margin: '8px 0 0' }}>{statusText}</p>}
    </div>
    {audio.enabled && audio.notice && <p role="status" style={{ color: 'var(--color-muted)', fontSize: 12, margin: 0 }}>{audio.notice}</p>}
    {(cameraError || message || recoveryCountdown !== null) && <AdminCard tone={cameraError ? 'danger' : 'default'} role={cameraError ? 'alert' : 'status'}>
      {cameraError || (recoveryCountdown !== null ? `Продолжаем через ${recoveryCountdown}` : message)}
    </AdminCard>}
    {autoResumeMuted && phase === 'running' && <p role="status">{MUTED_RESUME_MESSAGE}</p>}
    <div className={`flex flex-wrap gap-3 ${styles.controls}`}>
      <AdminButton icon={phase === 'ready' && hasTrackedSegments ? Camera : Play} disabled={!canStart || repetitionView.waiting} onClick={() => void start()}>
        {phase === 'running' ? 'Тренировка идёт' : phase === 'preparing' ? needsPlayTap ? 'Начать видео' : 'Подготовка…' : phase === 'paused' ? 'Продолжить' : phase === 'finished' ? 'Новая тренировка' : !hasTrackedSegments ? 'Смотреть видео' : 'Подготовиться и начать'}
      </AdminButton>
      {phase === 'preparing' && <AdminButton tone="secondary" onClick={cancelPreparation}>Отменить подготовку</AdminButton>}
      {hasTrackedSegments && <AdminButton tone="secondary" icon={audio.enabled ? Volume2 : VolumeX} aria-label={audio.enabled ? 'Выключить звук' : 'Включить звук'} aria-pressed={audio.enabled} onClick={audio.toggle}>Звук: {audio.enabled ? 'вкл' : 'выкл'}</AdminButton>}
      {phase === 'running' && <AdminButton tone="secondary" icon={Pause} onClick={() => pause()}>Пауза</AdminButton>}
      {(phase === 'running' || phase === 'paused') && <AdminButton tone="secondary" icon={Square} onClick={() => finish()}>Завершить</AdminButton>}
      <AdminButton tone="secondary" icon={RotateCcw} disabled={phase === 'preparing' || positionMs <= 0} onClick={() => seekTraining((trainerRef.current?.currentTime ?? 0) * 1000 - 10000)}>Назад на 10 секунд</AdminButton>
      {repeatOffer && <div className={styles.repeatOffer} role="status" data-testid="repeat-offer">
        <span>Повторить подход?</span>
        <AdminButton onClick={() => seekTraining(repeatOffer.seekToMs, repeatOffer.segmentStartMs)}>Повторить подход</AdminButton>
        <AdminButton tone="secondary" onClick={() => { resetRepeatOffers(repeatStateRef.current); setRepeatOffer(null); }}>Не сейчас</AdminButton>
      </div>}
      {!focusMode && cameraStatus !== 'off' && <AdminButton tone="secondary" icon={CameraOff} onClick={() => { seekRepetitions(); pause(); stopCamera(); clearReadiness(); }}>Выключить камеру</AdminButton>}
      {!focusMode && phase !== 'running' && <AdminButton tone="secondary" icon={RotateCcw} onClick={() => {
        cancelPreparation(); resetRepetitions(); resetScore(); changePhase('ready'); setMessage(null); const v = trainerRef.current; if (v) v.currentTime = 0;
      }}>Сбросить тест</AdminButton>}
    </div>
    {!repetitionPlan && !repetitionView.waiting && (phase !== 'finished' || !repetitionView.summary.sets || summary.activeMs > 0) && <div className={styles.normalOnly}>
    <AdminCard tone={phase === 'running'  && live?.score !== null && live?.score !== undefined ? 'accent' : 'default'}>
      <div className="flex flex-wrap items-center gap-4 justify-between">
        <div>
          <SectionTitle>{phase === 'finished' ? 'Результат занятия' : 'Текущая оценка'}</SectionTitle>
          <div data-testid="live-score" style={{ fontSize: 48, fontWeight: 800, color: 'var(--color-brand)', lineHeight: 1 }}>
            {percent(displayedScore)}
          </div>
        </div>
        <div className="flex flex-wrap gap-6">
          <Metric label="Попадание в темп" value={percent(displayedTempo)} />
          <Metric label="Оценка занятия" value={percent(overallScore)} />
          <Metric label="Сходство видимых поз" value={percent(summary.similarityScore)} />
          <Metric label="Покрытие оценки" value={summary.activeMs ? `${Math.round(summary.coverageRatio * 100)}%` : '—'} />
          <Metric label="Рабочее время" value={time(summary.activeMs)} />
          <Metric label="Достоверность данных" value={phase === 'finished' ? reliability.reliable ? 'Достаточно' : 'Недостаточно'
            : phase === 'running' && currentSegment ? live?.status === 'scored' ? 'Достаточно' : live?.status === 'inactive' ? 'Отдых' : 'Недостаточно' : '—'} />
        </div>
      </div>
      {phase !== 'preparing' && <p role="status" style={{ fontSize: 14, fontWeight: 600, margin: '16px 0 0' }}>{statusText}</p>}
      {!!live?.feedback.length && phase === 'running' && <details style={{ marginTop: 12 }}><summary style={{ cursor: 'pointer', fontSize: 13 }}>Оценки по группам суставов</summary><div className="flex flex-wrap gap-3" style={{ marginTop: 8 }}>
        {live.feedback.map((item) => <span key={item.group} style={{ border: '1px solid var(--border-hairline)', borderRadius: 8, padding: '6px 10px', fontSize: 13 }}>
          {item.label}: {percent(item.score)}
        </span>)}
      </div></details>}
      {phase === 'finished' && summary.activeMs === 0 && <p style={{ color: 'var(--color-muted)', fontSize: 13 }}>Вы не дошли до рабочего отрезка с пригодным эталоном. Итоговой оценки пока нет.</p>}
      {(summary.activeMs > 0 || summary.referenceUnavailableMs > 0 || phase === 'finished') && <div style={{ fontSize: 13, marginTop: 12 }}>
        <p role="status" style={{ color: reliability.reliable ? 'var(--color-brand)' : 'var(--color-muted)' }}>{reliability.message}</p>
        <div className="flex flex-wrap gap-4">
          <Metric label="Человек не распознан" value={time(summary.cameraMissingMs)} />
          <Metric label="Не хватало видимости суставов" value={time(summary.cameraPartialMs)} />
          <Metric label="Непригодные кадры эталона" value={time(summary.referenceUnavailableMs)} />
        </div>
      </div>}
      <p style={{ color: 'var(--color-muted)', fontSize: 12, marginBottom: 0 }}>
        Экспериментальная оценка сходства поз по углам суставов. Итог учитывает видимость тела: пропущенные камерой движения снижают результат.
        Ракурс и освещение влияют на точность; это тест алгоритма, а не оценка тренера.
      </p>
    </AdminCard>
    </div>}

    {hasTrackedSegments && <div className={styles.normalOnly}><AdminCard>
      <SectionTitle>Как повторять движения</SectionTitle>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label style={{ fontSize: 13 }}>Стороны тела
          <select aria-label="Стороны тела" value={sideMode} disabled={optionsLocked} onChange={(e) => { setSideMode(e.target.value as 'same' | 'opposite'); resetScore(); clearReadiness(); }} style={{ ...inputStyle, marginTop: 6 }}>
            <option value="opposite">Зеркально, как перед тренером</option>
            <option value="same">Та же сторона тела, что у тренера</option>
          </select>
        </label>
        <label style={{ fontSize: 13 }}>Время на повтор движения: {(delayMs / 1000).toFixed(1)} с
          <input aria-label="Задержка повторения движения" type="range" min={0} max={1500} step={100} value={delayMs} disabled={optionsLocked}
            onChange={(e) => { setDelayMs(Number(e.target.value)); resetScore(); clearReadiness(); }} style={{ width: '100%', marginTop: 16, appearance: 'auto', WebkitAppearance: 'slider-horizontal', accentColor: 'var(--color-brand)' }} />
        </label>
      </div>
      <label style={{ display: 'flex', gap: 10, alignItems: 'center', minHeight: 44, fontSize: 13, marginTop: 12 }}>
        <input aria-label="Автоподстройка задержки" type="checkbox" checked={automaticTiming} disabled={optionsLocked} onChange={e => { setAutomaticTiming(e.target.checked); resetScore(); }} style={{ appearance: 'auto', WebkitAppearance: 'checkbox', width: 20, height: 20, accentColor: 'var(--color-brand)' }} />
        Подстраивать задержку в пределах ±0,3 с
      </label>
      <p style={{ color: 'var(--color-muted)', fontSize: 12 }}>Попадание в темп — синхронность с учётом заданного времени реакции, а не число повторений в минуту. При неподвижной позе или неоднозначном движении процент темпа не показывается. {phase === 'running' && tempo !== null && `Текущая подстройка: ${adjustmentMs > 0 ? '+' : ''}${(adjustmentMs / 1000).toFixed(2)} с.`}</p>
      <p style={{ color: 'var(--color-muted)', fontSize: 13, marginBottom: 0 }}>Поставьте камеру на уровне таза, отойдите так, чтобы были видны руки и стопы. По возможности повторите ракурс тренера.</p>
    </AdminCard></div>}
  </div>;
}

const overlayStyle = { position: 'absolute' as const, inset: 0, width: '100%', height: '100%', pointerEvents: 'none' as const };
function VideoPanel({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className={styles.videoPanel}><div style={{ color: 'var(--color-muted)', fontSize: 12, marginBottom: 8 }}>{label}</div>
    <div className={styles.videoBox} style={{ position: 'relative', aspectRatio: '4 / 3', background: '#000', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>{children}</div>
  </div>;
}
function Metric({ label, value }: { label: string; value: string }) {
  return <div className={styles.videoPanel}><div style={{ color: 'var(--color-muted)', fontSize: 12 }}>{label}</div><div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div></div>;
}
