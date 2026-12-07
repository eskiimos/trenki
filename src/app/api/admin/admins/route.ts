import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireAdminAsync } from '@/lib/admin-session';
import { hasAdminPermissions, isAdminPermission } from '@/lib/admin-permissions';

async function findUser(identifier: unknown) {
  if (typeof identifier !== 'string' || !identifier.trim()) return null;

  const value = identifier.trim();
  if (value.includes('@')) {
    return prisma.user.findUnique({ where: { email: value.toLowerCase() } });
  }
  return (await prisma.user.findUnique({ where: { id: value } }))
    ?? (await prisma.user.findUnique({ where: { telegramId: value } }));
}

export async function GET(request: NextRequest) {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;

  const admins = await prisma.user.findMany({
    where: { OR: [{ isAdmin: true }, { adminPermissions: { isEmpty: false } }] },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      username: true,
      email: true,
      isAdmin: true,
      adminPermissions: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  return NextResponse.json({ admins });
}

async function changeAccess(request: NextRequest, action: 'add' | 'edit' | 'remove') {
  const denied = await requireAdminAsync(request);
  if (denied) return denied;

  const body = await request.json().catch(() => null);
  // Старый POST без permissions назначал полный доступ.
  const permissions = action === 'add' && body?.permissions === undefined ? null : body?.permissions;
  if (action !== 'remove' && permissions !== null && (
    !Array.isArray(permissions) || permissions.length === 0 || !permissions.every(isAdminPermission)
  )) {
    return NextResponse.json({ error: 'Выбери доступные разделы или полный доступ' }, { status: 400 });
  }

  const user = await findUser(body?.identifier ?? body?.telegramId);
  if (!user || (action === 'edit' && !hasAdminPermissions(user))) {
    return NextResponse.json({ error: 'Пользователь не найден' }, { status: 404 });
  }

  const isAdmin = action !== 'remove' && permissions === null;
  const adminPermissions = action === 'remove' || isAdmin ? [] : [...new Set<string>(permissions)];
  const changed = await prisma.user.updateMany({
    where: {
      id: user.id,
      ...(action === 'add' && { isAdmin: false, adminPermissions: { isEmpty: true } }),
      ...(action === 'edit' && { OR: [{ isAdmin: true }, { adminPermissions: { isEmpty: false } }] }),
    },
    data: { isAdmin, adminPermissions },
  });

  if (!changed.count) {
    return NextResponse.json({ error: 'Доступ уже изменился. Обнови список.' }, { status: 409 });
  }
  return NextResponse.json({ success: true });
}

export async function POST(request: NextRequest) {
  return changeAccess(request, 'add');
}

export async function PATCH(request: NextRequest) {
  return changeAccess(request, 'edit');
}

export async function DELETE(request: NextRequest) {
  return changeAccess(request, 'remove');
}
