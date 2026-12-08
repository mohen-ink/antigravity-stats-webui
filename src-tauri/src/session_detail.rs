use crate::collector::{
    compute_call_record_metrics, parse_event_dur_sec, RawCallInput, SessionHint,
};
use crate::models::{
    CallRecord, ContextChangeEvent, ContextCurvePoint, SessionDetailResponse,
    SessionModelBreakdownItem, SessionSummary, SessionTurnItem,
};
use crate::pricing::{
    extract_call_id, format_local_date_from_ms, is_opaque_model_token, is_unknown_sentinel,
    ms_to_iso_utc, parse_rfc3339_ms, round_n, value_to_i64, ModelProbe, PricingStore,
};
use crate::protobuf::{ConversationDbCache, ConversationDbMeta};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

static RE_ESCAPED_SYS_TAG: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)&lt;\s*(/?)\s*(USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|SYSTEM_INSTRUCTION)\b[^&]*&gt;")
        .unwrap()
});
static RE_STRIP_SYS_TAGS: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)<\s*/?\s*(USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE|SYSTEM_INSTRUCTION)\b[^>]*>")
        .unwrap()
});
static RE_WHITESPACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static RE_CONVERSATION_UUID: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?i)"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})""#)
        .unwrap()
});
static RE_FALLBACK_STEP_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"#\d+(?:@\d+)?$").unwrap());
static RE_MULTI_OCC_ID: Lazy<Regex> = Lazy::new(|| Regex::new(r"#\d+@\d+$").unwrap());
static RE_STATUS_RUNNING: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|_)(?:RUNNING|PENDING|GENERATING|IN_PROGRESS|STREAMING|QUEUED)$").unwrap()
});
static RE_STATUS_FAILED: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:^|_)(?:ERROR|FAILED|CANCELED|CANCELLED|ABORTED)$").unwrap()
});
static RE_WIN_USER_PATH: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)[A-Za-z]:\\Users\\[^\\\s"'<>]+\\"#).unwrap());
static RE_UNIX_USER_PATH: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)/(?:Users|home)/[^/\s"'<>]+/"#).unwrap());

fn strip_xml_block(input: &str, tag_name: &str) -> String {
    let open_re = Regex::new(&format!(r"(?i)<\s*{}\b[^>]*>", tag_name)).unwrap();
    let close_re = Regex::new(&format!(r"(?i)<\s*/\s*{}\s*>", tag_name)).unwrap();
    let mut s = input.to_string();
    for _ in 0..16 {
        let Some(om) = open_re.find(&s) else {
            break;
        };
        let rest = &s[om.end()..];
        if let Some(cm) = close_re.find(rest) {
            let mut next = String::with_capacity(s.len());
            next.push_str(&s[..om.start()]);
            next.push(' ');
            next.push_str(&rest[cm.end()..]);
            s = next;
        } else {
            // Truncated unclosed tag -> strip to end
            let mut next = String::with_capacity(om.start() + 1);
            next.push_str(&s[..om.start()]);
            next.push(' ');
            s = next;
            break;
        }
    }
    s
}

pub fn sanitize_turn_preview_text(raw_text: &str, max_len: usize) -> String {
    if raw_text.is_empty() {
        return String::new();
    }
    let mut text = RE_ESCAPED_SYS_TAG.replace_all(raw_text, "<$1$2>").to_string();
    for tag in [
        "ADDITIONAL_METADATA",
        "USER_SETTINGS_CHANGE",
        "EPHEMERAL_MESSAGE",
        "SYSTEM_INSTRUCTION",
    ] {
        text = strip_xml_block(&text, tag);
    }
    text = RE_STRIP_SYS_TAGS.replace_all(&text, " ").to_string();
    text = RE_WHITESPACE.replace_all(&text, " ").trim().to_string();
    let limit = if max_len > 0 { max_len } else { 120 };
    text.chars().take(limit).collect()
}

fn sanitize_composition_preview(raw: &str, max_len: usize) -> String {
    let mut clean = RE_WHITESPACE.replace_all(raw, " ").trim().to_string();
    if clean.is_empty() {
        return String::new();
    }
    clean = RE_WIN_USER_PATH.replace_all(&clean, "~\\").to_string();
    clean = RE_UNIX_USER_PATH.replace_all(&clean, "~/").to_string();
    let chars: Vec<char> = clean.chars().collect();
    if max_len > 8 && chars.len() > max_len {
        let mut s: String = chars[..max_len - 1].iter().collect();
        s.push('…');
        s
    } else {
        clean
    }
}

fn measure_midpoint_tokens(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    let mut chars: i64 = 0;
    let mut bytes: i64 = 0;
    let mut cjk: i64 = 0;
    for ch in text.chars() {
        let code = ch as u32;
        chars += 1;
        bytes += ch.len_utf8() as i64;
        if (0x2e80..=0x9fff).contains(&code) || (0xf900..=0xfaff).contains(&code) {
            cjk += 1;
        }
    }
    if chars == 0 {
        return 0;
    }
    let middle = ((chars - cjk) as f64) / 4.0 + (cjk as f64) * 1.2;
    let low = (middle * 0.7).ceil();
    let high = (middle * 1.6).max((bytes as f64) / 2.0).ceil();
    let mid = ((low + high) / 2.0).round() as i64;
    mid.max(1)
}

#[derive(Debug, Clone)]
pub struct TurnMarker {
    pub step_index: Option<i64>,
    pub timestamp: Option<i64>,
    pub created_at: Option<String>,
    pub preview: String,
}

#[derive(Debug, Clone)]
pub struct SubagentLink {
    pub child_cid: String,
    pub parent_step_index: Option<i64>,
    pub subagent_role: String,
    pub subagent_type: String,
}

#[derive(Debug, Clone)]
pub struct RawStepEvent {
    pub step_index: Option<i64>,
    pub timestamp: Option<i64>,
    pub status: Option<String>,
    pub user_text: Option<String>,
    pub user_media: Vec<Value>,
    pub checkpoint: Option<Value>,
    pub prune: Option<Value>,
    pub inject_source: Option<Value>,
    pub mode_change: Option<Value>,
    pub model_change: Option<Value>,
}

struct ParsedSessionTranscript {
    turns: Vec<TurnMarker>,
    calls: Vec<RawCallInput>,
    subagent_links: Vec<SubagentLink>,
    raw_steps: Vec<RawStepEvent>,
    db_meta: Option<ConversationDbMeta>,
}

fn is_step_fallback_call_id(call_id: &str, cascade_id: &str) -> bool {
    !call_id.is_empty() && !cascade_id.is_empty() && call_id.starts_with(&format!("{}#", cascade_id))
}

fn parse_single_session_transcript(
    transcript_path: &Path,
    cascade_id: &str,
    conv_dir: Option<&Path>,
    source_name: &str,
    pricing: &PricingStore,
    db_cache: &mut ConversationDbCache,
) -> ParsedSessionTranscript {
    let mut out = ParsedSessionTranscript {
        turns: Vec::new(),
        calls: Vec::new(),
        subagent_links: Vec::new(),
        raw_steps: Vec::new(),
        db_meta: None,
    };

    let Ok(content) = fs::read_to_string(transcript_path) else {
        return out;
    };

    let db_meta = conv_dir.map(|d| db_cache.load(&d.join(format!("{}.db", cascade_id)), cascade_id));

    struct ParsedEv {
        event: Value,
        line_idx: i64,
        skip: bool,
    }

    struct LastStepUsage {
        parsed_idx: usize,
        explicit_id: String,
        created_at: Option<String>,
        ts_ms: Option<i64>,
        norm_model: String,
        inp: i64,
        cap: i64,
        outp: i64,
        status: &'static str,
    }

    let mut parsed_events: Vec<ParsedEv> = Vec::new();
    let mut step_usage_counts: HashMap<i64, usize> = HashMap::new();
    let mut last_step_usage: HashMap<i64, LastStepUsage> = HashMap::new();

    for (i, raw_line) in content.lines().enumerate() {
        let line = raw_line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !event.is_object() {
            continue;
        }
        let parsed_idx = parsed_events.len();

        let si = event
            .get("step_index")
            .or_else(|| event.get("stepIndex"))
            .and_then(value_to_i64)
            .filter(|&v| v >= 0);

        let ev_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ev_role = event.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let is_user = ev_type == "USER_INPUT" || ev_type == "user" || ev_role == "user";

        if let Some(step_i) = si {
            if !is_user {
                let ev_u = event.get("chatModel").and_then(|c| c.get("usage"));
                let ev_inp = event
                    .get("input_tokens")
                    .and_then(value_to_i64)
                    .or_else(|| ev_u.and_then(|u| u.get("inputTokens")).and_then(value_to_i64));
                let ev_out = event
                    .get("output_tokens")
                    .and_then(value_to_i64)
                    .or_else(|| ev_u.and_then(|u| u.get("outputTokens")).and_then(value_to_i64));
                let ev_cap = event
                    .get("cache_read_tokens")
                    .and_then(value_to_i64)
                    .or_else(|| {
                        ev_u.and_then(|u| u.get("cacheReadTokens"))
                            .and_then(value_to_i64)
                    })
                    .or_else(|| {
                        ev_u.and_then(|u| u.get("cacheTokens"))
                            .and_then(value_to_i64)
                    });

                if ev_inp.is_some() || ev_cap.is_some() || ev_out.is_some() {
                    let ev_raw_id = extract_call_id(&event, Some(cascade_id), Some(step_i));
                    let explicit_id = if is_step_fallback_call_id(&ev_raw_id, cascade_id) {
                        String::new()
                    } else {
                        ev_raw_id
                    };
                    let ev_created = event
                        .get("created_at")
                        .or_else(|| event.get("createdAt"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let ev_ts = ev_created.as_deref().and_then(parse_rfc3339_ms);
                    let ev_model_raw = event
                        .get("chatModel")
                        .and_then(|c| {
                            c.get("model")
                                .or_else(|| c.get("responseModel"))
                                .and_then(|v| v.as_str())
                        })
                        .or_else(|| event.get("model").and_then(|v| v.as_str()))
                        .or_else(|| event.get("modelId").and_then(|v| v.as_str()))
                        .unwrap_or("");
                    let ev_norm_model = pricing
                        .normalize_model_id(ev_model_raw)
                        .unwrap_or_else(|| ev_model_raw.trim().to_lowercase());
                    let ev_status = if event.get("status").and_then(|v| v.as_str()) == Some("RUNNING")
                    {
                        "streaming"
                    } else {
                        "final"
                    };

                    let inp_v = ev_inp.unwrap_or(0);
                    let cap_v = ev_cap.unwrap_or(0);
                    let out_v = ev_out.unwrap_or(0);

                    let mut same = false;
                    let mut prev_idx_to_skip: Option<usize> = None;
                    if let Some(prev) = last_step_usage.get(&step_i) {
                        if !explicit_id.is_empty()
                            && !prev.explicit_id.is_empty()
                            && explicit_id == prev.explicit_id
                        {
                            same = true;
                        } else if explicit_id.is_empty() && prev.explicit_id.is_empty() {
                            let exact = prev.norm_model == ev_norm_model
                                && prev.inp == inp_v
                                && prev.cap == cap_v
                                && prev.outp == out_v
                                && prev.created_at == ev_created;
                            let compat = prev.norm_model.is_empty()
                                || ev_norm_model.is_empty()
                                || prev.norm_model == ev_norm_model;
                            let close = match (ev_ts, prev.ts_ms) {
                                (Some(a), Some(b)) => (a - b).abs() <= 120_000,
                                _ => prev.created_at == ev_created,
                            };
                            if exact
                                || (compat
                                    && close
                                    && (prev.status == "streaming"
                                        || (ev_status == "final"
                                            && prev.inp == inp_v
                                            && prev.cap == cap_v
                                            && out_v >= prev.outp
                                            && prev.created_at == ev_created)))
                            {
                                same = true;
                            }
                        }
                        if same {
                            prev_idx_to_skip = Some(prev.parsed_idx);
                        }
                    }

                    if let Some(pidx) = prev_idx_to_skip {
                        if let Some(pe) = parsed_events.get_mut(pidx) {
                            pe.skip = true;
                        }
                    } else {
                        *step_usage_counts.entry(step_i).or_insert(0) += 1;
                    }

                    last_step_usage.insert(
                        step_i,
                        LastStepUsage {
                            parsed_idx,
                            explicit_id,
                            created_at: ev_created,
                            ts_ms: ev_ts,
                            norm_model: ev_norm_model,
                            inp: inp_v,
                            cap: cap_v,
                            outp: out_v,
                            status: ev_status,
                        },
                    );
                }
            }
        }

        parsed_events.push(ParsedEv {
            event,
            line_idx: i as i64,
            skip: false,
        });
    }

    let mut explicit_user_turns: Vec<TurnMarker> = Vec::new();
    let mut fallback_user_turns: Vec<TurnMarker> = Vec::new();
    let mut pending_invokes: Vec<(Option<i64>, String, String)> = Vec::new();
    let mut step_usage_seen: HashMap<i64, usize> = HashMap::new();

    for pe in &parsed_events {
        let event = &pe.event;
        let step_index = event
            .get("step_index")
            .or_else(|| event.get("stepIndex"))
            .and_then(value_to_i64)
            .filter(|&v| v >= 0);
        let created_at = event
            .get("created_at")
            .or_else(|| event.get("createdAt"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let valid_ts = created_at.as_deref().and_then(parse_rfc3339_ms);

        let ev_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let ev_role = event.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if ev_type == "USER_INPUT" || ev_type == "user" || ev_role == "user" {
            let text_body = event
                .get("content")
                .and_then(|v| v.as_str())
                .or_else(|| event.get("text").and_then(|v| v.as_str()))
                .or_else(|| event.get("userInput").and_then(|v| v.as_str()))
                .unwrap_or("");
            let preview = sanitize_turn_preview_text(text_body, 140);
            if out.raw_steps.len() < 1500 {
                let media = event
                    .get("media")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                out.raw_steps.push(RawStepEvent {
                    step_index,
                    timestamp: valid_ts,
                    status: None,
                    user_text: Some(text_body.to_string()),
                    user_media: media,
                    checkpoint: None,
                    prune: None,
                    inject_source: None,
                    mode_change: None,
                    model_change: None,
                });
            }
            let turn = TurnMarker {
                step_index,
                timestamp: valid_ts,
                created_at,
                preview,
            };
            if event.get("source").and_then(|v| v.as_str()) == Some("SYSTEM_SDK") {
                fallback_user_turns.push(turn);
            } else {
                explicit_user_turns.push(turn);
            }
            continue;
        }

        let has_ctx_meta = event.get("checkpoint").is_some()
            || event.get("prune").is_some()
            || event.get("contextPrune").is_some()
            || event.get("systemMessage").is_some()
            || event.get("injectSteps").is_some()
            || event.get("injectedSteps").is_some()
            || event.get("modeChange").is_some()
            || event.get("modelChange").is_some();

        if has_ctx_meta && out.raw_steps.len() < 1500 {
            out.raw_steps.push(RawStepEvent {
                step_index,
                timestamp: valid_ts,
                status: event
                    .get("status")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                user_text: None,
                user_media: Vec::new(),
                checkpoint: event.get("checkpoint").cloned(),
                prune: event
                    .get("prune")
                    .or_else(|| event.get("contextPrune"))
                    .cloned(),
                inject_source: event
                    .get("systemMessage")
                    .or_else(|| event.get("injectSteps"))
                    .or_else(|| event.get("injectedSteps"))
                    .cloned(),
                mode_change: event.get("modeChange").cloned(),
                model_change: event.get("modelChange").cloned(),
            });
        }

        if let Some(tool_calls) = event.get("tool_calls").and_then(|v| v.as_array()) {
            for tc in tool_calls {
                if tc.get("name").and_then(|v| v.as_str()) == Some("invoke_subagent") {
                    let clean_arg = |key: &str| -> String {
                        tc.get("args")
                            .and_then(|a| a.get(key))
                            .and_then(|v| v.as_str())
                            .map(|s| s.trim_matches('"').trim().to_string())
                            .unwrap_or_default()
                    };
                    pending_invokes.push((step_index, clean_arg("Role"), clean_arg("TypeName")));
                }
            }
        }

        if let Some(content_str) = event.get("content").and_then(|v| v.as_str()) {
            if content_str.contains("conversationId") {
                for caps in RE_CONVERSATION_UUID.captures_iter(content_str) {
                    if let Some(m) = caps.get(1) {
                        let child_cid = m.as_str();
                        if child_cid.eq_ignore_ascii_case(cascade_id) {
                            continue;
                        }
                        if out
                            .subagent_links
                            .iter()
                            .any(|l| l.child_cid.eq_ignore_ascii_case(child_cid))
                        {
                            continue;
                        }
                        let matched_inv = pending_invokes.iter().rev().find(|(inv_step, _, _)| {
                            match (step_index, inv_step) {
                                (Some(a), Some(b)) => (a - b).abs() <= 15,
                                _ => true,
                            }
                        });
                        out.subagent_links.push(SubagentLink {
                            child_cid: child_cid.to_string(),
                            parent_step_index: matched_inv.and_then(|x| x.0).or(step_index),
                            subagent_role: matched_inv.map(|x| x.1.clone()).unwrap_or_default(),
                            subagent_type: matched_inv.map(|x| x.2.clone()).unwrap_or_default(),
                        });
                    }
                }
            }
        }

        let u = event.get("chatModel").and_then(|c| c.get("usage"));
        let inp = event
            .get("input_tokens")
            .and_then(value_to_i64)
            .or_else(|| u.and_then(|u| u.get("inputTokens")).and_then(value_to_i64));
        let outp = event
            .get("output_tokens")
            .and_then(value_to_i64)
            .or_else(|| u.and_then(|u| u.get("outputTokens")).and_then(value_to_i64));
        let cap = event
            .get("cache_read_tokens")
            .and_then(value_to_i64)
            .or_else(|| {
                u.and_then(|u| u.get("cacheReadTokens"))
                    .and_then(value_to_i64)
            })
            .or_else(|| u.and_then(|u| u.get("cacheTokens")).and_then(value_to_i64));
        let thinking = event
            .get("thinking_output_tokens")
            .and_then(value_to_i64)
            .or_else(|| {
                u.and_then(|u| u.get("thinkingOutputTokens"))
                    .and_then(value_to_i64)
            })
            .unwrap_or(0);
        let has_usage_nums = inp.is_some() || cap.is_some() || outp.is_some();
        let has_err = event.get("error").is_some_and(|v| !v.is_null());
        if (!has_usage_nums && !has_err) || pe.skip {
            continue;
        }

        let db_step = db_meta
            .as_ref()
            .and_then(|dm| step_index.and_then(|si| dm.step_meta_map.get(&si)));

        let model = event
            .get("chatModel")
            .and_then(|c| {
                c.get("model")
                    .or_else(|| c.get("responseModel"))
                    .and_then(|v| v.as_str())
            })
            .or_else(|| event.get("model").and_then(|v| v.as_str()))
            .or_else(|| event.get("modelId").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .or_else(|| db_step.map(|ds| ds.model.as_str()).filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_string();

        let model_exact_id = event
            .get("chatModel")
            .and_then(|c| c.get("modelId").and_then(|v| v.as_str()))
            .or_else(|| event.get("modelId").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                db_step
                    .map(|ds| ds.model_exact_id.as_str())
                    .filter(|s| !s.is_empty())
            })
            .map(|s| s.to_string());

        let model_label = event
            .get("chatModel")
            .and_then(|c| c.get("modelDisplayName").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                db_step
                    .map(|ds| ds.model_label.as_str())
                    .filter(|s| !s.is_empty())
            })
            .map(|s| s.to_string());

        let step_total_occ = match (step_index, has_usage_nums) {
            (Some(si), true) => *step_usage_counts.get(&si).unwrap_or(&1),
            _ => 1,
        };
        let occ = if let (Some(si), true) = (step_index, has_usage_nums) {
            let e = step_usage_seen.entry(si).or_insert(0);
            *e += 1;
            *e
        } else {
            1
        };

        let call_id = if step_total_occ > 1 && step_index.is_some() {
            format!("{}#{}@{}", cascade_id, step_index.unwrap(), occ)
        } else if let Some(rid) = db_step
            .map(|ds| ds.response_id.as_str())
            .filter(|s| !s.is_empty())
        {
            rid.to_string()
        } else {
            extract_call_id(event, Some(cascade_id), step_index.or(Some(pe.line_idx)))
        };
        if call_id.is_empty() {
            continue;
        }

        let allow_db_speed = step_total_occ == 1 || occ == step_total_occ;
        let ttft_sec = if allow_db_speed {
            db_step.and_then(|ds| ds.ttft_sec).or_else(|| {
                parse_event_dur_sec(
                    event
                        .get("chatModel")
                        .and_then(|c| c.get("timeToFirstToken"))
                        .or_else(|| event.get("ttftSec")),
                )
            })
        } else {
            None
        };
        let streaming_sec = if allow_db_speed {
            db_step.and_then(|ds| ds.streaming_sec).or_else(|| {
                parse_event_dur_sec(
                    event
                        .get("chatModel")
                        .and_then(|c| c.get("streamingDuration"))
                        .or_else(|| event.get("streamingSec")),
                )
            })
        } else {
            None
        };

        let inp_v = inp.unwrap_or(0);
        let cap_v = cap.unwrap_or(0);
        let out_v = outp.unwrap_or(0);

        out.calls.push(RawCallInput {
            call_id,
            response_id: db_step
                .map(|ds| ds.response_id.clone())
                .filter(|s| !s.is_empty()),
            cascade_id: Some(cascade_id.to_string()),
            step_index,
            event_type: event
                .get("type")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            source: source_name.to_string(),
            agent_role: None,
            parent_cascade_id: None,
            parent_step_index: None,
            subagent_type: None,
            subagent_role: None,
            model,
            model_exact_id,
            model_label,
            effort: None,
            input_tokens: inp_v,
            cache_read_tokens: cap_v,
            output_tokens: out_v,
            thinking_tokens: thinking,
            total_tokens: if has_usage_nums {
                inp_v + cap_v + out_v
            } else {
                0
            },
            ttft_sec,
            streaming_sec,
            duration_sec: None,
            tps: None,
            streaming_tps: None,
            status: if event.get("status").and_then(|v| v.as_str()) == Some("RUNNING") {
                "streaming".into()
            } else {
                "final".into()
            },
            error: event.get("error").and_then(|v| {
                if v.is_null() {
                    None
                } else if let Some(s) = v.as_str() {
                    Some(s.to_string())
                } else {
                    Some(v.to_string())
                }
            }),
            date: valid_ts.and_then(format_local_date_from_ms),
            created_at,
            timestamp: valid_ts.unwrap_or(0),
            is_estimated: false,
            is_synthetic: false,
            date_is_provisional: false,
            has_input_cache_fields: inp.is_some() || cap.is_some(),
        });
    }

    out.turns = if !explicit_user_turns.is_empty() {
        explicit_user_turns
    } else {
        fallback_user_turns
    };
    out.db_meta = db_meta;
    out
}

fn is_fallback_or_transcript_id(id: &str) -> bool {
    let s = id.trim();
    s.is_empty() || s.starts_with("bot-") || RE_FALLBACK_STEP_ID.is_match(s)
}

fn is_multi_occ_id(id: &str) -> bool {
    RE_MULTI_OCC_ID.is_match(id.trim())
}

fn get_model_spec_rank(c: &CallRecord) -> i32 {
    let m = c.model.trim();
    let lbl = c.model_label.trim();
    let ex = c.model_exact_id.as_deref().unwrap_or("").trim();
    if (m.is_empty() || is_unknown_sentinel(m)) && lbl.is_empty() && ex.is_empty() {
        return 0;
    }
    let mut rank = 1;
    if !lbl.is_empty() && !is_opaque_model_token(lbl) && !is_unknown_sentinel(lbl) {
        rank += 4;
    }
    if !m.is_empty()
        && !m.to_lowercase().starts_with("model_")
        && !m.eq_ignore_ascii_case("gemini-pro-orchestrator")
        && !is_unknown_sentinel(m)
    {
        rank += 2;
    }
    if !ex.is_empty()
        && !ex.eq_ignore_ascii_case("gemini-pro-orchestrator")
        && !ex.to_lowercase().starts_with("model_placeholder_")
    {
        rank += 1;
    }
    if c.effort.is_some() {
        rank += 1;
    }
    rank
}

fn has_same_token_triplet(a: &CallRecord, b: &CallRecord) -> bool {
    let a_has = a.total_tokens > 0
        || a.input_tokens > 0
        || a.cache_read_tokens > 0
        || a.output_tokens > 0;
    let b_has = b.total_tokens > 0
        || b.input_tokens > 0
        || b.cache_read_tokens > 0
        || b.output_tokens > 0;
    if !a_has || !b_has {
        return false;
    }
    if a.has_input_cache_fields && b.has_input_cache_fields {
        return a.input_tokens == b.input_tokens
            && a.cache_read_tokens == b.cache_read_tokens
            && a.output_tokens == b.output_tokens;
    }
    a.total_tokens == b.total_tokens && a.output_tokens == b.output_tokens
}

fn are_models_roughly_compat(a: &CallRecord, b: &CallRecord, pricing: &PricingStore) -> bool {
    let ba = pricing.resolve_model_usage_bucket(&ModelProbe {
        model: &a.model,
        model_exact_id: a.model_exact_id.as_deref(),
        model_label: Some(&a.model_label),
        effort: a.effort.as_deref(),
        event_type: a.event_type.as_deref(),
    });
    let bb = pricing.resolve_model_usage_bucket(&ModelProbe {
        model: &b.model,
        model_exact_id: b.model_exact_id.as_deref(),
        model_label: Some(&b.model_label),
        effort: b.effort.as_deref(),
        event_type: b.event_type.as_deref(),
    });
    if !ba.is_attributed || !bb.is_attributed {
        return true;
    }
    if ba.model_key == bb.model_key {
        return true;
    }
    let a_orch = ba.model_key == "orchestrator"
        || a.model_exact_id
            .as_deref()
            .unwrap_or(&a.model)
            .to_lowercase()
            .contains("orchestrator");
    let b_orch = bb.model_key == "orchestrator"
        || b.model_exact_id
            .as_deref()
            .unwrap_or(&b.model)
            .to_lowercase()
            .contains("orchestrator");
    a_orch && b_orch
}

fn merge_calls_lossless(
    prev: &CallRecord,
    next: &CallRecord,
    force_id: Option<&str>,
    pricing: &PricingStore,
) -> CallRecord {
    let use_next_usage = (prev.status == "streaming" && next.status == "final")
        || next.total_tokens > prev.total_tokens
        || (next.total_tokens == prev.total_tokens
            && !prev.has_input_cache_fields
            && next.has_input_cache_fields);
    let usage_src = if use_next_usage { next } else { prev };

    let (model_src, alt_model_src) = if get_model_spec_rank(next) > get_model_spec_rank(prev) {
        (next, prev)
    } else {
        (prev, next)
    };

    let time_src = if prev.timestamp == 0 && next.timestamp > 0 {
        next
    } else if prev.date_is_provisional && !next.date_is_provisional && next.timestamp > 0 {
        next
    } else {
        prev
    };

    let chosen_id = match force_id {
        Some(id) if !id.is_empty() => id.to_string(),
        _ => {
            let prev_fb = is_fallback_or_transcript_id(&prev.call_id);
            let next_fb = is_fallback_or_transcript_id(&next.call_id);
            if !next_fb && prev_fb {
                next.call_id.clone()
            } else {
                prev.call_id.clone()
            }
        }
    };

    let ttft_sec = next.ttft_sec.or(prev.ttft_sec);
    let streaming_sec = next.streaming_sec.or(prev.streaming_sec);
    let duration_sec = next.duration_sec.or(prev.duration_sec).or_else(|| {
        if ttft_sec.is_some() || streaming_sec.is_some() {
            Some(round_n(
                ttft_sec.unwrap_or(0.0) + streaming_sec.unwrap_or(0.0),
                4,
            ))
        } else {
            None
        }
    });

    let agent_role = if prev.agent_role == "subagent" || next.agent_role == "subagent" {
        "subagent".to_string()
    } else {
        prev.agent_role.clone()
    };

    let raw = RawCallInput {
        call_id: chosen_id,
        response_id: next.response_id.clone().or_else(|| prev.response_id.clone()),
        cascade_id: prev.cascade_id.clone().or_else(|| next.cascade_id.clone()),
        step_index: prev.step_index.or(next.step_index),
        event_type: prev.event_type.clone().or_else(|| next.event_type.clone()),
        source: if prev.source == "cli" || next.source == "cli" {
            "cli".into()
        } else {
            "desktop".into()
        },
        agent_role: Some(agent_role),
        parent_cascade_id: next
            .parent_cascade_id
            .clone()
            .or_else(|| prev.parent_cascade_id.clone()),
        parent_step_index: next.parent_step_index.or(prev.parent_step_index),
        subagent_type: next
            .subagent_type
            .clone()
            .or_else(|| prev.subagent_type.clone()),
        subagent_role: next
            .subagent_role
            .clone()
            .or_else(|| prev.subagent_role.clone()),
        model: if !model_src.model.is_empty() {
            model_src.model.clone()
        } else {
            alt_model_src.model.clone()
        },
        model_exact_id: model_src
            .model_exact_id
            .clone()
            .or_else(|| alt_model_src.model_exact_id.clone()),
        model_label: if !model_src.model_label.is_empty() {
            Some(model_src.model_label.clone())
        } else if !alt_model_src.model_label.is_empty() {
            Some(alt_model_src.model_label.clone())
        } else {
            None
        },
        effort: model_src.effort.clone().or_else(|| alt_model_src.effort.clone()),
        input_tokens: usage_src.input_tokens,
        cache_read_tokens: usage_src.cache_read_tokens,
        output_tokens: usage_src.output_tokens,
        thinking_tokens: usage_src.thinking_tokens,
        total_tokens: usage_src.total_tokens,
        ttft_sec,
        streaming_sec,
        duration_sec,
        tps: next.tps.or(prev.tps),
        streaming_tps: next.streaming_tps.or(prev.streaming_tps),
        status: if prev.status == "final" || next.status == "final" {
            "final".into()
        } else {
            next.status.clone()
        },
        error: next.error.clone().or_else(|| prev.error.clone()),
        date: time_src
            .date
            .clone()
            .or_else(|| prev.date.clone())
            .or_else(|| next.date.clone()),
        created_at: time_src
            .created_at
            .clone()
            .or_else(|| prev.created_at.clone())
            .or_else(|| next.created_at.clone()),
        timestamp: if time_src.timestamp > 0 {
            time_src.timestamp
        } else if prev.timestamp > 0 {
            prev.timestamp
        } else {
            next.timestamp
        },
        is_estimated: prev.is_estimated && next.is_estimated,
        is_synthetic: prev.is_synthetic && next.is_synthetic,
        date_is_provisional: time_src.date_is_provisional,
        has_input_cache_fields: prev.has_input_cache_fields || next.has_input_cache_fields,
    };

    let mut merged = compute_call_record_metrics(&raw, pricing);
    merged.context_tokens = Some(merged.input_tokens + merged.cache_read_tokens + merged.output_tokens);
    merged
}

fn is_cross_id_ts_compatible(a: &CallRecord, b: &CallRecord) -> bool {
    if a.date_is_provisional || b.date_is_provisional || a.timestamp == 0 || b.timestamp == 0 {
        return true;
    }
    let max_dur_sec = a.duration_sec.unwrap_or(0.0).max(b.duration_sec.unwrap_or(0.0));
    let max_dur_ms = ((max_dur_sec + 60.0) * 1000.0).max(180_000.0) as i64;
    (a.timestamp - b.timestamp).abs() <= max_dur_ms
}

fn detect_context_change_events(
    raw_steps: &[RawStepEvent],
    flat_calls: &[(CallRecord, Option<i64>)],
) -> Vec<ContextChangeEvent> {
    let mut safe_calls: Vec<&CallRecord> = flat_calls
        .iter()
        .map(|(c, _)| c)
        .filter(|c| c.agent_role != "subagent")
        .collect();
    safe_calls.sort_by(|a, b| {
        let sa = a.step_index.unwrap_or(i64::MAX);
        let sb = b.step_index.unwrap_or(i64::MAX);
        sa.cmp(&sb).then(a.timestamp.cmp(&b.timestamp))
    });

    let get_call_ctx = |c: &CallRecord| -> i64 {
        let inp = c.input_tokens + c.cache_read_tokens;
        if inp > 0 {
            inp
        } else if c.total_tokens > 0 {
            c.total_tokens
        } else {
            c.output_tokens
        }
    };

    let find_next_call = |step_idx: i64, ts_ms: Option<i64>| -> Option<&CallRecord> {
        for &c in &safe_calls {
            if let Some(cs) = c.step_index {
                if step_idx >= 0 && cs > step_idx {
                    return Some(c);
                }
            } else if let Some(ts) = ts_ms {
                if c.timestamp > ts {
                    return Some(c);
                }
            }
        }
        None
    };

    let find_last_call_before = |step_idx: i64, ts_ms: Option<i64>| -> Option<&CallRecord> {
        let mut last = None;
        for &c in &safe_calls {
            if let Some(cs) = c.step_index {
                if step_idx >= 0 && cs < step_idx {
                    last = Some(c);
                }
            } else if let Some(ts) = ts_ms {
                if c.timestamp < ts {
                    last = Some(c);
                }
            }
        }
        last
    };

    let mut events: Vec<ContextChangeEvent> = Vec::new();
    let mut running_est_tokens: i64 = 0;
    let mut last_known_tokens: Option<i64> = None;
    let mut recorded_steps: HashSet<String> = HashSet::new();

    for (i, s) in raw_steps.iter().enumerate() {
        let step_idx = s.step_index.unwrap_or(i as i64);
        let step_ts = s.timestamp;
        let call_before = find_last_call_before(step_idx, step_ts);
        let call_before_tok = call_before.map(get_call_ctx);
        let baseline_tok = call_before_tok
            .or(last_known_tokens)
            .or_else(|| (running_est_tokens > 0).then_some(running_est_tokens));

        if let Some(ref cp) = s.checkpoint {
            let raw_st = s.status.as_deref().unwrap_or("").trim().to_uppercase();
            let is_running = !raw_st.is_empty() && RE_STATUS_RUNNING.is_match(&raw_st);
            let is_failed = !raw_st.is_empty() && RE_STATUS_FAILED.is_match(&raw_st);
            let sum_failed = cp
                .get("modelSummarizationFailed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let cp_text = ["sessionSummary", "codeChangeSummary", "userIntent", "memorySummary"]
                .iter()
                .filter_map(|k| cp.get(*k).and_then(|v| v.as_str()))
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            let cp_mid = measure_midpoint_tokens(&cp_text);
            if !is_running && !is_failed && !sum_failed {
                let next_call = find_next_call(step_idx, step_ts);
                let after_tok = next_call.map(get_call_ctx).unwrap_or(cp_mid);
                let before_tok =
                    baseline_tok.or_else(|| (running_est_tokens > 0).then_some(running_est_tokens));
                events.push(ContextChangeEvent {
                    id: Some(format!("ev-compaction-{}", step_idx)),
                    event_type: Some("compaction".into()),
                    source: Some("step_checkpoint".into()),
                    call_id: next_call
                        .or(call_before)
                        .map(|c| c.call_id.clone()),
                    step_index: Some(step_idx),
                    turn_index: None,
                    label: None,
                    summary: None,
                    detail: Some(format!("#{}", step_idx)),
                    before_tokens: before_tok,
                    after_tokens: Some(after_tok),
                    delta_tokens: before_tok.map(|b| after_tok - b),
                    timestamp: step_ts,
                    model_from: None,
                    model_to: None,
                    mode_from: None,
                    mode_to: None,
                });
                running_est_tokens = after_tok;
                last_known_tokens = Some(after_tok);
                recorded_steps.insert(format!("compaction:{}", step_idx));
            }
            continue;
        }

        if let Some(ref prune) = s.prune {
            let b_tok = prune
                .get("beforeTokens")
                .and_then(value_to_i64)
                .or(baseline_tok);
            let a_tok = prune
                .get("afterTokens")
                .and_then(value_to_i64)
                .or_else(|| find_next_call(step_idx, step_ts).map(get_call_ctx));
            events.push(ContextChangeEvent {
                id: Some(format!("ev-prune-{}", step_idx)),
                event_type: Some("prune".into()),
                source: Some("step_prune".into()),
                call_id: call_before.map(|c| c.call_id.clone()),
                step_index: Some(step_idx),
                turn_index: None,
                label: None,
                summary: None,
                detail: prune
                    .get("reason")
                    .and_then(|v| v.as_str())
                    .map(|v| v.to_string()),
                before_tokens: b_tok,
                after_tokens: a_tok,
                delta_tokens: match (b_tok, a_tok) {
                    (Some(b), Some(a)) => Some(a - b),
                    _ => None,
                },
                timestamp: step_ts,
                model_from: None,
                model_to: None,
                mode_from: None,
                mode_to: None,
            });
            if let Some(a) = a_tok {
                running_est_tokens = a;
                last_known_tokens = Some(a);
            }
            recorded_steps.insert(format!("prune:{}", step_idx));
            continue;
        }

        if let Some(ref inj) = s.inject_source {
            let inj_text = if let Some(st) = inj.as_str() {
                st.to_string()
            } else {
                inj.to_string()
            };
            let inj_tok = measure_midpoint_tokens(&inj_text);
            let b_tok = baseline_tok.unwrap_or(0);
            let a_tok = b_tok + inj_tok;
            events.push(ContextChangeEvent {
                id: Some(format!("ev-inject-{}", step_idx)),
                event_type: Some("inject".into()),
                source: Some("step_inject".into()),
                call_id: find_next_call(step_idx, step_ts)
                    .or(call_before)
                    .map(|c| c.call_id.clone()),
                step_index: Some(step_idx),
                turn_index: None,
                label: None,
                summary: None,
                detail: Some(if inj_text.contains("POST-COMPACT REHYDRATION") {
                    "post-compact-rehydrate".into()
                } else {
                    String::new()
                }),
                before_tokens: Some(b_tok),
                after_tokens: Some(a_tok),
                delta_tokens: Some(inj_tok),
                timestamp: step_ts,
                model_from: None,
                model_to: None,
                mode_from: None,
                mode_to: None,
            });
            running_est_tokens = a_tok;
            last_known_tokens = Some(a_tok);
            recorded_steps.insert(format!("inject:{}", step_idx));
            continue;
        }

        if let Some(ref raw_text) = s.user_text {
            let u_tok = measure_midpoint_tokens(raw_text);
            let has_rehydrate = raw_text.contains("[POST-COMPACT REHYDRATION")
                || raw_text.contains("<EXT_CONTEXT_INJECT>");
            if has_rehydrate || !s.user_media.is_empty() {
                let media_bytes: i64 = s
                    .user_media
                    .iter()
                    .map(|m| {
                        m.get("bytes")
                            .or_else(|| m.get("sizeBytes"))
                            .and_then(value_to_i64)
                            .unwrap_or_else(|| {
                                m.get("inlineData")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.len() as i64)
                                    .unwrap_or(0)
                            })
                    })
                    .sum();
                let media_tok = if has_rehydrate {
                    u_tok
                } else {
                    ((s.user_media.len() as i64) * 250).max((media_bytes as f64 / 4.0).round() as i64)
                };
                let b_tok = baseline_tok.unwrap_or(0);
                let a_tok = b_tok + media_tok;
                let detail = if has_rehydrate {
                    "rehydrate".to_string()
                } else {
                    s.user_media
                        .first()
                        .and_then(|m| {
                            m.get("description")
                                .or_else(|| m.get("uri"))
                                .and_then(|v| v.as_str())
                        })
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| format!("{} file(s)", s.user_media.len()))
                };
                events.push(ContextChangeEvent {
                    id: Some(format!("ev-inject-{}", step_idx)),
                    event_type: Some("inject".into()),
                    source: Some("step_user_media".into()),
                    call_id: find_next_call(step_idx, step_ts)
                        .or(call_before)
                        .map(|c| c.call_id.clone()),
                    step_index: Some(step_idx),
                    turn_index: None,
                    label: None,
                    summary: None,
                    detail: Some(detail),
                    before_tokens: Some(b_tok),
                    after_tokens: Some(a_tok),
                    delta_tokens: Some(media_tok),
                    timestamp: step_ts,
                    model_from: None,
                    model_to: None,
                    mode_from: None,
                    mode_to: None,
                });
                recorded_steps.insert(format!("inject:{}", step_idx));
            }
            running_est_tokens += u_tok;
            if let Some(ref mut lk) = last_known_tokens {
                *lk += u_tok;
            }
            continue;
        }

        if let Some(ref mc) = s.mode_change {
            let from = mc
                .get("from")
                .or_else(|| mc.get("previousMode"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let to = mc
                .get("to")
                .or_else(|| mc.get("nextMode"))
                .or_else(|| mc.get("mode"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            events.push(ContextChangeEvent {
                id: Some(format!("ev-mode-{}", step_idx)),
                event_type: Some("mode".into()),
                source: Some("step_mode".into()),
                call_id: find_next_call(step_idx, step_ts)
                    .or(call_before)
                    .map(|c| c.call_id.clone()),
                step_index: Some(step_idx),
                turn_index: None,
                label: None,
                summary: None,
                detail: Some(format!(
                    "{} -> {}",
                    if from.is_empty() { "?" } else { from },
                    if to.is_empty() { "?" } else { to }
                )),
                before_tokens: baseline_tok,
                after_tokens: baseline_tok,
                delta_tokens: Some(0),
                timestamp: step_ts,
                model_from: None,
                model_to: None,
                mode_from: Some(from.to_string()),
                mode_to: Some(to.to_string()),
            });
            recorded_steps.insert(format!("mode:{}", step_idx));
            continue;
        }

        if let Some(ref modc) = s.model_change {
            let from = modc
                .get("from")
                .or_else(|| modc.get("previousModel"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let to = modc
                .get("to")
                .or_else(|| modc.get("nextModel"))
                .or_else(|| modc.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            events.push(ContextChangeEvent {
                id: Some(format!("ev-model-{}", step_idx)),
                event_type: Some("model".into()),
                source: Some("step_model".into()),
                call_id: find_next_call(step_idx, step_ts)
                    .or(call_before)
                    .map(|c| c.call_id.clone()),
                step_index: Some(step_idx),
                turn_index: None,
                label: None,
                summary: None,
                detail: Some(format!(
                    "{} -> {}",
                    if from.is_empty() { "?" } else { from },
                    if to.is_empty() { "?" } else { to }
                )),
                before_tokens: baseline_tok,
                after_tokens: baseline_tok,
                delta_tokens: Some(0),
                timestamp: step_ts,
                model_from: Some(from.to_string()),
                model_to: Some(to.to_string()),
                mode_from: None,
                mode_to: None,
            });
            recorded_steps.insert(format!("model:{}", step_idx));
        }
    }

    let checkpoint_steps: HashSet<i64> = events
        .iter()
        .filter(|e| e.event_type.as_deref() == Some("compaction"))
        .filter_map(|e| e.step_index)
        .collect();
    let prune_steps: HashSet<i64> = events
        .iter()
        .filter(|e| e.event_type.as_deref() == Some("prune"))
        .filter_map(|e| e.step_index)
        .collect();

    let mut prev_call: Option<&CallRecord> = None;
    for &c in &safe_calls {
        let c_step = c.step_index.unwrap_or(-1);
        let c_ts = (c.timestamp > 0).then_some(c.timestamp);
        let c_model_key = c
            .model_exact_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(&c.model_label)
            .trim();
        let c_model_label = if !c.model_label.is_empty() {
            c.model_label.as_str()
        } else {
            c_model_key
        };
        let c_effort = c.effort.as_deref().unwrap_or("").trim();
        let c_tok = get_call_ctx(c);

        if c.error.is_some() || c.status == "failed" {
            let ev_key = if c_step >= 0 {
                format!("error:{}", c_step)
            } else {
                format!("error:{}", c.call_id)
            };
            if recorded_steps.insert(ev_key) {
                events.push(ContextChangeEvent {
                    id: Some(format!(
                        "ev-error-{}",
                        if c_step >= 0 {
                            c_step.to_string()
                        } else {
                            c.call_id.clone()
                        }
                    )),
                    event_type: Some("error".into()),
                    source: Some("call_sequence".into()),
                    call_id: Some(c.call_id.clone()),
                    step_index: Some(c_step),
                    turn_index: None,
                    label: None,
                    summary: None,
                    detail: Some(sanitize_composition_preview(
                        c.error.as_deref().unwrap_or("failed"),
                        90,
                    )),
                    before_tokens: Some(c_tok),
                    after_tokens: Some(c_tok),
                    delta_tokens: Some(0),
                    timestamp: c_ts,
                    model_from: None,
                    model_to: None,
                    mode_from: None,
                    mode_to: None,
                });
            }
        }

        if let Some(prev) = prev_call {
            let prev_step = prev.step_index.unwrap_or(-1);
            let prev_tok = get_call_ctx(prev);
            let crossed_cp = checkpoint_steps
                .iter()
                .any(|&cp_s| cp_s >= prev_step && (c_step < 0 || cp_s <= c_step));
            let crossed_prune = prune_steps
                .iter()
                .any(|&p_s| p_s >= prev_step && (c_step < 0 || p_s <= c_step));

            let prev_model_key = prev
                .model_exact_id
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or(&prev.model_label)
                .trim();
            let prev_model_label = if !prev.model_label.is_empty() {
                prev.model_label.as_str()
            } else {
                prev_model_key
            };

            if !c_model_key.is_empty()
                && !prev_model_key.is_empty()
                && !c_model_key.eq_ignore_ascii_case(prev_model_key)
            {
                let ev_key = if c_step >= 0 {
                    format!("model:{}", c_step)
                } else {
                    format!("model:{}", c.call_id)
                };
                if recorded_steps.insert(ev_key) {
                    events.push(ContextChangeEvent {
                        id: Some(format!(
                            "ev-model-{}",
                            if c_step >= 0 {
                                c_step.to_string()
                            } else {
                                c.call_id.clone()
                            }
                        )),
                        event_type: Some("model".into()),
                        source: Some("call_sequence".into()),
                        call_id: Some(c.call_id.clone()),
                        step_index: Some(c_step),
                        turn_index: None,
                        label: None,
                        summary: None,
                        detail: Some(format!("{} → {}", prev_model_label, c_model_label)),
                        before_tokens: Some(prev_tok),
                        after_tokens: Some(c_tok),
                        delta_tokens: Some(c_tok - prev_tok),
                        timestamp: c_ts,
                        model_from: Some(prev_model_label.to_string()),
                        model_to: Some(c_model_label.to_string()),
                        mode_from: None,
                        mode_to: None,
                    });
                }
            }

            let prev_effort = prev.effort.as_deref().unwrap_or("").trim();
            if !c_effort.is_empty()
                && !prev_effort.is_empty()
                && !c_effort.eq_ignore_ascii_case(prev_effort)
            {
                let ev_key = if c_step >= 0 {
                    format!("mode:{}", c_step)
                } else {
                    format!("mode:{}", c.call_id)
                };
                if recorded_steps.insert(ev_key) {
                    events.push(ContextChangeEvent {
                        id: Some(format!(
                            "ev-mode-{}",
                            if c_step >= 0 {
                                c_step.to_string()
                            } else {
                                c.call_id.clone()
                            }
                        )),
                        event_type: Some("mode".into()),
                        source: Some("call_sequence".into()),
                        call_id: Some(c.call_id.clone()),
                        step_index: Some(c_step),
                        turn_index: None,
                        label: None,
                        summary: None,
                        detail: Some(format!("{} → {}", prev_effort, c_effort)),
                        before_tokens: Some(prev_tok),
                        after_tokens: Some(c_tok),
                        delta_tokens: Some(c_tok - prev_tok),
                        timestamp: c_ts,
                        model_from: None,
                        model_to: None,
                        mode_from: Some(prev_effort.to_string()),
                        mode_to: Some(c_effort.to_string()),
                    });
                }
            }

            if !crossed_cp
                && !crossed_prune
                && prev_tok >= 8000
                && (c_tok as f64) < (prev_tok as f64) * 0.72
            {
                let ev_key = if c_step >= 0 {
                    format!("unknown-drop:{}", c_step)
                } else {
                    format!("unknown-drop:{}", c.call_id)
                };
                if recorded_steps.insert(ev_key) {
                    events.push(ContextChangeEvent {
                        id: Some(format!(
                            "ev-unknown-drop-{}",
                            if c_step >= 0 {
                                c_step.to_string()
                            } else {
                                c.call_id.clone()
                            }
                        )),
                        event_type: Some("unknown_drop".into()),
                        source: Some("call_sequence".into()),
                        call_id: Some(c.call_id.clone()),
                        step_index: Some(c_step),
                        turn_index: None,
                        label: None,
                        summary: None,
                        detail: Some("context_drop_unknown".into()),
                        before_tokens: Some(prev_tok),
                        after_tokens: Some(c_tok),
                        delta_tokens: Some(c_tok - prev_tok),
                        timestamp: c_ts,
                        model_from: None,
                        model_to: None,
                        mode_from: None,
                        mode_to: None,
                    });
                }
            }
        }
        prev_call = Some(c);
    }

    events.sort_by(|a, b| {
        let sa = a.step_index.filter(|&v| v >= 0).unwrap_or(i64::MAX);
        let sb = b.step_index.filter(|&v| v >= 0).unwrap_or(i64::MAX);
        sa.cmp(&sb)
            .then(a.timestamp.unwrap_or(0).cmp(&b.timestamp.unwrap_or(0)))
    });
    if events.len() > 400 {
        events.split_off(events.len() - 400)
    } else {
        events
    }
}

pub fn build_session_detail(
    target_session: SessionSummary,
    hint: Option<&SessionHint>,
    session_hints: &HashMap<String, SessionHint>,
    all_calls: &[CallRecord],
    pricing: &PricingStore,
    db_cache: &mut ConversationDbCache,
) -> SessionDetailResponse {
    let sid_lower = target_session.session_id.to_lowercase();
    let parsed = match hint.and_then(|h| h.transcript_path.as_deref()) {
        Some(tp) => parse_single_session_transcript(
            tp,
            &target_session.session_id,
            hint.and_then(|h| h.conv_dir.as_deref()),
            &target_session.source,
            pricing,
            db_cache,
        ),
        None => ParsedSessionTranscript {
            turns: Vec::new(),
            calls: Vec::new(),
            subagent_links: Vec::new(),
            raw_steps: Vec::new(),
            db_meta: None,
        },
    };

    let mut subagent_calls: Vec<CallRecord> = Vec::new();
    let mut seen_sub_cids: HashSet<String> = HashSet::new();

    for link in &parsed.subagent_links {
        if link.child_cid.is_empty() {
            continue;
        }
        let child_low = link.child_cid.to_lowercase();
        seen_sub_cids.insert(child_low.clone());
        let child_key = format!("{}:{}", target_session.source, child_low);
        if let Some(child_hint) = session_hints.get(&child_key) {
            if let Some(ref ctp) = child_hint.transcript_path {
                let child_parsed = parse_single_session_transcript(
                    ctp,
                    &link.child_cid,
                    child_hint.conv_dir.as_deref(),
                    &target_session.source,
                    pricing,
                    db_cache,
                );
                for mut cc in child_parsed.calls {
                    cc.agent_role = Some("subagent".into());
                    cc.parent_cascade_id = Some(target_session.session_id.clone());
                    cc.parent_step_index = link.parent_step_index;
                    cc.subagent_role = if !link.subagent_role.is_empty() {
                        Some(link.subagent_role.clone())
                    } else {
                        child_parsed
                            .db_meta
                            .as_ref()
                            .map(|d| d.subagent_role.clone())
                            .filter(|s| !s.is_empty())
                    };
                    cc.subagent_type = if !link.subagent_type.is_empty() {
                        Some(link.subagent_type.clone())
                    } else {
                        child_parsed
                            .db_meta
                            .as_ref()
                            .map(|d| d.subagent_type.clone())
                            .filter(|s| !s.is_empty())
                            .or_else(|| Some("subagent".into()))
                    };
                    let mut m = compute_call_record_metrics(&cc, pricing);
                    m.context_tokens = Some(m.input_tokens + m.cache_read_tokens + m.output_tokens);
                    subagent_calls.push(m);
                }
            }
        }
    }

    for c in all_calls {
        if let Some(ref pcid) = c.parent_cascade_id {
            if pcid.eq_ignore_ascii_case(&sid_lower)
                && !seen_sub_cids.contains(
                    &c.cascade_id
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase(),
                )
            {
                let mut sub = c.clone();
                sub.agent_role = "subagent".into();
                sub.context_tokens =
                    Some(sub.input_tokens + sub.cache_read_tokens + sub.output_tokens);
                subagent_calls.push(sub);
            }
        }
    }

    let mut raw_merged: Vec<CallRecord> = Vec::new();
    for c in &parsed.calls {
        let mut m = compute_call_record_metrics(c, pricing);
        m.context_tokens = Some(m.input_tokens + m.cache_read_tokens + m.output_tokens);
        raw_merged.push(m);
    }
    for c in all_calls {
        if c.source == target_session.source
            && c.cascade_id
                .as_deref()
                .is_some_and(|cid| cid.eq_ignore_ascii_case(&sid_lower))
        {
            let mut m = c.clone();
            m.context_tokens = Some(m.input_tokens + m.cache_read_tokens + m.output_tokens);
            raw_merged.push(m);
        }
    }
    raw_merged.extend(subagent_calls);

    // Level-1 dedup by (cascadeId, agentRole, callId)
    let mut dedup_map: HashMap<String, CallRecord> = HashMap::new();
    let mut dup_seq: HashMap<String, usize> = HashMap::new();
    for mut norm in raw_merged {
        if norm.call_id.trim().is_empty() {
            continue;
        }
        if norm.cascade_id.is_none() {
            norm.cascade_id = Some(target_session.session_id.clone());
        }
        let scope_key = format!(
            "{}|{}|{}",
            norm.cascade_id
                .as_deref()
                .unwrap_or(&target_session.session_id)
                .to_lowercase(),
            norm.agent_role,
            norm.call_id
        );
        if let Some(prev) = dedup_map.get(&scope_key).cloned() {
            let can_merge = has_same_token_triplet(&prev, &norm)
                || prev.status == "streaming"
                || norm.status == "streaming"
                || prev.total_tokens == 0
                || norm.total_tokens == 0
                || prev.step_index == norm.step_index
                || prev.step_index.is_none()
                || norm.step_index.is_none();
            if can_merge {
                let merged = merge_calls_lossless(&prev, &norm, Some(&norm.call_id), pricing);
                dedup_map.insert(scope_key, merged);
            } else {
                let seq = dup_seq.entry(scope_key.clone()).or_insert(1);
                *seq += 1;
                let s = *seq;
                let unique_id = format!("{}#dup{}", norm.call_id, s);
                norm.call_id = unique_id;
                dedup_map.insert(format!("{}#dup{}", scope_key, s), norm);
            }
        } else {
            dedup_map.insert(scope_key, norm);
        }
    }

    // Level-2 dedup by (cascadeId, agentRole, stepIndex)
    let mut by_step_bucket: HashMap<String, Vec<CallRecord>> = HashMap::new();
    let mut deduped_calls: Vec<CallRecord> = Vec::new();
    for c in dedup_map.into_values() {
        let Some(si) = c.step_index else {
            deduped_calls.push(c);
            continue;
        };
        let bkey = format!(
            "{}|{}|{}",
            c.cascade_id
                .as_deref()
                .unwrap_or(&target_session.session_id)
                .to_lowercase(),
            c.agent_role,
            si
        );
        by_step_bucket.entry(bkey).or_default().push(c);
    }

    for mut bucket_calls in by_step_bucket.into_values() {
        if bucket_calls.len() == 1 {
            deduped_calls.push(bucket_calls.pop().unwrap());
            continue;
        }
        bucket_calls.sort_by(|a, b| {
            let fa = if is_fallback_or_transcript_id(&a.call_id) { 1 } else { 0 };
            let fb = if is_fallback_or_transcript_id(&b.call_id) { 1 } else { 0 };
            fa.cmp(&fb)
                .then((a.date_is_provisional as u8).cmp(&(b.date_is_provisional as u8)))
        });
        let mut removed = vec![false; bucket_calls.len()];

        // Pass 2A
        for i in 0..bucket_calls.len() {
            if removed[i] {
                continue;
            }
            for j in (i + 1)..bucket_calls.len() {
                if removed[j] {
                    continue;
                }
                let a = &bucket_calls[i];
                let b = &bucket_calls[j];
                if !has_same_token_triplet(a, b) || !is_cross_id_ts_compatible(a, b) {
                    continue;
                }
                let has_fb_or_prov = is_fallback_or_transcript_id(&a.call_id)
                    || is_fallback_or_transcript_id(&b.call_id)
                    || a.date_is_provisional
                    || b.date_is_provisional
                    || (a.timestamp > 0
                        && b.timestamp > 0
                        && (a.timestamp - b.timestamp).abs() <= 5000);
                if !has_fb_or_prov {
                    continue;
                }
                bucket_calls[i] = merge_calls_lossless(a, b, None, pricing);
                removed[j] = true;
            }
        }

        // Pass 2B
        let rem_indices: Vec<usize> = (0..bucket_calls.len()).filter(|&i| !removed[i]).collect();
        if rem_indices.len() == 2 {
            let reals: Vec<usize> = rem_indices
                .iter()
                .copied()
                .filter(|&idx| !is_fallback_or_transcript_id(&bucket_calls[idx].call_id))
                .collect();
            let fallbacks: Vec<usize> = rem_indices
                .iter()
                .copied()
                .filter(|&idx| {
                    is_fallback_or_transcript_id(&bucket_calls[idx].call_id)
                        && !is_multi_occ_id(&bucket_calls[idx].call_id)
                })
                .collect();
            if reals.len() == 1 && fallbacks.len() == 1 {
                let r_idx = reals[0];
                let f_idx = fallbacks[0];
                let r_obj = &bucket_calls[r_idx];
                let f_obj = &bucket_calls[f_idx];
                let ts_close = r_obj.timestamp == 0
                    || f_obj.timestamp == 0
                    || (r_obj.timestamp - f_obj.timestamp).abs() <= 15_000;
                let not_larger = f_obj.total_tokens <= r_obj.total_tokens;
                if ts_close && not_larger && are_models_roughly_compat(f_obj, r_obj, pricing) {
                    let r_id = r_obj.call_id.clone();
                    bucket_calls[r_idx] = merge_calls_lossless(f_obj, r_obj, Some(&r_id), pricing);
                    removed[f_idx] = true;
                }
            }
        }

        for (i, c) in bucket_calls.into_iter().enumerate() {
            if !removed[i] {
                deduped_calls.push(c);
            }
        }
    }

    deduped_calls.sort_by(|a, b| {
        a.timestamp
            .cmp(&b.timestamp)
            .then(
                a.step_index
                    .unwrap_or(i64::MAX)
                    .cmp(&b.step_index.unwrap_or(i64::MAX)),
            )
            .then(a.call_id.cmp(&b.call_id))
    });

    // Build sorted user turns
    let mut sorted_turns: Vec<TurnMarker> = parsed
        .turns
        .into_iter()
        .filter(|t| t.step_index.is_some() || t.timestamp.is_some() || t.created_at.is_some())
        .collect();
    sorted_turns.sort_by(|a, b| match (a.step_index, b.step_index) {
        (Some(sa), Some(sb)) if sa != sb => sa.cmp(&sb),
        _ => a.timestamp.unwrap_or(0).cmp(&b.timestamp.unwrap_or(0)),
    });

    let mut turn_buckets: Vec<(i64, TurnMarker, Vec<CallRecord>)> = sorted_turns
        .into_iter()
        .enumerate()
        .map(|(i, t)| ((i + 1) as i64, t, Vec::new()))
        .collect();
    let mut pre_turn_calls: Vec<CallRecord> = Vec::new();
    let mut unlinked_subagent_calls: Vec<CallRecord> = Vec::new();

    let find_turn_by_step = |step_idx: i64, buckets: &[(i64, TurnMarker, Vec<CallRecord>)]| -> Option<usize> {
        let mut matched = None;
        for (i, (_, t, _)) in buckets.iter().enumerate() {
            if let Some(ts) = t.step_index {
                if ts <= step_idx {
                    matched = Some(i);
                }
            }
        }
        matched
    };

    let find_turn_by_ts = |ts: i64, buckets: &[(i64, TurnMarker, Vec<CallRecord>)]| -> Option<usize> {
        if ts <= 0 {
            return None;
        }
        let mut matched = None;
        for (i, (_, t, _)) in buckets.iter().enumerate() {
            if let Some(tts) = t.timestamp {
                if tts <= ts + 2000 {
                    matched = Some(i);
                }
            }
        }
        matched
    };

    for c in deduped_calls {
        if c.agent_role == "subagent" {
            if let Some(psi) = c.parent_step_index {
                if let Some(ti) = find_turn_by_step(psi, &turn_buckets) {
                    turn_buckets[ti].2.push(c);
                    continue;
                }
            }
            unlinked_subagent_calls.push(c);
            continue;
        }

        let same_cid = c
            .cascade_id
            .as_deref()
            .is_none_or(|cid| cid.eq_ignore_ascii_case(&target_session.session_id));
        let target_idx = if let (Some(si), true) = (c.step_index, same_cid) {
            find_turn_by_step(si, &turn_buckets)
        } else if c.timestamp > 0 && !c.date_is_provisional {
            find_turn_by_ts(c.timestamp, &turn_buckets)
        } else {
            None
        };

        if let Some(ti) = target_idx {
            turn_buckets[ti].2.push(c);
        } else {
            pre_turn_calls.push(c);
        }
    }

    let make_turn_item = |turn_index: i64,
                          step_index: Option<i64>,
                          timestamp: Option<i64>,
                          created_at: Option<String>,
                          preview: String,
                          calls: Vec<CallRecord>|
     -> SessionTurnItem {
        let mut input_tokens = 0i64;
        let mut cache_read_tokens = 0i64;
        let mut output_tokens = 0i64;
        let mut thinking_tokens = 0i64;
        let mut total_tokens = 0i64;
        let mut cost_usd = 0.0f64;
        let mut sub_count = 0usize;
        for c in &calls {
            input_tokens += c.input_tokens;
            cache_read_tokens += c.cache_read_tokens;
            output_tokens += c.output_tokens;
            thinking_tokens += c.thinking_tokens;
            total_tokens += c.total_tokens;
            cost_usd += c.cost_usd;
            if c.agent_role == "subagent" {
                sub_count += 1;
            }
        }
        SessionTurnItem {
            turn_index,
            step_index,
            timestamp,
            created_at: created_at.or_else(|| timestamp.and_then(ms_to_iso_utc)),
            preview,
            call_count: calls.len(),
            subagent_call_count: sub_count,
            input_tokens,
            cache_read_tokens,
            output_tokens,
            thinking_tokens,
            total_tokens,
            cost_usd: round_n(cost_usd, 5),
            calls,
        }
    };

    let mut enriched_turns: Vec<SessionTurnItem> = Vec::new();
    if !pre_turn_calls.is_empty() {
        let first_ts = pre_turn_calls.first().and_then(|c| (c.timestamp > 0).then_some(c.timestamp));
        let first_ca = pre_turn_calls.first().and_then(|c| c.created_at.clone());
        enriched_turns.push(make_turn_item(
            0,
            Some(0),
            first_ts,
            first_ca,
            String::new(),
            pre_turn_calls,
        ));
    }
    for (idx, t, calls) in turn_buckets {
        enriched_turns.push(make_turn_item(
            idx,
            t.step_index,
            t.timestamp,
            t.created_at,
            sanitize_turn_preview_text(&t.preview, 120),
            calls,
        ));
    }

    let mut flat_calls: Vec<(CallRecord, Option<i64>)> = Vec::new();
    for t in &enriched_turns {
        for c in &t.calls {
            flat_calls.push((c.clone(), Some(t.turn_index)));
        }
    }
    for c in &unlinked_subagent_calls {
        flat_calls.push((c.clone(), None));
    }
    flat_calls.sort_by(|a, b| {
        a.0.timestamp
            .cmp(&b.0.timestamp)
            .then(a.0.step_index.unwrap_or(0).cmp(&b.0.step_index.unwrap_or(0)))
    });

    let context_change_events = detect_context_change_events(&parsed.raw_steps, &flat_calls);

    let main_calls: Vec<&(CallRecord, Option<i64>)> = flat_calls
        .iter()
        .filter(|(c, _)| c.agent_role != "subagent")
        .collect();
    let main_calls_count = main_calls.len();
    let curve_source: Vec<&(CallRecord, Option<i64>)> = if !main_calls.is_empty() {
        main_calls
    } else {
        flat_calls.iter().collect()
    };

    let context_curve: Vec<ContextCurvePoint> = curve_source
        .into_iter()
        .enumerate()
        .map(|(idx, (c, turn_idx))| ContextCurvePoint {
            idx: idx + 1,
            call_id: c.call_id.clone(),
            step_index: c.step_index,
            turn_index: *turn_idx,
            timestamp: c.timestamp,
            created_at: c.created_at.clone(),
            model_label: c.model_label.clone(),
            model_color: c.model_color.clone(),
            input_tokens: c.input_tokens,
            cache_read_tokens: c.cache_read_tokens,
            output_tokens: c.output_tokens,
            thinking_tokens: c.thinking_tokens,
            context_tokens: c.input_tokens + c.cache_read_tokens + c.output_tokens,
            cache_hit_rate: c.cache_hit_rate,
            ttft_sec: c.ttft_sec,
            streaming_sec: c.streaming_sec,
            tps: c.effective_speed,
            cost_usd: c.cost_usd,
        })
        .collect();

    let mut s_model_map: HashMap<String, SessionModelBreakdownItem> = HashMap::new();
    for (c, _) in &flat_calls {
        let k = if c.model_key.is_empty() {
            "unknown".to_string()
        } else {
            c.model_key.clone()
        };
        let entry = s_model_map.entry(k.clone()).or_insert_with(|| SessionModelBreakdownItem {
            model_key: k,
            label: c.model_label.clone(),
            color: c.model_color.clone(),
            calls: 0,
            total_tokens: 0,
            input_tokens: 0,
            cache_tokens: 0,
            output_tokens: 0,
            cost_usd: 0.0,
        });
        entry.calls += 1;
        entry.total_tokens += c.total_tokens;
        entry.input_tokens += c.input_tokens;
        entry.cache_tokens += c.cache_read_tokens;
        entry.output_tokens += c.output_tokens;
        entry.cost_usd += c.cost_usd;
    }
    let mut model_breakdown: Vec<SessionModelBreakdownItem> = s_model_map
        .into_values()
        .map(|mut m| {
            m.cost_usd = round_n(m.cost_usd, 4);
            m
        })
        .collect();
    model_breakdown.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens));

    let total_calls = flat_calls.len();
    SessionDetailResponse {
        ok: true,
        session: target_session,
        total_calls,
        main_calls_count,
        subagent_calls_count: total_calls.saturating_sub(main_calls_count),
        context_curve,
        context_change_events,
        turns: enriched_turns,
        unlinked_subagent_calls,
        model_breakdown,
    }
}
