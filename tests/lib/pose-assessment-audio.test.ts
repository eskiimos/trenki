import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssessmentAudioPlayer } from '@/components/admin/pose/assessment-audio';

const contextState = { value: 'running' };
const oscillators: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; frequency: { value: number }; disconnect: ReturnType<typeof vi.fn> }> = [];
type FakeSource = {
  onended: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};
const sources: FakeSource[] = [];
const decodeAudioData = vi.fn(async () => ({ duration: 0.6 }));
const fetchRecording = vi.fn(async (_url: string, _options: RequestInit) => new Response(new Uint8Array(8)));
const close = vi.fn(async () => {}), resume = vi.fn(async () => {});
const synthesis = { getVoices: vi.fn(() => [{ lang: 'ru-RU', name: 'Russian' }]), resume: vi.fn(), speak: vi.fn(), cancel: vi.fn() };
class FakeContext {
  get state() { return contextState.value; }
  currentTime = 10;
  destination = {};
  close = close; resume = resume; decodeAudioData = decodeAudioData;
  createBufferSource() {
    const source = { onended: null, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
    sources.push(source);
    return source;
  }
  createOscillator() {
    const node = { frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null };
    oscillators.push(node); return node;
  }
  createGain() { return { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() }; }
}
class FakeUtterance { lang = ''; rate = 1; volume = 1; voice: unknown; onend?: () => void; onerror?: (event: { error: string }) => void; constructor(public text: string) {} }
beforeEach(() => {
  vi.clearAllMocks(); oscillators.length = 0; sources.length = 0; contextState.value = 'running';
  fetchRecording.mockImplementation(async () => new Response(new Uint8Array(8)));
  vi.stubGlobal('fetch', fetchRecording);
  synthesis.getVoices.mockReturnValue([{ lang: 'ru-RU', name: 'Russian' }]);
  resume.mockImplementation(async () => { contextState.value = 'running'; });
  vi.stubGlobal('window', { AudioContext: FakeContext, speechSynthesis: synthesis });
  vi.stubGlobal('document', { hidden: false }); vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
});
afterEach(() => vi.unstubAllGlobals());
describe('browser assessment audio output', () => {
  it('plays the prepared recording and waits for it to finish before releasing preparation', async () => {
    const player = new AssessmentAudioPlayer(vi.fn());
    const complete = vi.fn();
    try {
      player.unlock();
      player.play({ text: 'Встаньте целиком в кадр.', tone: 'notice', recording: 'prepare' }, complete);
      await vi.waitFor(() => expect(sources).toHaveLength(1));
      expect(fetchRecording.mock.calls.filter(([url]) => url.endsWith('/prepare.mp3'))).toHaveLength(1);
      expect(sources[0]?.start).toHaveBeenCalledOnce();
      expect(synthesis.speak).not.toHaveBeenCalled();
      expect(oscillators).toHaveLength(0);
      expect(complete).not.toHaveBeenCalled();
      sources[0]?.onended?.();
      expect(complete).toHaveBeenCalledOnce();
    } finally { player.dispose(); }
  });

  it('waits for the initial audio unlock while the briefing recording is ready', async () => {
    vi.useFakeTimers();
    contextState.value = 'suspended';
    resume.mockImplementation(() => new Promise(resolve => setTimeout(() => {
      contextState.value = 'running';
      resolve();
    }, 1400)));
    const player = new AssessmentAudioPlayer(vi.fn());
    try {
      player.unlock();
      player.play({ text: 'Встаньте целиком в кадр.', tone: 'notice', recording: 'prepare' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(synthesis.speak).not.toHaveBeenCalled();
      expect(sources).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(sources).toHaveLength(1);
      expect(sources[0]?.start).toHaveBeenCalledOnce();
    } finally { player.dispose(); vi.useRealTimers(); }
  });

  it('stops a recorded number when visibility is lost', async () => {
    const player = new AssessmentAudioPlayer(vi.fn());
    try {
      player.unlock();
      await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(8));
      player.play({ text: 'Три', tone: 'tick', recording: 'count-3' });
      expect(sources).toHaveLength(1);
      const old = sources[0];
      player.stop();
      expect(old?.stop).toHaveBeenCalledOnce();
      expect(old?.onended).toBeNull();
    } finally { player.dispose(); }
  });

  it('falls back to Russian synthesis when the recording cannot be loaded', async () => {
    fetchRecording.mockImplementation(async () => new Response(null, { status: 404 }));
    const player = new AssessmentAudioPlayer(vi.fn());
    try {
      player.unlock();
      player.play({ text: 'Продолжаем!', tone: 'start', recording: 'resume' });
      await vi.waitFor(() => expect(synthesis.speak).toHaveBeenCalledOnce());
      expect(sources).toHaveLength(0);
    } finally { player.dispose(); }
  });

  it('never plays a late recording when a new cue replaces it', async () => {
    let finish!: (response: Response) => void;
    fetchRecording.mockImplementation(url => url.endsWith('/prepare.mp3')
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve(new Response(new Uint8Array(8))));
    const player = new AssessmentAudioPlayer(vi.fn());
    try {
      player.unlock();
      player.play({ text: 'Встаньте целиком в кадр.', tone: 'notice', recording: 'prepare' });
      player.play({ text: 'Пауза.', tone: 'notice' });
      finish(new Response(new Uint8Array(8)));
      await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(8));
      expect(sources).toHaveLength(0);
      expect(synthesis.speak).toHaveBeenCalledOnce();
    } finally { player.dispose(); }
  });

  it('releases preparation after the briefing or when the speech engine stops responding', () => {
    vi.useFakeTimers();
    const player = new AssessmentAudioPlayer(vi.fn());
    const complete = vi.fn();
    try {
      player.unlock();
      player.play({ text: 'Встаньте целиком в кадр.', tone: 'notice' }, complete);
      const utterance = synthesis.speak.mock.calls[0]?.[0] as unknown as FakeUtterance;
      expect(complete).not.toHaveBeenCalled();
      utterance.onend?.();
      expect(complete).toHaveBeenCalledOnce();
      player.play({ text: 'Подготовка к тренировке.', tone: 'notice' }, complete);
      vi.advanceTimersByTime(12_000);
      expect(complete).toHaveBeenCalledTimes(2);
      expect(synthesis.cancel).toHaveBeenCalledOnce();
    } finally {
      player.dispose();
      vi.useRealTimers();
    }
  });
  it('uses short Web Audio tones and explicitly selects a Russian voice', () => {
    const player = new AssessmentAudioPlayer(vi.fn()); player.unlock();
    player.play({ text: 'Начинаем.', tone: 'start' });
    expect(oscillators.map(n => n.frequency.value)).toEqual([660, 880]);
    expect(oscillators[0]?.start).toHaveBeenCalledWith(10);
    expect(synthesis.speak.mock.calls[0]?.[0]).toMatchObject({ text: 'Начинаем.', lang: 'ru-RU', voice: { lang: 'ru-RU' } });
    player.dispose(); expect(close).toHaveBeenCalledOnce();
  });
  it('replaces the current utterance instead of building a speech queue', () => {
    const notice = vi.fn(), player = new AssessmentAudioPlayer(notice); player.unlock();
    player.play({ text: 'Сверьтесь с тренером: корпус.', tone: 'notice' });
    const previous = synthesis.speak.mock.calls[0]?.[0] as unknown as FakeUtterance;
    player.play({ text: 'Пауза.', tone: 'notice' });
    expect(synthesis.cancel).toHaveBeenCalledOnce();
    // A canceled old callback must not disable the next voice.
    previous.onerror?.({ error: 'synthesis-failed' });
    player.play({ text: 'Продолжаем.', tone: 'start' });
    expect(synthesis.speak).toHaveBeenCalledTimes(3); expect(notice).not.toHaveBeenCalled(); player.dispose();
  });
  it('keeps tones when no Russian voice is installed and reports the limitation', () => {
    synthesis.getVoices.mockReturnValue([{ lang: 'en-US', name: 'English' }]);
    const notice = vi.fn(), player = new AssessmentAudioPlayer(notice); player.unlock(); player.play({ text: 'Три', tone: 'tick' });
    expect(oscillators).toHaveLength(1); expect(synthesis.speak).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Русский голос недоступен')); player.dispose();
  });
  it('recovers speech on an explicit tap after a failed utterance', () => {
    const notice = vi.fn(), player = new AssessmentAudioPlayer(notice); player.unlock(); player.play({ text: 'Три', tone: 'tick' });
    (synthesis.speak.mock.calls[0]?.[0] as unknown as FakeUtterance).onerror?.({ error: 'synthesis-failed' });
    player.play({ text: 'Два', tone: 'tick' }); expect(synthesis.speak).toHaveBeenCalledTimes(1);
    player.unlock(); player.play({ text: 'Проверка', tone: 'start' }); expect(synthesis.speak).toHaveBeenCalledTimes(2); player.dispose();
  });
  it('does not play stale tones when stop races a suspended context resume', async () => {
    contextState.value = 'suspended'; let ready!: () => void;
    resume.mockImplementation(() => new Promise<void>(resolve => { ready = () => { contextState.value = 'running'; resolve(); }; }));
    const player = new AssessmentAudioPlayer(vi.fn()); player.unlock(); player.play({ text: 'Три', tone: 'tick' });
    player.stop(); ready(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(oscillators).toHaveLength(0); player.dispose();
  });
  it('stops active tones on disable and stays silent while hidden or after disposal', () => {
    const player = new AssessmentAudioPlayer(vi.fn()); player.unlock(); player.play({ text: 'Три', tone: 'tick' });
    player.stop(); expect(oscillators[0]?.stop).toHaveBeenCalledTimes(2);
    vi.stubGlobal('document', { hidden: true }); player.play({ text: 'Два', tone: 'tick' }); expect(oscillators).toHaveLength(1);
    player.dispose(); vi.stubGlobal('document', { hidden: false }); player.unlock(); player.play({ text: 'Один', tone: 'tick' });
    expect(oscillators).toHaveLength(1); expect(close).toHaveBeenCalledOnce();
  });
  it('does not throw in browsers without audio or speech APIs', () => {
    vi.stubGlobal('window', {}); vi.stubGlobal('SpeechSynthesisUtterance', undefined);
    const notice = vi.fn(), player = new AssessmentAudioPlayer(notice);
    expect(() => { player.unlock(); player.play({ text: 'Проверка', tone: 'start' }); player.dispose(); }).not.toThrow(); expect(notice).toHaveBeenCalled();
  });
});
