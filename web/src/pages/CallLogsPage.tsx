import React, { useMemo } from 'react';
import {
  Search,
  ChevronLeft,
  ChevronRight,
  X,
  ArrowDown,
  ArrowUp,
  Zap,
  Bot,
  AlertCircle,
  Archive,
} from 'lucide-react';
import type { CallRecord, CallsResponse } from '../api/client';
import { CustomSelect, type SelectOption } from '../components/CustomSelect';
import { DateRangePicker } from '../components/DateRangePicker';
import {
  formatCompactTokens,
  formatDurationHuman,
  formatExactNumber,
  formatFullDateTime,
  formatSeconds,
  formatSpeed,
  formatUsdPrecise,
} from '../utils/format';

export interface CallsFilterState {
  model: string;
  sessionId: string;
  status: string;
  dateFrom: string;
  dateTo: string;
  q: string;
  page: number;
}

interface CallLogsPageProps {
  data: CallsResponse | null;
  loading: boolean;
  filters: CallsFilterState;
  onFiltersChange: (patch: Partial<CallsFilterState>) => void;
  onOpenSession: (sessionId: string, source: string) => void;
}

function getTtftColor(sec: number | null): { bar: string; text: string } {
  if (sec === null) return { bar: 'bg-zinc-600/40', text: 'text-zinc-500' };
  if (sec <= 3) return { bar: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' };
  if (sec <= 10) return { bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' };
  return { bar: 'bg-rose-500', text: 'text-rose-500 dark:text-rose-400' };
}

function getDurColor(sec: number | null): { bar: string; text: string } {
  if (sec === null) return { bar: 'bg-zinc-600/40', text: 'text-zinc-500' };
  if (sec <= 15) return { bar: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' };
  if (sec <= 60) return { bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' };
  return { bar: 'bg-rose-500', text: 'text-rose-500 dark:text-rose-400' };
}

function getTpsColor(tps: number | null): { bar: string; text: string } {
  if (tps === null) return { bar: 'bg-zinc-600/40', text: 'text-zinc-500' };
  if (tps >= 80) return { bar: 'bg-emerald-500', text: 'text-zinc-800 dark:text-zinc-200' };
  if (tps >= 35) return { bar: 'bg-amber-500', text: 'text-zinc-800 dark:text-zinc-200' };
  return { bar: 'bg-rose-500', text: 'text-zinc-800 dark:text-zinc-200' };
}

function LatencyStack({ c }: { c: CallRecord }) {
  const hasAny = c.ttftSec !== null || c.durationSec !== null || c.effectiveSpeed !== null;
  if (!hasAny) {
    return <span className="text-zinc-400 dark:text-zinc-600 text-xs">—</span>;
  }

  const ttftTone = getTtftColor(c.ttftSec);
  const durTone = getDurColor(c.durationSec);
  const tpsTone = getTpsColor(c.effectiveSpeed);

  return (
    <div className="inline-flex flex-col gap-0.5 text-[11px] leading-tight tabular-nums min-w-[126px]">
      <div className="flex items-center gap-1.5">
        <span className={`w-[2.5px] h-2.5 rounded-full shrink-0 ${ttftTone.bar}`} />
        <span className="text-zinc-500 w-9 shrink-0">首字</span>
        <span className={`font-medium ${ttftTone.text}`}>{formatSeconds(c.ttftSec)}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <span className={`w-[2.5px] h-2.5 rounded-full shrink-0 ${durTone.bar}`} />
        <span className="text-zinc-500 w-9 shrink-0">耗时</span>
        <span className={`font-medium ${durTone.text}`}>{formatDurationHuman(c.durationSec)}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <span className={`w-[2.5px] h-2.5 rounded-full shrink-0 ${tpsTone.bar}`} />
        <span className="text-zinc-500 w-9 shrink-0">TPS</span>
        <span className={`font-medium ${tpsTone.text}`}>{formatSpeed(c.effectiveSpeed)}</span>
      </div>
    </div>
  );
}

const STATUS_OPTIONS: SelectOption[] = [
  { value: 'all', label: '全部状态' },
  { value: 'final', label: '已完成', dotColor: '#10b981' },
  { value: 'streaming', label: '生成中', dotColor: '#f59e0b' },
  { value: 'failed', label: '异常', dotColor: '#f43f5e' },
];

export const CallLogsPage: React.FC<CallLogsPageProps> = ({
  data,
  loading,
  filters,
  onFiltersChange,
  onOpenSession,
}) => {
  const modelOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [{ value: '', label: '全部模型' }];
    for (const m of data?.availableModels || []) {
      opts.push({
        value: m.modelKey,
        label: m.label,
        count: m.count,
        dotColor: m.color,
      });
    }
    return opts;
  }, [data?.availableModels]);

  const hasActiveFilter = Boolean(
    filters.model ||
      filters.sessionId ||
      (filters.status && filters.status !== 'all') ||
      filters.dateFrom ||
      filters.dateTo ||
      filters.q
  );

  return (
    <div className="space-y-4">
      {/* 全自定义精致筛选工具栏（零原生 select / date） */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px] max-w-xs">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={filters.q}
            onChange={(e) => onFiltersChange({ q: e.target.value, page: 1 })}
            placeholder="搜索模型、会话 ID…"
            className="w-full h-9 pl-8 pr-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#121316] text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-white/[0.25]"
          />
        </div>

        <CustomSelect
          value={filters.model}
          options={modelOptions}
          onChange={(v) => onFiltersChange({ model: v, page: 1 })}
          placeholder="全部模型"
          className="min-w-[148px] max-w-[230px]"
        />

        <CustomSelect
          value={filters.status}
          options={STATUS_OPTIONS}
          onChange={(v) => onFiltersChange({ status: v, page: 1 })}
          placeholder="全部状态"
          className="min-w-[112px]"
        />

        <DateRangePicker
          dateFrom={filters.dateFrom}
          dateTo={filters.dateTo}
          onChange={(from, to) => onFiltersChange({ dateFrom: from, dateTo: to, page: 1 })}
        />

        {filters.sessionId && (
          <span className="inline-flex items-center gap-1.5 h-9 px-2.5 rounded-lg bg-zinc-200/80 dark:bg-white/[0.08] text-zinc-800 dark:text-zinc-200 text-xs font-mono">
            会话 {filters.sessionId.slice(0, 8)}
            <button type="button" onClick={() => onFiltersChange({ sessionId: '', page: 1 })} className="hover:text-rose-500">
              <X className="w-3.5 h-3.5" />
            </button>
          </span>
        )}

        {hasActiveFilter && (
          <button
            type="button"
            onClick={() =>
              onFiltersChange({ model: '', sessionId: '', status: 'all', dateFrom: '', dateTo: '', q: '', page: 1 })
            }
            className="h-9 px-2.5 text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 whitespace-nowrap ml-auto"
          >
            重置筛选
          </button>
        )}
      </div>

      {/* 参考图风格调用日志表 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="border-b border-zinc-200/80 dark:border-white/[0.07] bg-zinc-50/80 dark:bg-white/[0.02] text-zinc-500 dark:text-zinc-400">
                <th className="py-3 px-3.5 text-left font-medium whitespace-nowrap">模型</th>
                <th className="py-3 px-2.5 text-left font-medium whitespace-nowrap">强度</th>
                <th className="py-3 px-2.5 text-left font-medium whitespace-nowrap">会话</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">TOKEN</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">费用</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">延迟</th>
                <th className="py-3 px-3.5 text-right font-medium whitespace-nowrap">时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
              {loading && !data ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center text-zinc-500">正在加载调用明细…</td>
                </tr>
              ) : !data || data.items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center text-zinc-500">没有符合条件的调用记录</td>
                </tr>
              ) : (
                data.items.map((c) => {
                  const displayModel = c.baseModelLabel || c.modelLabel || c.model || '—';
                  const isCheckpoint = Boolean(c.isCheckpoint || c.modelKey === '__checkpoint__');
                  return (
                    <tr
                      key={c.callId}
                      className="hover:bg-zinc-50/90 dark:hover:bg-white/[0.025] transition-colors"
                    >
                      {/* 模型 / 系统检查点 */}
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {isCheckpoint ? (
                            <Archive className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                          ) : (
                            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: c.modelColor }} />
                          )}
                          <span
                            className={`font-medium text-[12.5px] ${
                              isCheckpoint
                                ? 'text-zinc-500 dark:text-zinc-400'
                                : 'text-zinc-900 dark:text-zinc-100'
                            }`}
                          >
                            {displayModel}
                          </span>
                          {c.status === 'failed' && (
                            <span title={c.error || '调用异常'} className="text-rose-500">
                              <AlertCircle className="w-3.5 h-3.5" />
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 推理强度 */}
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        {c.effort ? (
                          <span
                            className={`text-[11.5px] font-medium ${
                              isCheckpoint
                                ? 'px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-white/[0.06] text-zinc-500 dark:text-zinc-400 text-[10px]'
                                : 'text-zinc-700 dark:text-zinc-300'
                            }`}
                          >
                            {c.effort}
                          </span>
                        ) : (
                          <span className="text-zinc-400 dark:text-zinc-600">—</span>
                        )}
                      </td>

                      {/* 会话 */}
                      <td className="py-3 px-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {c.cascadeId ? (
                            <button
                              type="button"
                              onClick={() => onOpenSession(c.cascadeId!, c.source)}
                              className="font-mono text-zinc-600 dark:text-zinc-300 hover:text-emerald-600 dark:hover:text-emerald-400 hover:underline"
                            >
                              {c.cascadeId.slice(0, 8)}
                              {c.stepIndex != null && (
                                <span className="text-zinc-400 dark:text-zinc-500 ml-0.5">#{c.stepIndex}</span>
                              )}
                            </button>
                          ) : (
                            <span className="text-zinc-500">—</span>
                          )}
                          {c.agentRole === 'subagent' && (
                            <span
                              title={c.subagentType || 'subagent'}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[10px]"
                            >
                              <Bot className="w-3 h-3" />
                              子
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 双行 TOKEN */}
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-2.5 text-[12px]">
                            <span
                              title={`新输入: ${formatExactNumber(c.inputTokens)}`}
                              className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400 font-medium"
                            >
                              <ArrowDown className="w-3 h-3" />
                              {formatExactNumber(c.inputTokens)}
                            </span>
                            <span
                              title={`输出: ${formatExactNumber(c.outputTokens)}`}
                              className="inline-flex items-center gap-0.5 text-zinc-800 dark:text-zinc-100 font-medium"
                            >
                              <ArrowUp className="w-3 h-3 text-zinc-400" />
                              {formatExactNumber(c.outputTokens)}
                            </span>
                          </div>
                          {c.cacheReadTokens > 0 && (
                            <div
                              title={`缓存读取: ${formatExactNumber(c.cacheReadTokens)} (命中率 ${c.cacheHitRate ?? 0}%)`}
                              className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400/90"
                            >
                              <Zap className="w-3 h-3 shrink-0" />
                              <span className="font-medium">{formatCompactTokens(c.cacheReadTokens)}</span>
                              {c.cacheHitRate != null && (
                                <span className="px-1.5 py-0.2 rounded bg-amber-500/12 text-[10px]">
                                  {c.cacheHitRate}% 缓存
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* 费用 */}
                      <td className="py-3 px-3 whitespace-nowrap">
                        {c.isPriced ? (
                          <span className="font-mono text-[12.5px] font-medium text-emerald-600 dark:text-emerald-400">
                            {formatUsdPrecise(c.costUSD)}
                          </span>
                        ) : (
                          <span className="text-zinc-400 dark:text-zinc-600 text-[11px]">
                            {isCheckpoint ? '系统步' : '未定价'}
                          </span>
                        )}
                      </td>

                      {/* 延迟（无数据时简洁单行 —） */}
                      <td className="py-3 px-3 whitespace-nowrap">
                        <LatencyStack c={c} />
                      </td>

                      {/* 完整时间 */}
                      <td className="py-3 px-3.5 text-right whitespace-nowrap font-mono text-[11.5px] text-zinc-500 dark:text-zinc-400">
                        {formatFullDateTime(c.created_at || c.timestamp)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* 分页器 */}
        {data && (
          <div className="px-4 py-3 border-t border-zinc-200/80 dark:border-white/[0.07] flex items-center justify-between text-xs text-zinc-500 tabular-nums">
            <span>
              共 <b className="text-zinc-800 dark:text-zinc-200">{formatExactNumber(data.total)}</b> 条 · 第 {data.page} / {data.totalPages} 页
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={data.page <= 1}
                onClick={() => onFiltersChange({ page: data.page - 1 })}
                className="h-8 px-2.5 rounded-lg border border-zinc-200 dark:border-white/[0.09] disabled:opacity-35 hover:border-zinc-400 dark:hover:border-white/[0.25] text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                上一页
              </button>
              <button
                type="button"
                disabled={data.page >= data.totalPages}
                onClick={() => onFiltersChange({ page: data.page + 1 })}
                className="h-8 px-2.5 rounded-lg border border-zinc-200 dark:border-white/[0.09] disabled:opacity-35 hover:border-zinc-400 dark:hover:border-white/[0.25] text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1"
              >
                下一页
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
