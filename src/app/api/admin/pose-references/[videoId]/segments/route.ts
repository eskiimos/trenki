import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '@/generated/prisma';
import { requireAdminAsync } from '@/lib/admin-session';
import { logger } from '@/lib/logger';
import { bindRepetitionSource, repetitionSourceFingerprint } from '@/lib/pose/reference-repetitions';
import { decodeReferenceFrames, loadReferenceFrames } from '@/lib/pose/reference-storage';
import { MAX_REFERENCE_DURATION_MS } from '@/lib/pose/reference';
import { MAX_SEGMENTS, parseSegments } from '@/lib/pose/segments';

export const dynamic = 'force-dynamic';

/**
 * PUT /api/admin/pose-references/[videoId]/segments — рабочие отрезки эталона
 * (упражнение без объяснений и пауз), поправленные админом на таймлайне.
 * Body: { segments: [{ startMs, endMs, assessment?, repetitions? }], expectedUpdatedAt?, expectedSourceFingerprint? }. Только админ.
 */
export async function PUT(request: NextRequest, ctx: { params: Promise<{ videoId: string }> }) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;
  const { videoId } = await ctx.params;

  const body = await request.json().catch(() => ({}));
  if (body?.expectedUpdatedAt !== undefined && (typeof body.expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(body.expectedUpdatedAt)))) {
    return NextResponse.json({ error: 'Неверная версия эталона' }, { status: 400 });
  }
  const segments = parseSegments(body?.segments, MAX_REFERENCE_DURATION_MS);
  if (!segments) {
    return NextResponse.json(
      { error: `Неверная разметка, настройки оценки или образец повторения (отрезков не больше ${MAX_SEGMENTS}, разные профили не должны пересекаться)` },
      { status: 400 },
    );
  }

  try {
    const reference = await prisma.poseReference.findUnique({
      where: { videoId }, select: { framesUrl: true, updatedAt: true, segments: true },
    });
    if (!reference) return NextResponse.json({ error: 'Эталона нет' }, { status: 404 });
    const doc = decodeReferenceFrames(await loadReferenceFrames(reference.framesUrl));
    const normalized = parseSegments(body.segments, doc.durationMs);
    if (!normalized) return NextResponse.json({ error: 'Разметка не подходит к актуальному эталону' }, { status: 400 });

    const saved = await prisma.$transaction(async (tx) => {
      // Share the background writer's lock so an edit cannot be lost at publication.
      await tx.$queryRaw`SELECT id FROM videos WHERE id = ${videoId} FOR UPDATE`;
      const current = await tx.poseReference.findUnique({ where: { videoId }, select: { framesUrl: true, updatedAt: true } });
      if (!current) return null;
      if (current.framesUrl !== reference.framesUrl || current.updatedAt.getTime() !== reference.updatedAt.getTime()
        || (body.expectedUpdatedAt !== undefined && current.updatedAt.toISOString() !== body.expectedUpdatedAt)) return { conflict: true } as const;

      const hasRepetitions = normalized.some(segment => segment.repetitions);
      const video = hasRepetitions || body.expectedSourceFingerprint !== undefined
        ? await tx.video.findUniqueOrThrow({ where: { id: videoId }, select: { videoUrl: true } }) : null;
      const fingerprint = video ? repetitionSourceFingerprint(video.videoUrl) : undefined;
      const priorSegments = parseSegments(reference.segments ?? [], doc.durationMs, { discardOutOfBoundsSamples: true });
      const staleSamples = priorSegments?.some(({ repetitions }) =>
        repetitions?.sourceFingerprint && repetitions.sourceFingerprint !== fingerprint);
      if ((video && body.expectedSourceFingerprint !== fingerprint)
        || (hasRepetitions && ((doc.sourceFingerprint && doc.sourceFingerprint !== fingerprint) || staleSamples))) {
        return { sourceChanged: true } as const;
      }
      const bound = hasRepetitions && fingerprint ? bindRepetitionSource(normalized, fingerprint) : normalized;
      const updated = await tx.poseReference.update({
        where: { videoId },
        data: { segments: bound as unknown as Prisma.InputJsonValue },
        select: { updatedAt: true },
      });
      return { segments: bound, updatedAt: updated.updatedAt };
    });
    if (!saved) return NextResponse.json({ error: 'Эталона нет' }, { status: 404 });
    if ('conflict' in saved) return NextResponse.json({ error: 'Эталон или разметка уже изменились. Обновите страницу перед сохранением.' }, { status: 409 });
    if ('sourceChanged' in saved) return NextResponse.json({ error: 'Исходное видео изменилось. Обновите страницу и при необходимости запустите анализ заново.' }, { status: 409 });
    logger.info('pose reference segments saved', { videoId, segments: saved.segments.length });
    return NextResponse.json(saved);
  } catch (error) {
    logger.error('pose reference segments save failed', error, { videoId });
    return NextResponse.json({ error: 'Не удалось сохранить разметку' }, { status: 500 });
  }
}
