use once_cell::sync::Lazy;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

static UUID_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").unwrap()
});

#[derive(Debug, Clone, Default)]
pub struct StepMeta {
    pub step_index: i64,
    pub model: String,
    pub raw_model: String,
    pub model_label: String,
    pub model_exact_id: String,
    pub requested_model: Option<String>,
    pub response_id: String,
    pub ttft_sec: Option<f64>,
    pub streaming_sec: Option<f64>,
    pub parent_cascade_id: String,
    pub root_cascade_id: String,
    pub subagent_type: String,
}

#[derive(Debug, Clone, Default)]
pub struct ConversationDbMeta {
    pub step_meta_map: HashMap<i64, StepMeta>,
    pub parent_cascade_id: String,
    pub root_cascade_id: String,
    pub subagent_type: String,
    pub subagent_role: String,
}

#[derive(Debug, Clone)]
struct DbCacheEntry {
    sig: String,
    value: ConversationDbMeta,
}

const MAX_DB_CACHE: usize = 600;

pub struct ConversationDbCache {
    entries: HashMap<String, DbCacheEntry>,
    order: VecDeque<String>,
}

impl Default for ConversationDbCache {
    fn default() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }
}

fn round_4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn read_pb_varint(buf: &[u8], offset: usize, end: usize) -> Option<(u64, usize)> {
    let mut value: u64 = 0;
    let mut shift: u32 = 0;
    let mut pos = offset;
    while pos < end && pos - offset < 10 {
        let byte = buf[pos];
        pos += 1;
        value = value.wrapping_add(((byte & 0x7f) as u64).wrapping_shl(shift));
        if (byte & 0x80) == 0 {
            return Some((value, pos));
        }
        shift += 7;
    }
    None
}

fn walk_pb_fields<F>(buf: &[u8], start: usize, end: usize, mut on_field: F)
where
    F: FnMut(u64, u64, u64, usize, usize),
{
    let mut pos = start;
    while pos < end {
        let Some((tag, next_pos)) = read_pb_varint(buf, pos, end) else {
            break;
        };
        pos = next_pos;
        let field_num = tag >> 3;
        let wire_type = tag & 0x07;
        if field_num == 0 {
            break;
        }
        match wire_type {
            0 => {
                let Some((val, vp)) = read_pb_varint(buf, pos, end) else {
                    break;
                };
                pos = vp;
                on_field(field_num, wire_type, val, 0, 0);
            }
            1 => {
                if pos + 8 > end {
                    break;
                }
                let s = pos;
                pos += 8;
                on_field(field_num, wire_type, 0, s, pos);
            }
            2 => {
                let Some((len, lp)) = read_pb_varint(buf, pos, end) else {
                    break;
                };
                let len_usize = len as usize;
                let val_start = lp;
                let Some(val_end) = val_start.checked_add(len_usize) else {
                    break;
                };
                if val_end > end {
                    break;
                }
                pos = val_end;
                on_field(field_num, wire_type, 0, val_start, val_end);
            }
            5 => {
                if pos + 4 > end {
                    break;
                }
                let s = pos;
                pos += 4;
                on_field(field_num, wire_type, 0, s, pos);
            }
            _ => break,
        }
    }
}

fn parse_pb_duration_sec(buf: &[u8], start: usize, end: usize) -> Option<f64> {
    let mut seconds: i64 = 0;
    let mut nanos: i64 = 0;
    let mut has_field = false;
    walk_pb_fields(buf, start, end, |fn_num, wt, val, _, _| {
        if wt != 0 {
            return;
        }
        if fn_num == 1 {
            seconds = val as i64;
            has_field = true;
        } else if fn_num == 2 {
            nanos = val as i64;
            has_field = true;
        }
    });
    if !has_field {
        return None;
    }
    let sec_val = (seconds as f64) + (nanos as f64) / 1e9;
    if sec_val.is_finite() && sec_val >= 0.0 {
        Some(round_4(sec_val))
    } else {
        None
    }
}

fn slice_utf8_trimmed(buf: &[u8], start: usize, end: usize) -> String {
    String::from_utf8_lossy(&buf[start..end]).trim().to_string()
}

pub fn extract_step_meta_from_gen_metadata_blob(buf: &[u8]) -> Vec<StepMeta> {
    if buf.is_empty() {
        return Vec::new();
    }
    let mut steps: Vec<i64> = Vec::new();
    let mut raw_model = String::new();
    let mut label = String::new();
    let mut model_enum = String::new();
    let mut requested_model = String::new();
    let mut response_id = String::new();
    let mut ttft_sec: Option<f64> = None;
    let mut streaming_sec: Option<f64> = None;
    let mut parent_cascade_id = String::new();
    let mut root_cascade_id = String::new();
    let mut subagent_type = String::new();

    walk_pb_fields(buf, 0, buf.len(), |fn_num, wt, val, vs, ve| {
        if fn_num == 2 {
            if wt == 0 {
                if let Ok(iv) = i64::try_from(val) {
                    if iv >= 0 {
                        steps.push(iv);
                    }
                }
            } else if wt == 2 {
                let mut p = vs;
                while p < ve {
                    let Some((item_val, next_p)) = read_pb_varint(buf, p, ve) else {
                        break;
                    };
                    if let Ok(iv) = i64::try_from(item_val) {
                        if iv >= 0 {
                            steps.push(iv);
                        }
                    }
                    p = next_p;
                }
            }
        } else if fn_num == 1 && wt == 2 {
            walk_pb_fields(buf, vs, ve, |cfn, cwt, _cval, cvs, cve| {
                if cwt != 2 {
                    return;
                }
                match cfn {
                    4 => {
                        walk_pb_fields(buf, cvs, cve, |ufn, uwt, _uval, uvs, uve| {
                            if ufn == 7 && uwt == 2 {
                                let s = slice_utf8_trimmed(buf, uvs, uve);
                                if !s.is_empty() {
                                    response_id = s;
                                }
                            }
                        });
                    }
                    11 => {
                        if let Some(d) = parse_pb_duration_sec(buf, cvs, cve) {
                            ttft_sec = Some(d);
                        }
                    }
                    12 => {
                        if let Some(d) = parse_pb_duration_sec(buf, cvs, cve) {
                            streaming_sec = Some(d);
                        }
                    }
                    19 => {
                        let s = slice_utf8_trimmed(buf, cvs, cve);
                        if !s.is_empty() {
                            raw_model = s;
                        }
                    }
                    20 => {
                        let mut k = String::new();
                        let mut v = String::new();
                        walk_pb_fields(buf, cvs, cve, |kfn, kwt, _kval, kvs, kve| {
                            if kwt != 2 {
                                return;
                            }
                            if kfn == 1 {
                                k = slice_utf8_trimmed(buf, kvs, kve);
                            } else if kfn == 2 {
                                v = slice_utf8_trimmed(buf, kvs, kve);
                            }
                        });
                        if !v.is_empty() {
                            match k.as_str() {
                                "model_enum" => model_enum = v,
                                "requested_model" | "requested_model_id" => requested_model = v,
                                "parent_cascade_id" => parent_cascade_id = v,
                                "root_cascade_id" => root_cascade_id = v,
                                "subagent_type" => subagent_type = v,
                                _ => {}
                            }
                        }
                    }
                    21 => {
                        let s = slice_utf8_trimmed(buf, cvs, cve);
                        if !s.is_empty() {
                            label = s;
                        }
                    }
                    _ => {}
                }
            });
        }
    });

    if steps.is_empty() {
        return Vec::new();
    }

    let resolved_model = if !label.is_empty() {
        label.clone()
    } else if !raw_model.is_empty() {
        raw_model.clone()
    } else {
        model_enum.clone()
    };
    let resolved_exact_id = if !model_enum.is_empty() {
        model_enum.clone()
    } else {
        raw_model.clone()
    };
    let resolved_requested_model = if !requested_model.is_empty() {
        Some(requested_model)
    } else if !model_enum.is_empty() && !raw_model.is_empty() && model_enum != raw_model {
        Some(model_enum)
    } else {
        None
    };

    if resolved_model.is_empty()
        && resolved_exact_id.is_empty()
        && resolved_requested_model.is_none()
        && response_id.is_empty()
        && ttft_sec.is_none()
        && streaming_sec.is_none()
        && parent_cascade_id.is_empty()
        && root_cascade_id.is_empty()
    {
        return Vec::new();
    }

    steps
        .into_iter()
        .map(|step_index| StepMeta {
            step_index,
            model: resolved_model.clone(),
            raw_model: raw_model.clone(),
            model_label: label.clone(),
            model_exact_id: resolved_exact_id.clone(),
            requested_model: resolved_requested_model.clone(),
            response_id: response_id.clone(),
            ttft_sec,
            streaming_sec,
            parent_cascade_id: parent_cascade_id.clone(),
            root_cascade_id: root_cascade_id.clone(),
            subagent_type: subagent_type.clone(),
        })
        .collect()
}

pub fn extract_trajectory_blob_meta(buf: &[u8], self_cascade_id: &str) -> (String, String, String, String) {
    let mut parent_cascade_id = String::new();
    let mut root_cascade_id = String::new();
    let mut subagent_type = String::new();
    let mut subagent_role = String::new();
    if buf.is_empty() {
        return (parent_cascade_id, root_cascade_id, subagent_type, subagent_role);
    }
    let self_norm = self_cascade_id.trim().to_lowercase();

    walk_pb_fields(buf, 0, buf.len(), |fn_num, wt, _val, vs, ve| {
        if wt != 2 {
            return;
        }
        match fn_num {
            4 => {
                walk_pb_fields(buf, vs, ve, |cfn, cwt, _cval, cvs, cve| {
                    if cwt != 2 {
                        return;
                    }
                    let s = slice_utf8_trimmed(buf, cvs, cve);
                    if cfn == 1 && !s.is_empty() && s.len() < 64 {
                        subagent_type = s;
                    } else if cfn == 2 && !s.is_empty() && s.len() < 120 {
                        subagent_role = s;
                    }
                });
            }
            5 => {
                let s = slice_utf8_trimmed(buf, vs, ve);
                if UUID_RE.is_match(&s) && s.to_lowercase() != self_norm {
                    parent_cascade_id = s;
                }
            }
            6 => {
                let s = slice_utf8_trimmed(buf, vs, ve);
                if UUID_RE.is_match(&s) && s.to_lowercase() != self_norm {
                    root_cascade_id = s;
                }
            }
            _ => {}
        }
    });

    (parent_cascade_id, root_cascade_id, subagent_type, subagent_role)
}

fn build_sqlite_uri_with_query(db_path: &Path, query: &str) -> String {
    let normalized = db_path.to_string_lossy().replace('\\', "/");
    let mut encoded = String::with_capacity(normalized.len() + 16);
    for b in normalized.bytes() {
        match b {
            b' ' => encoded.push_str("%20"),
            b'#' => encoded.push_str("%23"),
            b'?' => encoded.push_str("%3F"),
            b'%' => encoded.push_str("%25"),
            _ => encoded.push(b as char),
        }
    }
    if encoded.starts_with("//") {
        format!("file://{}?{}", encoded, query)
    } else {
        format!("file:///{}?{}", encoded.trim_start_matches('/'), query)
    }
}

fn mtime_ms(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

struct DbFileSig {
    sig: String,
    db_size: u64,
    has_wal: bool,
    wal_size: u64,
    has_shm: bool,
}

fn get_db_file_cache_sig(db_path: &Path) -> Option<DbFileSig> {
    let st_db = fs::metadata(db_path).ok()?;
    if !st_db.is_file() {
        return None;
    }
    let wal_path = Path::new(&format!("{}-wal", db_path.display())).to_path_buf();
    let shm_path = Path::new(&format!("{}-shm", db_path.display())).to_path_buf();
    let mut has_wal = false;
    let mut wal_size = 0u64;
    let mut wal_mtime = 0u128;
    if let Ok(st_wal) = fs::metadata(&wal_path) {
        if st_wal.is_file() {
            has_wal = true;
            wal_size = st_wal.len();
            wal_mtime = mtime_ms(&st_wal);
        }
    }
    let has_shm = fs::metadata(&shm_path).map(|m| m.is_file()).unwrap_or(false);
    let sig = format!(
        "{}:{}:{}:{}:{}:{}",
        st_db.len(),
        mtime_ms(&st_db),
        if has_wal { 1 } else { 0 },
        wal_size,
        wal_mtime,
        if has_shm { 1 } else { 0 }
    );
    Some(DbFileSig {
        sig,
        db_size: st_db.len(),
        has_wal,
        wal_size,
        has_shm,
    })
}

impl ConversationDbCache {
    pub fn load(&mut self, db_path: &Path, self_cascade_id: &str) -> ConversationDbMeta {
        if !db_path.exists() {
            return ConversationDbMeta::default();
        }
        let Some(sig_info) = get_db_file_cache_sig(db_path) else {
            return ConversationDbMeta::default();
        };
        if sig_info.db_size == 0 {
            return ConversationDbMeta::default();
        }

        let cache_key = if cfg!(windows) {
            db_path.to_string_lossy().to_lowercase()
        } else {
            db_path.to_string_lossy().to_string()
        };

        if let Some(cached) = self.entries.get(&cache_key) {
            if cached.sig == sig_info.sig {
                return cached.value.clone();
            }
        }

        let target_uri = if !sig_info.has_wal || sig_info.wal_size == 0 {
            build_sqlite_uri_with_query(db_path, "immutable=1")
        } else if sig_info.has_shm {
            build_sqlite_uri_with_query(db_path, "mode=ro")
        } else {
            return ConversationDbMeta::default();
        };

        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;

        let Ok(conn) = Connection::open_with_flags(&target_uri, flags) else {
            return ConversationDbMeta::default();
        };

        let mut meta = ConversationDbMeta::default();

        if let Ok(mut stmt) = conn.prepare("SELECT data FROM gen_metadata") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0)) {
                for blob in rows.flatten() {
                    for item in extract_step_meta_from_gen_metadata_blob(&blob) {
                        if meta.parent_cascade_id.is_empty() && !item.parent_cascade_id.is_empty() {
                            meta.parent_cascade_id = item.parent_cascade_id.clone();
                        }
                        if meta.root_cascade_id.is_empty() && !item.root_cascade_id.is_empty() {
                            meta.root_cascade_id = item.root_cascade_id.clone();
                        }
                        if meta.subagent_type.is_empty() && !item.subagent_type.is_empty() {
                            meta.subagent_type = item.subagent_type.clone();
                        }
                        meta.step_meta_map.insert(item.step_index, item);
                    }
                }
            }
        }

        if let Ok(mut stmt) = conn.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 2") {
            if let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0)) {
                for blob in rows.flatten() {
                    let (p, r, st, sr) = extract_trajectory_blob_meta(&blob, self_cascade_id);
                    if meta.parent_cascade_id.is_empty() && !p.is_empty() {
                        meta.parent_cascade_id = p;
                    }
                    if meta.root_cascade_id.is_empty() && !r.is_empty() {
                        meta.root_cascade_id = r;
                    }
                    if meta.subagent_type.is_empty() && !st.is_empty() {
                        meta.subagent_type = st;
                    }
                    if meta.subagent_role.is_empty() && !sr.is_empty() {
                        meta.subagent_role = sr;
                    }
                }
            }
        }

        if self.entries.len() >= MAX_DB_CACHE && !self.entries.contains_key(&cache_key) {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        if !self.entries.contains_key(&cache_key) {
            self.order.push_back(cache_key.clone());
        }
        self.entries.insert(
            cache_key,
            DbCacheEntry {
                sig: sig_info.sig,
                value: meta.clone(),
            },
        );
        meta
    }
}
