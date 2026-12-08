import React, { useEffect, useState } from 'react';
import {
  Check,
  Plus,
  RotateCcw,
  Save,
  ShieldCheck,
  Search,
} from 'lucide-react';
import { api, type PricingConfigResponse, type PricingModelItem } from '../api/client';
import { formatCompactTokens, formatExactNumber } from '../utils/format';

interface PricingPageProps {
  highlightModelKey?: string | null;
  onPricingChanged: () => void;
}

interface DraftRow {
  input: string;
  cache: string;
  output: string;
}

const STATUS_META: Record<PricingModelItem['status'], { label: string; cls: string }> = {
  custom: {
    label: '自定义',
    cls: 'bg-amber-500/12 text-amber-600 dark:text-amber-400 border-amber-500/25',
  },
  builtin: {
    label: '内置默认',
    cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
  },
  cached: {
    label: '本地缓存',
    cls: 'bg-zinc-500/10 text-zinc-600 dark:text-zinc-300 border-zinc-500/20',
  },
  unpriced: {
    label: '未定价',
    cls: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20',
  },
};

export const PricingPage: React.FC<PricingPageProps> = ({
  highlightModelKey,
  onPricingChanged,
}) => {
  const [config, setConfig] = useState<PricingConfigResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState<Record<string, DraftRow>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const [newKey, setNewKey] = useState('');
  const [newInput, setNewInput] = useState('');
  const [newCache, setNewCache] = useState('');
  const [newOutput, setNewOutput] = useState('');

  const syncDraftsFromConfig = (cfg: PricingConfigResponse) => {
    const next: Record<string, DraftRow> = {};
    for (const m of cfg.models) {
      next[m.modelKey] = {
        input: m.effectiveRule ? String(m.effectiveRule.inputPerMillion) : '',
        cache: m.effectiveRule ? String(m.effectiveRule.cacheReadPerMillion) : '',
        output: m.effectiveRule ? String(m.effectiveRule.outputPerMillion) : '',
      };
    }
    setDrafts(next);
  };

  const loadConfig = async () => {
    setLoading(true);
    try {
      const res = await api.getPricing();
      setConfig(res);
      syncDraftsFromConfig(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadConfig();
  }, []);

  useEffect(() => {
    if (highlightModelKey) setSearch(highlightModelKey);
  }, [highlightModelKey]);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2600);
  };

  const handleSaveRow = async (modelKey: string) => {
    const d = drafts[modelKey];
    if (!d) return;
    const inp = Number(d.input);
    const outp = Number(d.output);
    const cache = d.cache.trim() === '' ? Number((inp * 0.1).toFixed(4)) : Number(d.cache);
    if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(outp) || outp < 0 || !Number.isFinite(cache) || cache < 0) {
      showToast('请输入有效的非负数字单价');
      return;
    }
    setSavingKey(modelKey);
    try {
      const res = await api.savePricing(modelKey, {
        inputPerMillion: inp,
        cacheReadPerMillion: cache,
        outputPerMillion: outp,
      });
      setConfig(res.config);
      syncDraftsFromConfig(res.config);
      onPricingChanged();
      showToast(`已更新 ${modelKey} 单价，全站费用已实时重算`);
    } catch (err: any) {
      showToast(`保存失败: ${err?.message || '未知错误'}`);
    } finally {
      setSavingKey(null);
    }
  };

  const handleResetRow = async (modelKey: string) => {
    setSavingKey(modelKey);
    try {
      const res = await api.deletePricing(modelKey);
      setConfig(res.config);
      syncDraftsFromConfig(res.config);
      onPricingChanged();
      showToast(`已恢复 ${modelKey} 默认单价`);
    } finally {
      setSavingKey(null);
    }
  };

  const handleResetAll = async () => {
    if (!window.confirm('确定清空所有自定义模型价格并恢复默认？')) return;
    setSavingKey('__all__');
    try {
      const res = await api.resetAllPricing();
      setConfig(res.config);
      syncDraftsFromConfig(res.config);
      onPricingChanged();
      showToast('已全部恢复默认单价');
    } finally {
      setSavingKey(null);
    }
  };

  const handleAddNew = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = newKey.trim().toLowerCase();
    const inp = Number(newInput);
    const outp = Number(newOutput);
    const cache = newCache.trim() === '' ? Number((inp * 0.1).toFixed(4)) : Number(newCache);
    if (!key) return showToast('请填写模型标识 (如 gemini-4-neon)');
    if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(outp) || outp < 0 || !Number.isFinite(cache) || cache < 0) {
      return showToast('单价必须为大于等于 0 的数字');
    }
    setSavingKey('__new__');
    try {
      const res = await api.savePricing(key, {
        inputPerMillion: inp,
        cacheReadPerMillion: cache,
        outputPerMillion: outp,
      });
      setConfig(res.config);
      syncDraftsFromConfig(res.config);
      setNewKey('');
      setNewInput('');
      setNewCache('');
      setNewOutput('');
      onPricingChanged();
      showToast(`已新增自定义价格: ${key}`);
    } catch (err: any) {
      showToast(`添加失败: ${err?.message || '未知错误'}`);
    } finally {
      setSavingKey(null);
    }
  };

  const filteredModels = (config?.models || []).filter((m) => {
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return m.modelKey.toLowerCase().includes(q) || m.label.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-5">
      {/* 顶部说明 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] px-5 py-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-xs">
          <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
          <div>
            <div className="font-medium text-zinc-900 dark:text-zinc-100">
              自定义模型单价（单位：USD / 1M Tokens）
            </div>
            <div className="text-zinc-500 mt-0.5">
              优先级：<b>自定义价格</b> &gt; 内置默认价 &gt; 本地只读缓存。修改仅保存在本项目
              <code className="mx-1 px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-white/[0.07] text-[11px]">
                data/custom-pricing.json
              </code>
              ，绝不修改原 Antigravity 目录。
            </div>
          </div>
        </div>
        {config && config.customCount > 0 && (
          <button
            type="button"
            disabled={savingKey === '__all__'}
            onClick={handleResetAll}
            className="h-8 px-3 text-xs font-medium rounded-lg border border-rose-500/30 text-rose-500 hover:bg-rose-500/10 inline-flex items-center gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            全部恢复默认 ({config.customCount})
          </button>
        )}
      </div>

      {toast && (
        <div className="fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 text-xs font-medium shadow-2xl flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-emerald-400 dark:text-emerald-600" />
          {toast}
        </div>
      )}

      {/* 新增模型单价 */}
      <form
        onSubmit={handleAddNew}
        className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] p-5"
      >
        <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 mb-3 flex items-center gap-1.5">
          <Plus className="w-3.5 h-3.5 text-emerald-500" />
          添加或覆盖指定模型单价
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          <input
            type="text"
            value={newKey}
            onChange={(e) => setNewKey(e.target.value)}
            placeholder="模型 key (如 gemini-4-neon)"
            className="h-9 px-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500"
          />
          <input
            type="number"
            step="0.0001"
            min="0"
            value={newInput}
            onChange={(e) => setNewInput(e.target.value)}
            placeholder="输入单价 $/1M"
            className="h-9 px-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 tabular-nums placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500"
          />
          <input
            type="number"
            step="0.0001"
            min="0"
            value={newCache}
            onChange={(e) => setNewCache(e.target.value)}
            placeholder="缓存读 $/1M (留空=输入×0.1)"
            className="h-9 px-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 tabular-nums placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500"
          />
          <input
            type="number"
            step="0.0001"
            min="0"
            value={newOutput}
            onChange={(e) => setNewOutput(e.target.value)}
            placeholder="输出单价 $/1M"
            className="h-9 px-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 tabular-nums placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500"
          />
          <button
            type="submit"
            disabled={savingKey === '__new__'}
            className="h-9 px-3 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90 inline-flex items-center justify-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            保存并生效
          </button>
        </div>
      </form>

      {/* 模型单价表 */}
      <div className="rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-white dark:bg-[#121316] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-zinc-200/80 dark:border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
          <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            全部模型价格表 ({filteredModels.length})
          </div>
          <div className="relative w-64">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="筛选模型 key 或名称…"
              className="w-full h-8 pl-8 pr-3 text-xs rounded-lg border border-zinc-200 dark:border-white/[0.09] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-emerald-500"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="border-b border-zinc-200/80 dark:border-white/[0.07] bg-zinc-50/80 dark:bg-white/[0.02] text-zinc-500">
                <th className="py-3 px-4 text-left font-medium whitespace-nowrap">模型 / Key</th>
                <th className="py-3 px-3 text-left font-medium whitespace-nowrap">状态</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">历史调用 / 用量</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">输入 ($/1M)</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">缓存读 ($/1M)</th>
                <th className="py-3 px-3 text-right font-medium whitespace-nowrap">输出 ($/1M)</th>
                <th className="py-3 px-4 text-right font-medium whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 dark:divide-white/[0.06]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-zinc-500">正在加载价格表…</td>
                </tr>
              ) : (
                filteredModels.map((m) => {
                  const st = STATUS_META[m.status];
                  const d = drafts[m.modelKey] || { input: '', cache: '', output: '' };
                  const isDirty =
                    d.input !== String(m.effectiveRule?.inputPerMillion ?? '') ||
                    d.cache !== String(m.effectiveRule?.cacheReadPerMillion ?? '') ||
                    d.output !== String(m.effectiveRule?.outputPerMillion ?? '');

                  return (
                    <tr key={m.modelKey} className="hover:bg-zinc-50/80 dark:hover:bg-white/[0.02]">
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2.5">
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: m.color }} />
                          <div>
                            <div className="font-medium text-zinc-900 dark:text-zinc-100">{m.label}</div>
                            <div className="font-mono text-[11px] text-zinc-400">{m.modelKey}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3">
                        <span className={`inline-flex px-2 py-0.5 rounded-md text-[11px] font-medium border ${st.cls}`}>
                          {st.label}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right text-zinc-500">
                        {m.observedCalls > 0 ? (
                          <div>
                            <div className="text-zinc-800 dark:text-zinc-200 font-medium">
                              {formatCompactTokens(m.observedTokens)}
                            </div>
                            <div className="text-[11px]">{formatExactNumber(m.observedCalls)} 次</div>
                          </div>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-3 px-3 text-right">
                        <input
                          type="number"
                          step="0.0001"
                          min="0"
                          value={d.input}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [m.modelKey]: { ...d, input: e.target.value },
                            }))
                          }
                          className="w-24 px-2.5 py-1 text-right rounded-md border border-zinc-200 dark:border-white/[0.1] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-emerald-500"
                        />
                      </td>
                      <td className="py-3 px-3 text-right">
                        <input
                          type="number"
                          step="0.0001"
                          min="0"
                          value={d.cache}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [m.modelKey]: { ...d, cache: e.target.value },
                            }))
                          }
                          className="w-24 px-2.5 py-1 text-right rounded-md border border-zinc-200 dark:border-white/[0.1] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-emerald-500"
                        />
                      </td>
                      <td className="py-3 px-3 text-right">
                        <input
                          type="number"
                          step="0.0001"
                          min="0"
                          value={d.output}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [m.modelKey]: { ...d, output: e.target.value },
                            }))
                          }
                          className="w-24 px-2.5 py-1 text-right rounded-md border border-zinc-200 dark:border-white/[0.1] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-emerald-500"
                        />
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={!isDirty || savingKey === m.modelKey}
                            onClick={() => handleSaveRow(m.modelKey)}
                            className={`px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors ${
                              isDirty
                                ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90'
                                : 'bg-zinc-100 dark:bg-white/[0.05] text-zinc-400 cursor-not-allowed'
                            }`}
                          >
                            <Save className="w-3 h-3" />
                            保存
                          </button>
                          {m.isCustom && (
                            <button
                              type="button"
                              title="恢复默认价格"
                              disabled={savingKey === m.modelKey}
                              onClick={() => handleResetRow(m.modelKey)}
                              className="p-1 rounded-md border border-zinc-200 dark:border-white/[0.1] text-zinc-500 hover:text-rose-500 hover:border-rose-500/40"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
