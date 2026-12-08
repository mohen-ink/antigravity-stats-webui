use crate::models::PricingRule;
use chrono::{DateTime, Local, TimeZone};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub const UNATTRIBUTED_MODEL_KEY: &str = "__unattributed__";

pub const EDITORIAL_MODEL_PALETTE: &[&str] = &[
    "#10b981", // Emerald
    "#f59e0b", // Amber
    "#f97316", // Orange
    "#14b8a6", // Teal
    "#eab308", // Gold
    "#f43f5e", // Rose
    "#84cc16", // Lime
    "#d97706", // Ochre
    "#a1a1aa", // Zinc
    "#22c55e", // Green
    "#fb7185", // Coral
];

static EFFORT_WHITELIST: &[&str] = &[
    "Extra High",
    "XHigh",
    "Low",
    "Medium",
    "High",
    "Extra",
    "Minimal",
    "Max",
];

static RE_STRIP_PAREN_TAG: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\s*\((?:low|medium|high|xhigh|minimal|thinking|extended|preview)\)\s*$")
        .unwrap()
});
static RE_STRIP_VENDOR_PREFIX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:models|google|gemini|vertex_ai|vertex|google-vertex|anthropic|openai|xai|deepseek|mistral|alibaba|qwen|zhipu|moonshotai)/")
        .unwrap()
});
static RE_SPACES_UNDERSCORES: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\s_]+").unwrap());
static RE_MULTI_DASH: Lazy<Regex> = Lazy::new(|| Regex::new(r"-+").unwrap());
static RE_DOT_VER: Lazy<Regex> = Lazy::new(|| Regex::new(r"(\d+)-(\d+)").unwrap());
static RE_EFFORT_SUFFIX_DASH: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)-(?:low|medium|high|xhigh|minimal|thinking)$").unwrap());
static RE_DATE8_SUFFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"-\d{8}$").unwrap());
static RE_LATEST_PREVIEW_SUFFIX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)-(?:latest|preview)$").unwrap());
static RE_DATE_YMD: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}$").unwrap());
static RE_DATE_YMD_PREFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}").unwrap());

static RE_M_38_FLASH: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:318|319|320|322)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_M_HYDROGEN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:525|526|527|528|530|531|578|669)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_M_NEON: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:532|533|534|535|537)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_WORD_NEON: Lazy<Regex> = Lazy::new(|| Regex::new(r"\bneon\b").unwrap());
static RE_M_CARBON: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:427|437|438|667|670)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_M_ARGON: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:417|418|419|668|681)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_ORCH_ARGON: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\bgemini-pro-orchestrator(?:-(?:argon|g1(?:-pro)?))?$").unwrap());
static RE_M_OPUS55: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:400|401|402)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_M_SONNET55: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|[^a-z0-9])(?:(?:model_)?placeholder[_-]?)?m(?:403|404|405)(?:$|[^a-z0-9])")
        .unwrap()
});
static RE_PH_EXTRACT: Lazy<Regex> = Lazy::new(|| Regex::new(r"placeholder[_-]?(m\d+)$").unwrap());
static RE_OPAQUE_PREFIX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)^(?:model_placeholder_|placeholder[-_]|model_)").unwrap());
static RE_PLACEHOLDER_PREFIX: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)^(?:model_placeholder_|placeholder[-_])").unwrap());
static RE_HAS_HUMAN_CHARS: Lazy<Regex> = Lazy::new(|| Regex::new(r"[A-Z\s()]").unwrap());
static RE_UNKNOWN_SENTINEL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:unknown|未知|未知模型|none|null|undefined|unattributed|__unattributed__)$")
        .unwrap()
});
static RE_EFFORT_PAREN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(.+?)\s*[\(（](Extra\s+High|XHigh|Low|Medium|High|Extra|Minimal|Max)[\)）]\s*$")
        .unwrap()
});
static RE_EFFORT_SUFFIX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(.+?)\s+(Extra\s+High|XHigh|Low|Medium|High|Extra|Minimal|Max)\s*$").unwrap()
});
static RE_ID_EFFORT: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(.+?)[-_](extra[-_]?high|x[-_]?high|low|medium|high|extra|minimal|max)$")
        .unwrap()
});
static RE_EFFORT_PROBE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)[:\-_\s(（](x[-_]?high|extra[-_]?high|low|medium|high|minimal|max)[)）]?(?:$|\s)")
        .unwrap()
});
static RE_LABEL_EFFORT_PAREN: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)\((XHigh|High|Medium|Low|Minimal)\)").unwrap());
static RE_LABEL_STRIP_EFFORT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)\s*\((XHigh|High|Medium|Low|Minimal)\)\s*$").unwrap());
static RE_M669: Lazy<Regex> = Lazy::new(|| Regex::new(r"\bm669\b").unwrap());
static RE_ORCH_M: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(?:model_placeholder_|placeholder[-_])?m(?:667|668|681|537)\b").unwrap()
});
static RE_ORCH_CARBON: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(?:model_placeholder_|placeholder[-_])?m(?:667|670)\b").unwrap()
});
static RE_ORCH_ARGON_M: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(?:model_placeholder_|placeholder[-_])?m(?:668|681)\b").unwrap()
});
static RE_ORCH_NEON_M: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\b(?:model_placeholder_|placeholder[-_])?m537\b").unwrap());
static RE_SLUG_CLEAN: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[^a-z0-9.\u{4e00}-\u{9fa5}]+").unwrap());

pub static BUILTIN_PRICING_TABLE: Lazy<HashMap<&'static str, Vec<PricingRule>>> = Lazy::new(|| {
    let mut m = HashMap::new();
    m.insert(
        "gemini-3.8-flash",
        vec![
            PricingRule {
                input_per_million: 0.75,
                output_per_million: 3.75,
                cache_read_per_million: 0.075,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: None,
                effective_to: Some("2026-12-31".into()),
            },
            PricingRule {
                input_per_million: 1.50,
                output_per_million: 7.50,
                cache_read_per_million: 0.15,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: Some("2027-01-01".into()),
                effective_to: None,
            },
        ],
    );
    m.insert(
        "gemini-4-hydrogen",
        vec![PricingRule {
            input_per_million: 1.50,
            output_per_million: 7.50,
            cache_read_per_million: 0.075,
            max_prompt_tokens: None,
            min_prompt_tokens: None,
            effective_from: None,
            effective_to: None,
        }],
    );
    m.insert(
        "gemini-4-neon",
        vec![PricingRule {
            input_per_million: 3.00,
            output_per_million: 15.00,
            cache_read_per_million: 0.15,
            max_prompt_tokens: None,
            min_prompt_tokens: None,
            effective_from: None,
            effective_to: None,
        }],
    );
    m.insert(
        "gemini-4-carbon",
        vec![
            PricingRule {
                input_per_million: 2.00,
                output_per_million: 10.00,
                cache_read_per_million: 0.10,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: None,
                effective_to: Some("2026-11-30".into()),
            },
            PricingRule {
                input_per_million: 4.00,
                output_per_million: 20.00,
                cache_read_per_million: 0.20,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: Some("2026-12-01".into()),
                effective_to: None,
            },
        ],
    );
    m.insert(
        "gemini-4-argon",
        vec![
            PricingRule {
                input_per_million: 2.00,
                output_per_million: 10.00,
                cache_read_per_million: 0.10,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: None,
                effective_to: Some("2026-11-30".into()),
            },
            PricingRule {
                input_per_million: 4.00,
                output_per_million: 20.00,
                cache_read_per_million: 0.20,
                max_prompt_tokens: None,
                min_prompt_tokens: None,
                effective_from: Some("2026-12-01".into()),
                effective_to: None,
            },
        ],
    );
    m.insert(
        "gemini-3.1-pro-preview",
        vec![
            PricingRule {
                input_per_million: 2.00,
                output_per_million: 12.00,
                cache_read_per_million: 0.20,
                max_prompt_tokens: Some(200_000),
                min_prompt_tokens: None,
                effective_from: None,
                effective_to: None,
            },
            PricingRule {
                input_per_million: 4.00,
                output_per_million: 18.00,
                cache_read_per_million: 0.40,
                max_prompt_tokens: None,
                min_prompt_tokens: Some(200_001),
                effective_from: None,
                effective_to: None,
            },
        ],
    );
    m.insert(
        "gemini-3.5-flash-lite",
        vec![PricingRule {
            input_per_million: 0.30,
            output_per_million: 2.50,
            cache_read_per_million: 0.03,
            max_prompt_tokens: None,
            min_prompt_tokens: None,
            effective_from: None,
            effective_to: None,
        }],
    );
    m.insert(
        "gemini-2.5-pro",
        vec![
            PricingRule {
                input_per_million: 1.25,
                output_per_million: 10.00,
                cache_read_per_million: 0.125,
                max_prompt_tokens: Some(200_000),
                min_prompt_tokens: None,
                effective_from: None,
                effective_to: None,
            },
            PricingRule {
                input_per_million: 2.50,
                output_per_million: 15.00,
                cache_read_per_million: 0.25,
                max_prompt_tokens: None,
                min_prompt_tokens: Some(200_001),
                effective_from: None,
                effective_to: None,
            },
        ],
    );
    m.insert(
        "claude-opus-5-5",
        vec![PricingRule {
            input_per_million: 4.00,
            output_per_million: 20.00,
            cache_read_per_million: 0.20,
            max_prompt_tokens: None,
            min_prompt_tokens: None,
            effective_from: None,
            effective_to: None,
        }],
    );
    m.insert(
        "claude-sonnet-5-5",
        vec![PricingRule {
            input_per_million: 2.00,
            output_per_million: 10.00,
            cache_read_per_million: 0.10,
            max_prompt_tokens: None,
            min_prompt_tokens: None,
            effective_from: None,
            effective_to: None,
        }],
    );
    m
});

pub static MODEL_PRODUCT_DISPLAY_NAMES: Lazy<HashMap<&'static str, &'static str>> =
    Lazy::new(|| {
        let mut m = HashMap::new();
        m.insert("gemini-4-hydrogen", "Gemini 4 Hydrogen");
        m.insert("gemini-4-argon", "Gemini 4 Argon");
        m.insert("gemini-4-carbon", "Gemini 4 Carbon");
        m.insert("gemini-4-neon", "Gemini 4 Neon");
        m.insert("orchestrator", "Orchestrator");
        m.insert("gemini-3.8-flash", "Gemini 3.8 Flash");
        m.insert("gemini-3.1-pro-preview", "Gemini 3.1 Pro");
        m.insert("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite");
        m.insert("gemini-2.5-pro", "Gemini 2.5 Pro");
        m.insert("claude-opus-5-5", "Claude Opus 5.5");
        m.insert("claude-sonnet-5-5", "Claude Sonnet 5.5");
        m.insert("gpt-oss-120b", "GPT-OSS 120B");
        m
    });

pub static MODEL_USAGE_ID_FALLBACK_LABELS: Lazy<HashMap<&'static str, &'static str>> =
    Lazy::new(|| {
        let mut m = HashMap::new();
        let pairs: &[(&str, &str)] = &[
            ("gemini-flash-worker-agy", "Gemini 4 Hydrogen (Orchestrator)"),
            ("model_placeholder_m669", "Gemini 4 Hydrogen (Orchestrator)"),
            ("placeholder-m669", "Gemini 4 Hydrogen (Orchestrator)"),
            ("m669", "Gemini 4 Hydrogen (Orchestrator)"),
            ("model_placeholder_m667", "Orchestrator (Carbon)"),
            ("placeholder-m667", "Orchestrator (Carbon)"),
            ("m667", "Orchestrator (Carbon)"),
            ("model_placeholder_m681", "Orchestrator (Argon)"),
            ("placeholder-m681", "Orchestrator (Argon)"),
            ("m681", "Orchestrator (Argon)"),
            ("model_placeholder_m668", "Orchestrator (Argon)"),
            ("placeholder-m668", "Orchestrator (Argon)"),
            ("m668", "Orchestrator (Argon)"),
            ("model_placeholder_m670", "Gemini 4 Carbon"),
            ("placeholder-m670", "Gemini 4 Carbon"),
            ("m670", "Gemini 4 Carbon"),
            ("gemini-4-hydrogen-sonar", "Gemini 4 Hydrogen"),
            ("model_placeholder_m578", "Gemini 4 Hydrogen"),
            ("m578", "Gemini 4 Hydrogen"),
            ("gemini-4-hydrogen-tiered-high", "Gemini 4 Hydrogen (High)"),
            ("model_placeholder_m530", "Gemini 4 Hydrogen (High)"),
            ("m530", "Gemini 4 Hydrogen (High)"),
            ("gemini-4-hydrogen-tiered-xhigh", "Gemini 4 Hydrogen (XHigh)"),
            ("model_placeholder_m531", "Gemini 4 Hydrogen (XHigh)"),
            ("m531", "Gemini 4 Hydrogen (XHigh)"),
            ("model_placeholder_m525", "Gemini 4 Hydrogen (High)"),
            ("m525", "Gemini 4 Hydrogen (High)"),
            ("model_placeholder_m526", "Gemini 4 Hydrogen (Medium)"),
            ("m526", "Gemini 4 Hydrogen (Medium)"),
            ("model_placeholder_m527", "Gemini 4 Hydrogen (Low)"),
            ("m527", "Gemini 4 Hydrogen (Low)"),
            ("model_placeholder_m528", "Gemini 4 Hydrogen (XHigh)"),
            ("m528", "Gemini 4 Hydrogen (XHigh)"),
            ("model_placeholder_m532", "Gemini 4 Neon (High)"),
            ("placeholder-m532", "Gemini 4 Neon (High)"),
            ("m532", "Gemini 4 Neon (High)"),
            ("model_placeholder_m533", "Gemini 4 Neon (Medium)"),
            ("placeholder-m533", "Gemini 4 Neon (Medium)"),
            ("m533", "Gemini 4 Neon (Medium)"),
            ("model_placeholder_m534", "Gemini 4 Neon (Low)"),
            ("placeholder-m534", "Gemini 4 Neon (Low)"),
            ("m534", "Gemini 4 Neon (Low)"),
            ("model_placeholder_m535", "Gemini 4 Neon (XHigh)"),
            ("placeholder-m535", "Gemini 4 Neon (XHigh)"),
            ("m535", "Gemini 4 Neon (XHigh)"),
            ("model_placeholder_m537", "Orchestrator (Neon)"),
            ("placeholder-m537", "Orchestrator (Neon)"),
            ("m537", "Orchestrator (Neon)"),
            ("model_placeholder_m417", "Gemini 4 Argon (High)"),
            ("m417", "Gemini 4 Argon (High)"),
            ("model_placeholder_m418", "Gemini 4 Argon (Medium)"),
            ("m418", "Gemini 4 Argon (Medium)"),
            ("model_placeholder_m419", "Gemini 4 Argon (Low)"),
            ("m419", "Gemini 4 Argon (Low)"),
            ("model_placeholder_m427", "Gemini 4 Carbon (High)"),
            ("m427", "Gemini 4 Carbon (High)"),
            ("model_placeholder_m437", "Gemini 4 Carbon (Medium)"),
            ("m437", "Gemini 4 Carbon (Medium)"),
            ("model_placeholder_m438", "Gemini 4 Carbon (Low)"),
            ("m438", "Gemini 4 Carbon (Low)"),
            ("gemini-3.8-flash-tiered", "Gemini 3.8 Flash"),
            ("model_placeholder_m322", "Gemini 3.8 Flash"),
            ("m322", "Gemini 3.8 Flash"),
            ("model_placeholder_m318", "Gemini 3.8 Flash (High)"),
            ("m318", "Gemini 3.8 Flash (High)"),
            ("model_placeholder_m319", "Gemini 3.8 Flash (Medium)"),
            ("m319", "Gemini 3.8 Flash (Medium)"),
            ("model_placeholder_m320", "Gemini 3.8 Flash (Low)"),
            ("m320", "Gemini 3.8 Flash (Low)"),
            ("model_placeholder_m400", "Claude Opus 5.5 (Low)"),
            ("m400", "Claude Opus 5.5 (Low)"),
            ("model_placeholder_m401", "Claude Opus 5.5 (Medium)"),
            ("m401", "Claude Opus 5.5 (Medium)"),
            ("model_placeholder_m402", "Claude Opus 5.5 (High)"),
            ("m402", "Claude Opus 5.5 (High)"),
            ("model_placeholder_m403", "Claude Sonnet 5.5 (Low)"),
            ("m403", "Claude Sonnet 5.5 (Low)"),
            ("model_placeholder_m404", "Claude Sonnet 5.5 (Medium)"),
            ("m404", "Claude Sonnet 5.5 (Medium)"),
            ("model_placeholder_m405", "Claude Sonnet 5.5 (High)"),
            ("m405", "Claude Sonnet 5.5 (High)"),
            ("model_placeholder_m198", "Gemini 3.5 Flash-Lite"),
            ("m198", "Gemini 3.5 Flash-Lite"),
            ("gemini-3.1-flash-lite", "Gemini 3.1 Flash-Lite"),
            ("model_placeholder_m50", "Gemini 3.1 Flash-Lite"),
            ("m50", "Gemini 3.1 Flash-Lite"),
            ("gemini-3-flash", "Gemini 3 Flash"),
            ("model_placeholder_m18", "Gemini 3 Flash"),
            ("m18", "Gemini 3 Flash"),
        ];
        for (k, v) in pairs {
            m.insert(*k, *v);
        }
        m
    });

pub fn round_n(v: f64, decimals: i32) -> f64 {
    let factor = 10_f64.powi(decimals);
    (v * factor).round() / factor
}

pub fn format_local_date_from_ms(ts_ms: i64) -> Option<String> {
    if ts_ms <= 0 {
        return None;
    }
    let dt = Local.timestamp_millis_opt(ts_ms).single()?;
    Some(dt.format("%Y-%m-%d").to_string())
}

pub fn format_today_local() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        let ms = dt.timestamp_millis();
        return if ms > 0 { Some(ms) } else { None };
    }
    if RE_DATE_YMD.is_match(s) {
        let dt = DateTime::parse_from_rfc3339(&format!("{}T00:00:00Z", s)).ok()?;
        let ms = dt.timestamp_millis();
        return if ms > 0 { Some(ms) } else { None };
    }
    None
}

pub fn ms_to_iso_utc(ts_ms: i64) -> Option<String> {
    if ts_ms <= 0 {
        return None;
    }
    let dt = chrono::DateTime::from_timestamp_millis(ts_ms)?;
    Some(dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

pub fn pick_editorial_color(key: &str) -> String {
    let s = if key.is_empty() { "unknown" } else { key }.to_lowercase();
    let mut hash: i32 = 0;
    for unit in s.encode_utf16() {
        hash = (hash.wrapping_shl(5))
            .wrapping_sub(hash)
            .wrapping_add(unit as i32);
    }
    let idx = (hash.unsigned_abs() as usize) % EDITORIAL_MODEL_PALETTE.len();
    EDITORIAL_MODEL_PALETTE[idx].to_string()
}

pub fn infer_default_context_limit(model_str: &str) -> i64 {
    let s = model_str.to_lowercase();
    if s.is_empty() {
        return 200_000;
    }
    if s.contains("gemini-4")
        || s.contains("gemini-3")
        || s.contains("gemini-2.5")
        || s.contains("neon")
        || s.contains("hydrogen")
        || s.contains("argon")
        || s.contains("carbon")
        || s.contains("flash")
    {
        return 1_000_000;
    }
    if s.contains("claude") || s.contains("opus") || s.contains("sonnet") || s.contains("haiku") {
        return 200_000;
    }
    if s.contains("gpt-oss") || s.contains("gpt-4") || s.contains("gpt-5") {
        return 128_000;
    }
    200_000
}

pub fn sanitize_dynamic_catalog_key(raw_key: &str) -> String {
    let mut s = raw_key.trim().to_lowercase();
    if s.is_empty() {
        return String::new();
    }
    s = RE_STRIP_PAREN_TAG.replace(&s, "").trim().to_string();
    s = RE_STRIP_VENDOR_PREFIX.replace(&s, "").to_string();
    if let Some(rest) = s.strip_prefix("model_") {
        s = rest.to_string();
    }
    s = RE_SPACES_UNDERSCORES.replace_all(&s, "-").to_string();
    s = RE_MULTI_DASH.replace_all(&s, "-").to_string();
    s = s.trim_matches('-').to_string();
    if s.is_empty() || s.len() > 120 || s.starts_with("placeholder-") || s.contains(':') {
        return String::new();
    }
    s
}

pub fn is_opaque_model_token(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return true;
    }
    if RE_OPAQUE_PREFIX.is_match(s) {
        return true;
    }
    !RE_HAS_HUMAN_CHARS.is_match(s)
}

pub fn is_unknown_sentinel(raw: &str) -> bool {
    RE_UNKNOWN_SENTINEL.is_match(raw.trim())
}

pub fn build_lookup_keys_for_model(val: &str) -> Vec<String> {
    let clean = val.trim().to_lowercase();
    if clean.is_empty() {
        return Vec::new();
    }
    let stripped = clean.strip_prefix("model_").unwrap_or(&clean).to_string();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |k: String| {
        if !k.is_empty() && seen.insert(k.clone()) {
            out.push(k);
        }
    };
    push(clean);
    push(stripped.clone());
    if let Some(caps) = RE_PH_EXTRACT.captures(&stripped) {
        if let Some(m) = caps.get(1) {
            let id = m.as_str();
            push(format!("model_placeholder_{}", id));
            push(format!("placeholder-{}", id));
            push(id.to_string());
        }
    }
    out
}

pub fn normalize_effort_value(raw: &str) -> Option<String> {
    let s = raw
        .trim()
        .replace(['_', '-'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if s.is_empty() {
        return None;
    }
    if s == "x high" || s == "xhigh" {
        return Some("XHigh".into());
    }
    for item in EFFORT_WHITELIST {
        if item.to_lowercase() == s {
            return Some((*item).to_string());
        }
    }
    None
}

pub fn format_effort_label(effort: &str) -> String {
    normalize_effort_value(effort).unwrap_or_else(|| effort.to_string())
}

fn matches_claude_55(str_low: &str, family: &str) -> bool {
    // Equivalent to: (?:<family>[-_ ]5[._-]5(?![0-9]|\.[0-9]|[-_](?!20\d{6}(?![0-9]))[0-9]) | 5[._-]5(?![0-9]|\.[0-9]|[-_](?!20\d{6}(?![0-9]))[0-9])[-_ ]<family>)
    let bytes = str_low.as_bytes();
    let is_55_at = |pos: usize| -> Option<usize> {
        if pos + 3 > bytes.len() {
            return None;
        }
        if bytes[pos] == b'5'
            && matches!(bytes[pos + 1], b'.' | b'_' | b'-')
            && bytes[pos + 2] == b'5'
        {
            let after = pos + 3;
            if after < bytes.len() {
                let next = bytes[after];
                if next.is_ascii_digit() {
                    return None;
                }
                if next == b'.' && after + 1 < bytes.len() && bytes[after + 1].is_ascii_digit() {
                    return None;
                }
                if (next == b'-' || next == b'_')
                    && after + 1 < bytes.len()
                    && bytes[after + 1].is_ascii_digit()
                {
                    // Allowed only if followed by 8-digit date 20\d{6} not followed by another digit
                    let d_start = after + 1;
                    let is_date8 = d_start + 8 <= bytes.len()
                        && bytes[d_start] == b'2'
                        && bytes[d_start + 1] == b'0'
                        && bytes[d_start + 2..d_start + 8]
                            .iter()
                            .all(|b| b.is_ascii_digit())
                        && (d_start + 8 == bytes.len() || !bytes[d_start + 8].is_ascii_digit());
                    if !is_date8 {
                        return None;
                    }
                }
            }
            return Some(after);
        }
        None
    };

    let fam = family.as_bytes();
    for i in 0..bytes.len() {
        // family[-_ ]5.5
        if i + fam.len() + 4 <= bytes.len()
            && &bytes[i..i + fam.len()] == fam
            && matches!(bytes[i + fam.len()], b'-' | b'_' | b' ')
        {
            if is_55_at(i + fam.len() + 1).is_some() {
                return true;
            }
        }
        // 5.5[-_ ]family
        if let Some(after) = is_55_at(i) {
            if after + 1 + fam.len() <= bytes.len()
                && matches!(bytes[after], b'-' | b'_' | b' ')
                && &bytes[after + 1..after + 1 + fam.len()] == fam
            {
                return true;
            }
        }
    }
    false
}

#[derive(Debug, Clone)]
pub struct ModelUsageBucket {
    pub model_key: String,
    pub model_label: Option<String>,
    pub variant_key: String,
    pub variant_label: Option<String>,
    pub is_attributed: bool,
    pub raw_placeholder_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ModelDisplayMeta {
    pub model_key: String,
    pub pricing_key: String,
    pub label: String,
    pub base_label: String,
    pub effort: Option<String>,
    pub color: String,
    pub is_attributed: bool,
    pub is_checkpoint: bool,
}

#[derive(Debug, Clone)]
pub struct CostResult {
    pub cost_usd: f64,
    pub is_priced: bool,
    pub model_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RowSpeedResult {
    pub speed: Option<f64>,
    pub source: &'static str,
    pub is_short_stream: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ModelProbe<'a> {
    pub model: &'a str,
    pub model_exact_id: Option<&'a str>,
    pub model_label: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub event_type: Option<&'a str>,
}

pub struct PricingStore {
    pub custom_pricing_file: PathBuf,
    pub pricing_revision: u64,
    loaded_upstream_sig: String,
    loaded_project_sig: String,
    pub dynamic_models: HashMap<String, Vec<PricingRule>>,
    pub custom_models: HashMap<String, Vec<PricingRule>>,
}

impl PricingStore {
    pub fn new(custom_pricing_file: PathBuf) -> Self {
        Self {
            custom_pricing_file,
            pricing_revision: 1,
            loaded_upstream_sig: String::new(),
            loaded_project_sig: String::new(),
            dynamic_models: HashMap::new(),
            custom_models: HashMap::new(),
        }
    }

    fn mtime_sig(p: &Path) -> Option<String> {
        let st = fs::metadata(p).ok()?;
        let mt = st
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        Some(format!("{}:{}", st.len(), mt))
    }

    pub fn ensure_loaded(&mut self, ag_dir: &Path) {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            if !local_app.trim().is_empty() {
                candidates.push(PathBuf::from(local_app).join("AntigravityContextMeter"));
            }
        }
        candidates.push(ag_dir.to_path_buf());

        let mut dyn_path: Option<PathBuf> = None;
        let mut up_custom_path: Option<PathBuf> = None;
        for d in &candidates {
            let p1 = d.join("pricing_catalog_cache.json");
            if dyn_path.is_none() && p1.exists() {
                dyn_path = Some(p1);
            }
            let p2 = d.join("custom_pricing.json");
            if up_custom_path.is_none() && p2.exists() {
                up_custom_path = Some(p2);
            }
        }

        let mut up_sig = String::new();
        if let Some(ref p) = dyn_path {
            if let Some(s) = Self::mtime_sig(p) {
                up_sig.push_str(&format!("d:{}:{}|", p.display(), s));
            }
        }
        if let Some(ref p) = up_custom_path {
            if let Some(s) = Self::mtime_sig(p) {
                up_sig.push_str(&format!("u:{}:{}|", p.display(), s));
            }
        }

        if up_sig != self.loaded_upstream_sig {
            self.loaded_upstream_sig = up_sig;
            let mut merged: HashMap<String, Vec<PricingRule>> = HashMap::new();
            if let Some(ref p) = dyn_path {
                if let Some(val) = read_json_file(p) {
                    if let Some(models_obj) = val.get("models").and_then(|v| v.as_object()) {
                        for (k, v) in models_obj {
                            let sk = sanitize_dynamic_catalog_key(k);
                            if !sk.is_empty() {
                                let rules = normalize_pricing_rule_list(v);
                                if !rules.is_empty() {
                                    merged.insert(sk, rules);
                                }
                            }
                        }
                    }
                }
            }
            if let Some(ref p) = up_custom_path {
                if let Some(val) = read_json_file(p) {
                    let map_val = val
                        .get("models")
                        .and_then(|v| v.as_object())
                        .or_else(|| val.as_object());
                    if let Some(obj) = map_val {
                        for (k, v) in obj {
                            let sk = sanitize_dynamic_catalog_key(k);
                            if !sk.is_empty() {
                                let rules = normalize_pricing_rule_list(v);
                                if !rules.is_empty() {
                                    merged.insert(sk, rules);
                                }
                            }
                        }
                    }
                }
            }
            self.dynamic_models = merged;
            self.pricing_revision += 1;
        }

        let proj_sig = if self.custom_pricing_file.exists() {
            Self::mtime_sig(&self.custom_pricing_file).unwrap_or_else(|| "exists".into())
        } else {
            "missing".into()
        };

        if proj_sig != self.loaded_project_sig {
            self.loaded_project_sig = proj_sig;
            let mut next_custom: HashMap<String, Vec<PricingRule>> = HashMap::new();
            if self.custom_pricing_file.exists() {
                if let Some(val) = read_json_file(&self.custom_pricing_file) {
                    let map_val = val
                        .get("models")
                        .and_then(|v| v.as_object())
                        .or_else(|| val.as_object());
                    if let Some(obj) = map_val {
                        for (k, v) in obj {
                            let sk = sanitize_dynamic_catalog_key(k);
                            if !sk.is_empty() {
                                let rules = normalize_pricing_rule_list(v);
                                if !rules.is_empty() {
                                    next_custom.insert(sk, rules);
                                }
                            }
                        }
                    }
                }
            }
            self.custom_models = next_custom;
            self.pricing_revision += 1;
        }
    }

    pub fn save_custom_pricing(
        &mut self,
        model_key: &str,
        raw_rules: Vec<PricingRule>,
    ) -> Result<u64, String> {
        let clean_key = model_key.trim().to_lowercase();
        if clean_key.is_empty()
            || clean_key.len() > 120
            || clean_key.contains('\r')
            || clean_key.contains('\n')
        {
            return Err("无效的模型标识".into());
        }
        let mut normalized = Vec::new();
        for r in raw_rules {
            if !r.input_per_million.is_finite()
                || r.input_per_million < 0.0
                || !r.output_per_million.is_finite()
                || r.output_per_million < 0.0
                || !r.cache_read_per_million.is_finite()
                || r.cache_read_per_million < 0.0
            {
                continue;
            }
            normalized.push(PricingRule {
                input_per_million: round_n(r.input_per_million, 6),
                cache_read_per_million: round_n(r.cache_read_per_million, 6),
                output_per_million: round_n(r.output_per_million, 6),
                max_prompt_tokens: r.max_prompt_tokens.filter(|&v| v > 0),
                min_prompt_tokens: r.min_prompt_tokens.filter(|&v| v > 0),
                effective_from: r.effective_from.filter(|s| RE_DATE_YMD.is_match(s)),
                effective_to: r.effective_to.filter(|s| RE_DATE_YMD.is_match(s)),
            });
        }
        if normalized.is_empty() {
            return Err("单价必须为大于等于 0 的有效数字".into());
        }

        let mut next = self.custom_models.clone();
        next.insert(clean_key, normalized);
        self.write_custom_map(&next)?;
        self.custom_models = next;
        self.loaded_project_sig.clear();
        self.pricing_revision += 1;
        Ok(self.pricing_revision)
    }

    pub fn delete_custom_pricing(&mut self, model_key: &str) -> Result<u64, String> {
        let clean_key = model_key.trim().to_lowercase();
        if clean_key.is_empty() {
            return Err("模型标识为空".into());
        }
        let mut next = self.custom_models.clone();
        next.remove(&clean_key);
        self.write_custom_map(&next)?;
        self.custom_models = next;
        self.loaded_project_sig.clear();
        self.pricing_revision += 1;
        Ok(self.pricing_revision)
    }

    pub fn reset_all_custom_pricing(&mut self) -> Result<u64, String> {
        let next = HashMap::new();
        self.write_custom_map(&next)?;
        self.custom_models = next;
        self.loaded_project_sig.clear();
        self.pricing_revision += 1;
        Ok(self.pricing_revision)
    }

    fn write_custom_map(&self, map: &HashMap<String, Vec<PricingRule>>) -> Result<(), String> {
        if let Some(parent) = self.custom_pricing_file.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {}", e))?;
        }
        let payload = serde_json::json!({
            "version": "1.0.0",
            "updatedAt": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "models": map
        });
        let text = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("序列化价格配置失败: {}", e))?;
        let tmp_path = self.custom_pricing_file.with_extension("json.tmp");
        fs::write(&tmp_path, &text).map_err(|e| format!("写入临时价格文件失败: {}", e))?;
        fs::rename(&tmp_path, &self.custom_pricing_file)
            .or_else(|_| {
                let _ = fs::remove_file(&self.custom_pricing_file);
                fs::rename(&tmp_path, &self.custom_pricing_file)
            })
            .map_err(|e| format!("保存自定义价格失败: {}", e))?;
        Ok(())
    }

    pub fn get_effective_pricing_rules(&self, model_key: &str) -> Option<&[PricingRule]> {
        if model_key.is_empty() {
            return None;
        }
        if let Some(r) = self.custom_models.get(model_key) {
            return Some(r.as_slice());
        }
        if let Some(r) = BUILTIN_PRICING_TABLE.get(model_key) {
            return Some(r.as_slice());
        }
        if let Some(r) = self.dynamic_models.get(model_key) {
            return Some(r.as_slice());
        }
        None
    }

    fn lookup_dynamic_model_key(&self, raw: &str) -> Option<String> {
        if self.custom_models.is_empty() && self.dynamic_models.is_empty() {
            return None;
        }
        let base = sanitize_dynamic_catalog_key(raw);
        if base.is_empty() {
            return None;
        }
        let mut candidates = vec![base.clone()];
        let push_unique = |list: &mut Vec<String>, v: String| {
            if !v.is_empty() && !list.contains(&v) {
                list.push(v);
            }
        };
        if base.contains('.') {
            push_unique(&mut candidates, base.replace('.', "-"));
        }
        if RE_DOT_VER.is_match(&base) {
            let replaced = RE_DOT_VER.replace_all(&base, "$1.$2").to_string();
            push_unique(&mut candidates, replaced);
        }
        let snapshot = candidates.clone();
        for c in snapshot {
            push_unique(
                &mut candidates,
                RE_EFFORT_SUFFIX_DASH.replace(&c, "").to_string(),
            );
            push_unique(&mut candidates, RE_DATE8_SUFFIX.replace(&c, "").to_string());
            push_unique(
                &mut candidates,
                RE_LATEST_PREVIEW_SUFFIX.replace(&c, "").to_string(),
            );
        }
        for cand in &candidates {
            if self.custom_models.contains_key(cand) {
                return Some(cand.clone());
            }
        }
        for cand in &candidates {
            if self.dynamic_models.contains_key(cand) {
                return Some(cand.clone());
            }
        }
        None
    }

    pub fn normalize_model_id(&self, raw: &str) -> Option<String> {
        let s = raw.trim().to_lowercase();
        if s.is_empty() {
            return None;
        }
        if !self.custom_models.is_empty() {
            let cleaned = sanitize_dynamic_catalog_key(raw);
            if !cleaned.is_empty() && self.custom_models.contains_key(&cleaned) {
                return Some(cleaned);
            }
        }
        if s.contains("3.8-flash")
            || s.contains("3.8 flash")
            || s.contains("flash-n")
            || RE_M_38_FLASH.is_match(&s)
        {
            return Some("gemini-3.8-flash".into());
        }
        if s.contains("4-hydrogen")
            || s.contains("4 hydrogen")
            || s.contains("hydrogen")
            || s.contains("worker-agy")
            || RE_M_HYDROGEN.is_match(&s)
        {
            return Some("gemini-4-hydrogen".into());
        }
        if s.contains("4-neon")
            || s.contains("4 neon")
            || RE_WORD_NEON.is_match(&s)
            || RE_M_NEON.is_match(&s)
        {
            return Some("gemini-4-neon".into());
        }
        if s.contains("4-carbon")
            || s.contains("4 carbon")
            || s.contains("carbon")
            || RE_M_CARBON.is_match(&s)
        {
            return Some("gemini-4-carbon".into());
        }
        if s.contains("4-argon")
            || s.contains("4 argon")
            || s.contains("argon")
            || RE_ORCH_ARGON.is_match(&s)
            || RE_M_ARGON.is_match(&s)
        {
            return Some("gemini-4-argon".into());
        }
        if s.contains("3.1-pro") || s.contains("3.1 pro") {
            return Some("gemini-3.1-pro-preview".into());
        }
        if s.contains("3.5-flash-lite")
            || s.contains("3.5 flash-lite")
            || s.contains("flash-lite")
        {
            return Some("gemini-3.5-flash-lite".into());
        }
        if s.contains("2.5-pro") || s.contains("2.5 pro") {
            return Some("gemini-2.5-pro".into());
        }
        if matches_claude_55(&s, "opus") || RE_M_OPUS55.is_match(&s) {
            return Some("claude-opus-5-5".into());
        }
        if matches_claude_55(&s, "sonnet") || RE_M_SONNET55.is_match(&s) {
            return Some("claude-sonnet-5-5".into());
        }
        self.lookup_dynamic_model_key(raw)
    }

    pub fn lookup_model_display_label(&self, probe: &ModelProbe<'_>) -> String {
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        for cand in [probe.model_exact_id, Some(probe.model)]
            .into_iter()
            .flatten()
        {
            let trimmed = cand.trim();
            if trimmed.is_empty() {
                continue;
            }
            for k in build_lookup_keys_for_model(trimmed) {
                if seen.insert(k.clone()) {
                    keys.push(k);
                }
            }
        }
        for ck in keys {
            if let Some(&lbl) = MODEL_USAGE_ID_FALLBACK_LABELS.get(ck.as_str()) {
                return lbl.to_string();
            }
        }
        String::new()
    }

    pub fn resolve_model_usage_bucket(&self, probe: &ModelProbe<'_>) -> ModelUsageBucket {
        let raw_str = if !probe.model.trim().is_empty() {
            probe.model.trim()
        } else if let Some(lbl) = probe.model_label.filter(|s| !s.trim().is_empty()) {
            lbl.trim()
        } else if let Some(ex) = probe.model_exact_id.filter(|s| !s.trim().is_empty()) {
            ex.trim()
        } else {
            ""
        };

        if raw_str.is_empty() || is_unknown_sentinel(raw_str) {
            return ModelUsageBucket {
                model_key: UNATTRIBUTED_MODEL_KEY.into(),
                model_label: None,
                variant_key: UNATTRIBUTED_MODEL_KEY.into(),
                variant_label: None,
                is_attributed: false,
                raw_placeholder_id: None,
            };
        }

        let resolved_stable = probe
            .model_exact_id
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_lowercase())
            .or_else(|| Some(raw_str.to_lowercase()));

        let lookup_probe = ModelProbe {
            model: probe.model,
            model_exact_id: probe.model_exact_id.or(resolved_stable.as_deref()),
            model_label: probe.model_label,
            effort: probe.effort,
            event_type: probe.event_type,
        };
        let dynamic_or_fallback = self.lookup_model_display_label(&lookup_probe);

        let explicit_human = probe
            .model_label
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && !is_opaque_model_token(s) && !is_unknown_sentinel(s))
            .unwrap_or("");

        let effective_label = if !dynamic_or_fallback.is_empty() {
            dynamic_or_fallback
        } else if !explicit_human.is_empty() {
            explicit_human.to_string()
        } else if !is_opaque_model_token(raw_str) {
            raw_str.to_string()
        } else {
            String::new()
        };

        let probe_text = format!(
            "{} {} {}",
            effective_label,
            raw_str,
            resolved_stable.as_deref().unwrap_or("")
        )
        .trim()
        .to_string();
        let probe_lower = probe_text.to_lowercase();

        if probe_lower.contains("worker-agy")
            || RE_M669.is_match(&probe_lower)
            || (probe_lower.contains("hydrogen") && probe_lower.contains("orchestrator"))
        {
            return ModelUsageBucket {
                model_key: "gemini-4-hydrogen".into(),
                model_label: Some("Gemini 4 Hydrogen".into()),
                variant_key: "gemini-4-hydrogen:orchestrator".into(),
                variant_label: Some("Gemini 4 Hydrogen (Orchestrator)".into()),
                is_attributed: true,
                raw_placeholder_id: None,
            };
        }

        if probe_lower.contains("orchestrator") || RE_ORCH_M.is_match(&probe_lower) {
            let lbl_lower = effective_label.to_lowercase();
            let (tier, tier_label) = if lbl_lower.contains("carbon")
                || probe_lower.contains("carbon")
                || RE_ORCH_CARBON.is_match(&probe_lower)
            {
                (Some("carbon"), Some("Orchestrator (Carbon)"))
            } else if lbl_lower.contains("argon")
                || probe_lower.contains("argon")
                || RE_ORCH_ARGON_M.is_match(&probe_lower)
            {
                (Some("argon"), Some("Orchestrator (Argon)"))
            } else if lbl_lower.contains("neon")
                || probe_lower.contains("neon")
                || RE_ORCH_NEON_M.is_match(&probe_lower)
            {
                (Some("neon"), Some("Orchestrator (Neon)"))
            } else {
                (None, None)
            };
            return ModelUsageBucket {
                model_key: "orchestrator".into(),
                model_label: Some("Orchestrator".into()),
                variant_key: tier
                    .map(|t| format!("orchestrator:{}", t))
                    .unwrap_or_else(|| "orchestrator".into()),
                variant_label: Some(tier_label.unwrap_or("Orchestrator").into()),
                is_attributed: true,
                raw_placeholder_id: None,
            };
        }

        let mut model_key = if !effective_label.is_empty() {
            self.normalize_model_id(&effective_label)
        } else {
            None
        }
        .or_else(|| self.normalize_model_id(raw_str))
        .or_else(|| self.normalize_model_id(&probe_text));

        if model_key.is_none() && probe_lower.contains("gpt-oss") {
            model_key = Some("gpt-oss-120b".into());
        }

        let is_unmapped_placeholder = RE_PLACEHOLDER_PREFIX.is_match(raw_str)
            && effective_label.is_empty()
            && model_key.is_none();
        if is_unmapped_placeholder {
            return ModelUsageBucket {
                model_key: UNATTRIBUTED_MODEL_KEY.into(),
                model_label: None,
                variant_key: UNATTRIBUTED_MODEL_KEY.into(),
                variant_label: None,
                is_attributed: false,
                raw_placeholder_id: Some(raw_str.to_string()),
            };
        }

        let (prod_label, prod_effort) = group_model_product(
            resolved_stable
                .as_deref()
                .or(probe.model_exact_id)
                .unwrap_or(raw_str),
            &effective_label,
            probe.effort.unwrap_or(""),
        );

        let final_key = match model_key {
            Some(k) => k,
            None => {
                let src = if !prod_label.is_empty() && prod_label != "Unknown" {
                    prod_label.as_str()
                } else if !effective_label.is_empty() {
                    effective_label.as_str()
                } else {
                    raw_str
                };
                let low = src.to_lowercase();
                let stripped = low.strip_prefix("model_").unwrap_or(&low);
                let slug = RE_SLUG_CLEAN
                    .replace_all(stripped, "-")
                    .trim_matches('-')
                    .to_string();
                if slug.is_empty() {
                    UNATTRIBUTED_MODEL_KEY.to_string()
                } else {
                    slug
                }
            }
        };

        if final_key == UNATTRIBUTED_MODEL_KEY {
            return ModelUsageBucket {
                model_key: UNATTRIBUTED_MODEL_KEY.into(),
                model_label: None,
                variant_key: UNATTRIBUTED_MODEL_KEY.into(),
                variant_label: None,
                is_attributed: false,
                raw_placeholder_id: None,
            };
        }

        let model_label = MODEL_PRODUCT_DISPLAY_NAMES
            .get(final_key.as_str())
            .map(|s| (*s).to_string())
            .unwrap_or_else(|| {
                if !prod_label.is_empty() && prod_label != "Unknown" {
                    prod_label
                } else {
                    final_key.clone()
                }
            });

        let mut effort = prod_effort;
        if effort.is_none() {
            if let Some(caps) = RE_EFFORT_PROBE.captures(&probe_text) {
                if let Some(m) = caps.get(1) {
                    effort = Some(format_effort_label(m.as_str()));
                }
            }
        }

        let variant_key = match &effort {
            Some(eff) => format!("{}:{}", final_key, eff.to_lowercase().replace(' ', "")),
            None => final_key.clone(),
        };
        let variant_label = match &effort {
            Some(eff) => format!("{} ({})", model_label, eff),
            None => model_label.clone(),
        };

        ModelUsageBucket {
            model_key: final_key,
            model_label: Some(model_label),
            variant_key,
            variant_label: Some(variant_label),
            is_attributed: true,
            raw_placeholder_id: None,
        }
    }

    pub fn get_model_display_meta(&self, probe: &ModelProbe<'_>) -> ModelDisplayMeta {
        let is_checkpoint = probe
            .event_type
            .map(|s| s.eq_ignore_ascii_case("CHECKPOINT"))
            .unwrap_or(false);
        let bucket = self.resolve_model_usage_bucket(probe);
        if is_checkpoint && (!bucket.is_attributed || bucket.variant_key == UNATTRIBUTED_MODEL_KEY)
        {
            return ModelDisplayMeta {
                model_key: "__checkpoint__".into(),
                pricing_key: "__checkpoint__".into(),
                label: "上下文压缩 (Checkpoint)".into(),
                base_label: "上下文压缩".into(),
                effort: Some("System".into()),
                color: "#a1a1aa".into(),
                is_attributed: false,
                is_checkpoint: true,
            };
        }
        let key = bucket.variant_key;
        let label = bucket
            .variant_label
            .or(bucket.model_label)
            .or_else(|| {
                probe
                    .model_label
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
            })
            .or_else(|| {
                if !probe.model.is_empty() {
                    Some(probe.model.to_string())
                } else {
                    None
                }
            })
            .unwrap_or_else(|| "未识别模型".into());

        let base_key = if !bucket.model_key.is_empty() && bucket.model_key != UNATTRIBUTED_MODEL_KEY
        {
            bucket.model_key
        } else {
            self.normalize_model_id(probe.model_exact_id.unwrap_or(probe.model))
                .unwrap_or_else(|| key.clone())
        };

        let effort = parse_effort_from_model(probe.effort, &label, &key);
        let stripped_base = RE_LABEL_STRIP_EFFORT
            .replace(&label, "")
            .trim()
            .to_string();
        let base_label = if stripped_base.is_empty() {
            label.clone()
        } else {
            stripped_base
        };
        let color = pick_editorial_color(&key);

        ModelDisplayMeta {
            model_key: key,
            pricing_key: base_key,
            label,
            base_label,
            effort,
            color,
            is_attributed: bucket.is_attributed,
            is_checkpoint,
        }
    }

    pub fn calculate_request_api_cost(
        &self,
        model: &str,
        model_exact_id: Option<&str>,
        model_label: Option<&str>,
        pricing_fallback_key: &str,
        input_tokens: i64,
        cache_tokens: i64,
        output_tokens: i64,
        req_date: Option<&str>,
        created_at: Option<&str>,
    ) -> CostResult {
        // Mirror extractModelString(pricingProbe)
        let raw_model = if let Some(lbl) = model_label.map(|s| s.trim()).filter(|s| {
            !s.is_empty()
                && !s.to_lowercase().starts_with("model_placeholder_")
                && !s.to_lowercase().starts_with("placeholder-")
                && !s.to_lowercase().starts_with("placeholder_")
        }) {
            lbl
        } else if model.trim().eq_ignore_ascii_case("gemini-pro-orchestrator") {
            model_exact_id
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(model.trim())
        } else if let Some(ex) = model_exact_id.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            ex
        } else if !model.trim().is_empty() {
            model.trim()
        } else {
            pricing_fallback_key
        };

        let Some(model_key) = self.normalize_model_id(raw_model) else {
            return CostResult {
                cost_usd: 0.0,
                is_priced: false,
                model_key: None,
            };
        };
        let Some(tier_rules) = self.get_effective_pricing_rules(&model_key) else {
            return CostResult {
                cost_usd: 0.0,
                is_priced: false,
                model_key: None,
            };
        };
        if tier_rules.is_empty() {
            return CostResult {
                cost_usd: 0.0,
                is_priced: false,
                model_key: None,
            };
        }

        let total_prompt = input_tokens + cache_tokens;
        let date_str = resolve_pricing_date(req_date, created_at);

        let matched = tier_rules
            .iter()
            .find(|rule| {
                if let Some(ref to) = rule.effective_to {
                    if date_str.as_str() > to.as_str() {
                        return false;
                    }
                }
                if let Some(ref from) = rule.effective_from {
                    if date_str.as_str() < from.as_str() {
                        return false;
                    }
                }
                if let Some(max_p) = rule.max_prompt_tokens {
                    if total_prompt > max_p {
                        return false;
                    }
                }
                if let Some(min_p) = rule.min_prompt_tokens {
                    if total_prompt < min_p {
                        return false;
                    }
                }
                true
            })
            .unwrap_or(&tier_rules[0]);

        let cost_in = (input_tokens as f64 * matched.input_per_million) / 1_000_000.0;
        let cost_cache = (cache_tokens as f64 * matched.cache_read_per_million) / 1_000_000.0;
        let cost_out = (output_tokens as f64 * matched.output_per_million) / 1_000_000.0;
        let total_cost = round_n(cost_in + cost_cache + cost_out, 6);

        CostResult {
            cost_usd: total_cost,
            is_priced: true,
            model_key: Some(model_key),
        }
    }
}

fn resolve_pricing_date(req_date: Option<&str>, created_at: Option<&str>) -> String {
    let has_explicit = req_date
        .map(|d| RE_DATE_YMD_PREFIX.is_match(d))
        .unwrap_or(false);
    if let Some(ca) = created_at {
        if let Some(ms) = parse_rfc3339_ms(ca) {
            if let Some(d) = format_local_date_from_ms(ms) {
                return d;
            }
        }
    }
    if has_explicit {
        return req_date.unwrap()[..10].to_string();
    }
    if let Some(ca) = created_at {
        if ca.len() >= 10 {
            return ca[..10].to_string();
        }
    }
    "2026-11-08".to_string()
}

fn group_model_product(
    raw_id: &str,
    raw_label: &str,
    explicit_effort: &str,
) -> (String, Option<String>) {
    let mut effort = normalize_effort_value(explicit_effort);
    let mut product_label = raw_label.trim().to_string();

    if !product_label.is_empty() {
        let matched = if let Some(caps) = RE_EFFORT_PAREN.captures(&product_label) {
            Some((
                caps.get(1).unwrap().as_str().trim().to_string(),
                normalize_effort_value(caps.get(2).unwrap().as_str()),
            ))
        } else if let Some(caps) = RE_EFFORT_SUFFIX.captures(&product_label) {
            Some((
                caps.get(1).unwrap().as_str().trim().to_string(),
                normalize_effort_value(caps.get(2).unwrap().as_str()),
            ))
        } else {
            None
        };
        if let Some((p1, eff)) = matched {
            product_label = p1;
            if effort.is_none() {
                effort = eff;
            }
        }
    }

    if product_label.is_empty() && !raw_id.trim().is_empty() {
        let rid = raw_id.trim();
        if let Some(caps) = RE_ID_EFFORT.captures(rid) {
            product_label = caps.get(1).unwrap().as_str().trim().to_string();
            if effort.is_none() {
                effort = normalize_effort_value(caps.get(2).unwrap().as_str());
            }
        } else {
            product_label = rid.to_string();
        }
    }

    if product_label.is_empty() {
        product_label = "Unknown".to_string();
    }
    (product_label, effort)
}

pub fn parse_effort_from_model(
    raw_effort: Option<&str>,
    label: &str,
    model_key: &str,
) -> Option<String> {
    if let Some(re) = raw_effort.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return match re.to_lowercase().as_str() {
            "xhigh" | "extrahigh" => Some("XHigh".into()),
            "high" => Some("High".into()),
            "medium" | "med" => Some("Medium".into()),
            "low" => Some("Low".into()),
            "minimal" => Some("Minimal".into()),
            _ => Some(re.to_string()),
        };
    }
    if let Some((_, part)) = model_key.split_once(':') {
        match part.to_lowercase().as_str() {
            "xhigh" | "extrahigh" => return Some("XHigh".into()),
            "high" => return Some("High".into()),
            "medium" => return Some("Medium".into()),
            "low" => return Some("Low".into()),
            "minimal" => return Some("Minimal".into()),
            _ => {}
        }
    }
    if let Some(caps) = RE_LABEL_EFFORT_PAREN.captures(label) {
        let v = caps.get(1).unwrap().as_str().to_lowercase();
        if v == "xhigh" {
            return Some("XHigh".into());
        }
        let mut chars = v.chars();
        if let Some(first) = chars.next() {
            return Some(format!("{}{}", first.to_uppercase(), chars.as_str()));
        }
    }
    None
}

pub fn resolve_request_row_speed(
    output_tokens: i64,
    ttft_sec: Option<f64>,
    streaming_sec: Option<f64>,
    duration_sec: Option<f64>,
    tps: Option<f64>,
    streaming_tps: Option<f64>,
    status: &str,
) -> RowSpeedResult {
    let outp = output_tokens.max(0) as f64;
    let is_streaming = status.eq_ignore_ascii_case("streaming");
    let s_sec = streaming_sec.filter(|v| v.is_finite());
    let dur = duration_sec.filter(|v| v.is_finite() && *v > 0.0);
    let ttft = ttft_sec.filter(|v| v.is_finite() && *v >= 0.0);
    let s_tps = streaming_tps.filter(|v| v.is_finite() && *v > 0.0);
    let tps_raw = tps.filter(|v| v.is_finite() && *v > 0.0);

    if outp <= 0.0 {
        return RowSpeedResult {
            speed: None,
            source: if is_streaming { "waiting" } else { "unavailable" },
            is_short_stream: false,
        };
    }

    if let Some(st) = s_tps {
        if !matches!(s_sec, Some(s) if s <= 0.0) {
            let calc = match s_sec {
                Some(s) if s > 0.0 => outp / s,
                _ => st,
            };
            return RowSpeedResult {
                speed: Some(round_n(calc, 1)),
                source: "streaming",
                is_short_stream: matches!(s_sec, Some(s) if s < 0.2),
            };
        }
    }

    if let Some(s) = s_sec {
        if s > 0.0 {
            return RowSpeedResult {
                speed: Some(round_n(outp / s, 1)),
                source: "streaming",
                is_short_stream: s < 0.2,
            };
        }
    }

    if matches!(s_sec, Some(s) if s <= 0.0)
        || (s_sec.is_none()
            && matches!((ttft, dur), (Some(t), Some(d)) if d <= t))
    {
        return RowSpeedResult {
            speed: None,
            source: "unavailable",
            is_short_stream: false,
        };
    }

    let Some(d) = dur else {
        return RowSpeedResult {
            speed: None,
            source: "unavailable",
            is_short_stream: false,
        };
    };

    if !is_streaming && s_sec.is_none() && tps_raw.is_some() && outp >= 20.0 {
        let calc = outp / d;
        return RowSpeedResult {
            speed: Some(round_n(calc, 1)),
            source: "overall",
            is_short_stream: false,
        };
    }

    RowSpeedResult {
        speed: None,
        source: "unavailable",
        is_short_stream: false,
    }
}

pub fn is_valid_speed_sample(
    status: &str,
    is_estimated: bool,
    is_synthetic: bool,
    output_tokens: i64,
    duration_sec: Option<f64>,
) -> bool {
    if status != "final" || is_estimated || is_synthetic {
        return false;
    }
    if output_tokens <= 0 {
        return false;
    }
    matches!(duration_sec, Some(d) if d.is_finite() && d > 0.0)
}

pub fn compute_median(values: &[f64]) -> Option<f64> {
    let mut clean: Vec<f64> = values.iter().copied().filter(|v| v.is_finite()).collect();
    if clean.is_empty() {
        return None;
    }
    clean.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mid = clean.len() / 2;
    if clean.len() % 2 == 1 {
        Some(clean[mid])
    } else {
        Some((clean[mid - 1] + clean[mid]) / 2.0)
    }
}

pub fn extract_call_id(row: &Value, cascade_id: Option<&str>, fallback_step: Option<i64>) -> String {
    let u = row
        .get("chatModel")
        .and_then(|c| c.get("usage"))
        .or_else(|| row.get("usage"));

    let pick_str = |obj: Option<&Value>, key: &str| -> Option<String> {
        obj.and_then(|o| o.get(key))
            .and_then(|v| match v {
                Value::String(s) if !s.is_empty() => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
    };

    for candidate in [
        pick_str(u, "responseId"),
        pick_str(u, "response_id"),
        pick_str(Some(row), "response_id"),
        pick_str(Some(row), "responseId"),
        pick_str(u, "messageId"),
        pick_str(u, "message_id"),
        pick_str(Some(row), "message_id"),
        pick_str(Some(row), "messageId"),
        pick_str(Some(row), "callId"),
        pick_str(Some(row), "call_id"),
    ] {
        if let Some(s) = candidate {
            return s;
        }
    }

    let step_idx = row
        .get("stepIndices")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_i64())
        .or_else(|| row.get("stepIndex").and_then(|v| v.as_i64()))
        .or_else(|| row.get("step_index").and_then(|v| v.as_i64()))
        .or(fallback_step);

    if let (Some(cid), Some(si)) = (cascade_id.filter(|s| !s.is_empty()), step_idx) {
        return format!("{}#{}", cid, si);
    }
    String::new()
}

pub fn read_json_file(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return None;
    }
    serde_json::from_str(trimmed).ok()
}

pub fn normalize_pricing_rule_list(val: &Value) -> Vec<PricingRule> {
    let list: Vec<&Value> = match val {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(_) => vec![val],
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in list {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let inp = obj
            .get("inputPerMillion")
            .or_else(|| obj.get("input"))
            .and_then(value_to_f64)
            .filter(|&v| v >= 0.0);
        let outp = obj
            .get("outputPerMillion")
            .or_else(|| obj.get("output"))
            .and_then(value_to_f64)
            .filter(|&v| v >= 0.0);
        let (Some(i), Some(o)) = (inp, outp) else {
            continue;
        };
        let cache = obj
            .get("cacheReadPerMillion")
            .or_else(|| obj.get("cacheRead"))
            .or_else(|| obj.get("cache_read"))
            .and_then(value_to_f64)
            .filter(|&v| v >= 0.0)
            .unwrap_or(0.0);
        let min_p = obj
            .get("minPromptTokens")
            .and_then(value_to_i64)
            .filter(|&v| v > 0);
        let max_p = obj
            .get("maxPromptTokens")
            .and_then(value_to_i64)
            .filter(|&v| v > 0);
        let eff_from = obj
            .get("effectiveFrom")
            .and_then(|v| v.as_str())
            .filter(|s| RE_DATE_YMD.is_match(s))
            .map(|s| s.to_string());
        let eff_to = obj
            .get("effectiveTo")
            .and_then(|v| v.as_str())
            .filter(|s| RE_DATE_YMD.is_match(s))
            .map(|s| s.to_string());

        out.push(PricingRule {
            input_per_million: round_n(i, 6),
            cache_read_per_million: round_n(cache, 6),
            output_per_million: round_n(o, 6),
            max_prompt_tokens: max_p,
            min_prompt_tokens: min_p,
            effective_from: eff_from,
            effective_to: eff_to,
        });
    }
    out
}

pub fn value_to_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

pub fn value_to_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|x| x.is_finite()).map(|x| x as i64)),
        Value::String(s) => s
            .trim()
            .parse::<i64>()
            .ok()
            .or_else(|| s.trim().parse::<f64>().ok().map(|x| x as i64)),
        _ => None,
    }
}
