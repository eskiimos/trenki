'use client';

import { useEffect, useState } from 'react';
import { AdminPage, PageHeader, SectionTitle, AdminCard, AdminButton, EmptyState, inputStyle } from '@/components/admin/ui';
import { ShieldCheck, UserPlus, UserMinus, Users, Pencil } from 'lucide-react';
import { ADMIN_PERMISSIONS, isAdminPermission, type AdminPermission } from '@/lib/admin-permissions';

interface Admin {
  id: string;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  email: string | null;
  isAdmin: boolean;
  adminPermissions: string[];
}

function PermissionFields({ value, onChange }: {
  value: AdminPermission[] | null;
  onChange: (permissions: AdminPermission[] | null) => void;
}) {
  return (
    <fieldset className="my-4 space-y-3">
      <legend className="mb-2 text-sm font-bold">Права доступа</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 accent-lime-400" checked={value === null}
          onChange={(event) => onChange(event.target.checked ? null : [])} />
        Полный доступ
      </label>
      {value !== null && (
        <div className="grid gap-2 sm:grid-cols-2">
          {Object.entries(ADMIN_PERMISSIONS).map(([key, title]) => {
            const permission = key as AdminPermission;
            return (
              <label key={permission} className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 shrink-0 accent-lime-400"
                  checked={value.includes(permission)}
                  onChange={(event) => onChange(event.target.checked
                    ? [...value, permission]
                    : value.filter((item) => item !== permission))} />
                {title}
              </label>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}

export default function AdminsPage() {
  const [admins, setAdmins] = useState<Admin[]>([]);
  const [loading, setLoading] = useState(true);
  const [identifier, setIdentifier] = useState('');
  const [newPermissions, setNewPermissions] = useState<AdminPermission[] | null>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editPermissions, setEditPermissions] = useState<AdminPermission[] | null>([]);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const fetchAdmins = async () => {
    try {
      const res = await fetch('/api/admin/admins', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const data = await res.json();
      setAdmins(data.admins);
    } catch {
      setFeedback({ ok: false, message: 'Не удалось загрузить список администраторов' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void fetchAdmins(); }, []);

  const save = async (method: 'POST' | 'PATCH' | 'DELETE', id: string, permissions?: AdminPermission[] | null) => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/admins', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: id, permissions }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ ok: false, message: data.error || 'Не удалось изменить права' });
        return;
      }
      setFeedback({ ok: true, message: method === 'DELETE' ? 'Права сняты' : 'Права сохранены' });
      if (method === 'POST') {
        setIdentifier('');
        setNewPermissions([]);
      }
      if (method !== 'POST') setEditing(null);
      await fetchAdmins();
    } catch {
      setFeedback({ ok: false, message: 'Ошибка сети' });
    } finally {
      setSaving(false);
    }
  };

  const canAdd = !saving && Boolean(identifier.trim()) && newPermissions?.length !== 0;

  return (
    <AdminPage width="narrow">
      <PageHeader title="Администраторы" icon={ShieldCheck} backHref="/admin" />
      <AdminCard style={{ marginBottom: 16 }}>
        <SectionTitle icon={UserPlus}>Выдать доступ</SectionTitle>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (canAdd) void save('POST', identifier.trim(), newPermissions);
        }}>
          <label className="block text-sm">
            Email или User ID
            <input type="text" value={identifier} onChange={(event) => setIdentifier(event.target.value)}
              placeholder="Зарегистрированный пользователь" style={{ ...inputStyle, marginTop: 6 }} />
          </label>
          <PermissionFields value={newPermissions} onChange={setNewPermissions} />
          <AdminButton type="submit" disabled={!canAdd} icon={UserPlus}>Выдать доступ</AdminButton>
        </form>
      </AdminCard>

      {feedback && (
        <div className="mb-4" role="status">
          <AdminCard tone={feedback.ok ? 'accent' : 'danger'}>{feedback.message}</AdminCard>
        </div>
      )}

      <SectionTitle icon={Users}>Текущие администраторы ({admins.length})</SectionTitle>
      <AdminCard style={{ padding: 0 }}>
        {loading ? (
          <p className="p-4 text-sm text-muted" role="status">Загружаем администраторов…</p>
        ) : admins.length === 0 ? (
          <EmptyState icon={ShieldCheck} title="Нет администраторов" hint="Выдай доступ зарегистрированному пользователю" />
        ) : (
          <ul className="divide-y divide-white/10">
            {admins.map((admin) => {
              const permissions = admin.adminPermissions.filter(isAdminPermission);
              return (
                <li key={admin.id} className="p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-bold">
                        {[admin.firstName, admin.lastName].filter(Boolean).join(' ') || admin.username || 'Без имени'}
                      </div>
                      <div className="break-all font-mono text-xs text-muted">{admin.email ?? admin.id}</div>
                      <p className="mt-1 text-xs text-muted">
                        {admin.isAdmin ? 'Полный доступ' : permissions.map((permission) => ADMIN_PERMISSIONS[permission]).join(', ')}
                      </p>
                    </div>
                    {editing !== admin.id && (
                      <div className="flex flex-wrap gap-2">
                        <AdminButton tone="secondary" size="sm" icon={Pencil} disabled={saving}
                          onClick={() => {
                            setEditing(admin.id);
                            setEditPermissions(admin.isAdmin ? null : permissions);
                          }}>
                          Изменить права
                        </AdminButton>
                        <AdminButton tone="danger" size="sm" icon={UserMinus} disabled={saving}
                          onClick={() => {
                            if (confirm('Снять права администратора?')) void save('DELETE', admin.id);
                          }}>
                          Снять права
                        </AdminButton>
                      </div>
                    )}
                  </div>
                  {editing === admin.id && (
                    <form onSubmit={(event) => {
                      event.preventDefault();
                      if (!saving && editPermissions?.length !== 0) void save('PATCH', admin.id, editPermissions);
                    }}>
                      <PermissionFields value={editPermissions} onChange={setEditPermissions} />
                      <div className="flex flex-wrap gap-2">
                        <AdminButton type="submit" size="sm" disabled={saving || editPermissions?.length === 0}>Сохранить</AdminButton>
                        <AdminButton type="button" size="sm" tone="secondary" disabled={saving}
                          onClick={() => setEditing(null)}>Отмена</AdminButton>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </AdminCard>
    </AdminPage>
  );
}
