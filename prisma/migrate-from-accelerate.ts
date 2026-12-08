/**
 * Скрипт миграции данных из Prisma Accelerate -> новая БД reg.ru
 * Запуск: npx tsx prisma/migrate-from-accelerate.ts
 */
import { PrismaClient } from '../src/generated/prisma';
import { withAccelerate } from '@prisma/extension-accelerate';
import { createPrismaClient } from '../src/lib/prisma-client.cjs';

const { OLD_DB_URL, NEW_DB_URL } = process.env;
if (!OLD_DB_URL || !NEW_DB_URL) {
  throw new Error('Для переноса данных задайте OLD_DB_URL и NEW_DB_URL');
}

const oldPrisma = new PrismaClient({ accelerateUrl: OLD_DB_URL }).$extends(
  withAccelerate()
) as unknown as PrismaClient;

const newPrisma = createPrismaClient(NEW_DB_URL);

async function main() {
  console.log('🚀 Начинаем миграцию данных из Prisma Accelerate -> reg.ru\n');

  // ── Тренеры ──────────────────────────────────────────────────────────────
  const trainers = await oldPrisma.trainer.findMany();
  console.log(`📦 Тренеры: ${trainers.length}`);
  for (const t of trainers) {
    await newPrisma.trainer.upsert({
      where: { id: t.id },
      update: t,
      create: t,
    });
  }
  console.log('✅ Тренеры импортированы\n');

  // ── Теги ─────────────────────────────────────────────────────────────────
  const tags = await oldPrisma.tag.findMany();
  console.log(`📦 Теги: ${tags.length}`);
  for (const tag of tags) {
    await newPrisma.tag.upsert({
      where: { id: tag.id },
      update: tag,
      create: tag,
    });
  }
  console.log('✅ Теги импортированы\n');

  // ── Видео ─────────────────────────────────────────────────────────────────
  const videos = await oldPrisma.video.findMany();
  console.log(`📦 Видео: ${videos.length}`);
  for (const v of videos) {
    await newPrisma.video.upsert({
      where: { id: v.id },
      update: v,
      create: v,
    });
  }
  console.log('✅ Видео импортированы\n');

  // ── Тренировочные модули ──────────────────────────────────────────────────
  const modules = await oldPrisma.trainingModule.findMany();
  console.log(`📦 Тренировочные модули: ${modules.length}`);
  for (const m of modules) {
    await newPrisma.trainingModule.upsert({
      where: { id: m.id },
      update: m,
      create: m,
    });
  }
  console.log('✅ Модули импортированы\n');

  // ── Шортсы ────────────────────────────────────────────────────────────────
  const shorts = await oldPrisma.short.findMany();
  console.log(`📦 Шортсы: ${shorts.length}`);
  for (const s of shorts) {
    await newPrisma.short.upsert({
      where: { id: s.id },
      update: s,
      create: s,
    });
  }
  console.log('✅ Шортсы импортированы\n');

  // ── Пользователи ─────────────────────────────────────────────────────────
  const users = await oldPrisma.user.findMany();
  console.log(`📦 Пользователи: ${users.length}`);
  for (const u of users) {
    await newPrisma.user.upsert({
      where: { telegramId: u.telegramId },
      update: u,
      create: u,
    });
  }
  console.log('✅ Пользователи импортированы\n');

  // ── Профили ──────────────────────────────────────────────────────────────
  const profiles = await oldPrisma.profile.findMany();
  console.log(`📦 Профили: ${profiles.length}`);
  for (const p of profiles) {
    await newPrisma.profile.upsert({
      where: { userId: p.userId },
      update: p,
      create: p,
    });
  }
  console.log('✅ Профили импортированы\n');

  // ── Итог ──────────────────────────────────────────────────────────────────
  const counts = {
    trainers: await newPrisma.trainer.count(),
    tags: await newPrisma.tag.count(),
    videos: await newPrisma.video.count(),
    shorts: await newPrisma.short.count(),
    modules: await newPrisma.trainingModule.count(),
    users: await newPrisma.user.count(),
    profiles: await newPrisma.profile.count(),
  };
  console.log('🎉 Миграция завершена! Данные в новой БД:');
  console.table(counts);

  await (oldPrisma as unknown as { $disconnect: () => Promise<void> }).$disconnect();
  await newPrisma.$disconnect();
}

main().catch((e) => {
  console.error('❌ Ошибка:', e);
  process.exit(1);
});
