import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  LayoutDashboard,
  Layers,
  Gauge,
  ListTree,
  Coins,
  RefreshCw,
  Sun,
  Moon,
  ShieldCheck,
  Settings,
} from 'lucide-react';
import {
  api,
  type CallsResponse,
  type HealthResponse,
  type OverviewResponse,
  type PeriodFilter,
  type SessionsResponse,
  type SourceFilter,
} from './api/client';
import { loadPrefs, savePrefs, type UserPrefs } from './store/prefs';
import { usePolling } from './hooks/usePolling';
import { OverviewPage } from './pages/OverviewPage';
import { SessionsPage } from './pages/SessionsPage';
import { SessionDetailDrawer } from './pages/SessionDetailDrawer';
import { ModelsSpeedPage } from './pages/ModelsSpeedPage';
import { CallLogsPage, type CallsFilterState } from './pages/CallLogsPage';
import { PricingPage } from './pages/PricingPage';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { CloseConfirmModal } from './components/CloseConfirmModal';
import { WindowControls } from './components/WindowControls';
import {
  applyMirrorUrl,
  checkDesktopUpdates,
  getDesktopAppMeta,
  getDesktopWindow,
  hideDesktopToTray,
  installDesktopUpdate,
  isTauriRuntime,
  listenDesktopEvent,
  quitDesktopApp,
  revealDesktopWindow,
  syncDesktopBehavior,
  syncDesktopTheme,
  type DesktopAppMeta,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from './utils/tauri';

type NavTab = 'overview' | 'sessions' | 'models' | 'calls' | 'pricing';

const NAV_ITEMS: Array<{ id: NavTab; label: string; desc: string; icon: React.ReactNode }> = [
  { id: 'overview', label: '总览看板', desc: 'Token 消耗、趋势与活跃热力', icon: <LayoutDashboard className="w-4 h-4" /> },
  { id: 'sessions', label: '会话上下文', desc: '窗口占用进度、增长曲线与轮次拆解', icon: <Layers className="w-4 h-4" /> },
  { id: 'models', label: '模型与速度', desc: '模型分布、TTFT 与流式 TPS 对比', icon: <Gauge className="w-4 h-4" /> },
  { id: 'calls', label: '调用日志', desc: '逐次请求 Token、费用与延迟明细', icon: <ListTree className="w-4 h-4" /> },
  { id: 'pricing', label: '价格配置', desc: '自定义覆盖模型单价并即时重算', icon: <Coins className="w-4 h-4" /> },
];

const POLL_CYCLE = [5000, 15000, 30000, 0];

export default function App() {
  const [prefs, setPrefs] = useState<UserPrefs>(() => loadPrefs());
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [period, setPeriod] = useState<PeriodFilter>('all');
  const [source, setSource] = useState<SourceFilter>('all');

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [sessionsData, setSessionsData] = useState<SessionsResponse | null>(null);
  const [callsData, setCallsData] = useState<CallsResponse | null>(null);

  const [sessionStatus, setSessionStatus] = useState('all');
  const [sessionSort, setSessionSort] = useState('active');
  const [sessionSearch, setSessionSearch] = useState('');

  const [callsFilters, setCallsFilters] = useState<CallsFilterState>({
    model: '',
    sessionId: '',
    status: 'all',
    dateFrom: '',
    dateTo: '',
    q: '',
    page: 1,
  });

  const [drawerSession, setDrawerSession] = useState<{ id: string; source?: string } | null>(null);
  const [settingsModal, setSettingsModal] = useState<{ open: boolean; tab: SettingsTab }>({
    open: false,
    tab: 'general',
  });
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [appMeta, setAppMeta] = useState<DesktopAppMeta | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [pricingHighlight, setPricingHighlight] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const isDesktop = useMemo(() => isTauriRuntime(), []);

  useEffect(() => {
    const root = document.documentElement;
    const isDark = prefs.theme === 'dark';
    if (isDark) root.classList.add('dark');
    else root.classList.remove('dark');
    savePrefs(prefs);
    syncDesktopTheme(isDark);
    syncDesktopBehavior(prefs.minimizeToTray, prefs.closeBehavior);
  }, [prefs]);

  useEffect(() => {
    if (!isDesktop) return;
    // Wait a frame so dark/light classes have painted before revealing the frameless window
    const raf = requestAnimationFrame(() => {
      revealDesktopWindow(prefs.theme === 'dark');
    });
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      const hasSelection = Boolean(window.getSelection()?.toString().trim());
      if (!isEditable && !hasSelection) {
        e.preventDefault();
      }
    };
    window.addEventListener('contextmenu', onContextMenu);

    let active = true;
    const unlisteners: Array<() => void> = [];
    listenDesktopEvent('app-close-requested', () => {
      if (active) setCloseModalOpen(true);
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });
    listenDesktopEvent('app-open-settings', () => {
      if (active) setSettingsModal({ open: true, tab: 'general' });
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });
    listenDesktopEvent<UpdateProgressEvent>('update-download-progress', (payload) => {
      if (active && payload) setUpdateProgress(payload);
    }).then((fn) => {
      if (active) unlisteners.push(fn);
      else fn();
    });

    getDesktopAppMeta().then((meta) => {
      if (active && meta) setAppMeta(meta);
    });

    let startupTimer: number | null = null;
    if (prefs.autoCheckUpdate) {
      startupTimer = window.setTimeout(() => {
        checkDesktopUpdates(prefs.updateMirrorUrl)
          .then((res) => {
            if (active) {
              setUpdateInfo(res);
              setUpdateError(null);
            }
          })
          .catch(() => {
            // Silent on startup so offline use is never disturbed
          });
      }, 3000);
    }

    return () => {
      active = false;
      cancelAnimationFrame(raf);
      if (startupTimer !== null) window.clearTimeout(startupTimer);
      window.removeEventListener('contextmenu', onContextMenu);
      for (const fn of unlisteners) fn();
    };
  }, [isDesktop]);

  const fetchActiveData = useCallback(
    async (force = false) => {
      setIsRefreshing(true);
      try {
        const tasks: Promise<any>[] = [api.getHealth(force).then(setHealth)];

        if (activeTab === 'overview' || activeTab === 'models') {
          tasks.push(api.getOverview(period, source, force).then(setOverview));
        }
        if (activeTab === 'sessions' || !sessionsData) {
          tasks.push(
            api
              .getSessions({
                source,
                status: sessionStatus,
                q: sessionSearch,
                sort: sessionSort === 'contextPct' ? 'context' : sessionSort,
                force,
              })
              .then(setSessionsData)
          );
        }
        if (activeTab === 'calls') {
          tasks.push(
            api
              .getCalls({
                source,
                model: callsFilters.model,
                sessionId: callsFilters.sessionId,
                status: callsFilters.status,
                dateFrom: callsFilters.dateFrom,
                dateTo: callsFilters.dateTo,
                q: callsFilters.q,
                page: callsFilters.page,
                pageSize: 50,
                force,
              })
              .then(setCallsData)
          );
        }

        await Promise.all(tasks);
        setErrorBanner(null);
      } catch (err: any) {
        setErrorBanner(err?.message || '无法连接本地统计服务');
      } finally {
        setIsRefreshing(false);
      }
    },
    [activeTab, period, source, sessionStatus, sessionSearch, sessionSort, callsFilters]
  );

  useEffect(() => {
    fetchActiveData(false);
  }, [fetchActiveData]);

  usePolling(() => fetchActiveData(false), prefs.pollIntervalMs, activeTab !== 'pricing');

  const knownModelsForLimits = useMemo(() => {
    const map = new Map<string, { modelKey: string; label: string; color: string; defaultLimit: number }>();
    for (const s of sessionsData?.sessions || []) {
      if (!s.modelKey || map.has(s.modelKey)) continue;
      map.set(s.modelKey, {
        modelKey: s.modelKey,
        label: s.modelLabel,
        color: s.modelColor,
        defaultLimit: s.defaultContextLimit,
      });
    }
    return Array.from(map.values());
  }, [sessionsData]);

  const currentNav = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];

  const cyclePollInterval = () => {
    const idx = POLL_CYCLE.indexOf(prefs.pollIntervalMs);
    const next = POLL_CYCLE[(idx + 1) % POLL_CYCLE.length];
    setPrefs((p) => ({ ...p, pollIntervalMs: next }));
  };

  const pollLabel = prefs.pollIntervalMs > 0 ? `${prefs.pollIntervalMs / 1000}s` : '暂停';

  const handleJumpDate = (date: string) => {
    setCallsFilters((prev) => ({ ...prev, dateFrom: date, dateTo: date, page: 1 }));
    setActiveTab('calls');
  };

  const handleJumpModelCalls = (modelKey: string) => {
    setCallsFilters((prev) => ({ ...prev, model: modelKey, page: 1 }));
    setActiveTab('calls');
  };

  const handleJumpSessionCalls = (sessionId: string) => {
    setCallsFilters((prev) => ({ ...prev, sessionId, page: 1 }));
    setActiveTab('calls');
  };

  const handleHeaderDoubleClick = (e: React.MouseEvent) => {
    if (!isDesktop) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, select, a, [role="button"]')) return;
    getDesktopWindow()?.toggleMaximize().catch(() => {});
  };

  const handleRequestClose = useCallback(() => {
    if (!isDesktop) return;
    if (prefs.closeBehavior === 'tray') {
      hideDesktopToTray().catch(() => {});
    } else if (prefs.closeBehavior === 'exit') {
      quitDesktopApp().catch(() => {});
    } else {
      setCloseModalOpen(true);
    }
  }, [isDesktop, prefs.closeBehavior]);

  const handleConfirmClose = useCallback(
    async (action: 'tray' | 'exit', remember: boolean) => {
      setCloseModalOpen(false);
      if (remember) {
        const nextPrefs: UserPrefs = { ...prefs, closeBehavior: action };
        // Persist synchronously before potential immediate exit
        savePrefs(nextPrefs);
        setPrefs(nextPrefs);
        await syncDesktopBehavior(nextPrefs.minimizeToTray, nextPrefs.closeBehavior);
      }
      if (action === 'exit') {
        await quitDesktopApp();
      } else {
        await hideDesktopToTray();
      }
    },
    [prefs]
  );

  const handleCheckUpdates = useCallback(
    async (overrideMirror?: string) => {
      if (!isDesktop || updateChecking || updateInstalling) return;
      const mirrorToUse =
        typeof overrideMirror === 'string' ? overrideMirror : prefs.updateMirrorUrl;
      setUpdateChecking(true);
      setUpdateError(null);
      try {
        const res = await checkDesktopUpdates(mirrorToUse);
        setUpdateInfo(res);
      } catch (err: any) {
        setUpdateError(err?.message || '检查更新失败，请稍后重试');
      } finally {
        setUpdateChecking(false);
      }
    },
    [isDesktop, prefs.updateMirrorUrl, updateChecking, updateInstalling]
  );

  const handleInstallUpdate = useCallback(async () => {
    if (
      !isDesktop ||
      updateInstalling ||
      (!updateInfo?.downloadUrl && !updateInfo?.rawDownloadUrl) ||
      !updateInfo.assetName ||
      !updateInfo.sha256
    ) {
      return;
    }
    const effectiveDownloadUrl = updateInfo.rawDownloadUrl
      ? applyMirrorUrl(updateInfo.rawDownloadUrl, prefs.updateMirrorUrl)
      : updateInfo.downloadUrl!;
    setUpdateInstalling(true);
    setUpdateError(null);
    setUpdateProgress({ phase: 'downloading', downloaded: 0, total: updateInfo.size, percent: 0 });
    try {
      await installDesktopUpdate({
        downloadUrl: effectiveDownloadUrl,
        assetName: updateInfo.assetName,
        expectedSha256: updateInfo.sha256,
        installMode: updateInfo.installMode,
      });
    } catch (err: any) {
      setUpdateError(err?.message || '下载或安装更新失败');
      setUpdateInstalling(false);
      setUpdateProgress(null);
    }
  }, [isDesktop, prefs.updateMirrorUrl, updateInfo, updateInstalling]);

  return (
    <div
      className={`${
        isDesktop ? 'h-screen overflow-hidden' : 'min-h-screen'
      } flex bg-[#fafafa] dark:bg-[#0a0a0b] text-zinc-900 dark:text-zinc-100`}
    >
      {/* 左侧导航栏 — 纯中性黑灰、克制留白（>=1024px 展开，半屏/侧栏自动切顶部导航释放宽度） */}
      <aside className="w-60 shrink-0 hidden lg:flex flex-col border-r border-zinc-200/90 dark:border-white/[0.07] bg-white dark:bg-[#0e0f12] sticky top-0 h-screen select-none">
        <div
          data-tauri-drag-region={isDesktop ? '' : undefined}
          onDoubleClick={handleHeaderDoubleClick}
          className={`px-5 ${isDesktop ? 'h-14' : 'h-16'} flex items-center gap-3`}
        >
          <div className="w-8 h-8 rounded-lg bg-zinc-900 dark:bg-zinc-100 flex items-center justify-center text-white dark:text-zinc-950 font-semibold text-xs tracking-tight pointer-events-none">
            AG
          </div>
          <div className="min-w-0 pointer-events-none">
            <div className="text-sm font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
              Antigravity
            </div>
            <div className="text-[11px] text-zinc-500">本地观测台</div>
          </div>
        </div>

        <nav className="flex-1 px-3 py-2 space-y-1">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-[13px] font-medium transition-colors ${
                  active
                    ? 'bg-zinc-900 text-white dark:bg-white/[0.09] dark:text-zinc-50'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-white/[0.04] hover:text-zinc-900 dark:hover:text-zinc-200'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <span className={active ? 'opacity-100' : 'opacity-70'}>{item.icon}</span>
                  {item.label}
                </span>
                {item.id === 'sessions' && (sessionsData?.activeCount ?? 0) > 0 && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 tabular-nums">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                    {sessionsData?.activeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3.5 border-t border-zinc-200/80 dark:border-white/[0.07] space-y-2.5">
          <button
            type="button"
            onClick={() =>
              setSettingsModal({
                open: true,
                tab: updateInfo?.hasUpdate ? 'update' : 'general',
              })
            }
            className="w-full px-3 py-2 rounded-lg text-xs text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.05] flex items-center justify-between gap-2 transition-colors"
          >
            <span className="flex items-center gap-2">
              <Settings className="w-3.5 h-3.5" />
              应用设置
            </span>
            {updateInfo?.hasUpdate && (
              <span className="px-1.5 py-0.5 text-[10px] rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-medium tabular-nums">
                {updateInfo.tag}
              </span>
            )}
          </button>

          <div className="px-3 py-2.5 rounded-lg bg-zinc-50 dark:bg-white/[0.03] border border-zinc-200/70 dark:border-white/[0.06] text-[11px] space-y-1">
            <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-medium">
              <ShieldCheck className="w-3.5 h-3.5" />
              离线只读 · 零入侵
            </div>
            <div className="text-zinc-500 tabular-nums">
              {health
                ? `${health.sources.totalSessions} 会话 · ${health.sources.totalCalls.toLocaleString()} 调用`
                : '正在扫描本地记录…'}
            </div>
          </div>
        </div>
      </aside>

      {/* 右侧主容器 */}
      <div className={`flex-1 flex flex-col min-w-0 ${isDesktop ? 'h-screen overflow-hidden' : ''}`}>
        {/* 极简沉浸式顶栏 — 桌面端无边框融合拖拽区 + 极简窗口控制 */}
        <header
          data-tauri-drag-region={isDesktop ? '' : undefined}
          onDoubleClick={handleHeaderDoubleClick}
          className={`sticky top-0 z-30 ${
            isDesktop ? 'h-14 pl-5 pr-3 lg:pl-7 lg:pr-4' : 'h-16 px-5 lg:px-8'
          } shrink-0 border-b border-zinc-200/90 dark:border-white/[0.07] bg-[#fafafa]/90 dark:bg-[#0a0a0b]/90 backdrop-blur-md flex items-center justify-between gap-3 select-none`}
        >
          {/* 左侧：页面标题（窄屏/半屏显示顶部导航） */}
          <div
            data-tauri-drag-region={isDesktop ? '' : undefined}
            className="flex items-center gap-4 min-w-0 flex-1"
          >
            <div className="hidden lg:flex items-baseline gap-3 min-w-0 pointer-events-none">
              <h1 className="text-[15px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-50 whitespace-nowrap">
                {currentNav.label}
              </h1>
              <span className="hidden xl:inline text-xs text-zinc-500 truncate">
                {currentNav.desc}
              </span>
            </div>

            <div className="flex lg:hidden items-center gap-1 overflow-x-auto">
              {NAV_ITEMS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium whitespace-nowrap ${
                    activeTab === item.id
                      ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950'
                      : 'text-zinc-500'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* 右侧：干净平坦的筛选与控制区 */}
          <div className="flex items-center gap-3 shrink-0">
            {(activeTab === 'overview' || activeTab === 'models') && (
              <div className="hidden sm:flex items-center gap-0.5 text-xs">
                {(
                  [
                    ['today', '今日'],
                    ['week', '7天'],
                    ['month', '本月'],
                    ['all', '全部'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setPeriod(id)}
                    className={`px-2.5 py-1.5 rounded-md whitespace-nowrap transition-colors ${
                      period === id
                        ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950 font-medium'
                        : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {activeTab !== 'pricing' && (health?.sources.cliTranscripts ?? 0) > 0 && (
              <>
                <span className="hidden sm:block h-4 w-px bg-zinc-200 dark:bg-white/[0.1]" />
                <div className="hidden sm:flex items-center gap-0.5 text-xs">
                  {(
                    [
                      ['all', '全部'],
                      ['desktop', 'Desktop'],
                      ['cli', 'CLI'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setSource(id)}
                      className={`px-2 py-1.5 rounded-md whitespace-nowrap transition-colors ${
                        source === id
                          ? 'bg-zinc-200/80 dark:bg-white/[0.1] text-zinc-900 dark:text-zinc-100 font-medium'
                          : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </>
            )}

            <span className="hidden sm:block h-4 w-px bg-zinc-200 dark:bg-white/[0.1]" />

            {/* 极简点击循环轮询按钮 */}
            <button
              type="button"
              onClick={cyclePollInterval}
              title="点击切换自动刷新频率 (5s / 15s / 30s / 暂停)"
              className="h-8 px-2.5 rounded-md text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-white/[0.06] inline-flex items-center gap-2 whitespace-nowrap transition-colors tabular-nums"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  prefs.pollIntervalMs > 0 ? 'bg-emerald-500' : 'bg-zinc-400 dark:bg-zinc-600'
                }`}
              />
              {pollLabel}
            </button>

            <button
              type="button"
              onClick={() => fetchActiveData(true)}
              disabled={isRefreshing}
              title="立即刷新"
              className="h-8 w-8 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-white/[0.06] inline-flex items-center justify-center transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-emerald-500' : ''}`} />
            </button>

            <button
              type="button"
              onClick={() => setPrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))}
              title="切换深色 / 浅色主题"
              className="h-8 w-8 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-white/[0.06] inline-flex items-center justify-center transition-colors"
            >
              {prefs.theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <button
              type="button"
              onClick={() =>
                setSettingsModal({
                  open: true,
                  tab: updateInfo?.hasUpdate ? 'update' : 'general',
                })
              }
              title={updateInfo?.hasUpdate ? `发现新版本 ${updateInfo.tag}，点击查看` : '应用设置'}
              className="relative h-8 w-8 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-white/[0.06] inline-flex items-center justify-center transition-colors"
            >
              <Settings className="w-4 h-4" />
              {updateInfo?.hasUpdate && (
                <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-500" />
              )}
            </button>

            {isDesktop && (
              <>
                <span className="h-4 w-px bg-zinc-200 dark:bg-white/[0.1]" />
                <WindowControls
                  minimizeToTray={prefs.minimizeToTray}
                  onRequestClose={handleRequestClose}
                />
              </>
            )}
          </div>
        </header>

        {/* 主内容区 */}
        <div className={isDesktop ? 'flex-1 overflow-y-auto' : 'flex-1'}>
          <main className="px-5 py-6 lg:px-8 max-w-[1520px] w-full mx-auto">
          {errorBanner && (
            <div className="mb-5 px-4 py-3 rounded-xl border border-rose-500/25 bg-rose-500/10 text-rose-500 text-xs">
              {errorBanner}
            </div>
          )}

          {activeTab === 'overview' && (
            <OverviewPage
              data={overview}
              loading={isRefreshing}
              theme={prefs.theme}
              onSelectDate={handleJumpDate}
              onSelectModel={handleJumpModelCalls}
            />
          )}

          {activeTab === 'sessions' && (
            <SessionsPage
              data={sessionsData}
              loading={isRefreshing}
              statusFilter={sessionStatus}
              onStatusFilterChange={setSessionStatus}
              sortBy={sessionSort}
              onSortByChange={setSessionSort}
              searchQuery={sessionSearch}
              onSearchQueryChange={setSessionSearch}
              contextLimitOverrides={prefs.contextLimits}
              onOpenLimitsModal={() => setSettingsModal({ open: true, tab: 'limits' })}
              onSelectSession={(s) => setDrawerSession({ id: s.sessionId, source: s.source })}
            />
          )}

          {activeTab === 'models' && (
            <ModelsSpeedPage
              data={overview}
              theme={prefs.theme}
              onEditPricing={(pk) => {
                setPricingHighlight(pk);
                setActiveTab('pricing');
              }}
              onFilterModelCalls={handleJumpModelCalls}
            />
          )}

          {activeTab === 'calls' && (
            <CallLogsPage
              data={callsData}
              loading={isRefreshing}
              filters={callsFilters}
              onFiltersChange={(patch) => setCallsFilters((prev) => ({ ...prev, ...patch }))}
              onOpenSession={(id, src) => setDrawerSession({ id, source: src })}
            />
          )}

          {activeTab === 'pricing' && (
            <PricingPage
              highlightModelKey={pricingHighlight}
              onPricingChanged={() => fetchActiveData(true)}
            />
          )}
          </main>
        </div>
      </div>

      <SessionDetailDrawer
        sessionId={drawerSession?.id || null}
        source={drawerSession?.source}
        theme={prefs.theme}
        contextLimitOverrides={prefs.contextLimits}
        onClose={() => setDrawerSession(null)}
        onJumpToCalls={handleJumpSessionCalls}
      />

      <SettingsModal
        open={settingsModal.open}
        initialTab={settingsModal.tab}
        isDesktop={isDesktop}
        prefs={prefs}
        models={knownModelsForLimits}
        updater={
          isDesktop
            ? {
                meta: appMeta,
                info: updateInfo,
                checking: updateChecking,
                installing: updateInstalling,
                progress: updateProgress,
                error: updateError,
                onCheck: handleCheckUpdates,
                onInstall: handleInstallUpdate,
              }
            : undefined
        }
        onClose={() => setSettingsModal((s) => ({ ...s, open: false }))}
        onUpdatePrefs={(patch) => setPrefs((p) => ({ ...p, ...patch }))}
      />

      <CloseConfirmModal
        open={closeModalOpen}
        onCancel={() => setCloseModalOpen(false)}
        onConfirm={handleConfirmClose}
      />
    </div>
  );
}
