import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import crypto from 'crypto';
import { prisma } from '@/lib/prisma';
import { getSessionFromRequest, verifySession, SESSION_COOKIE_NAME } from '@/lib/session';
import { ADMIN_COOKIE_NAME } from '@/lib/admin-cookie';
import { adminApiPermission, canAccessAdmin, hasAdminPermissions, type AdminAccess } from '@/lib/admin-permissions';

const SESSION_TOKEN_BYTES = 32;
const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 7; // 7 дней

// Re-export для обратной совместимости (старые импорты из admin-session)
export { ADMIN_COOKIE_NAME };
export const ADMIN_SESSION_DURATION_MS = SESSION_DURATION_MS;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Создаёт новую admin-сессию. Возвращает RAW-токен (его кладём в cookie).
 * В БД хранится только sha256(token).
 */
export async function generateAdminSessionToken(): Promise<string> {
  const token = crypto.randomBytes(SESSION_TOKEN_BYTES).toString('hex');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  await prisma.adminSession.create({
    data: { tokenHash, expiresAt },
  });
  return token;
}

export async function destroyAdminSession(token: string): Promise<void> {
  if (!token) return;
  const tokenHash = hashToken(token);
  await prisma.adminSession.deleteMany({ where: { tokenHash } });
}

/**
 * Проверяет токен, заодно продлевает `lastSeenAt` (sliding session).
 * Истёкшие сессии удаляются на лету.
 */
export async function validateAdminSessionToken(token: string | undefined | null): Promise<boolean> {
  if (!token) return false;
  const tokenHash = hashToken(token);
  const session = await prisma.adminSession.findUnique({ where: { tokenHash } });
  if (!session) return false;
  if (session.expiresAt.getTime() <= Date.now()) {
    await prisma.adminSession.deleteMany({ where: { tokenHash } });
    return false;
  }
  // Sliding expiry: при каждом валидном обращении сдвигаем дедлайн.
  await prisma.adminSession.update({
    where: { tokenHash },
    data: {
      lastSeenAt: new Date(),
      expiresAt: new Date(Date.now() + SESSION_DURATION_MS),
    },
  });
  return true;
}

/**
 * Точечная очистка протухших сессий. Безопасно вызывать редко (например, при логине).
 */
export async function cleanupExpiredAdminSessions(): Promise<void> {
  await prisma.adminSession.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
}

const FULL_ACCESS: AdminAccess = { isAdmin: true, adminPermissions: [] };

async function getAccountAdminAccess(userId: string): Promise<AdminAccess | null> {
  const access = await prisma.user.findUnique({
    where: { id: userId },
    select: { isAdmin: true, adminPermissions: true },
  });
  return hasAdminPermissions(access) ? access : null;
}

/** Проверяет право на конкретный API. Маршруты без делегируемого права требуют полный доступ. */
export async function requireAdminAsync(request: NextRequest): Promise<NextResponse | null> {
  try {
    const adminToken = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
    if (await validateAdminSessionToken(adminToken)) return null;

    const session = await getSessionFromRequest(request);
    const access = session?.uid ? await getAccountAdminAccess(session.uid) : null;
    if (canAccessAdmin(access, adminApiPermission(request.nextUrl.pathname))) return null;
    if (access) return NextResponse.json({ error: 'Доступ к разделу не выдан' }, { status: 403 });
  } catch (error) {
    console.error('requireAdminAsync: failed to verify access', error);
  }
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}

export async function getAdminAccessRSC(): Promise<AdminAccess | null> {
  try {
    const cookieStore = await cookies();
    if (await validateAdminSessionToken(cookieStore.get(ADMIN_COOKIE_NAME)?.value)) return FULL_ACCESS;

    const sessionToken = cookieStore.get(SESSION_COOKIE_NAME)?.value;
    const session = sessionToken ? await verifySession(sessionToken) : null;
    return session?.uid ? await getAccountAdminAccess(session.uid) : null;
  } catch (error) {
    console.error('getAdminAccessRSC: failed to verify access', error);
    return null;
  }
}

/**
 * Требует залогиненного пользователя (через JWT-сессию) ИЛИ admin-сессию.
 * Используется для эндпоинтов, которыми пользуются обычные пользователи (аватар и т.п.).
 */
export async function requireUserOrAdmin(request: NextRequest): Promise<NextResponse | null> {
  const adminToken = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (adminToken && (await validateAdminSessionToken(adminToken))) return null;

  const session = await getSessionFromRequest(request);
  if (session?.uid) return null;

  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
}
