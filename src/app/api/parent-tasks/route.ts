import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAuthUser } from '@/lib/coach/guards';
import { resumableParentWorkout } from '@/lib/training/parent-workout';
import { recentParentTasksWhere, withProgress } from '@/lib/parent-tasks-server';

export const dynamic = 'force-dynamic';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * GET /api/parent-tasks — задания от родителей ТЕКУЩЕГО пользователя-ребёнка
 * (экран «Мои задания»): активные и выполненные за последние 30 дней, с прогрессом.
 * Отменённые родителем не показываем.
 */
export async function GET(request: NextRequest) {
  const auth = await requireAuthUser(request);
  if ('response' in auth) return auth.response;
  const tasks = await prisma.parentTask.findMany({
    where: recentParentTasksWhere(auth.user.id, new Date(Date.now() - 30 * DAY_MS)),
    orderBy: { createdAt: 'desc' },
    take: 50,
    include: { workouts: resumableParentWorkout(auth.user.id, new Date(), auth.user.timezone) },
  });
  const progress = await withProgress(tasks.map(({ workouts, ...task }) => task));
  return NextResponse.json({ tasks: progress.map((task, index) => ({
    ...task, resumeId: task.status === 'ACTIVE' ? tasks[index].workouts[0]?.id ?? null : null,
  })) });
}
