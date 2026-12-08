import React, { useState } from 'react';
import { X, RotateCcw, Sliders } from 'lucide-react';
import { formatCompactTokens } from '../utils/format';

interface ModelLimitRow {
  modelKey: string;
  label: string;
  color: string;
  defaultLimit: number;
}

interface ContextLimitsModalProps {
  open: boolean;
  onClose: () => void;
  models: ModelLimitRow[];
  overrides: Record<string, number>;
  onSave: (nextOverrides: Record<string, number>) => void;
}

const PRESETS = [128000, 200000, 500000, 1000000, 2000000];

export const ContextLimitsModal: React.FC<ContextLimitsModalProps> = ({
  open,
  onClose,
  models,
  overrides,
  onSave,
}) => {
  const [draft, setDraft] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const [k, v] of Object.entries(overrides)) {
      init[k] = String(v);
    }
    return init;
  });

  if (!open) return null;

  const handleApply = () => {
    const next: Record<string, number> = {};
    for (const [k, raw] of Object.entries(draft)) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 1000) {
        next[k.toLowerCase()] = Math.round(n);
      }
    }
    onSave(next);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-zinc-200 dark:border-white/[0.1] bg-white dark:bg-[#121316] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-white/[0.08]">
          <div className="flex items-center gap-2.5">
            <Sliders className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                模型上下文参考上限（仅存浏览器）
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                仅用于计算展示百分比与参考警戒线，绝不修改 Antigravity 宿主配置。
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-[60vh] overflow-y-auto divide-y divide-zinc-100 dark:divide-white/[0.06]">
          {models.length === 0 ? (
            <div className="p-8 text-center text-sm text-zinc-500">暂无已识别模型</div>
          ) : (
            models.map((m) => {
              const key = m.modelKey.toLowerCase();
              const val = draft[key] ?? '';
              return (
                <div key={key} className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: m.color }} />
                      <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
                        {m.label}
                      </span>
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 tabular-nums">
                      默认参考: {formatCompactTokens(m.defaultLimit)} ({m.defaultLimit.toLocaleString()})
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="hidden sm:flex items-center gap-1">
                      {PRESETS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => setDraft((prev) => ({ ...prev, [key]: String(p) }))}
                          className={`px-2 py-0.5 text-[11px] rounded-md border tabular-nums transition-colors ${
                            Number(val) === p
                              ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900 font-medium'
                              : 'border-zinc-200 dark:border-white/[0.08] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200'
                          }`}
                        >
                          {formatCompactTokens(p)}
                        </button>
                      ))}
                    </div>
                    <input
                      type="number"
                      min={1000}
                      step={10000}
                      placeholder={String(m.defaultLimit)}
                      value={val}
                      onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                      className="w-28 px-2.5 py-1 text-xs rounded-lg border border-zinc-300 dark:border-white/[0.12] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 tabular-nums focus:outline-none focus:border-emerald-500"
                    />
                    {val && (
                      <button
                        type="button"
                        title="恢复默认"
                        onClick={() =>
                          setDraft((prev) => {
                            const copy = { ...prev };
                            delete copy[key];
                            return copy;
                          })
                        }
                        className="p-1 text-zinc-400 hover:text-rose-500"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="px-6 py-3.5 border-t border-zinc-200 dark:border-white/[0.08] flex items-center justify-between bg-zinc-50/70 dark:bg-[#0e0f12]">
          <button
            type="button"
            onClick={() => setDraft({})}
            className="text-xs text-zinc-500 hover:text-rose-500 flex items-center gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            全部清空恢复默认
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-white/[0.1] text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleApply}
              className="px-4 py-1.5 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90"
            >
              保存设置
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
