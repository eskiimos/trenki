import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { getAdminAccessRSC } from '@/lib/admin-session';
import { canOpenAdminPage } from '@/lib/admin-permissions';
import AdminAccessProvider from '@/components/admin/access';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = (await headers()).get('x-pathname') ?? '/admin';
  if (pathname !== '/admin/login') {
    const access = await getAdminAccessRSC();
    if (!access) redirect('/admin/login');
    if (!canOpenAdminPage(access, pathname)) redirect('/admin');
    children = <AdminAccessProvider access={access}>{children}</AdminAccessProvider>;
  }

  return (
    <div className="admin-layout" style={{ background: 'var(--color-night)' }}>
      {children}
    </div>
  );
}
