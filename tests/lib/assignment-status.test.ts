import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const db = vi.hoisted(() => ({
  findUnique: vi.fn(), updateManyAndReturn: vi.fn(), findFirst: vi.fn(), push: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ default: { trainingAssignment: db } }));
vi.mock('@/lib/coach/guards', () => ({ requireAuthUser: async () => ({ user: { id: 'player' } }) }));
vi.mock('@/lib/coach/push', () => ({ sendUserPush: db.push }));
vi.mock('@/lib/coach/assignment-push', () => ({ assignmentDonePush: () => ({}) }));
import { PATCH } from '@/app/api/assignments/[id]/status/route';

const single = { id: 't', status: 'IN_PROGRESS', athleteId: 'player', coachId: 'coach', videoId: 'v', workoutSessionId: null };
const done = { ...single, status: 'COMPLETED', completedAt: '2026-12-01T00:00:00.000Z' };
function patch(status = 'COMPLETED') {
  return PATCH(new NextRequest('https://test.invalid/api/assignments/t/status', {
    method: 'PATCH', body: JSON.stringify({ status }),
  }), { params: Promise.resolve({ id: 't' }) });
}
beforeEach(() => {
  vi.resetAllMocks();
  db.push.mockResolvedValue(undefined);
});
describe('assignment transitions', () => {
  it('rejects another player and early completion of a workout or unstarted video', async () => {
    db.findUnique.mockResolvedValueOnce({ ...single, athleteId: 'other' })
      .mockResolvedValueOnce({ ...single, workoutSessionId: 'w', videoId: null })
      .mockResolvedValueOnce({ ...single, status: 'PENDING' });
    for (const code of [403, 409, 409]) expect((await patch()).status).toBe(code);
    expect(db.updateManyAndReturn).not.toHaveBeenCalled();
    expect(db.push).not.toHaveBeenCalled();
  });
  it('never reopens or rewrites an already completed assignment', async () => {
    db.findUnique.mockResolvedValue(done);
    for (const status of ['COMPLETED','IN_PROGRESS']) {
      expect((await (await patch(status)).json()).assignment).toEqual(done);
    }
    expect(db.updateManyAndReturn).not.toHaveBeenCalled();
    expect(db.push).not.toHaveBeenCalled();
  });
  it('only the winning completion sends a push', async () => {
    db.findUnique.mockResolvedValue(single);
    db.updateManyAndReturn.mockResolvedValueOnce([done]).mockResolvedValueOnce([]);
    db.findFirst.mockResolvedValue(done);
    const results = await Promise.all([patch(), patch()]);
    for (const res of results) expect((await res.json()).assignment).toEqual(done);
    expect(db.updateManyAndReturn.mock.calls[0][0].where).toEqual({
      id: 't', athleteId: 'player', status: 'IN_PROGRESS', workoutSessionId: null,
    });
    expect(db.push).toHaveBeenCalledTimes(1);
  });
});
