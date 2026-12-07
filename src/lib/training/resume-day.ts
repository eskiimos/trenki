import { calendarDayIndex } from '@/lib/gamification';
import type { Prisma } from '@/generated/prisma';

const HOUR_MS = 60 * 60 * 1000;

export function workoutDayIndex(date: Date, timezone?: string | null) {
  return calendarDayIndex(date, timezone || 'Europe/Moscow');
}

// Find the midnight boundary in the account's timezone, including DST days.
function findDayBoundary(left: number, right: number, day: number, timezone?: string | null): Date {
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (workoutDayIndex(new Date(middle), timezone) < day) left = middle + 1;
    else right = middle;
  }
  return new Date(left);
}

export function workoutDayStart(date: Date, timezone?: string | null): Date {
  return findDayBoundary(date.getTime() - 36 * HOUR_MS, date.getTime(), workoutDayIndex(date, timezone), timezone);
}

export function nextWorkoutDayStart(date: Date, timezone?: string | null): Date {
  return findDayBoundary(date.getTime(), date.getTime() + 36 * HOUR_MS, workoutDayIndex(date, timezone) + 1, timezone);
}

export function workoutActivitySince(dayStart: Date): Prisma.WorkoutSessionWhereInput {
  return {
    OR: [
      { startedAt: { not: null, gte: dayStart } },
      { startedAt: null, createdAt: { gte: dayStart } },
      {
        videos: { some: { OR: [
          { startedAt: { gte: dayStart } },
          { positionSavedAt: { gte: dayStart } },
        ] } },
      },
    ],
  };
}

export function hasWorkoutActivitySince(
  workout: {
    startedAt: Date | null;
    createdAt: Date;
    videos: { startedAt: Date | null; positionSavedAt: Date | null }[];
  },
  dayStart: Date,
): boolean {
  return (workout.startedAt ?? workout.createdAt) >= dayStart
    || workout.videos.some(({ startedAt, positionSavedAt }) =>
      (startedAt !== null && startedAt >= dayStart)
      || (positionSavedAt !== null && positionSavedAt >= dayStart));
}
