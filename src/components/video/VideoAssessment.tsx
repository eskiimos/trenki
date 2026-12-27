'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Camera, CameraOff, Maximize, Minimize, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import { usePoseCamera } from '@/components/admin/pose/usePoseCamera';
import { useAssessmentAudio } from '@/components/admin/pose/useAssessmentAudio';
import { useTrainingRecovery } from '@/components/admin/pose/useTrainingRecovery';
import { useRepetitionWorkout, type RepetitionVideoControls } from '@/components/admin/pose/useRepetitionWorkout';
import RepetitionProgress from '@/components/admin/pose/RepetitionProgress';
import {
  accumulateAssessmentSample, assessmentAngles,
  assessmentSampleDuration,
  assessmentSettingsAt,
  assessmentSummaryReliability,
  createAssessmentAccumulator,
  summarizeAssessment,
  type AssessmentClock,
  type AssessmentStatus,
} from '@/lib/pose/assessment';
import { assessmentPreset, visibleAssessmentPoints } from '@/lib/pose/assessment-settings';
import { createFeedbackState, highlightPoints, updateLiveFeedback, type LiveFeedback } from '@/lib/pose/live-feedback';
import { advanceReadiness, checkFullBodyReadiness, initialReadiness } from '@/lib/pose/readiness';
import { frameIndexAt, hasPose } from '@/lib/pose/reference';
import { MUTED_RESUME_MESSAGE, playRecoveredVideo } from '@/lib/pose/reference-playback';
import { createTemporalState, evaluateTemporalAssessment } from '@/lib/pose/temporal-assessment';
import { createTrainingGuardState, evaluateTrainingGuard } from '@/lib/pose/training-guard';
import { loadVideoAssessment } from '@/lib/pose/video-assessment-client';
import type { VideoAssessment as AssessmentMetadata } from '@/lib/pose/video-assessment';

interface Props {
  videoId: string;
  assessment: AssessmentMetadata | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  position: number;
  fillPlayer: boolean;
  fullscreen: boolean;
  playing: boolean;
  children: ReactNode;
  onCameraChange: (active: boolean) => void;
  onToggleFullscreen: () => void;
  onTogglePlayback: () => void;
  repetitionControls: RefObject<RepetitionVideoControls | null>;
  onRepetitionSetFinished: (startMs: number) => void;
  onDeferredPlaybackEnd: () => void;
  assessmentEndRef: RefObject<(() => void) | null>;
}

type Phase = 'ready' | 'preparing' | 'running' | 'paused' | 'finished';
type Reference = Awaited<ReturnType<typeof loadVideoAssessment>>;
const SIDE = 'opposite';
const REACTION_DELAY_MS = 500;
const buttonStyle = 'inline-flex shrink-0 items-center justify-center gap-2 rounded-full font-bold focus-visible:outline-2 focus-visible:outline-brand';
const formatScore = (score: number | null) => score === null ? '—' : `${Math.round(score)}%`;

export default function VideoAssessment({ assessment, ...props }: Props) {
  if (!assessment) return props.children;
  return <AssessedVideo {...props} assessment={assessment} />;
}

function AssessedVideo({
  videoId, assessment, videoRef, position, fillPlayer, fullscreen, playing, children,
  onCameraChange, onToggleFullscreen, onTogglePlayback, repetitionControls, onRepetitionSetFinished, onDeferredPlaybackEnd, assessmentEndRef,
}: Omit<Props, 'assessment'> & { assessment: AssessmentMetadata }) {
  const [opened, setOpened] = useState(false);
  const [phase, setPhase] = useState<Phase>('ready');
  const phaseRef = useRef<Phase>('ready');
  const [readiness, setReadiness] = useState(initialReadiness);
  const readinessRef = useRef(readiness);
  const [manualStart, setManualStart] = useState(false);
  const [autoResumeMuted, setAutoResumeMuted] = useState(false);
  const [reference, setReference] = useState<Reference | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<AssessmentStatus>();
  const [feedback, setFeedback] = useState<LiveFeedback | null>(null);
  const [score, setScore] = useState<number | null>(null);
  const [tempo, setTempo] = useState<number | null>(null);
  const [buffering, setBuffering] = useState(false);
  const bufferingRef = useRef(false);
  const request = useRef<AbortController | null>(null);
  const briefing = useRef<AbortController | null>(null);
  const starting = useRef(false);
  const needsTap = useRef(false);
  const audio = useAssessmentAudio();
  const { recovering, recoveryReason, recoveryCountdown, cancelRecovery, resetRecoveryCountdown, waitForRecovery, recovered } = useTrainingRecovery();
  const temporalRef = useRef(createTemporalState());
  const smoothingRef = useRef(createFeedbackState());
  const guardRef = useRef(createTrainingGuardState());
  const clockRef = useRef<AssessmentClock | null>(null);
  const lastFeedbackRef = useRef<LiveFeedback | null>(null);
  const totalsRef = useRef(createAssessmentAccumulator());
  const captureEpochRef = useRef(0);
  const clearSamples = useCallback(() => {
    captureEpochRef.current++;
    clockRef.current = null;
    lastFeedbackRef.current = null;
    temporalRef.current = createTemporalState();
    smoothingRef.current = createFeedbackState();
    guardRef.current = createTrainingGuardState();
  }, []);
  const withReference = assessment.kind === 'reference';
  const {
    view: repetitionView, planAt, sample: sampleRepetitions, isWaiting: waitingForRepetitions,
    continueEarly, isRepeatPreroll, interrupt: interruptRepetitions, seek: seekRepetitions, reset: resetRepetitions, finish: finishRepetitions,
  } = useRepetitionWorkout({
    reference: reference?.prepared ?? null, enabled: opened, side: SIDE, videoRef, controlsRef: repetitionControls,
    onRepetitionSetFinished,
    onDeferredEnd: onDeferredPlaybackEnd,
    onResumeMuted: () => setAutoResumeMuted(true),
    onResumeBlocked: () => setMessage('Нажмите «Продолжить», чтобы запустить видео.'),
  });
  const atSegment = reference?.prepared.segments.find(segment =>
    segment.assessment?.enabled !== false && position * 1000 >= segment.startMs && position * 1000 < segment.endMs);
  const repetitionPlan = planAt(atSegment?.startMs);
  const preparingRepeat = phase !== 'finished' && repetitionView.repeatStartMs !== null && position * 1000 < repetitionView.repeatStartMs;
  const firstWork = reference?.prepared.segments.find(segment => segment.assessment?.enabled !== false);
  const inIntro = !!firstWork && position * 1000 < firstWork.startMs;

  const changePhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const resetFraming = useCallback(() => {
    readinessRef.current = initialReadiness();
    setReadiness(readinessRef.current);
    needsTap.current = false;
    setManualStart(false);
  }, []);

  const resetLive = useCallback(() => {
    clearSamples();
    setFeedback(null);
    setTempo(null);
    setStatus(undefined);
  }, [clearSamples]);

  function playPrepared() {
    const video = videoRef.current;
    const session = request.current;
    if (!video || video.seeking || !session || starting.current || document.hidden || phaseRef.current !== 'preparing') return;
    starting.current = true;
    void video.play().catch(() => {
      if (request.current !== session || phaseRef.current !== 'preparing') return;
      needsTap.current = true;
      setManualStart(true);
    }).finally(() => {
      if (request.current === session) starting.current = false;
    });
  }

  const {
    videoRef: previewVideoRef, canvasRef: previewCanvasRef, status: cameraStatus,
    error: cameraError, start: startCamera, stop: stopCamera,
  } = usePoseCamera({
    facingMode: 'user',
    trackingEnabled: opened && (!withReference || !reference || phase === 'preparing' || recovering || repetitionView.waiting || (phase === 'running' && (inIntro || !!atSegment))),
    captureContext: () => {
      const video = videoRef.current;
      return video && {
        epoch: captureEpochRef.current,
        mediaMs: video.currentTime * 1000,
        rate: video.playbackRate,
        playing: !video.paused && !video.seeking && !video.ended
          && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && !bufferingRef.current,
      };
    },
    visiblePoints: () => atSegment && phase === 'running'
      ? visibleAssessmentPoints(atSegment.assessment ?? assessmentPreset(), SIDE)
      : undefined,
    highlights: () => highlightPoints(lastFeedbackRef.current?.cameraJoints ?? []),
    onUnavailable: reason => {
      interruptRepetitions(true);
      resetRecoveryCountdown();
      resetFraming();
      resetLive();
      if (reason === 'camera') {
        cancelRecovery();
        if (phaseRef.current === 'preparing') {
          briefing.current = null;
          audio.silence();
          changePhase('ready');
        }
      }
    },
    onFrame: (frame, timestamp, capture) => {
      if (!capture || capture.epoch !== captureEpochRef.current || !request.current) return;
      if (!reference) {
        if (!withReference || error) setMessage(hasPose(frame) ? 'Движения распознаны' : 'Встаньте перед камерой');
        return;
      }
      if (phaseRef.current === 'preparing') {
        if (briefing.current) return;
        const next = advanceReadiness(readinessRef.current, checkFullBodyReadiness(frame), timestamp, 'full-body');
        const previous = readinessRef.current;
        readinessRef.current = next;
        if (previous.message !== next.message || previous.secondsLeft !== next.secondsLeft || previous.ready !== next.ready) {
          setReadiness(next);
        }
        if (!needsTap.current && audio.canStart(next.ready, inIntro)) playPrepared();
        return;
      }
      const video = videoRef.current;
      if (!video || video.seeking) return;
      if (waitingForRepetitions()) {
        sampleRepetitions(undefined, assessmentAngles(frame), timestamp);
        return;
      }
      if (video.ended) return;
      const { mediaMs, rate } = capture;
      if (isRepeatPreroll(mediaMs)) return;
      const segment = reference.prepared.segments.find(part =>
        part.assessment?.enabled !== false && mediaMs >= part.startMs && mediaMs < part.endMs);
      if (!segment) return;

      const settings = segment.assessment ?? assessmentPreset();
      if (phaseRef.current === 'paused' && video.paused) {
        if (recovered(frame, timestamp, settings, SIDE)) {
          const session = request.current;
          const isCurrent = () => request.current === session && videoRef.current === video;
          void playRecoveredVideo(video, () => isCurrent() && !document.hidden && !video.seeking && phaseRef.current === 'paused')
            .then(result => { if (isCurrent() && result === 'muted' && video.muted) setAutoResumeMuted(true); })
            .catch(() => {
              if (isCurrent() && phaseRef.current === 'paused') setMessage('Нажмите «Продолжить», чтобы запустить видео.');
            });
        }
        return;
      }
      if (phaseRef.current !== 'running' || !capture.playing || video.paused) return;

      const plan = planAt(segment.startMs);
      const angles = plan ? assessmentAngles(frame) : undefined;
      const referenceFrame = plan ? undefined : reference.doc.frames[frameIndexAt(reference.doc.frames, mediaMs)];
      const guardResult = evaluateTrainingGuard(guardRef.current, {
        cameraFrame: frame, cameraAngles: angles, referenceFrame, settings, timestampMs: timestamp, mediaMs,
        sideMode: SIDE, playbackRate: rate, enabled: true, signature: String(segment.startMs),
        stationaryPolicy: plan ? (repetitionView.active?.startMs === segment.startMs && repetitionView.active.count >= plan.target ? 'off' : 'athlete') : undefined,
      });
      if (guardResult.reason) {
        video.pause();
        resetLive();
        changePhase('paused');
        waitForRecovery(guardResult.reason, frame);
        setMessage(guardResult.reason === 'missing' ? 'Вернитесь в кадр. Видео продолжится само.'
          : 'Пауза на передышку. Видео продолжится, когда вы снова начнёте двигаться.');
        return;
      }

      if (angles) {
        lastFeedbackRef.current = null;
        sampleRepetitions(segment.startMs, angles, timestamp);
        return;
      }
      const previousSegment = temporalRef.current.signature;
      const aligned = evaluateTemporalAssessment(temporalRef.current, reference.prepared, frame, mediaMs, timestamp, REACTION_DELAY_MS, SIDE, true, rate);
      if (previousSegment !== temporalRef.current.signature) smoothingRef.current = createFeedbackState();
      const current = { mediaMs, capturedAtMs: timestamp };
      const elapsed = assessmentSampleDuration(clockRef.current, current, rate);
      clockRef.current = current;
      if (elapsed > 0) accumulateAssessmentSample(totalsRef.current, aligned.result, elapsed);
      const tolerance = assessmentSettingsAt(reference.prepared, mediaMs - aligned.delayMs).toleranceDeg;
      const next = updateLiveFeedback(smoothingRef.current, aligned.result, timestamp, tolerance);
      lastFeedbackRef.current = next;
      setFeedback(next);
      setTempo(aligned.tempoScore);
      setStatus(aligned.result.status);
    },
  });

  const silence = audio.silence;
  const close = useCallback(() => {
    request.current?.abort();
    request.current = null;
    briefing.current = null;
    stopCamera();
    cancelRecovery();
    setAutoResumeMuted(false);
    silence();
    resetFraming();
    resetLive();
    changePhase('ready');
    onCameraChange(false);
    setOpened(false);
    resetRepetitions();
    setReference(null);
    setError(null);
  }, [cancelRecovery, changePhase, onCameraChange, resetFraming, resetLive, resetRepetitions, silence, stopCamera]);

  function open() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    starting.current = false;
    cancelRecovery();
    resetFraming();
    resetLive();
    resetRepetitions();
    setReference(null);
    setMessage(null);
    setError(null);
    setScore(null);
    bufferingRef.current = false;
    setBuffering(false);
    totalsRef.current = createAssessmentAccumulator();
    setOpened(true);
    onCameraChange(true);
    if (assessment.kind === 'reference') {
      videoRef.current?.pause();
      changePhase('preparing');
      audio.unlock();
      briefing.current = controller;
      audio.observe({
        phase: 'preparing', playing: false, countdown: null, preparingFullBody: true,
        readinessMessage: null, buffering: false, interrupted: false, guidance: null,
      }, () => {
        if (briefing.current === controller) briefing.current = null;
      });
      void loadVideoAssessment(videoId, assessment, controller.signal).then(data => {
        if (!controller.signal.aborted) setReference(data);
      }).catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        briefing.current = null;
        audio.silence();
        setError(failure instanceof Error ? failure.message : 'Не удалось загрузить эталон.');
        changePhase('ready');
      });
    }
    void startCamera();
  }

  useEffect(() => {
    if (!opened) return;
    const hide = () => { if (document.hidden) close(); };
    document.addEventListener('visibilitychange', hide);
    return () => document.removeEventListener('visibilitychange', hide);
  }, [close, opened]);

  useEffect(() => () => request.current?.abort(), []);

  const finishAssessment: () => void = useCallback(() => {
    if (phaseRef.current === 'finished') return;
    cancelRecovery();
    const repetitions = finishRepetitions();
    const summary = summarizeAssessment(totalsRef.current);
    const reliable = assessmentSummaryReliability(summary).reliable;
    setScore(reliable ? summary.score : null);
    setMessage(repetitions.sets || reliable ? 'Оценка занятия' : 'Пока недостаточно данных для итоговой оценки.');
    resetLive();
    request.current?.abort();
    request.current = null;
    setReference(null);
    stopCamera();
    onCameraChange(false);
    changePhase('finished');
  }, [cancelRecovery, changePhase, finishRepetitions, onCameraChange, resetLive, stopCamera]);

  useEffect(() => {
    if (!opened || !withReference) return;
    assessmentEndRef.current = finishAssessment;
    return () => { if (assessmentEndRef.current === finishAssessment) assessmentEndRef.current = null; };
  }, [assessmentEndRef, finishAssessment, opened, withReference]);

  useEffect(() => {
    const video = videoRef.current;
    if (!opened || !video || !withReference) return;
    const play = () => {
      if (video.paused || phaseRef.current === 'finished') return;
      if (waitingForRepetitions()) { video.pause(); return; }
      briefing.current = null;
      cancelRecovery();
      bufferingRef.current = false;
      setBuffering(false);
      resetFraming();
      setMessage(null);
      changePhase('running');
    };
    const pause = () => {
      if (!waitingForRepetitions() && !video.ended) interruptRepetitions();
      resetLive();
      if (phaseRef.current === 'running' && !video.ended) changePhase('paused');
    };
    const seek = () => {
      seekRepetitions(video.currentTime * 1000);
      cancelRecovery();
      resetFraming();
      resetLive();
      totalsRef.current = createAssessmentAccumulator();
    };
    const wait = () => {
      if (!waitingForRepetitions()) interruptRepetitions();
      bufferingRef.current = true;
      setBuffering(true);
      resetLive();
    };
    const volumeChange = () => { if (!video.muted) setAutoResumeMuted(false); };
    video.addEventListener('volumechange', volumeChange);
    video.addEventListener('playing', play);
    video.addEventListener('pause', pause);
    video.addEventListener('seeking', seek);
    video.addEventListener('waiting', wait);
    video.addEventListener('ratechange', resetLive);
    return () => {
      video.removeEventListener('volumechange', volumeChange);
      video.removeEventListener('playing', play);
      video.removeEventListener('pause', pause);
      video.removeEventListener('seeking', seek);
      video.removeEventListener('waiting', wait);
      video.removeEventListener('ratechange', resetLive);
    };
  }, [cancelRecovery, changePhase, interruptRepetitions, opened, resetFraming, resetLive, seekRepetitions, videoRef, waitingForRepetitions, withReference]);

  const { observe } = audio;
  const countdown = readiness.sinceMs !== null && !readiness.ready ? readiness.secondsLeft : null;
  useEffect(() => {
    if (!opened || !withReference || error || cameraError || briefing.current) return;
    observe({
      phase, playing: phase === 'running' && !buffering, playingIntro: inIntro,
      countdown: phase === 'paused' ? recoveryCountdown : countdown, recoveryReason,
      readinessMessage: readiness.message, preparingFullBody: phase === 'preparing',
      buffering, interrupted: !recovering && !!message,
      status: atSegment && !repetitionPlan ? status : undefined,
      guidance: atSegment && !repetitionPlan && feedback?.cameraJoints.length ? feedback.message : null,
    });
  }, [atSegment, buffering, cameraError, countdown, error, feedback, inIntro, message, observe, opened, phase, readiness.message, recovering, recoveryReason, recoveryCountdown, repetitionPlan, status, withReference]);

  const cameraOn = opened && phase !== 'finished';
  const canRetry = cameraOn && !!cameraError;
  const liveScore = phase === 'running' && atSegment && !buffering ? feedback?.score ?? null : null;
  const liveTempo = phase === 'running' && atSegment && !buffering ? tempo : null;
  const preparing = phase === 'preparing' && !error;
  let hint = withReference ? 'Сходство с движениями тренера и голосовые подсказки.' : 'Для сравнения с тренером нужен эталон. Камера покажет ваши движения.';
  if (cameraOn && !withReference) {
    hint = message ?? (cameraStatus === 'loading' ? 'Включаю камеру…' : 'Камера покажет ваши движения.');
  }
  if (withReference && phase === 'running' && reference) {
    hint = buffering ? 'Видео загружается' : preparingRepeat ? 'Подготовьтесь к повтору подхода.'
      : repetitionPlan ? 'Выполняйте повторения в своём темпе.'
      : atSegment ? feedback?.message ?? 'Распознаю движения…' : 'Оценка начнётся на рабочем отрезке.';
  }
  if (preparing) {
    hint = !reference ? 'Загружаю эталон…' : cameraStatus !== 'ready' ? 'Включаю камеру…'
      : manualStart && readiness.ready ? 'Камера готова. Нажмите «Начать видео».' : countdown ? `Начинаем через ${countdown}` : readiness.message;
  }
  if (phase === 'paused' || phase === 'finished') hint = recoveryCountdown !== null
    ? `Продолжаем через ${recoveryCountdown}` : message ?? 'Видео на паузе.';
  const problem = cameraError || error;
  const manualPlayAvailable = preparing && manualStart && readiness.ready;
  const playLabel = playing ? 'Пауза' : manualPlayAvailable ? 'Начать видео' : 'Продолжить';
  const cameraLabel = cameraOn && !canRetry ? 'Выключить камеру' : canRetry ? 'Повторить' : 'Включить камеру';
  const fullscreenLabel = fullscreen ? 'Свернуть' : 'На весь экран';
  const button = `${buttonStyle} ${fullscreen ? 'size-11' : 'min-h-11 px-3 text-sm'}`;
  const buttonLabel = fullscreen ? 'sr-only' : undefined;

  const fullscreenGrid = cameraOn
    ? 'grid-cols-[minmax(0,1fr)_auto] grid-rows-[minmax(0,11fr)_minmax(0,9fr)] landscape:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto] landscape:grid-rows-1'
    : 'grid-cols-1 grid-rows-1';
  const splitLayout = fillPlayer
    ? 'grid-rows-[minmax(0,11fr)_minmax(0,9fr)] landscape:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] landscape:grid-rows-1'
    : 'md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]';
  const mediaLayout = fullscreen ? 'contents'
    : `${fillPlayer ? 'min-h-0 flex-1' : ''} ${cameraOn ? `grid gap-1 bg-black ${splitLayout}` : ''}`;

  const feedbackPanel = (
    <>
      {!preparingRepeat && (repetitionView.active || repetitionView.previous) && (repetitionPlan || repetitionView.waiting || !atSegment || phase === 'finished') && (
        <div className={fullscreen ? (repetitionView.waiting ? 'pointer-events-auto text-sm' : 'text-sm') : 'mt-1.5 text-sm'}>
          <RepetitionProgress view={repetitionView} finished={phase === 'finished'} onContinue={continueEarly} />
        </div>
      )}
      {cameraOn && withReference && reference && !problem && !preparingRepeat && !repetitionPlan && !repetitionView.waiting && (
        <div className={`flex flex-wrap gap-x-4 ${fullscreen ? 'text-sm' : 'mt-1.5 text-xs'}`}>
          <span className="flex items-baseline gap-1.5">Сходство
            <strong className={`tabular-nums text-brand ${fullscreen ? 'text-3xl font-extrabold leading-none' : ''}`}>{formatScore(liveScore)}</strong>
          </span>
          {liveTempo !== null && <span className="flex items-baseline gap-1.5">Темп
            <strong className={`tabular-nums text-brand ${fullscreen ? 'text-3xl font-extrabold leading-none' : ''}`}>{formatScore(liveTempo)}</strong>
          </span>}
        </div>
      )}
      <div className={fullscreen ? 'text-xs text-white' : 'mt-1.5 text-xs text-muted'}>
        {phase === 'finished' && score !== null && <strong className={`mr-2 text-brand ${fullscreen ? 'text-3xl' : 'text-sm'}`}>{formatScore(score)}</strong>}
        {(problem || !repetitionView.waiting) && <span role={problem ? 'alert' : 'status'}>{problem || hint}</span>}
        {autoResumeMuted && phase === 'running' && <p className="mt-1">{MUTED_RESUME_MESSAGE}</p>}
        {!problem && cameraOn && audio.notice && <p className="mt-1">{audio.notice}</p>}
      </div>
    </>
  );

  return (
    <div className={fullscreen ? `grid min-h-0 flex-1 bg-black ${fullscreenGrid}`
      : fillPlayer ? 'flex min-h-0 flex-1 flex-col' : undefined}>
      <div className={mediaLayout}>
        <div className={`relative min-w-0 ${fillPlayer ? 'h-full min-h-0' : ''} ${fullscreen && cameraOn ? 'col-span-2 landscape:col-span-1' : ''}`}>
          {children}
          {fullscreen && !cameraOn && phase === 'finished' && (
            <div className="pointer-events-none absolute top-2 left-2 z-10 rounded-xl bg-black/75 px-3 py-2 text-white">
              {feedbackPanel}
            </div>
          )}
        </div>
        <div hidden={!cameraOn}
          className={`relative min-w-0 overflow-hidden bg-black ${fillPlayer ? 'min-h-0' : 'h-[clamp(12.5rem,55vw,13.75rem)] md:h-auto'}`}>
          <video ref={previewVideoRef} aria-label="Предпросмотр фронтальной камеры" muted playsInline
            className="absolute inset-0 size-full -scale-x-100 object-contain" />
          <canvas ref={previewCanvasRef} aria-hidden className="absolute inset-0 size-full -scale-x-100" />
          {fullscreen ? (
            <div className="pointer-events-none absolute top-2 right-2 left-2">
              <div className="w-fit rounded-xl bg-black/75 px-3 py-1.5 text-white">{feedbackPanel}</div>
            </div>
          ) : (
            <span className="pointer-events-none absolute top-2 left-2 rounded-full bg-black/75 px-2 py-1 text-xs text-white">Камера</span>
          )}
          {!fullscreen && cameraStatus !== 'ready' && <span className="absolute inset-0 grid place-items-center p-2 text-center text-xs text-white">
            {cameraError ? 'Камера недоступна' : 'Включаю камеру…'}
          </span>}
        </div>
      </div>
      {(!fullscreen || cameraOn) && <section aria-label="Отслеживание движений" className={fullscreen
        ? 'flex min-h-0 w-13 flex-col overflow-y-auto bg-surface px-1 text-ink'
        : 'shrink-0 bg-surface px-4 py-2 text-ink'}>
        <div className={fullscreen ? 'my-auto flex shrink-0 flex-col items-center gap-1.5 py-1.5' : 'flex flex-wrap items-center gap-2'}>
          {fullscreen && <button type="button" className={`${button} bg-brand text-night disabled:opacity-50`}
            title={playLabel} disabled={preparing && !manualPlayAvailable}
            onClick={manualPlayAvailable ? playPrepared : onTogglePlayback}>
            {playing ? <Pause size={18} aria-hidden /> : <Play size={18} aria-hidden />}
            <span className={buttonLabel}>{playLabel}</span>
          </button>}
          <button className={`${button} ${cameraOn && !canRetry ? 'border border-white/20 bg-white/10' : 'bg-brand text-night'}`}
            type="button" title={fullscreen ? cameraLabel : undefined} aria-pressed={cameraOn && !canRetry}
            onClick={cameraOn && !canRetry ? close : open}>
            {cameraOn && !canRetry ? <CameraOff size={17} aria-hidden /> : <Camera size={17} aria-hidden />}
            <span className={buttonLabel}>{cameraLabel}</span>
          </button>
          {(cameraOn || fullscreen) && <button type="button" data-assessment-fullscreen onClick={onToggleFullscreen}
            title={fullscreen ? fullscreenLabel : undefined} className={`${button} border border-white/20 bg-white/10`}>
            {fullscreen ? <Minimize size={17} aria-hidden /> : <Maximize size={17} aria-hidden />}
            <span className={buttonLabel}>{fullscreenLabel}</span>
          </button>}
          {cameraOn && withReference && <button type="button" onClick={audio.toggle} aria-pressed={audio.enabled} aria-label="Голосовые подсказки"
            className={`${button} border border-white/20 bg-white/10`}>
            {audio.enabled ? <Volume2 size={18} aria-hidden /> : <VolumeX size={18} aria-hidden />}
          </button>}
          {!fullscreen && manualPlayAvailable && <button type="button" className={`${button} bg-brand text-night`} onClick={playPrepared}>
            <Play size={16} aria-hidden /> Начать видео
          </button>}
        </div>
        {!fullscreen && feedbackPanel}
      </section>}
    </div>
  );
}
