import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkoutRepeat } from '@/hooks/useWorkoutRepeat';

const { cleanups } = vi.hoisted(() => ({ cleanups: [] as (() => void)[] }));
vi.mock('react', () => ({
  useCallback: <T>(callback: T) => callback,
  useRef: <T>(current: T) => ({ current }),
  useState: <T>(value: T) => [value, vi.fn()],
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => setTimeout(callback, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
});

afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function atLastSet() {
  const video = { currentTime: 10, ended: true, paused: true, seeking: false, playbackRate: 1 };
  const finishAssessment = vi.fn(async () => true);
  const controls = { isWaiting: vi.fn(() => true), blocksCompletion: vi.fn(() => true) };
  const repeat = useWorkoutRepeat({
    videoRef: { current: video as HTMLVideoElement },
    mediaKey: 'video',
    enabled: true,
    segments: [{ startMs: 3000, endMs: 10000, repeat: { enabled: true, seekToMs: 2000, promptDelayMs: 1000, promptDurationMs: 2500 } }],
    repetitionControls: {
      current: { ...controls, continueEarly: () => false, isRepeatPreroll: () => false, prepareRepeat: vi.fn() },
    },
    onEndReady: finishAssessment,
  });
  const completeSet = () => {
    controls.isWaiting.mockReturnValue(false);
    controls.blocksCompletion.mockReturnValue(false);
    repeat.afterRepetitionSet(3000);
    repeat.onEnded();
  };
  return { video, repeat, finishAssessment, completeSet };
}

describe('assessment end with a repeat offer', () => {
  it('keeps the assessment open when the last exercise is repeated after the video ends', async () => {
    const { completeSet, repeat, video, finishAssessment } = atLastSet();
    repeat.onEnded();
    await vi.advanceTimersByTimeAsync(500);
    expect(finishAssessment).not.toHaveBeenCalled();
    completeSet();
    await vi.advanceTimersByTimeAsync(900);
    expect(repeat.acceptRepeat()).toBeNull();
    expect(finishAssessment).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(repeat.acceptRepeat()).toEqual({ seekToMs: 2000, segmentStartMs: 3000 });
    Object.assign(video, { currentTime: 2, ended: false, paused: false });
    repeat.onPlay();
    await vi.advanceTimersByTimeAsync(300);
    expect(finishAssessment).not.toHaveBeenCalled();

    Object.assign(video, { currentTime: 10, ended: true, paused: true });
    completeSet();
    await vi.advanceTimersByTimeAsync(1100);
    repeat.dismiss();
    await vi.advanceTimersByTimeAsync(100);
    expect(finishAssessment).toHaveBeenCalledOnce();
  });

  it('finishes once when the last-set offer expires', async () => {
    const { completeSet, repeat, finishAssessment } = atLastSet();
    completeSet();
    await vi.advanceTimersByTimeAsync(3400);
    expect(finishAssessment).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(repeat.acceptRepeat()).toBeNull();
    expect(finishAssessment).toHaveBeenCalledOnce();
  });
});
