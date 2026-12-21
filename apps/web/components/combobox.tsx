'use client';
import { useEffect, useId, useRef, useState } from 'react';
import { cn, Input, Spinner } from './ui';

/**
 * Accessible autocomplete (WAI-ARIA combobox pattern) with an inline "Add ..." option.
 * Keyboard: ArrowUp/Down to move, Enter to pick, Escape to close.
 */
export function Combobox<T extends { id: string }>({
  label,
  value,
  onQuery,
  options,
  loading,
  onSelect,
  onCreate,
  renderOption,
  placeholder,
  createLabel,
  inputId,
  invalid,
  autoFocus,
  inputClassName,
}: {
  label: string;
  value: string;
  onQuery: (q: string) => void;
  options: T[];
  loading?: boolean;
  onSelect: (o: T) => void;
  onCreate?: (q: string) => void;
  renderOption: (o: T) => React.ReactNode;
  placeholder?: string;
  createLabel?: (q: string) => string;
  inputId?: string;
  invalid?: boolean;
  autoFocus?: boolean;
  inputClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const showCreate = !!onCreate && value.trim().length > 0;
  const total = options.length + (showCreate ? 1 : 0);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);
  useEffect(() => setActive(0), [options.length, value]);

  const pick = (i: number) => {
    if (i < options.length) onSelect(options[i]);
    else if (showCreate) onCreate!(value.trim());
    setOpen(false);
  };

  return (
    <div ref={wrap} className="relative">
      <Input
        id={inputId}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && total ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        invalid={invalid}
        autoFocus={autoFocus}
        className={inputClassName}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          onQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((a) => Math.min(a + 1, total - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter' && open && total > 0) {
            e.preventDefault();
            pick(active);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
      />
      {loading && <Spinner className="absolute right-3 top-3 size-4 text-zinc-400" />}
      {open && total > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute z-30 mt-1 max-h-72 w-full overflow-auto rounded-lg bg-white py-1 shadow-lg ring-1 ring-zinc-200"
        >
          {options.map((o, i) => (
            <li
              key={o.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(i)}
              onMouseEnter={() => setActive(i)}
              className={cn('cursor-pointer px-3 py-2 text-sm', i === active && 'bg-brand-50')}
            >
              {renderOption(o)}
            </li>
          ))}
          {showCreate && (
            <li
              id={`${listId}-${options.length}`}
              role="option"
              aria-selected={active === options.length}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(options.length)}
              onMouseEnter={() => setActive(options.length)}
              className={cn(
                'cursor-pointer border-t border-zinc-100 px-3 py-2 text-sm font-medium text-brand-700',
                active === options.length && 'bg-brand-50',
              )}
            >
              + {createLabel ? createLabel(value.trim()) : `Add “${value.trim()}”`}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
