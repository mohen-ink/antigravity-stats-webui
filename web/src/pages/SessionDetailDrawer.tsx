import React, { useEffect, useMemo, useState } from 'react';
import type { EChartsOption } from 'echarts';
import {
  X,
  Layers,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  Bot,
  ExternalLink,
  FolderOpen,
} from 'lucide-react';
import { api, type SessionDetailResponse } from '../api/client';
import { resolveEffectiveContextLimit, type ThemeMode } from '../store/prefs';
import { EChartBox } from '../components/EChartBox';
import {
  formatCompactTokens,
  formatDateTime,
  formatSeconds,
  formatSpeed,
  formatUsd,
  formatUsdPrecise,
  getContextBarTone,
} from '../utils/format';

interface SessionDetailDrawerProps {
  sessionId: string | null;
  source?: string;
  theme: ThemeMode;
  contextLimitOverrides: Record<string, number>;
  onClose: () => void;
  onJumpToCalls: (sessionId: string) => void;
}

export const SessionDetailDrawer: React.FC<SessionDetailDrawerProps> = ({
  sessionId,
  source,
  theme,
  contextLimitOverrides,
  onClose,
  onJumpToCalls,
}) => {
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedTurns, setExpandedTurns] = useState<Record<number, boolean>>({});

  useEffect(() => {
    if (!sessionId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getSessionDetail(sessionId, source)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        const nextExp: Record<number, boolean> = {};
        const lastTurns = res.turns.slice(-2);
        for (const t of lastTurns) nextExp[t.turnIndex] = true;
        setExpandedTurns(nextExp);
      })
      .catch((err) => {
        if (!cancelled) setError(err?.message || '加载会话详情失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, source]);

  const isDark = theme === 'dark';

  const effectiveLimit = useMemo(() => {
    if (!detail) return 200000;
    return resolveEffectiveContextLimit(
      detail.session.modelKey,
      detail.session.defaultContextLimit,
      contextLimitOverrides
    ).limit;
  }, [detail, contextLimitOverrides]);

  const curveOption = useMemo<EChartsOption>(() => {
    const pts = detail?.contextCurve || [];
    const events = detail?.contextChangeEvents || [];
    const textCol = '#71717a';
    const textStrong = isDark ? '#f4f4f5' : '#18181b';
    const splitCol = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(24,24,27,0.07)';

    const markPoints: any[] = [];
    for (const ev of events) {
      let matchIdx = -1;
      if (ev.stepIndex != null) matchIdx = pts.findIndex((p) => p.stepIndex === ev.stepIndex);
      if (matchIdx < 0 && ev.timestamp) matchIdx = pts.findIndex((p) => p.timestamp >= ev.timestamp!);
      if (matchIdx >= 0 && pts[matchIdx]) {
        markPoints.push({
          coord: [matchIdx, pts[matchIdx].contextTokens],
          name: ev.label || ev.type || '上下文变化',
          value: ev.label || ev.type || '压缩',
          itemStyle: { color: '#f59e0b' },
        });
      }
    }

    return {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        backgroundColor: isDark ? '#18191d' : '#ffffff',
        borderColor: isDark ? 'rgba(255,255,255,0.12)' : '#e4e4e7',
        textStyle: { color: textStrong, fontSize: 12 },
        formatter: (params: any) => {
          const i = params?.[0]?.dataIndex;
          const pt = pts[i];
          if (!pt) return '';
          const pct = effectiveLimit > 0 ? ((pt.contextTokens / effectiveLimit) * 100).toFixed(1) : '—';
          return `
            <div style="min-width:205px;font-variant-numeric:tabular-nums;">
              <div style="font-weight:600;margin-bottom:4px;">调用 #${pt.idx}${pt.turnIndex ? ` · Turn ${pt.turnIndex}` : ''}${pt.stepIndex != null ? ` · Step ${pt.stepIndex}` : ''}</div>
              <div style="font-size:11px;color:${textCol};margin-bottom:6px;">${pt.modelLabel} · ${formatDateTime(pt.createdAt)}</div>
              <div style="display:flex;justify-content:space-between;"><span>上下文占用</span><b>${formatCompactTokens(pt.contextTokens)} (${pct}%)</b></div>
              <div style="display:flex;justify-content:space-between;color:#10b981;"><span>缓存读取</span><span>${formatCompactTokens(pt.cacheReadTokens)} (${pt.cacheHitRate ?? 0}%)</span></div>
              <div style="display:flex;justify-content:space-between;color:#f59e0b;"><span>新输入</span><span>${formatCompactTokens(pt.inputTokens)}</span></div>
              <div style="display:flex;justify-content:space-between;"><span>输出</span><span>${formatCompactTokens(pt.outputTokens)}</span></div>
              <div style="margin-top:5px;padding-top:5px;border-top:1px solid ${splitCol};display:flex;justify-content:space-between;">
                <span>TTFT ${formatSeconds(pt.ttftSec)} · ${formatSpeed(pt.tps)}</span>
                <span style="color:#10b981;font-weight:600;">${formatUsdPrecise(pt.costUSD)}</span>
              </div>
            </div>`;
        },
      },
      grid: { left: 12, right: 20, top: 24, bottom: 24, containLabel: true },
      xAxis: {
        type: 'category',
        data: pts.map((p) => `#${p.idx}`),
        axisLine: { lineStyle: { color: splitCol } },
        axisLabel: { color: textCol, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: splitCol } },
        axisLabel: { color: textCol, fontSize: 11, formatter: (v: number) => formatCompactTokens(v) },
      },
      series: [
        {
          name: '上下文占用',
          type: 'line',
          smooth: 0.2,
          showSymbol: pts.length <= 40,
          symbolSize: 5,
          lineStyle: { color: '#10b981', width: 2 },
          itemStyle: { color: '#10b981' },
          areaStyle: {
            color: {
              type: 'linear',
              x: 0,
              y: 0,
              x2: 0,
              y2: 1,
              colorStops: [
                { offset: 0, color: 'rgba(16, 185, 129, 0.24)' },
                { offset: 1, color: 'rgba(16, 185, 129, 0.01)' },
              ],
            },
          },
          markPoint: markPoints.length ? { symbolSize: 36, data: markPoints } : undefined,
          data: pts.map((p) => p.contextTokens),
        },
      ],
    };
  }, [detail, isDark, effectiveLimit]);

  if (!sessionId) return null;

  const s = detail?.session;
  const pct = s && effectiveLimit > 0 ? Math.min(999, Number(((s.contextUsedTokens / effectiveLimit) * 100).toFixed(1))) : null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="fixed inset-0" onClick={onClose} />
      <div className="relative z-10 w-full max-w-4xl h-full bg-[#fafafa] dark:bg-[#0c0d10] border-l border-zinc-200 dark:border-white/[0.08] shadow-2xl flex flex-col overflow-hidden">
        {/* 顶栏 */}
        <div className="px-6 py-4 border-b border-zinc-200 dark:border-white/[0.08] flex items-start justify-between gap-4 bg-white dark:bg-[#121316]">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium bg-zinc-100 dark:bg-white/[0.07] text-zinc-700 dark:text-zinc-200">
                <Layers className="w-3 h-3" />
                {s?.source === 'cli' ? 'CLI 会话' : 'Desktop 会话'}
              </span>
              <span className="font-mono text-xs text-zinc-500">{sessionId}</span>
            </div>
            <h2 className="mt-1.5 text-base font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-2">
              {s?.title || '无标题会话'}
            </h2>
            {s?.cwd && (
              <div className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500 truncate">
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate font-mono">{s.cwd}</span>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                onClose();
                onJumpToCalls(sessionId);
              }}
              className="h-8 px-3 text-xs font-medium rounded-lg border border-zinc-200 dark:border-white/[0.1] text-zinc-700 dark:text-zinc-200 hover:border-zinc-400 dark:hover:border-white/[0.25] flex items-center gap-1.5"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              查看调用日志
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 主体 */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {loading && (
            <div className="py-16 text-center text-sm text-zinc-500">正在解析会话上下文与轮次明细…</div>
          )}
          {error && (
            <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-500 text-sm">
              {error}
            </div>
          )}

          {detail && s && !loading && (
            <>
              {/* 顶部摘要指标 */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-4">
                  <div className="text-xs text-zinc-500">当前上下文占用</div>
                  <div className="mt-1.5 text-lg font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                    {formatCompactTokens(s.contextUsedTokens)}
                  </div>
                  <div className="mt-2 h-1.5 w-full rounded-full bg-zinc-100 dark:bg-white/[0.07] overflow-hidden">
                    <div
                      className={`h-full rounded-full ${getContextBarTone(pct)}`}
                      style={{ width: `${Math.min(100, pct ?? 0)}%` }}
                    />
                  </div>
                  <div className="mt-1 text-[11px] text-zinc-500 tabular-nums">
                    {pct ?? 0}% / {formatCompactTokens(effectiveLimit)}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-4">
                  <div className="text-xs text-zinc-500">累计消耗 Token</div>
                  <div className="mt-1.5 text-lg font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                    {formatCompactTokens(s.totalTokens)}
                  </div>
                  <div className="mt-1.5 text-[11px] text-zinc-500 tabular-nums">
                    缓存命中 {s.cacheHitRate ?? 0}% · 输出 {formatCompactTokens(s.outputTokens)}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-4">
                  <div className="text-xs text-zinc-500">轮次 / LLM 调用</div>
                  <div className="mt-1.5 text-lg font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                    {detail.turns.length} 轮 / {detail.totalCalls} 次
                  </div>
                  <div className="mt-1.5 text-[11px] text-zinc-500 tabular-nums">
                    主链 {detail.mainCallsCount} · 子 Agent {detail.subagentCallsCount}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-4">
                  <div className="text-xs text-zinc-500">参考费用与速度</div>
                  <div className="mt-1.5 text-lg font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatUsd(s.costUSD)}
                  </div>
                  <div className="mt-1.5 text-[11px] text-zinc-500 tabular-nums">
                    最新 {formatSpeed(s.latestTps)} · TTFT {formatSeconds(s.latestTtftSec)}
                  </div>
                </div>
              </div>

              {/* 上下文增长曲线 */}
              <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      主链上下文增长曲线
                    </h3>
                    <p className="text-xs text-zinc-500 mt-0.5">
                      按调用顺序展示上下文窗口占用变化，琥珀色标点指示压缩/裁剪事件
                    </p>
                  </div>
                  {detail.contextChangeEvents.length > 0 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs bg-amber-500/12 text-amber-600 dark:text-amber-400">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      {detail.contextChangeEvents.length} 次上下文事件
                    </span>
                  )}
                </div>
                {detail.contextCurve.length > 0 ? (
                  <EChartBox option={curveOption} height={240} />
                ) : (
                  <div className="h-[160px] flex items-center justify-center text-xs text-zinc-500">
                    暂无上下文轨迹点
                  </div>
                )}

                {detail.contextChangeEvents.length > 0 && (
                  <div className="mt-3 pt-3 border-t border-zinc-100 dark:border-white/[0.06] flex flex-wrap gap-2">
                    {detail.contextChangeEvents.map((ev, idx) => (
                      <span
                        key={idx}
                        className="text-[11px] px-2 py-1 rounded-md bg-amber-500/10 border border-amber-500/20 text-amber-700 dark:text-amber-300 tabular-nums"
                      >
                        {ev.label || ev.type || '上下文事件'}
                        {ev.stepIndex != null ? ` (Step ${ev.stepIndex})` : ''}
                        {ev.beforeTokens && ev.afterTokens
                          ? `: ${formatCompactTokens(ev.beforeTokens)} → ${formatCompactTokens(ev.afterTokens)}`
                          : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* 本会话涉及模型 */}
              {detail.modelBreakdown.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {detail.modelBreakdown.map((m) => (
                    <div
                      key={m.modelKey}
                      className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] text-xs tabular-nums"
                    >
                      <span className="w-2 h-2 rounded-full" style={{ backgroundColor: m.color }} />
                      <span className="font-medium text-zinc-800 dark:text-zinc-200">{m.label}</span>
                      <span className="text-zinc-500">{m.calls}次</span>
                      <span className="text-zinc-700 dark:text-zinc-300">{formatCompactTokens(m.totalTokens)}</span>
                      <span className="font-mono text-emerald-600 dark:text-emerald-400">{formatUsd(m.costUSD)}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* 按轮次拆解 */}
              <div className="rounded-xl border border-zinc-200 dark:border-white/[0.08] bg-white dark:bg-[#121316] overflow-hidden">
                <div className="px-5 py-3.5 border-b border-zinc-200 dark:border-white/[0.07] flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                    按轮次（Turn）调用拆解
                  </h3>
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        const all: Record<number, boolean> = {};
                        detail.turns.forEach((t) => (all[t.turnIndex] = true));
                        setExpandedTurns(all);
                      }}
                      className="text-zinc-700 dark:text-zinc-300 hover:text-emerald-500"
                    >
                      全部展开
                    </button>
                    <span className="text-zinc-400">·</span>
                    <button
                      type="button"
                      onClick={() => setExpandedTurns({})}
                      className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      全部折叠
                    </button>
                  </div>
                </div>

                {detail.turns.length === 0 ? (
                  <div className="p-6 text-center text-xs text-zinc-500">暂无轮次记录</div>
                ) : (
                  <div className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
                    {detail.turns.map((turn) => {
                      const isOpen = Boolean(expandedTurns[turn.turnIndex]);
                      return (
                        <div key={turn.turnIndex}>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedTurns((prev) => ({ ...prev, [turn.turnIndex]: !prev[turn.turnIndex] }))
                            }
                            className="w-full px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-zinc-50 dark:hover:bg-white/[0.025] transition-colors"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              {isOpen ? (
                                <ChevronDown className="w-4 h-4 text-zinc-400 shrink-0" />
                              ) : (
                                <ChevronRight className="w-4 h-4 text-zinc-400 shrink-0" />
                              )}
                              <span className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-zinc-100 dark:bg-white/[0.07] text-zinc-600 dark:text-zinc-300 shrink-0">
                                T{turn.turnIndex}
                              </span>
                              <span className="text-xs font-medium text-zinc-800 dark:text-zinc-200 truncate">
                                {turn.preview || '(无文本输入 / 系统触发)'}
                              </span>
                            </div>
                            <div className="flex items-center gap-3 shrink-0 text-xs tabular-nums">
                              {turn.subagentCallCount > 0 && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[11px]">
                                  <Bot className="w-3 h-3" />
                                  子 Agent ×{turn.subagentCallCount}
                                </span>
                              )}
                              <span className="text-zinc-500">{turn.callCount} 次</span>
                              <span className="font-medium text-zinc-900 dark:text-zinc-100">
                                {formatCompactTokens(turn.totalTokens)}
                              </span>
                              <span className="font-mono text-emerald-600 dark:text-emerald-400 w-16 text-right">
                                {formatUsd(turn.costUSD)}
                              </span>
                            </div>
                          </button>

                          {isOpen && turn.calls.length > 0 && (
                            <div className="px-5 pb-3.5 bg-zinc-50/60 dark:bg-white/[0.015] overflow-x-auto">
                              <table className="w-full text-xs tabular-nums">
                                <thead>
                                  <tr className="text-zinc-500 border-b border-zinc-200/70 dark:border-white/[0.06]">
                                    <th className="py-2 text-left font-medium">步骤 / 角色</th>
                                    <th className="py-2 text-left font-medium">模型</th>
                                    <th className="py-2 text-right font-medium">新输入</th>
                                    <th className="py-2 text-right font-medium">缓存读</th>
                                    <th className="py-2 text-right font-medium">输出</th>
                                    <th className="py-2 text-right font-medium">TTFT</th>
                                    <th className="py-2 text-right font-medium">TPS</th>
                                    <th className="py-2 text-right font-medium">费用</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-zinc-200/50 dark:divide-white/[0.04]">
                                  {turn.calls.map((c, ci) => (
                                    <tr key={c.callId || ci} className="text-zinc-700 dark:text-zinc-300">
                                      <td className="py-2 pr-2 whitespace-nowrap">
                                        <span className="font-mono text-[11px] text-zinc-500">
                                          {c.stepIndex != null ? `#${c.stepIndex}` : '—'}
                                        </span>
                                        {c.agentRole === 'subagent' && (
                                          <span className="ml-1.5 px-1.5 py-0.5 text-[10px] rounded bg-amber-500/12 text-amber-600 dark:text-amber-300">
                                            {c.subagentRole || c.subagentType || 'subagent'}
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-2 pr-2 whitespace-nowrap">
                                        <span className="inline-flex items-center gap-1.5">
                                          <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: c.modelColor }} />
                                          <span>{c.modelLabel}</span>
                                        </span>
                                      </td>
                                      <td className="py-2 text-right text-emerald-600 dark:text-emerald-400">
                                        {formatCompactTokens(c.inputTokens)}
                                      </td>
                                      <td className="py-2 text-right text-amber-600 dark:text-amber-400">
                                        {formatCompactTokens(c.cacheReadTokens)}
                                      </td>
                                      <td className="py-2 text-right">{formatCompactTokens(c.outputTokens)}</td>
                                      <td className="py-2 text-right">{formatSeconds(c.ttftSec)}</td>
                                      <td className="py-2 text-right">{formatSpeed(c.effectiveSpeed)}</td>
                                      <td className="py-2 text-right font-mono text-emerald-600 dark:text-emerald-400">
                                        {formatUsdPrecise(c.costUSD)}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
