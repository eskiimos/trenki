'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { workoutPath } from '@/lib/training/workout-navigation';
import { GoalIcon } from '@/components/training/icons';
import { goalLabel, relationWords, taskDisplayState } from '@/lib/parent-tasks';
import { plural } from '@/lib/plural';

interface Assignment {
  id: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED';
  dueDate: string;
  assignedAt: string;
  completedAt: string | null;
  notes: string | null;
  videoId: string | null;
  workoutSessionId: string | null;
  coach: { id: string; firstName: string; lastName: string };
  video: { id: string; title: string; thumbnail: string | null; duration: number } | null;
  team: { id: string; name: string } | null;
}

// Задание от родителя (п.9б «Середина сентября»): цель + сколько тренировок.
// Прогресс считает сервер по реальным тренировкам с этой целью; кнопки «Готово»
// нет — выполнить можно только тренировками.
interface ParentTaskItem {
  id: string;
  relation: string;
  goal: string;
  resumeId?: string | null;
  target: number;
  done: number;
  status: 'ACTIVE' | 'COMPLETED' | 'CANCELED';
  dueDate: string;
}

export default function MyAssignmentsPage() {
  const router = useRouter();
  const [list, setList] = useState<Assignment[]>([]);
  const [parentTasks, setParentTasks] = useState<ParentTaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'active' | 'completed' | 'all'>('active');

  useEffect(() => {
    (async () => {
      const [res, pres] = await Promise.all([
        fetch('/api/assignments?role=athlete', { cache: 'no-store' }),
        fetch('/api/parent-tasks', { cache: 'no-store' }).catch(() => null),
      ]);
      if (res.ok) {
        const d = await res.json();
        setList(d.assignments ?? []);
      }
      if (pres?.ok) {
        const d = await pres.json();
        setParentTasks(d.tasks ?? []);
      }
      setLoading(false);
    })();
  }, []);

  const now = new Date();
  const visibleParentTasks = parentTasks.filter((t) =>
    filter === 'all' ? true : filter === 'completed' ? t.status === 'COMPLETED' : t.status === 'ACTIVE',
  );
  const visibleCoach = list.filter((a) =>
    filter === 'all' ? true : filter === 'completed' ? a.status === 'COMPLETED' : a.status !== 'COMPLETED',
  );

  const handleStart = async (a: Assignment) => {
    const res = await fetch(`/api/assignments/${a.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'IN_PROGRESS' }),
    });
    if (!res.ok) {
      alert('Не удалось открыть задание. Обнови список и попробуй снова.');
      return;
    }
    const { assignment } = await res.json();
    if (assignment.status === 'COMPLETED') {
      setList(prev => prev.map(item => item.id === a.id ? { ...item, ...assignment } : item));
      return;
    }
    if (a.workoutSessionId) {
      // Полноценное 4-модульное задание — открываем сессию в стандартном плеере тренировки
      router.push(workoutPath(a.workoutSessionId, 'assignments'));
    } else if (a.video) {
      router.push(`/video/${a.video.id}`);
    }
  };

  const handleComplete = async (assignmentId: string) => {
    const res = await fetch(`/api/assignments/${assignmentId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'COMPLETED' }),
    });
    if (res.ok) {
      setList((prev) => prev.map((a) => a.id === assignmentId ? { ...a, status: 'COMPLETED', completedAt: new Date().toISOString() } : a));
    }
  };

  return (
    <div className="min-h-screen bg-[#101530] text-white pb-16">
      <div className="px-5 py-6 max-w-3xl md:mx-auto md:px-8" style={{ paddingTop: 'calc(env(safe-area-inset-top, 0px) + 24px)' }}>
        <button
          onClick={() => router.back()}
          className="font-overpass mb-3 inline-flex items-center gap-2"
          style={{ color: '#AEABBB', fontSize: 13 }}
        >
          <Image src="/icons/icon-action-back.svg" alt="" width={24} height={24} aria-hidden />
          Назад
        </button>
        <h1 className="font-overpass uppercase" style={{ fontWeight: 900, fontSize: 22 }}>
          Мои задания
        </h1>

        <div className="mt-4 flex gap-2">
          {([
            { key: 'active' as const, label: 'Активные' },
            { key: 'completed' as const, label: 'Выполненные' },
            { key: 'all' as const, label: 'Все' },
          ]).map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className="font-overpass uppercase"
              style={{
                background: filter === f.key ? '#445CFF' : 'transparent',
                color: filter === f.key ? '#F9F8FE' : '#AEABBB',
                border: filter === f.key ? 'none' : '1px solid #26252F',
                borderRadius: 999,
                padding: '6px 12px',
                fontWeight: 800,
                fontSize: 10,
                letterSpacing: '0.05em',
                cursor: 'pointer',
              }}
            >
              {f.label}
            </button>
          ))}
        </div>

        <div className="mt-5 flex flex-col gap-3">
          {loading && <div className="text-center py-6" style={{ color: '#AEABBB' }}>Загрузка...</div>}
          {!loading && list.length === 0 && parentTasks.length === 0 && (
            <div
              className="text-center py-10 font-overpass"
              style={{ color: '#AEABBB', fontSize: 14, background: '#060919', borderRadius: 14, border: '1px dashed #26252F' }}
            >
              Заданий пока нет
            </div>
          )}
          {!loading && list.length + parentTasks.length > 0 && visibleCoach.length + visibleParentTasks.length === 0 && (
            <div
              className="text-center py-10 font-overpass"
              style={{ color: '#AEABBB', fontSize: 14, background: '#060919', borderRadius: 14, border: '1px dashed #26252F' }}
            >
              Нет заданий в этой категории
            </div>
          )}
          {visibleParentTasks.map((t) => {
            const state = taskDisplayState(t, now);
            const done = Math.min(t.done, t.target);
            return (
              <div key={t.id} style={{ background: '#060919', border: '1px solid rgba(161,255,74,0.25)', borderRadius: 14, padding: '14px 16px' }}>
                <div className="flex items-center justify-between gap-2">
                  <div className="font-overpass" style={{ color: '#A1FF4A', fontSize: 12, fontWeight: 800 }}>
                    {relationWords(t.relation).gave}
                  </div>
                  <ParentTaskBadge state={state} />
                </div>
                <div className="font-overpass mt-2 flex items-center gap-2" style={{ fontWeight: 800, fontSize: 14 }}>
                  <GoalIcon goal={t.goal} size={20} color="#A1FF4A" />
                  {goalLabel(t.goal)}
                </div>
                <div className="mt-3" style={{ height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                  <div style={{ width: `${Math.round((done / t.target) * 100)}%`, height: '100%', background: '#A1FF4A', borderRadius: 999 }} />
                </div>
                <div className="font-overpass mt-2 flex justify-between" style={{ color: '#9B99AA', fontSize: 11 }}>
                  <span>
                    {done} из {t.target} {plural(t.target, ['тренировки', 'тренировок', 'тренировок'])}
                  </span>
                  <span>Срок: {new Date(t.dueDate).toLocaleDateString('ru-RU')}</span>
                </div>
                {state === 'active' && done < t.target && (
                  <button
                    onClick={() => router.push(t.resumeId
                      ? workoutPath(t.resumeId, 'assignments')
                      : '/training/assessment?' + new URLSearchParams({ goal: t.goal, parentTaskId: t.id }))}
                    className="w-full mt-3 font-overpass uppercase"
                    style={{
                      background: '#A1FF4A',
                      color: '#101530',
                      fontWeight: 900,
                      fontSize: 12,
                      padding: '10px 16px',
                      borderRadius: 999,
                      border: 'none',
                      cursor: 'pointer',
                    }}
                  >
                    {t.resumeId ? 'Продолжить' : 'Тренироваться'}
                  </button>
                )}
              </div>
            );
          })}
          {visibleCoach.map((a) => (
            <div key={a.id} style={{ background: '#060919', border: '1px solid #26252F', borderRadius: 14, padding: '14px 16px' }}>
              <div className="flex items-center justify-between">
                <div className="font-overpass" style={{ color: '#AEABBB', fontSize: 12 }}>
                  От тренера · {a.coach.firstName} {a.coach.lastName}
                </div>
                <StatusBadge status={a.status} />
              </div>
              <div className="font-overpass mt-2" style={{ fontWeight: 800, fontSize: 14 }}>
                {a.workoutSessionId
                  ? 'Полноценное занятие · 4 модуля'
                  : (a.video?.title ?? 'Задание')}
              </div>
              {a.notes && (
                <div className="font-overpass mt-2" style={{ color: '#AEABBB', fontSize: 12, fontStyle: 'italic' }}>
                  «{a.notes}»
                </div>
              )}
              <div className="font-overpass mt-2" style={{ color: '#9B99AA', fontSize: 11 }}>
                Срок: {new Date(a.dueDate).toLocaleDateString('ru-RU')}
              </div>
              {a.status !== 'COMPLETED' && (
                <div className="flex gap-2 mt-3">
                  <button
                    onClick={() => handleStart(a)}
                    className="flex-1 font-overpass uppercase"
                    style={{
                      background: '#A1FF4A',
                      color: '#101530',
                      fontWeight: 900,
                      fontSize: 12,
                      padding: '10px 16px',
                      borderRadius: 999,
                      border: 'none',
                      cursor: 'pointer',
                    }}
                  >
                    {a.status === 'PENDING' ? 'Начать' : 'Продолжить'}
                  </button>
                  {a.status === 'IN_PROGRESS' && !a.workoutSessionId && a.videoId && (
                    <button
                      onClick={() => handleComplete(a.id)}
                      className="font-overpass uppercase"
                      style={{
                        background: 'transparent',
                        color: '#F9F8FE',
                        border: '1px solid #445CFF',
                        fontWeight: 800,
                        fontSize: 11,
                        padding: '10px 14px',
                        borderRadius: 999,
                        cursor: 'pointer',
                      }}
                    >
                      Готово
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ParentTaskBadge({ state }: { state: 'active' | 'completed' | 'expired' | 'canceled' }) {
  const map = {
    active:    { label: 'В работе',   bg: '#1a1f3a', fg: '#A1FF4A' },
    completed: { label: 'Готово',     bg: '#A1FF4A', fg: '#101530' },
    expired:   { label: 'Срок вышел', bg: '#1a1f3a', fg: '#FF8C4A' },
    canceled:  { label: 'Отменено',   bg: '#1a1f3a', fg: '#AEABBB' },
  } as const;
  const s = map[state];
  return (
    <span className="font-overpass uppercase shrink-0" style={{ background: s.bg, color: s.fg, padding: '3px 9px', borderRadius: 999, fontSize: 9, fontWeight: 900, letterSpacing: '0.05em' }}>
      {s.label}
    </span>
  );
}

function StatusBadge({ status }: { status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' }) {
  const map = {
    PENDING:     { label: 'Новое',    bg: '#445CFF', fg: '#F9F8FE' },
    IN_PROGRESS: { label: 'В работе', bg: '#1a1f3a', fg: '#A1FF4A' },
    COMPLETED:   { label: 'Готово',   bg: '#A1FF4A', fg: '#101530' },
  } as const;
  const s = map[status];
  return (
    <span className="font-overpass uppercase" style={{ background: s.bg, color: s.fg, padding: '3px 9px', borderRadius: 999, fontSize: 9, fontWeight: 900, letterSpacing: '0.05em' }}>
      {s.label}
    </span>
  );
}
