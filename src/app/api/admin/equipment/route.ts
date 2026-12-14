import { NextRequest, NextResponse } from 'next/server';
import { requireAdminAsync } from '@/lib/admin-session';
import { prisma } from '@/lib/prisma';
import { COMMON_EQUIPMENT, equipmentKey, equipmentName, equipmentNameError, equipmentNames } from '@/lib/video-equipment';

// Отдельный ключ на позицию: два редактора могут пополнять список одновременно.
// Добавленные вручную названия остаются и после удаления видео.
const PREFIX = 'video.equipment.';

export async function GET(request: NextRequest) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;

  const [custom, existing] = await Promise.all([
    prisma.appSetting.findMany({
      where: { key: { startsWith: PREFIX } },
      select: { value: true },
    }),
    // Учитываем и неопубликованные видео. Сами карточки не загружаем.
    prisma.$queryRaw<{ name: string }[]>`
      SELECT DISTINCT name FROM videos, unnest(equipment) AS items(name)
      WHERE name IS NOT NULL
      ORDER BY name
    `,
  ]);
  const items = equipmentNames([...COMMON_EQUIPMENT, ...custom.map(row => row.value), ...existing.map(row => row.name)]);
  return NextResponse.json({ items: items.sort((a, b) => a.localeCompare(b, 'ru', { numeric: true })) });
}

export async function POST(request: NextRequest) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;

  const body = await request.json().catch(() => null);
  const raw = typeof body?.name === 'string' ? body.name.trim() : '';
  const error = equipmentNameError(raw);
  if (error) return NextResponse.json({ error }, { status: 400 });

  const key = PREFIX + equipmentKey(raw);
  const name = equipmentName(raw);
  const row = await prisma.appSetting.upsert({
    where: { key },
    create: { key, value: name },
    // Непустой update позволяет Prisma использовать ON CONFLICT без перезаписи названия.
    update: { key },
    select: { value: true },
  });
  return NextResponse.json({ name: row.value });
}
