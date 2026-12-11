import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { repetitionSourceFingerprint } from '@/lib/pose/reference-repetitions';
import { loadReferenceFrames } from '@/lib/pose/reference-storage';
import { MAX_REFERENCE_GZIP_BYTES } from '@/lib/pose/reference';
import {
  assessmentReferenceSelect,
  videoAssessment,
  videoAssessmentSelect,
} from '@/lib/pose/video-assessment';
import { gateVideoContent } from '@/lib/video-content-access';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const blocked = await gateVideoContent(request, id);
  if (blocked) return blocked;

  const version = request.nextUrl.searchParams.get('version');
  if (!version) return NextResponse.json({ error: 'Обновите страницу видео.' }, { status: 400, headers });

  try {
    const video = await prisma.video.findUnique({
      where: { id },
      select: {
        ...videoAssessmentSelect,
        videoUrl: true,
        poseReference: { select: { ...assessmentReferenceSelect, framesUrl: true } },
      },
    });
    const assessment = video && videoAssessment(video, repetitionSourceFingerprint(video.videoUrl));
    if (assessment?.kind !== 'reference' || !video?.poseReference) {
      return NextResponse.json({ error: 'Эталон для этого видео недоступен.' }, { status: 404, headers });
    }
    if (assessment.version === version) {
      const bytes = await loadReferenceFrames(video.poseReference.framesUrl);
      if (!bytes.length || bytes.length > MAX_REFERENCE_GZIP_BYTES) throw new Error('Invalid reference size');
      const current = await prisma.video.findFirst({
        where: {
          id,
          isPublished: true,
          videoUrl: video.videoUrl,
          poseReference: { is: { updatedAt: video.poseReference.updatedAt, framesUrl: video.poseReference.framesUrl } },
        },
        select: videoAssessmentSelect,
      });
      if (current && videoAssessment({ ...current, poseReference: video.poseReference }, repetitionSourceFingerprint(video.videoUrl))?.kind === 'reference') {
        return new Response(new Uint8Array(bytes), {
          headers: { ...headers, 'Content-Type': 'application/gzip' },
        });
      }
    }
    return NextResponse.json({ error: 'Эталон обновился. Откройте видео заново.' }, { status: 409, headers });
  } catch (error) {
    logger.error('video assessment frames load failed', error, { videoId: id });
    return NextResponse.json({ error: 'Не удалось загрузить эталон.' }, { status: 502, headers });
  }
}
