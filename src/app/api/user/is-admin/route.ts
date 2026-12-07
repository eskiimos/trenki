import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { getSessionUserId } from '@/lib/auth-server';
import { hasAdminPermissions } from '@/lib/admin-permissions';

export async function GET(request: NextRequest) {
  try {
    const userId = await getSessionUserId(request);
    if (!userId) {
      return NextResponse.json({ isAdmin: false, isTester: false, hasAdminAccess: false });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { isAdmin: true, isTester: true, adminPermissions: true },
    });

    return NextResponse.json({
      isAdmin: user?.isAdmin ?? false,
      hasAdminAccess: hasAdminPermissions(user),
      isTester: user?.isTester ?? false,
    });
  } catch {
    return NextResponse.json({ isAdmin: false, isTester: false, hasAdminAccess: false });
  }
}
