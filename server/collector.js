'use strict';

/**
 * Antigravity Stats WebUI — 纯离线只读采集与聚合引擎
 *
 * 严格遵循零入侵约束：
 * 1. 对 ~/.gemini/antigravity 与 ~/.gemini/antigravity-cli 下所有文件严格只读（绝不写入、不创建备份、不隔离损坏文件）；
 * 2. 对会话 .db 使用 Node 内置 node:sqlite 只读模式（immutable=1 / mode=ro），零锁竞争；
 * 3. 零外网请求、零 CDP/Electron 探测；
 * 4. 唯一可写文件为本项目自身 data/custom-pricing.json（用户自定义模型单价）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('./vendor/meter-core');
const { safeReadJsonSync, safeWriteJsonSync } = require('./vendor/meter-storage');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const CUSTOM_PRICING_FILE = path.join(PROJECT_ROOT, 'data', 'custom-pricing.json');

const TRANSCRIPT_SKIP_DIRS = new Set(['steps', 'scratch', 'node_modules', '.git', 'artifacts', 'browser_sandbox']);
const ACTIVE_THRESHOLD_MS = 120 * 1000;
const IDLE_THRESHOLD_MS = 3600 * 1000;

let cachedNodeDatabaseSync;
function getNodeDatabaseSync() {
  if (cachedNodeDatabaseSync !== undefined) return cachedNodeDatabaseSync;
  try {
    cachedNodeDatabaseSync = require('node:sqlite').DatabaseSync || null;
  } catch {
    cachedNodeDatabaseSync = null;
  }
  return cachedNodeDatabaseSync;
}

// ---------- 目录解析 ----------

function parseExtraDirs(envVal) {
  if (!envVal || typeof envVal !== 'string') return [];
  return envVal
    .split(/[;,]/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => path.resolve(s));
}

function dedupePaths(paths = []) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (!p || typeof p !== 'string') continue;
    const resolved = path.resolve(p);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function resolveDataDirs(options = {}) {
  const home = options.homeDir || process.env.USERPROFILE || os.homedir();
  const agDir = path.resolve(options.agDir || process.env.AG_DIR || path.join(home, '.gemini', 'antigravity'));
  const agCliDir = path.resolve(options.agCliDir || process.env.AG_CLI_DIR || path.join(home, '.gemini', 'antigravity-cli'));
  const desktopDirs = dedupePaths([agDir, ...parseExtraDirs(process.env.AG_EXTRA_AG_DIRS)]);
  const cliDirs = dedupePaths([agCliDir, ...parseExtraDirs(process.env.AG_EXTRA_CLI_DIRS)]);
  return { home, agDir, agCliDir, desktopDirs, cliDirs };
}

function formatLocalDateKey(dt) {
  const d = dt instanceof Date ? dt : new Date(dt);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getLocalDateKeys(now = new Date(), daysCount = 7) {
  const keys = new Set();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let i = 0; i < daysCount; i++) {
    const d = new Date(base);
    d.setDate(base.getDate() - i);
    keys.add(formatLocalDateKey(d));
  }
  return keys;
}

function resolvePeriodMatch(period, dateKey, now = new Date(), weekKeys = null) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return false;
  if (period === 'all') return true;
  const todayKey = formatLocalDateKey(now);
  if (period === 'today') return dateKey === todayKey;
  if (period === 'month') return dateKey.slice(0, 7) === todayKey.slice(0, 7);
  if (period === 'week') {
    const set = weekKeys || getLocalDateKeys(now, 7);
    return set.has(dateKey);
  }
  return true;
}

// ---------- Protobuf & SQLite 只读解析 ----------

function buildSqliteUriWithQuery(dbPath, query) {
  const normalized = String(dbPath || '').replace(/\\/g, '/');
  const encoded = encodeURI(normalized).replace(/#/g, '%23').replace(/\?/g, '%3F');
  if (encoded.startsWith('//')) return `file://${encoded}?${query}`;
  return `file:///${encoded.replace(/^\/+/, '')}?${query}`;
}

function readPbVarint(buf, offset, end = buf.length) {
  let value = 0;
  let multiplier = 1;
  let pos = offset;
  while (pos < end && pos - offset < 10) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, next: pos };
    multiplier *= 128;
  }
  return null;
}

function walkPbFields(buf, start, end, onField) {
  let pos = start;
  while (pos < end) {
    const tagInfo = readPbVarint(buf, pos, end);
    if (!tagInfo) break;
    pos = tagInfo.next;
    const fieldNum = Math.floor(tagInfo.value / 8);
    const wireType = tagInfo.value % 8;
    if (fieldNum <= 0) break;
    if (wireType === 0) {
      const valInfo = readPbVarint(buf, pos, end);
      if (!valInfo) break;
      pos = valInfo.next;
      onField(fieldNum, wireType, valInfo.value, 0, 0);
    } else if (wireType === 1) {
      if (pos + 8 > end) break;
      pos += 8;
      onField(fieldNum, wireType, 0, pos - 8, pos);
    } else if (wireType === 2) {
      const lenInfo = readPbVarint(buf, pos, end);
      if (!lenInfo || lenInfo.value < 0) break;
      const valStart = lenInfo.next;
      const valEnd = valStart + lenInfo.value;
      if (valEnd > end) break;
      pos = valEnd;
      onField(fieldNum, wireType, 0, valStart, valEnd);
    } else if (wireType === 5) {
      if (pos + 4 > end) break;
      pos += 4;
      onField(fieldNum, wireType, 0, pos - 4, pos);
    } else {
      break;
    }
  }
}

function parsePbDurationSec(buf, start, end) {
  let seconds = 0;
  let nanos = 0;
  let hasField = false;
  walkPbFields(buf, start, end, (fn, wt, val) => {
    if (wt !== 0) return;
    if (fn === 1) { seconds = val; hasField = true; }
    else if (fn === 2) { nanos = val; hasField = true; }
  });
  if (!hasField) return null;
  const secVal = seconds + nanos / 1e9;
  return Number.isFinite(secVal) && secVal >= 0 ? Number(secVal.toFixed(4)) : null;
}

function extractStepMetaFromGenMetadataBlob(rawData) {
  if (!rawData || !rawData.length) return [];
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  const steps = [];
  let rawModel = '';
  let label = '';
  let modelEnum = '';
  let requestedModel = '';
  let responseId = '';
  let ttftSec = null;
  let streamingSec = null;
  let parentCascadeId = '';
  let rootCascadeId = '';
  let subagentType = '';

  walkPbFields(buf, 0, buf.length, (fn, wt, val, vs, ve) => {
    if (fn === 2) {
      if (wt === 0 && Number.isInteger(val) && val >= 0) {
        steps.push(val);
      } else if (wt === 2) {
        let p = vs;
        while (p < ve) {
          const item = readPbVarint(buf, p, ve);
          if (!item) break;
          if (Number.isInteger(item.value) && item.value >= 0) steps.push(item.value);
          p = item.next;
        }
      }
    } else if (fn === 1 && wt === 2) {
      walkPbFields(buf, vs, ve, (cfn, cwt, _cval, cvs, cve) => {
        if (cwt !== 2) return;
        if (cfn === 4) {
          walkPbFields(buf, cvs, cve, (ufn, uwt, _uval, uvs, uve) => {
            if (ufn === 7 && uwt === 2) {
              const str = buf.toString('utf8', uvs, uve).trim();
              if (str) responseId = str;
            }
          });
        } else if (cfn === 11) {
          const d = parsePbDurationSec(buf, cvs, cve);
          if (d !== null) ttftSec = d;
        } else if (cfn === 12) {
          const d = parsePbDurationSec(buf, cvs, cve);
          if (d !== null) streamingSec = d;
        } else if (cfn === 19) {
          const str = buf.toString('utf8', cvs, cve).trim();
          if (str) rawModel = str;
        } else if (cfn === 20) {
          let k = '';
          let v = '';
          walkPbFields(buf, cvs, cve, (kfn, kwt, _kval, kvs, kve) => {
            if (kwt !== 2) return;
            if (kfn === 1) k = buf.toString('utf8', kvs, kve).trim();
            else if (kfn === 2) v = buf.toString('utf8', kvs, kve).trim();
          });
          if (k === 'model_enum' && v) modelEnum = v;
          else if ((k === 'requested_model' || k === 'requested_model_id') && v) requestedModel = v;
          else if (k === 'parent_cascade_id' && v) parentCascadeId = v;
          else if (k === 'root_cascade_id' && v) rootCascadeId = v;
          else if (k === 'subagent_type' && v) subagentType = v;
        } else if (cfn === 21) {
          const str = buf.toString('utf8', cvs, cve).trim();
          if (str) label = str;
        }
      });
    }
  });

  const resolvedModel = label || rawModel || modelEnum;
  const resolvedExactId = modelEnum || rawModel || '';
  const resolvedRequestedModel = requestedModel || (modelEnum && rawModel && modelEnum !== rawModel ? modelEnum : '');
  if (!steps.length) return [];
  if (!resolvedModel && !resolvedExactId && !resolvedRequestedModel && !responseId && ttftSec === null && streamingSec === null && !parentCascadeId && !rootCascadeId) {
    return [];
  }
  return steps.map(stepIndex => ({
    stepIndex,
    model: resolvedModel,
    rawModel,
    modelLabel: label,
    modelExactId: resolvedExactId,
    ...(resolvedRequestedModel ? { requestedModel: resolvedRequestedModel } : {}),
    responseId,
    ttftSec,
    streamingSec,
    parentCascadeId,
    rootCascadeId,
    subagentType
  }));
}

function extractTrajectoryBlobMeta(rawData, selfCascadeId = '') {
  const out = { parentCascadeId: '', rootCascadeId: '', subagentType: '', subagentRole: '' };
  if (!rawData || !rawData.length) return out;
  const buf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
  const selfNorm = String(selfCascadeId || '').trim().toLowerCase();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  walkPbFields(buf, 0, buf.length, (fn, wt, _val, vs, ve) => {
    if (wt !== 2) return;
    if (fn === 4) {
      walkPbFields(buf, vs, ve, (cfn, cwt, _cval, cvs, cve) => {
        if (cwt !== 2) return;
        if (cfn === 1) {
          const s = buf.toString('utf8', cvs, cve).trim();
          if (s && s.length < 64) out.subagentType = s;
        } else if (cfn === 2) {
          const s = buf.toString('utf8', cvs, cve).trim();
          if (s && s.length < 120) out.subagentRole = s;
        }
      });
    } else if (fn === 5) {
      const s = buf.toString('utf8', vs, ve).trim();
      if (uuidRe.test(s) && s.toLowerCase() !== selfNorm) out.parentCascadeId = s;
    } else if (fn === 6) {
      const s = buf.toString('utf8', vs, ve).trim();
      if (uuidRe.test(s) && s.toLowerCase() !== selfNorm) out.rootCascadeId = s;
    }
  });
  return out;
}

const conversationDbMetaCache = new Map();
const MAX_DB_CACHE = 600;

function getDbFileCacheSig(dbPath) {
  try {
    const stDb = fs.statSync(dbPath);
    if (!stDb.isFile()) return null;
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    let hasWal = false;
    let walSize = 0;
    let walMtimeMs = 0;
    let hasShm = false;
    try {
      if (fs.existsSync(walPath)) {
        const stWal = fs.statSync(walPath);
        hasWal = stWal.isFile();
        walSize = stWal.size || 0;
        walMtimeMs = stWal.mtimeMs || 0;
      }
    } catch {}
    try {
      hasShm = fs.existsSync(shmPath) && fs.statSync(shmPath).isFile();
    } catch {}
    return {
      sig: `${stDb.size}:${stDb.mtimeMs}:${hasWal ? 1 : 0}:${walSize}:${walMtimeMs}:${hasShm ? 1 : 0}`,
      dbSize: stDb.size || 0,
      hasWal,
      walSize,
      hasShm
    };
  } catch {
    return null;
  }
}

function loadConversationDbMeta(dbPath, selfCascadeId = '') {
  const emptyRes = {
    stepMetaMap: new Map(),
    parentCascadeId: '',
    rootCascadeId: '',
    subagentType: '',
    subagentRole: '',
    readMode: 'skipped'
  };
  if (!dbPath || !fs.existsSync(dbPath)) return emptyRes;
  const DatabaseSync = getNodeDatabaseSync();
  if (!DatabaseSync) return emptyRes;
  const sigInfo = getDbFileCacheSig(dbPath);
  if (!sigInfo || !sigInfo.dbSize) return emptyRes;

  const cacheKey = process.platform === 'win32' ? dbPath.toLowerCase() : dbPath;
  const cached = conversationDbMetaCache.get(cacheKey);
  if (cached && cached.sig === sigInfo.sig) return cached.value;

  let targetUri = null;
  let readMode = 'immutable';
  if (!sigInfo.hasWal || sigInfo.walSize === 0) {
    targetUri = buildSqliteUriWithQuery(dbPath, 'immutable=1');
  } else if (sigInfo.hasShm) {
    targetUri = buildSqliteUriWithQuery(dbPath, 'mode=ro');
    readMode = 'mode_ro_wal';
  } else {
    return emptyRes;
  }

  const stepMetaMap = new Map();
  let parentCascadeId = '';
  let rootCascadeId = '';
  let subagentType = '';
  let subagentRole = '';
  let db = null;
  try {
    db = new DatabaseSync(targetUri, { readOnly: true });
    try {
      const rows = db.prepare('SELECT data FROM gen_metadata').all();
      for (const row of rows) {
        for (const item of extractStepMetaFromGenMetadataBlob(row?.data)) {
          if (!item || !Number.isInteger(item.stepIndex)) continue;
          stepMetaMap.set(item.stepIndex, item);
          if (!parentCascadeId && item.parentCascadeId) parentCascadeId = item.parentCascadeId;
          if (!rootCascadeId && item.rootCascadeId) rootCascadeId = item.rootCascadeId;
          if (!subagentType && item.subagentType) subagentType = item.subagentType;
        }
      }
    } catch {}
    try {
      const tmbRows = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 2').all();
      for (const row of tmbRows) {
        const tm = extractTrajectoryBlobMeta(row?.data, selfCascadeId);
        if (!parentCascadeId && tm.parentCascadeId) parentCascadeId = tm.parentCascadeId;
        if (!rootCascadeId && tm.rootCascadeId) rootCascadeId = tm.rootCascadeId;
        if (!subagentType && tm.subagentType) subagentType = tm.subagentType;
        if (!subagentRole && tm.subagentRole) subagentRole = tm.subagentRole;
      }
    } catch {}
  } catch {
    return emptyRes;
  } finally {
    if (db) { try { db.close(); } catch {} }
  }

  const value = { stepMetaMap, parentCascadeId, rootCascadeId, subagentType, subagentRole, readMode };
  if (conversationDbMetaCache.size >= MAX_DB_CACHE) {
    const oldest = conversationDbMetaCache.keys().next().value;
    if (oldest) conversationDbMetaCache.delete(oldest);
  }
  conversationDbMetaCache.set(cacheKey, { sig: sigInfo.sig, value });
  return value;
}

// ---------- 价格配置管理（只读上游缓存 + 本项目自定义覆盖） ----------

let pricingRevision = 1;
let loadedUpstreamPricingSig = '';
let loadedProjectPricingSig = '';
let projectCustomPricingMap = {};

function findUpstreamPricingCacheCandidates(agDir) {
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'AntigravityContextMeter'));
  }
  if (agDir) candidates.push(agDir);
  return dedupePaths(candidates);
}

function ensurePricingLoaded(agDir) {
  // 1. 只读加载原项目已缓存的动态价格表（不发任何网络请求）
  const dirs = findUpstreamPricingCacheCandidates(agDir);
  let dynPath = null;
  let upCustomPath = null;
  for (const d of dirs) {
    const p1 = path.join(d, 'pricing_catalog_cache.json');
    if (!dynPath && fs.existsSync(p1)) dynPath = p1;
    const p2 = path.join(d, 'custom_pricing.json');
    if (!upCustomPath && fs.existsSync(p2)) upCustomPath = p2;
  }

  let upSig = '';
  try {
    if (dynPath) {
      const st = fs.statSync(dynPath);
      upSig += `d:${dynPath}:${st.size}:${st.mtimeMs}|`;
    }
    if (upCustomPath) {
      const st = fs.statSync(upCustomPath);
      upSig += `u:${upCustomPath}:${st.size}:${st.mtimeMs}|`;
    }
  } catch {}

  if (upSig !== loadedUpstreamPricingSig) {
    loadedUpstreamPricingSig = upSig;
    let mergedDynamic = {};
    if (dynPath) {
      const r = safeReadJsonSync(dynPath, null, { quarantineCorrupt: false });
      if (r.ok && r.data && typeof r.data === 'object') {
        mergedDynamic = r.data.models && typeof r.data.models === 'object' ? { ...r.data.models } : {};
      }
    }
    if (upCustomPath) {
      const r = safeReadJsonSync(upCustomPath, null, { quarantineCorrupt: false });
      if (r.ok && r.data && typeof r.data === 'object') {
        const upMap = r.data.models && typeof r.data.models === 'object' ? r.data.models : r.data;
        mergedDynamic = { ...mergedDynamic, ...upMap };
      }
    }
    core.setDynamicPricingCatalog({ models: mergedDynamic, sources: ['local_readonly_cache'] });
    pricingRevision++;
  }

  // 2. 加载本项目自定义价格覆盖 data/custom-pricing.json（最高优先级）
  let projSig = 'missing';
  try {
    if (fs.existsSync(CUSTOM_PRICING_FILE)) {
      const st = fs.statSync(CUSTOM_PRICING_FILE);
      projSig = `${st.size}:${st.mtimeMs}`;
    }
  } catch {}

  if (projSig !== loadedProjectPricingSig) {
    loadedProjectPricingSig = projSig;
    if (fs.existsSync(CUSTOM_PRICING_FILE)) {
      const r = safeReadJsonSync(CUSTOM_PRICING_FILE, {}, { quarantineCorrupt: false });
      const raw = r.ok && r.data && typeof r.data === 'object' ? r.data : {};
      projectCustomPricingMap = raw.models && typeof raw.models === 'object' ? raw.models : raw;
    } else {
      projectCustomPricingMap = {};
    }
    core.setCustomPricingCatalog(projectCustomPricingMap);
    pricingRevision++;
  }
}

function sanitizePricingRuleInput(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const inp = Number(rule.inputPerMillion);
  const outp = Number(rule.outputPerMillion);
  const cache = rule.cacheReadPerMillion === undefined || rule.cacheReadPerMillion === null || rule.cacheReadPerMillion === ''
    ? Number((inp * 0.1).toFixed(4))
    : Number(rule.cacheReadPerMillion);
  if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(outp) || outp < 0 || !Number.isFinite(cache) || cache < 0) {
    return null;
  }
  const clean = {
    inputPerMillion: Number(inp.toFixed(6)),
    cacheReadPerMillion: Number(cache.toFixed(6)),
    outputPerMillion: Number(outp.toFixed(6))
  };
  if (rule.maxPromptTokens != null && Number(rule.maxPromptTokens) > 0) {
    clean.maxPromptTokens = Math.round(Number(rule.maxPromptTokens));
  }
  if (rule.minPromptTokens != null && Number(rule.minPromptTokens) > 0) {
    clean.minPromptTokens = Math.round(Number(rule.minPromptTokens));
  }
  return clean;
}

function saveCustomPricing(modelKey, rawRules) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  if (!cleanKey || cleanKey.length > 120 || /[\r\n]/.test(cleanKey)) {
    return { ok: false, error: '无效的模型标识' };
  }
  const list = Array.isArray(rawRules) ? rawRules : [rawRules];
  const normalized = list.map(sanitizePricingRuleInput).filter(Boolean);
  if (!normalized.length) {
    return { ok: false, error: '单价必须为大于等于 0 的有效数字' };
  }

  ensurePricingLoaded(resolveDataDirs().agDir);
  const next = { ...projectCustomPricingMap, [cleanKey]: normalized };
  const writeRes = safeWriteJsonSync(CUSTOM_PRICING_FILE, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    models: next
  });
  if (!writeRes.ok) {
    return { ok: false, error: writeRes.error || '保存自定义价格失败' };
  }
  projectCustomPricingMap = next;
  loadedProjectPricingSig = '';
  core.setCustomPricingCatalog(next);
  pricingRevision++;
  snapshotCache = null;
  return { ok: true, modelKey: cleanKey, rules: normalized, pricingRevision };
}

function deleteCustomPricing(modelKey) {
  const cleanKey = String(modelKey || '').trim().toLowerCase();
  ensurePricingLoaded(resolveDataDirs().agDir);
  if (!cleanKey) return { ok: false, error: '模型标识为空' };
  const next = { ...projectCustomPricingMap };
  delete next[cleanKey];
  const writeRes = safeWriteJsonSync(CUSTOM_PRICING_FILE, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    models: next
  });
  if (!writeRes.ok) return { ok: false, error: writeRes.error || '删除自定义价格失败' };
  projectCustomPricingMap = next;
  loadedProjectPricingSig = '';
  core.setCustomPricingCatalog(next);
  pricingRevision++;
  snapshotCache = null;
  return { ok: true, modelKey: cleanKey, pricingRevision };
}

function resetAllCustomPricing() {
  const writeRes = safeWriteJsonSync(CUSTOM_PRICING_FILE, {
    version: '1.0.0',
    updatedAt: new Date().toISOString(),
    models: {}
  });
  if (!writeRes.ok) return { ok: false, error: writeRes.error || '重置自定义价格失败' };
  projectCustomPricingMap = {};
  loadedProjectPricingSig = '';
  core.setCustomPricingCatalog({});
  pricingRevision++;
  snapshotCache = null;
  return { ok: true, pricingRevision };
}

// ---------- Transcript 解析与增量缓存 ----------

function parseEventDurSec(rawDur) {
  if (rawDur === undefined || rawDur === null) return null;
  if (typeof rawDur === 'number') return Number.isFinite(rawDur) && rawDur >= 0 ? Number(rawDur.toFixed(4)) : null;
  if (typeof rawDur === 'string') {
    const m = rawDur.trim().match(/^(\d+(?:\.\d+)?)\s*s$/i);
    if (m) return Number(Number(m[1]).toFixed(4));
    const n = Number(rawDur);
    if (Number.isFinite(n) && n >= 0) return Number(n.toFixed(4));
  } else if (typeof rawDur === 'object') {
    const sec = Number(rawDur.seconds || 0) + Number(rawDur.nanos || 0) / 1e9;
    if (Number.isFinite(sec) && sec >= 0) return Number(sec.toFixed(4));
  }
  return null;
}

function isStepFallbackCallId(callId, cascadeId) {
  if (!callId || !cascadeId) return false;
  return String(callId).startsWith(`${cascadeId}#`);
}

function extractWorkspaceFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const m1 = text.match(/Workspace(?:\s+root)?:\s*([^\r\n]+)/i);
  if (m1 && m1[1]) return m1[1].trim().replace(/^["'`]|["'`]$/g, '');
  const m2 = text.match(/file:\/\/\/([A-Za-z]:\/[^\s"')]+)/i);
  if (m2 && m2[1]) {
    try { return decodeURIComponent(m2[1]); } catch { return m2[1]; }
  }
  return null;
}

function parseTranscriptLineRecord(line, lineIdx, jobPath, brainMatch) {
  if (!line) return null;
  const cleanLine = line.charCodeAt(0) === 0xFEFF ? line.slice(1) : line;
  if (!cleanLine.trim()) return null;
  let event = null;
  try {
    event = JSON.parse(cleanLine);
  } catch {
    return null;
  }
  if (!event || typeof event !== 'object') return null;
  const createdAt = event.created_at || event.createdAt || null;
  const tsMs = createdAt ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;

  const cascadeId = String(event.cascadeId || (brainMatch ? brainMatch[1] : path.basename(jobPath, '.jsonl')));

  let titleHint = null;
  let cwdHint = null;
  let isUserTurn = false;
  if (event.type === 'USER_INPUT' || event.type === 'user' || event.role === 'user') {
    const rawUserTxt = typeof event.content === 'string'
      ? event.content
      : (typeof event.text === 'string' ? event.text : '');
    if (event.source !== 'SYSTEM_SDK') {
      isUserTurn = true;
      if (rawUserTxt) {
        const cleaned = core.sanitizeTurnPreviewText(rawUserTxt, 84);
        if (cleaned) titleHint = cleaned;
      }
    }
    if (!cwdHint && rawUserTxt) cwdHint = extractWorkspaceFromText(rawUserTxt);
  }
  if (!cwdHint && typeof event.cwd === 'string' && event.cwd.trim()) {
    cwdHint = event.cwd.trim();
  }

  let inp = 0, outp = 0, cap = 0, thinking = 0;
  if (event.input_tokens != null || event.output_tokens != null || event.cache_read_tokens != null) {
    inp = Number(event.input_tokens || 0) || 0;
    outp = Number(event.output_tokens || 0) || 0;
    cap = Number(event.cache_read_tokens || 0) || 0;
    thinking = Number(event.thinking_output_tokens || 0) || 0;
  } else if (event.chatModel?.usage) {
    const u = event.chatModel.usage;
    inp = Number(u.inputTokens || 0) || 0;
    outp = Number(u.outputTokens || 0) || 0;
    cap = Number(u.cacheReadTokens ?? u.cacheTokens ?? 0) || 0;
    thinking = Number(u.thinkingOutputTokens || 0) || 0;
  }

  const tot = inp + outp + cap;
  if (tot <= 0) {
    return {
      tot: 0,
      cascadeId,
      created_at: createdAt,
      timestamp: tsMs,
      ...(titleHint ? { titleHint } : {}),
      ...(cwdHint ? { cwdHint } : {}),
      ...(isUserTurn ? { isUserTurn: true } : {})
    };
  }

  const model = event.chatModel?.modelDisplayName || event.chatModel?.responseModel || event.chatModel?.model || event.model || event.modelId || '';
  const modelExactId = event.chatModel?.modelId || event.modelId || '';
  const modelLabel = event.chatModel?.modelDisplayName || '';
  const rawStep = event.step_index ?? event.stepIndex;
  const parsedStep = rawStep !== undefined && rawStep !== null && rawStep !== '' ? Number(rawStep) : NaN;
  const stepIndex = Number.isInteger(parsedStep) && parsedStep >= 0 ? parsedStep : null;
  const fallbackScope = (event.cascadeId || brainMatch) ? cascadeId : jobPath;
  const eventId = core.extractCallId(event, fallbackScope, stepIndex ?? lineIdx);
  const evTtft = parseEventDurSec(event.chatModel?.timeToFirstToken ?? event.ttftSec);
  const evStream = parseEventDurSec(event.chatModel?.streamingDuration ?? event.streamingSec);
  const evError = event.error ? String(event.error).slice(0, 200) : '';
  const evStatus = event.status === 'RUNNING' ? 'streaming' : 'final';

  return {
    eventId,
    cascadeId,
    stepIndex,
    eventType: event.type || null,
    model,
    ...(modelExactId ? { modelExactId } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(evTtft !== null ? { ttftSec: evTtft } : {}),
    ...(evStream !== null ? { streamingSec: evStream } : {}),
    ...(evError ? { error: evError } : {}),
    status: evStatus,
    inp,
    outp,
    cap,
    thinking,
    tot,
    created_at: createdAt,
    timestamp: tsMs,
    _hasExplicitId: !isStepFallbackCallId(eventId, cascadeId)
  };
}

function assignDeterministicStepEventId(rec, stepStateMap) {
  if (!rec || !(rec.tot > 0) || rec.stepIndex === null || rec._hasExplicitId) return rec;
  const normModel = String(core.normalizeModelId(rec.model) || rec.model || '').trim().toLowerCase();
  const tsMs = rec.timestamp;
  let list = stepStateMap.get(rec.stepIndex);
  let matchedPrev = null;

  if (list) {
    for (let i = list.length - 1; i >= 0; i--) {
      const prev = list[i];
      const exactSame =
        prev.normModel === normModel &&
        prev.inp === rec.inp &&
        prev.cap === rec.cap &&
        prev.out === rec.outp &&
        prev.created_at === rec.created_at;
      if (exactSame) { matchedPrev = prev; break; }
      const modelsCompat = !prev.normModel || !normModel || prev.normModel === normModel;
      const timeClose = Number.isFinite(tsMs) && Number.isFinite(prev.tsMs)
        ? Math.abs(tsMs - prev.tsMs) <= 120000
        : prev.created_at === rec.created_at;
      if (modelsCompat && timeClose) {
        if (prev.status === 'streaming') { matchedPrev = prev; break; }
        if (rec.status === 'final' && prev.inp === rec.inp && prev.cap === rec.cap && rec.outp >= prev.out && prev.created_at === rec.created_at) {
          matchedPrev = prev;
          break;
        }
      }
    }
  } else {
    list = [];
    stepStateMap.set(rec.stepIndex, list);
  }

  if (matchedPrev) {
    rec.eventId = matchedPrev.eventId;
    if (rec.tot >= matchedPrev.tot) {
      matchedPrev.inp = rec.inp;
      matchedPrev.cap = rec.cap;
      matchedPrev.out = rec.outp;
      matchedPrev.tot = rec.tot;
      matchedPrev.status = rec.status;
      matchedPrev.tsMs = tsMs;
      matchedPrev.created_at = rec.created_at;
    }
  } else {
    const occ = list.length + 1;
    const assignedId = occ === 1 ? `${rec.cascadeId}#${rec.stepIndex}` : `${rec.cascadeId}#${rec.stepIndex}@${occ}`;
    rec.eventId = assignedId;
    list.push({
      eventId: assignedId,
      normModel,
      inp: rec.inp,
      cap: rec.cap,
      out: rec.outp,
      tot: rec.tot,
      status: rec.status,
      tsMs,
      created_at: rec.created_at
    });
  }
  return rec;
}

const transcriptFileCache = new Map();

function readFdExactRange(fd, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function loadIncrementalTranscriptRecords(jobPath, st) {
  const cacheKey = process.platform === 'win32' ? jobPath.toLowerCase() : jobPath;
  const cached = transcriptFileCache.get(cacheKey);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { mode: 'cache-hit', records: cached.records, cachedEntry: cached };
  }

  const brainMatch = String(jobPath).match(/[\\/]brain[\\/]([^\\/]+)[\\/]/i);

  if (cached && st.size > cached.size && cached.parsedOffset <= st.size) {
    let fd = null;
    try {
      fd = fs.openSync(jobPath, 'r');
      const deltaLen = st.size - cached.parsedOffset;
      const chunkBuf = readFdExactRange(fd, cached.parsedOffset, deltaLen);
      const combined = (cached.remainder || '') + chunkBuf.toString('utf8');
      const lines = combined.split(/\r?\n/);
      const nextRemainder = combined.endsWith('\n') ? '' : (lines.pop() || '');
      let lineIdx = cached.nextLineIdx || 0;
      for (const line of lines) {
        const rec = parseTranscriptLineRecord(line, lineIdx++, jobPath, brainMatch);
        if (rec) {
          assignDeterministicStepEventId(rec, cached.stepStateMap);
          cached.records.push(rec);
        }
      }
      cached.size = st.size;
      cached.mtimeMs = st.mtimeMs;
      cached.parsedOffset = st.size;
      cached.remainder = nextRemainder;
      cached.nextLineIdx = lineIdx;
      cached.hasPendingDbMeta = true;
      return { mode: 'append', records: cached.records, cachedEntry: cached };
    } catch {
      // 回退全量重读
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    }
  }

  const content = fs.readFileSync(jobPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const remainder = content.endsWith('\n') ? '' : (lines.pop() || '');
  const records = [];
  const stepStateMap = new Map();
  let lineIdx = 0;
  for (const line of lines) {
    const rec = parseTranscriptLineRecord(line, lineIdx++, jobPath, brainMatch);
    if (rec) {
      assignDeterministicStepEventId(rec, stepStateMap);
      records.push(rec);
    }
  }
  const entry = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    parsedOffset: st.size,
    remainder,
    nextLineIdx: lineIdx,
    stepStateMap,
    records,
    hasPendingDbMeta: true
  };
  transcriptFileCache.set(cacheKey, entry);
  return { mode: 'full', records, cachedEntry: entry };
}

function needsDbEnrichment(rec) {
  if (!rec || !(rec.tot > 0)) return false;
  if (!rec.model || /^model_/i.test(rec.model)) return true;
  if (!rec.modelExactId || rec.ttftSec == null || rec.streamingSec == null) return true;
  return false;
}

function backfillFromConversationDb(records, convDir) {
  if (!Array.isArray(records) || !records.length || !convDir) return;
  const byCid = new Map();
  for (const rec of records) {
    if (!needsDbEnrichment(rec)) continue;
    if (!Number.isInteger(rec.stepIndex) || rec.stepIndex < 0) continue;
    const cid = String(rec.cascadeId || '').trim();
    if (!cid || /[/\\]|\.\./.test(cid)) continue;
    if (!byCid.has(cid)) byCid.set(cid, []);
    byCid.get(cid).push(rec);
  }
  for (const [cid, list] of byCid.entries()) {
    const dbMeta = loadConversationDbMeta(path.join(convDir, `${cid}.db`), cid);
    if (!dbMeta.stepMetaMap.size && !dbMeta.parentCascadeId) continue;
    for (const rec of list) {
      const recovered = dbMeta.stepMetaMap.get(rec.stepIndex);
      if (!recovered) continue;
      if (recovered.model && (!rec.model || (/^model_/i.test(rec.model) && recovered.model !== rec.model))) {
        rec.model = recovered.model;
      }
      if (!rec.modelExactId && recovered.modelExactId) rec.modelExactId = recovered.modelExactId;
      if (!rec.requestedModel && recovered.requestedModel) rec.requestedModel = recovered.requestedModel;
      const recoveredLabel = recovered.modelLabel || (recovered.model && /[A-Z\s()]/.test(recovered.model) ? recovered.model : '');
      if (!rec.modelLabel && recoveredLabel) rec.modelLabel = recoveredLabel;
      if (rec.ttftSec == null && recovered.ttftSec != null) rec.ttftSec = recovered.ttftSec;
      if (rec.streamingSec == null && recovered.streamingSec != null) rec.streamingSec = recovered.streamingSec;
      if (!rec.responseId && recovered.responseId) rec.responseId = recovered.responseId;
      if (!rec.parentCascadeId && (recovered.parentCascadeId || dbMeta.parentCascadeId)) {
        rec.parentCascadeId = recovered.parentCascadeId || dbMeta.parentCascadeId;
      }
      if (!rec.rootCascadeId && (recovered.rootCascadeId || dbMeta.rootCascadeId)) {
        rec.rootCascadeId = recovered.rootCascadeId || dbMeta.rootCascadeId;
      }
      if (!rec.subagentType && (recovered.subagentType || dbMeta.subagentType)) {
        rec.subagentType = recovered.subagentType || dbMeta.subagentType;
      }
    }
  }
}

function walkTranscriptJobs(desktopDirs, cliDirs) {
  const visitedRealDirs = new Set();
  const jobs = [];
  const walk = (dir, sourceName, depth, convDir) => {
    if (depth > 4) return;
    try {
      if (!fs.existsSync(dir)) return;
      const norm = path.resolve(dir);
      const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
      if (visitedRealDirs.has(key)) return;
      visitedRealDirs.add(key);

      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (TRANSCRIPT_SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth === 0) {
            const stdLog = path.join(fullPath, '.system_generated', 'logs', 'transcript.jsonl');
            const directLog = path.join(fullPath, 'transcript.jsonl');
            let matched = false;
            if (fs.existsSync(stdLog)) {
              jobs.push({ path: stdLog, source: sourceName, convDir, sessionId: entry.name });
              matched = true;
            }
            if (fs.existsSync(directLog)) {
              jobs.push({ path: directLog, source: sourceName, convDir, sessionId: entry.name });
              matched = true;
            }
            if (matched) continue;
          }
          walk(fullPath, sourceName, depth + 1, convDir);
        } else if (entry.name === 'transcript.jsonl') {
          const m = fullPath.match(/[\\/]brain[\\/]([^\\/]+)[\\/]/i);
          jobs.push({ path: fullPath, source: sourceName, convDir, sessionId: m ? m[1] : path.basename(path.dirname(fullPath)) });
        }
      }
    } catch {}
  };

  for (const d of desktopDirs) {
    walk(path.join(d, 'brain'), 'desktop', 0, path.join(d, 'conversations'));
  }
  for (const c of cliDirs) {
    walk(path.join(c, 'brain'), 'cli', 0, path.join(c, 'conversations'));
  }
  return jobs;
}

// ---------- 默认模型上下文参考上限 ----------

function inferDefaultContextLimit(modelStr) {
  const s = String(modelStr || '').toLowerCase();
  if (!s) return 200000;
  if (s.includes('gemini-4') || s.includes('gemini-3') || s.includes('gemini-2.5') || s.includes('neon') || s.includes('hydrogen') || s.includes('argon') || s.includes('carbon') || s.includes('flash')) {
    return 1000000;
  }
  if (s.includes('claude') || s.includes('opus') || s.includes('sonnet') || s.includes('haiku')) {
    return 200000;
  }
  if (s.includes('gpt-oss') || s.includes('gpt-4') || s.includes('gpt-5')) {
    return 128000;
  }
  return 200000;
}

// 精致非蓝紫语义模型色板（翠绿、暖琥珀、珊瑚橘、青瓷、暖金、绯红、沙褐、鼠尾草、暖灰）
const EDITORIAL_MODEL_PALETTE = [
  '#10b981', // Emerald
  '#f59e0b', // Amber
  '#f97316', // Orange
  '#14b8a6', // Teal
  '#eab308', // Gold
  '#f43f5e', // Rose
  '#84cc16', // Lime
  '#d97706', // Ochre
  '#a1a1aa', // Zinc
  '#22c55e', // Green
  '#fb7185', // Coral
];

function pickEditorialColor(key) {
  const s = String(key || 'unknown').toLowerCase();
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return EDITORIAL_MODEL_PALETTE[Math.abs(hash) % EDITORIAL_MODEL_PALETTE.length];
}

function parseEffortFromModel(callObj, label, modelKey) {
  const rawEffort = String(callObj?.effort || '').trim();
  if (rawEffort) {
    const low = rawEffort.toLowerCase();
    if (low === 'xhigh' || low === 'extrahigh') return 'XHigh';
    if (low === 'high') return 'High';
    if (low === 'medium' || low === 'med') return 'Medium';
    if (low === 'low') return 'Low';
    if (low === 'minimal') return 'Minimal';
    return rawEffort;
  }
  const part = String(modelKey || '').split(':')[1]?.toLowerCase() || '';
  if (part === 'xhigh' || part === 'extrahigh') return 'XHigh';
  if (part === 'high') return 'High';
  if (part === 'medium') return 'Medium';
  if (part === 'low') return 'Low';
  if (part === 'minimal') return 'Minimal';
  const m = String(label || '').match(/\((XHigh|High|Medium|Low|Minimal)\)/i);
  if (m) {
    const v = m[1].toLowerCase();
    if (v === 'xhigh') return 'XHigh';
    return v.charAt(0).toUpperCase() + v.slice(1);
  }
  return null;
}

function getModelDisplayMeta(callObj) {
  const isCheckpoint = String(callObj?.eventType || '').toUpperCase() === 'CHECKPOINT';
  const bucket = core.resolveModelUsageBucket(callObj, [], null);
  const rawKey = bucket.variantKey || core.UNATTRIBUTED_MODEL_KEY;
  if (isCheckpoint && (!bucket.isAttributed || rawKey === core.UNATTRIBUTED_MODEL_KEY)) {
    return {
      modelKey: '__checkpoint__',
      pricingKey: '__checkpoint__',
      label: '上下文压缩 (Checkpoint)',
      baseLabel: '上下文压缩',
      effort: 'System',
      color: '#a1a1aa',
      isAttributed: false,
      isCheckpoint: true
    };
  }
  const key = rawKey;
  const label = bucket.variantLabel || bucket.modelLabel || callObj.modelLabel || callObj.model || '未识别模型';
  const baseKey = bucket.modelKey || core.normalizeModelId(callObj.modelExactId || callObj.model || '') || key;
  const effort = parseEffortFromModel(callObj, label, key);
  const baseLabel = String(label).replace(/\s*\((XHigh|High|Medium|Low|Minimal)\)\s*$/i, '').trim() || label;
  const color = pickEditorialColor(key);
  return {
    modelKey: key,
    pricingKey: baseKey,
    label,
    baseLabel,
    effort,
    color,
    isAttributed: Boolean(bucket.isAttributed),
    isCheckpoint
  };
}

function computeCallRecordMetrics(raw) {
  const inp = Math.max(0, Number(raw.inputTokens ?? raw.input_tokens ?? raw.input ?? 0) || 0);
  const cache = Math.max(0, Number(raw.cacheReadTokens ?? raw.cacheTokens ?? raw.cache_read_tokens ?? raw.cached ?? 0) || 0);
  const outp = Math.max(0, Number(raw.outputTokens ?? raw.output_tokens ?? raw.output ?? 0) || 0);
  const thinking = Math.max(0, Number(raw.thinkingTokens ?? raw.thinking_output_tokens ?? 0) || 0);
  const total = Math.max(inp + cache + outp, Number(raw.totalTokens || 0) || 0);

  const ttftSec = (raw.ttftSec != null && Number.isFinite(Number(raw.ttftSec)) && Number(raw.ttftSec) >= 0)
    ? Number(Number(raw.ttftSec).toFixed(4))
    : null;
  const streamingSec = (raw.streamingSec != null && Number.isFinite(Number(raw.streamingSec)) && Number(raw.streamingSec) >= 0)
    ? Number(Number(raw.streamingSec).toFixed(4))
    : null;
  const rawDur = (raw.durationSec != null && Number.isFinite(Number(raw.durationSec)) && Number(raw.durationSec) > 0)
    ? Number(Number(raw.durationSec).toFixed(4))
    : null;
  const durationSec = rawDur !== null
    ? rawDur
    : ((ttftSec !== null && streamingSec !== null)
      ? Number((ttftSec + streamingSec).toFixed(4))
      : (streamingSec !== null && streamingSec > 0 ? streamingSec : (ttftSec !== null && ttftSec > 0 ? ttftSec : null)));

  const tps = (raw.tps != null && Number.isFinite(Number(raw.tps)) && Number(raw.tps) > 0)
    ? Number(Number(raw.tps).toFixed(1))
    : ((outp > 0 && durationSec !== null && durationSec > 0) ? Number((outp / durationSec).toFixed(1)) : null);

  const rowSpeed = core.resolveRequestRowSpeed({
    outputTokens: outp,
    ttftSec,
    streamingSec,
    durationSec,
    tps,
    streamingTps: raw.streamingTps,
    status: raw.status,
    outcomeStatus: raw.outcomeStatus
  });

  const streamingTps = rowSpeed.source === 'streaming'
    ? rowSpeed.speed
    : ((raw.streamingTps != null && Number.isFinite(Number(raw.streamingTps)) && Number(raw.streamingTps) > 0)
      ? Number(Number(raw.streamingTps).toFixed(1))
      : ((outp > 0 && streamingSec !== null && streamingSec > 0) ? Number((outp / streamingSec).toFixed(1)) : null));

  const totalInput = inp + cache;
  const cacheHitRate = totalInput > 0 ? Number(((cache / totalInput) * 100).toFixed(1)) : null;

  const modelMeta = getModelDisplayMeta(raw);
  const pricingProbe = {
    ...raw,
    model: raw.modelExactId || raw.model || modelMeta.pricingKey || modelMeta.modelKey,
    modelKey: core.normalizeModelId(raw.modelExactId || raw.model || modelMeta.pricingKey || ''),
    inputTokens: inp,
    cacheReadTokens: cache,
    cacheTokens: cache,
    outputTokens: outp,
    totalTokens: total
  };
  const costCalc = core.calculateRequestApiCost(pricingProbe);
  const isPriced = Boolean(costCalc && costCalc.isPriced);
  const costUSD = isPriced ? Number(Number(costCalc.costUSD || 0).toFixed(6)) : 0;

  const ts = Number(raw.timestamp || raw.updatedAt || (raw.created_at ? Date.parse(raw.created_at) : 0)) || 0;
  const date = (raw.date && /^\d{4}-\d{2}-\d{2}$/.test(raw.date))
    ? raw.date
    : (ts > 0 ? formatLocalDateKey(new Date(ts)) : null);

  return {
    callId: String(raw.callId || ''),
    responseId: raw.responseId || null,
    cascadeId: raw.cascadeId ? String(raw.cascadeId) : null,
    stepIndex: Number.isInteger(raw.stepIndex) ? raw.stepIndex : null,
    eventType: raw.eventType || null,
    isCheckpoint: Boolean(modelMeta.isCheckpoint),
    source: raw.source === 'cli' ? 'cli' : 'desktop',
    agentRole: raw.agentRole || (raw.parentCascadeId || raw.subagentType ? 'subagent' : 'main'),
    parentCascadeId: raw.parentCascadeId || null,
    subagentType: raw.subagentType || null,
    model: raw.model || raw.modelExactId || '',
    modelExactId: raw.modelExactId || null,
    modelLabel: modelMeta.label,
    baseModelLabel: modelMeta.baseLabel,
    effort: modelMeta.effort,
    modelKey: modelMeta.modelKey,
    pricingKey: costCalc?.modelKey || modelMeta.pricingKey || core.normalizeModelId(raw.modelExactId || raw.model || '') || modelMeta.modelKey,
    modelColor: modelMeta.color,
    inputTokens: inp,
    cacheReadTokens: cache,
    outputTokens: outp,
    thinkingTokens: thinking,
    totalTokens: total,
    cacheHitRate,
    costUSD,
    isPriced,
    ttftSec,
    streamingSec,
    durationSec,
    tps,
    streamingTps,
    effectiveSpeed: rowSpeed.speed ?? streamingTps ?? tps ?? null,
    speedSource: rowSpeed.source || null,
    isShortStream: Boolean(rowSpeed.isShortStream),
    status: raw.status === 'streaming' ? 'streaming' : (raw.error ? 'failed' : 'final'),
    error: raw.error ? String(raw.error).slice(0, 200) : null,
    date,
    created_at: raw.created_at || (ts > 0 ? new Date(ts).toISOString() : null),
    timestamp: ts
  };
}

function getModelQualityRank(m) {
  if (!m) return 0;
  const s = String(m).trim();
  if (!s) return 0;
  if (/^model_placeholder_/i.test(s)) return 1;
  if (/^model_/i.test(s)) return 2;
  if (/[A-Z\s()]/.test(s)) return 4;
  return 3;
}

// ---------- 全局快照扫描与缓存 ----------

let snapshotCache = null;
const SNAPSHOT_TTL_MS = 2500;

function readReadOnlyJson(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const res = safeReadJsonSync(filePath, null, { quarantineCorrupt: false });
  return res && res.ok && res.data && typeof res.data === 'object' ? res.data : null;
}

function buildFullSnapshot(options = {}) {
  const dirs = resolveDataDirs(options);
  ensurePricingLoaded(dirs.agDir);

  const nowMs = Date.now();
  if (
    !options.force &&
    snapshotCache &&
    snapshotCache.pricingRevision === pricingRevision &&
    (nowMs - snapshotCache.builtAtMs) < SNAPSHOT_TTL_MS
  ) {
    return snapshotCache;
  }

  const t0 = Date.now();
  const jobs = walkTranscriptJobs(dirs.desktopDirs, dirs.cliDirs);

  // 1. 扫描所有本地 transcript.jsonl（增量缓存 + 只读 .db 富化）
  const callById = new Map();
  const stepIndexMap = new Map(); // source:cid#stepIndex -> callId
  const sessionHints = new Map(); // source:cidLower -> meta

  for (const job of jobs) {
    try {
      const st = fs.statSync(job.path);
      const loaded = loadIncrementalTranscriptRecords(job.path, st);
      const records = loaded.records;
      if (loaded.mode !== 'cache-hit' || loaded.cachedEntry.hasPendingDbMeta !== false) {
        backfillFromConversationDb(records, job.convDir);
        loaded.cachedEntry.hasPendingDbMeta = records.some(needsDbEnrichment);
      }

      const cid = String(job.sessionId || '').trim();
      const cidLower = cid.toLowerCase();
      const sKey = `${job.source}:${cidLower}`;
      if (!sessionHints.has(sKey)) {
        sessionHints.set(sKey, {
          sessionId: cid,
          source: job.source,
          title: '',
          cwd: null,
          turnCount: 0,
          transcriptPath: job.path,
          convDir: job.convDir,
          fileMtimeMs: st.mtimeMs || 0
        });
      }
      const hint = sessionHints.get(sKey);
      if (st.mtimeMs > hint.fileMtimeMs) hint.fileMtimeMs = st.mtimeMs;

      for (const rec of records) {
        if (rec.titleHint && !hint.title) hint.title = rec.titleHint;
        if (rec.cwdHint && !hint.cwd) hint.cwd = rec.cwdHint;
        if (rec.isUserTurn) hint.turnCount++;
        if (!rec.tot || !rec.eventId) continue;

        const cidRec = rec.cascadeId || cid;
        const callObj = computeCallRecordMetrics({
          callId: rec.eventId,
          responseId: rec.responseId,
          cascadeId: cidRec,
          stepIndex: rec.stepIndex,
          eventType: rec.eventType,
          source: job.source,
          parentCascadeId: rec.parentCascadeId,
          subagentType: rec.subagentType,
          model: rec.model,
          modelExactId: rec.modelExactId,
          modelLabel: rec.modelLabel,
          inputTokens: rec.inp,
          cacheReadTokens: rec.cap,
          outputTokens: rec.outp,
          thinkingTokens: rec.thinking,
          totalTokens: rec.tot,
          ttftSec: rec.ttftSec,
          streamingSec: rec.streamingSec,
          status: rec.status,
          error: rec.error,
          created_at: rec.created_at,
          timestamp: rec.timestamp
        });

        const existing = callById.get(callObj.callId);
        if (existing) {
          const betterUsage =
            callObj.totalTokens > existing.totalTokens ||
            (callObj.totalTokens === existing.totalTokens && callObj.outputTokens > existing.outputTokens) ||
            (existing.status === 'streaming' && callObj.status === 'final' && callObj.totalTokens >= existing.totalTokens);
          if (betterUsage) {
            Object.assign(existing, {
              inputTokens: callObj.inputTokens,
              cacheReadTokens: callObj.cacheReadTokens,
              outputTokens: callObj.outputTokens,
              thinkingTokens: callObj.thinkingTokens,
              totalTokens: callObj.totalTokens,
              cacheHitRate: callObj.cacheHitRate,
              status: callObj.status,
              date: callObj.date || existing.date,
              created_at: callObj.created_at || existing.created_at,
              timestamp: callObj.timestamp || existing.timestamp
            });
          }
          if (getModelQualityRank(callObj.model) > getModelQualityRank(existing.model)) {
            existing.model = callObj.model;
            existing.modelExactId = callObj.modelExactId || existing.modelExactId;
            existing.modelLabel = callObj.modelLabel;
            existing.baseModelLabel = callObj.baseModelLabel;
            existing.effort = callObj.effort;
            existing.modelKey = callObj.modelKey;
            existing.pricingKey = callObj.pricingKey;
            existing.modelColor = callObj.modelColor;
          }
          if (existing.ttftSec == null && callObj.ttftSec != null) existing.ttftSec = callObj.ttftSec;
          if (existing.streamingSec == null && callObj.streamingSec != null) existing.streamingSec = callObj.streamingSec;
          if (existing.durationSec == null && callObj.durationSec != null) existing.durationSec = callObj.durationSec;
          if (existing.tps == null && callObj.tps != null) existing.tps = callObj.tps;
          if (existing.streamingTps == null && callObj.streamingTps != null) existing.streamingTps = callObj.streamingTps;
          if (existing.effectiveSpeed == null && callObj.effectiveSpeed != null) existing.effectiveSpeed = callObj.effectiveSpeed;
          if (betterUsage || callObj.isPriced) {
            const recalc = computeCallRecordMetrics(existing);
            existing.costUSD = recalc.costUSD;
            existing.isPriced = recalc.isPriced;
          }
        } else {
          callById.set(callObj.callId, callObj);
          if (callObj.cascadeId && Number.isInteger(callObj.stepIndex)) {
            const sk = `${callObj.source}:${callObj.cascadeId.toLowerCase()}#${callObj.stepIndex}`;
            if (!stepIndexMap.has(sk)) stepIndexMap.set(sk, callObj.callId);
          }
        }
      }
    } catch {}
  }

  // 2. 只读合并历史账本 pricing_ledger_v1.json（补回已被删除的会话与账本富化字段）
  const ledgerPath = path.join(dirs.agDir, 'pricing_ledger_v1.json');
  const ledger = readReadOnlyJson(ledgerPath);
  let ledgerMergedCount = 0;
  if (ledger && ledger.calls && typeof ledger.calls === 'object') {
    for (const [k, raw] of Object.entries(ledger.calls)) {
      if (!raw || typeof raw !== 'object') continue;
      if (String(k).startsWith('synthetic_') || raw.isSynthetic) continue;
      const cid = raw.cascadeId ? String(raw.cascadeId).trim() : '';
      const src = raw.source === 'cli' ? 'cli' : 'desktop';
      const stepIdx = Number.isInteger(raw.stepIndex) ? raw.stepIndex : null;
      const callId = String(raw.callId || k);

      let matched = callById.get(callId) || null;
      if (!matched && raw.responseId && callById.has(String(raw.responseId))) {
        matched = callById.get(String(raw.responseId));
      }
      if (!matched && cid && stepIdx !== null) {
        const sk = `${src}:${cid.toLowerCase()}#${stepIdx}`;
        const mappedId = stepIndexMap.get(sk);
        if (mappedId) matched = callById.get(mappedId) || null;
      }

      const normalized = computeCallRecordMetrics({ ...raw, callId, source: src });
      if (normalized.totalTokens <= 0 && !normalized.error) continue;

      if (matched) {
        // 用账本里更完整的模型/耗时信息补齐，不重复计次
        if (getModelQualityRank(normalized.model) > getModelQualityRank(matched.model)) {
          matched.model = normalized.model;
          matched.modelExactId = normalized.modelExactId || matched.modelExactId;
          matched.modelLabel = normalized.modelLabel;
          matched.baseModelLabel = normalized.baseModelLabel;
          matched.effort = normalized.effort;
          matched.modelKey = normalized.modelKey;
          matched.pricingKey = normalized.pricingKey;
          matched.modelColor = normalized.modelColor;
        }
        if (matched.ttftSec == null && normalized.ttftSec != null) matched.ttftSec = normalized.ttftSec;
        if (matched.streamingSec == null && normalized.streamingSec != null) matched.streamingSec = normalized.streamingSec;
        if (matched.durationSec == null && normalized.durationSec != null) matched.durationSec = normalized.durationSec;
        if (matched.tps == null && normalized.tps != null) matched.tps = normalized.tps;
        if (matched.streamingTps == null && normalized.streamingTps != null) matched.streamingTps = normalized.streamingTps;
        if (matched.effectiveSpeed == null && normalized.effectiveSpeed != null) matched.effectiveSpeed = normalized.effectiveSpeed;
        const recalc = computeCallRecordMetrics(matched);
        matched.costUSD = recalc.costUSD;
        matched.isPriced = recalc.isPriced;
      } else {
        callById.set(callId, normalized);
        ledgerMergedCount++;
        if (cid && stepIdx !== null) {
          const sk = `${src}:${cid.toLowerCase()}#${stepIdx}`;
          if (!stepIndexMap.has(sk)) stepIndexMap.set(sk, callId);
        }
      }
    }
  }

  // 3. 只读加载旧归档 token_usage_archive_v2.json / v1（保留已被彻底清理且不在账本里的历史按日差额）
  const archiveV2 = readReadOnlyJson(path.join(dirs.agDir, 'token_usage_archive_v2.json'));
  const archiveV1 = readReadOnlyJson(path.join(dirs.agDir, 'token_usage_archive_v1.json'));

  const allCalls = Array.from(callById.values()).sort((a, b) => {
    if (b.timestamp !== a.timestamp) return b.timestamp - a.timestamp;
    const sa = a.stepIndex ?? -1;
    const sb = b.stepIndex ?? -1;
    if (sb !== sa) return sb - sa;
    return b.callId.localeCompare(a.callId);
  });

  // 4. 聚合历史归档差额（按日、按来源）
  const callsDailyBySource = { desktop: {}, cli: {} };
  for (const c of allCalls) {
    if (!c.date || c.totalTokens <= 0) continue;
    const bucket = callsDailyBySource[c.source] || callsDailyBySource.desktop;
    if (!bucket[c.date]) bucket[c.date] = { total: 0, input: 0, cache: 0, output: 0, thinking: 0, calls: 0, costUSD: 0 };
    bucket[c.date].total += c.totalTokens;
    bucket[c.date].input += c.inputTokens;
    bucket[c.date].cache += c.cacheReadTokens;
    bucket[c.date].output += c.outputTokens;
    bucket[c.date].thinking += c.thinkingTokens;
    bucket[c.date].calls += 1;
    bucket[c.date].costUSD += c.costUSD;
  }

  const archivedSupplementBySource = { desktop: {}, cli: {}, legacy: {} };
  const addSupplement = (srcMap, dateKey, archRec, liveRec) => {
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !archRec) return;
    const archTot = Number(archRec.total) || 0;
    const liveTot = Number(liveRec?.total) || 0;
    const diffTot = Math.max(0, archTot - liveTot);
    if (diffTot <= 0) return;
    srcMap[dateKey] = {
      total: diffTot,
      input: Math.max(0, (Number(archRec.input) || 0) - (Number(liveRec?.input) || 0)),
      cache: Math.max(0, (Number(archRec.cache) || 0) - (Number(liveRec?.cache) || 0)),
      output: Math.max(0, (Number(archRec.output) || 0) - (Number(liveRec?.output) || 0)),
      calls: Math.max(0, (Number(archRec.steps ?? archRec.conversations) || 0) - (Number(liveRec?.calls) || 0))
    };
  };

  if (archiveV2?.dailyMapBySource) {
    for (const [dk, rec] of Object.entries(archiveV2.dailyMapBySource.desktop || {})) {
      addSupplement(archivedSupplementBySource.desktop, dk, rec, callsDailyBySource.desktop[dk]);
    }
    for (const [dk, rec] of Object.entries(archiveV2.dailyMapBySource.cli || {})) {
      addSupplement(archivedSupplementBySource.cli, dk, rec, callsDailyBySource.cli[dk]);
    }
    for (const [dk, rec] of Object.entries(archiveV2.dailyMapBySource.legacyUnallocated || {})) {
      if (!dk || !/^\d{4}-\d{2}-\d{2}$/.test(dk) || !rec || !(Number(rec.total) > 0)) continue;
      archivedSupplementBySource.legacy[dk] = {
        total: Number(rec.total) || 0,
        input: Number(rec.input) || 0,
        cache: Number(rec.cache) || 0,
        output: Number(rec.output) || 0,
        calls: Number(rec.steps ?? rec.conversations) || 0
      };
    }
  } else if (archiveV1?.dailyMap) {
    for (const [dk, rec] of Object.entries(archiveV1.dailyMap)) {
      const liveDesk = callsDailyBySource.desktop[dk];
      const liveCli = callsDailyBySource.cli[dk];
      const liveCombined = {
        total: (liveDesk?.total || 0) + (liveCli?.total || 0),
        input: (liveDesk?.input || 0) + (liveCli?.input || 0),
        cache: (liveDesk?.cache || 0) + (liveCli?.cache || 0),
        output: (liveDesk?.output || 0) + (liveCli?.output || 0),
        calls: (liveDesk?.calls || 0) + (liveCli?.calls || 0)
      };
      addSupplement(archivedSupplementBySource.legacy, dk, rec, liveCombined);
    }
  }

  // 5. 构建会话列表聚合（Desktop + CLI 全量合并）
  const callsBySession = new Map();
  for (const c of allCalls) {
    if (!c.cascadeId) continue;
    const key = `${c.source}:${c.cascadeId.toLowerCase()}`;
    if (!callsBySession.has(key)) callsBySession.set(key, []);
    callsBySession.get(key).push(c);
  }

  const allSessionKeys = new Set([...sessionHints.keys(), ...callsBySession.keys()]);
  const sessions = [];
  for (const sKey of allSessionKeys) {
    const hint = sessionHints.get(sKey) || null;
    const list = (callsBySession.get(sKey) || []).slice().sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      return (a.stepIndex ?? 0) - (b.stepIndex ?? 0);
    });
    const first = list[0];
    const sid = hint?.sessionId || first?.cascadeId || sKey.split(':').slice(1).join(':');
    const src = hint?.source || first?.source || 'desktop';
    if (!list.length && !hint) continue;

    let sumTokens = 0, sumInput = 0, sumCache = 0, sumOutput = 0, sumThinking = 0, sumCost = 0;
    let lastActiveMs = hint?.fileMtimeMs || 0;
    let subagentCallCount = 0;
    const speedVals = [];
    for (const c of list) {
      sumTokens += c.totalTokens;
      sumInput += c.inputTokens;
      sumCache += c.cacheReadTokens;
      sumOutput += c.outputTokens;
      sumThinking += c.thinkingTokens;
      sumCost += c.costUSD;
      if (c.timestamp > lastActiveMs) lastActiveMs = c.timestamp;
      if (c.agentRole === 'subagent') subagentCallCount++;
      if (c.effectiveSpeed != null && c.effectiveSpeed > 0 && !c.isShortStream && c.effectiveSpeed <= 2500 && core.isValidSpeedSample(c)) {
        speedVals.push(c.effectiveSpeed);
      }
    }

    const mainCalls = list.filter(c => c.agentRole !== 'subagent');
    const latestCall = mainCalls.length ? mainCalls[mainCalls.length - 1] : (list[list.length - 1] || null);
    const contextUsedTokens = latestCall
      ? (latestCall.inputTokens + latestCall.cacheReadTokens + latestCall.outputTokens)
      : 0;
    const model = latestCall?.model || latestCall?.modelExactId || '';
    const modelLabel = latestCall?.modelLabel || model || '未知模型';
    const modelKey = latestCall?.modelKey || 'unknown';
    const pricingKey = latestCall?.pricingKey || modelKey;
    const modelColor = latestCall?.modelColor || '#10b981';
    const defaultContextLimit = inferDefaultContextLimit(modelLabel || model);
    const contextPercent = defaultContextLimit > 0
      ? Number(Math.min(999, (contextUsedTokens / defaultContextLimit) * 100).toFixed(1))
      : null;

    const cacheDenom = sumInput + sumCache;
    const cacheHitRate = cacheDenom > 0 ? Number(((sumCache / cacheDenom) * 100).toFixed(1)) : null;

    let status = 'stale';
    if (lastActiveMs > 0) {
      const age = Math.max(0, nowMs - lastActiveMs);
      if (age <= ACTIVE_THRESHOLD_MS) status = 'active';
      else if (age <= IDLE_THRESHOLD_MS) status = 'idle';
    }

    const avgTps = speedVals.length
      ? Number((speedVals.reduce((a, b) => a + b, 0) / speedVals.length).toFixed(1))
      : null;

    sessions.push({
      sessionId: sid,
      shortId: sid.slice(0, 8),
      source: src,
      title: hint?.title || '',
      cwd: hint?.cwd || null,
      hasTranscript: Boolean(hint?.transcriptPath),
      model,
      modelKey,
      pricingKey,
      modelLabel,
      modelColor,
      contextUsedTokens,
      defaultContextLimit,
      contextRemainingTokens: Math.max(0, defaultContextLimit - contextUsedTokens),
      contextPercent,
      totalTokens: sumTokens,
      inputTokens: sumInput,
      cacheReadTokens: sumCache,
      outputTokens: sumOutput,
      thinkingTokens: sumThinking,
      cacheHitRate,
      turnCount: hint?.turnCount || Math.max(1, Math.round(mainCalls.length / 2)),
      callCount: list.length,
      subagentCallCount,
      latestTps: latestCall?.effectiveSpeed ?? null,
      latestTtftSec: latestCall?.ttftSec ?? null,
      avgTps,
      costUSD: Number(sumCost.toFixed(4)),
      status,
      lastActiveMs,
      lastActiveAt: lastActiveMs > 0 ? new Date(lastActiveMs).toISOString() : null
    });
  }

  sessions.sort((a, b) => b.lastActiveMs - a.lastActiveMs);

  snapshotCache = {
    builtAtMs: Date.now(),
    buildDurationMs: Date.now() - t0,
    pricingRevision,
    dirs,
    transcriptCount: jobs.length,
    desktopTranscriptCount: jobs.filter(j => j.source === 'desktop').length,
    cliTranscriptCount: jobs.filter(j => j.source === 'cli').length,
    hasLedger: Boolean(ledger),
    ledgerMergedCount,
    hasArchiveV2: Boolean(archiveV2),
    allCalls,
    sessions,
    sessionHints,
    archivedSupplementBySource
  };
  return snapshotCache;
}

// ---------- API 业务查询 ----------

function getHealth(options = {}) {
  const snap = buildFullSnapshot(options);
  return {
    ok: true,
    readOnly: true,
    offlineOnly: true,
    nodeVersion: process.version,
    sqliteAvailable: Boolean(getNodeDatabaseSync()),
    pricingRevision: snap.pricingRevision,
    buildDurationMs: snap.buildDurationMs,
    builtAt: new Date(snap.builtAtMs).toISOString(),
    sources: {
      agDir: snap.dirs.agDir,
      agDirExists: fs.existsSync(snap.dirs.agDir),
      agCliDir: snap.dirs.agCliDir,
      agCliDirExists: fs.existsSync(snap.dirs.agCliDir),
      desktopTranscripts: snap.desktopTranscriptCount,
      cliTranscripts: snap.cliTranscriptCount,
      hasLedger: snap.hasLedger,
      ledgerOnlyCalls: snap.ledgerMergedCount,
      hasArchiveV2: snap.hasArchiveV2,
      totalSessions: snap.sessions.length,
      totalCalls: snap.allCalls.length
    }
  };
}

function getOverview({ period = 'all', source = 'all', force = false } = {}) {
  const snap = buildFullSnapshot({ force });
  const validPeriod = ['today', 'week', 'month', 'all'].includes(period) ? period : 'all';
  const validSource = ['all', 'desktop', 'cli'].includes(source) ? source : 'all';
  const now = new Date();
  const weekKeys = getLocalDateKeys(now, 7);

  // 过滤来源的调用（用于全历史热力图 & 周期统计）
  const sourceCalls = validSource === 'all'
    ? snap.allCalls
    : snap.allCalls.filter(c => c.source === validSource);

  // 构建全历史按日聚合（热力图始终展示全量日期分布）
  const fullDailyMap = new Map();
  const addDaily = (dk, { total = 0, input = 0, cache = 0, output = 0, thinking = 0, calls = 0, costUSD = 0 }) => {
    if (!dk || !/^\d{4}-\d{2}-\d{2}$/.test(dk)) return;
    let rec = fullDailyMap.get(dk);
    if (!rec) {
      rec = { date: dk, total: 0, input: 0, cache: 0, output: 0, thinking: 0, calls: 0, costUSD: 0 };
      fullDailyMap.set(dk, rec);
    }
    rec.total += total;
    rec.input += input;
    rec.cache += cache;
    rec.output += output;
    rec.thinking += thinking;
    rec.calls += calls;
    rec.costUSD += costUSD;
  };

  for (const c of sourceCalls) {
    if (!c.date || c.totalTokens <= 0) continue;
    addDaily(c.date, {
      total: c.totalTokens,
      input: c.inputTokens,
      cache: c.cacheReadTokens,
      output: c.outputTokens,
      thinking: c.thinkingTokens,
      calls: 1,
      costUSD: c.costUSD
    });
  }

  // 合并旧归档补齐的历史差额（保持与原看板口径一致）
  const supSources = validSource === 'all'
    ? ['desktop', 'cli', 'legacy']
    : [validSource];
  for (const ss of supSources) {
    const map = snap.archivedSupplementBySource[ss] || {};
    for (const [dk, rec] of Object.entries(map)) {
      addDaily(dk, {
        total: rec.total,
        input: rec.input,
        cache: rec.cache,
        output: rec.output,
        calls: rec.calls,
        costUSD: 0
      });
    }
  }

  const allDailySorted = Array.from(fullDailyMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(d => {
      const denom = d.input + d.cache;
      return {
        ...d,
        costUSD: Number(d.costUSD.toFixed(4)),
        cacheHitRate: denom > 0 ? Number(((d.cache / denom) * 100).toFixed(1)) : 0
      };
    });

  // 周期内每日序列与总计
  const periodDaily = allDailySorted.filter(d => resolvePeriodMatch(validPeriod, d.date, now, weekKeys));
  const periodCalls = sourceCalls.filter(c => resolvePeriodMatch(validPeriod, c.date, now, weekKeys));

  let totalTokens = 0, inputTokens = 0, cacheTokens = 0, outputTokens = 0, thinkingTokens = 0, callCount = 0;
  for (const d of periodDaily) {
    totalTokens += d.total;
    inputTokens += d.input;
    cacheTokens += d.cache;
    outputTokens += d.output;
    thinkingTokens += d.thinking;
    callCount += d.calls;
  }

  let estimatedCostUSD = 0;
  let pricedCalls = 0;
  let unpricedCalls = 0;
  const sessionIdSet = new Set();
  const modelMap = new Map();
  const allTps = [];
  const allTtft = [];
  const speedDistribution = [];

  for (const c of periodCalls) {
    if (c.cascadeId) sessionIdSet.add(c.cascadeId.toLowerCase());
    if (c.isPriced) {
      pricedCalls++;
      estimatedCostUSD += c.costUSD;
    } else if (c.totalTokens > 0) {
      unpricedCalls++;
    }

    const mKey = c.modelKey || 'unknown';
    let m = modelMap.get(mKey);
    if (!m) {
      m = {
        modelKey: mKey,
        pricingKey: c.pricingKey || mKey,
        label: c.modelLabel || c.model || '未识别模型',
        color: c.modelColor || '#10b981',
        calls: 0,
        totalTokens: 0,
        inputTokens: 0,
        cacheTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUSD: 0,
        pricedCalls: 0,
        tpsList: [],
        ttftList: []
      };
      modelMap.set(mKey, m);
    }
    m.calls += 1;
    m.totalTokens += c.totalTokens;
    m.inputTokens += c.inputTokens;
    m.cacheTokens += c.cacheReadTokens;
    m.outputTokens += c.outputTokens;
    m.thinkingTokens += c.thinkingTokens;
    if (c.isPriced) {
      m.costUSD += c.costUSD;
      m.pricedCalls += 1;
    }

    const validSpeed = c.effectiveSpeed != null && c.effectiveSpeed > 0 && !c.isShortStream && c.effectiveSpeed <= 2500 && core.isValidSpeedSample(c);
    if (validSpeed) {
      allTps.push(c.effectiveSpeed);
      m.tpsList.push(c.effectiveSpeed);
    }
    if (c.ttftSec != null && c.ttftSec >= 0 && c.ttftSec < 600) {
      allTtft.push(c.ttftSec);
      m.ttftList.push(c.ttftSec);
    }
    if (validSpeed && c.ttftSec != null && speedDistribution.length < 250) {
      speedDistribution.push({
        modelKey: mKey,
        label: m.label,
        color: m.color,
        ttftSec: Number(c.ttftSec.toFixed(2)),
        tps: Number(c.effectiveSpeed.toFixed(1)),
        outputTokens: c.outputTokens,
        timestamp: c.timestamp,
        createdAt: c.created_at
      });
    }
  }

  const avg = (arr) => arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null;
  const median = (arr) => {
    const v = core.computeMedian(arr);
    return v != null ? Number(v.toFixed(2)) : null;
  };

  const modelTotalTok = Array.from(modelMap.values()).reduce((s, m) => s + m.totalTokens, 0);
  const modelBreakdown = Array.from(modelMap.values())
    .map(m => {
      const denom = m.inputTokens + m.cacheTokens;
      return {
        modelKey: m.modelKey,
        pricingKey: m.pricingKey,
        label: m.label,
        color: m.color,
        calls: m.calls,
        totalTokens: m.totalTokens,
        inputTokens: m.inputTokens,
        cacheTokens: m.cacheTokens,
        outputTokens: m.outputTokens,
        thinkingTokens: m.thinkingTokens,
        cacheHitRate: denom > 0 ? Number(((m.cacheTokens / denom) * 100).toFixed(1)) : 0,
        costUSD: Number(m.costUSD.toFixed(4)),
        isPriced: m.pricedCalls > 0,
        avgTps: avg(m.tpsList),
        medianTps: median(m.tpsList),
        avgTtftSec: avg(m.ttftList),
        medianTtftSec: median(m.ttftList),
        speedSamples: m.tpsList.length,
        sharePct: modelTotalTok > 0 ? Number(((m.totalTokens / modelTotalTok) * 100).toFixed(1)) : 0
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const cacheDenom = inputTokens + cacheTokens;
  const cacheHitRate = cacheDenom > 0 ? Number(((cacheTokens / cacheDenom) * 100).toFixed(1)) : 0;

  // 各来源在当前周期的对比汇总
  const sourceTotals = { desktop: 0, cli: 0, legacy: 0 };
  for (const c of snap.allCalls) {
    if (!resolvePeriodMatch(validPeriod, c.date, now, weekKeys)) continue;
    if (c.source === 'cli') sourceTotals.cli += c.totalTokens;
    else sourceTotals.desktop += c.totalTokens;
  }
  for (const [dk, r] of Object.entries(snap.archivedSupplementBySource.desktop || {})) {
    if (resolvePeriodMatch(validPeriod, dk, now, weekKeys)) sourceTotals.desktop += r.total;
  }
  for (const [dk, r] of Object.entries(snap.archivedSupplementBySource.cli || {})) {
    if (resolvePeriodMatch(validPeriod, dk, now, weekKeys)) sourceTotals.cli += r.total;
  }
  for (const [dk, r] of Object.entries(snap.archivedSupplementBySource.legacy || {})) {
    if (resolvePeriodMatch(validPeriod, dk, now, weekKeys)) sourceTotals.legacy += r.total;
  }

  return {
    ok: true,
    period: validPeriod,
    source: validSource,
    updatedAt: new Date(snap.builtAtMs).toISOString(),
    pricingRevision: snap.pricingRevision,
    kpis: {
      totalTokens,
      inputTokens,
      cacheTokens,
      outputTokens,
      thinkingTokens,
      callCount,
      sessionCount: sessionIdSet.size,
      activeDays: periodDaily.length,
      cacheHitRate,
      estimatedCostUSD: Number(estimatedCostUSD.toFixed(4)),
      pricedCalls,
      unpricedCalls,
      avgTps: avg(allTps),
      medianTps: median(allTps),
      avgTtftSec: avg(allTtft),
      medianTtftSec: median(allTtft),
      speedSamples: allTps.length
    },
    sourceTotals,
    dailySeries: periodDaily,
    heatmapData: allDailySorted,
    modelBreakdown,
    speedDistribution
  };
}

function getSessions({ source = 'all', status = 'all', q = '', sort = 'active', force = false } = {}) {
  const snap = buildFullSnapshot({ force });
  const validSource = ['all', 'desktop', 'cli'].includes(source) ? source : 'all';
  const validStatus = ['all', 'active', 'idle', 'stale'].includes(status) ? status : 'all';
  const query = String(q || '').trim().toLowerCase();

  let list = snap.sessions;
  if (validSource !== 'all') list = list.filter(s => s.source === validSource);
  if (validStatus !== 'all') list = list.filter(s => s.status === validStatus);
  if (query) {
    list = list.filter(s =>
      s.sessionId.toLowerCase().includes(query) ||
      (s.title && s.title.toLowerCase().includes(query)) ||
      (s.modelLabel && s.modelLabel.toLowerCase().includes(query)) ||
      (s.cwd && s.cwd.toLowerCase().includes(query))
    );
  }

  const sorted = list.slice();
  if (sort === 'context') sorted.sort((a, b) => b.contextUsedTokens - a.contextUsedTokens);
  else if (sort === 'tokens') sorted.sort((a, b) => b.totalTokens - a.totalTokens);
  else if (sort === 'calls') sorted.sort((a, b) => b.callCount - a.callCount);
  else if (sort === 'cost') sorted.sort((a, b) => b.costUSD - a.costUSD);
  else sorted.sort((a, b) => b.lastActiveMs - a.lastActiveMs);

  return {
    ok: true,
    updatedAt: new Date(snap.builtAtMs).toISOString(),
    totalCount: snap.sessions.length,
    filteredCount: sorted.length,
    activeCount: snap.sessions.filter(s => s.status === 'active').length,
    idleCount: snap.sessions.filter(s => s.status === 'idle').length,
    sessions: sorted
  };
}

// ---------- 单会话深度上下文时间线与 Turn 拆解 ----------

function parseSingleSessionTranscript(transcriptPath, cascadeId, convDir, sourceName) {
  const turns = [];
  const calls = [];
  const subagentLinks = [];
  const rawSteps = [];
  const uuidExtractRe = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { turns, calls, subagentLinks, rawSteps, dbMeta: null };
  }
  let content = '';
  try { content = fs.readFileSync(transcriptPath, 'utf8'); } catch { return { turns, calls, subagentLinks, rawSteps, dbMeta: null }; }

  const dbMeta = convDir ? loadConversationDbMeta(path.join(convDir, `${cascadeId}.db`), cascadeId) : null;
  const lines = content.split(/\r?\n/);
  const explicitUserTurns = [];
  const fallbackUserTurns = [];
  const pendingInvokes = [];
  const parsedEvents = [];
  const stepUsageCounts = new Map();
  const lastStepUsageByStep = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let event = null;
    try { event = JSON.parse(line); } catch { continue; }
    const parsedIdx = parsedEvents.length;
    parsedEvents.push({ event, lineIdx: i, _skip: false });

    const rawS = event.step_index ?? event.stepIndex;
    const ps = rawS !== undefined && rawS !== null && rawS !== '' ? Number(rawS) : NaN;
    const si = Number.isInteger(ps) && ps >= 0 ? ps : null;
    if (si !== null && !(event.type === 'USER_INPUT' || event.type === 'user' || event.role === 'user')) {
      const evU = event.chatModel?.usage || null;
      const evInp = event.input_tokens != null ? Number(event.input_tokens || 0) : (evU?.inputTokens != null ? Number(evU.inputTokens || 0) : null);
      const evOut = event.output_tokens != null ? Number(event.output_tokens || 0) : (evU?.outputTokens != null ? Number(evU.outputTokens || 0) : null);
      const evCap = event.cache_read_tokens != null
        ? Number(event.cache_read_tokens || 0)
        : (evU?.cacheReadTokens != null ? Number(evU.cacheReadTokens || 0) : (evU?.cacheTokens != null ? Number(evU.cacheTokens || 0) : null));
      if (evInp !== null || evCap !== null || evOut !== null) {
        const evRawId = core.extractCallId(event, cascadeId, si);
        const explicitId = isStepFallbackCallId(evRawId, cascadeId) ? '' : evRawId;
        const evCreated = event.created_at || event.createdAt || null;
        const evTs = evCreated ? Date.parse(evCreated) : NaN;
        const evModelRaw = event.chatModel?.model || event.chatModel?.responseModel || event.model || event.modelId || '';
        const evNormModel = String(core.normalizeModelId(evModelRaw) || evModelRaw || '').trim().toLowerCase();
        const evStatus = event.status === 'RUNNING' ? 'streaming' : 'final';
        const prev = lastStepUsageByStep.get(si);
        let same = false;
        if (prev) {
          if (explicitId && prev.explicitId && explicitId === prev.explicitId) same = true;
          else if (!explicitId && !prev.explicitId) {
            const exact = prev.normModel === evNormModel && prev.inp === (evInp || 0) && prev.cap === (evCap || 0) && prev.outp === (evOut || 0) && prev.createdAt === evCreated;
            const compat = !prev.normModel || !evNormModel || prev.normModel === evNormModel;
            const close = Number.isFinite(evTs) && Number.isFinite(prev.tsMs) ? Math.abs(evTs - prev.tsMs) <= 120000 : prev.createdAt === evCreated;
            if (exact || (compat && close && (prev.status === 'streaming' || (evStatus === 'final' && prev.inp === (evInp || 0) && prev.cap === (evCap || 0) && (evOut || 0) >= prev.outp && prev.createdAt === evCreated)))) {
              same = true;
            }
          }
        }
        if (same) parsedEvents[prev.parsedIdx]._skip = true;
        else stepUsageCounts.set(si, (stepUsageCounts.get(si) || 0) + 1);
        lastStepUsageByStep.set(si, { parsedIdx, explicitId, createdAt: evCreated, tsMs: evTs, normModel: evNormModel, inp: evInp || 0, cap: evCap || 0, outp: evOut || 0, status: evStatus });
      }
    }
  }

  const stepUsageSeen = new Map();
  for (const { event, lineIdx: i, _skip } of parsedEvents) {
    const rawStep = event.step_index ?? event.stepIndex;
    const parsedStep = rawStep !== undefined && rawStep !== null && rawStep !== '' ? Number(rawStep) : NaN;
    const stepIndex = Number.isInteger(parsedStep) && parsedStep >= 0 ? parsedStep : null;
    const createdAt = event.created_at || event.createdAt || null;
    const ts = createdAt ? Date.parse(createdAt) : NaN;
    const validTs = Number.isFinite(ts) && ts > 0 ? ts : null;

    if (event.type === 'USER_INPUT' || event.type === 'user' || event.role === 'user') {
      const textBody = typeof event.content === 'string'
        ? event.content
        : (typeof event.text === 'string' ? event.text : (typeof event.userInput === 'string' ? event.userInput : ''));
      const preview = core.sanitizeTurnPreviewText(textBody, 140);
      if (rawSteps.length < 1500) {
        rawSteps.push({ stepIndex, createdAt, timestamp: validTs, userInput: { userResponse: textBody, media: Array.isArray(event.media) ? event.media : [] } });
      }
      const turnEntry = { stepIndex, timestamp: validTs, created_at: createdAt, source: event.source || 'USER_EXPLICIT', preview };
      if (event.source === 'SYSTEM_SDK') fallbackUserTurns.push(turnEntry);
      else explicitUserTurns.push(turnEntry);
      continue;
    }

    if (event.checkpoint || event.prune || event.contextPrune || event.systemMessage || event.injectSteps || event.injectedSteps || event.modeChange || event.modelChange) {
      if (rawSteps.length < 1500) {
        rawSteps.push({
          stepIndex, createdAt, timestamp: validTs, status: event.status,
          ...(event.checkpoint ? { checkpoint: event.checkpoint } : {}),
          ...(event.prune || event.contextPrune ? { prune: event.prune || event.contextPrune } : {}),
          ...(event.systemMessage ? { systemMessage: event.systemMessage } : {}),
          ...(event.injectSteps || event.injectedSteps ? { injectSteps: event.injectSteps || event.injectedSteps } : {}),
          ...(event.modeChange ? { modeChange: event.modeChange } : {}),
          ...(event.modelChange ? { modelChange: event.modelChange } : {})
        });
      }
    }

    if (Array.isArray(event.tool_calls)) {
      for (const tc of event.tool_calls) {
        if (!tc || !tc.name) continue;
        if (tc.name === 'invoke_subagent') {
          const cleanArg = v => (typeof v === 'string' ? v.replace(/^"|"$/g, '').trim() : '');
          pendingInvokes.push({
            stepIndex,
            role: cleanArg(tc.args?.Role),
            typeName: cleanArg(tc.args?.TypeName)
          });
        }
      }
    }

    if (typeof event.content === 'string' && event.content.includes('conversationId')) {
      let m;
      uuidExtractRe.lastIndex = 0;
      while ((m = uuidExtractRe.exec(event.content)) !== null) {
        const childCid = m[1];
        if (!childCid || childCid.toLowerCase() === String(cascadeId).toLowerCase()) continue;
        const matchedInvoke = pendingInvokes.slice().reverse().find(inv => stepIndex === null || inv.stepIndex === null || Math.abs(stepIndex - inv.stepIndex) <= 15);
        if (!subagentLinks.find(l => l.childCid.toLowerCase() === childCid.toLowerCase())) {
          subagentLinks.push({
            childCid,
            parentCascadeId: cascadeId,
            parentStepIndex: matchedInvoke?.stepIndex ?? stepIndex,
            subagentRole: matchedInvoke?.role || '',
            subagentType: matchedInvoke?.typeName || ''
          });
        }
      }
    }

    const u = event.chatModel?.usage || null;
    const inp = event.input_tokens != null ? Number(event.input_tokens || 0) : (u?.inputTokens != null ? Number(u.inputTokens || 0) : null);
    const outp = event.output_tokens != null ? Number(event.output_tokens || 0) : (u?.outputTokens != null ? Number(u.outputTokens || 0) : null);
    const cap = event.cache_read_tokens != null ? Number(event.cache_read_tokens || 0) : (u?.cacheReadTokens != null ? Number(u.cacheReadTokens || 0) : (u?.cacheTokens != null ? Number(u.cacheTokens || 0) : null));
    const thinking = event.thinking_output_tokens != null ? Number(event.thinking_output_tokens || 0) : (u?.thinkingOutputTokens != null ? Number(u.thinkingOutputTokens || 0) : 0);
    const hasUsageNums = inp !== null || cap !== null || outp !== null;
    if ((!hasUsageNums && !event.error) || _skip) continue;

    const dbStep = (dbMeta && stepIndex !== null) ? dbMeta.stepMetaMap.get(stepIndex) : null;
    const model = event.chatModel?.model || event.chatModel?.responseModel || event.model || event.modelId || dbStep?.model || '';
    const modelExactId = event.chatModel?.modelId || event.modelId || dbStep?.modelExactId || '';
    const modelLabel = event.chatModel?.modelDisplayName || dbStep?.modelLabel || '';

    const stepTotalOcc = (stepIndex !== null && hasUsageNums) ? (stepUsageCounts.get(stepIndex) || 1) : 1;
    let occ = 1;
    if (stepIndex !== null && hasUsageNums) {
      occ = (stepUsageSeen.get(stepIndex) || 0) + 1;
      stepUsageSeen.set(stepIndex, occ);
    }
    const callId = (stepTotalOcc > 1 && stepIndex !== null)
      ? `${cascadeId}#${stepIndex}@${occ}`
      : (dbStep?.responseId || core.extractCallId(event, cascadeId, stepIndex ?? i));
    if (!callId) continue;

    const allowDbSpeed = stepTotalOcc === 1 || occ === stepTotalOcc;
    calls.push({
      callId,
      cascadeId,
      source: sourceName,
      stepIndex,
      model,
      ...(modelExactId ? { modelExactId } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      inputTokens: inp || 0,
      cacheReadTokens: cap || 0,
      cacheTokens: cap || 0,
      outputTokens: outp || 0,
      thinkingTokens: thinking,
      totalTokens: hasUsageNums ? ((inp || 0) + (cap || 0) + (outp || 0)) : 0,
      ttftSec: allowDbSpeed ? (dbStep?.ttftSec ?? parseEventDurSec(event.chatModel?.timeToFirstToken ?? event.ttftSec)) : null,
      streamingSec: allowDbSpeed ? (dbStep?.streamingSec ?? parseEventDurSec(event.chatModel?.streamingDuration ?? event.streamingSec)) : null,
      status: event.status === 'RUNNING' ? 'streaming' : 'final',
      ...(event.error ? { error: String(event.error) } : {}),
      date: validTs ? formatLocalDateKey(new Date(validTs)) : null,
      created_at: createdAt,
      timestamp: validTs
    });
  }

  for (const t of (explicitUserTurns.length ? explicitUserTurns : fallbackUserTurns)) turns.push(t);
  return { turns, calls, subagentLinks, rawSteps, dbMeta };
}

function getSessionDetail(sessionId, { source = null } = {}) {
  const cleanSid = String(sessionId || '').trim();
  if (!cleanSid || /[/\\]|\.\./.test(cleanSid) || cleanSid.length > 128) {
    return { ok: false, code: 'INVALID_SESSION_ID', error: '无效的会话 ID' };
  }
  const snap = buildFullSnapshot();
  const sidLower = cleanSid.toLowerCase();

  let targetSession = null;
  if (source === 'desktop' || source === 'cli') {
    targetSession = snap.sessions.find(s => s.sessionId.toLowerCase() === sidLower && s.source === source) || null;
  } else {
    targetSession = snap.sessions.find(s => s.sessionId.toLowerCase() === sidLower) || null;
  }
  if (!targetSession) {
    return { ok: false, code: 'SESSION_NOT_FOUND', error: `未找到会话 ${cleanSid}` };
  }

  const hint = snap.sessionHints.get(`${targetSession.source}:${sidLower}`) || null;
  const parsed = hint?.transcriptPath
    ? parseSingleSessionTranscript(hint.transcriptPath, targetSession.sessionId, hint.convDir, targetSession.source)
    : { turns: [], calls: [], subagentLinks: [], rawSteps: [], dbMeta: null };

  // 收集已验证的子 Agent 调用（来自 transcript subagentLinks 以及 parentCascadeId 指向本会话的调用）
  const subagentCalls = [];
  const seenSubCids = new Set();
  for (const link of (parsed.subagentLinks || [])) {
    if (!link.childCid) continue;
    seenSubCids.add(link.childCid.toLowerCase());
    const childKey = `${targetSession.source}:${link.childCid.toLowerCase()}`;
    const childHint = snap.sessionHints.get(childKey);
    if (childHint?.transcriptPath) {
      const childParsed = parseSingleSessionTranscript(childHint.transcriptPath, link.childCid, childHint.convDir, targetSession.source);
      for (const cc of childParsed.calls) {
        subagentCalls.push({
          ...cc,
          agentRole: 'subagent',
          parentCascadeId: targetSession.sessionId,
          parentStepIndex: link.parentStepIndex,
          subagentRole: link.subagentRole || childParsed.dbMeta?.subagentRole || '',
          subagentType: link.subagentType || childParsed.dbMeta?.subagentType || 'subagent'
        });
      }
    }
  }
  for (const c of snap.allCalls) {
    if (c.parentCascadeId && c.parentCascadeId.toLowerCase() === sidLower && !seenSubCids.has((c.cascadeId || '').toLowerCase())) {
      subagentCalls.push({ ...c, agentRole: 'subagent' });
    }
  }

  const snapshotSessionCalls = snap.allCalls.filter(c => c.cascadeId && c.cascadeId.toLowerCase() === sidLower && c.source === targetSession.source);
  const rawMergedCalls = [...parsed.calls, ...snapshotSessionCalls, ...subagentCalls];

  const grouped = core.groupSessionCallsByTurns(parsed.turns || [], rawMergedCalls, {
    cascadeId: targetSession.sessionId
  });

  const enrichCall = (c) => {
    const m = computeCallRecordMetrics(c);
    return {
      ...c,
      ...m,
      agentRole: c.agentRole || m.agentRole,
      subagentRole: c.subagentRole || null,
      subagentType: c.subagentType || m.subagentType,
      contextTokens: m.inputTokens + m.cacheReadTokens + m.outputTokens
    };
  };

  const enrichedTurns = (grouped.turns || []).map((t, idx) => {
    const callsList = (t.calls || []).map(enrichCall);
    const turnInput = callsList.reduce((s, c) => s + c.inputTokens, 0);
    const turnCache = callsList.reduce((s, c) => s + c.cacheReadTokens, 0);
    const turnOutput = callsList.reduce((s, c) => s + c.outputTokens, 0);
    const turnThinking = callsList.reduce((s, c) => s + c.thinkingTokens, 0);
    const turnTotal = callsList.reduce((s, c) => s + c.totalTokens, 0);
    const turnCost = callsList.reduce((s, c) => s + c.costUSD, 0);
    return {
      turnIndex: t.turnIndex || (idx + 1),
      stepIndex: t.stepIndex ?? null,
      timestamp: t.timestamp ?? null,
      createdAt: t.created_at || (t.timestamp ? new Date(t.timestamp).toISOString() : null),
      preview: t.preview || '',
      callCount: callsList.length,
      subagentCallCount: callsList.filter(c => c.agentRole === 'subagent').length,
      inputTokens: turnInput,
      cacheReadTokens: turnCache,
      outputTokens: turnOutput,
      thinkingTokens: turnThinking,
      totalTokens: turnTotal,
      costUSD: Number(turnCost.toFixed(5)),
      calls: callsList
    };
  });

  const unlinkedSubagentCalls = (grouped.unlinkedSubagentCalls || []).map(enrichCall);
  const flatCalls = [
    ...enrichedTurns.flatMap((t) => t.calls.map(c => ({ ...c, turnIndex: t.turnIndex }))),
    ...unlinkedSubagentCalls.map(c => ({ ...c, turnIndex: null }))
  ].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return (a.stepIndex ?? 0) - (b.stepIndex ?? 0);
  });

  const contextChangeEvents = core.detectContextChangeEvents(parsed.rawSteps || [], flatCalls, {
    cascadeId: targetSession.sessionId
  }) || [];

  // 主会话上下文增长曲线（仅主链，避免子 Agent 独立上下文拉低曲线造成误导）
  const mainCalls = flatCalls.filter(c => c.agentRole !== 'subagent');
  const curveSource = mainCalls.length ? mainCalls : flatCalls;
  const contextCurve = curveSource.map((c, idx) => ({
    idx: idx + 1,
    callId: c.callId,
    stepIndex: c.stepIndex,
    turnIndex: c.turnIndex,
    timestamp: c.timestamp,
    createdAt: c.created_at,
    modelLabel: c.modelLabel,
    modelColor: c.modelColor,
    inputTokens: c.inputTokens,
    cacheReadTokens: c.cacheReadTokens,
    outputTokens: c.outputTokens,
    thinkingTokens: c.thinkingTokens,
    contextTokens: c.inputTokens + c.cacheReadTokens + c.outputTokens,
    cacheHitRate: c.cacheHitRate,
    ttftSec: c.ttftSec,
    streamingSec: c.streamingSec,
    tps: c.effectiveSpeed,
    costUSD: c.costUSD
  }));

  // 单会话模型聚合
  const sModelMap = new Map();
  for (const c of flatCalls) {
    const k = c.modelKey || 'unknown';
    let m = sModelMap.get(k);
    if (!m) {
      m = { modelKey: k, label: c.modelLabel, color: c.modelColor, calls: 0, totalTokens: 0, inputTokens: 0, cacheTokens: 0, outputTokens: 0, costUSD: 0 };
      sModelMap.set(k, m);
    }
    m.calls++;
    m.totalTokens += c.totalTokens;
    m.inputTokens += c.inputTokens;
    m.cacheTokens += c.cacheReadTokens;
    m.outputTokens += c.outputTokens;
    m.costUSD += c.costUSD;
  }
  const modelBreakdown = Array.from(sModelMap.values())
    .map(m => ({ ...m, costUSD: Number(m.costUSD.toFixed(4)) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    ok: true,
    session: targetSession,
    totalCalls: flatCalls.length,
    mainCallsCount: mainCalls.length,
    subagentCallsCount: flatCalls.length - mainCalls.length,
    contextCurve,
    contextChangeEvents,
    turns: enrichedTurns,
    unlinkedSubagentCalls,
    modelBreakdown
  };
}

function getCalls({
  source = 'all',
  model = '',
  sessionId = '',
  status = 'all',
  dateFrom = '',
  dateTo = '',
  q = '',
  page = 1,
  pageSize = 50,
  force = false
} = {}) {
  const snap = buildFullSnapshot({ force });
  let list = snap.allCalls;

  if (source === 'desktop' || source === 'cli') {
    list = list.filter(c => c.source === source);
  }
  if (model) {
    const mLower = String(model).trim().toLowerCase();
    list = list.filter(c =>
      (c.modelKey && c.modelKey.toLowerCase() === mLower) ||
      (c.modelLabel && c.modelLabel.toLowerCase().includes(mLower))
    );
  }
  if (sessionId) {
    const sLower = String(sessionId).trim().toLowerCase();
    list = list.filter(c => c.cascadeId && c.cascadeId.toLowerCase().includes(sLower));
  }
  if (status && status !== 'all') {
    list = list.filter(c => c.status === status);
  }
  if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
    list = list.filter(c => c.date && c.date >= dateFrom);
  }
  if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(dateTo)) {
    list = list.filter(c => c.date && c.date <= dateTo);
  }
  if (q) {
    const qLower = String(q).trim().toLowerCase();
    list = list.filter(c =>
      (c.modelLabel && c.modelLabel.toLowerCase().includes(qLower)) ||
      (c.model && c.model.toLowerCase().includes(qLower)) ||
      (c.cascadeId && c.cascadeId.toLowerCase().includes(qLower)) ||
      (c.callId && c.callId.toLowerCase().includes(qLower))
    );
  }

  const safePageSize = Math.min(200, Math.max(10, Number(pageSize) || 50));
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / safePageSize));
  const safePage = Math.min(totalPages, Math.max(1, Number(page) || 1));
  const start = (safePage - 1) * safePageSize;
  const items = list.slice(start, start + safePageSize);

  // 可筛选的模型下拉选项
  const modelOptionsMap = new Map();
  for (const c of snap.allCalls) {
    if (!modelOptionsMap.has(c.modelKey)) {
      modelOptionsMap.set(c.modelKey, { modelKey: c.modelKey, label: c.modelLabel, color: c.modelColor, count: 0 });
    }
    modelOptionsMap.get(c.modelKey).count++;
  }
  const availableModels = Array.from(modelOptionsMap.values()).sort((a, b) => b.count - a.count);

  return {
    ok: true,
    updatedAt: new Date(snap.builtAtMs).toISOString(),
    page: safePage,
    pageSize: safePageSize,
    total,
    totalPages,
    availableModels,
    items
  };
}

function getPricingConfig() {
  const snap = buildFullSnapshot();
  const dynamicCatalog = core.getDynamicPricingCatalog();
  const builtinTable = core.GEMINI_PRICING_TABLE || {};
  const customModels = projectCustomPricingMap || {};

  // 收集所有出现过的模型 + 内置模型 + 自定义模型
  const observedByPricingKey = new Map();
  for (const c of snap.allCalls) {
    const pk = String(c.pricingKey || c.modelKey || '').trim().toLowerCase();
    if (!pk || pk === 'unattributed' || pk === '__unattributed__' || pk === '__checkpoint__') continue;
    let entry = observedByPricingKey.get(pk);
    if (!entry) {
      entry = { pricingKey: pk, label: c.modelLabel || c.model || pk, color: c.modelColor || '#10b981', calls: 0, totalTokens: 0 };
      observedByPricingKey.set(pk, entry);
    }
    entry.calls++;
    entry.totalTokens += c.totalTokens;
  }

  const allKeys = new Set([
    ...observedByPricingKey.keys(),
    ...Object.keys(customModels).map(k => k.toLowerCase()),
    ...Object.keys(builtinTable).map(k => k.toLowerCase())
  ]);

  const pickActiveRule = (rules) => {
    if (!Array.isArray(rules) || !rules.length) return null;
    const today = formatLocalDateKey(new Date());
    const dated = rules.find(r => (!r.effectiveFrom || today >= r.effectiveFrom) && (!r.effectiveTo || today <= r.effectiveTo));
    return dated || rules[0];
  };

  const models = [];
  for (const key of allKeys) {
    if (!key) continue;
    const obs = observedByPricingKey.get(key) || null;
    const customRules = customModels[key] || null;
    const builtinRules = builtinTable[key] || null;
    const dynamicRules = dynamicCatalog?.models?.[key] || null;
    const defaultRules = builtinRules || dynamicRules || null;
    const effectiveRules = core.getEffectivePricingRules(key) || customRules || defaultRules || null;

    const status = customRules
      ? 'custom'
      : (builtinRules ? 'builtin' : (dynamicRules ? 'cached' : 'unpriced'));

    models.push({
      modelKey: key,
      label: obs?.label || core.lookupModelDisplayLabel({ model: key }, [], null) || key,
      color: obs?.color || pickEditorialColor(key),
      observedCalls: obs?.calls || 0,
      observedTokens: obs?.totalTokens || 0,
      status,
      isCustom: Boolean(customRules),
      defaultRule: pickActiveRule(defaultRules),
      effectiveRule: pickActiveRule(effectiveRules),
      effectiveRules: effectiveRules || []
    });
  }

  models.sort((a, b) => {
    if (b.observedTokens !== a.observedTokens) return b.observedTokens - a.observedTokens;
    if (a.isCustom !== b.isCustom) return a.isCustom ? -1 : 1;
    return a.modelKey.localeCompare(b.modelKey);
  });

  return {
    ok: true,
    pricingRevision,
    customPricingPath: CUSTOM_PRICING_FILE,
    customCount: Object.keys(customModels).length,
    models
  };
}

module.exports = {
  resolveDataDirs,
  getHealth,
  getOverview,
  getSessions,
  getSessionDetail,
  getCalls,
  getPricingConfig,
  saveCustomPricing,
  deleteCustomPricing,
  resetAllCustomPricing
};
