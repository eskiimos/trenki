import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { requireAuthUser } from '@/lib/coach/guards';
import { sendUserPush } from '@/lib/coach/push';
import { assignmentDonePush } from '@/lib/coach/assignment-push';

export const dynamic = 'force-dynamic';

interface RouteContext { params: Promise<{ id: string }>; }

/**
 * PATCH /api/assignments/[id]/status
 * Body: { status: 'IN_PROGRESS' | 'COMPLETED' }
 * Меняет статус задания. Только назначенный атлет может менять.
 */
export async function PATCH(request: NextRequest, ctx: RouteContext) {
  const auth = await requireAuthUser(request);
  if ('response' in auth) return auth.response;

  const { id } = await ctx.params;
  const body = await request.json().catch(() => ({}));
  const status = String(body?.status || '').toUpperCase();
  if (!['IN_PROGRESS', 'COMPLETED'].includes(status)) {
    return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
  }

  const assignment = await prisma.trainingAssignment.findUnique({ where: { id } });
  if (!assignment) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (assignment.athleteId !== auth.user.id) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  if (assignment.status === 'COMPLETED' || assignment.status === status) {
    return NextResponse.json({ assignment });
  }
  // Модульное задание закрывается только вместе с полностью пройденной сессией.
  if (status === 'COMPLETED' && (assignment.workoutSessionId || !assignment.videoId || assignment.status !== 'IN_PROGRESS')) {
    return NextResponse.json({ error: 'Сначала пройди задание' }, { status: 409 });
  }
  const [updated] = await prisma.trainingAssignment.updateManyAndReturn({
    where: { id, athleteId: auth.user.id, status: assignment.status, workoutSessionId: assignment.workoutSessionId },
    data: {
      status: status as 'IN_PROGRESS' | 'COMPLETED',
      completedAt: status === 'COMPLETED' ? new Date() : null,
    },
  });
  if (!updated) {
    const current = await prisma.trainingAssignment.findFirst({ where: { id, athleteId: auth.user.id } });
    return current
      ? NextResponse.json({ assignment: current })
      : NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  if (status === 'COMPLETED') {
    const athleteName = `${auth.user.firstName ?? ''} ${auth.user.lastName ?? ''}`.trim() || 'Игрок';
    sendUserPush(
      updated.coachId,
      assignmentDonePush({ id: auth.user.id, name: athleteName }),
    ).catch(() => { });
  }

  return NextResponse.json({ assignment: updated });
}
