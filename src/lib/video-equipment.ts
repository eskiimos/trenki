// Эти позиции доступны и в пустом каталоге. Уточнения и количество в старых
// названиях сохраняем: «2 шайбы» и «3 шайбы» — разные требования к занятию.
export const COMMON_EQUIPMENT = [
  'Клюшка', 'Шарик для дриблинга', 'Коврик для йоги', 'Резинка',
  'Теннисный мяч', 'Мяч', 'Шайба', 'Гантели', 'Фишки',
];

function cleanName(raw: string): string {
  return raw.normalize().trim().replace(/\s+/g, ' ')
    .replace(/(^|[^\p{L}\p{N}])мячик(?=$|[^\p{L}\p{N}])/giu, '$1мяч');
}

export function equipmentKey(raw: string): string {
  return cleanName(raw).toLowerCase().replace(/ё/g, 'е');
}

const commonNames = new Map(COMMON_EQUIPMENT.map(name => [equipmentKey(name), name]));

export function equipmentName(raw: string): string {
  const name = cleanName(raw);
  return commonNames.get(equipmentKey(name)) ?? name.charAt(0).toUpperCase() + name.slice(1);
}

// Сохраняем порядок выбора и регистр аббревиатур (например, TRX).
export function equipmentNames(items: readonly string[], labels = new Map<string, string>()): string[] {
  const names = new Set<string>();
  for (const item of items) {
    const key = equipmentKey(item);
    if (!key) continue;
    const name = labels.get(key) ?? equipmentName(item);
    labels.set(key, name);
    names.add(name);
  }
  return [...names];
}

export function equipmentNameError(name: string): string | null {
  if (!name || !/[\p{L}\p{N}]/u.test(name)) return 'Введите название инвентаря';
  if (name.length > 80) return 'Название должно быть не длиннее 80 символов';
  if (/[,;\n\r]/.test(name)) return 'Добавляйте по одному предмету за раз';
  if (name.includes('\0')) return 'Недопустимый символ в названии';
  return null;
}

// Совместимость с ранее сохранёнными названиями, в том числе составными.
export function isEquipmentList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && !item.includes('\0'));
}
