import type { AudioCue, CoachRecording } from '@/lib/pose/audio-cues';

const recordingsPath = '/static/coach-voice/v1';
const initialRecordings: CoachRecording[] = ['prepare', 'count-3', 'count-2', 'count-1', 'intro', 'start', 'return-to-frame', 'resume'];
const RECORDING_WAIT_MS = 850;
const AUDIO_UNLOCK_WAIT_MS = 3000;

/** A new cue cancels the previous recording, speech and tones. */
export class AssessmentAudioPlayer {
  private context: AudioContext | null = null;
  private recording: AudioBufferSourceNode | null = null;
  private recordingWait: ReturnType<typeof setTimeout> | null = null;
  private buffers = new Map<CoachRecording, AudioBuffer>();
  private loads = new Map<CoachRecording, Promise<AudioBuffer | null>>();
  private assetRequests = new AbortController();
  private nodes = new Set<OscillatorNode>();
  private utterance: SpeechSynthesisUtterance | null = null;
  private disposed = false;
  private speechFailed = false;
  private revision = 0;
  private resuming: Promise<void> | null = null;
  private afterSpeech: (() => void) | null = null;
  private speechTimeout: ReturnType<typeof setTimeout> | null = null;
  constructor(private onUnavailable: (message: string) => void) {}

  // Called directly in a tap handler, before awaiting camera/model/video loading.
  unlock(): void {
    if (this.disposed) return;
    this.speechFailed = false;
    try {
      const Constructor = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!this.context && Constructor) this.context = new Constructor();
      if (this.context && this.context.state !== 'running' && this.context.state !== 'closed' && !this.resuming) {
        this.resuming = this.context.resume().catch(() => {
          if (!this.disposed) this.onUnavailable('Звук заблокирован. Нажмите «Проверить звук» ещё раз.');
        }).finally(() => { this.resuming = null; });
      }
    } catch { this.onUnavailable('Не удалось включить звуковые сигналы.'); }
    if (!this.context && !('speechSynthesis' in window)) this.onUnavailable('Звук не поддерживается этим браузером. Подсказки остаются на экране.');
    const context = this.context;
    if (context) for (const name of initialRecordings) void this.loadRecording(context, name);
  }

  private loadRecording(context: AudioContext, name: CoachRecording): Promise<AudioBuffer | null> {
    const cached = this.buffers.get(name);
    if (cached) return Promise.resolve(cached);
    const pending = this.loads.get(name);
    if (pending) return pending;
    const load = fetch(`${recordingsPath}/${name}.mp3`, { signal: this.assetRequests.signal })
      .then(response => {
        if (!response.ok) throw new Error('Coach recording unavailable');
        return response.arrayBuffer();
      })
      .then(data => context.decodeAudioData(data))
      .then(buffer => {
        if (this.disposed) return null;
        this.buffers.set(name, buffer);
        return buffer;
      })
      .catch(() => null)
      .finally(() => this.loads.delete(name));
    this.loads.set(name, load);
    return load;
  }

  private startRecording(context: AudioContext, buffer: AudioBuffer): boolean {
    if (context.state !== 'running') return false;
    try {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (this.recording !== source) return;
        this.recording = null;
        source.disconnect();
        this.settleSpeech();
      };
      this.recording = source;
      source.start();
      if (this.afterSpeech) this.speechTimeout = setTimeout(() => this.stop(), 12_000);
      return true;
    } catch {
      this.recording?.disconnect();
      this.recording = null;
      return false;
    }
  }

  play(cue: AudioCue, afterSpeech?: () => void): void {
    if (this.disposed || document.hidden) { afterSpeech?.(); return; }
    this.stop();
    this.afterSpeech = afterSpeech ?? null;
    const revision = this.revision;
    const context = this.context;
    if (cue.recording && context) {
      const cached = this.buffers.get(cue.recording);
      if (cached && this.startRecording(context, cached)) return;

      const load = this.loadRecording(context, cue.recording);
      // A late number is misleading. Timed cues use the ready recording or the immediate fallback.
      if (cue.tone !== 'tick' && (context.state === 'running' || this.resuming)) {
        let settled = false;
        const finish = (buffer: AudioBuffer | null) => {
          if (settled || this.revision !== revision || this.disposed || document.hidden) return;
          settled = true;
          if (this.recordingWait !== null) clearTimeout(this.recordingWait);
          this.recordingWait = null;
          if (!buffer || !this.startRecording(context, buffer)) this.playFallback(cue, revision);
        };
        // The briefing and sound check are triggered by a tap and can wait for WebKit to resume audio.
        const waitMs = cue.recording === 'prepare' || cue.recording === 'sound-test' ? AUDIO_UNLOCK_WAIT_MS : RECORDING_WAIT_MS;
        this.recordingWait = setTimeout(() => finish(null), waitMs);
        void Promise.all([load, this.resuming]).then(([buffer]) => finish(buffer));
        return;
      }
    }
    this.playFallback(cue, revision);
  }

  private playFallback(cue: AudioCue, revision: number): void {
    // Short tones remain available if the device has no Russian speech voice.
    const patterns = cue.tone === 'tick' ? [660] : cue.tone === 'start' ? [660, 880] : cue.tone === 'finish' ? [880, 660] : [440, 440];
    const context = this.context;
    const tones = () => {
      if (!context || context.state !== 'running' || this.disposed || document.hidden || this.revision !== revision) return;
      try {
        patterns.forEach((frequency, i) => {
          const oscillator = context.createOscillator(), gain = context.createGain();
          const start = context.currentTime + i * 0.16;
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0, start); gain.gain.linearRampToValueAtTime(0.12, start + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.001, start + 0.12);
          oscillator.connect(gain); gain.connect(context.destination); this.nodes.add(oscillator);
          oscillator.onended = () => { this.nodes.delete(oscillator); oscillator.disconnect(); gain.disconnect(); };
          oscillator.start(start); oscillator.stop(start + 0.13);
        });
      } catch { this.onUnavailable('Не удалось воспроизвести сигнал. Проверьте громкость и нажмите «Проверить звук».'); }
    };
    if (context?.state === 'running') tones();
    else if (this.resuming) void this.resuming.then(tones);
    else if (context) this.onUnavailable('Звук приостановлен браузером. Нажмите «Проверить звук» перед продолжением.');
    if (this.speechFailed || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
      this.onUnavailable(context ? 'Голос недоступен. Ориентируйтесь на сигналы и текст на экране.' : 'Звук недоступен в этом браузере. Подсказки остаются на экране.');
      this.settleSpeech();
      return;
    }
    try {
      const synthesis = window.speechSynthesis;
      const voices = synthesis.getVoices();
      const russian = voices.find(voice => /^ru(?:-|_|$)/i.test(voice.lang));
      if (voices.length && !russian) {
        this.onUnavailable(context ? 'Русский голос недоступен. Ориентируйтесь на сигналы и текст на экране.' : 'Русский голос недоступен. Подсказки остаются на экране.');
        this.settleSpeech();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(cue.text);
      utterance.lang = 'ru-RU'; utterance.rate = 1.1; utterance.volume = 0.9;
      if (russian) utterance.voice = russian;
      this.utterance = utterance;
      utterance.onend = () => {
        if (this.utterance !== utterance) return;
        this.utterance = null;
        this.settleSpeech();
      };
      utterance.onerror = event => {
        if (revision !== this.revision || this.utterance !== utterance) return;
        this.utterance = null;
        if (event.error !== 'canceled' && event.error !== 'interrupted') {
          this.speechFailed = true;
          this.onUnavailable('Не удалось озвучить подсказку. Проверьте русский голос в настройках устройства; текст остаётся на экране.');
        }
        this.settleSpeech();
      };
      // Some speech engines never report completion. In that case the text
      // remains visible and the fresh camera observations can still count down.
      if (this.afterSpeech) this.speechTimeout = setTimeout(() => this.stop(), 12_000);
      synthesis.resume(); synthesis.speak(utterance);
    } catch {
      this.utterance = null;
      this.speechFailed = true;
      this.onUnavailable('Голос недоступен. Используются звуковые сигналы.');
      this.settleSpeech();
    }
  }

  private settleSpeech(): void {
    if (this.speechTimeout !== null) clearTimeout(this.speechTimeout);
    this.speechTimeout = null;
    const afterSpeech = this.afterSpeech;
    this.afterSpeech = null;
    afterSpeech?.();
  }

  stop(): void {
    this.revision++;
    if (this.recordingWait !== null) clearTimeout(this.recordingWait);
    this.recordingWait = null;
    const recording = this.recording;
    this.recording = null;
    if (recording) {
      recording.onended = null;
      try { recording.stop(); } catch { /* already ended */ }
      recording.disconnect();
    }
    if (this.utterance) { this.utterance = null; window.speechSynthesis?.cancel(); }
    for (const node of this.nodes) { try { node.stop(); } catch { /* already ended */ } }
    this.nodes.clear();
    this.settleSpeech();
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.assetRequests.abort();
    this.stop();
    this.buffers.clear();
    if (this.context) void this.context.close().catch(() => {});
    this.context = null;
  }
}
