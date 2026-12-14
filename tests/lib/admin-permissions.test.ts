import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { canOpenAdminPage, type AdminAccess } from '@/lib/admin-permissions';

const user = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: user } } }));
vi.mock('@/lib/session', () => ({ getSessionFromRequest: async () => ({ uid: 'editor' }) }));
import { requireAdminAsync } from '@/lib/admin-session';

const editor: AdminAccess = { isAdmin: false, adminPermissions: ['content'] };

describe('delegated administration', () => {
  it('shows assigned sections and blocks admin and billing pages', () => {
    expect(canOpenAdminPage(editor, '/admin')).toBe(true);
    expect(canOpenAdminPage(editor, '/admin/videos')).toBe(true);
    expect(canOpenAdminPage(editor, '/admin/pose/test/video')).toBe(false);
    expect(canOpenAdminPage(editor, '/admin/admins')).toBe(false);
    expect(canOpenAdminPage(editor, '/admin/payments')).toBe(false);
  });

  it('checks delegated rights on the server for admin and shared routes', async () => {
    user.mockResolvedValue(editor);
    const check = (path: string) => requireAdminAsync(new NextRequest(`https://trenki.test${path}`));
    expect(await check('/api/admin/shorts')).toBeNull();
    expect(await check('/api/admin/equipment')).toBeNull();
    expect(await check('/api/videos/video/tags')).toBeNull();
    expect((await check('/api/videos/video/notify'))?.status).toBe(403);
    expect((await check('/api/admin/admins'))?.status).toBe(403);
    expect((await check('/api/admin/payments/order/refund'))?.status).toBe(403);
    user.mockResolvedValue({ isAdmin: false, adminPermissions: ['pose'] });
    expect((await check('/api/admin/equipment'))?.status).toBe(403);
    user.mockResolvedValue({ isAdmin: true, adminPermissions: [] });
    expect(await check('/api/admin/admins')).toBeNull();
  });
});
