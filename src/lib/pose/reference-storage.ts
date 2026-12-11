import { randomUUID } from 'node:crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { gunzipSync } from 'node:zlib';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/logger';
import { MAX_REFERENCE_JSON_BYTES, validateReferenceDoc, type PoseReferenceDoc } from './reference';
import { deletePoseFrames, isPoseStorageConfigured, loadPoseFrames, savePoseFrames } from '@/lib/pose-storage';

// Хранение кадров эталона — в нашем S3 закрытым объектом (pose/references/…),
// не в БД (CLAUDE.md). Без S3 в разработке — файл в .pose-dev/ (для локальной
// проверки), в проде — честная ошибка.

const DEV_DIR = path.join(process.cwd(), '.pose-dev');
const DEV_PREFIX = 'dev:';

export class PoseStorageNotConfigured extends Error {}

function devAllowed(): boolean {
  return process.env.NODE_ENV !== 'production';
}

export async function saveReferenceFrames(videoId: string, gzip: Buffer): Promise<string> {
  // A new document must never overwrite the frames used by an earlier metadata version.
  const key = videoId + '-' + randomUUID();
  if (isPoseStorageConfigured()) return savePoseFrames('references', key, gzip);
  if (!devAllowed()) throw new PoseStorageNotConfigured('S3 не настроен');
  await fs.mkdir(DEV_DIR, { recursive: true });
  const name = `${key.replace(/[^a-zA-Z0-9_-]/g, '')}.json.gz`;
  await fs.writeFile(path.join(DEV_DIR, name), gzip);
  return `${DEV_PREFIX}${name}`;
}

export async function loadReferenceFrames(framesUrl: string): Promise<Buffer> {
  if (framesUrl.startsWith(DEV_PREFIX)) {
    if (!devAllowed()) throw new PoseStorageNotConfigured('dev-файл в проде');
    return fs.readFile(path.join(DEV_DIR, path.basename(framesUrl.slice(DEV_PREFIX.length))));
  }
  return loadPoseFrames(framesUrl);
}


export function decodeReferenceFrames(gzip: Buffer): PoseReferenceDoc {
  const doc = JSON.parse(gunzipSync(gzip, { maxOutputLength: MAX_REFERENCE_JSON_BYTES }).toString('utf8'));
  const invalid = validateReferenceDoc(doc);
  if (invalid) throw new Error(invalid);
  return doc;
}

export async function removeUnreferencedReferenceFrames(videoId: string, framesUrl: string | null | undefined) {
  if (!framesUrl) return;
  const isDev = devAllowed() && framesUrl.startsWith(DEV_PREFIX);
  if (!isDev && !framesUrl.startsWith('s3://pose/references/')) return;
  try {
    const referenced = await prisma.$transaction(async tx => {
      // Serialize with the writer even if it lost its connection while committing.
      await tx.$queryRaw`SELECT id FROM videos WHERE id = ${videoId} FOR UPDATE`;
      return tx.poseReference.findFirst({ where: { framesUrl }, select: { id: true } });
    });
    if (referenced) return;
    if (isDev) {
      await fs.rm(path.join(DEV_DIR, path.basename(framesUrl.slice(DEV_PREFIX.length))), { force: true });
    } else await deletePoseFrames(framesUrl);
  } catch (error) {
    logger.error('pose reference cleanup failed', error, { videoId });
  }
}
