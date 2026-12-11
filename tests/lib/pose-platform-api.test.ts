import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { gunzipSync, gzipSync } from 'node:zlib';

const mocks = vi.hoisted(() => ({
  admin: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  referenceFind: vi.fn(),
  referenceByFramesUrl: vi.fn(),
  loadReferenceFrames: vi.fn(),
  deleteS3Object: vi.fn(),
  referenceUpdate: vi.fn(),
  transaction: vi.fn(),
  queryRaw: vi.fn(),
  openObjectStream: vi.fn(),
  saveReferenceFrames: vi.fn(),
  resolveVideoUrl: vi.fn(),
  sessionUserId: vi.fn(),
}));
vi.mock('@/lib/admin-session', () => ({ requireAdminAsync: mocks.admin }));
vi.mock('@/lib/prisma', () => ({
  prisma: { $transaction: mocks.transaction, video: { findMany: mocks.findMany, findUnique: mocks.findUnique }, poseReference: { upsert: mocks.upsert, findUnique: mocks.referenceFind, update: mocks.referenceUpdate } },
}));
vi.mock('@/lib/auth-server', () => ({ getSessionUserId: mocks.sessionUserId }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/s3', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/s3')>(),
  openObjectStream: mocks.openObjectStream,
  resolveVideoUrl: mocks.resolveVideoUrl,
  deleteS3ObjectStrict: mocks.deleteS3Object,
}));
vi.mock('@/lib/pose/reference-storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/pose/reference-storage')>(),
  saveReferenceFrames: mocks.saveReferenceFrames,
  loadReferenceFrames: mocks.loadReferenceFrames,
}));

import { GET as listVideos } from '@/app/api/admin/pose-references/route';
import { GET as getVideo, PUT as saveReference } from '@/app/api/admin/pose-references/[videoId]/route';
import { GET as getSource } from '@/app/api/admin/pose-references/[videoId]/source/route';
import { repetitionSourceFingerprint } from '@/lib/pose/reference-repetitions';
import { assessmentPreset } from '@/lib/pose/assessment-settings';
import { PUT as saveSegments } from '@/app/api/admin/pose-references/[videoId]/segments/route';

const request = (query = '') => new NextRequest(`https://trenki.example.test/api/admin/pose-references${query}`);
const ctx = { params: Promise.resolve({ videoId: 'platform-video' }) };
const video = (id = 'platform-video', videoUrl = 's3://videos/ready.mp4') => ({
  id, videoUrl, title: 'Тренировка', duration: 60, thumbnail: null, isPublished: false, trainer: null, poseReference: null,
});

const existingFrames = 's3://pose/references/platform-video-previous.json.gz';
const newFrames = 's3://pose/references/platform-video-new.json.gz';
const doc = { v: 1, model: 'pose_landmarker_heavy', fps: 10, durationMs: 10000, width: 640, height: 360, frames: [[0], [100]] };
const sourceFingerprint = repetitionSourceFingerprint(video().videoUrl);
const reference = { durationSec: 10, framesUrl: existingFrames, updatedAt: new Date('2026-10-10T10:00:00.000Z') };
const pack = (value: unknown) => gzipSync(JSON.stringify(value));
const uploadReference = (fingerprint: string) => new NextRequest('https://trenki.example.test/api/admin/pose-references/platform-video', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/gzip', 'x-pose-source-fingerprint': fingerprint },
  body: new Uint8Array(pack(doc)),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.admin.mockResolvedValue(null);
  mocks.referenceFind.mockResolvedValue(reference);
  mocks.loadReferenceFrames.mockResolvedValue(pack(doc));
  mocks.transaction.mockImplementation((fn) => fn({ $queryRaw: mocks.queryRaw, video: { findUnique: mocks.findUnique, findUniqueOrThrow: mocks.findUnique }, poseReference: { findFirst: mocks.referenceByFramesUrl, upsert: mocks.upsert, findUnique: mocks.referenceFind, update: mocks.referenceUpdate } }));
  mocks.resolveVideoUrl.mockResolvedValue('https://storage.example.test/playback.mp4');
  mocks.sessionUserId.mockResolvedValue('admin-user');
  vi.stubEnv('S3_ENDPOINT', 'https://storage.example.test');
  vi.stubEnv('S3_REGION', 'test');
  vi.stubEnv('S3_BUCKET', 'trenki');
  vi.stubEnv('S3_ACCESS_KEY_ID', 'test');
  vi.stubEnv('S3_SECRET_ACCESS_KEY', 'test');
});
afterEach(() => vi.unstubAllEnvs());

describe('выбор видео платформы для pose', () => {
  it('отказывает без административной сессии до чтения БД и файлов', async () => {
    mocks.admin.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    expect((await listVideos(request('?scope=library'))).status).toBe(401);
    expect((await getSource(request(), ctx)).status).toBe(401);
    expect((await saveSegments(request(), ctx)).status).toBe(401);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.openObjectStream).not.toHaveBeenCalled();
  });

  it('не принимает неизвестный раздел', async () => {
    expect((await listVideos(request('?scope=unknown'))).status).toBe(400);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it('в настройках ИИ-тренера учитывает современные теги вместе с историческими без изменения данных', async () => {
    mocks.findUnique.mockResolvedValue({ ...video(), tags: ['хоккей', 'Теория'], videoTags: [{ tag: { name: 'Теория' } }, { tag: { name: 'тактика' } }], poseTrackingEnabled: null, updatedAt: new Date('2026-10-29T10:00:00.000Z') });
    const response = await getVideo(request(), ctx);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.video.tags).toEqual(['хоккей', 'Теория', 'тактика']);
    expect(data.video.poseTrackingEnabled).toBeNull();
    expect(data.video.updatedAt).toBe('2026-10-29T10:00:00.000Z');
    expect(data.video).not.toHaveProperty('videoTags');
    expect(mocks.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ videoTags: { select: { tag: { select: { name: true } } } } }) }));
  });

  it('возвращает неопубликованное готовое видео без внутреннего URL хранилища', async () => {
    mocks.findMany.mockResolvedValue([video()]);
    const data = await (await listVideos(request('?scope=library'))).json();
    expect(data.videos).toHaveLength(1);
    expect(data.videos[0]).toMatchObject({ id: 'platform-video', isPublished: false });
    expect(data.videos[0]).not.toHaveProperty('videoUrl');
    expect(data.nextCursor).toBeNull();
  });

  it('фильтрует raw HTTPS с кодированием, локальные файлы и чужие источники в S3-каталоге', async () => {
    mocks.findMany.mockResolvedValue([
      video('ready', 'https://storage.example.test/trenki/videos/ready.mp4'),
      video('raw', 'https://storage.example.test/trenki/%75ploads%2Fraw.mp4'),
      video('local', '/video/local.mp4'),
      video('foreign', 'https://kinescope.io/video'),
    ]);
    const data = await (await listVideos(request('?scope=library'))).json();
    expect(data.videos.map((v: { id: string }) => v.id)).toEqual(['ready']);
  });

  it('пагинация продолжает выдачу после первых 50, без ограничения каталога 300 видео', async () => {
    mocks.findMany.mockResolvedValue(Array.from({ length: 51 }, (_, i) => video(`v-${i}`)));
    const first = await (await listVideos(request('?scope=library'))).json();
    expect(first.videos).toHaveLength(50);
    expect(first.nextCursor).toBe('v-49');
    mocks.findMany.mockResolvedValue([video('v-50')]);
    const next = await (await listVideos(request('?scope=library&cursor=v-49'))).json();
    expect(next.videos[0].id).toBe('v-50');
    expect(next.nextCursor).toBeNull();
    expect(mocks.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: { id: 'v-49' }, skip: 1 }));
  });

  it('поиск по названию и полному имени тренера применяется до пагинации', async () => {
    mocks.findMany.mockResolvedValue([]);
    await listVideos(request('?scope=library&q=Иван%20Иванов'));
    const where = mocks.findMany.mock.calls[0]![0].where;
    expect(where.AND).toEqual(expect.arrayContaining([
      expect.objectContaining({ OR: expect.arrayContaining([
        { title: { contains: 'Иван', mode: 'insensitive' } },
        { trainer: { is: { name: { contains: 'Иван', mode: 'insensitive' } } } },
      ]) }),
      expect.objectContaining({ OR: expect.arrayContaining([
        { trainer: { is: { lastName: { contains: 'Иванов', mode: 'insensitive' } } } },
      ]) }),
    ]));
  });

  it('раздел эталонов выбирает только видео с сохранённым эталоном', async () => {
    mocks.findMany.mockResolvedValue([]);
    await listVideos(request('?scope=references'));
    expect(mocks.findMany.mock.calls[0]![0].where.AND).toContainEqual({ poseReference: { isNot: null } });
  });

  it('ручная разметка блокирует ту же карточку и учитывает актуальную длительность эталона', async () => {
    mocks.loadReferenceFrames.mockResolvedValue(pack({ ...doc, durationMs: 2000 }));
    mocks.referenceUpdate.mockResolvedValue({ updatedAt: new Date('2026-10-10T10:00:00.000Z') });
    const upload = new NextRequest('https://trenki.example.test/api/admin/pose-references/platform-video/segments', {
      method: 'PUT', body: JSON.stringify({ segments: [{ startMs: 500, endMs: 3500 }] }),
    });
    const result = await saveSegments(upload, ctx);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ segments: [{ startMs: 500, endMs: 2000 }], updatedAt: '2026-10-10T10:00:00.000Z' });
    expect(mocks.queryRaw).toHaveBeenCalled();
    expect(mocks.referenceUpdate).toHaveBeenCalledWith({ where: { videoId: 'platform-video' }, data: { segments: [{ startMs: 500, endMs: 2000 }] }, select: { updatedAt: true } });
  });

  it('выбранное HTTPS-видео скачивается через admin API и эталон сохраняется к тому же Video', async () => {
    mocks.findUnique.mockResolvedValue(video('platform-video', 'https://storage.example.test/trenki/videos/ready.mp4'));
    const detail = await (await getVideo(request(), ctx)).json();
    expect(detail.sourceUrl).toBe('/api/admin/pose-references/platform-video/source');
    expect(detail.playbackUrl).toBe('https://storage.example.test/playback.mp4');
    expect(mocks.resolveVideoUrl).toHaveBeenCalledWith('s3://videos/ready.mp4');
    const bytes = new Uint8Array([1, 2, 3]);
    mocks.openObjectStream.mockResolvedValue({ body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }), contentType: 'video/mp4', contentLength: 3 });
    const source = await getSource(request(), ctx);
    expect([...new Uint8Array(await source.arrayBuffer())]).toEqual([...bytes]);
    expect(mocks.openObjectStream).toHaveBeenCalledWith('videos/ready.mp4', expect.any(AbortSignal));

    mocks.saveReferenceFrames.mockResolvedValue('s3://pose/references/platform-video.json.gz');
    mocks.upsert.mockResolvedValue({ frameCount: 2 });
    expect((await saveReference(uploadReference(detail.sourceFingerprint), ctx)).status).toBe(200);
    expect(JSON.parse(gunzipSync(mocks.saveReferenceFrames.mock.calls[0]![1]).toString())).toMatchObject({
      sourceFingerprint: repetitionSourceFingerprint('https://storage.example.test/trenki/videos/ready.mp4'),
    });
    expect(mocks.saveReferenceFrames).toHaveBeenCalledWith('platform-video', expect.any(Buffer));
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { videoId: 'platform-video' },
      create: expect.objectContaining({ videoId: 'platform-video', framesUrl: 's3://pose/references/platform-video.json.gz', frameCount: 2, createdById: 'admin-user' }),
    }));
  });
});

describe('настройки оценки рабочих отрезков', () => {
  const upload = (body: unknown) => new NextRequest('https://trenki.example.test/api/admin/pose-references/platform-video/segments', { method: 'PUT', body: JSON.stringify(body) });
  it('сохраняет профиль и допуски вместе с отрезками и возвращает новую версию', async () => {
    const currentVersion = '2026-10-10T10:00:00.000Z';
    const nextVersion = '2026-10-10T10:01:00.000Z';
    mocks.referenceFind.mockResolvedValue({ ...reference, updatedAt: new Date(currentVersion) });
    mocks.referenceUpdate.mockResolvedValue({ updatedAt: new Date(nextVersion) });
    const segments = [{ startMs: 1000, endMs: 5000, assessment: { ...assessmentPreset('arms'), toleranceDeg: 12 } }];
    const result = await saveSegments(upload({ segments, expectedUpdatedAt: currentVersion }), ctx);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ segments, updatedAt: nextVersion });
    expect(mocks.referenceUpdate.mock.calls[0]![0].data.segments).toEqual(segments);
  });
  it('отвергает некорректные правила до записи в БД', async () => {
    mocks.referenceFind.mockResolvedValue({ durationSec: 10 });
    const result = await saveSegments(upload({ segments: [{ startMs: 0, endMs: 1000, assessment: { profile: 'legs' } }] }), ctx);
    expect(result.status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.referenceUpdate).not.toHaveBeenCalled();
  });
  it('привязывает разметку повторений к исходному файлу и возвращает её после сохранения', async () => {
    mocks.referenceFind.mockResolvedValue({ ...reference, updatedAt: new Date('2026-10-10T10:00:00.000Z') });
    mocks.findUnique.mockResolvedValue(video());
    mocks.referenceUpdate.mockResolvedValue({ updatedAt: new Date('2026-10-10T10:01:00.000Z') });
    const repetitions = { targetCount: 6, sampleStartMs: 100, sampleEndMs: 1800 };
    const result = await saveSegments(upload({ expectedSourceFingerprint: sourceFingerprint, segments: [{ startMs: 0, endMs: 9000, repetitions }] }), ctx);
    expect(result.status).toBe(200);
    const response = await result.json();
    expect(response.segments[0].repetitions).toEqual({ ...repetitions, sourceFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(mocks.referenceUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { segments: response.segments } }));
  });

  it.each(['open editor', 'reopened editor'])('rejects a sample of the old source from a %s', async mode => {
    const nextVideo = video('platform-video', 's3://videos/replacement.mp4');
    const nextFingerprint = repetitionSourceFingerprint(nextVideo.videoUrl);
    const repetitions = { targetCount: 6, sampleStartMs: 100, sampleEndMs: 1800 };
    mocks.findUnique.mockResolvedValue(nextVideo);
    mocks.loadReferenceFrames.mockResolvedValue(pack({ ...doc, sourceFingerprint }));
    const response = await saveSegments(upload({
      expectedUpdatedAt: reference.updatedAt.toISOString(),
      expectedSourceFingerprint: mode === 'open editor' ? sourceFingerprint : nextFingerprint,
      segments: [{ startMs: 0, endMs: 9000, repetitions }],
    }), ctx);
    expect(response.status).toBe(409);
    expect(mocks.referenceUpdate).not.toHaveBeenCalled();
  });

  it('validates samples against the exact document duration even on older references', async () => {
    mocks.referenceFind.mockResolvedValue({ ...reference, durationSec: 100 });
    mocks.loadReferenceFrames.mockResolvedValue(pack({ ...doc, durationMs: 99980 }));
    const result = await saveSegments(upload({
      expectedSourceFingerprint: sourceFingerprint,
      segments: [{ startMs: 98000, endMs: 100000, repetitions: { targetCount: 3, sampleStartMs: 98300, sampleEndMs: 100000 } }],
    }), ctx);
    expect(result.status).toBe(400);
    expect(mocks.referenceUpdate).not.toHaveBeenCalled();
  });

  it('не накладывает устаревшие правки на заменённый эталон или изменения другого администратора', async () => {
    mocks.referenceFind.mockResolvedValue({ ...reference, updatedAt: new Date('2026-10-10T10:01:00.000Z') });
    const result = await saveSegments(upload({ segments: [{ startMs: 0, endMs: 1000 }], expectedUpdatedAt: '2026-10-10T10:00:00.000Z' }), ctx);
    expect(result.status).toBe(409);
    expect(mocks.queryRaw).toHaveBeenCalled();
    expect(mocks.referenceUpdate).not.toHaveBeenCalled();
  });
});

describe('очистка кадров после ручного анализа', () => {
  beforeEach(() => {
    mocks.saveReferenceFrames.mockResolvedValue(newFrames);
    mocks.upsert.mockResolvedValue({ frameCount: 2 });
    mocks.findUnique.mockResolvedValue({ ...video(), poseReference: reference });
    mocks.referenceByFramesUrl.mockResolvedValue(null);
  });

  it('deletes only the superseded object after publication', async () => {
    expect((await saveReference(uploadReference(sourceFingerprint), ctx)).status).toBe(200);
    expect(mocks.referenceByFramesUrl).toHaveBeenCalledWith({ where: { framesUrl: existingFrames }, select: { id: true } });
    expect(mocks.deleteS3Object.mock.calls).toEqual([[existingFrames]]);
    expect(mocks.upsert.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteS3Object.mock.invocationCallOrder[0]!);
  });

  it('cleans the rejected upload if the video changes during publication', async () => {
    mocks.findUnique.mockResolvedValueOnce(video()).mockResolvedValueOnce(video('platform-video', 's3://videos/replacement.mp4'));
    expect((await saveReference(uploadReference(sourceFingerprint), ctx)).status).toBe(409);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.deleteS3Object.mock.calls).toEqual([[newFrames]]);
  });

  it.each([false, true])('checks the database after an uncertain commit (published: %s)', async published => {
    mocks.upsert.mockRejectedValue(new Error('Connection lost'));
    mocks.referenceByFramesUrl.mockResolvedValue(published ? { id: 'published-reference' } : null);
    expect((await saveReference(uploadReference(sourceFingerprint), ctx)).status).toBe(500);
    expect(mocks.referenceByFramesUrl).toHaveBeenCalledWith({ where: { framesUrl: newFrames }, select: { id: true } });
    expect(mocks.deleteS3Object.mock.calls).toEqual(published ? [] : [[newFrames]]);
  });
});
