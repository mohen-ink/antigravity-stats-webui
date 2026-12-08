use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSources {
    pub ag_dir: String,
    pub ag_dir_exists: bool,
    pub ag_cli_dir: String,
    pub ag_cli_dir_exists: bool,
    pub desktop_transcripts: usize,
    pub cli_transcripts: usize,
    pub has_ledger: bool,
    pub ledger_only_calls: usize,
    pub has_archive_v2: bool,
    pub total_sessions: usize,
    pub total_calls: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    pub read_only: bool,
    pub offline_only: bool,
    pub node_version: String,
    pub sqlite_available: bool,
    pub pricing_revision: u64,
    pub build_duration_ms: u64,
    pub built_at: String,
    pub sources: HealthSources,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyPoint {
    pub date: String,
    pub total: i64,
    pub input: i64,
    pub cache: i64,
    pub output: i64,
    pub thinking: i64,
    pub calls: i64,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
    pub cache_hit_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelBreakdownItem {
    pub model_key: String,
    pub pricing_key: String,
    pub label: String,
    pub color: String,
    pub calls: i64,
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub cache_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub cache_hit_rate: f64,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
    pub is_priced: bool,
    pub avg_tps: Option<f64>,
    pub median_tps: Option<f64>,
    pub avg_ttft_sec: Option<f64>,
    pub median_ttft_sec: Option<f64>,
    pub speed_samples: usize,
    pub share_pct: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeedSamplePoint {
    pub model_key: String,
    pub label: String,
    pub color: String,
    pub ttft_sec: f64,
    pub tps: f64,
    pub output_tokens: i64,
    pub timestamp: i64,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewKpis {
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub cache_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub call_count: i64,
    pub session_count: usize,
    pub active_days: usize,
    pub cache_hit_rate: f64,
    #[serde(rename = "estimatedCostUSD")]
    pub estimated_cost_usd: f64,
    pub priced_calls: i64,
    pub unpriced_calls: i64,
    pub avg_tps: Option<f64>,
    pub median_tps: Option<f64>,
    pub avg_ttft_sec: Option<f64>,
    pub median_ttft_sec: Option<f64>,
    pub speed_samples: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTotals {
    pub desktop: i64,
    pub cli: i64,
    pub legacy: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewResponse {
    pub ok: bool,
    pub period: String,
    pub source: String,
    pub updated_at: String,
    pub pricing_revision: u64,
    pub kpis: OverviewKpis,
    pub source_totals: SourceTotals,
    pub daily_series: Vec<DailyPoint>,
    pub heatmap_data: Vec<DailyPoint>,
    pub model_breakdown: Vec<ModelBreakdownItem>,
    pub speed_distribution: Vec<SpeedSamplePoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session_id: String,
    pub short_id: String,
    pub source: String,
    pub title: String,
    pub cwd: Option<String>,
    pub has_transcript: bool,
    pub model: String,
    pub model_key: String,
    pub pricing_key: String,
    pub model_label: String,
    pub model_color: String,
    pub context_used_tokens: i64,
    pub default_context_limit: i64,
    pub context_remaining_tokens: i64,
    pub context_percent: Option<f64>,
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub cache_hit_rate: Option<f64>,
    pub turn_count: i64,
    pub call_count: i64,
    pub subagent_call_count: i64,
    pub latest_tps: Option<f64>,
    pub latest_ttft_sec: Option<f64>,
    pub avg_tps: Option<f64>,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
    pub status: String,
    pub last_active_ms: i64,
    pub last_active_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsResponse {
    pub ok: bool,
    pub updated_at: String,
    pub total_count: usize,
    pub filtered_count: usize,
    pub active_count: usize,
    pub idle_count: usize,
    pub sessions: Vec<SessionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRecord {
    pub call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    pub cascade_id: Option<String>,
    pub step_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_type: Option<String>,
    pub is_checkpoint: bool,
    pub source: String,
    pub agent_role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_cascade_id: Option<String>,
    pub subagent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_role: Option<String>,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_exact_id: Option<String>,
    pub model_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_model_label: Option<String>,
    pub effort: Option<String>,
    pub model_key: String,
    pub pricing_key: String,
    pub model_color: String,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub total_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<i64>,
    pub cache_hit_rate: Option<f64>,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
    pub is_priced: bool,
    pub ttft_sec: Option<f64>,
    pub streaming_sec: Option<f64>,
    pub duration_sec: Option<f64>,
    pub tps: Option<f64>,
    pub streaming_tps: Option<f64>,
    pub effective_speed: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_source: Option<String>,
    pub is_short_stream: bool,
    pub status: String,
    pub error: Option<String>,
    pub date: Option<String>,
    #[serde(rename = "created_at")]
    pub created_at: Option<String>,
    pub timestamp: i64,
    #[serde(skip)]
    pub is_estimated: bool,
    #[serde(skip)]
    pub is_synthetic: bool,
    #[serde(skip)]
    pub parent_step_index: Option<i64>,
    #[serde(skip)]
    pub date_is_provisional: bool,
    #[serde(skip)]
    pub has_input_cache_fields: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCurvePoint {
    pub idx: usize,
    pub call_id: String,
    pub step_index: Option<i64>,
    pub turn_index: Option<i64>,
    pub timestamp: i64,
    pub created_at: Option<String>,
    pub model_label: String,
    pub model_color: String,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub context_tokens: i64,
    pub cache_hit_rate: Option<f64>,
    pub ttft_sec: Option<f64>,
    pub streaming_sec: Option<f64>,
    pub tps: Option<f64>,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextChangeEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub event_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTurnItem {
    pub turn_index: i64,
    pub step_index: Option<i64>,
    pub timestamp: Option<i64>,
    pub created_at: Option<String>,
    pub preview: String,
    pub call_count: usize,
    pub subagent_call_count: usize,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub total_tokens: i64,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
    pub calls: Vec<CallRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionModelBreakdownItem {
    pub model_key: String,
    pub label: String,
    pub color: String,
    pub calls: i64,
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub cache_tokens: i64,
    pub output_tokens: i64,
    #[serde(rename = "costUSD")]
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetailResponse {
    pub ok: bool,
    pub session: SessionSummary,
    pub total_calls: usize,
    pub main_calls_count: usize,
    pub subagent_calls_count: usize,
    pub context_curve: Vec<ContextCurvePoint>,
    pub context_change_events: Vec<ContextChangeEvent>,
    pub turns: Vec<SessionTurnItem>,
    pub unlinked_subagent_calls: Vec<CallRecord>,
    pub model_breakdown: Vec<SessionModelBreakdownItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableModelOption {
    pub model_key: String,
    pub label: String,
    pub color: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallsResponse {
    pub ok: bool,
    pub updated_at: String,
    pub page: usize,
    pub page_size: usize,
    pub total: usize,
    pub total_pages: usize,
    pub available_models: Vec<AvailableModelOption>,
    pub items: Vec<CallRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingRule {
    pub input_per_million: f64,
    pub cache_read_per_million: f64,
    pub output_per_million: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_prompt_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_prompt_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingModelItem {
    pub model_key: String,
    pub label: String,
    pub color: String,
    pub observed_calls: i64,
    pub observed_tokens: i64,
    pub status: String,
    pub is_custom: bool,
    pub default_rule: Option<PricingRule>,
    pub effective_rule: Option<PricingRule>,
    pub effective_rules: Vec<PricingRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingConfigResponse {
    pub ok: bool,
    pub pricing_revision: u64,
    pub custom_pricing_path: String,
    pub custom_count: usize,
    pub models: Vec<PricingModelItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingMutationResponse {
    pub ok: bool,
    pub pricing_revision: u64,
    pub config: PricingConfigResponse,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionsQuery {
    pub source: Option<String>,
    pub status: Option<String>,
    pub q: Option<String>,
    pub sort: Option<String>,
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CallsQuery {
    pub source: Option<String>,
    pub model: Option<String>,
    pub session_id: Option<String>,
    pub status: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub q: Option<String>,
    pub page: Option<usize>,
    pub page_size: Option<usize>,
    pub force: Option<bool>,
}
