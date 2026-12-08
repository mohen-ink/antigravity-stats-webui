import React, { useMemo, useState } from 'react';
import type { EChartsOption } from 'echarts';
import { Coins, ArrowUpDown } from 'lucide-react';
import type { OverviewResponse } from '../api/client';
import type { ThemeMode } from '../store/prefs';
import { EChartBox } from '../components/EChartBox';
import {
  formatCompactTokens,
  formatExactNumber,
  formatSeconds,
  formatSpeed,
  formatUsd,
} from '../utils/format';

interface ModelsSpeedPageProps {
  data: OverviewResponse | null;
  theme: ThemeMode;
  onEditPricing: (pricingKey: string) => void;
  onFilterModelCalls: (modelKey: string) => void;
}

type SortKey = 'totalTokens' | 'calls' | 'cacheHitRate' | 'medianTps' | 'medianTtftSec' | 'costUSD';

export const ModelsSpeedPage: React.FC<ModelsSpeedPageProps> = ({
  data,
  theme,
  onEditPricing,
  onFilterModelCalls,
}) => {
  const [sortKey, setSortKey] = useState<SortKey>('totalTokens');
  const [sortDesc, setSortDesc] = useState(true);
  const isDark = theme === 'dark';

  const colors = useMemo(
    () => ({
      text: '#71717a',
      textStrong: isDark ? '#f4f4f5' : '#18181b',
      splitLine: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(24,24,27,0.07)',
      tooltipBg: isDark ? '#18191d' : '#ffffff',
      tooltipBorder: isDark ? 'rgba(255,255,255,0.12)' : '#e4e4e7',
    }),
    [isDark]
  );

  const models = useMemo(() => {
    const list = (data?.modelBreakdown || []).slice();
    list.sort((a, b) => {
      const va = Number(a[sortKey] ?? -1);
      const vb = Number(b[sortKey] ?? -1);
      return sortDesc ? vb - va : va - vb;
    });
    return list;
  }, [data?.modelBreakdown, sortKey, sortDesc]);

  const toggleSort = (k: SortKey) => {
    if (sortKey === k) setSortDesc(!sortDesc);
    else {
      setSortKey(k);
      setSortDesc(true);
    }
  };

  // 各模型生成速度对比（翠绿 + 暖琥珀，零蓝紫）
  const speedBarOption = useMemo<EChartsOption>(() => {
    const withSpeed = (data?.modelBreakdown || [])
      .filter((m) => m.medianTps != null || m.avgTps != null)
      .slice(0, 10)
      .reverse();

    return {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: colors.tooltipBg,
        borderColor: colors.tooltipBorder,
        textStyle: { color: colors.textStrong, fontSize: 12 },
      },
      legend: {
        top: 0,
        right: 0,
        textStyle: { color: colors.text, fontSize: 11 },
      },
      grid: { left: 12, right: 48, top: 34, bottom: 24, containLabel: true },
      xAxis: {
        type: 'value',
        name: 'tok/s',
        nameGap: 8,
        nameTextStyle: { color: colors.text, fontSize: 11 },
        splitLine: { lineStyle: { color: colors.splitLine } },
        axisLabel: { color: colors.text, fontSize: 11 },
      },
      yAxis: {
        type: 'category',
        data: withSpeed.map((m) => m.label),
        axisLine: { lineStyle: { color: colors.splitLine } },
        axisLabel: { color: colors.textStrong, fontSize: 11, width: 150, overflow: 'truncate' },
      },
      series: [
        {
          name: '中位 TPS',
          type: 'bar',
          barMaxWidth: 13,
          itemStyle: { color: '#10b981', borderRadius: [0, 4, 4, 0] },
          data: withSpeed.map((m) => m.medianTps ?? 0),
        },
        {
          name: '平均 TPS',
          type: 'bar',
          barMaxWidth: 13,
          itemStyle: { color: '#f59e0b', borderRadius: [0, 4, 4, 0] },
          data: withSpeed.map((m) => m.avgTps ?? 0),
        },
      ],
    };
  }, [data?.modelBreakdown, colors]);

  // TTFT vs TPS 散点分布图
  const scatterOption = useMemo<EChartsOption>(() => {
    const samples = data?.speedDistribution || [];
    const byModel = new Map<string, { label: string; color: string; pts: any[] }>();
    for (const s of samples) {
      let g = byModel.get(s.modelKey);
      if (!g) {
        g = { label: s.label, color: s.color, pts: [] };
        byModel.set(s.modelKey, g);
      }
      g.pts.push([s.ttftSec, s.tps, s.outputTokens, s.label]);
    }
    const groups = Array.from(byModel.values()).slice(0, 8);

    return {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        backgroundColor: colors.tooltipBg,
        borderColor: colors.tooltipBorder,
        textStyle: { color: colors.textStrong, fontSize: 12 },
        formatter: (p: any) => {
          const [ttft, tps, out, label] = p.data || [];
          return `
            <div style="font-variant-numeric:tabular-nums;">
              <div style="font-weight:600;margin-bottom:4px;">${label}</div>
              <div>首字延迟 TTFT：<b>${ttft}s</b></div>
              <div>生成速度 TPS：<b>${tps} tok/s</b></div>
              <div>输出 Token：${formatCompactTokens(out)}</div>
            </div>`;
        },
      },
      legend: {
        type: 'scroll',
        top: 0,
        textStyle: { color: colors.text, fontSize: 11 },
      },
      grid: { left: 12, right: 20, top: 52, bottom: 32, containLabel: true },
      xAxis: {
        type: 'value',
        name: 'TTFT (s)',
        nameLocation: 'middle',
        nameGap: 20,
        nameTextStyle: { color: colors.text, fontSize: 11 },
        splitLine: { lineStyle: { color: colors.splitLine } },
        axisLabel: { color: colors.text, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        name: 'TPS',
        nameTextStyle: { color: colors.text, fontSize: 11 },
        splitLine: { lineStyle: { color: colors.splitLine } },
        axisLabel: { color: colors.text, fontSize: 11 },
      },
      series: groups.map((g) => ({
        name: g.label,
        type: 'scatter',
        symbolSize: (val: number[]) => Math.min(18, Math.max(6, Math.sqrt((val[2] || 100) / 25))),
        itemStyle: { color: g.color, opacity: 0.78 },
        data: g.pts,
      })),
    };
  }, [data?.speedDistribution, colors]);

  return (
    <div className="space-y-6">
      {/* 速度图表 */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            各模型生成速度对比（TPS）
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5 mb-3">
            已过滤极短流式噪点，优先参考中位数以反映真实输出体感
          </p>
          <EChartBox option={speedBarOption} height={280} />
        </div>

        <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            首字延迟 (TTFT) vs 生成速度 (TPS) 分布
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5 mb-3">
            气泡大小代表单次输出量（越靠左上响应越快、吞吐越高）
          </p>
          <EChartBox option={scatterOption} height={280} />
        </div>
      </div>

      {/* 全模型对比表 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-zinc-200/80 dark:border-white/[0.07]">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            模型用量、速度与费用对比表
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5">
            点击表头排序，点击模型名查看对应调用日志，点击改价可自定义单价
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="border-b border-zinc-200/80 dark:border-white/[0.07] bg-zinc-50/80 dark:bg-white/[0.02] text-zinc-500">
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">模型</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('calls')}>
                  <span className="inline-flex items-center gap-1">调用次数 <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('totalTokens')}>
                  <span className="inline-flex items-center gap-1">总 Token <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">新输入</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">缓存读取</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">输出</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('cacheHitRate')}>
                  <span className="inline-flex items-center gap-1">缓存率 <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('medianTps')}>
                  <span className="inline-flex items-center gap-1">中位/均 TPS <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('medianTtftSec')}>
                  <span className="inline-flex items-center gap-1">中位 TTFT <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap cursor-pointer hover:text-zinc-900 dark:hover:text-zinc-100" onClick={() => toggleSort('costUSD')}>
                  <span className="inline-flex items-center gap-1">参考费用 <ArrowUpDown className="w-3 h-3" /></span>
                </th>
                <th className="py-3 px-4 text-right font-medium whitespace-nowrap">调价</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
              {models.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-zinc-500">暂无模型统计数据</td>
                </tr>
              ) : (
                models.map((m) => (
                  <tr key={m.modelKey} className="hover:bg-zinc-50/90 dark:hover:bg-white/[0.025]">
                    <td className="py-3 px-4">
                      <button
                        type="button"
                        onClick={() => onFilterModelCalls(m.modelKey)}
                        className="flex items-center gap-2 text-left hover:text-emerald-600 dark:hover:text-emerald-400 font-medium text-zinc-900 dark:text-zinc-100"
                      >
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: m.color }} />
                        <span>{m.label}</span>
                        <span className="text-[11px] text-zinc-400 font-normal">({m.sharePct}%)</span>
                      </button>
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-700 dark:text-zinc-300">
                      {formatExactNumber(m.calls)}
                    </td>
                    <td className="py-3 px-3 text-right font-semibold text-zinc-900 dark:text-zinc-100">
                      {formatCompactTokens(m.totalTokens)}
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-600 dark:text-zinc-300">
                      {formatCompactTokens(m.inputTokens)}
                    </td>
                    <td className="py-3 px-3 text-right text-amber-600 dark:text-amber-400">
                      {formatCompactTokens(m.cacheTokens)}
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-700 dark:text-zinc-200">
                      {formatCompactTokens(m.outputTokens)}
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-700 dark:text-zinc-300">
                      {m.cacheHitRate}%
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-800 dark:text-zinc-200">
                      <span>{formatSpeed(m.medianTps)}</span>
                      {m.avgTps != null && (
                        <span className="text-zinc-400 ml-1">/ {m.avgTps.toFixed(0)}</span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right text-zinc-600 dark:text-zinc-300">
                      {formatSeconds(m.medianTtftSec)}
                    </td>
                    <td className="py-3 px-3 text-right font-mono font-medium text-emerald-600 dark:text-emerald-400">
                      {m.isPriced ? formatUsd(m.costUSD) : <span className="text-zinc-400 font-sans font-normal">未定价</span>}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => onEditPricing(m.pricingKey)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 dark:border-white/[0.1] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400 dark:hover:border-white/[0.25] hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        <Coins className="w-3 h-3" />
                        改价
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
