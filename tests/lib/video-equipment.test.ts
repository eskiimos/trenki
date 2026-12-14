import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { equipmentKey, equipmentNames } from '@/lib/video-equipment';

const db = vi.hoisted(() => ({
  guard: vi.fn(), custom: vi.fn(), existing: vi.fn(), upsert: vi.fn(),
  createVideo: vi.fn(), updateVideo: vi.fn(), findVideo: vi.fn(),
}));
vi.mock('@/lib/admin-session', () => ({ requireAdminAsync: db.guard }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    appSetting: { findMany: db.custom, upsert: db.upsert },
    $queryRaw: db.existing,
    $transaction: (fn: (tx: object) => unknown) => fn({
      video: { create: db.createVideo }, videoTrainer: { createMany: vi.fn() },
    }),
    video: { findUnique: db.findVideo, updateMany: db.updateVideo, findUniqueOrThrow: db.findVideo },
    videoTrainer: { upsert: vi.fn() },
    mediaJob: { updateMany: vi.fn() },
  },
}));
vi.mock('@/lib/media/worker', () => ({ kickMediaWorker: vi.fn() }));
vi.mock('@/lib/s3', () => ({ isOwnStorageUrl: () => false, isS3Url: () => false }));

import { GET, POST } from '@/app/api/admin/equipment/route';
import { POST as createVideo } from '@/app/api/videos/route';
import { PUT as editVideo } from '@/app/api/videos/[id]/route';

const url = 'https://trenki.test/api/admin/equipment';
const add = (name: unknown) => POST(new NextRequest(url, { method: 'POST', body: JSON.stringify({ name }) }));
const video = {
  title: 'Техника', trainerId: 'trainer', videoUrl: 'https://media.test/v.mp4',
  category: 'SKATING', difficulty: 'BEGINNER', duration: 60,
};
const request = (method: string, equipment?: unknown) => new NextRequest('https://trenki.test/api/videos', {
  method, body: JSON.stringify({ ...video, equipment }),
});
const context = { params: Promise.resolve({ id: 'video' }) };

beforeEach(() => {
  vi.resetAllMocks();
  db.guard.mockResolvedValue(null);
  db.createVideo.mockResolvedValue({ ...video, id: 'video' });
  db.findVideo.mockResolvedValue(video);
  db.updateVideo.mockResolvedValue({ count: 1 });
});

describe('shared video equipment', () => {
  it('combines the starter list, custom equipment and existing video names without duplicates', async () => {
    db.custom.mockResolvedValue([{ value: 'Петли TRX' }]);
    db.existing.mockResolvedValue(['мячик', 'МЯЧ', 'теннисный  мячик', 'петли trx', '2 шайбы', '3 шайбы', ''].map(name => ({ name })));
    const { items } = await (await GET(new NextRequest(url))).json();
    expect(items).toEqual(expect.arrayContaining(['Мяч', 'Теннисный мяч', 'Петли TRX', 'Клюшка', '2 шайбы', '3 шайбы']));
    expect(items).not.toContain('');
    expect(new Set(items.map(equipmentKey)).size).toBe(items.length);
    expect(db.custom.mock.calls[0][0].where.key.startsWith).toBe('video.equipment.');
  });

  it('groups old spellings across videos for the exact-match filter without merging different balls', () => {
    const labels = new Map<string, string>();
    expect(equipmentNames(['Тяжёлый мячик', 'Мяч', 'теннисный МЯЧИК'], labels))
      .toEqual(['Тяжёлый мяч', 'Мяч', 'Теннисный мяч']);
    expect(equipmentNames([' тяжелый   МЯЧ ', 'ТЯЖЁЛЫЙ МЯЧИК'], labels)).toEqual(['Тяжёлый мяч']);
  });

  it('uses the same unique key on duplicate creation and returns the stored spelling', async () => {
    db.upsert.mockResolvedValue({ value: 'Петли TRX' });
    const results = await Promise.all([add('  петли TRX '), add('ПЕТЛИ   trx')]);
    expect(await Promise.all(results.map(r => r.json()))).toEqual([{ name: 'Петли TRX' }, { name: 'Петли TRX' }]);
    for (const [args] of db.upsert.mock.calls) {
      expect(args.where.key).toBe('video.equipment.петли trx');
      expect(args.update).not.toHaveProperty('value');
    }
  });

  it.each([null, '   ', 42, 'мяч, шайба', 'мяч;шайба', 'а'.repeat(81), '...\0'])('rejects invalid additions %j', async name => {
    expect((await add(name)).status).toBe(400);
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it('checks access before reading or writing equipment', async () => {
    db.guard.mockResolvedValue(NextResponse.json({}, { status: 403 }));
    expect((await GET(new NextRequest(url))).status).toBe(403);
    expect((await add('Фишка')).status).toBe(403);
    expect(db.existing).not.toHaveBeenCalled();
    expect(db.custom).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
  });
});

describe('video equipment writes', () => {
  it('keeps selection order and deduplicates on both upload and edit', async () => {
    const items = ['  мячик ', 'Петли TRX', 'МЯЧ', 'теннисный мячик'];
    const expected = ['Мяч', 'Петли TRX', 'Теннисный мяч'];
    expect((await createVideo(request('POST', items))).status).toBe(200);
    expect(db.createVideo.mock.calls[0][0].data.equipment).toEqual(expected);
    expect((await editVideo(request('PUT', items), context)).status).toBe(200);
    expect(db.updateVideo.mock.calls[0][0].data.equipment).toEqual(expected);
  });

  it('distinguishes removing every selection from omitting the field on edit', async () => {
    await editVideo(request('PUT', []), context);
    await editVideo(request('PUT'), context);
    expect(db.updateVideo.mock.calls[0][0].data.equipment).toEqual([]);
    expect(db.updateVideo.mock.calls[1][0].data.equipment).toBeUndefined();
  });

  it('rejects malformed lists before changing videos', async () => {
    expect((await createVideo(request('POST', 'Мяч, клюшка'))).status).toBe(400);
    expect((await editVideo(request('PUT', ['Мяч', 12]), context)).status).toBe(400);
    expect(db.createVideo).not.toHaveBeenCalled();
    expect(db.updateVideo).not.toHaveBeenCalled();
  });
});
