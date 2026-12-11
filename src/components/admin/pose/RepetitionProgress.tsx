'use client';

import { repetitionScore, type RepetitionWorkoutView } from './useRepetitionWorkout';

export default function RepetitionProgress({
  view, finished = false, onContinue,
}: { view: RepetitionWorkoutView; finished?: boolean; onContinue: () => void }) {
  const set = view.active ?? view.previous;
  if (finished ? !view.summary.sets : !set) return null;
  const count = finished ? view.summary.count : set!.count;
  const target = finished ? view.summary.target : set!.target;
  const score = finished ? view.summary.score : set!.lastScore ?? repetitionScore(set!);
  const scored = finished ? view.summary.scored : set!.scored;
  const missingLastScore = !finished && set!.count > 0 && set!.lastScore === null;
  const scoreLabel = missingLastScore ? 'Средняя техника' : 'Техника';
  return (
    <div className="space-y-1" data-testid="repetition-progress">
      <div role="status" className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span>Повторения <strong className="text-brand tabular-nums">{count} из {target}</strong></span>
        {score !== null && <span>{scoreLabel} <strong className="text-brand tabular-nums">{score}%</strong></span>}
      </div>
      {finished && scored < count && <p className="m-0 text-xs">Техника оценена для {scored} из {count} повторений.</p>}
      {missingLastScore && <p className="m-0 text-xs">Для оценки последнего повтора не хватило данных с камеры.</p>}
      {!finished && !view.waiting && count >= target && <p className="m-0 text-xs">Цель подхода выполнена.</p>}
      {!finished && view.waiting && <div>
        <p role="status" className="m-0 text-xs">
          {view.visible === false ? 'Вернитесь в кадр, чтобы закончить подход.' : 'Закончите подход. Видео продолжится само.'}
        </p>
        <button type="button" className="mt-1 min-h-9 rounded-full border border-white/25 bg-black/75 px-3 text-xs font-bold text-white"
          onClick={onContinue}>Продолжить видео</button>
      </div>}
    </div>
  );
}
