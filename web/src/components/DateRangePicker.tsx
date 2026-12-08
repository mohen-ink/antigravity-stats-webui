import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react';

interface DateRangePickerProps {
  dateFrom: string;
  dateTo: string;
  onChange: (dateFrom: string, dateTo: string) => void;
  align?: 'left' | 'right';
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseKey(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export const DateRangePicker: React.FC<DateRangePickerProps> = ({
  dateFrom,
  dateTo,
  onChange,
  align = 'left',
}) => {
  const [open, setOpen] = useState(false);
  const [pickingEnd, setPickingEnd] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const initialAnchor = parseKey(dateFrom) || parseKey(dateTo) || new Date();
  const [viewYear, setViewYear] = useState(initialAnchor.getFullYear());
  const [viewMonth, setViewMonth] = useState(initialAnchor.getMonth());

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPickingEnd(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setPickingEnd(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const todayKey = useMemo(() => toKey(new Date()), []);

  const calendarDays = useMemo(() => {
    const first = new Date(viewYear, viewMonth, 1);
    const startWeekday = (first.getDay() + 6) % 7; // 周一 = 0
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: Array<{ key: string; day: number; inMonth: boolean }> = [];

    // 前置补齐
    const prevMonthLast = new Date(viewYear, viewMonth, 0).getDate();
    for (let i = startWeekday - 1; i >= 0; i--) {
      const d = new Date(viewYear, viewMonth - 1, prevMonthLast - i);
      cells.push({ key: toKey(d), day: d.getDate(), inMonth: false });
    }
    // 本月
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(viewYear, viewMonth, day);
      cells.push({ key: toKey(d), day, inMonth: true });
    }
    // 尾部补齐到 42 格（6 行稳定高度）
    let nextDay = 1;
    while (cells.length < 42) {
      const d = new Date(viewYear, viewMonth + 1, nextDay++);
      cells.push({ key: toKey(d), day: d.getDate(), inMonth: false });
    }
    return cells;
  }, [viewYear, viewMonth]);

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const applyPreset = (preset: 'all' | 'today' | '7d' | '30d' | 'month') => {
    const now = new Date();
    if (preset === 'all') {
      onChange('', '');
    } else if (preset === 'today') {
      const t = toKey(now);
      onChange(t, t);
    } else if (preset === '7d') {
      const start = new Date(now);
      start.setDate(now.getDate() - 6);
      onChange(toKey(start), toKey(now));
    } else if (preset === '30d') {
      const start = new Date(now);
      start.setDate(now.getDate() - 29);
      onChange(toKey(start), toKey(now));
    } else if (preset === 'month') {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      onChange(toKey(start), toKey(now));
    }
    setPickingEnd(false);
    setOpen(false);
  };

  const handleDayClick = (key: string) => {
    if (!pickingEnd || !dateFrom) {
      onChange(key, key);
      setPickingEnd(true);
      return;
    }
    if (key < dateFrom) {
      onChange(key, dateFrom);
    } else {
      onChange(dateFrom, key);
    }
    setPickingEnd(false);
    setOpen(false);
  };

  const hasRange = Boolean(dateFrom || dateTo);
  const labelText = !hasRange
    ? '日期范围'
    : dateFrom === dateTo
    ? dateFrom
    : `${dateFrom || '…'} ~ ${dateTo || '…'}`;

  return (
    <div ref={rootRef} className="relative inline-block">
      <div
        className={`h-9 rounded-lg border text-xs inline-flex items-center transition-colors ${
          open
            ? 'border-zinc-400 dark:border-white/[0.25] bg-zinc-50 dark:bg-[#18191d]'
            : 'border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#121316] hover:border-zinc-300 dark:hover:border-white/[0.18]'
        }`}
      >
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="h-full px-3 inline-flex items-center gap-2 whitespace-nowrap text-zinc-700 dark:text-zinc-200 tabular-nums"
        >
          <Calendar className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <span className={hasRange ? 'text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500 dark:text-zinc-400'}>
            {labelText}
          </span>
        </button>
        {hasRange && (
          <button
            type="button"
            title="清空日期"
            onClick={(e) => {
              e.stopPropagation();
              onChange('', '');
              setPickingEnd(false);
            }}
            className="h-full pr-2.5 pl-1 text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {open && (
        <div
          className={`absolute z-50 mt-1.5 w-[292px] rounded-xl border border-zinc-200 dark:border-white/[0.1] bg-white dark:bg-[#16171b] shadow-2xl shadow-black/25 dark:shadow-black/60 p-3.5 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {/* 快捷区间 */}
          <div className="flex items-center gap-1 pb-3 mb-3 border-b border-zinc-100 dark:border-white/[0.07]">
            {(
              [
                ['all', '全部'],
                ['today', '今天'],
                ['7d', '近7天'],
                ['30d', '近30天'],
                ['month', '本月'],
              ] as const
            ).map(([id, text]) => (
              <button
                key={id}
                type="button"
                onClick={() => applyPreset(id)}
                className="flex-1 py-1 rounded-md text-[11px] text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.07] hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
              >
                {text}
              </button>
            ))}
          </div>

          {/* 月份切换 */}
          <div className="flex items-center justify-between mb-2.5 px-1">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              className="p-1 rounded-md text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
              {viewYear} 年 {viewMonth + 1} 月
            </span>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              className="p-1 rounded-md text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          {/* 星期表头 */}
          <div className="grid grid-cols-7 text-center text-[11px] text-zinc-400 mb-1">
            {WEEKDAYS.map((w) => (
              <div key={w} className="py-1">
                {w}
              </div>
            ))}
          </div>

          {/* 日期格 */}
          <div className="grid grid-cols-7 gap-y-0.5 text-center tabular-nums">
            {calendarDays.map((cell) => {
              const isStart = Boolean(dateFrom && cell.key === dateFrom);
              const isEnd = Boolean(dateTo && cell.key === dateTo);
              const isSelected = isStart || isEnd;
              const inRange = Boolean(dateFrom && dateTo && cell.key > dateFrom && cell.key < dateTo);
              const isToday = cell.key === todayKey;

              return (
                <button
                  key={cell.key}
                  type="button"
                  onClick={() => handleDayClick(cell.key)}
                  className={`h-8 text-xs rounded-md transition-colors relative ${
                    isSelected
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950 font-semibold'
                      : inRange
                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 rounded-none'
                      : cell.inMonth
                      ? 'text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-white/[0.07]'
                      : 'text-zinc-300 dark:text-zinc-600 hover:bg-zinc-100/60 dark:hover:bg-white/[0.04]'
                  }`}
                >
                  {cell.day}
                  {isToday && !isSelected && (
                    <span className="w-1 h-1 rounded-full bg-emerald-500 absolute bottom-1 left-1/2 -translate-x-1/2" />
                  )}
                </button>
              );
            })}
          </div>

          <div className="mt-2.5 pt-2 border-t border-zinc-100 dark:border-white/[0.06] flex items-center justify-between text-[11px] text-zinc-500">
            <span>{pickingEnd ? '再点一个日期确定结束日' : '点击选择起止日期'}</span>
            {hasRange && (
              <button
                type="button"
                onClick={() => {
                  onChange('', '');
                  setPickingEnd(false);
                }}
                className="text-zinc-400 hover:text-rose-500"
              >
                清除
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
