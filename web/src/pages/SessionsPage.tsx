import React, { useMemo } from 'react';
import {
  Search,
  Sliders,
  Bot,
  ChevronRight,
  Terminal,
  Monitor,
} from 'lucide-react';
import type { SessionsResponse, SessionSummary } from '../api/client';
import { CustomSelect, type SelectOption } from '../components/CustomSelect';
import { resolveEffectiveContextLimit } from '../store/prefs';
import {
  formatCompactTokens,
  formatRelativeTime,
  formatSeconds,
  formatSpeed,
  formatUsd,
  getContextBarTone,
} from '../utils/format';

interface SessionsPageProps {
  data: SessionsResponse | null;
  loading: boolean;
  statusFilter: string;
  onStatusFilterChange: (s: string) => void;
  sortBy: string;
  onSortByChange: (s: string) => void;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  contextLimitOverrides: Record<string, number>;
  onOpenLimitsModal: () => void;
  onSelectSession: (session: SessionSummary) => void;
}

const SORT_OPTIONS: SelectOption[] = [
  { value: 'active', label: '按最近活跃' },
  { value: 'context', label: '按上下文占用' },
  { value: 'contextPct', label: '按上下文占比' },
  { value: 'tokens', label: '按累计 Token' },
  { value: 'calls', label: '按调用次数' },
  { value: 'cost', label: '按参考费用' },
];

const STATUS_BADGE: Record<string, { label: string; dot: string; text: string }> = {
  active: { label: '活跃', dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
  idle: { label: '空闲', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  stale: { label: '归档', dot: 'bg-zinc-400 dark:bg-zinc-600', text: 'text-zinc-500' },
};

export const SessionsPage: React.FC<SessionsPageProps> = ({
  data,
  loading,
  statusFilter,
  onStatusFilterChange,
  sortBy,
  onSortByChange,
  searchQuery,
  onSearchQueryChange,
  contextLimitOverrides,
  onOpenLimitsModal,
  onSelectSession,
}) => {
  const sessions = useMemo(() => {
    const list = data?.sessions || [];
    if (sortBy !== 'contextPct') return list;
    return list.slice().sort((a, b) => {
      const la = resolveEffectiveContextLimit(a.modelKey, a.defaultContextLimit, contextLimitOverrides).limit;
      const lb = resolveEffectiveContextLimit(b.modelKey, b.defaultContextLimit, contextLimitOverrides).limit;
      return b.contextUsedTokens / lb - a.contextUsedTokens / la;
    });
  }, [data?.sessions, sortBy, contextLimitOverrides]);

  return (
    <div className="space-y-4">
      {/* 极简筛选控制条 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[260px]">
          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
              placeholder="搜索会话标题、ID、模型或工作区…"
              className="w-full h-9 pl-8 pr-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#121316] text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-white/[0.25]"
            />
          </div>

          <div className="inline-flex items-center gap-0.5 text-xs">
            {[
              { id: 'all', label: `全部 ${data?.totalCount ?? 0}` },
              { id: 'active', label: `活跃 ${data?.activeCount ?? 0}` },
              { id: 'idle', label: `空闲 ${data?.idleCount ?? 0}` },
              { id: 'stale', label: '归档' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onStatusFilterChange(item.id)}
                className={`px-2.5 py-1.5 rounded-md transition-colors tabular-nums whitespace-nowrap ${
                  statusFilter === item.id
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950 font-medium'
                    : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-white/[0.05]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <CustomSelect
            value={sortBy}
            options={SORT_OPTIONS}
            onChange={onSortByChange}
            align="right"
            className="min-w-[132px]"
          />

          <button
            type="button"
            onClick={onOpenLimitsModal}
            className="h-9 px-3 text-xs font-medium rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-white dark:bg-[#121316] text-zinc-700 dark:text-zinc-200 hover:border-zinc-400 dark:hover:border-white/[0.25] flex items-center gap-1.5 whitespace-nowrap"
          >
            <Sliders className="w-3.5 h-3.5" />
            上下文上限
          </button>
        </div>
      </div>

      {/* 会话列表 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] overflow-hidden">
        {loading && !data ? (
          <div className="p-12 text-center text-sm text-zinc-500">正在加载会话列表…</div>
        ) : sessions.length === 0 ? (
          <div className="p-12 text-center text-sm text-zinc-500">没有匹配的会话记录</div>
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
            {sessions.map((s) => {
              const badge = STATUS_BADGE[s.status] || STATUS_BADGE.stale;
              const { limit, isCustom } = resolveEffectiveContextLimit(
                s.modelKey,
                s.defaultContextLimit,
                contextLimitOverrides
              );
              const pct = limit > 0 ? Math.min(999, Number(((s.contextUsedTokens / limit) * 100).toFixed(1))) : 0;

              return (
                <div
                  key={`${s.source}:${s.sessionId}`}
                  onClick={() => onSelectSession(s)}
                  className="px-5 py-4 hover:bg-zinc-50/90 dark:hover:bg-white/[0.025] cursor-pointer transition-colors group"
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2.5 flex-wrap text-[11px]">
                        <span className={`inline-flex items-center gap-1.5 font-medium ${badge.text}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${badge.dot}`} />
                          {badge.label}
                        </span>
                        <span className="text-zinc-300 dark:text-zinc-700">·</span>
                        <span className="inline-flex items-center gap-1 text-zinc-500">
                          {s.source === 'cli' ? <Terminal className="w-3 h-3" /> : <Monitor className="w-3 h-3" />}
                          {s.source === 'cli' ? 'CLI' : 'Desktop'}
                        </span>
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-white/[0.06] font-medium text-zinc-700 dark:text-zinc-200">
                          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: s.modelColor }} />
                          {s.modelLabel}
                        </span>
                        {s.subagentCallCount > 0 && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400">
                            <Bot className="w-3 h-3" />+{s.subagentCallCount} 子调用
                          </span>
                        )}
                        <span className="font-mono text-zinc-400 dark:text-zinc-500">{s.shortId}</span>
                        <span className="text-zinc-400 dark:text-zinc-500 tabular-nums">
                          {formatRelativeTime(s.lastActiveMs)}
                        </span>
                      </div>
                      <div className="mt-1.5 text-[14px] font-medium text-zinc-900 dark:text-zinc-100 truncate group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                        {s.title || `会话 ${s.shortId}`}
                      </div>
                    </div>

                    {/* 上下文进度条 */}
                    <div className="w-full lg:w-64 shrink-0">
                      <div className="flex items-center justify-between text-xs mb-1.5 tabular-nums">
                        <span className="text-zinc-500">
                          上下文 <b className="text-zinc-900 dark:text-zinc-100 font-semibold">{formatCompactTokens(s.contextUsedTokens)}</b>
                          {' / '}
                          {formatCompactTokens(limit)}
                          {isCustom && <span className="ml-1 text-[10px] text-amber-500">(自定)</span>}
                        </span>
                        <span
                          className={`font-semibold ${
                            pct >= 85
                              ? 'text-rose-500'
                              : pct >= 65
                              ? 'text-amber-500'
                              : 'text-emerald-600 dark:text-emerald-400'
                          }`}
                        >
                          {pct}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-zinc-100 dark:bg-white/[0.07] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${getContextBarTone(pct)}`}
                          style={{ width: `${Math.min(100, pct)}%` }}
                        />
                      </div>
                    </div>

                    {/* 关键指标 */}
                    <div className="flex items-center justify-between lg:justify-end gap-6 shrink-0 text-xs tabular-nums">
                      <div className="text-right">
                        <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                          {formatCompactTokens(s.totalTokens)}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {s.callCount} 次 · 缓存 {s.cacheHitRate ?? 0}%
                        </div>
                      </div>
                      <div className="text-right hidden sm:block">
                        <div className="font-medium text-zinc-700 dark:text-zinc-200">
                          {formatSpeed(s.latestTps)}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          TTFT {formatSeconds(s.latestTtftSec)}
                        </div>
                      </div>
                      <div className="text-right w-16">
                        <div className="font-mono font-medium text-emerald-600 dark:text-emerald-400">
                          {formatUsd(s.costUSD)}
                        </div>
                        <div className="text-[11px] text-zinc-500">{s.turnCount} 轮</div>
                      </div>
                      <ChevronRight className="w-4 h-4 text-zinc-400 group-hover:text-zinc-900 dark:group-hover:text-zinc-100 transition-colors shrink-0" />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
