import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Globe,
  MessageSquare,
  Minimize2,
  Moon,
  Power,
  RefreshCw,
  RotateCcw,
  Settings,
  Sliders,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import type { CloseBehavior, UserPrefs } from '../store/prefs';
import type {
  DesktopAppMeta,
  UpdateCheckResult,
  UpdateProgressEvent,
} from '../utils/tauri';
import { openExternalUrl } from '../utils/tauri';
import { formatCompactTokens } from '../utils/format';

export interface ModelLimitRow {
  modelKey: string;
  label: string;
  color: string;
  defaultLimit: number;
}

export type SettingsTab = 'general' | 'limits' | 'update';

export interface UpdateControllerState {
  meta: DesktopAppMeta | null;
  info: UpdateCheckResult | null;
  checking: boolean;
  installing: boolean;
  progress: UpdateProgressEvent | null;
  error: string | null;
  onCheck: (overrideMirror?: string) => void;
  onInstall: () => void;
}

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  isDesktop: boolean;
  prefs: UserPrefs;
  models: ModelLimitRow[];
  updater?: UpdateControllerState;
  onClose: () => void;
  onUpdatePrefs: (patch: Partial<UserPrefs>) => void;
}

const PRESETS = [128000, 200000, 500000, 1000000, 2000000];

const MIRROR_PRESETS: Array<{ label: string; value: string }> = [
  { label: '直连 GitHub', value: '' },
  { label: 'gh-proxy.com', value: 'https://gh-proxy.com/' },
  { label: 'ghfast.top', value: 'https://ghfast.top/' },
  { label: 'ghproxy.net', value: 'https://ghproxy.net/' },
];

function previewMirrorUrl(rawUrl: string, mirror: string): string {
  const trimmed = mirror.trim();
  if (!trimmed) return rawUrl;
  if (trimmed.includes('{url}')) return trimmed.replace('{url}', rawUrl);
  const withScheme =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;
  const prefix = withScheme.endsWith('/') ? withScheme : `${withScheme}/`;
  return `${prefix}${rawUrl}`;
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const CLOSE_OPTIONS: Array<{
  id: CloseBehavior;
  label: string;
  desc: string;
  icon: React.ReactNode;
}> = [
  {
    id: 'ask',
    label: '每次询问',
    desc: '关闭时弹出选择框',
    icon: <MessageSquare className="w-3.5 h-3.5" />,
  },
  {
    id: 'tray',
    label: '最小化到托盘',
    desc: '隐藏窗口不退出',
    icon: <Minimize2 className="w-3.5 h-3.5" />,
  },
  {
    id: 'exit',
    label: '直接退出',
    desc: '关闭窗口并退出程序',
    icon: <Power className="w-3.5 h-3.5" />,
  },
];

const POLL_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 5000, label: '5 秒' },
  { value: 15000, label: '15 秒' },
  { value: 30000, label: '30 秒' },
  { value: 0, label: '暂停' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  initialTab = 'general',
  isDesktop,
  prefs,
  models,
  updater,
  onClose,
  onUpdatePrefs,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [draft, setDraft] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open) return;
    setActiveTab(!isDesktop && initialTab === 'update' ? 'general' : initialTab);
    const init: Record<string, string> = {};
    for (const [k, v] of Object.entries(prefs.contextLimits)) {
      init[k] = String(v);
    }
    setDraft(init);
  }, [open, initialTab, isDesktop, prefs.contextLimits]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleApplyLimits = () => {
    const next: Record<string, number> = {};
    for (const [k, raw] of Object.entries(draft)) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 1000) {
        next[k.toLowerCase()] = Math.round(n);
      }
    }
    onUpdatePrefs({ contextLimits: next });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-2xl rounded-2xl border border-zinc-200 dark:border-white/[0.1] bg-white dark:bg-[#121316] shadow-2xl overflow-hidden">
        {/* 顶栏 + 分段切换 */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-white/[0.08] select-none">
          <div className="flex items-center gap-3">
            <Settings className="w-4 h-4 text-zinc-500 dark:text-zinc-400" />
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              应用设置
            </h3>
            <div className="ml-2 inline-flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-white/[0.06] text-xs">
              <button
                type="button"
                onClick={() => setActiveTab('general')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  activeTab === 'general'
                    ? 'bg-white dark:bg-[#1e2026] text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                常规与窗口
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('limits')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1.5 ${
                  activeTab === 'limits'
                    ? 'bg-white dark:bg-[#1e2026] text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                }`}
              >
                <Sliders className="w-3 h-3" />
                上下文上限
              </button>
              {isDesktop && updater && (
                <button
                  type="button"
                  onClick={() => setActiveTab('update')}
                  className={`px-2.5 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1.5 ${
                    activeTab === 'update'
                      ? 'bg-white dark:bg-[#1e2026] text-zinc-900 dark:text-zinc-100 shadow-xs'
                      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
                  }`}
                >
                  <Sparkles className="w-3 h-3" />
                  软件更新
                  {updater.info?.hasUpdate && (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  )}
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {activeTab === 'general' && (
          <>
            <div className="max-h-[65vh] overflow-y-auto p-6 space-y-6 select-none">
              {isDesktop && (
                <section className="space-y-4">
                  <div>
                    <h4 className="text-xs font-semibold tracking-wide text-zinc-900 dark:text-zinc-100">
                      窗口与托盘行为
                    </h4>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                      控制最小化与关闭主窗口时的行为，所有修改立即生效。
                    </p>
                  </div>

                  {/* 关闭窗口行为 */}
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      关闭窗口时
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {CLOSE_OPTIONS.map((opt) => {
                        const active = prefs.closeBehavior === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => onUpdatePrefs({ closeBehavior: opt.id })}
                            className={`text-left p-3 rounded-xl border transition-all ${
                              active
                                ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-50 dark:bg-white/[0.06]'
                                : 'border-zinc-200 dark:border-white/[0.08] hover:border-zinc-300 dark:hover:border-white/[0.16]'
                            }`}
                          >
                            <div className="flex items-center gap-2">
                              <span
                                className={
                                  active
                                    ? 'text-zinc-900 dark:text-zinc-100'
                                    : 'text-zinc-400 dark:text-zinc-500'
                                }
                              >
                                {opt.icon}
                              </span>
                              <span className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                {opt.label}
                              </span>
                            </div>
                            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">
                              {opt.desc}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 最小化行为 */}
                  <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-zinc-50/60 dark:bg-white/[0.02]">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                        最小化时隐藏到托盘图标
                      </div>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-relaxed">
                        开启后点击最小化按钮将收起至系统托盘，不退出程序也不占用任务栏；点击托盘图标可随时呼出。
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={prefs.minimizeToTray}
                      onClick={() => onUpdatePrefs({ minimizeToTray: !prefs.minimizeToTray })}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                        prefs.minimizeToTray
                          ? 'bg-emerald-500'
                          : 'bg-zinc-300 dark:bg-white/[0.16]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                          prefs.minimizeToTray ? 'translate-x-[18px]' : 'translate-x-[3px]'
                        }`}
                      />
                    </button>
                  </div>
                </section>
              )}

              {/* 通用外观与刷新 */}
              <section
                className={`space-y-4 ${
                  isDesktop ? 'pt-5 border-t border-zinc-200/80 dark:border-white/[0.07]' : ''
                }`}
              >
                <div>
                  <h4 className="text-xs font-semibold tracking-wide text-zinc-900 dark:text-zinc-100">
                    外观与自动刷新
                  </h4>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      界面主题
                    </div>
                    <div className="inline-flex items-center p-1 rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#0e0f12] gap-1">
                      <button
                        type="button"
                        onClick={() => onUpdatePrefs({ theme: 'dark' })}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                          prefs.theme === 'dark'
                            ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                            : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                        }`}
                      >
                        <Moon className="w-3.5 h-3.5" />
                        深色
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdatePrefs({ theme: 'light' })}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                          prefs.theme === 'light'
                            ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                            : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                        }`}
                      >
                        <Sun className="w-3.5 h-3.5" />
                        浅色
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      自动刷新频率
                    </div>
                    <div className="inline-flex items-center p-1 rounded-lg border border-zinc-200 dark:border-white/[0.08] bg-zinc-50 dark:bg-[#0e0f12] gap-1">
                      {POLL_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => onUpdatePrefs({ pollIntervalMs: opt.value })}
                          className={`px-2.5 py-1.5 rounded-md text-xs font-medium tabular-nums transition-colors ${
                            prefs.pollIntervalMs === opt.value
                              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            </div>

            <div className="px-6 py-3.5 border-t border-zinc-200 dark:border-white/[0.08] flex items-center justify-between bg-zinc-50/70 dark:bg-[#0e0f12] select-none">
              <span className="text-[11px] text-zinc-500">
                {isDesktop ? '提示：右键系统托盘图标可随时显示窗口或完全退出程序' : '偏好仅保存于当前浏览器本地'}
              </span>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-1.5 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90"
              >
                完成
              </button>
            </div>
          </>
        )}

        {activeTab === 'limits' && (
          <>
            <div className="px-6 py-2.5 border-b border-zinc-100 dark:border-white/[0.06] bg-zinc-50/50 dark:bg-white/[0.02]">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                仅用于计算展示百分比与参考警戒线，绝不修改 Antigravity 宿主配置。
              </p>
            </div>

            <div className="max-h-[56vh] overflow-y-auto divide-y divide-zinc-100 dark:divide-white/[0.06]">
              {models.length === 0 ? (
                <div className="p-8 text-center text-sm text-zinc-500">暂无已识别模型</div>
              ) : (
                models.map((m) => {
                  const key = m.modelKey.toLowerCase();
                  const val = draft[key] ?? '';
                  return (
                    <div
                      key={key}
                      className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: m.color }}
                          />
                          <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
                            {m.label}
                          </span>
                        </div>
                        <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 tabular-nums">
                          默认参考: {formatCompactTokens(m.defaultLimit)} (
                          {m.defaultLimit.toLocaleString()})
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
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, [key]: e.target.value }))
                          }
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
                  onClick={handleApplyLimits}
                  className="px-4 py-1.5 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90"
                >
                  保存上限
                </button>
              </div>
            </div>
          </>
        )}

        {activeTab === 'update' && isDesktop && updater && (
          <>
            <div className="max-h-[65vh] overflow-y-auto p-6 space-y-5">
              {/* 当前版本与检查按钮 */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-zinc-50/60 dark:bg-white/[0.02]">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                      Antigravity Stats v{updater.meta?.version || '1.0.0'}
                    </span>
                    <span className="px-1.5 py-0.5 text-[10px] rounded-md bg-zinc-200/80 dark:bg-white/[0.08] text-zinc-600 dark:text-zinc-300 font-medium">
                      {updater.meta?.installMode === 'nsis' ? 'NSIS 安装版' : '便携单文件版'}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      openExternalUrl(
                        updater.meta?.repoUrl ||
                          'https://github.com/mohen-ink/antigravity-stats-webui'
                      ).catch(() => {})
                    }
                    className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 inline-flex items-center gap-1 transition-colors"
                  >
                    mohen-ink/antigravity-stats-webui
                    <ExternalLink className="w-3 h-3" />
                  </button>
                </div>

                <button
                  type="button"
                  disabled={updater.checking || updater.installing}
                  onClick={() => updater.onCheck()}
                  className="px-3.5 py-2 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5 transition-opacity shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${updater.checking ? 'animate-spin' : ''}`} />
                  {updater.checking ? '正在检查…' : '检查更新'}
                </button>
              </div>

              {/* 检查结果 / 下载进度 / 错误提示 */}
              {updater.error && (
                <div className="p-3.5 rounded-xl border border-rose-500/25 bg-rose-500/[0.07] space-y-2">
                  <div className="flex items-start gap-2 text-xs text-rose-600 dark:text-rose-400">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="leading-relaxed">{updater.error}</span>
                  </div>
                  {prefs.updateMirrorUrl.trim() && (
                    <div className="pl-6">
                      <button
                        type="button"
                        disabled={updater.checking || updater.installing}
                        onClick={() => updater.onCheck('')}
                        className="text-[11px] font-medium text-rose-600 dark:text-rose-300 underline underline-offset-2 hover:opacity-80"
                      >
                        临时使用直连 GitHub 重试
                      </button>
                    </div>
                  )}
                </div>
              )}

              {updater.installing && updater.progress && (
                <div className="p-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-emerald-700 dark:text-emerald-300">
                      {updater.progress.phase === 'verifying'
                        ? '正在校验安装包 SHA-256…'
                        : updater.progress.phase === 'installing'
                          ? '校验通过，正在启动更新并重启应用…'
                          : '正在下载更新包…'}
                    </span>
                    <span className="tabular-nums text-zinc-600 dark:text-zinc-300">
                      {formatBytes(updater.progress.downloaded)}
                      {updater.progress.total ? ` / ${formatBytes(updater.progress.total)}` : ''}
                      {updater.progress.percent != null
                        ? ` (${updater.progress.percent.toFixed(0)}%)`
                        : ''}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-zinc-200 dark:bg-white/[0.1] overflow-hidden">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-150"
                      style={{ width: `${Math.max(4, updater.progress.percent ?? 15)}%` }}
                    />
                  </div>
                </div>
              )}

              {!updater.error && updater.info && !updater.info.hasUpdate && !updater.installing && (
                <div className="p-3.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] flex items-center gap-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>
                    当前已是最新版本（v{updater.info.currentVersion}，远端最新 {updater.info.tag}）。
                  </span>
                </div>
              )}

              {updater.info?.hasUpdate && !updater.installing && (
                <div className="p-4 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.05] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-emerald-500 text-white tabular-nums">
                        发现新版本 {updater.info.tag}
                      </span>
                      <span className="text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                        v{updater.info.currentVersion} → v{updater.info.latestVersion}
                        {updater.info.size ? ` · ${formatBytes(updater.info.size)}` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => openExternalUrl(updater.info!.releaseUrl).catch(() => {})}
                      className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 inline-flex items-center gap-1"
                    >
                      查看 Release
                      <ExternalLink className="w-3 h-3" />
                    </button>
                  </div>

                  {updater.info.notes && (
                    <div className="max-h-36 overflow-y-auto p-3 rounded-lg bg-white/80 dark:bg-[#0e0f12] border border-zinc-200/80 dark:border-white/[0.07] text-xs text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap leading-relaxed">
                      {updater.info.notes}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-3 pt-1">
                    <span className="text-[11px] text-zinc-500 truncate">
                      {updater.info.assetName
                        ? `将下载 ${updater.info.assetName} 并自动校验 SHA-256`
                        : '未匹配到可自动安装的 Windows 资产，请前往 Release 手动下载'}
                    </span>
                    {updater.info.downloadUrl && updater.info.assetName && updater.info.sha256 && (
                      <button
                        type="button"
                        onClick={updater.onInstall}
                        className="px-4 py-1.5 text-xs font-medium rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white inline-flex items-center gap-1.5 transition-colors shrink-0"
                      >
                        <Download className="w-3.5 h-3.5" />
                        立即下载并更新
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 自动检查开关 */}
              <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-zinc-200/90 dark:border-white/[0.08] bg-zinc-50/60 dark:bg-white/[0.02] select-none">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                    启动时自动检查更新
                  </div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-relaxed">
                    启动后在后台静默检查 GitHub Release 新版本；本地统计数据仍保持 100% 离线只读。
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={prefs.autoCheckUpdate}
                  onClick={() => onUpdatePrefs({ autoCheckUpdate: !prefs.autoCheckUpdate })}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
                    prefs.autoCheckUpdate
                      ? 'bg-emerald-500'
                      : 'bg-zinc-300 dark:bg-white/[0.16]'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition-transform ${
                      prefs.autoCheckUpdate ? 'translate-x-[18px]' : 'translate-x-[3px]'
                    }`}
                  />
                </button>
              </div>

              {/* 加速源配置 */}
              <div className="space-y-3 pt-1">
                <div className="flex items-center gap-2">
                  <Globe className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400" />
                  <h4 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                    GitHub 加速源配置
                  </h4>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {MIRROR_PRESETS.map((preset) => {
                    const active = prefs.updateMirrorUrl.trim() === preset.value;
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => onUpdatePrefs({ updateMirrorUrl: preset.value })}
                        className={`px-2.5 py-1 text-xs rounded-lg border transition-colors ${
                          active
                            ? 'border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950 font-medium'
                            : 'border-zinc-200 dark:border-white/[0.09] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400 dark:hover:border-white/[0.2]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                <div className="relative">
                  <input
                    type="text"
                    value={prefs.updateMirrorUrl}
                    onChange={(e) => onUpdatePrefs({ updateMirrorUrl: e.target.value })}
                    placeholder="留空直连 GitHub，或输入加速前缀（如 https://gh-proxy.com/）或模板（含 {url}）"
                    className="w-full h-9 pl-3 pr-8 text-xs rounded-lg border border-zinc-300 dark:border-white/[0.12] bg-zinc-50 dark:bg-[#18191d] text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500 font-mono"
                  />
                  {prefs.updateMirrorUrl && (
                    <button
                      type="button"
                      title="清空加速源（恢复直连）"
                      onClick={() => onUpdatePrefs({ updateMirrorUrl: '' })}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="px-3 py-2 rounded-lg bg-zinc-50 dark:bg-white/[0.03] border border-zinc-200/70 dark:border-white/[0.06] text-[11px] text-zinc-500 space-y-1">
                  <div>实际清单地址预览（安装包下载也将自动复用该加速源）：</div>
                  <div className="font-mono text-[10px] text-zinc-600 dark:text-zinc-400 break-all select-all">
                    {previewMirrorUrl(
                      updater.meta?.manifestUrl ||
                        'https://github.com/mohen-ink/antigravity-stats-webui/releases/latest/download/latest.json',
                      prefs.updateMirrorUrl
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="px-6 py-3.5 border-t border-zinc-200 dark:border-white/[0.08] flex items-center justify-between bg-zinc-50/70 dark:bg-[#0e0f12] select-none">
              <span className="text-[11px] text-zinc-500">
                所有下载文件均会强制执行 PE 头与 SHA-256 校验后才允许安装
              </span>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-1.5 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90"
              >
                完成
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
