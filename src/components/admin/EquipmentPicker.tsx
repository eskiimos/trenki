'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Plus, Search, X } from 'lucide-react';
import { AdminButton, inputStyle, labelStyle } from '@/components/admin/ui';
import {
  COMMON_EQUIPMENT, equipmentKey, equipmentName, equipmentNameError, equipmentNames, isEquipmentList,
} from '@/lib/video-equipment';

type Props = {
  selected: string[];
  onChange: (selection: string[]) => void;
  onAdd: (name: string) => Promise<string>;
  adding: boolean;
  disabled: boolean;
};

export function EquipmentPicker({ selected, onChange, onAdd, adding, disabled }: Props) {
  const [items, setItems] = useState<string[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [addError, setAddError] = useState(false);

  useEffect(() => {
    if (status !== 'loading') return;
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch('/api/admin/equipment', { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (!isEquipmentList(data.items)) throw new Error();
        setItems(data.items);
        setStatus('ready');
      } catch {
        if (!controller.signal.aborted) setStatus('error');
      }
    }
    void load();
    return () => controller.abort();
  }, [status]);

  const raw = query.trim();
  const key = equipmentKey(raw);
  const selectedKeys = new Set(selected.map(equipmentKey));
  const matches = items.filter(name => equipmentKey(name).includes(key));
  const exact = matches.find(name => equipmentKey(name) === key);
  const choices = (key || expanded ? matches : COMMON_EQUIPMENT)
    .filter(name => !selectedKeys.has(equipmentKey(name)));
  const canCreate = raw && !exact && !selectedKeys.has(key);
  const invalid = canCreate && equipmentNameError(raw);

  function select(name: string) {
    onChange([...selected, name]);
    setQuery('');
    setAddError(false);
  }

  async function create() {
    if (!canCreate || invalid || adding || disabled || status !== 'ready') return;
    setAddError(false);
    try {
      const name = await onAdd(raw);
      setItems(prev => equipmentNames([name, ...prev]));
      setQuery('');
    } catch {
      setAddError(true);
    }
  }

  return (
    <fieldset className="md:col-span-2 min-w-0" disabled={disabled || adding}>
      <legend style={labelStyle}>Инвентарь{selected.length > 0 && ` · ${selected.length}`}</legend>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-3">
          {selected.map(name => (
            <AdminButton
              type="button" key={name} tone="secondary" aria-label={`Убрать ${name}`}
              style={{
                maxWidth: '100%', padding: '8px 14px', color: 'var(--color-brand)',
                background: 'var(--lime-subtle)', borderColor: 'var(--border-lime)',
              }}
              onClick={() => onChange(selected.filter(item => item !== name))}
            >
              <span className="break-words min-w-0">{name}</span>
              <X size={16} className="shrink-0" aria-hidden />
            </AdminButton>
          ))}
        </div>
      )}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2" color="var(--color-muted)" size={18} aria-hidden />
        <input
          type="search" aria-label="Поиск или добавление инвентаря" placeholder="Поиск или новое название"
          value={query} style={{ ...inputStyle, paddingLeft: 40, fontSize: 16 }}
          onChange={event => { setQuery(event.target.value); setAddError(false); }}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (exact && !selectedKeys.has(key)) select(exact);
          }}
        />
      </div>
      <p className="mt-1 mb-2 text-sm" style={{ color: 'var(--color-muted)' }}>
        Выберите нужные предметы. Чтобы добавить новый, введите его название.
      </p>
      {status === 'loading' && <p role="status">Загружаем инвентарь…</p>}
      {status === 'error' && (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          Не удалось загрузить список
          <AdminButton type="button" tone="secondary" onClick={() => setStatus('loading')}>Повторить</AdminButton>
        </div>
      )}
      {status === 'ready' && (
        <>
          <div className={expanded || key ? 'flex flex-wrap gap-2 max-h-80 overflow-y-auto' : 'flex flex-wrap gap-2'}>
            {choices.map(name => (
              <AdminButton
                type="button" key={name} tone="secondary" onClick={() => select(name)}
                style={{ maxWidth: '100%', padding: '8px 14px', fontWeight: 500, overflowWrap: 'anywhere' }}
              >
                {name}
              </AdminButton>
            ))}
          </div>
          {!key && items.length > COMMON_EQUIPMENT.length && (
            <AdminButton
              type="button" tone="secondary" icon={expanded ? ChevronUp : ChevronDown}
              aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
              style={{ color: 'var(--color-brand)', border: 'none', padding: '8px' }}
            >
              {expanded ? 'Свернуть' : `Показать все (${items.length})`}
            </AdminButton>
          )}
          <div aria-live="polite">
            {canCreate && !invalid && (
              <AdminButton type="button" icon={Plus} onClick={create} style={{ maxWidth: '100%' }}>
                <span className="min-w-0 break-words">{adding ? 'Добавляем…' : `Добавить «${equipmentName(raw)}»`}</span>
              </AdminButton>
            )}
          </div>
          {selectedKeys.has(key) && <p role="status" className="text-sm">Уже выбрано</p>}
          {(invalid || addError) && (
            <p role="alert" className="text-sm" style={{ color: 'var(--color-danger)' }}>
              {invalid || 'Не удалось добавить инвентарь. Попробуйте ещё раз.'}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
