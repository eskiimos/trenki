import { NextRequest, NextResponse } from 'next/server';
import { gzipSync } from 'node:zlib';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '@/generated/prisma';
import { requireAdminAsync } from '@/lib/admin-session';
import { getSessionUserId } from '@/lib/auth-server';
import { resolveVideoUrl } from '@/lib/s3';
import { logger } from '@/lib/logger';
import { referenceSource } from '@/lib/pose/reference-source';
import { decodeReferenceFrames, PoseStorageNotConfigured, removeUnreferencedReferenceFrames, saveReferenceFrames } from '@/lib/pose/reference-storage';
import { repetitionSourceFingerprint } from '@/lib/pose/reference-repetitions';
import { keepRepetitionSegments } from '@/lib/pose/repetition-segments';
import { detectSegments } from '@/lib/pose/segments';
import {
  MAX_REFERENCE_GZIP_BYTES,
  POSE_REFERENCE_FORMAT,
  summarizeReference,
  type PoseReferenceDoc,
} from '@/lib/pose/reference';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ videoId: string }> };

const REFERENCE_SELECT = {
  model: true,
  fps: true,
  frameCount: true,
  durationSec: true,
  detectedRatio: true,
  legsVisibleRatio: true,
  segments: true,
  updatedAt: true,
} as const;

/**
 * GET /api/admin/pose-references/[videoId] — видео, откуда брать кадры для
 * обработки (sourceUrl — через наш домен), откуда играть (playbackUrl) и
 * сводка эталона, если он уже есть. Только админ.
 */
export async function GET(request: NextRequest, ctx: Ctx) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;
  const { videoId } = await ctx.params;
  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: {
      id: true,
      title: true,
      duration: true,
      tags: true,
      videoTags: { select: { tag: { select: { name: true } } } },
      poseTrackingEnabled: true,
      updatedAt: true,
      videoUrl: true,
      trainer: { select: { name: true, lastName: true } },
      poseReference: { select: REFERENCE_SELECT },
    },
  });
  if (!video) return NextResponse.json({ error: 'Видео не найдено' }, { status: 404 });
  const source = referenceSource(video.videoUrl);
  if (!source) {
    return NextResponse.json(
      { error: 'Это видео не лежит файлом в нашем хранилище (Kinescope или ещё обрабатывается)' },
      { status: 400 },
    );
  }
  const { videoUrl, poseReference, videoTags, tags, ...rest } = video;
  return NextResponse.json({
    video: { ...rest, tags: [...new Set([...(tags ?? []), ...(videoTags?.map(({ tag }) => tag.name) ?? [])])] },
    sourceUrl: source.kind === 's3' ? `/api/admin/pose-references/${video.id}/source` : source.path,
    playbackUrl: await resolveVideoUrl(source.kind === 's3' ? `s3://${source.key}` : videoUrl),
    sourceFingerprint: repetitionSourceFingerprint(videoUrl),
    reference: poseReference,
  });
}

/**
 * PUT /api/admin/pose-references/[videoId] — сохранить эталон, посчитанный в
 * браузере админа. Тело — gzip JSON (PoseReferenceDoc). Повторная обработка
 * перезаписывает эталон.
 */
export async function PUT(request: NextRequest, ctx: Ctx) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;
  const { videoId } = await ctx.params;

  const video = await prisma.video.findUnique({ where: { id: videoId }, select: { id: true, videoUrl: true } });
  if (!video) return NextResponse.json({ error: 'Видео не найдено' }, { status: 404 });
  if (!referenceSource(video.videoUrl)) {
    return NextResponse.json({ error: 'Видео нельзя обработать' }, { status: 400 });
  }

  const sourceFingerprint = repetitionSourceFingerprint(video.videoUrl);
  if (request.headers.get('x-pose-source-fingerprint') !== sourceFingerprint) {
    return NextResponse.json({ error: 'Исходное видео изменилось. Откройте эталон заново.' }, { status: 409 });
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_REFERENCE_GZIP_BYTES) {
    return NextResponse.json({ error: 'Слишком большой файл эталона' }, { status: 413 });
  }
  const gzip = Buffer.from(await request.arrayBuffer());
  if (gzip.length === 0 || gzip.length > MAX_REFERENCE_GZIP_BYTES) {
    return NextResponse.json({ error: 'Пустой или слишком большой файл эталона' }, { status: 413 });
  }

  let doc: PoseReferenceDoc;
  try {
    doc = { ...decodeReferenceFrames(gzip), sourceFingerprint };
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error && error.name === 'Error' ? error.message : 'Файл эталона повреждён' }, { status: 400 });
  }
  const storedGzip = gzipSync(JSON.stringify(doc));
  if (storedGzip.length > MAX_REFERENCE_GZIP_BYTES) {
    return NextResponse.json({ error: 'Слишком большой файл эталона' }, { status: 413 });
  }

  const summary = summarizeReference(doc);
  // Рабочие отрезки размечаем сразу: без них оценка считала бы объяснения
  // частью упражнения. Админ потом правит их на таймлайне.
  const detected = detectSegments(doc.frames, doc.durationMs);
  let framesUrl: string | undefined;
  let supersededUrl: string | undefined;
  let published = false;
  try {
    framesUrl = await saveReferenceFrames(video.id, storedGzip);
    const data = {
      framesUrl,
      formatVersion: POSE_REFERENCE_FORMAT,
      model: doc.model,
      fps: doc.fps,
      ...summary,
      createdById: await getSessionUserId(request),
    };
    const reference = await prisma.$transaction(async (tx) => {
      // Same lock as the background writer: a manual save wins or causes its stale result to be rejected.
      await tx.$queryRaw`SELECT id FROM videos WHERE id = ${video.id} FOR UPDATE`;
      const current = await tx.video.findUnique({ where: { id: video.id }, select: {
        videoUrl: true, poseReference: { select: { segments: true, framesUrl: true } },
      } });
      if (!current || current.videoUrl !== video.videoUrl) return null;
      supersededUrl = current.poseReference?.framesUrl;
      const segments = keepRepetitionSegments(detected, current.poseReference?.segments, doc.durationMs, repetitionSourceFingerprint(current.videoUrl));
      const next = { ...data, segments: segments as unknown as Prisma.InputJsonValue };
      return tx.poseReference.upsert({
        where: { videoId: video.id },
        create: { videoId: video.id, ...next },
        update: next,
        select: REFERENCE_SELECT,
      });
    });
    if (!reference) return NextResponse.json({ error: 'Видео изменилось. Откройте эталон заново.' }, { status: 409 });
    published = true;
    logger.info('pose reference saved', { videoId: video.id, ...summary, gzipBytes: gzip.length });
    return NextResponse.json({ reference });
  } catch (error) {
    if (error instanceof PoseStorageNotConfigured) {
      return NextResponse.json({ error: 'Хранилище (S3) не настроено' }, { status: 503 });
    }
    logger.error('pose reference save failed', error, { videoId: video.id });
    return NextResponse.json({ error: 'Не удалось сохранить эталон' }, { status: 500 });
  } finally {
    await removeUnreferencedReferenceFrames(video.id, published ? supersededUrl : framesUrl);
  }
}
