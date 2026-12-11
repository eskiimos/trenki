'use client';

import { useState } from 'react';
import { AdminButton, inputStyle } from '@/components/admin/ui';
import { MAX_REPETITION_MS, MAX_REPETITION_TARGET, MIN_REPETITION_SAMPLE_MS, parseRepetitionSettings, type RepetitionSettings } from '@/lib/pose/repetition-settings';
import { formatSegmentTime, parseSegmentTime } from '@/lib/pose/segment-editor';
import type { Segment } from '@/lib/pose/segments';

interface Props {
  segment: Segment;
  playbackReady: boolean;
  getCurrentMs: () => number | null;
  onSeek: (ms: number) => void;
  onChange: (value: RepetitionSettings | undefined) => void;
  checkSample: ((value: Segment) => boolean) | null;
}

export default function RepetitionSettingsEditor({ segment, playbackReady, getCurrentMs, onSeek, onChange, checkSample }: Props) {
  const settings = segment.repetitions;
  const [editing, setEditing] = useState(false);
  const [target, setTarget] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [error, setError] = useState<string | null>(null);
  const disabled = segment.assessment?.enabled === false;

  function edit() {
    setTarget(settings ? String(settings.targetCount) : '');
    setStart(settings ? formatSegmentTime(settings.sampleStartMs) : '');
    setEnd(settings ? formatSegmentTime(settings.sampleEndMs) : '');
    setError(null);
    setEditing(true);
  }

  function mark(set: (value: string) => void) {
    const ms = getCurrentMs();
    if (ms === null) return;
    if (ms < segment.startMs || ms > segment.endMs) {
      setError('Перемотайте видео внутрь выбранного отрезка.');
      return;
    }
    set(formatSegmentTime(ms));
    setError(null);
  }

  function apply() {
    const count = /^\d+$/.test(target.trim()) ? Number(target) : NaN;
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_REPETITION_TARGET) {
      setError('Введите целое число повторений от 1 до ' + MAX_REPETITION_TARGET + '.');
      return;
    }
    const sampleStartMs = parseSegmentTime(start);
    const sampleEndMs = parseSegmentTime(end);
    const next = parseRepetitionSettings({ targetCount: count, sampleStartMs, sampleEndMs }, segment);
    if (!next) {
      setError('Отметьте внутри отрезка одно полное движение. Длительность образца от ' + MIN_REPETITION_SAMPLE_MS / 1000 + ' до ' + MAX_REPETITION_MS / 1000 + ' секунд.');
      return;
    }
    if (!checkSample?.({ ...segment, repetitions: next })) {
      setError('Выберите один полный цикл и проверьте, что в образце видны суставы из настроек оценки.');
      return;
    }
    onChange(next);
    setEditing(false);
    setError(null);
  }

  const sampleInvalid = settings && !disabled && checkSample && !checkSample(segment);
  return (
    <section aria-label="Подсчёт повторений" style={{ marginBottom: 20, padding: 16, borderRadius: 12, border: '1px solid var(--border-hairline)' }}>
      <h3 style={{ margin: '0 0 8px', fontSize: 16, fontWeight: 800 }}>Подсчёт повторений</h3>
      {disabled && <p style={{ margin: 0, fontSize: 13, color: 'var(--color-muted)' }}>Включите биомеханику отрезка, чтобы настроить подсчёт.</p>}
      {!disabled && !editing && <>
        {settings && <div className="flex items-center flex-wrap gap-2" style={{ marginBottom: 8, fontSize: 13 }}>
          <strong>Цель — {settings.targetCount}</strong>
          <button type="button" className="underline" disabled={!playbackReady} onClick={() => onSeek(settings.sampleStartMs)}>
            {formatSegmentTime(settings.sampleStartMs)}
          </button>
          <span aria-hidden>–</span>
          <button type="button" className="underline" disabled={!playbackReady} onClick={() => onSeek(settings.sampleEndMs)}>
            {formatSegmentTime(settings.sampleEndMs)}
          </button>
        </div>}
        {sampleInvalid && <p role="status" style={{ fontSize: 13, color: 'var(--color-danger)' }}>
          Образец не подходит к текущему эталону или настройкам суставов. Поправьте образец, чтобы включить подсчёт.
        </p>}
        <div className="flex flex-wrap gap-2">
          <AdminButton type="button" tone="secondary" size="sm" onClick={edit}>{settings ? 'Изменить образец' : 'Настроить подсчёт'}</AdminButton>
          {settings && <AdminButton type="button" tone="secondary" size="sm" onClick={() => onChange(undefined)}>Убрать подсчёт</AdminButton>}
        </div>
      </>}
      {!disabled && editing && <div className="flex flex-col gap-3">
        <p style={{ margin: 0, fontSize: 13, color: 'var(--color-muted)' }}>
          Укажите число повторений тренера на всём отрезке. Для образца отметьте один полный повтор.
        </p>
        <label style={{ fontSize: 13 }}>Количество повторений тренера
          <input type="text" inputMode="numeric" value={target} onChange={(event) => { setTarget(event.target.value); setError(null); }}
            style={{ ...inputStyle, marginTop: 6 }} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label style={{ fontSize: 13 }}>Начало образца
              <input type="text" inputMode="decimal" placeholder="0:00.000" value={start}
                onChange={(event) => { setStart(event.target.value); setError(null); }} style={{ ...inputStyle, margin: '6px 0' }} />
            </label>
            <AdminButton type="button" tone="secondary" size="sm" disabled={!playbackReady} onClick={() => mark(setStart)}>Отметить начало по видео</AdminButton>
          </div>
          <div>
            <label style={{ fontSize: 13 }}>Конец образца
              <input type="text" inputMode="decimal" placeholder="0:00.000" value={end}
                onChange={(event) => { setEnd(event.target.value); setError(null); }} style={{ ...inputStyle, margin: '6px 0' }} />
            </label>
            <AdminButton type="button" tone="secondary" size="sm" disabled={!playbackReady} onClick={() => mark(setEnd)}>Отметить конец по видео</AdminButton>
          </div>
        </div>
        {error && <p role="alert" style={{ margin: 0, fontSize: 13, color: 'var(--color-danger)' }}>{error}</p>}
        <div className="flex flex-wrap gap-2">
          <AdminButton type="button" size="sm" disabled={!checkSample} onClick={apply}>Применить к отрезку</AdminButton>
          <AdminButton type="button" size="sm" tone="secondary" onClick={() => setEditing(false)}>Отменить</AdminButton>
        </div>
      </div>}
    </section>
  );
}
