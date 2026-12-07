'use client';

import { createContext, useContext } from 'react';
import { usePathname } from 'next/navigation';
import { canOpenAdminPage, type AdminAccess } from '@/lib/admin-permissions';
import Link from 'next/link';

const AdminAccessContext = createContext<AdminAccess | null>(null);

export function useAdminAccess() {
  return useContext(AdminAccessContext);
}

export default function AdminAccessProvider({
  access,
  children,
}: {
  access: AdminAccess;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  return (
    <AdminAccessContext.Provider value={access}>
      {canOpenAdminPage(access, pathname) ? children : (
        <div className="p-6 text-white">
          <p>Доступ к этому разделу не выдан.</p>
          <Link className="text-brand underline" href="/admin">В админку</Link>
        </div>
      )}
    </AdminAccessContext.Provider>
  );
}
