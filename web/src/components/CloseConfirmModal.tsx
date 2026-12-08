import React, { useEffect, useState } from 'react';
import { Check, Minimize2, Power, X } from 'lucide-react';

interface CloseConfirmModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: (action: 'tray' | 'exit', remember: boolean) => void;
}

export const CloseConfirmModal: React.FC<CloseConfirmModalProps> = ({
  open,
  onCancel,
  onConfirm,
}) => {
  const [choice, setChoice] = useState<'tray' | 'exit'>('tray');
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    if (open) {
      setChoice('tray');
      setRemember(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="w-full max-w-md rounded-2xl border border-zinc-200 dark:border-white/[0.1] bg-white dark:bg-[#121316] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-200/90 dark:border-white/[0.08]">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              关闭窗口
            </h3>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              选择关闭后的行为，随时可在应用设置中更改
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="取消"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3">
          <button
            type="button"
            onClick={() => setChoice('tray')}
            className={`w-full text-left p-3.5 rounded-xl border transition-all flex items-start gap-3 ${
              choice === 'tray'
                ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-50 dark:bg-white/[0.05]'
                : 'border-zinc-200 dark:border-white/[0.08] hover:border-zinc-300 dark:hover:border-white/[0.16]'
            }`}
          >
            <div
              className={`mt-0.5 w-8 h-8 rounded-lg shrink-0 flex items-center justify-center ${
                choice === 'tray'
                  ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                  : 'bg-zinc-100 dark:bg-white/[0.06] text-zinc-500 dark:text-zinc-400'
              }`}
            >
              <Minimize2 className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                  最小化到托盘栏
                </span>
                <span className="px-1.5 py-0.5 text-[10px] rounded-md bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 font-medium">
                  推荐
                </span>
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 leading-relaxed">
                隐藏窗口并保持在系统托盘图标中，点击托盘可随时呼出。
              </p>
            </div>
            <div
              className={`mt-1 w-4 h-4 rounded-full border shrink-0 flex items-center justify-center ${
                choice === 'tray'
                  ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-900 dark:bg-zinc-100'
                  : 'border-zinc-300 dark:border-zinc-600'
              }`}
            >
              {choice === 'tray' && (
                <span className="w-1.5 h-1.5 rounded-full bg-white dark:bg-zinc-950" />
              )}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setChoice('exit')}
            className={`w-full text-left p-3.5 rounded-xl border transition-all flex items-start gap-3 ${
              choice === 'exit'
                ? 'border-rose-500/70 bg-rose-500/[0.05] dark:bg-rose-500/[0.08]'
                : 'border-zinc-200 dark:border-white/[0.08] hover:border-zinc-300 dark:hover:border-white/[0.16]'
            }`}
          >
            <div
              className={`mt-0.5 w-8 h-8 rounded-lg shrink-0 flex items-center justify-center ${
                choice === 'exit'
                  ? 'bg-rose-500 text-white'
                  : 'bg-zinc-100 dark:bg-white/[0.06] text-zinc-500 dark:text-zinc-400'
              }`}
            >
              <Power className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
                退出程序
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 leading-relaxed">
                完全关闭 Antigravity 本地观测台并移除托盘图标。
              </p>
            </div>
            <div
              className={`mt-1 w-4 h-4 rounded-full border shrink-0 flex items-center justify-center ${
                choice === 'exit'
                  ? 'border-rose-500 bg-rose-500'
                  : 'border-zinc-300 dark:border-zinc-600'
              }`}
            >
              {choice === 'exit' && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
            </div>
          </button>

          <button
            type="button"
            role="checkbox"
            aria-checked={remember}
            onClick={() => setRemember((v) => !v)}
            className="pt-1.5 flex items-center gap-2.5 cursor-pointer group text-left"
          >
            <span
              className={`w-4 h-4 rounded flex items-center justify-center border transition-colors shrink-0 ${
                remember
                  ? 'bg-zinc-900 border-zinc-900 text-white dark:bg-zinc-100 dark:border-zinc-100 dark:text-zinc-950'
                  : 'border-zinc-300 dark:border-white/[0.2] bg-white dark:bg-[#18191d] group-hover:border-zinc-400'
              }`}
            >
              {remember && <Check className="w-3 h-3 stroke-[2.5]" />}
            </span>
            <span className="text-xs text-zinc-600 dark:text-zinc-300">
              记住我的选择，下次关闭不再询问
            </span>
          </button>
        </div>

        <div className="px-5 py-3.5 border-t border-zinc-200/90 dark:border-white/[0.08] flex items-center justify-end gap-2 bg-zinc-50/70 dark:bg-[#0e0f12]">
          <button
            type="button"
            onClick={onCancel}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-white/[0.1] text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onConfirm(choice, remember)}
            className={`px-4 py-1.5 text-xs font-medium rounded-lg transition-opacity hover:opacity-90 ${
              choice === 'exit'
                ? 'bg-rose-600 text-white'
                : 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950'
            }`}
          >
            {choice === 'exit' ? '退出程序' : '最小化到托盘'}
          </button>
        </div>
      </div>
    </div>
  );
};
