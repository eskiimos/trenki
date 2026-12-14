export const ADMIN_PERMISSIONS = {
  content: 'Видео, треньки и тренировочные модули',
  trainers: 'Профили тренеров',
  pose: 'Эталоны движений',
  moderation: 'Отзывы и комментарии',
  analytics: 'Статистика',
  notifications: 'Уведомления и напоминания',
  referrals: 'Реферальные каналы и приглашения',
} as const;

export type AdminPermission = keyof typeof ADMIN_PERMISSIONS;
export type AdminAccess = { isAdmin: boolean; adminPermissions: readonly string[] };

const PAGE_PERMISSIONS: Partial<Record<string, AdminPermission>> = {
  videos: 'content',
  shorts: 'content',
  'training-modules': 'content',
  'content-check': 'content',
  trainers: 'trainers',
  pose: 'pose',
  reviews: 'moderation',
  comments: 'moderation',
  stats: 'analytics',
  notifications: 'notifications',
  reminders: 'notifications',
  'push-texts': 'notifications',
  referrals: 'referrals',
  'invite-codes': 'referrals',
};

const API_PERMISSIONS: Partial<Record<string, AdminPermission>> = {
  equipment: 'content',
  shorts: 'content',
  'content-check': 'content',
  'media-jobs': 'content',
  s3: 'content',
  'pose-jobs': 'pose',
  'pose-references': 'pose',
  comments: 'moderation',
  reviews: 'moderation',
  stats: 'analytics',
  reminders: 'notifications',
  'push-templates': 'notifications',
  referrals: 'referrals',
  'invite-codes': 'referrals',
};

export function isAdminPermission(value: unknown): value is AdminPermission {
  return typeof value === 'string' && Object.hasOwn(ADMIN_PERMISSIONS, value);
}

export function canAccessAdmin(access: AdminAccess | null, permission?: AdminPermission) {
  return Boolean(access?.isAdmin || (permission && access?.adminPermissions.includes(permission)));
}

export function hasAdminPermissions(access: AdminAccess | null) {
  return Boolean(access?.isAdmin || access?.adminPermissions.some(isAdminPermission));
}

export function canOpenAdminPage(access: AdminAccess | null, pathname: string) {
  const section = pathname.split('/')[2];
  return section ? canAccessAdmin(access, PAGE_PERMISSIONS[section]) : hasAdminPermissions(access);
}

export function adminApiPermission(pathname: string): AdminPermission | undefined {
  const [, , section, resource, action] = pathname.split('/');
  switch (section) {
    case 'admin':
      return API_PERMISSIONS[resource];
    case 'shorts':
      return action === 'comments' ? 'moderation' : 'content';
    case 'videos':
      return action === 'notify' ? 'notifications' : 'content';
    case 'upload':
      return resource ? undefined : 'content';
    case 'training':
      return resource === 'modules' ? 'content' : undefined;
    case 'trainers':
      return 'trainers';
    case 'push':
      return resource === 'send' ? 'notifications' : undefined;
  }
}
