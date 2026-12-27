import type { Prisma, TrainingGoal } from '@/generated/prisma';
import { workoutActivitySince, workoutDayStart } from './resume-day';

export function resumableParentWorkout(childId: string, now: Date, timezone?: string | null) {
  return {
    where: {
      userId: childId, synthetic: false, status: { in: ['PENDING', 'IN_PROGRESS'] },
      ...workoutActivitySince(workoutDayStart(now, timezone)),
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
    take: 1,
  } satisfies Prisma.WorkoutSessionFindManyArgs;
}

// Serialize double submits on the assignment, without locking unrelated workouts.
export async function createParentWorkout(
  tx: Prisma.TransactionClient, taskId: string, childId: string, goal: TrainingGoal,
  timezone: string | null, data: Prisma.WorkoutSessionUncheckedCreateInput,
) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM parent_tasks WHERE id = ${taskId} AND "childId" = ${childId} FOR UPDATE
  `;
  if (!locked.length) return null;
  const now = new Date();
  const task = await tx.parentTask.findFirst({
    where: { id: taskId, childId, goal, status: 'ACTIVE', dueDate: { gte: now } },
    select: { parentId: true, workouts: resumableParentWorkout(childId, now, timezone) },
  });
  if (!task || !await tx.parentLink.findUnique({
    where: { parentId_childId: { parentId: task.parentId, childId } }, select: { id: true },
  })) return null;
  if (task.workouts[0]) return { id: task.workouts[0].id, resumed: true };
  const created = await tx.workoutSession.create({
    data: { ...data, userId: childId, goal, parentTaskId: taskId, closesCycleSessionId: null },
    select: { id: true },
  });
  return { id: created.id, resumed: false };
}
