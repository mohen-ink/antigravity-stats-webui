use crate::models::{
    AvailableModelOption, CallRecord, CallsQuery, CallsResponse, DailyPoint, HealthResponse,
    HealthSources, ModelBreakdownItem, OverviewKpis, OverviewResponse, PricingConfigResponse,
    PricingModelItem, PricingMutationResponse, PricingRule, SessionDetailResponse, SessionSummary,
    SessionsQuery, SessionsResponse, SourceTotals, SpeedSamplePoint,
};
use crate::pricing::{
    compute_median, extract_call_id, format_local_date_from_ms, format_today_local,
    infer_default_context_limit, is_valid_speed_sample, ms_to_iso_utc, parse_rfc3339_ms,
    pick_editorial_color, read_json_file, resolve_request_row_speed, round_n, value_to_f64,
    value_to_i64, ModelProbe, PricingStore, BUILTIN_PRICING_TABLE,
};
use crate::protobuf::ConversationDbCache;
use crate::session_detail::{build_session_detail, sanitize_turn_preview_text};
use chrono::{Duration, Local};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const ACTIVE_THRESHOLD_MS: i64 = 120 * 1000;
const IDLE_THRESHOLD_MS: i64 = 3600 * 1000;
const SNAPSHOT_TTL_MS: i64 = 2500;

static RE_DATE_YMD: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
static RE_BRAIN_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)[\\/]brain[\\/]([^\\/]+)[\\/]").unwrap());
static RE_WORKSPACE_LINE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)Workspace(?:\s+root)?:\s*([^\r\n]+)").unwrap());
static RE_FILE_URI_WIN: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)file:///([A-Za-z]:/[^\s"')]+)"#).unwrap());
static RE_DUR_SEC: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(\d+(?:\.\d+)?)\s*s$").unwrap());
static RE_MODEL_PREFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^model_").unwrap());
static RE_MODEL_PH_PREFIX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)^model_placeholder_").unwrap());
static RE_HUMAN_MODEL_CHARS: Lazy<Regex> = Lazy::new(|| Regex::new(r"[A-Z\s()]").unwrap());

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn path_cache_key(p: &Path) -> String {
    if cfg!(windows) {
        p.to_string_lossy().to_lowercase()
    } else {
        p.to_string_lossy().to_string()
    }
}

fn parse_extra_dirs(env_name: &str) -> Vec<PathBuf> {
    let Ok(val) = std::env::var(env_name) else {
        return Vec::new();
    };
    val.split([';', ','])
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .collect()
}

fn dedupe_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let key = path_cache_key(&p);
        if seen.insert(key) {
            out.push(p);
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct ResolvedDirs {
    pub ag_dir: PathBuf,
    pub ag_cli_dir: PathBuf,
    pub desktop_dirs: Vec<PathBuf>,
    pub cli_dirs: Vec<PathBuf>,
}

pub fn resolve_data_dirs() -> ResolvedDirs {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));

    let ag_dir = std::env::var("AG_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gemini").join("antigravity"));

    let ag_cli_dir = std::env::var("AG_CLI_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".gemini").join("antigravity-cli"));

    let mut d_list = vec![ag_dir.clone()];
    d_list.extend(parse_extra_dirs("AG_EXTRA_AG_DIRS"));
    let mut c_list = vec![ag_cli_dir.clone()];
    c_list.extend(parse_extra_dirs("AG_EXTRA_CLI_DIRS"));

    ResolvedDirs {
        ag_dir,
        ag_cli_dir,
        desktop_dirs: dedupe_paths(d_list),
        cli_dirs: dedupe_paths(c_list),
    }
}

pub fn parse_event_dur_sec(raw: Option<&Value>) -> Option<f64> {
    let v = raw?;
    if v.is_null() {
        return None;
    }
    if let Some(n) = v.as_f64() {
        return (n.is_finite() && n >= 0.0).then(|| round_n(n, 4));
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if let Some(caps) = RE_DUR_SEC.captures(trimmed) {
            if let Ok(n) = caps.get(1).unwrap().as_str().parse::<f64>() {
                return (n.is_finite() && n >= 0.0).then(|| round_n(n, 4));
            }
        }
        if let Ok(n) = trimmed.parse::<f64>() {
            return (n.is_finite() && n >= 0.0).then(|| round_n(n, 4));
        }
    } else if let Some(obj) = v.as_object() {
        let sec = obj.get("seconds").and_then(value_to_f64).unwrap_or(0.0);
        let nanos = obj.get("nanos").and_then(value_to_f64).unwrap_or(0.0);
        let total = sec + nanos / 1e9;
        if total.is_finite() && total >= 0.0 {
            return Some(round_n(total, 4));
        }
    }
    None
}

fn extract_workspace_from_text(text: &str) -> Option<String> {
    if let Some(caps) = RE_WORKSPACE_LINE.captures(text) {
        if let Some(m) = caps.get(1) {
            let s = m
                .as_str()
                .trim()
                .trim_matches(|c| c == '"' || c == '\'' || c == '`');
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
    }
    if let Some(caps) = RE_FILE_URI_WIN.captures(text) {
        if let Some(m) = caps.get(1) {
            let raw = m.as_str();
            return Some(raw.replace("%20", " "));
        }
    }
    None
}

fn is_step_fallback_call_id(call_id: &str, cascade_id: &str) -> bool {
    !call_id.is_empty() && !cascade_id.is_empty() && call_id.starts_with(&format!("{}#", cascade_id))
}

#[derive(Debug, Clone)]
pub struct RawCallInput {
    pub call_id: String,
    pub response_id: Option<String>,
    pub cascade_id: Option<String>,
    pub step_index: Option<i64>,
    pub event_type: Option<String>,
    pub source: String,
    pub agent_role: Option<String>,
    pub parent_cascade_id: Option<String>,
    pub parent_step_index: Option<i64>,
    pub subagent_type: Option<String>,
    pub subagent_role: Option<String>,
    pub model: String,
    pub model_exact_id: Option<String>,
    pub model_label: Option<String>,
    pub effort: Option<String>,
    pub input_tokens: i64,
    pub cache_read_tokens: i64,
    pub output_tokens: i64,
    pub thinking_tokens: i64,
    pub total_tokens: i64,
    pub ttft_sec: Option<f64>,
    pub streaming_sec: Option<f64>,
    pub duration_sec: Option<f64>,
    pub tps: Option<f64>,
    pub streaming_tps: Option<f64>,
    pub status: String,
    pub error: Option<String>,
    pub date: Option<String>,
    pub created_at: Option<String>,
    pub timestamp: i64,
    pub is_estimated: bool,
    pub is_synthetic: bool,
    pub date_is_provisional: bool,
    pub has_input_cache_fields: bool,
}

pub fn compute_call_record_metrics(raw: &RawCallInput, pricing: &PricingStore) -> CallRecord {
    let inp = raw.input_tokens.max(0);
    let cache = raw.cache_read_tokens.max(0);
    let outp = raw.output_tokens.max(0);
    let thinking = raw.thinking_tokens.max(0);
    let total = (inp + cache + outp).max(raw.total_tokens.max(0));

    let ttft_sec = raw
        .ttft_sec
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| round_n(v, 4));
    let streaming_sec = raw
        .streaming_sec
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| round_n(v, 4));
    let raw_dur = raw
        .duration_sec
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| round_n(v, 4));
    let duration_sec = raw_dur.or_else(|| match (ttft_sec, streaming_sec) {
        (Some(t), Some(s)) => Some(round_n(t + s, 4)),
        (_, Some(s)) if s > 0.0 => Some(s),
        (Some(t), _) if t > 0.0 => Some(t),
        _ => None,
    });

    let tps = raw
        .tps
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| round_n(v, 1))
        .or_else(|| {
            if outp > 0 {
                duration_sec
                    .filter(|&d| d > 0.0)
                    .map(|d| round_n(outp as f64 / d, 1))
            } else {
                None
            }
        });

    let row_speed = resolve_request_row_speed(
        outp,
        ttft_sec,
        streaming_sec,
        duration_sec,
        tps,
        raw.streaming_tps,
        &raw.status,
    );

    let streaming_tps = if row_speed.source == "streaming" {
        row_speed.speed
    } else {
        raw.streaming_tps
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| round_n(v, 1))
            .or_else(|| {
                if outp > 0 {
                    streaming_sec
                        .filter(|&s| s > 0.0)
                        .map(|s| round_n(outp as f64 / s, 1))
                } else {
                    None
                }
            })
    };

    let total_input = inp + cache;
    let cache_hit_rate = if total_input > 0 {
        Some(round_n((cache as f64 / total_input as f64) * 100.0, 1))
    } else {
        None
    };

    let probe = ModelProbe {
        model: &raw.model,
        model_exact_id: raw.model_exact_id.as_deref(),
        model_label: raw.model_label.as_deref(),
        effort: raw.effort.as_deref(),
        event_type: raw.event_type.as_deref(),
    };
    let model_meta = pricing.get_model_display_meta(&probe);

    let ts = if raw.timestamp > 0 {
        raw.timestamp
    } else {
        raw.created_at
            .as_deref()
            .and_then(parse_rfc3339_ms)
            .unwrap_or(0)
    };
    let date = raw
        .date
        .as_deref()
        .filter(|d| RE_DATE_YMD.is_match(d))
        .map(|s| s.to_string())
        .or_else(|| format_local_date_from_ms(ts));

    let probe_model = raw
        .model_exact_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| (!raw.model.is_empty()).then_some(raw.model.as_str()))
        .unwrap_or(&model_meta.pricing_key);

    let cost_calc = pricing.calculate_request_api_cost(
        probe_model,
        raw.model_exact_id.as_deref(),
        raw.model_label.as_deref(),
        &model_meta.pricing_key,
        inp,
        cache,
        outp,
        date.as_deref(),
        raw.created_at.as_deref(),
    );

    let pricing_key = cost_calc
        .model_key
        .unwrap_or_else(|| {
            if !model_meta.pricing_key.is_empty() {
                model_meta.pricing_key.clone()
            } else {
                pricing
                    .normalize_model_id(raw.model_exact_id.as_deref().unwrap_or(&raw.model))
                    .unwrap_or_else(|| model_meta.model_key.clone())
            }
        });

    let err_clean = raw
        .error
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect::<String>());

    let status = if raw.status == "streaming" {
        "streaming".to_string()
    } else if err_clean.is_some() {
        "failed".to_string()
    } else {
        "final".to_string()
    };

    let agent_role = raw.agent_role.clone().unwrap_or_else(|| {
        if raw.parent_cascade_id.is_some() || raw.subagent_type.is_some() {
            "subagent".into()
        } else {
            "main".into()
        }
    });

    CallRecord {
        call_id: raw.call_id.clone(),
        response_id: raw.response_id.clone(),
        cascade_id: raw.cascade_id.clone(),
        step_index: raw.step_index,
        event_type: raw.event_type.clone(),
        is_checkpoint: model_meta.is_checkpoint,
        source: if raw.source == "cli" {
            "cli".into()
        } else {
            "desktop".into()
        },
        agent_role,
        parent_cascade_id: raw.parent_cascade_id.clone(),
        subagent_type: raw.subagent_type.clone(),
        subagent_role: raw.subagent_role.clone(),
        model: if !raw.model.is_empty() {
            raw.model.clone()
        } else {
            raw.model_exact_id.clone().unwrap_or_default()
        },
        model_exact_id: raw.model_exact_id.clone(),
        model_label: model_meta.label,
        base_model_label: Some(model_meta.base_label),
        effort: model_meta.effort,
        model_key: model_meta.model_key,
        pricing_key,
        model_color: model_meta.color,
        input_tokens: inp,
        cache_read_tokens: cache,
        output_tokens: outp,
        thinking_tokens: thinking,
        total_tokens: total,
        context_tokens: None,
        cache_hit_rate,
        cost_usd: if cost_calc.is_priced {
            cost_calc.cost_usd
        } else {
            0.0
        },
        is_priced: cost_calc.is_priced,
        ttft_sec,
        streaming_sec,
        duration_sec,
        tps,
        streaming_tps,
        effective_speed: row_speed.speed.or(streaming_tps).or(tps),
        speed_source: Some(row_speed.source.to_string()),
        is_short_stream: row_speed.is_short_stream,
        status,
        error: err_clean,
        date,
        created_at: raw.created_at.clone().or_else(|| ms_to_iso_utc(ts)),
        timestamp: ts,
        is_estimated: raw.is_estimated,
        is_synthetic: raw.is_synthetic,
        parent_step_index: raw.parent_step_index,
        date_is_provisional: raw.date_is_provisional,
        has_input_cache_fields: raw.has_input_cache_fields,
    }
}

fn get_model_quality_rank(m: &str) -> u8 {
    let s = m.trim();
    if s.is_empty() {
        return 0;
    }
    if RE_MODEL_PH_PREFIX.is_match(s) {
        return 1;
    }
    if RE_MODEL_PREFIX.is_match(s) {
        return 2;
    }
    if RE_HUMAN_MODEL_CHARS.is_match(s) {
        return 4;
    }
    3
}

#[derive(Debug, Clone)]
struct TranscriptRecord {
    event_id: String,
    response_id: Option<String>,
    cascade_id: String,
    step_index: Option<i64>,
    event_type: Option<String>,
    model: String,
    model_exact_id: Option<String>,
    model_label: Option<String>,
    requested_model: Option<String>,
    ttft_sec: Option<f64>,
    streaming_sec: Option<f64>,
    parent_cascade_id: Option<String>,
    root_cascade_id: Option<String>,
    subagent_type: Option<String>,
    error: Option<String>,
    status: String,
    inp: i64,
    outp: i64,
    cap: i64,
    thinking: i64,
    tot: i64,
    created_at: Option<String>,
    timestamp: i64,
    has_explicit_id: bool,
    title_hint: Option<String>,
    cwd_hint: Option<String>,
    is_user_turn: bool,
}

#[derive(Debug, Clone)]
struct StepStateItem {
    event_id: String,
    norm_model: String,
    inp: i64,
    cap: i64,
    out: i64,
    tot: i64,
    status: String,
    ts_ms: i64,
    created_at: Option<String>,
}

struct TranscriptFileCacheEntry {
    size: u64,
    mtime_ms: i64,
    parsed_offset: u64,
    remainder: String,
    next_line_idx: i64,
    step_state_map: HashMap<i64, Vec<StepStateItem>>,
    records: Vec<TranscriptRecord>,
    has_pending_db_meta: bool,
}

fn parse_transcript_line_record(
    line: &str,
    line_idx: i64,
    job_path: &Path,
    brain_cid: Option<&str>,
) -> Option<TranscriptRecord> {
    let clean = line.trim_start_matches('\u{feff}').trim();
    if clean.is_empty() {
        return None;
    }
    let event: Value = serde_json::from_str(clean).ok()?;
    if !event.is_object() {
        return None;
    }
    let created_at = event
        .get("created_at")
        .or_else(|| event.get("createdAt"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let ts_ms = created_at.as_deref().and_then(parse_rfc3339_ms)?;

    let cascade_id = event
        .get("cascadeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| brain_cid.map(|s| s.to_string()))
        .unwrap_or_else(|| {
            job_path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default()
        });

    let mut title_hint = None;
    let mut cwd_hint = None;
    let mut is_user_turn = false;
    let ev_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let ev_role = event.get("role").and_then(|v| v.as_str()).unwrap_or("");
    if ev_type == "USER_INPUT" || ev_type == "user" || ev_role == "user" {
        let raw_txt = event
            .get("content")
            .and_then(|v| v.as_str())
            .or_else(|| event.get("text").and_then(|v| v.as_str()))
            .unwrap_or("");
        if event.get("source").and_then(|v| v.as_str()) != Some("SYSTEM_SDK") {
            is_user_turn = true;
            if !raw_txt.is_empty() {
                let cleaned = sanitize_turn_preview_text(raw_txt, 84);
                if !cleaned.is_empty() {
                    title_hint = Some(cleaned);
                }
            }
        }
        if !raw_txt.is_empty() {
            cwd_hint = extract_workspace_from_text(raw_txt);
        }
    }
    if cwd_hint.is_none() {
        if let Some(c) = event.get("cwd").and_then(|v| v.as_str()) {
            let trimmed = c.trim();
            if !trimmed.is_empty() {
                cwd_hint = Some(trimmed.to_string());
            }
        }
    }

    let (inp, outp, cap, thinking) = if event.get("input_tokens").is_some()
        || event.get("output_tokens").is_some()
        || event.get("cache_read_tokens").is_some()
    {
        (
            event.get("input_tokens").and_then(value_to_i64).unwrap_or(0),
            event.get("output_tokens").and_then(value_to_i64).unwrap_or(0),
            event
                .get("cache_read_tokens")
                .and_then(value_to_i64)
                .unwrap_or(0),
            event
                .get("thinking_output_tokens")
                .and_then(value_to_i64)
                .unwrap_or(0),
        )
    } else if let Some(u) = event.get("chatModel").and_then(|c| c.get("usage")) {
        (
            u.get("inputTokens").and_then(value_to_i64).unwrap_or(0),
            u.get("outputTokens").and_then(value_to_i64).unwrap_or(0),
            u.get("cacheReadTokens")
                .or_else(|| u.get("cacheTokens"))
                .and_then(value_to_i64)
                .unwrap_or(0),
            u.get("thinkingOutputTokens")
                .and_then(value_to_i64)
                .unwrap_or(0),
        )
    } else {
        (0, 0, 0, 0)
    };

    let tot = inp + outp + cap;
    if tot <= 0 {
        return Some(TranscriptRecord {
            event_id: String::new(),
            response_id: None,
            cascade_id,
            step_index: None,
            event_type: None,
            model: String::new(),
            model_exact_id: None,
            model_label: None,
            requested_model: None,
            ttft_sec: None,
            streaming_sec: None,
            parent_cascade_id: None,
            root_cascade_id: None,
            subagent_type: None,
            error: None,
            status: "final".into(),
            inp: 0,
            outp: 0,
            cap: 0,
            thinking: 0,
            tot: 0,
            created_at,
            timestamp: ts_ms,
            has_explicit_id: false,
            title_hint,
            cwd_hint,
            is_user_turn,
        });
    }

    let cm = event.get("chatModel");
    let model = cm
        .and_then(|c| {
            c.get("modelDisplayName")
                .or_else(|| c.get("responseModel"))
                .or_else(|| c.get("model"))
                .and_then(|v| v.as_str())
        })
        .or_else(|| event.get("model").and_then(|v| v.as_str()))
        .or_else(|| event.get("modelId").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let model_exact_id = cm
        .and_then(|c| c.get("modelId").and_then(|v| v.as_str()))
        .or_else(|| event.get("modelId").and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let model_label = cm
        .and_then(|c| c.get("modelDisplayName").and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let step_index = event
        .get("step_index")
        .or_else(|| event.get("stepIndex"))
        .and_then(value_to_i64)
        .filter(|&v| v >= 0);

    let fallback_scope = if event.get("cascadeId").is_some() || brain_cid.is_some() {
        cascade_id.clone()
    } else {
        job_path.to_string_lossy().to_string()
    };
    let event_id = extract_call_id(&event, Some(&fallback_scope), step_index.or(Some(line_idx)));
    let ev_ttft = parse_event_dur_sec(
        cm.and_then(|c| c.get("timeToFirstToken"))
            .or_else(|| event.get("ttftSec")),
    );
    let ev_stream = parse_event_dur_sec(
        cm.and_then(|c| c.get("streamingDuration"))
            .or_else(|| event.get("streamingSec")),
    );
    let ev_error = event.get("error").and_then(|v| {
        if v.is_null() {
            None
        } else if let Some(s) = v.as_str() {
            Some(s.chars().take(200).collect())
        } else {
            Some(v.to_string().chars().take(200).collect())
        }
    });
    let ev_status = if event.get("status").and_then(|v| v.as_str()) == Some("RUNNING") {
        "streaming".to_string()
    } else {
        "final".to_string()
    };
    let has_explicit_id = !is_step_fallback_call_id(&event_id, &cascade_id);

    Some(TranscriptRecord {
        event_id,
        response_id: None,
        cascade_id,
        step_index,
        event_type: (!ev_type.is_empty()).then(|| ev_type.to_string()),
        model,
        model_exact_id,
        model_label,
        requested_model: None,
        ttft_sec: ev_ttft,
        streaming_sec: ev_stream,
        parent_cascade_id: None,
        root_cascade_id: None,
        subagent_type: None,
        error: ev_error,
        status: ev_status,
        inp,
        outp,
        cap,
        thinking,
        tot,
        created_at,
        timestamp: ts_ms,
        has_explicit_id,
        title_hint,
        cwd_hint,
        is_user_turn,
    })
}

fn assign_deterministic_step_event_id(
    rec: &mut TranscriptRecord,
    step_state_map: &mut HashMap<i64, Vec<StepStateItem>>,
    pricing: &PricingStore,
) {
    if rec.tot <= 0 || rec.has_explicit_id {
        return;
    }
    let Some(step_idx) = rec.step_index else {
        return;
    };
    let norm_model = pricing
        .normalize_model_id(&rec.model)
        .unwrap_or_else(|| rec.model.trim().to_lowercase());
    let ts_ms = rec.timestamp;

    let list = step_state_map.entry(step_idx).or_default();
    let mut matched_idx: Option<usize> = None;

    for i in (0..list.len()).rev() {
        let prev = &list[i];
        let exact_same = prev.norm_model == norm_model
            && prev.inp == rec.inp
            && prev.cap == rec.cap
            && prev.out == rec.outp
            && prev.created_at == rec.created_at;
        if exact_same {
            matched_idx = Some(i);
            break;
        }
        let models_compat =
            prev.norm_model.is_empty() || norm_model.is_empty() || prev.norm_model == norm_model;
        let time_close = if ts_ms > 0 && prev.ts_ms > 0 {
            (ts_ms - prev.ts_ms).abs() <= 120_000
        } else {
            prev.created_at == rec.created_at
        };
        if models_compat && time_close {
            if prev.status == "streaming" {
                matched_idx = Some(i);
                break;
            }
            if rec.status == "final"
                && prev.inp == rec.inp
                && prev.cap == rec.cap
                && rec.outp >= prev.out
                && prev.created_at == rec.created_at
            {
                matched_idx = Some(i);
                break;
            }
        }
    }

    if let Some(idx) = matched_idx {
        let prev = &mut list[idx];
        rec.event_id = prev.event_id.clone();
        if rec.tot >= prev.tot {
            prev.inp = rec.inp;
            prev.cap = rec.cap;
            prev.out = rec.outp;
            prev.tot = rec.tot;
            prev.status = rec.status.clone();
            prev.ts_ms = ts_ms;
            prev.created_at = rec.created_at.clone();
        }
    } else {
        let occ = list.len() + 1;
        let assigned_id = if occ == 1 {
            format!("{}#{}", rec.cascade_id, step_idx)
        } else {
            format!("{}#{}@{}", rec.cascade_id, step_idx, occ)
        };
        rec.event_id = assigned_id.clone();
        list.push(StepStateItem {
            event_id: assigned_id,
            norm_model,
            inp: rec.inp,
            cap: rec.cap,
            out: rec.outp,
            tot: rec.tot,
            status: rec.status.clone(),
            ts_ms,
            created_at: rec.created_at.clone(),
        });
    }
}

fn needs_db_enrichment(rec: &TranscriptRecord) -> bool {
    if rec.tot <= 0 {
        return false;
    }
    if rec.model.is_empty() || RE_MODEL_PREFIX.is_match(&rec.model) {
        return true;
    }
    rec.model_exact_id.is_none() || rec.ttft_sec.is_none() || rec.streaming_sec.is_none()
}

fn backfill_from_conversation_db(
    records: &mut [TranscriptRecord],
    conv_dir: &Path,
    db_cache: &mut ConversationDbCache,
) {
    let mut by_cid: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, rec) in records.iter().enumerate() {
        if !needs_db_enrichment(rec) {
            continue;
        }
        if rec.step_index.is_none() {
            continue;
        }
        let cid = rec.cascade_id.trim();
        if cid.is_empty() || cid.contains('/') || cid.contains('\\') || cid.contains("..") {
            continue;
        }
        by_cid.entry(cid.to_string()).or_default().push(idx);
    }

    for (cid, indices) in by_cid {
        let db_meta = db_cache.load(&conv_dir.join(format!("{}.db", cid)), &cid);
        if db_meta.step_meta_map.is_empty() && db_meta.parent_cascade_id.is_empty() {
            continue;
        }
        for idx in indices {
            let rec = &mut records[idx];
            let Some(si) = rec.step_index else { continue };
            let Some(recovered) = db_meta.step_meta_map.get(&si) else {
                continue;
            };
            if !recovered.model.is_empty()
                && (rec.model.is_empty()
                    || (RE_MODEL_PREFIX.is_match(&rec.model) && recovered.model != rec.model))
            {
                rec.model = recovered.model.clone();
            }
            if rec.model_exact_id.is_none() && !recovered.model_exact_id.is_empty() {
                rec.model_exact_id = Some(recovered.model_exact_id.clone());
            }
            if rec.requested_model.is_none() && recovered.requested_model.is_some() {
                rec.requested_model = recovered.requested_model.clone();
            }
            let rec_label = if !recovered.model_label.is_empty() {
                Some(recovered.model_label.clone())
            } else if !recovered.model.is_empty() && RE_HUMAN_MODEL_CHARS.is_match(&recovered.model)
            {
                Some(recovered.model.clone())
            } else {
                None
            };
            if rec.model_label.is_none() && rec_label.is_some() {
                rec.model_label = rec_label;
            }
            if rec.ttft_sec.is_none() && recovered.ttft_sec.is_some() {
                rec.ttft_sec = recovered.ttft_sec;
            }
            if rec.streaming_sec.is_none() && recovered.streaming_sec.is_some() {
                rec.streaming_sec = recovered.streaming_sec;
            }
            if rec.response_id.is_none() && !recovered.response_id.is_empty() {
                rec.response_id = Some(recovered.response_id.clone());
            }
            if rec.parent_cascade_id.is_none() {
                let pc = if !recovered.parent_cascade_id.is_empty() {
                    Some(recovered.parent_cascade_id.clone())
                } else if !db_meta.parent_cascade_id.is_empty() {
                    Some(db_meta.parent_cascade_id.clone())
                } else {
                    None
                };
                rec.parent_cascade_id = pc;
            }
            if rec.root_cascade_id.is_none() {
                let rc = if !recovered.root_cascade_id.is_empty() {
                    Some(recovered.root_cascade_id.clone())
                } else if !db_meta.root_cascade_id.is_empty() {
                    Some(db_meta.root_cascade_id.clone())
                } else {
                    None
                };
                rec.root_cascade_id = rc;
            }
            if rec.subagent_type.is_none() {
                let st = if !recovered.subagent_type.is_empty() {
                    Some(recovered.subagent_type.clone())
                } else if !db_meta.subagent_type.is_empty() {
                    Some(db_meta.subagent_type.clone())
                } else {
                    None
                };
                rec.subagent_type = st;
            }
        }
    }
}

struct TranscriptJob {
    path: PathBuf,
    source: &'static str,
    conv_dir: PathBuf,
    session_id: String,
}

fn walk_transcript_jobs(desktop_dirs: &[PathBuf], cli_dirs: &[PathBuf]) -> Vec<TranscriptJob> {
    const SKIP_DIRS: &[&str] = &[
        "steps",
        "scratch",
        "node_modules",
        ".git",
        "artifacts",
        "browser_sandbox",
    ];

    let mut visited = HashSet::new();
    let mut jobs = Vec::new();

    fn walk(
        dir: &Path,
        source: &'static str,
        depth: usize,
        conv_dir: &Path,
        visited: &mut HashSet<String>,
        jobs: &mut Vec<TranscriptJob>,
    ) {
        if depth > 4 || !dir.exists() {
            return;
        }
        let key = path_cache_key(dir);
        if !visited.insert(key) {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let full_path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                if depth == 0 {
                    let std_log = full_path
                        .join(".system_generated")
                        .join("logs")
                        .join("transcript.jsonl");
                    let direct_log = full_path.join("transcript.jsonl");
                    let mut matched = false;
                    if std_log.exists() {
                        jobs.push(TranscriptJob {
                            path: std_log,
                            source,
                            conv_dir: conv_dir.to_path_buf(),
                            session_id: name.clone(),
                        });
                        matched = true;
                    }
                    if direct_log.exists() {
                        jobs.push(TranscriptJob {
                            path: direct_log,
                            source,
                            conv_dir: conv_dir.to_path_buf(),
                            session_id: name.clone(),
                        });
                        matched = true;
                    }
                    if matched {
                        continue;
                    }
                }
                walk(&full_path, source, depth + 1, conv_dir, visited, jobs);
            } else if name == "transcript.jsonl" {
                let p_str = full_path.to_string_lossy();
                let sid = RE_BRAIN_ID
                    .captures(&p_str)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().to_string())
                    .unwrap_or_else(|| {
                        full_path
                            .parent()
                            .and_then(|p| p.file_name())
                            .map(|s| s.to_string_lossy().to_string())
                            .unwrap_or_default()
                    });
                jobs.push(TranscriptJob {
                    path: full_path,
                    source,
                    conv_dir: conv_dir.to_path_buf(),
                    session_id: sid,
                });
            }
        }
    }

    for d in desktop_dirs {
        walk(
            &d.join("brain"),
            "desktop",
            0,
            &d.join("conversations"),
            &mut visited,
            &mut jobs,
        );
    }
    for c in cli_dirs {
        walk(
            &c.join("brain"),
            "cli",
            0,
            &c.join("conversations"),
            &mut visited,
            &mut jobs,
        );
    }
    jobs
}

#[derive(Debug, Clone)]
pub struct SessionHint {
    pub session_id: String,
    pub source: String,
    pub title: String,
    pub cwd: Option<String>,
    pub turn_count: i64,
    pub transcript_path: Option<PathBuf>,
    pub conv_dir: Option<PathBuf>,
    pub file_mtime_ms: i64,
}

#[derive(Debug, Clone, Default)]
struct DailySupplement {
    total: i64,
    input: i64,
    cache: i64,
    output: i64,
    calls: i64,
}

#[derive(Debug, Clone, Default)]
struct ArchivedSupplements {
    desktop: HashMap<String, DailySupplement>,
    cli: HashMap<String, DailySupplement>,
    legacy: HashMap<String, DailySupplement>,
}

struct Snapshot {
    built_at_ms: i64,
    build_duration_ms: u64,
    pricing_revision: u64,
    dirs: ResolvedDirs,
    desktop_transcript_count: usize,
    cli_transcript_count: usize,
    has_ledger: bool,
    ledger_merged_count: usize,
    has_archive_v2: bool,
    all_calls: Vec<CallRecord>,
    sessions: Vec<SessionSummary>,
    session_hints: HashMap<String, SessionHint>,
    archived_supplements: ArchivedSupplements,
}

pub struct CollectorEngine {
    pricing: PricingStore,
    db_cache: ConversationDbCache,
    transcript_cache: HashMap<String, TranscriptFileCacheEntry>,
    snapshot: Option<Snapshot>,
}

impl CollectorEngine {
    pub fn new(custom_pricing_file: PathBuf) -> Self {
        Self {
            pricing: PricingStore::new(custom_pricing_file),
            db_cache: ConversationDbCache::default(),
            transcript_cache: HashMap::new(),
            snapshot: None,
        }
    }

    fn load_incremental_transcript(
        &mut self,
        job_path: &Path,
        file_size: u64,
        mtime_ms: i64,
    ) -> Option<(bool, String)> {
        let key = path_cache_key(job_path);
        let p_str = job_path.to_string_lossy().to_string();
        let brain_cid = RE_BRAIN_ID
            .captures(&p_str)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_string());

        let is_hit = self
            .transcript_cache
            .get(&key)
            .is_some_and(|c| c.size == file_size && c.mtime_ms == mtime_ms);
        if is_hit {
            return Some((false, key));
        }

        let can_append = self
            .transcript_cache
            .get(&key)
            .is_some_and(|c| file_size > c.size && c.parsed_offset <= file_size);

        if can_append {
            if let Ok(mut f) = File::open(job_path) {
                let offset = self.transcript_cache[&key].parsed_offset;
                let delta_len = (file_size - offset) as usize;
                let mut buf = vec![0u8; delta_len];
                if f.seek(SeekFrom::Start(offset)).is_ok() && f.read_exact(&mut buf).is_ok() {
                    let entry = self.transcript_cache.get_mut(&key).unwrap();
                    let chunk = String::from_utf8_lossy(&buf);
                    let mut combined = String::with_capacity(entry.remainder.len() + chunk.len());
                    combined.push_str(&entry.remainder);
                    combined.push_str(&chunk);
                    let ends_nl = combined.ends_with('\n');
                    let mut lines: Vec<&str> = combined.split('\n').collect();
                    let next_rem = if ends_nl {
                        String::new()
                    } else {
                        lines.pop().unwrap_or("").to_string()
                    };
                    let mut line_idx = entry.next_line_idx;
                    for raw_line in lines {
                        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
                        if let Some(mut rec) = parse_transcript_line_record(
                            line,
                            line_idx,
                            job_path,
                            brain_cid.as_deref(),
                        ) {
                            assign_deterministic_step_event_id(
                                &mut rec,
                                &mut entry.step_state_map,
                                &self.pricing,
                            );
                            entry.records.push(rec);
                        }
                        line_idx += 1;
                    }
                    entry.size = file_size;
                    entry.mtime_ms = mtime_ms;
                    entry.parsed_offset = file_size;
                    entry.remainder = next_rem;
                    entry.next_line_idx = line_idx;
                    entry.has_pending_db_meta = true;
                    return Some((true, key));
                }
            }
        }

        let content = fs::read_to_string(job_path).ok()?;
        let ends_nl = content.ends_with('\n');
        let mut lines: Vec<&str> = content.split('\n').collect();
        let remainder = if ends_nl {
            String::new()
        } else {
            lines.pop().unwrap_or("").to_string()
        };
        let mut records = Vec::new();
        let mut step_state_map = HashMap::new();
        let mut line_idx = 0i64;
        for raw_line in lines {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if let Some(mut rec) =
                parse_transcript_line_record(line, line_idx, job_path, brain_cid.as_deref())
            {
                assign_deterministic_step_event_id(&mut rec, &mut step_state_map, &self.pricing);
                records.push(rec);
            }
            line_idx += 1;
        }

        self.transcript_cache.insert(
            key.clone(),
            TranscriptFileCacheEntry {
                size: file_size,
                mtime_ms,
                parsed_offset: file_size,
                remainder,
                next_line_idx: line_idx,
                step_state_map,
                records,
                has_pending_db_meta: true,
            },
        );
        Some((true, key))
    }

    fn ensure_snapshot(&mut self, force: bool) -> &Snapshot {
        let dirs = resolve_data_dirs();
        self.pricing.ensure_loaded(&dirs.ag_dir);

        let now_ms = now_epoch_ms();
        let valid_cache = !force
            && self.snapshot.as_ref().is_some_and(|s| {
                s.pricing_revision == self.pricing.pricing_revision
                    && (now_ms - s.built_at_ms) < SNAPSHOT_TTL_MS
            });
        if valid_cache {
            return self.snapshot.as_ref().unwrap();
        }

        let t0 = Instant::now();
        let jobs = walk_transcript_jobs(&dirs.desktop_dirs, &dirs.cli_dirs);
        let desktop_transcript_count = jobs.iter().filter(|j| j.source == "desktop").count();
        let cli_transcript_count = jobs.iter().filter(|j| j.source == "cli").count();

        let mut call_by_id: HashMap<String, CallRecord> = HashMap::new();
        let mut step_index_map: HashMap<String, String> = HashMap::new();
        let mut session_hints: HashMap<String, SessionHint> = HashMap::new();

        for job in &jobs {
            let Ok(st) = fs::metadata(&job.path) else {
                continue;
            };
            let mtime = file_mtime_ms(&st);
            let Some((changed, cache_key)) =
                self.load_incremental_transcript(&job.path, st.len(), mtime)
            else {
                continue;
            };

            let need_db = changed
                || self
                    .transcript_cache
                    .get(&cache_key)
                    .is_some_and(|e| e.has_pending_db_meta);
            if need_db {
                if let Some(entry) = self.transcript_cache.get_mut(&cache_key) {
                    backfill_from_conversation_db(
                        &mut entry.records,
                        &job.conv_dir,
                        &mut self.db_cache,
                    );
                    entry.has_pending_db_meta = entry.records.iter().any(needs_db_enrichment);
                }
            }

            let cid = job.session_id.trim().to_string();
            let cid_lower = cid.to_lowercase();
            let s_key = format!("{}:{}", job.source, cid_lower);
            let hint = session_hints.entry(s_key).or_insert_with(|| SessionHint {
                session_id: cid.clone(),
                source: job.source.to_string(),
                title: String::new(),
                cwd: None,
                turn_count: 0,
                transcript_path: Some(job.path.clone()),
                conv_dir: Some(job.conv_dir.clone()),
                file_mtime_ms: mtime,
            });
            if mtime > hint.file_mtime_ms {
                hint.file_mtime_ms = mtime;
            }

            let Some(entry) = self.transcript_cache.get(&cache_key) else {
                continue;
            };

            for rec in &entry.records {
                if let Some(ref th) = rec.title_hint {
                    if hint.title.is_empty() {
                        hint.title = th.clone();
                    }
                }
                if let Some(ref ch) = rec.cwd_hint {
                    if hint.cwd.is_none() {
                        hint.cwd = Some(ch.clone());
                    }
                }
                if rec.is_user_turn {
                    hint.turn_count += 1;
                }
                if rec.tot <= 0 || rec.event_id.is_empty() {
                    continue;
                }

                let cid_rec = if !rec.cascade_id.is_empty() {
                    rec.cascade_id.clone()
                } else {
                    cid.clone()
                };
                let raw = RawCallInput {
                    call_id: rec.event_id.clone(),
                    response_id: rec.response_id.clone(),
                    cascade_id: Some(cid_rec),
                    step_index: rec.step_index,
                    event_type: rec.event_type.clone(),
                    source: job.source.to_string(),
                    agent_role: None,
                    parent_cascade_id: rec.parent_cascade_id.clone(),
                    parent_step_index: None,
                    subagent_type: rec.subagent_type.clone(),
                    subagent_role: None,
                    model: rec.model.clone(),
                    model_exact_id: rec.model_exact_id.clone(),
                    model_label: rec.model_label.clone(),
                    effort: None,
                    input_tokens: rec.inp,
                    cache_read_tokens: rec.cap,
                    output_tokens: rec.outp,
                    thinking_tokens: rec.thinking,
                    total_tokens: rec.tot,
                    ttft_sec: rec.ttft_sec,
                    streaming_sec: rec.streaming_sec,
                    duration_sec: None,
                    tps: None,
                    streaming_tps: None,
                    status: rec.status.clone(),
                    error: rec.error.clone(),
                    date: None,
                    created_at: rec.created_at.clone(),
                    timestamp: rec.timestamp,
                    is_estimated: false,
                    is_synthetic: false,
                    date_is_provisional: false,
                    has_input_cache_fields: true,
                };
                let call_obj = compute_call_record_metrics(&raw, &self.pricing);

                if let Some(existing) = call_by_id.get_mut(&call_obj.call_id) {
                    let better_usage = call_obj.total_tokens > existing.total_tokens
                        || (call_obj.total_tokens == existing.total_tokens
                            && call_obj.output_tokens > existing.output_tokens)
                        || (existing.status == "streaming"
                            && call_obj.status == "final"
                            && call_obj.total_tokens >= existing.total_tokens);
                    if better_usage {
                        existing.input_tokens = call_obj.input_tokens;
                        existing.cache_read_tokens = call_obj.cache_read_tokens;
                        existing.output_tokens = call_obj.output_tokens;
                        existing.thinking_tokens = call_obj.thinking_tokens;
                        existing.total_tokens = call_obj.total_tokens;
                        existing.cache_hit_rate = call_obj.cache_hit_rate;
                        existing.status = call_obj.status.clone();
                        if call_obj.date.is_some() {
                            existing.date = call_obj.date.clone();
                        }
                        if call_obj.created_at.is_some() {
                            existing.created_at = call_obj.created_at.clone();
                        }
                        if call_obj.timestamp > 0 {
                            existing.timestamp = call_obj.timestamp;
                        }
                    }
                    if get_model_quality_rank(&call_obj.model)
                        > get_model_quality_rank(&existing.model)
                    {
                        existing.model = call_obj.model.clone();
                        if call_obj.model_exact_id.is_some() {
                            existing.model_exact_id = call_obj.model_exact_id.clone();
                        }
                        existing.model_label = call_obj.model_label.clone();
                        existing.base_model_label = call_obj.base_model_label.clone();
                        existing.effort = call_obj.effort.clone();
                        existing.model_key = call_obj.model_key.clone();
                        existing.pricing_key = call_obj.pricing_key.clone();
                        existing.model_color = call_obj.model_color.clone();
                    }
                    if existing.ttft_sec.is_none() {
                        existing.ttft_sec = call_obj.ttft_sec;
                    }
                    if existing.streaming_sec.is_none() {
                        existing.streaming_sec = call_obj.streaming_sec;
                    }
                    if existing.duration_sec.is_none() {
                        existing.duration_sec = call_obj.duration_sec;
                    }
                    if existing.tps.is_none() {
                        existing.tps = call_obj.tps;
                    }
                    if existing.streaming_tps.is_none() {
                        existing.streaming_tps = call_obj.streaming_tps;
                    }
                    if existing.effective_speed.is_none() {
                        existing.effective_speed = call_obj.effective_speed;
                    }
                    if better_usage || call_obj.is_priced {
                        let cost_calc = self.pricing.calculate_request_api_cost(
                            existing
                                .model_exact_id
                                .as_deref()
                                .unwrap_or(&existing.model),
                            existing.model_exact_id.as_deref(),
                            Some(&existing.model_label),
                            &existing.pricing_key,
                            existing.input_tokens,
                            existing.cache_read_tokens,
                            existing.output_tokens,
                            existing.date.as_deref(),
                            existing.created_at.as_deref(),
                        );
                        existing.cost_usd = if cost_calc.is_priced {
                            cost_calc.cost_usd
                        } else {
                            0.0
                        };
                        existing.is_priced = cost_calc.is_priced;
                    }
                } else {
                    if let (Some(ref c_id), Some(si)) = (&call_obj.cascade_id, call_obj.step_index)
                    {
                        let sk = format!("{}:{}#{}", call_obj.source, c_id.to_lowercase(), si);
                        step_index_map
                            .entry(sk)
                            .or_insert_with(|| call_obj.call_id.clone());
                    }
                    call_by_id.insert(call_obj.call_id.clone(), call_obj);
                }
            }
        }

        // 2. Merge read-only pricing_ledger_v1.json
        let ledger = read_json_file(&dirs.ag_dir.join("pricing_ledger_v1.json"));
        let has_ledger = ledger.is_some();
        let mut ledger_merged_count = 0usize;

        if let Some(calls_obj) = ledger
            .as_ref()
            .and_then(|l| l.get("calls"))
            .and_then(|c| c.as_object())
        {
            for (k, raw_v) in calls_obj {
                let Some(obj) = raw_v.as_object() else {
                    continue;
                };
                if k.starts_with("synthetic_")
                    || obj
                        .get("isSynthetic")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false)
                {
                    continue;
                }
                let cid = obj
                    .get("cascadeId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let src = if obj.get("source").and_then(|v| v.as_str()) == Some("cli") {
                    "cli".to_string()
                } else {
                    "desktop".to_string()
                };
                let step_idx = obj
                    .get("stepIndex")
                    .or_else(|| obj.get("step_index"))
                    .and_then(value_to_i64)
                    .filter(|&v| v >= 0);
                let call_id = obj
                    .get("callId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| k.clone());
                let resp_id = obj
                    .get("responseId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());

                let matched_key = if call_by_id.contains_key(&call_id) {
                    Some(call_id.clone())
                } else if let Some(ref rid) = resp_id {
                    call_by_id.contains_key(rid).then(|| rid.clone())
                } else {
                    None
                }
                .or_else(|| {
                    if let (Some(ref c), Some(si)) = (&cid, step_idx) {
                        let sk = format!("{}:{}#{}", src, c.to_lowercase(), si);
                        step_index_map.get(&sk).cloned()
                    } else {
                        None
                    }
                });

                let raw_in = raw_call_from_ledger_obj(obj, call_id.clone(), src.clone(), cid.clone(), step_idx);
                let normalized = compute_call_record_metrics(&raw_in, &self.pricing);
                if normalized.total_tokens <= 0 && normalized.error.is_none() {
                    continue;
                }

                if let Some(mk) = matched_key {
                    if let Some(matched) = call_by_id.get_mut(&mk) {
                        if get_model_quality_rank(&normalized.model)
                            > get_model_quality_rank(&matched.model)
                        {
                            matched.model = normalized.model.clone();
                            if normalized.model_exact_id.is_some() {
                                matched.model_exact_id = normalized.model_exact_id.clone();
                            }
                            matched.model_label = normalized.model_label.clone();
                            matched.base_model_label = normalized.base_model_label.clone();
                            matched.effort = normalized.effort.clone();
                            matched.model_key = normalized.model_key.clone();
                            matched.pricing_key = normalized.pricing_key.clone();
                            matched.model_color = normalized.model_color.clone();
                        }
                        if matched.ttft_sec.is_none() {
                            matched.ttft_sec = normalized.ttft_sec;
                        }
                        if matched.streaming_sec.is_none() {
                            matched.streaming_sec = normalized.streaming_sec;
                        }
                        if matched.duration_sec.is_none() {
                            matched.duration_sec = normalized.duration_sec;
                        }
                        if matched.tps.is_none() {
                            matched.tps = normalized.tps;
                        }
                        if matched.streaming_tps.is_none() {
                            matched.streaming_tps = normalized.streaming_tps;
                        }
                        if matched.effective_speed.is_none() {
                            matched.effective_speed = normalized.effective_speed;
                        }
                        let cost_calc = self.pricing.calculate_request_api_cost(
                            matched
                                .model_exact_id
                                .as_deref()
                                .unwrap_or(&matched.model),
                            matched.model_exact_id.as_deref(),
                            Some(&matched.model_label),
                            &matched.pricing_key,
                            matched.input_tokens,
                            matched.cache_read_tokens,
                            matched.output_tokens,
                            matched.date.as_deref(),
                            matched.created_at.as_deref(),
                        );
                        matched.cost_usd = if cost_calc.is_priced {
                            cost_calc.cost_usd
                        } else {
                            0.0
                        };
                        matched.is_priced = cost_calc.is_priced;
                    }
                } else {
                    if let (Some(ref c), Some(si)) = (&cid, step_idx) {
                        let sk = format!("{}:{}#{}", src, c.to_lowercase(), si);
                        step_index_map.entry(sk).or_insert_with(|| call_id.clone());
                    }
                    call_by_id.insert(call_id, normalized);
                    ledger_merged_count += 1;
                }
            }
        }

        // 3. Read-only archive v2 / v1
        let archive_v2 = read_json_file(&dirs.ag_dir.join("token_usage_archive_v2.json"));
        let archive_v1 = read_json_file(&dirs.ag_dir.join("token_usage_archive_v1.json"));
        let has_archive_v2 = archive_v2.is_some();

        let mut all_calls: Vec<CallRecord> = call_by_id.into_values().collect();
        all_calls.sort_by(|a, b| {
            b.timestamp
                .cmp(&a.timestamp)
                .then(b.step_index.unwrap_or(-1).cmp(&a.step_index.unwrap_or(-1)))
                .then(b.call_id.cmp(&a.call_id))
        });

        // 4. Daily supplements from archive
        let mut live_desk: HashMap<String, DailySupplement> = HashMap::new();
        let mut live_cli: HashMap<String, DailySupplement> = HashMap::new();
        for c in &all_calls {
            let Some(ref dk) = c.date else { continue };
            if c.total_tokens <= 0 {
                continue;
            }
            let map = if c.source == "cli" {
                &mut live_cli
            } else {
                &mut live_desk
            };
            let e = map.entry(dk.clone()).or_default();
            e.total += c.total_tokens;
            e.input += c.input_tokens;
            e.cache += c.cache_read_tokens;
            e.output += c.output_tokens;
            e.calls += 1;
        }

        let mut supplements = ArchivedSupplements::default();
        let add_sup = |src_map: &mut HashMap<String, DailySupplement>,
                       dk: &str,
                       arch_rec: &Value,
                       live: Option<&DailySupplement>| {
            if !RE_DATE_YMD.is_match(dk) {
                return;
            }
            let arch_tot = arch_rec.get("total").and_then(value_to_i64).unwrap_or(0);
            let live_tot = live.map(|l| l.total).unwrap_or(0);
            let diff_tot = (arch_tot - live_tot).max(0);
            if diff_tot <= 0 {
                return;
            }
            let arch_in = arch_rec.get("input").and_then(value_to_i64).unwrap_or(0);
            let arch_ca = arch_rec.get("cache").and_then(value_to_i64).unwrap_or(0);
            let arch_out = arch_rec.get("output").and_then(value_to_i64).unwrap_or(0);
            let arch_calls = arch_rec
                .get("steps")
                .or_else(|| arch_rec.get("conversations"))
                .and_then(value_to_i64)
                .unwrap_or(0);
            src_map.insert(
                dk.to_string(),
                DailySupplement {
                    total: diff_tot,
                    input: (arch_in - live.map(|l| l.input).unwrap_or(0)).max(0),
                    cache: (arch_ca - live.map(|l| l.cache).unwrap_or(0)).max(0),
                    output: (arch_out - live.map(|l| l.output).unwrap_or(0)).max(0),
                    calls: (arch_calls - live.map(|l| l.calls).unwrap_or(0)).max(0),
                },
            );
        };

        if let Some(by_src) = archive_v2
            .as_ref()
            .and_then(|a| a.get("dailyMapBySource"))
            .and_then(|v| v.as_object())
        {
            if let Some(dm) = by_src.get("desktop").and_then(|v| v.as_object()) {
                for (dk, rec) in dm {
                    add_sup(&mut supplements.desktop, dk, rec, live_desk.get(dk));
                }
            }
            if let Some(cm) = by_src.get("cli").and_then(|v| v.as_object()) {
                for (dk, rec) in cm {
                    add_sup(&mut supplements.cli, dk, rec, live_cli.get(dk));
                }
            }
            if let Some(lm) = by_src.get("legacyUnallocated").and_then(|v| v.as_object()) {
                for (dk, rec) in lm {
                    if !RE_DATE_YMD.is_match(dk) {
                        continue;
                    }
                    let tot = rec.get("total").and_then(value_to_i64).unwrap_or(0);
                    if tot <= 0 {
                        continue;
                    }
                    supplements.legacy.insert(
                        dk.clone(),
                        DailySupplement {
                            total: tot,
                            input: rec.get("input").and_then(value_to_i64).unwrap_or(0),
                            cache: rec.get("cache").and_then(value_to_i64).unwrap_or(0),
                            output: rec.get("output").and_then(value_to_i64).unwrap_or(0),
                            calls: rec
                                .get("steps")
                                .or_else(|| rec.get("conversations"))
                                .and_then(value_to_i64)
                                .unwrap_or(0),
                        },
                    );
                }
            }
        } else if let Some(dm) = archive_v1
            .as_ref()
            .and_then(|a| a.get("dailyMap"))
            .and_then(|v| v.as_object())
        {
            for (dk, rec) in dm {
                let d = live_desk.get(dk);
                let c = live_cli.get(dk);
                let combined = DailySupplement {
                    total: d.map(|x| x.total).unwrap_or(0) + c.map(|x| x.total).unwrap_or(0),
                    input: d.map(|x| x.input).unwrap_or(0) + c.map(|x| x.input).unwrap_or(0),
                    cache: d.map(|x| x.cache).unwrap_or(0) + c.map(|x| x.cache).unwrap_or(0),
                    output: d.map(|x| x.output).unwrap_or(0) + c.map(|x| x.output).unwrap_or(0),
                    calls: d.map(|x| x.calls).unwrap_or(0) + c.map(|x| x.calls).unwrap_or(0),
                };
                add_sup(&mut supplements.legacy, dk, rec, Some(&combined));
            }
        }

        // 5. Session aggregation
        let mut calls_by_session: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, c) in all_calls.iter().enumerate() {
            let Some(ref cid) = c.cascade_id else {
                continue;
            };
            let key = format!("{}:{}", c.source, cid.to_lowercase());
            calls_by_session.entry(key).or_default().push(idx);
        }

        let mut all_session_keys: HashSet<String> = HashSet::new();
        for k in session_hints.keys() {
            all_session_keys.insert(k.clone());
        }
        for k in calls_by_session.keys() {
            all_session_keys.insert(k.clone());
        }

        let mut sessions: Vec<SessionSummary> = Vec::new();
        for s_key in all_session_keys {
            let hint = session_hints.get(&s_key);
            let mut list: Vec<&CallRecord> = calls_by_session
                .get(&s_key)
                .map(|idxs| idxs.iter().map(|&i| &all_calls[i]).collect())
                .unwrap_or_default();
            if list.is_empty() && hint.is_none() {
                continue;
            }
            list.sort_by(|a, b| {
                a.timestamp
                    .cmp(&b.timestamp)
                    .then(a.step_index.unwrap_or(0).cmp(&b.step_index.unwrap_or(0)))
            });

            let first = list.first().copied();
            let sid = hint
                .map(|h| h.session_id.clone())
                .or_else(|| first.and_then(|c| c.cascade_id.clone()))
                .unwrap_or_else(|| {
                    s_key
                        .split_once(':')
                        .map(|(_, rest)| rest.to_string())
                        .unwrap_or_else(|| s_key.clone())
                });
            let src = hint
                .map(|h| h.source.clone())
                .or_else(|| first.map(|c| c.source.clone()))
                .unwrap_or_else(|| "desktop".into());

            let mut sum_tokens = 0i64;
            let mut sum_input = 0i64;
            let mut sum_cache = 0i64;
            let mut sum_output = 0i64;
            let mut sum_thinking = 0i64;
            let mut sum_cost = 0.0f64;
            let mut last_active_ms = hint.map(|h| h.file_mtime_ms).unwrap_or(0);
            let mut subagent_call_count = 0i64;
            let mut speed_vals: Vec<f64> = Vec::new();

            for &c in &list {
                sum_tokens += c.total_tokens;
                sum_input += c.input_tokens;
                sum_cache += c.cache_read_tokens;
                sum_output += c.output_tokens;
                sum_thinking += c.thinking_tokens;
                sum_cost += c.cost_usd;
                if c.timestamp > last_active_ms {
                    last_active_ms = c.timestamp;
                }
                if c.agent_role == "subagent" {
                    subagent_call_count += 1;
                }
                if let Some(spd) = c.effective_speed {
                    if spd > 0.0
                        && !c.is_short_stream
                        && spd <= 2500.0
                        && is_valid_speed_sample(
                            &c.status,
                            c.is_estimated,
                            c.is_synthetic,
                            c.output_tokens,
                            c.duration_sec,
                        )
                    {
                        speed_vals.push(spd);
                    }
                }
            }

            let main_calls: Vec<&CallRecord> = list
                .iter()
                .copied()
                .filter(|c| c.agent_role != "subagent")
                .collect();
            let latest_call = main_calls.last().copied().or_else(|| list.last().copied());

            let context_used_tokens = latest_call
                .map(|c| c.input_tokens + c.cache_read_tokens + c.output_tokens)
                .unwrap_or(0);
            let model = latest_call
                .map(|c| {
                    if !c.model.is_empty() {
                        c.model.clone()
                    } else {
                        c.model_exact_id.clone().unwrap_or_default()
                    }
                })
                .unwrap_or_default();
            let model_label = latest_call
                .map(|c| {
                    if !c.model_label.is_empty() {
                        c.model_label.clone()
                    } else if !model.is_empty() {
                        model.clone()
                    } else {
                        "未知模型".into()
                    }
                })
                .unwrap_or_else(|| "未知模型".into());
            let model_key = latest_call
                .map(|c| c.model_key.clone())
                .unwrap_or_else(|| "unknown".into());
            let pricing_key = latest_call
                .map(|c| c.pricing_key.clone())
                .unwrap_or_else(|| model_key.clone());
            let model_color = latest_call
                .map(|c| c.model_color.clone())
                .unwrap_or_else(|| "#10b981".into());
            let default_context_limit = infer_default_context_limit(if !model_label.is_empty() {
                &model_label
            } else {
                &model
            });
            let context_percent = if default_context_limit > 0 {
                Some(round_n(
                    ((context_used_tokens as f64 / default_context_limit as f64) * 100.0)
                        .min(999.0),
                    1,
                ))
            } else {
                None
            };

            let cache_denom = sum_input + sum_cache;
            let cache_hit_rate = if cache_denom > 0 {
                Some(round_n((sum_cache as f64 / cache_denom as f64) * 100.0, 1))
            } else {
                None
            };

            let status = if last_active_ms > 0 {
                let age = (now_ms - last_active_ms).max(0);
                if age <= ACTIVE_THRESHOLD_MS {
                    "active"
                } else if age <= IDLE_THRESHOLD_MS {
                    "idle"
                } else {
                    "stale"
                }
            } else {
                "stale"
            }
            .to_string();

            let avg_tps = if !speed_vals.is_empty() {
                let s: f64 = speed_vals.iter().sum();
                Some(round_n(s / speed_vals.len() as f64, 1))
            } else {
                None
            };

            let turn_count = hint
                .map(|h| h.turn_count)
                .filter(|&n| n > 0)
                .unwrap_or_else(|| ((main_calls.len() as f64 / 2.0).round() as i64).max(1));

            sessions.push(SessionSummary {
                short_id: sid.chars().take(8).collect(),
                session_id: sid,
                source: src,
                title: hint.map(|h| h.title.clone()).unwrap_or_default(),
                cwd: hint.and_then(|h| h.cwd.clone()),
                has_transcript: hint.and_then(|h| h.transcript_path.as_ref()).is_some(),
                model,
                model_key,
                pricing_key,
                model_label,
                model_color,
                context_used_tokens,
                default_context_limit,
                context_remaining_tokens: (default_context_limit - context_used_tokens).max(0),
                context_percent,
                total_tokens: sum_tokens,
                input_tokens: sum_input,
                cache_read_tokens: sum_cache,
                output_tokens: sum_output,
                thinking_tokens: sum_thinking,
                cache_hit_rate,
                turn_count,
                call_count: list.len() as i64,
                subagent_call_count,
                latest_tps: latest_call.and_then(|c| c.effective_speed),
                latest_ttft_sec: latest_call.and_then(|c| c.ttft_sec),
                avg_tps,
                cost_usd: round_n(sum_cost, 4),
                status,
                last_active_ms,
                last_active_at: ms_to_iso_utc(last_active_ms),
            });
        }

        sessions.sort_by(|a, b| b.last_active_ms.cmp(&a.last_active_ms));

        self.snapshot = Some(Snapshot {
            built_at_ms: now_epoch_ms(),
            build_duration_ms: t0.elapsed().as_millis() as u64,
            pricing_revision: self.pricing.pricing_revision,
            dirs,
            desktop_transcript_count,
            cli_transcript_count,
            has_ledger,
            ledger_merged_count,
            has_archive_v2,
            all_calls,
            sessions,
            session_hints,
            archived_supplements: supplements,
        });
        self.snapshot.as_ref().unwrap()
    }

    pub fn get_health(&mut self, force: bool) -> HealthResponse {
        let snap = self.ensure_snapshot(force);
        HealthResponse {
            ok: true,
            read_only: true,
            offline_only: true,
            node_version: format!("Rust {} (Native)", env!("CARGO_PKG_VERSION")),
            sqlite_available: true,
            pricing_revision: snap.pricing_revision,
            build_duration_ms: snap.build_duration_ms,
            built_at: ms_to_iso_utc(snap.built_at_ms).unwrap_or_default(),
            sources: HealthSources {
                ag_dir: snap.dirs.ag_dir.to_string_lossy().to_string(),
                ag_dir_exists: snap.dirs.ag_dir.exists(),
                ag_cli_dir: snap.dirs.ag_cli_dir.to_string_lossy().to_string(),
                ag_cli_dir_exists: snap.dirs.ag_cli_dir.exists(),
                desktop_transcripts: snap.desktop_transcript_count,
                cli_transcripts: snap.cli_transcript_count,
                has_ledger: snap.has_ledger,
                ledger_only_calls: snap.ledger_merged_count,
                has_archive_v2: snap.has_archive_v2,
                total_sessions: snap.sessions.len(),
                total_calls: snap.all_calls.len(),
            },
        }
    }

    pub fn get_overview(&mut self, period: &str, source: &str, force: bool) -> OverviewResponse {
        let snap = self.ensure_snapshot(force);
        let valid_period = match period {
            "today" | "week" | "month" | "all" => period,
            _ => "all",
        };
        let valid_source = match source {
            "all" | "desktop" | "cli" => source,
            _ => "all",
        };

        let now_local = Local::now();
        let today_key = now_local.format("%Y-%m-%d").to_string();
        let month_prefix = today_key[..7].to_string();
        let week_keys: HashSet<String> = (0..7)
            .map(|d| (now_local - Duration::days(d)).format("%Y-%m-%d").to_string())
            .collect();

        let match_period = |dk: Option<&str>| -> bool {
            let Some(date_str) = dk else { return false };
            if !RE_DATE_YMD.is_match(date_str) {
                return false;
            }
            match valid_period {
                "all" => true,
                "today" => date_str == today_key,
                "month" => date_str.starts_with(&month_prefix),
                "week" => week_keys.contains(date_str),
                _ => true,
            }
        };

        let source_calls: Vec<&CallRecord> = if valid_source == "all" {
            snap.all_calls.iter().collect()
        } else {
            snap.all_calls
                .iter()
                .filter(|c| c.source == valid_source)
                .collect()
        };

        struct DailyAcc {
            date: String,
            total: i64,
            input: i64,
            cache: i64,
            output: i64,
            thinking: i64,
            calls: i64,
            cost_usd: f64,
        }

        let mut full_daily_map: HashMap<String, DailyAcc> = HashMap::new();
        let mut add_daily = |dk: &str,
                             total: i64,
                             input: i64,
                             cache: i64,
                             output: i64,
                             thinking: i64,
                             calls: i64,
                             cost_usd: f64| {
            if !RE_DATE_YMD.is_match(dk) {
                return;
            }
            let e = full_daily_map
                .entry(dk.to_string())
                .or_insert_with(|| DailyAcc {
                    date: dk.to_string(),
                    total: 0,
                    input: 0,
                    cache: 0,
                    output: 0,
                    thinking: 0,
                    calls: 0,
                    cost_usd: 0.0,
                });
            e.total += total;
            e.input += input;
            e.cache += cache;
            e.output += output;
            e.thinking += thinking;
            e.calls += calls;
            e.cost_usd += cost_usd;
        };

        for &c in &source_calls {
            if let Some(ref dk) = c.date {
                if c.total_tokens > 0 {
                    add_daily(
                        dk,
                        c.total_tokens,
                        c.input_tokens,
                        c.cache_read_tokens,
                        c.output_tokens,
                        c.thinking_tokens,
                        1,
                        c.cost_usd,
                    );
                }
            }
        }

        let sup_maps: Vec<&HashMap<String, DailySupplement>> = match valid_source {
            "desktop" => vec![&snap.archived_supplements.desktop],
            "cli" => vec![&snap.archived_supplements.cli],
            _ => vec![
                &snap.archived_supplements.desktop,
                &snap.archived_supplements.cli,
                &snap.archived_supplements.legacy,
            ],
        };
        for sm in sup_maps {
            for (dk, rec) in sm {
                add_daily(dk, rec.total, rec.input, rec.cache, rec.output, 0, rec.calls, 0.0);
            }
        }

        let mut all_daily_sorted: Vec<DailyPoint> = full_daily_map
            .into_values()
            .map(|d| {
                let denom = d.input + d.cache;
                DailyPoint {
                    date: d.date,
                    total: d.total,
                    input: d.input,
                    cache: d.cache,
                    output: d.output,
                    thinking: d.thinking,
                    calls: d.calls,
                    cost_usd: round_n(d.cost_usd, 4),
                    cache_hit_rate: if denom > 0 {
                        round_n((d.cache as f64 / denom as f64) * 100.0, 1)
                    } else {
                        0.0
                    },
                }
            })
            .collect();
        all_daily_sorted.sort_by(|a, b| a.date.cmp(&b.date));

        let period_daily: Vec<DailyPoint> = all_daily_sorted
            .iter()
            .filter(|d| match_period(Some(&d.date)))
            .cloned()
            .collect();
        let period_calls: Vec<&CallRecord> = source_calls
            .iter()
            .copied()
            .filter(|c| match_period(c.date.as_deref()))
            .collect();

        let mut total_tokens = 0i64;
        let mut input_tokens = 0i64;
        let mut cache_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut thinking_tokens = 0i64;
        let mut call_count = 0i64;
        for d in &period_daily {
            total_tokens += d.total;
            input_tokens += d.input;
            cache_tokens += d.cache;
            output_tokens += d.output;
            thinking_tokens += d.thinking;
            call_count += d.calls;
        }

        struct ModelAcc {
            model_key: String,
            pricing_key: String,
            label: String,
            color: String,
            calls: i64,
            total_tokens: i64,
            input_tokens: i64,
            cache_tokens: i64,
            output_tokens: i64,
            thinking_tokens: i64,
            cost_usd: f64,
            priced_calls: i64,
            tps_list: Vec<f64>,
            ttft_list: Vec<f64>,
        }

        let mut estimated_cost_usd = 0.0f64;
        let mut priced_calls = 0i64;
        let mut unpriced_calls = 0i64;
        let mut session_id_set: HashSet<String> = HashSet::new();
        let mut model_map: HashMap<String, ModelAcc> = HashMap::new();
        let mut all_tps: Vec<f64> = Vec::new();
        let mut all_ttft: Vec<f64> = Vec::new();
        let mut speed_distribution: Vec<SpeedSamplePoint> = Vec::new();

        for &c in &period_calls {
            if let Some(ref cid) = c.cascade_id {
                session_id_set.insert(cid.to_lowercase());
            }
            if c.is_priced {
                priced_calls += 1;
                estimated_cost_usd += c.cost_usd;
            } else if c.total_tokens > 0 {
                unpriced_calls += 1;
            }

            let m_key = if c.model_key.is_empty() {
                "unknown".to_string()
            } else {
                c.model_key.clone()
            };
            let m = model_map.entry(m_key.clone()).or_insert_with(|| ModelAcc {
                model_key: m_key.clone(),
                pricing_key: if !c.pricing_key.is_empty() {
                    c.pricing_key.clone()
                } else {
                    m_key.clone()
                },
                label: if !c.model_label.is_empty() {
                    c.model_label.clone()
                } else if !c.model.is_empty() {
                    c.model.clone()
                } else {
                    "未识别模型".into()
                },
                color: if !c.model_color.is_empty() {
                    c.model_color.clone()
                } else {
                    "#10b981".into()
                },
                calls: 0,
                total_tokens: 0,
                input_tokens: 0,
                cache_tokens: 0,
                output_tokens: 0,
                thinking_tokens: 0,
                cost_usd: 0.0,
                priced_calls: 0,
                tps_list: Vec::new(),
                ttft_list: Vec::new(),
            });
            m.calls += 1;
            m.total_tokens += c.total_tokens;
            m.input_tokens += c.input_tokens;
            m.cache_tokens += c.cache_read_tokens;
            m.output_tokens += c.output_tokens;
            m.thinking_tokens += c.thinking_tokens;
            if c.is_priced {
                m.cost_usd += c.cost_usd;
                m.priced_calls += 1;
            }

            let valid_speed = c.effective_speed.is_some_and(|s| {
                s > 0.0
                    && !c.is_short_stream
                    && s <= 2500.0
                    && is_valid_speed_sample(
                        &c.status,
                        c.is_estimated,
                        c.is_synthetic,
                        c.output_tokens,
                        c.duration_sec,
                    )
            });
            if valid_speed {
                let spd = c.effective_speed.unwrap();
                all_tps.push(spd);
                m.tps_list.push(spd);
            }
            if let Some(ttft) = c.ttft_sec {
                if (0.0..600.0).contains(&ttft) {
                    all_ttft.push(ttft);
                    m.ttft_list.push(ttft);
                }
            }
            if valid_speed && c.ttft_sec.is_some() && speed_distribution.len() < 250 {
                speed_distribution.push(SpeedSamplePoint {
                    model_key: m_key,
                    label: m.label.clone(),
                    color: m.color.clone(),
                    ttft_sec: round_n(c.ttft_sec.unwrap(), 2),
                    tps: round_n(c.effective_speed.unwrap(), 1),
                    output_tokens: c.output_tokens,
                    timestamp: c.timestamp,
                    created_at: c.created_at.clone(),
                });
            }
        }

        let avg = |arr: &[f64]| -> Option<f64> {
            if arr.is_empty() {
                None
            } else {
                Some(round_n(arr.iter().sum::<f64>() / arr.len() as f64, 2))
            }
        };
        let median = |arr: &[f64]| -> Option<f64> { compute_median(arr).map(|v| round_n(v, 2)) };

        let model_total_tok: i64 = model_map.values().map(|m| m.total_tokens).sum();
        let mut model_breakdown: Vec<ModelBreakdownItem> = model_map
            .into_values()
            .map(|m| {
                let denom = m.input_tokens + m.cache_tokens;
                ModelBreakdownItem {
                    model_key: m.model_key,
                    pricing_key: m.pricing_key,
                    label: m.label,
                    color: m.color,
                    calls: m.calls,
                    total_tokens: m.total_tokens,
                    input_tokens: m.input_tokens,
                    cache_tokens: m.cache_tokens,
                    output_tokens: m.output_tokens,
                    thinking_tokens: m.thinking_tokens,
                    cache_hit_rate: if denom > 0 {
                        round_n((m.cache_tokens as f64 / denom as f64) * 100.0, 1)
                    } else {
                        0.0
                    },
                    cost_usd: round_n(m.cost_usd, 4),
                    is_priced: m.priced_calls > 0,
                    avg_tps: avg(&m.tps_list),
                    median_tps: median(&m.tps_list),
                    avg_ttft_sec: avg(&m.ttft_list),
                    median_ttft_sec: median(&m.ttft_list),
                    speed_samples: m.tps_list.len(),
                    share_pct: if model_total_tok > 0 {
                        round_n((m.total_tokens as f64 / model_total_tok as f64) * 100.0, 1)
                    } else {
                        0.0
                    },
                }
            })
            .collect();
        model_breakdown.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

        let cache_denom = input_tokens + cache_tokens;
        let cache_hit_rate = if cache_denom > 0 {
            round_n((cache_tokens as f64 / cache_denom as f64) * 100.0, 1)
        } else {
            0.0
        };

        let mut source_totals = SourceTotals {
            desktop: 0,
            cli: 0,
            legacy: 0,
        };
        for c in &snap.all_calls {
            if !match_period(c.date.as_deref()) {
                continue;
            }
            if c.source == "cli" {
                source_totals.cli += c.total_tokens;
            } else {
                source_totals.desktop += c.total_tokens;
            }
        }
        for (dk, r) in &snap.archived_supplements.desktop {
            if match_period(Some(dk)) {
                source_totals.desktop += r.total;
            }
        }
        for (dk, r) in &snap.archived_supplements.cli {
            if match_period(Some(dk)) {
                source_totals.cli += r.total;
            }
        }
        for (dk, r) in &snap.archived_supplements.legacy {
            if match_period(Some(dk)) {
                source_totals.legacy += r.total;
            }
        }

        OverviewResponse {
            ok: true,
            period: valid_period.to_string(),
            source: valid_source.to_string(),
            updated_at: ms_to_iso_utc(snap.built_at_ms).unwrap_or_default(),
            pricing_revision: snap.pricing_revision,
            kpis: OverviewKpis {
                total_tokens,
                input_tokens,
                cache_tokens,
                output_tokens,
                thinking_tokens,
                call_count,
                session_count: session_id_set.len(),
                active_days: period_daily.len(),
                cache_hit_rate,
                estimated_cost_usd: round_n(estimated_cost_usd, 4),
                priced_calls,
                unpriced_calls,
                avg_tps: avg(&all_tps),
                median_tps: median(&all_tps),
                avg_ttft_sec: avg(&all_ttft),
                median_ttft_sec: median(&all_ttft),
                speed_samples: all_tps.len(),
            },
            source_totals,
            daily_series: period_daily,
            heatmap_data: all_daily_sorted,
            model_breakdown,
            speed_distribution,
        }
    }

    pub fn get_sessions(&mut self, query: SessionsQuery) -> SessionsResponse {
        let snap = self.ensure_snapshot(query.force.unwrap_or(false));
        let valid_source = match query.source.as_deref() {
            Some("desktop") => "desktop",
            Some("cli") => "cli",
            _ => "all",
        };
        let valid_status = match query.status.as_deref() {
            Some("active") => "active",
            Some("idle") => "idle",
            Some("stale") => "stale",
            _ => "all",
        };
        let q = query.q.unwrap_or_default().trim().to_lowercase();
        let sort = query.sort.as_deref().unwrap_or("active");

        let mut list: Vec<SessionSummary> = snap
            .sessions
            .iter()
            .filter(|s| valid_source == "all" || s.source == valid_source)
            .filter(|s| valid_status == "all" || s.status == valid_status)
            .filter(|s| {
                if q.is_empty() {
                    return true;
                }
                s.session_id.to_lowercase().contains(&q)
                    || s.title.to_lowercase().contains(&q)
                    || s.model_label.to_lowercase().contains(&q)
                    || s.cwd
                        .as_deref()
                        .is_some_and(|c| c.to_lowercase().contains(&q))
            })
            .cloned()
            .collect();

        match sort {
            "context" => list.sort_by(|a, b| b.context_used_tokens.cmp(&a.context_used_tokens)),
            "tokens" => list.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens)),
            "calls" => list.sort_by(|a, b| b.call_count.cmp(&a.call_count)),
            "cost" => list.sort_by(|a, b| {
                b.cost_usd
                    .partial_cmp(&a.cost_usd)
                    .unwrap_or(std::cmp::Ordering::Equal)
            }),
            _ => list.sort_by(|a, b| b.last_active_ms.cmp(&a.last_active_ms)),
        }

        let active_count = snap.sessions.iter().filter(|s| s.status == "active").count();
        let idle_count = snap.sessions.iter().filter(|s| s.status == "idle").count();

        SessionsResponse {
            ok: true,
            updated_at: ms_to_iso_utc(snap.built_at_ms).unwrap_or_default(),
            total_count: snap.sessions.len(),
            filtered_count: list.len(),
            active_count,
            idle_count,
            sessions: list,
        }
    }

    pub fn get_session_detail(
        &mut self,
        session_id: &str,
        source: Option<&str>,
    ) -> Result<SessionDetailResponse, String> {
        let clean_sid = session_id.trim();
        if clean_sid.is_empty()
            || clean_sid.contains('/')
            || clean_sid.contains('\\')
            || clean_sid.contains("..")
            || clean_sid.len() > 128
        {
            return Err("无效的会话 ID".into());
        }
        self.ensure_snapshot(false);
        let snap = self.snapshot.as_ref().unwrap();
        let sid_lower = clean_sid.to_lowercase();

        let target_session = match source {
            Some("desktop") | Some("cli") => snap
                .sessions
                .iter()
                .find(|s| {
                    s.session_id.eq_ignore_ascii_case(&sid_lower)
                        && Some(s.source.as_str()) == source
                })
                .cloned(),
            _ => snap
                .sessions
                .iter()
                .find(|s| s.session_id.eq_ignore_ascii_case(&sid_lower))
                .cloned(),
        }
        .ok_or_else(|| format!("未找到会话 {}", clean_sid))?;

        let hint_key = format!("{}:{}", target_session.source, sid_lower);
        let hint = snap.session_hints.get(&hint_key).cloned();
        let hints_clone = snap.session_hints.clone();
        let all_calls_clone = snap.all_calls.clone();

        Ok(build_session_detail(
            target_session,
            hint.as_ref(),
            &hints_clone,
            &all_calls_clone,
            &self.pricing,
            &mut self.db_cache,
        ))
    }

    pub fn get_calls(&mut self, query: CallsQuery) -> CallsResponse {
        let snap = self.ensure_snapshot(query.force.unwrap_or(false));
        let src = query.source.as_deref().unwrap_or("all");
        let model_q = query.model.unwrap_or_default().trim().to_lowercase();
        let sid_q = query.session_id.unwrap_or_default().trim().to_lowercase();
        let status_q = query.status.as_deref().unwrap_or("all");
        let date_from = query.date_from.unwrap_or_default();
        let date_to = query.date_to.unwrap_or_default();
        let q = query.q.unwrap_or_default().trim().to_lowercase();

        let filtered: Vec<&CallRecord> = snap
            .all_calls
            .iter()
            .filter(|c| src == "all" || (src != "desktop" && src != "cli") || c.source == src)
            .filter(|c| {
                model_q.is_empty()
                    || c.model_key.to_lowercase() == model_q
                    || c.model_label.to_lowercase().contains(&model_q)
            })
            .filter(|c| {
                sid_q.is_empty()
                    || c.cascade_id
                        .as_deref()
                        .is_some_and(|s| s.to_lowercase().contains(&sid_q))
            })
            .filter(|c| status_q.is_empty() || status_q == "all" || c.status == status_q)
            .filter(|c| {
                !RE_DATE_YMD.is_match(&date_from)
                    || c.date
                        .as_deref()
                        .is_some_and(|d| d >= date_from.as_str())
            })
            .filter(|c| {
                !RE_DATE_YMD.is_match(&date_to)
                    || c.date.as_deref().is_some_and(|d| d <= date_to.as_str())
            })
            .filter(|c| {
                q.is_empty()
                    || c.model_label.to_lowercase().contains(&q)
                    || c.model.to_lowercase().contains(&q)
                    || c.cascade_id
                        .as_deref()
                        .is_some_and(|s| s.to_lowercase().contains(&q))
                    || c.call_id.to_lowercase().contains(&q)
            })
            .collect();

        let safe_page_size = query.page_size.unwrap_or(50).clamp(10, 200);
        let total = filtered.len();
        let total_pages = ((total + safe_page_size - 1) / safe_page_size).max(1);
        let safe_page = query.page.unwrap_or(1).clamp(1, total_pages);
        let start = (safe_page - 1) * safe_page_size;
        let items: Vec<CallRecord> = filtered
            .into_iter()
            .skip(start)
            .take(safe_page_size)
            .cloned()
            .collect();

        let mut model_opts: HashMap<String, AvailableModelOption> = HashMap::new();
        for c in &snap.all_calls {
            let e = model_opts
                .entry(c.model_key.clone())
                .or_insert_with(|| AvailableModelOption {
                    model_key: c.model_key.clone(),
                    label: c.model_label.clone(),
                    color: c.model_color.clone(),
                    count: 0,
                });
            e.count += 1;
        }
        let mut available_models: Vec<AvailableModelOption> = model_opts.into_values().collect();
        available_models.sort_by(|a, b| b.count.cmp(&a.count));

        CallsResponse {
            ok: true,
            updated_at: ms_to_iso_utc(snap.built_at_ms).unwrap_or_default(),
            page: safe_page,
            page_size: safe_page_size,
            total,
            total_pages,
            available_models,
            items,
        }
    }

    pub fn get_pricing_config(&mut self) -> PricingConfigResponse {
        self.ensure_snapshot(false);
        let snap = self.snapshot.as_ref().unwrap();

        struct ObsInfo {
            label: String,
            color: String,
            calls: i64,
            total_tokens: i64,
        }
        let mut observed: HashMap<String, ObsInfo> = HashMap::new();
        for c in &snap.all_calls {
            let pk = if !c.pricing_key.is_empty() {
                c.pricing_key.trim().to_lowercase()
            } else {
                c.model_key.trim().to_lowercase()
            };
            if pk.is_empty()
                || pk == "unattributed"
                || pk == "__unattributed__"
                || pk == "__checkpoint__"
            {
                continue;
            }
            let e = observed.entry(pk.clone()).or_insert_with(|| ObsInfo {
                label: if !c.model_label.is_empty() {
                    c.model_label.clone()
                } else if !c.model.is_empty() {
                    c.model.clone()
                } else {
                    pk
                },
                color: if !c.model_color.is_empty() {
                    c.model_color.clone()
                } else {
                    "#10b981".into()
                },
                calls: 0,
                total_tokens: 0,
            });
            e.calls += 1;
            e.total_tokens += c.total_tokens;
        }

        let mut all_keys: HashSet<String> = HashSet::new();
        for k in observed.keys() {
            all_keys.insert(k.clone());
        }
        for k in self.pricing.custom_models.keys() {
            all_keys.insert(k.to_lowercase());
        }
        for &k in BUILTIN_PRICING_TABLE.keys() {
            all_keys.insert(k.to_lowercase());
        }

        let today = format_today_local();
        let pick_active = |rules: Option<&[PricingRule]>| -> Option<PricingRule> {
            let list = rules?;
            if list.is_empty() {
                return None;
            }
            list.iter()
                .find(|r| {
                    r.effective_from
                        .as_deref()
                        .is_none_or(|f| today.as_str() >= f)
                        && r.effective_to
                            .as_deref()
                            .is_none_or(|t| today.as_str() <= t)
                })
                .or_else(|| list.first())
                .cloned()
        };

        let mut models: Vec<PricingModelItem> = Vec::new();
        for key in all_keys {
            if key.is_empty() {
                continue;
            }
            let obs = observed.get(&key);
            let custom_rules = self.pricing.custom_models.get(&key).map(|v| v.as_slice());
            let builtin_rules = BUILTIN_PRICING_TABLE
                .get(key.as_str())
                .map(|v| v.as_slice());
            let dynamic_rules = self.pricing.dynamic_models.get(&key).map(|v| v.as_slice());
            let default_rules = builtin_rules.or(dynamic_rules);
            let effective_rules = self
                .pricing
                .get_effective_pricing_rules(&key)
                .or(custom_rules)
                .or(default_rules);

            let status = if custom_rules.is_some() {
                "custom"
            } else if builtin_rules.is_some() {
                "builtin"
            } else if dynamic_rules.is_some() {
                "cached"
            } else {
                "unpriced"
            }
            .to_string();

            let label = obs
                .map(|o| o.label.clone())
                .unwrap_or_else(|| {
                    let fb = self.pricing.lookup_model_display_label(&ModelProbe {
                        model: &key,
                        ..Default::default()
                    });
                    if !fb.is_empty() {
                        fb
                    } else {
                        key.clone()
                    }
                });

            models.push(PricingModelItem {
                color: obs
                    .map(|o| o.color.clone())
                    .unwrap_or_else(|| pick_editorial_color(&key)),
                observed_calls: obs.map(|o| o.calls).unwrap_or(0),
                observed_tokens: obs.map(|o| o.total_tokens).unwrap_or(0),
                status,
                is_custom: custom_rules.is_some(),
                default_rule: pick_active(default_rules),
                effective_rule: pick_active(effective_rules),
                effective_rules: effective_rules.map(|s| s.to_vec()).unwrap_or_default(),
                model_key: key,
                label,
            });
        }

        models.sort_by(|a, b| {
            b.observed_tokens
                .cmp(&a.observed_tokens)
                .then(b.is_custom.cmp(&a.is_custom))
                .then(a.model_key.cmp(&b.model_key))
        });

        PricingConfigResponse {
            ok: true,
            pricing_revision: self.pricing.pricing_revision,
            custom_pricing_path: self
                .pricing
                .custom_pricing_file
                .to_string_lossy()
                .to_string(),
            custom_count: self.pricing.custom_models.len(),
            models,
        }
    }

    pub fn save_custom_pricing(
        &mut self,
        model_key: &str,
        rules: Vec<PricingRule>,
    ) -> Result<PricingMutationResponse, String> {
        let dirs = resolve_data_dirs();
        self.pricing.ensure_loaded(&dirs.ag_dir);
        let rev = self.pricing.save_custom_pricing(model_key, rules)?;
        self.snapshot = None;
        let config = self.get_pricing_config();
        Ok(PricingMutationResponse {
            ok: true,
            pricing_revision: rev,
            config,
        })
    }

    pub fn delete_custom_pricing(
        &mut self,
        model_key: &str,
    ) -> Result<PricingMutationResponse, String> {
        let dirs = resolve_data_dirs();
        self.pricing.ensure_loaded(&dirs.ag_dir);
        let rev = self.pricing.delete_custom_pricing(model_key)?;
        self.snapshot = None;
        let config = self.get_pricing_config();
        Ok(PricingMutationResponse {
            ok: true,
            pricing_revision: rev,
            config,
        })
    }

    pub fn reset_all_custom_pricing(&mut self) -> Result<PricingMutationResponse, String> {
        let rev = self.pricing.reset_all_custom_pricing()?;
        self.snapshot = None;
        let config = self.get_pricing_config();
        Ok(PricingMutationResponse {
            ok: true,
            pricing_revision: rev,
            config,
        })
    }
}

fn raw_call_from_ledger_obj(
    obj: &serde_json::Map<String, Value>,
    call_id: String,
    source: String,
    cascade_id: Option<String>,
    step_index: Option<i64>,
) -> RawCallInput {
    let get_str = |k: &str| -> Option<String> {
        obj.get(k)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
    };
    let inp = obj
        .get("inputTokens")
        .or_else(|| obj.get("input_tokens"))
        .or_else(|| obj.get("input"))
        .and_then(value_to_i64)
        .unwrap_or(0);
    let cache = obj
        .get("cacheReadTokens")
        .or_else(|| obj.get("cacheTokens"))
        .or_else(|| obj.get("cache_read_tokens"))
        .or_else(|| obj.get("cached"))
        .and_then(value_to_i64)
        .unwrap_or(0);
    let outp = obj
        .get("outputTokens")
        .or_else(|| obj.get("output_tokens"))
        .or_else(|| obj.get("output"))
        .and_then(value_to_i64)
        .unwrap_or(0);
    let thinking = obj
        .get("thinkingTokens")
        .or_else(|| obj.get("thinking_output_tokens"))
        .and_then(value_to_i64)
        .unwrap_or(0);
    let total = obj
        .get("totalTokens")
        .and_then(value_to_i64)
        .unwrap_or(inp + cache + outp);

    let created_at = get_str("created_at").or_else(|| get_str("createdAt"));
    let timestamp = obj
        .get("timestamp")
        .or_else(|| obj.get("updatedAt"))
        .and_then(value_to_i64)
        .filter(|&v| v > 0)
        .or_else(|| created_at.as_deref().and_then(parse_rfc3339_ms))
        .unwrap_or(0);

    RawCallInput {
        call_id,
        response_id: get_str("responseId"),
        cascade_id,
        step_index,
        event_type: get_str("eventType"),
        source,
        agent_role: get_str("agentRole"),
        parent_cascade_id: get_str("parentCascadeId"),
        parent_step_index: obj.get("parentStepIndex").and_then(value_to_i64),
        subagent_type: get_str("subagentType"),
        subagent_role: get_str("subagentRole"),
        model: get_str("model").unwrap_or_default(),
        model_exact_id: get_str("modelExactId"),
        model_label: get_str("modelLabel"),
        effort: get_str("effort"),
        input_tokens: inp,
        cache_read_tokens: cache,
        output_tokens: outp,
        thinking_tokens: thinking,
        total_tokens: total,
        ttft_sec: obj.get("ttftSec").and_then(value_to_f64),
        streaming_sec: obj.get("streamingSec").and_then(value_to_f64),
        duration_sec: obj.get("durationSec").and_then(value_to_f64),
        tps: obj.get("tps").and_then(value_to_f64),
        streaming_tps: obj.get("streamingTps").and_then(value_to_f64),
        status: get_str("status").unwrap_or_else(|| "final".into()),
        error: get_str("error"),
        date: get_str("date"),
        created_at,
        timestamp,
        is_estimated: obj
            .get("isEstimated")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        is_synthetic: obj
            .get("isSynthetic")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        date_is_provisional: obj
            .get("dateIsProvisional")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        has_input_cache_fields: obj.contains_key("inputTokens")
            || obj.contains_key("cacheReadTokens")
            || obj.contains_key("cacheTokens"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collector_snapshot_smoke_test() {
        let pricing_path = PathBuf::from("../data/custom-pricing.json");
        let mut engine = CollectorEngine::new(pricing_path);
        let health = engine.get_health(true);
        assert!(health.ok);
        assert!(health.read_only);
        assert!(health.offline_only);
        assert!(health.sqlite_available);
        let ov = engine.get_overview("all", "all", false);
        assert!(ov.ok);
        let pricing = engine.get_pricing_config();
        assert!(pricing.ok);
        assert!(!pricing.models.is_empty());
    }
}

