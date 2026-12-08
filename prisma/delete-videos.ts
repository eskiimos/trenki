import { createPrismaClient } from '../src/lib/prisma-client.cjs';

const prisma = createPrismaClient();

async function main() {
  console.log('Удаляем все видео из базы данных...');

  const result = await prisma.video.deleteMany({});

  console.log(`Удалено ${result.count} видео`);
}

main()
  .catch((e) => {
    console.error('Ошибка при удалении видео:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
