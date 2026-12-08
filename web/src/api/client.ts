import { invokeRust, isTauriRuntime } from '../utils/tauri';

export type PeriodFilter = 'today' | 'week' | 'month' | 'all';
export type SourceFilter = 'all' | 'desktop' | 'cli';

export interface HealthResponse {
  ok: boolean;
  readOnly: boolean;
  offlineOnly: boolean;
  nodeVersion: string;
  sqliteAvailable: boolean;
  pricingRevision: number;
  buildDurationMs: number;
  builtAt: string;
  sources: {
    agDir: string;
    agDirExists: boolean;
    agCliDir: string;
    agCliDirExists: boolean;
    desktopTranscripts: number;
    cliTranscripts: number;
    hasLedger: boolean;
    ledgerOnlyCalls: number;
    hasArchiveV2: boolean;
    totalSessions: number;
    totalCalls: number;
  };
}

export interface DailyPoint {
  date: string;
  total: number;
  input: number;
  cache: number;
  output: number;
  thinking: number;
  calls: number;
  costUSD: number;
  cacheHitRate: number;
}

export interface ModelBreakdownItem {
  modelKey: string;
  pricingKey: string;
  label: string;
  color: string;
  calls: number;
  totalTokens: number;
  inputTokens: number;
  cacheTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheHitRate: number;
  costUSD: number;
  isPriced: boolean;
  avgTps: number | null;
  medianTps: number | null;
  avgTtftSec: number | null;
  medianTtftSec: number | null;
  speedSamples: number;
  sharePct: number;
}

export interface SpeedSamplePoint {
  modelKey: string;
  label: string;
  color: string;
  ttftSec: number;
  tps: number;
  outputTokens: number;
  timestamp: number;
  createdAt: string | null;
}

export interface OverviewResponse {
  ok: boolean;
  period: PeriodFilter;
  source: SourceFilter;
  updatedAt: string;
  pricingRevision: number;
  kpis: {
    totalTokens: number;
    inputTokens: number;
    cacheTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    callCount: number;
    sessionCount: number;
    activeDays: number;
    cacheHitRate: number;
    estimatedCostUSD: number;
    pricedCalls: number;
    unpricedCalls: number;
    avgTps: number | null;
    medianTps: number | null;
    avgTtftSec: number | null;
    medianTtftSec: number | null;
    speedSamples: number;
  };
  sourceTotals: { desktop: number; cli: number; legacy: number };
  dailySeries: DailyPoint[];
  heatmapData: DailyPoint[];
  modelBreakdown: ModelBreakdownItem[];
  speedDistribution: SpeedSamplePoint[];
}

export interface SessionSummary {
  sessionId: string;
  shortId: string;
  source: 'desktop' | 'cli';
  title: string;
  cwd: string | null;
  hasTranscript: boolean;
  model: string;
  modelKey: string;
  pricingKey: string;
  modelLabel: string;
  modelColor: string;
  contextUsedTokens: number;
  defaultContextLimit: number;
  contextRemainingTokens: number;
  contextPercent: number | null;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheHitRate: number | null;
  turnCount: number;
  callCount: number;
  subagentCallCount: number;
  latestTps: number | null;
  latestTtftSec: number | null;
  avgTps: number | null;
  costUSD: number;
  status: 'active' | 'idle' | 'stale';
  lastActiveMs: number;
  lastActiveAt: string | null;
}

export interface SessionsResponse {
  ok: boolean;
  updatedAt: string;
  totalCount: number;
  filteredCount: number;
  activeCount: number;
  idleCount: number;
  sessions: SessionSummary[];
}

export interface CallRecord {
  callId: string;
  cascadeId: string | null;
  stepIndex: number | null;
  eventType?: string | null;
  isCheckpoint?: boolean;
  source: 'desktop' | 'cli';
  agentRole: 'main' | 'subagent';
  subagentType: string | null;
  subagentRole?: string | null;
  model: string;
  modelLabel: string;
  baseModelLabel?: string;
  effort?: string | null;
  modelKey: string;
  pricingKey: string;
  modelColor: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  contextTokens?: number;
  cacheHitRate: number | null;
  costUSD: number;
  isPriced: boolean;
  ttftSec: number | null;
  streamingSec: number | null;
  durationSec: number | null;
  tps: number | null;
  streamingTps: number | null;
  effectiveSpeed: number | null;
  status: 'final' | 'streaming' | 'failed';
  error: string | null;
  date: string | null;
  created_at: string | null;
  timestamp: number;
}

export interface ContextCurvePoint {
  idx: number;
  callId: string;
  stepIndex: number | null;
  turnIndex: number | null;
  timestamp: number;
  createdAt: string | null;
  modelLabel: string;
  modelColor: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  contextTokens: number;
  cacheHitRate: number | null;
  ttftSec: number | null;
  streamingSec: number | null;
  tps: number | null;
  costUSD: number;
}

export interface ContextChangeEvent {
  type?: string;
  kind?: string;
  stepIndex?: number | null;
  label?: string;
  summary?: string;
  beforeTokens?: number;
  afterTokens?: number;
  deltaTokens?: number;
  timestamp?: number;
}

export interface SessionTurnItem {
  turnIndex: number;
  stepIndex: number | null;
  timestamp: number | null;
  createdAt: string | null;
  preview: string;
  callCount: number;
  subagentCallCount: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  costUSD: number;
  calls: CallRecord[];
}

export interface SessionDetailResponse {
  ok: boolean;
  session: SessionSummary;
  totalCalls: number;
  mainCallsCount: number;
  subagentCallsCount: number;
  contextCurve: ContextCurvePoint[];
  contextChangeEvents: ContextChangeEvent[];
  turns: SessionTurnItem[];
  unlinkedSubagentCalls: CallRecord[];
  modelBreakdown: Array<{
    modelKey: string;
    label: string;
    color: string;
    calls: number;
    totalTokens: number;
    inputTokens: number;
    cacheTokens: number;
    outputTokens: number;
    costUSD: number;
  }>;
}

export interface CallsResponse {
  ok: boolean;
  updatedAt: string;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  availableModels: Array<{ modelKey: string; label: string; color: string; count: number }>;
  items: CallRecord[];
}

export interface PricingRule {
  inputPerMillion: number;
  cacheReadPerMillion: number;
  outputPerMillion: number;
  maxPromptTokens?: number;
  minPromptTokens?: number;
}

export interface PricingModelItem {
  modelKey: string;
  label: string;
  color: string;
  observedCalls: number;
  observedTokens: number;
  status: 'custom' | 'builtin' | 'cached' | 'unpriced';
  isCustom: boolean;
  defaultRule: PricingRule | null;
  effectiveRule: PricingRule | null;
  effectiveRules: PricingRule[];
}

export interface PricingConfigResponse {
  ok: boolean;
  pricingRevision: number;
  customPricingPath: string;
  customCount: number;
  models: PricingModelItem[];
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const api = {
  getHealth: (force = false) =>
    isTauriRuntime()
      ? invokeRust<HealthResponse>('get_health', { force })
      : fetchJson<HealthResponse>(`/api/health${force ? '?force=1' : ''}`),

  getOverview: (period: PeriodFilter, source: SourceFilter, force = false) => {
    if (isTauriRuntime()) {
      return invokeRust<OverviewResponse>('get_overview', { period, source, force });
    }
    const qs = new URLSearchParams({ period, source, ...(force ? { force: '1' } : {}) });
    return fetchJson<OverviewResponse>(`/api/overview?${qs}`);
  },

  getSessions: (params: { source: SourceFilter; status?: string; q?: string; sort?: string; force?: boolean }) => {
    if (isTauriRuntime()) {
      return invokeRust<SessionsResponse>('get_sessions', { query: params });
    }
    const qs = new URLSearchParams();
    qs.set('source', params.source);
    if (params.status) qs.set('status', params.status);
    if (params.q) qs.set('q', params.q);
    if (params.sort) qs.set('sort', params.sort);
    if (params.force) qs.set('force', '1');
    return fetchJson<SessionsResponse>(`/api/sessions?${qs}`);
  },

  getSessionDetail: (sessionId: string, source?: string) => {
    if (isTauriRuntime()) {
      return invokeRust<SessionDetailResponse>('get_session_detail', {
        sessionId,
        source: source ?? null,
      });
    }
    const qs = source ? `?source=${encodeURIComponent(source)}` : '';
    return fetchJson<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(sessionId)}${qs}`);
  },

  getCalls: (params: {
    source: SourceFilter;
    model?: string;
    sessionId?: string;
    status?: string;
    dateFrom?: string;
    dateTo?: string;
    q?: string;
    page?: number;
    pageSize?: number;
    force?: boolean;
  }) => {
    if (isTauriRuntime()) {
      return invokeRust<CallsResponse>('get_calls', { query: params });
    }
    const qs = new URLSearchParams();
    qs.set('source', params.source);
    if (params.model) qs.set('model', params.model);
    if (params.sessionId) qs.set('sessionId', params.sessionId);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
    if (params.dateTo) qs.set('dateTo', params.dateTo);
    if (params.q) qs.set('q', params.q);
    qs.set('page', String(params.page || 1));
    qs.set('pageSize', String(params.pageSize || 50));
    if (params.force) qs.set('force', '1');
    return fetchJson<CallsResponse>(`/api/calls?${qs}`);
  },

  getPricing: () =>
    isTauriRuntime()
      ? invokeRust<PricingConfigResponse>('get_pricing_config')
      : fetchJson<PricingConfigResponse>('/api/pricing'),

  savePricing: (modelKey: string, rule: PricingRule) =>
    isTauriRuntime()
      ? invokeRust<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>('save_custom_pricing', {
          modelKey,
          rules: [rule],
        })
      : fetchJson<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>('/api/pricing', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelKey, rules: [rule] }),
        }),

  deletePricing: (modelKey: string) =>
    isTauriRuntime()
      ? invokeRust<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>('delete_custom_pricing', {
          modelKey,
        })
      : fetchJson<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>(
          `/api/pricing/${encodeURIComponent(modelKey)}`,
          { method: 'DELETE' }
        ),

  resetAllPricing: () =>
    isTauriRuntime()
      ? invokeRust<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>('reset_all_custom_pricing')
      : fetchJson<{ ok: boolean; pricingRevision: number; config: PricingConfigResponse }>('/api/pricing', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resetAll: true }),
        }),
};
