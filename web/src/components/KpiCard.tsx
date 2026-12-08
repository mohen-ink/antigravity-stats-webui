import React from 'react';

interface KpiCardProps {
  label: string;
  value: string;
  sub?: string;
  icon?: React.ReactNode;
  valueTone?: 'default' | 'emerald' | 'amber' | 'rose';
  badge?: string;
}

const VALUE_TONE = {
  default: 'text-zinc-900 dark:text-zinc-50',
  emerald: 'text-emerald-600 dark:text-emerald-400',
  amber: 'text-amber-600 dark:text-amber-400',
  rose: 'text-rose-600 dark:text-rose-400',
};

export const KpiCard: React.FC<KpiCardProps> = ({
  label,
  value,
  sub,
  icon,
  valueTone = 'default',
  badge,
}) => {
  return (
    <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] px-5 py-4 transition-colors hover:border-zinc-300 dark:hover:border-white/[0.15]">
      <div className="flex items-center justify-between gap-2 mb-3">
        <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
          {label}
        </span>
        {icon && (
          <span className="text-zinc-400 dark:text-zinc-500">
            {icon}
          </span>
        )}
      </div>
      <div className="flex items-baseline gap-2.5">
        <span className={`text-[26px] leading-none font-semibold tracking-tight tabular-nums ${VALUE_TONE[valueTone]}`}>
          {value}
        </span>
        {badge && (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-white/[0.06] text-zinc-600 dark:text-zinc-300 tabular-nums">
            {badge}
          </span>
        )}
      </div>
      {sub && (
        <p className="mt-2.5 text-xs text-zinc-500 dark:text-zinc-400 truncate tabular-nums">
          {sub}
        </p>
      )}
    </div>
  );
};
