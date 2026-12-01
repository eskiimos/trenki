import { gzipSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { assessmentPreset } from '@/lib/pose/assessment-settings';
import { videoAssessment } from '@/lib/pose/video-assessment';
import { loadVideoAssessment } from '@/lib/pose/video-assessment-client';

const db = vi.hoisted(() => ({ video: vi.fn(), current: vi.fn(), gate: vi.fn(), freeLesson: vi.fn(), frames: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { video: { findUnique: db.video, findFirst: db.current } } }));
vi.mock('@/lib/coach/guards', () => ({ gatePaidContent: db.gate }));
vi.mock('@/lib/settings', () => ({ getFreeLessonVideoId: db.freeLesson }));
vi.mock('@/lib/pose/reference-storage', () => ({ loadReferenceFrames: db.frames }));
import { GET } from '@/app/api/videos/[id]/assessment/route';

const versionDate = new Date('2026-12-01Z');
const doc = { v: 1, model: 'pose_landmarker_heavy', fps: 10, durationMs: 3018, width: 640, height: 360, frames: [[0], [100]] };
const gzip = gzipSync(JSON.stringify(doc));
const video = {
  isPublished: true,
  tags: [],
  videoTags: [],
  poseTrackingEnabled: null,
  videoUrl: '/video.mp4',
  poseReference: { segments: [{ startMs: 0, endMs: 3000 }], durationSec: 3, updatedAt: versionDate, frameCount: 2, framesUrl: 's3://private' },
};
const metadata = videoAssessment(video);
if (!metadata || metadata.kind !== 'reference') throw new Error('Invalid reference fixture');
const context = { params: Promise.resolve({ id: 'video' }) };
const request = (version = metadata.version) => new NextRequest(`https://trenki.test/api/videos/video/assessment?version=${encodeURIComponent(version)}`);

beforeEach(() => {
  vi.resetAllMocks();
  db.video.mockResolvedValue(video);
  db.current.mockResolvedValue(video);
  db.gate.mockResolvedValue(null);
  db.freeLesson.mockResolvedValue(null);
  db.frames.mockResolvedValue(gzip);
});

describe('video assessment availability', () => {
  it('allows camera-only use before a reference is created', () => {
    expect(videoAssessment({ ...video, poseReference: null })).toEqual({ kind: 'camera' });
  });

  it('follows theory tags and explicit video and segment settings', () => {
    const theory = { ...video, videoTags: [{ tag: { name: ' Теория ' } }] };
    expect(videoAssessment(theory)).toBeNull();
    expect(videoAssessment({ ...theory, poseTrackingEnabled: true })?.kind).toBe('reference');
    expect(videoAssessment({ ...video, poseTrackingEnabled: false })).toBeNull();
    expect(videoAssessment({
      ...video, poseReference: { ...video.poseReference, segments: [
        { startMs: 0, endMs: 3000, assessment: { ...assessmentPreset(), enabled: false } },
      ] },
    })).toBeNull();
  });
});

describe('reference frames for a video the user can watch', () => {
  it.each([401, 402])('blocks storage and database reads when the video gate returns %i', async status => {
    db.gate.mockResolvedValue(NextResponse.json({}, { status }));
    expect((await GET(request(), context)).status).toBe(status);
    expect(db.video).not.toHaveBeenCalled();
    expect(db.frames).not.toHaveBeenCalled();
  });

  it.each([{ isPublished: false }, { poseTrackingEnabled: false }, { poseReference: null }])('does not return frames for %o', async overrides => {
    db.video.mockResolvedValue({ ...video, ...overrides });
    expect((await GET(request(), context)).status).toBe(404);
    expect(db.frames).not.toHaveBeenCalled();
  });

  it('permits the free lesson and returns private gzip bytes without the stored URL', async () => {
    db.freeLesson.mockResolvedValue('video');
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Content-Type')).toBe('application/gzip');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(gzip);
    expect(db.gate).not.toHaveBeenCalled();
  });

  it('rejects stale metadata before reading frames and when it changes during download', async () => {
    expect((await GET(request('old-version'), context)).status).toBe(409);
    expect(db.frames).not.toHaveBeenCalled();
    db.current.mockResolvedValue(null);
    expect((await GET(request(), context)).status).toBe(409);
  });

  it('reads a valid document despite rounding in the stored duration', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array(gzip))));
    try {
      const result = await loadVideoAssessment('video', metadata, new AbortController().signal);
      expect(result.prepared.durationMs).toBe(doc.durationMs);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
