import React, { useMemo, useState } from 'react';
import type { EChartsOption } from 'echarts';
import {
  Activity,
  Coins,
  Cpu,
  Database,
  Gauge,
  Timer,
  BarChart3,
  TrendingUp,
} from 'lucide-react';
import type { OverviewResponse } from '../api/client';
import type { ThemeMode } from '../store/prefs';
import { KpiCard } from '../components/KpiCard';
import { EChartBox } from '../components/EChartBox';
import {
  formatCompactTokens,
  formatExactNumber,
  formatSeconds,
  formatSpeed,
  formatUsd,
} from '../utils/format';

interface OverviewPageProps {
  data: OverviewResponse | null;
  loading: boolean;
  theme: ThemeMode;
  onSelectDate?: (date: string) => void;
  onSelectModel?: (modelKey: string) => void;
}

export const OverviewPage: React.FC<OverviewPageProps> = ({
  data,
  loading,
  theme,
  onSelectDate,
  onSelectModel,
}) => {
  const [trendMode, setTrendMode] = useState<'bar' | 'area'>('bar');
  const isDark = theme === 'dark';

  const chartColors = useMemo(
    () => ({
      text: isDark ? '#71717a' : '#71717a',
      textStrong: isDark ? '#f4f4f5' : '#18181b',
      splitLine: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(24,24,27,0.07)',
      tooltipBg: isDark ? '#18191d' : '#ffffff',
      tooltipBorder: isDark ? 'rgba(255,255,255,0.12)' : '#e4e4e7',
      surface: isDark ? '#121316' : '#ffffff',
    }),
    [isDark]
  );

  // 1. 每日 Token 堆叠趋势图（纯绿 + 琥珀 + 中性银灰，零蓝紫）
  const dailyTrendOption = useMemo<EChartsOption>(() => {
    const series = data?.dailySeries || [];
    const dates = series.map((d) => d.date);
    const seriesType = trendMode === 'bar' ? 'bar' : 'line';

    return {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: trendMode === 'bar' ? 'shadow' : 'line' },
        backgroundColor: chartColors.tooltipBg,
        borderColor: chartColors.tooltipBorder,
        textStyle: { color: chartColors.textStrong, fontSize: 12 },
        formatter: (params: any) => {
          const idx = params?.[0]?.dataIndex;
          const row = series[idx];
          if (!row) return '';
          return `
            <div style="min-width:196px;font-variant-numeric:tabular-nums;">
              <div style="font-weight:600;margin-bottom:6px;">${row.date}</div>
              <div style="display:flex;justify-content:space-between;gap:12px;"><span>总 Token</span><b>${formatCompactTokens(row.total)}</b></div>
              <div style="display:flex;justify-content:space-between;gap:12px;color:#10b981;"><span>缓存读取</span><span>${formatCompactTokens(row.cache)} (${row.cacheHitRate}%)</span></div>
              <div style="display:flex;justify-content:space-between;gap:12px;color:#f59e0b;"><span>新输入</span><span>${formatCompactTokens(row.input)}</span></div>
              <div style="display:flex;justify-content:space-between;gap:12px;color:${isDark ? '#d4d4d8' : '#52525b'};"><span>输出</span><span>${formatCompactTokens(row.output)}</span></div>
              <div style="margin-top:6px;padding-top:6px;border-top:1px solid ${chartColors.splitLine};display:flex;justify-content:space-between;">
                <span>调用 ${row.calls} 次</span>
                <span style="color:#10b981;font-weight:600;">${formatUsd(row.costUSD)}</span>
              </div>
            </div>`;
        },
      },
      legend: {
        top: 0,
        right: 0,
        textStyle: { color: chartColors.text, fontSize: 11 },
        itemWidth: 10,
        itemHeight: 10,
      },
      grid: { left: 12, right: 16, top: 36, bottom: 24, containLabel: true },
      xAxis: {
        type: 'category',
        data: dates,
        axisLine: { lineStyle: { color: chartColors.splitLine } },
        axisLabel: { color: chartColors.text, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: chartColors.splitLine } },
        axisLabel: {
          color: chartColors.text,
          fontSize: 11,
          formatter: (v: number) => formatCompactTokens(v),
        },
      },
      series: [
        {
          name: '缓存读取',
          type: seriesType,
          stack: 'tokens',
          smooth: trendMode === 'area',
          areaStyle: trendMode === 'area' ? { opacity: 0.22 } : undefined,
          itemStyle: { color: '#10b981' },
          barMaxWidth: 26,
          data: series.map((d) => d.cache),
        },
        {
          name: '新输入',
          type: seriesType,
          stack: 'tokens',
          smooth: trendMode === 'area',
          areaStyle: trendMode === 'area' ? { opacity: 0.28 } : undefined,
          itemStyle: { color: '#f59e0b' },
          barMaxWidth: 26,
          data: series.map((d) => d.input),
        },
        {
          name: '输出',
          type: seriesType,
          stack: 'tokens',
          smooth: trendMode === 'area',
          areaStyle: trendMode === 'area' ? { opacity: 0.3 } : undefined,
          itemStyle: {
            color: isDark ? '#d4d4d8' : '#52525b',
            borderRadius: trendMode === 'bar' ? [4, 4, 0, 0] : 0,
          },
          barMaxWidth: 26,
          data: series.map((d) => d.output),
        },
      ],
    };
  }, [data?.dailySeries, trendMode, isDark, chartColors]);

  // 2. 模型消耗环形图
  const modelShareOption = useMemo<EChartsOption>(() => {
    const top = (data?.modelBreakdown || []).slice(0, 8);
    return {
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'item',
        backgroundColor: chartColors.tooltipBg,
        borderColor: chartColors.tooltipBorder,
        textStyle: { color: chartColors.textStrong, fontSize: 12 },
        formatter: (p: any) => {
          const item = top[p.dataIndex];
          if (!item) return '';
          return `
            <div style="font-variant-numeric:tabular-nums;">
              <div style="font-weight:600;margin-bottom:4px;">${item.label}</div>
              <div>总用量：<b>${formatCompactTokens(item.totalTokens)}</b> (${item.sharePct}%)</div>
              <div>调用次数：${formatExactNumber(item.calls)} 次</div>
              <div>缓存命中：${item.cacheHitRate}%</div>
              <div>参考费用：<b style="color:#10b981;">${formatUsd(item.costUSD)}</b></div>
            </div>`;
        },
      },
      series: [
        {
          type: 'pie',
          radius: ['58%', '82%'],
          center: ['50%', '50%'],
          avoidLabelOverlap: true,
          itemStyle: {
            borderRadius: 4,
            borderColor: chartColors.surface,
            borderWidth: 2,
          },
          label: { show: false },
          data: top.map((m) => ({
            name: m.label,
            value: m.totalTokens,
            itemStyle: { color: m.color },
          })),
        },
      ],
    };
  }, [data?.modelBreakdown, chartColors]);

  // 3. 日历活跃热力图（经典 GitHub 翠绿阶梯）
  const heatmapOption = useMemo<EChartsOption>(() => {
    const items = data?.heatmapData || [];
    const maxVal = items.reduce((m, d) => Math.max(m, d.total), 0) || 1;
    const latestDate = items.length ? items[items.length - 1].date : new Date().toISOString().slice(0, 10);
    const endDateObj = new Date(latestDate + 'T00:00:00');
    const startDateObj = new Date(endDateObj);
    startDateObj.setDate(endDateObj.getDate() - 180);
    const pad = (n: number) => String(n).padStart(2, '0');
    const rangeStart = `${startDateObj.getFullYear()}-${pad(startDateObj.getMonth() + 1)}-${pad(startDateObj.getDate())}`;
    const rangeEnd = `${endDateObj.getFullYear()}-${pad(endDateObj.getMonth() + 1)}-${pad(endDateObj.getDate())}`;

    const byDate = new Map(items.map((d) => [d.date, d]));

    return {
      backgroundColor: 'transparent',
      tooltip: {
        backgroundColor: chartColors.tooltipBg,
        borderColor: chartColors.tooltipBorder,
        textStyle: { color: chartColors.textStrong, fontSize: 12 },
        formatter: (p: any) => {
          const dk = p.value?.[0];
          const row = byDate.get(dk);
          if (!row) return `${dk}: 无记录`;
          return `
            <div style="font-variant-numeric:tabular-nums;">
              <div style="font-weight:600;margin-bottom:4px;">${row.date}</div>
              <div>总消耗：<b>${formatCompactTokens(row.total)}</b></div>
              <div>调用：${row.calls} 次 · 缓存命中 ${row.cacheHitRate}%</div>
              <div>参考费用：<b style="color:#10b981;">${formatUsd(row.costUSD)}</b></div>
            </div>`;
        },
      },
      visualMap: {
        type: 'piecewise',
        orient: 'horizontal',
        right: 8,
        top: 0,
        itemWidth: 11,
        itemHeight: 11,
        textStyle: { color: chartColors.text, fontSize: 11 },
        pieces: [
          { min: 1, max: maxVal * 0.15, label: '低', color: isDark ? '#064e3b' : '#d1fae5' },
          { min: maxVal * 0.15, max: maxVal * 0.4, label: '中', color: isDark ? '#047857' : '#6ee7b7' },
          { min: maxVal * 0.4, max: maxVal * 0.72, label: '高', color: isDark ? '#10b981' : '#10b981' },
          { min: maxVal * 0.72, label: '峰值', color: isDark ? '#6ee7b7' : '#047857' },
        ],
      },
      calendar: {
        top: 34,
        left: 34,
        right: 16,
        bottom: 12,
        range: [rangeStart, rangeEnd],
        cellSize: ['auto', 16],
        splitLine: { show: false },
        itemStyle: {
          borderWidth: 3,
          borderColor: chartColors.surface,
          color: isDark ? '#1c1d22' : '#f4f4f5',
          borderRadius: 3,
        },
        yearLabel: { show: false },
        monthLabel: { color: chartColors.text, fontSize: 11, nameMap: 'ZH' },
        dayLabel: { color: chartColors.text, fontSize: 10, firstDay: 1, nameMap: 'ZH' },
      },
      series: [
        {
          type: 'heatmap',
          coordinateSystem: 'calendar',
          data: items.map((d) => [d.date, d.total]),
        },
      ],
    };
  }, [data?.heatmapData, isDark, chartColors]);

  const k = data?.kpis;

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4 animate-pulse">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-28 rounded-xl bg-zinc-200/70 dark:bg-white/[0.04]" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* KPI 卡片 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
        <KpiCard
          label="总消耗 Token"
          value={formatCompactTokens(k?.totalTokens)}
          badge={`${k?.activeDays ?? 0} 活跃天`}
          sub={`输入 ${formatCompactTokens(k?.inputTokens)} · 缓存 ${formatCompactTokens(k?.cacheTokens)} · 输出 ${formatCompactTokens(k?.outputTokens)}`}
          icon={<Cpu className="w-4 h-4" />}
        />
        <KpiCard
          label="LLM 调用次数"
          value={formatExactNumber(k?.callCount)}
          badge={`${k?.sessionCount ?? 0} 会话`}
          sub={`Desktop ${formatCompactTokens(data?.sourceTotals.desktop)} · CLI ${formatCompactTokens(data?.sourceTotals.cli)}`}
          icon={<Activity className="w-4 h-4" />}
        />
        <KpiCard
          label="Prompt 缓存命中率"
          value={`${k?.cacheHitRate ?? 0}%`}
          valueTone="emerald"
          sub={`缓存读取 ${formatCompactTokens(k?.cacheTokens)} / 总输入 ${formatCompactTokens((k?.inputTokens || 0) + (k?.cacheTokens || 0))}`}
          icon={<Database className="w-4 h-4" />}
        />
        <KpiCard
          label="API 参考费用"
          value={formatUsd(k?.estimatedCostUSD)}
          valueTone="emerald"
          badge={k?.unpricedCalls ? `${k.unpricedCalls} 未定价` : '全计价'}
          sub={`已计价 ${formatExactNumber(k?.pricedCalls)} 次调用（按当前单价实时计算）`}
          icon={<Coins className="w-4 h-4" />}
        />
        <KpiCard
          label="生成速度（中位 TPS）"
          value={formatSpeed(k?.medianTps)}
          sub={`平均 ${formatSpeed(k?.avgTps)} · 有效流式样本 ${formatExactNumber(k?.speedSamples)} 条`}
          icon={<Gauge className="w-4 h-4" />}
        />
        <KpiCard
          label="首字延迟（中位 TTFT）"
          value={formatSeconds(k?.medianTtftSec)}
          sub={`平均首字延迟 ${formatSeconds(k?.avgTtftSec)}`}
          icon={<Timer className="w-4 h-4" />}
        />
      </div>

      {/* 趋势图 + 模型分布 */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                每日 Token 消耗趋势
              </h2>
              <p className="text-xs text-zinc-500 mt-0.5">
                点击柱体可跳转查看当日逐次调用明细
              </p>
            </div>
            <div className="inline-flex items-center gap-0.5 text-xs">
              <button
                type="button"
                onClick={() => setTrendMode('bar')}
                className={`px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors ${
                  trendMode === 'bar'
                    ? 'bg-zinc-900 text-white dark:bg-white/[0.1] dark:text-zinc-100 font-medium'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <BarChart3 className="w-3.5 h-3.5" />
                堆叠柱
              </button>
              <button
                type="button"
                onClick={() => setTrendMode('area')}
                className={`px-2.5 py-1 rounded-md flex items-center gap-1 transition-colors ${
                  trendMode === 'area'
                    ? 'bg-zinc-900 text-white dark:bg-white/[0.1] dark:text-zinc-100 font-medium'
                    : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                面积图
              </button>
            </div>
          </div>
          {data && data.dailySeries.length > 0 ? (
            <EChartBox
              option={dailyTrendOption}
              height={295}
              onClick={(params) => {
                const dk = data.dailySeries[params?.dataIndex]?.date;
                if (dk && onSelectDate) onSelectDate(dk);
              }}
            />
          ) : (
            <div className="h-[295px] flex items-center justify-center text-sm text-zinc-500">
              当前时间范围内暂无调用记录
            </div>
          )}
        </div>

        <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5 flex flex-col">
          <div className="mb-2">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              模型用量分布
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              按当前周期 Token 消耗占比排序
            </p>
          </div>
          {data && data.modelBreakdown.length > 0 ? (
            <>
              <EChartBox option={modelShareOption} height={170} />
              <div className="mt-3 space-y-1 overflow-y-auto max-h-[146px] pr-1">
                {data.modelBreakdown.slice(0, 7).map((m) => (
                  <button
                    key={m.modelKey}
                    type="button"
                    onClick={() => onSelectModel?.(m.modelKey)}
                    className="w-full flex items-center justify-between gap-2 text-left text-xs px-2 py-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-white/[0.04] transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: m.color }} />
                      <span className="truncate text-zinc-700 dark:text-zinc-200 font-medium">
                        {m.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2.5 shrink-0 tabular-nums">
                      <span className="text-zinc-500">{m.sharePct}%</span>
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                        {formatCompactTokens(m.totalTokens)}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
              暂无模型分布数据
            </div>
          )}
        </div>
      </div>

      {/* 活跃日历热力图 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5">
        <div className="mb-1">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            历史活跃热力图（近 180 天）
          </h2>
          <p className="text-xs text-zinc-500 mt-0.5">
            点击任意有记录的日期可筛选该日调用明细
          </p>
        </div>
        <EChartBox
          option={heatmapOption}
          height={178}
          onClick={(params) => {
            const dk = params?.value?.[0];
            if (typeof dk === 'string' && onSelectDate) onSelectDate(dk);
          }}
        />
      </div>
    </div>
  );
};
