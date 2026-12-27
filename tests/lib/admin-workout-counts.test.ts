import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const db = vi.hoisted(() => ({
  workoutSession: { groupBy: vi.fn(), create: vi.fn(), findMany: vi.fn() },
  workoutSessionVideo: { create: vi.fn() },
  user: { findUnique: vi.fn() },
  video: { findUnique: vi.fn() },
  profile: { update: vi.fn() },
  characteristicHistory: { create: vi.fn() },
}));
vi.mock('@/lib/prisma', () => ({ prisma: db, default: db }));
vi.mock('@/lib/coach/guards', () => ({ requireAuthUser: async () => ({ user: { id: 'tester' } }) }));
vi.mock('@/lib/coach/auto-complete', () => ({ markAssignmentsCompletedForVideos: async () => {} }));

import { POST } from '@/app/api/training/complete-module/route';
import { adminWorkoutCountsByUser } from '@/lib/stats/workout-definition-server';
import { ADMIN_STATS_WORKOUTS, isCountedWorkout } from '@/lib/stats/workout-definition';

describe('workout counts in the admin user card', () => {
  it('uses the dashboard policy for both periods, retaining the user and staff filters', async () => {
    const users = ['admin', 'tester', 'athlete'].map(id => ({
      id, isAdmin: id === 'admin', isTester: id === 'tester',
    }));
    const since = new Date('2026-12-01T21:00:00Z');
    db.workoutSession.groupBy.mockResolvedValueOnce([{ userId: 'athlete', _count: { _all: 13 } }])
      .mockResolvedValueOnce([]);
    expect((await adminWorkoutCountsByUser(users)).get('athlete')).toBe(13);
    expect((await adminWorkoutCountsByUser(users, since)).size).toBe(0);
    const policy = {
      status: { in: ['COMPLETED', 'PARTIAL'] }, synthetic: false, completedAt: { not: null },
      videos: { some: { completed: true } }, userId: { notIn: ['admin', 'tester'] },
    };
    for (const [index, filters] of [[policy], [policy, { completedAt: { gte: since } }]].entries()) {
      expect(db.workoutSession.groupBy.mock.calls[index][0].where).toEqual({
        AND: [{ AND: filters }, { userId: { in: users.map(u => u.id) } }],
      });
    }
  });

  it('counts eight full and five partial workouts, excluding closures without a module and seeds', () => {
    const row = { status: 'COMPLETED', completedAt: new Date(), completedModules: 1, synthetic: false, ownerIsStaff: false };
    const rows = [
      ...Array(8).fill(row), ...Array(5).fill({ ...row, status: 'PARTIAL' }),
      { ...row, completedModules: 0 }, { ...row, synthetic: true }, { ...row, ownerIsStaff: true },
    ];
    expect(rows.filter(s => isCountedWorkout(s, ADMIN_STATS_WORKOUTS))).toHaveLength(13);
  });

  it('keeps new free previews out of analytics after turning off tester mode', async () => {
    const profile = { id: 'p', ratingPower: 5, ratingSpeed: 5, ratingEndurance: 5, ratingTechnique: 5, ratingFlexibility: 5 };
    db.user.findUnique.mockResolvedValue({ id: 'tester', isTester: true, profile });
    db.video.findUnique.mockResolvedValue({ id: 'v', videoTags: [], title: 'Preview' });
    db.profile.update.mockResolvedValue(profile);
    db.workoutSession.create.mockResolvedValue({ id: 'preview' });
    db.workoutSession.findMany.mockResolvedValue([]);
    const response = await POST(new NextRequest('https://test.invalid/api/training/complete-module', {
      method: 'POST', body: JSON.stringify({ videoId: 'v' }),
    }));
    expect(response.status).toBe(200);
    const session = db.workoutSession.create.mock.calls[0][0].data;
    expect(session.synthetic).toBe(true);
    expect(isCountedWorkout({ ...session, completedModules: 1, ownerIsStaff: false }, ADMIN_STATS_WORKOUTS)).toBe(false);
  });
});
