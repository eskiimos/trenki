import type { TrainingPauseReason } from './training-guard';

export type AudioPhase = 'ready' | 'preparing' | 'running' | 'paused' | 'finished';
export const FULL_BODY_BRIEFING = 'Встаньте так, чтобы всё тело было в кадре. Во время упражнений оставайтесь в рабочей зоне. На отдыхе можно подойти к экрану.';
export interface AudioSnapshot {
  phase: AudioPhase;
  playing: boolean;
  playingIntro?: boolean;
  countdown: number | null;
  recoveryReason?: TrainingPauseReason | null;
  readinessMessage: string | null;
  preparingFullBody?: boolean;
  buffering: boolean;
  interrupted: boolean;
  status?: string;
  guidance: string | null;
}
export type CoachRecording =
  | 'prepare' | 'intro' | 'start' | 'resume' | 'pause' | 'rest' | 'return-to-frame'
  | 'count-1' | 'count-2' | 'count-3' | 'partial-frame' | 'buffering' | 'camera-interrupted'
  | 'finish' | 'sound-test';

export interface AudioCue {
  text: string;
  tone: 'tick' | 'start' | 'notice' | 'finish';
  count?: number;
  recording?: CoachRecording;
}
export interface AudioCueState {
  phase: AudioPhase;
  hasPlayed: boolean;
  recoveryReason: TrainingPauseReason | null;
  condition: string;
  sinceMs: number;
  lastMs: number | null;
  lastHintMs: number;
  spoken: Record<string, number>;
  countdown: number | null;
}
export const createAudioCueState = (): AudioCueState => ({ phase: 'ready', hasPlayed: false, recoveryReason: null, condition: '', sinceMs: 0, lastMs: null, lastHintMs: -Infinity, spoken: {}, countdown: null });

const recordedCounts = [undefined, 'count-1', 'count-2', 'count-3'] as const;

export function startCue(intro: boolean): AudioCue {
  return intro
    ? { text: 'Началось вступление. Оценка начнётся с первого упражнения.', tone: 'start', recording: 'intro' }
    : { text: 'Начинаем. Повторяйте за тренером.', tone: 'start', recording: 'start' };
}

/** Finishing speech never calls video.play. Only a fresh camera frame may start playback. */
export class StartAnnouncement {
  private attempt: { intro: boolean; done: boolean } | null = null;

  reset() { this.attempt = null; }
  get active() { return this.attempt !== null; }

  advance(ready: boolean, intro: boolean, player: {
    play(cue: AudioCue, done: () => void): void;
    stop(): void;
  } | null): boolean {
    if (!ready || !player || this.attempt && this.attempt.intro !== intro) {
      const wasActive = this.active;
      this.reset();
      if (wasActive) player?.stop();
      if (!ready || !player) return ready;
    }
    if (this.attempt) return this.attempt.done;
    const attempt = { intro, done: false };
    this.attempt = attempt;
    player.play(startCue(intro), () => { attempt.done = true; });
    return false;
  }
}

function pauseCue(reason: TrainingPauseReason | null, interrupted: boolean): AudioCue {
  if (reason === 'missing') return {
    text: 'Вернитесь в кадр. Продолжим после отсчёта.', tone: 'notice', recording: 'return-to-frame',
  };
  if (reason === 'stationary') return {
    text: 'Передохните. Как снова начнёте двигаться, продолжим.', tone: 'notice', recording: 'rest',
  };
  return interrupted
    ? { text: 'Пауза. Проверьте камеру и нажмите продолжить.', tone: 'notice', recording: 'camera-interrupted' }
    : { text: 'Пауза.', tone: 'notice', recording: 'pause' };
}

/** No scheduled countdown: each tick requires a new, fresh readiness observation. */
export function nextAudioDecision(state: AudioCueState, input: AudioSnapshot, nowMs: number): { stop: boolean; cue: AudioCue | null } {
  if (!Number.isFinite(nowMs)) return { stop: true, cue: null };
  if (state.lastMs !== null && (nowMs < state.lastMs || nowMs - state.lastMs > 1500)) {
    const reset = createAudioCueState();
    reset.hasPlayed = state.hasPlayed;
    if (state.phase === input.phase && (state.phase === 'running' || state.phase === 'paused'
      || (state.phase === 'preparing' && input.preparingFullBody))) {
      reset.phase = state.phase;
      reset.recoveryReason = state.recoveryReason;
    }
    Object.assign(state, reset);
  }
  state.lastMs = nowMs;
  const readinessCondition = input.readinessMessage ? `ready:${input.readinessMessage}` : '';
  // Announce playback only once the video is actually playing.
  if (input.phase === 'running' && !input.playing && (!input.buffering || state.phase !== 'running')) return { stop: true, cue: null };
  const recoveryReason = input.phase === 'paused' ? input.recoveryReason ?? null : null;
  const recoveryChanged = state.recoveryReason !== recoveryReason;
  state.recoveryReason = recoveryReason;
  const recoveryCountdown = !!recoveryReason && input.countdown !== null;
  if (state.phase !== input.phase) {
    const before = state.phase;
    state.phase = input.phase; state.condition = input.phase === 'preparing' ? readinessCondition : ''; state.countdown = null; state.sinceMs = nowMs;
    state.lastHintMs = nowMs; state.spoken = {};
    let cue: AudioCue | null = null;
    if (input.phase === 'preparing') {
      cue = { text: input.preparingFullBody ? FULL_BODY_BRIEFING : 'Отойдите в кадр. Ждите отсчёта.', tone: 'notice', recording: 'prepare' };
    } else if (input.phase === 'running' && !input.buffering) {
      cue = state.hasPlayed ? { text: 'Продолжаем!', tone: 'start', recording: 'resume' }
        : startCue(!!input.playingIntro);
      state.hasPlayed = true;
    } else if (input.phase === 'paused') {
      cue = pauseCue(recoveryReason, input.interrupted);
    } else if (input.phase === 'finished') {
      state.hasPlayed = false;
      cue = { text: 'Тренировка завершена.', tone: 'finish', recording: 'finish' };
    } else if (input.phase === 'ready') {
      state.hasPlayed = false;
      if (before === 'preparing') cue = input.interrupted
        ? { text: 'Подготовка прервана. Проверьте камеру и снова нажмите подготовку.', tone: 'notice' }
        : { text: 'Подготовка отменена.', tone: 'notice' };
    }
    if (!recoveryCountdown) return { stop: true, cue };
  } else if (recoveryReason && recoveryChanged && !recoveryCountdown) {
    state.countdown = null;
    return { stop: true, cue: pauseCue(recoveryReason, input.interrupted) };
  }
  if ((input.phase === 'preparing' || recoveryCountdown) && input.countdown !== null && input.countdown >= 1 && input.countdown <= 3) {
    const count = input.countdown;
    const changed = state.countdown !== count;
    state.countdown = count; state.condition = ''; state.lastHintMs = nowMs;
    return { stop: changed, cue: changed ? { text: ['','Один','Два','Три'][count]!, tone: 'tick', count, recording: recordedCounts[count] } : null };
  }
  const countdownLost = state.countdown !== null;
  state.countdown = null;
  const condition = input.phase === 'preparing' ? readinessCondition
    : input.phase !== 'running' ? ''
    : input.buffering ? 'buffering'
    : input.status === 'no_camera_pose' ? 'missing'
    : input.status === 'insufficient_visibility' ? 'partial'
    : input.status === 'scored' && input.guidance ? `hint:${input.guidance}` : '';
  const previousCondition = state.condition;
  const changed = condition !== previousCondition;
  if (changed) { state.condition = condition; state.sinceMs = nowMs; }
  if (!condition) return { stop: changed || countdownLost, cue: null };
  const hint = condition.startsWith('hint:');
  const preparation = condition.startsWith('ready:');
  // A newly detected hint must not cut off the start/preparation announcement.
  const interrupt = countdownLost || (changed && ((!hint && !preparation) || state.spoken[previousCondition] !== undefined));
  const holdMs = hint ? 800 : preparation ? 600 : 1500;
  // One useful cue at a time; same instruction at most once per 20 seconds.
  const gapMs = hint ? 8000 : 3000;
  if (nowMs - state.sinceMs < holdMs || nowMs - state.lastHintMs < gapMs || nowMs - (state.spoken[condition] ?? -Infinity) < 20000) {
    return { stop: interrupt, cue: null };
  }
  state.lastHintMs = nowMs; state.spoken[condition] = nowMs;
  const text = hint ? input.guidance! : preparation ? input.readinessMessage!
    : condition === 'missing' ? 'Камера не видит вас. Вернитесь в кадр.'
    : condition === 'partial' ? 'Часть тела не видна. Отойдите от камеры или измените ракурс.'
    : 'Видео загружается. Оценка на паузе.';
  const recording = condition === 'buffering' ? 'buffering' : condition === 'partial' ? 'partial-frame' : undefined;
  return { stop: true, cue: { text, tone: 'notice', recording } };
}
