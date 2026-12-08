import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
  count?: number;
  dotColor?: string;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  align?: 'left' | 'right';
}

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  placeholder = '请选择',
  className = '',
  align = 'left',
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const active = options.find((o) => o.value === value) || null;

  return (
    <div ref={rootRef} className={`relative inline-block ${className}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`h-9 px-3 rounded-lg border text-xs inline-flex items-center justify-between gap-2.5 w-full whitespace-nowrap transition-colors ${
          open
            ? 'border-zinc-400 dark:border-white/[0.25] bg-zinc-50 dark:bg-[#18191d]'
            : 'border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#121316] hover:border-zinc-300 dark:hover:border-white/[0.18]'
        } text-zinc-800 dark:text-zinc-100`}
      >
        <span className="inline-flex items-center gap-2 min-w-0 truncate">
          {active?.dotColor && (
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: active.dotColor }}
            />
          )}
          <span className="truncate">{active ? active.label : placeholder}</span>
          {active?.count !== undefined && (
            <span className="text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
              {active.count}
            </span>
          )}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-zinc-400 shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180 text-zinc-600 dark:text-zinc-200' : ''
          }`}
        />
      </button>

      {open && (
        <div
          className={`absolute z-50 mt-1.5 min-w-[210px] max-w-[290px] rounded-xl border border-zinc-200 dark:border-white/[0.1] bg-white dark:bg-[#16171b] shadow-2xl shadow-black/25 dark:shadow-black/60 py-1.5 overflow-hidden ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <div className="max-h-72 overflow-y-auto px-1">
            {options.map((opt) => {
              const selected = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`w-full px-2.5 py-2 rounded-lg text-xs flex items-center justify-between gap-2.5 text-left transition-colors ${
                    selected
                      ? 'bg-zinc-100 dark:bg-white/[0.09] text-zinc-900 dark:text-zinc-50 font-medium'
                      : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100/80 dark:hover:bg-white/[0.05]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0 truncate">
                    {opt.dotColor ? (
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: opt.dotColor }}
                      />
                    ) : (
                      <span className="w-2 h-2 shrink-0" />
                    )}
                    <span className="truncate">{opt.label}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 shrink-0">
                    {opt.count !== undefined && (
                      <span className="text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                        {opt.count}
                      </span>
                    )}
                    <span className="w-3.5 flex items-center justify-center">
                      {selected && <Check className="w-3.5 h-3.5 text-emerald-500" />}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
