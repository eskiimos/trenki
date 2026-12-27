import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma';
import { createParentWorkout, resumableParentWorkout } from '@/lib/training/parent-workout';

const data = { userId: 'child', targetDuration: 20, targetRPE: 5, loadDirection: 'MEDIUM' } as const;
function mock() {
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: 'task' }]),
    parentTask: { findFirst: vi.fn().mockResolvedValue({ parentId: 'p', workouts: [] }) },
    parentLink: { findUnique: vi.fn().mockResolvedValue({ id: 'link' }) },
    workoutSession: { create: vi.fn().mockResolvedValue({ id: 'new' }) },
  };
  return { tx, run: () => createParentWorkout(tx as unknown as Prisma.TransactionClient, 'task', 'child', 'POWERFUL_SHOT', null, data) };
}

describe('parent workout', () => {
  it('scopes the lookup to the child and local day excluding final sessions', () => {
    const { where } = resumableParentWorkout('child', new Date('2026-12-27T21:15:00Z'), 'Europe/Moscow');
    expect(where).toMatchObject({ userId: 'child', synthetic: false, status: { in: ['PENDING', 'IN_PROGRESS'] } });
    expect(where.OR![0].startedAt).toMatchObject({ gte: new Date('2026-12-27T21:00:00Z') });
  });
  it('reuses the assignment session on a second submit', async () => {
    const { tx, run } = mock();
    tx.parentTask.findFirst.mockResolvedValue({ parentId: 'p', workouts: [{ id: 'existing' }] });
    expect(await run()).toEqual({ id: 'existing', resumed: true });
    expect(tx.parentTask.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'task', childId: 'child', goal: 'POWERFUL_SHOT', status: 'ACTIVE', dueDate: { gte: expect.any(Date) },
    });
    expect(tx.workoutSession.create).not.toHaveBeenCalled();
  });
  it('rejects missing assignments, other goals and revoked links', async () => {
    const { tx, run } = mock();
    tx.$queryRaw.mockResolvedValueOnce([]);
    tx.parentTask.findFirst.mockResolvedValueOnce(null);
    tx.parentLink.findUnique.mockResolvedValueOnce(null);
    for (let i=0; i<3; i++) expect(await run()).toBeNull();
    expect(tx.workoutSession.create).not.toHaveBeenCalled();
  });
  it('attaches a new session to this exact task without replacing a cycle', async () => {
    const { tx, run } = mock();
    expect(await run()).toEqual({ id: 'new', resumed: false });
    expect(tx.workoutSession.create.mock.calls[0][0].data).toMatchObject({ parentTaskId: 'task', closesCycleSessionId: null });
  });
});
