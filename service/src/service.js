import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, claimFromRow, normalizeIso, nowIso } from './db.js';
import { TOKENIZER_ID, claimCardTokens, countTokens } from './tokenizer.js';

export const SERVICE_VERSION = '0.1.0';
export const PROTOCOL_VERSION = 2;
export const CAPABILITIES = ['guards', 'token-counts', 'as-of', 'jsonl-v1', 'memory-tools'];
export const RETRIEVAL_MODES = ['fts', 'structured'];
export const LIMITS = {
  max_request_bytes: 1024 * 1024,
  max_response_bytes: 1024 * 1024,
  max_claims: 200,
  max_text_chars: 16000,
};

const KINDS = new Set(['fact', 'constraint', 'procedure', 'negative_result', 'episodic']);
const MEMORY_CLASSES = new Set(['retrieval', 'core']);
const STRENGTHS = new Set(['hard', 'soft']);
const VISIBILITIES = new Set(['private', 'shared', 'global']);
const AUTHORITIES = new Set(['user', 'verified', 'imported', 'inferred']);
const STATUSES = new Set(['active', 'uncertain', 'refuted', 'superseded']);
const REVIEW_STATUSES = new Set(['unreviewed', 'approved', 'rejected']);
const FEEDBACK_OUTCOMES = new Set(['used', 'ignored', 'misapplied', 'verified', 'refuted']);
const EVENT_TYPES = new Set(['tool_failure', 'tool_success', 'user_correction', 'verification', 'feedback', 'imported', 'other']);
const REVIEW_ACTIONS = new Set(['approve', 'reject', 'needs_changes']);

export class ServiceError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.retryable = options.retryable === true;
    this.details = options.details;
  }
}

function schemaError(message) {
  return new ServiceError('SCHEMA_ERROR', message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, name, { nonEmpty = true } = {}) {
  if (typeof value !== 'string' || (nonEmpty && value.trim().length === 0)) {
    throw schemaError(`${name} must be a ${nonEmpty ? 'non-empty ' : ''}string`);
  }
  return value;
}

function optionalString(value, name) {
  if (value === undefined || value === null) return undefined;
  return requireString(value, name, { nonEmpty: false });
}

function checkTextFieldLength(value, name) {
  if (typeof value === 'string' && value.length > LIMITS.max_text_chars) {
    throw schemaError(`${name} exceeds max_text_chars (${LIMITS.max_text_chars})`);
  }
}

const MAX_GUARD_TEXT_CHARS = 1000;
const FAILURE_MATCH_KEYS = new Set(['tool', 'arguments_contains', 'arguments_regex', 'error_regex', 'exit_code']);
const VERIFY_KEYS = new Set(['command', 'expect', 'check']);

function boundedGuardString(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw schemaError(`${name} must be a non-empty string`);
  if (value.length > MAX_GUARD_TEXT_CHARS) throw schemaError(`${name} exceeds ${MAX_GUARD_TEXT_CHARS} characters`);
  return value;
}

function validateFailureMatch(value) {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw schemaError('claim.failure_match must be an object');
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!FAILURE_MATCH_KEYS.has(key)) throw schemaError(`unknown failure_match key ${key}`);
    if (key === 'tool' || key === 'arguments_contains' || key === 'arguments_regex' || key === 'error_regex') {
      out[key] = boundedGuardString(item, `claim.failure_match.${key}`);
      if (key === 'arguments_regex' || key === 'error_regex') {
        if (!compileRegex(out[key])) throw schemaError(`claim.failure_match.${key} is not a valid regex`);
      }
    } else if (key === 'exit_code') {
      if (!Number.isInteger(item)) throw schemaError('claim.failure_match.exit_code must be an integer');
      out[key] = item;
    }
  }
  return out;
}

function validateVerify(value) {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) throw schemaError('claim.verify must be an object');
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!VERIFY_KEYS.has(key)) throw schemaError(`unknown verify key ${key}`);
    out[key] = boundedGuardString(item, `claim.verify.${key}`);
  }
  return out;
}

function timestampOr(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = normalizeIso(value);
  if (!normalized) throw schemaError(`${name} must be a valid date-time`);
  return normalized;
}

function stringList(value, name, max = 500) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw schemaError(`${name} must be an array`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw schemaError(`${name} must contain non-empty strings`);
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeScope(value) {
  if (!isObject(value)) throw schemaError('scope must be an object');
  const scope = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'string' || raw.length === 0) throw schemaError(`scope.${key} must be a non-empty string`);
    scope[key] = raw;
  }
  if (Object.keys(scope).length === 0) throw schemaError('scope must contain at least one isolation dimension');
  return { scope, json: canonicalJson(scope) };
}

// 推送检索以最新用户输入为主，避免把上一轮助手回复或工具输出里的领域词当成当前意图自我循环。
function retrieveQueryText(context) {
  if (!isObject(context) || !isObject(context.recent)) return '';
  const recent = context.recent;
  const users = (Array.isArray(recent.users) ? recent.users : [])
    .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
    .filter(Boolean);
  const latest = users.at(-1) ?? '';
  const earlier = users.length > 1 ? users[users.length - 2] : '';
  const toolHints = [];
  for (const tool of (Array.isArray(recent.tools) ? recent.tools : []).slice(-4)) {
    const args = typeof tool?.arguments_excerpt === 'string' ? tool.arguments_excerpt : '';
    for (const match of args.matchAll(/(?:[A-Za-z0-9_.-]+\/)+([A-Za-z0-9_.-]{3,})/g)) {
      toolHints.push(match[1]);
      if (toolHints.length >= 8) break;
    }
    if (toolHints.length >= 8) break;
  }
  return [
    latest.slice(0, 2000),
    earlier ? `\n${earlier.slice(0, 400)}` : '',
    toolHints.length > 0 ? `\n${[...new Set(toolHints)].join(' ')}` : '',
  ].join('');
}

// 向量语义检索只编码最新用户输入，避免工具文件名和上一轮话题稀释当前意图。
function vectorQueryText(context) {
  if (!isObject(context) || !isObject(context.recent)) return '';
  const users = (Array.isArray(context.recent.users) ? context.recent.users : [])
    .map((item) => (typeof item?.text === 'string' ? item.text.trim() : ''))
    .filter(Boolean);
  return (users.at(-1) ?? '').slice(0, 1500);
}

const STOP_TOKENS = new Set([
  'the', 'and', 'for', 'are', 'was', 'were', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'not', 'but', 'you', 'your', 'can', 'could', 'should', 'would', 'will', 'what', 'when', 'how', 'why',
  'all', 'any', 'into', 'out', 'use', 'used', 'using', 'run', 'test', 'file', 'files', 'path', 'line',
  'lines', 'command', 'output', 'check', 'make', 'need', 'want', 'just', 'like', 'some', 'then', 'than',
  'them', 'they', 'their', 'there', 'here', 'about', 'after', 'before', 'only', 'also', 'more', 'most',
  'other', 'such', 'very', 'been', 'being', 'done', 'get', 'set', 'new', 'now', 'yes', 'true', 'false',
  'none', 'null', 'json', 'bash', 'root', 'user', 'claim', 'system', 'service',
  '什么', '怎么', '如何', '哪些', '哪个', '这个', '那个', '一下', '还是', '就是', '是不是',
]);

const HAN_STOP_CHARS = new Set(
  Array.from('的了是在我有和就不都而及与或个也你他她它们这那哪吗呢吧啊呀把被让给向对于从将会能要可所因如但并且很太更最还又再才只'),
);

function keywordTokens(text) {
  const tokens = [];
  const seen = new Set();
  const push = (raw) => {
    const token = String(raw ?? '').toLowerCase();
    if (token.length < 2 || token.length > 32 || seen.has(token) || STOP_TOKENS.has(token)) return;
    seen.add(token);
    tokens.push(token);
  };
  const source = String(text ?? '').toLowerCase();
  for (const match of source.matchAll(/[\p{Script=Han}]+|[a-z0-9_][a-z0-9_./-]{1,}/gu)) {
    const part = match[0];
    if (part.codePointAt(0) > 0x2e80 && !/^[a-z0-9]/.test(part)) {
      if (part.length === 1) continue;
      if (part.length === 2) {
        if (!HAN_STOP_CHARS.has(part[0]) && !HAN_STOP_CHARS.has(part[1])) push(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          const gram = part.slice(i, i + 2);
          if (!HAN_STOP_CHARS.has(gram[0]) && !HAN_STOP_CHARS.has(gram[1])) push(gram);
        }
      }
    } else {
      if (part.length >= 3) push(part);
      if (/[-_./]/.test(part)) {
        for (const sub of part.split(/[-_./]+/)) {
          if (sub.length >= 3) push(sub);
        }
      }
    }
    if (tokens.length >= 64) break;
  }
  return tokens;
}

function ftsQuery(text) {
  const tokens = keywordTokens(text);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' OR ');
}

function claimTextFields(claim) {
  return [
    claim.gist, claim.applies_when, claim.must, claim.must_not,
    claim.instead, claim.because, claim.symptom, claim.situation, claim.action,
    claim.result, claim.lesson, claim.fact_key,
  ].filter((value) => typeof value === 'string');
}

function keywordBreakdown(claim, tokens) {
  const title = String(claim.title ?? '').toLowerCase();
  const body = claimTextFields(claim).join(' ').toLowerCase();
  let titleHits = 0;
  let bodyHits = 0;
  for (const token of tokens) {
    if (title.includes(token)) titleHits += 1;
    else if (body.includes(token)) bodyHits += 1;
  }
  return { titleHits, bodyHits };
}

function priorityBonus(claim) {
  if (claim.memory_class === 'core') return 100;
  if (claim.strength === 'hard') return 50;
  return 0;
}

function compileRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function structuredMatch(claim, context) {
  const match = claim.failure_match;
  if (!isObject(match)) return false;
  if (match.exit_code !== undefined) return false;
  // 仅有工具名不足以证明当前上下文命中这条失败经验，必须有参数或错误特征条件。
  if (typeof match.arguments_contains !== 'string'
    && typeof match.arguments_regex !== 'string'
    && typeof match.error_regex !== 'string') return false;
  const recent = isObject(context?.recent) ? context.recent : {};
  const tools = Array.isArray(recent.tools) ? recent.tools : [];
  const errors = Array.isArray(recent.errors) ? recent.errors : [];
  if (typeof match.tool === 'string' && !tools.some((tool) => tool?.name === match.tool)) return false;
  if (typeof match.arguments_contains === 'string') {
    const haystack = tools.map((tool) => String(tool?.arguments_excerpt ?? '')).join('\n');
    if (!haystack.includes(match.arguments_contains)) return false;
  }
  if (typeof match.arguments_regex === 'string') {
    const pattern = compileRegex(match.arguments_regex);
    if (!pattern) return false;
    const haystack = tools.map((tool) => String(tool?.arguments_excerpt ?? '')).join('\n');
    if (!pattern.test(haystack)) return false;
  }
  if (typeof match.error_regex === 'string') {
    const pattern = compileRegex(match.error_regex);
    if (!pattern || !errors.some((value) => pattern.test(String(value)))) return false;
  }
  return true;
}

function matchesToolGuard(match, toolName, argsText) {
  if (!isObject(match) || typeof match.tool !== 'string') return false;
  if (match.tool !== toolName) return false;
  if (match.exit_code !== undefined || match.error_regex !== undefined) return false;
  if (typeof match.arguments_contains !== 'string' && typeof match.arguments_regex !== 'string') return false;
  if (typeof match.arguments_contains === 'string' && !argsText.includes(match.arguments_contains)) return false;
  if (typeof match.arguments_regex === 'string') {
    const pattern = compileRegex(match.arguments_regex);
    if (!pattern || !pattern.test(argsText)) return false;
  }
  return true;
}

class ActiveQuery {
  constructor() {
    this.conditions = [];
    this.params = [];
  }

  add(condition, ...params) {
    this.conditions.push(condition);
    this.params.push(...params);
    return this;
  }

  sql() {
    return this.conditions.length === 0 ? '1 = 1' : this.conditions.join(' AND ');
  }
}

function activeQuery(options = {}) {
  const query = new ActiveQuery();
  query.add("c.status = 'active'");
  query.add('c.forgotten_at IS NULL');
  if (options.asOf) {
    query.add('(c.valid_to IS NULL OR c.valid_to > ?)', options.asOf);
    query.add('(c.valid_from IS NULL OR c.valid_from <= ?)', options.asOf);
  }
  query.add("(c.review_status IS NULL OR c.review_status <> 'rejected')");
  query.add("((c.strength <> 'hard' AND c.memory_class <> 'core') OR c.review_status = 'approved')");
  if (options.scopeJson) {
    query.add(
      `NOT EXISTS (
        SELECT 1 FROM json_each(c.scope_json) AS s
        WHERE json_extract(?, '$.' || s.key) IS NULL
          OR CAST(json_extract(?, '$.' || s.key) AS TEXT) <> CAST(s.value AS TEXT)
      )`,
      options.scopeJson,
      options.scopeJson,
    );
  }
  const claimIds = Array.isArray(options.exclude?.claim_ids) ? options.exclude.claim_ids : [];
  const factKeys = Array.isArray(options.exclude?.fact_keys) ? options.exclude.fact_keys : [];
  if (claimIds.length > 0) {
    query.add(`c.id NOT IN (${claimIds.map(() => '?').join(',')})`, ...claimIds);
  }
  if (factKeys.length > 0) {
    query.add(`c.fact_key NOT IN (${factKeys.map(() => '?').join(',')})`, ...factKeys);
  }
  return query;
}

function scopeSql(alias, scopeJson) {
  return {
    sql: `NOT EXISTS (
      SELECT 1 FROM json_each(${alias}.scope_json) AS s
      WHERE json_extract(?, '$.' || s.key) IS NULL
        OR CAST(json_extract(?, '$.' || s.key) AS TEXT) <> CAST(s.value AS TEXT)
    )`,
    params: [scopeJson, scopeJson],
  };
}

function evidenceHash(evidence) {
  return createHash('sha256').update(canonicalJson(evidence)).digest('hex');
}

function claimCard(claim) {
  return { ...claim, tokens: claimCardTokens(claim) };
}

function guardFromClaim(claim) {
  if (!claim || claim.kind !== 'negative_result' || !isObject(claim.failure_match)) return null;
  if (typeof claim.failure_match.tool !== 'string') return null;
  if (typeof claim.failure_match.arguments_contains !== 'string'
    && typeof claim.failure_match.arguments_regex !== 'string') return null;
  const guard = {
    claim_id: claim.id,
    match: claim.failure_match,
    decision: 'deny',
    reason: claim.symptom || claim.must_not || claim.title,
  };
  if (typeof claim.instead === 'string' && claim.instead.length > 0) guard.instead = claim.instead;
  if (isObject(claim.verify)) guard.verify = claim.verify;
  if (typeof claim.valid_to === 'string' && claim.valid_to.length > 0) guard.expires_at = claim.valid_to;
  return guard;
}

function insertClaim(db, claim) {
  const columns = [
    'id', 'version', 'fact_key', 'kind', 'memory_class', 'strength', 'title', 'gist',
    'applies_when', 'must', 'must_not', 'instead', 'because', 'symptom', 'failure_match',
    'verify', 'situation', 'action', 'result', 'lesson', 'scope_json', 'scope_key',
    'visibility', 'status', 'review_status', 'authority', 'confidence', 'evidence_count',
    'tokens', 'memory_limit_tokens', 'importance', 'use_count', 'last_used_at',
    'owner_json', 'categories_json', 'tags_json', 'relations_json', 'source_json',
    'observed_at', 'valid_from', 'valid_to', 'invalidated_at', 'verified_at',
    'supersedes_json', 'superseded_by', 'forgotten_at', 'created_at', 'updated_at',
  ];
  const values = [
    claim.id, claim.version, claim.fact_key, claim.kind, claim.memory_class, claim.strength,
    claim.title, claim.gist ?? null, claim.applies_when ?? null, claim.must ?? null,
    claim.must_not ?? null, claim.instead ?? null, claim.because ?? null, claim.symptom ?? null,
    claim.failure_match === undefined ? null : JSON.stringify(claim.failure_match),
    claim.verify === undefined ? null : JSON.stringify(claim.verify),
    claim.situation ?? null, claim.action ?? null, claim.result ?? null, claim.lesson ?? null,
    claim.scope_json, claim.scope_key, claim.visibility, claim.status, claim.review_status,
    claim.authority, claim.confidence ?? null, claim.evidence_count ?? 0, claim.tokens ?? 0,
    claim.memory_limit_tokens ?? null, claim.importance ?? null, claim.use_count ?? 0,
    claim.last_used_at ?? null,
    claim.owner === undefined ? null : JSON.stringify(claim.owner),
    claim.categories === undefined ? null : JSON.stringify(claim.categories),
    claim.tags === undefined ? null : JSON.stringify(claim.tags),
    claim.relations === undefined ? null : JSON.stringify(claim.relations),
    claim.source === undefined ? null : JSON.stringify(claim.source),
    claim.observed_at, claim.valid_from ?? null, claim.valid_to ?? null,
    claim.invalidated_at ?? null, claim.verified_at ?? null,
    claim.supersedes === undefined ? null : JSON.stringify(claim.supersedes),
    claim.superseded_by ?? null, claim.forgotten_at ?? null,
    claim.created_at, claim.updated_at,
  ];
  if (columns.length !== values.length) throw new Error('internal claim column mismatch');
  db.prepare(`INSERT INTO claims (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...values);
}

function audit(db, actor, action, claimId, claimVersion, note, metadata) {
  db.prepare('INSERT INTO audit_log (id, actor, action, claim_id, claim_version, at, note, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(randomUUID(), actor ?? null, action, claimId ?? null, claimVersion ?? null, nowIso(), note ?? null,
      metadata === undefined ? null : JSON.stringify(metadata));
}

export class MemoryService {
  constructor(db, options = {}) {
    this.db = db;
    if (options.tokenizer !== undefined && options.tokenizer !== TOKENIZER_ID) {
      throw new Error(`unsupported tokenizer ${options.tokenizer}; this build only implements ${TOKENIZER_ID}`);
    }
    this.tokenizer = TOKENIZER_ID;
    this.serviceVersion = options.serviceVersion || SERVICE_VERSION;
    this.embeddingIndex = options.embeddingIndex || null;
    this.embeddingMinScore = Number.isFinite(options.embeddingMinScore) ? options.embeddingMinScore : 0.34;
    this.embeddingFloor = Number.isFinite(options.embeddingFloor) ? options.embeddingFloor : 0.36;
    this.embeddingRelativeGap = Number.isFinite(options.embeddingRelativeGap) ? options.embeddingRelativeGap : 0.12;
    this.strongPush = options.strongPush || null;
  }

  health() {
    const health = {
      server_time: nowIso(),
      service_version: this.serviceVersion,
      capabilities: CAPABILITIES,
      tokenizer: this.tokenizer,
      index_version: 'sqlite-fts5-1',
      retrieval_modes: RETRIEVAL_MODES,
      limits: LIMITS,
    };
    const embedding = this.embeddingIndex?.health?.();
    if (embedding) {
      health.embedding_model = embedding.embedding_model;
      health.index_version = embedding.index_version || health.index_version;
      health.retrieval_modes = embedding.retrieval_modes || health.retrieval_modes;
    }
    return health;
  }

  activeRows(options = {}) {
    const query = activeQuery(options);
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 5000) : 5000;
    const rows = this.db.prepare(`SELECT c.* FROM claims c WHERE ${query.sql()} ORDER BY c.observed_at DESC, c.rowid DESC LIMIT ?`)
      .all(...query.params, limit);
    return rows.map(claimFromRow);
  }

  ftsRanks(queryText, options = {}) {
    const match = ftsQuery(queryText);
    if (!match) return new Map();
    const where = activeQuery(options);
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 1000) : 200;
    let rows;
    try {
      rows = this.db.prepare(`
        SELECT c.id AS id, bm25(claim_fts) AS bm
        FROM claim_fts
        JOIN claims c ON c.rowid = claim_fts.rowid
        WHERE claim_fts MATCH ? AND ${where.sql()}
        ORDER BY bm
        LIMIT ?
      `).all(match, ...where.params, limit);
    } catch {
      return new Map();
    }
    return new Map(rows.map((row) => [row.id, Number(row.bm)]));
  }

  rankClaims(claims, options = {}) {
    const text = options.text ?? '';
    const tokens = keywordTokens(text);
    const strict = options.strict !== false;
    const fts = options.fts instanceof Map ? options.fts : new Map();
    const vectors = options.vectors instanceof Map ? options.vectors : new Map();
    // 语义相似度随查询措辞变化较大：用“本次最高分 - 相对差”加绝对下限过滤，避免固定阈值过严或过松。
    let maxVector = 0;
    for (const value of vectors.values()) {
      if (typeof value === 'number' && Number.isFinite(value) && value > maxVector) maxVector = value;
    }
    const vectorFloor = maxVector >= this.embeddingMinScore
      ? Math.max(this.embeddingFloor, maxVector - this.embeddingRelativeGap)
      : Number.POSITIVE_INFINITY;
    const ranked = [];
    for (const claim of claims) {
      let score = priorityBonus(claim);
      const reasons = [];
      const bm = fts.get(claim.id);
      if (bm !== undefined) {
        score += Math.max(0, -bm) * 40;
      }
      const vector = vectors.get(claim.id);
      const vectorHit = typeof vector === 'number' && Number.isFinite(vector) && vector >= vectorFloor;
      if (vectorHit) {
        score += Math.max(0, vector - 0.3) * 400 * (this.embeddingIndex?.weight ?? 0.75) / 0.75;
        reasons.push(`vector:${vector.toFixed(2)}`);
      }
      const { titleHits, bodyHits } = keywordBreakdown(claim, tokens);
      if (titleHits > 0) {
        score += titleHits * 80;
        reasons.push(`title:${titleHits}`);
      }
      if (bodyHits > 0) {
        score += bodyHits * 15;
        reasons.push(`body:${bodyHits}`);
      }
      const structured = options.context ? structuredMatch(claim, options.context) : false;
      if (structured) {
        score += 800;
        reasons.push('structured');
      }
      // 弱命中（仅 FTS 单词、孤立的一个泛词标题命中）不算相关依据；主动 search 保持宽松。
      const relevant = structured || vectorHit
        || (strict
          ? (titleHits >= 2 || bodyHits >= 2 || (titleHits >= 1 && bodyHits >= 1))
          : (titleHits >= 1 || bodyHits >= 1));
      if (relevant && typeof claim.use_count === 'number') score += Math.min(claim.use_count, 20) * 2;
      ranked.push({
        ...claim,
        tokens: claimCardTokens(claim),
        score: Math.round(score * 100) / 100,
        ...(relevant && reasons.length > 0 ? { match_reason: reasons.join(',') } : {}),
      });
    }
    ranked.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const at = String(a.observed_at ?? '');
      const bt = String(b.observed_at ?? '');
      if (at !== bt) return bt.localeCompare(at);
      return String(a.id).localeCompare(String(b.id));
    });
    return ranked;
  }

  async retrieve(request) {
    const started = Date.now();
    const context = request.context;
    if (!isObject(context)) throw schemaError('context must be an object');
    const scope = normalizeScope(context.scope);
    const asOf = timestampOr(context.as_of, nowIso(), 'context.as_of');
    const k = Math.min(200, Math.max(1, Number.isInteger(request.k) ? request.k : 10));
    const exclude = isObject(request.exclude) ? request.exclude : {};
    const text = retrieveQueryText(context);
    const options = { scopeJson: scope.json, asOf, exclude };
    const claims = this.activeRows({ ...options, limit: 5000 });
    const fts = this.ftsRanks(text, { ...options, limit: 500 });
    const vectorText = vectorQueryText(context) || text;
    const vectors = this.embeddingIndex ? await this.embeddingIndex.queryScores(claims, vectorText) : new Map();
    const strongEnabled = this.strongPush?.enabled === true;
    const strongIds = strongEnabled ? this.strongPush.consume(context.session_id) : [];
    const strongIdSet = new Set(strongIds);
    const ranked = this.rankClaims(claims, { text, context, fts, vectors })
      .filter((claim) => (typeof claim.match_reason === 'string' && claim.match_reason.length > 0)
        || strongIdSet.has(claim.id)
        || (!strongEnabled && (claim.memory_class === 'core' || claim.strength === 'hard')));
    ranked.sort((a, b) => {
      if (strongEnabled) {
        const aPicked = strongIdSet.has(a.id) ? 1 : 0;
        const bPicked = strongIdSet.has(b.id) ? 1 : 0;
        if (bPicked !== aPicked) return bPicked - aPicked;
      } else {
        const aStrong = a.memory_class === 'core' || a.strength === 'hard' ? 1 : 0;
        const bStrong = b.memory_class === 'core' || b.strength === 'hard' ? 1 : 0;
        if (bStrong !== aStrong) return bStrong - aStrong;
      }
      if (b.score !== a.score) return b.score - a.score;
      const at = String(a.observed_at ?? '');
      const bt = String(b.observed_at ?? '');
      if (at !== bt) return bt.localeCompare(at);
      return String(a.id).localeCompare(String(b.id));
    });
    // 强推项必须全部进入本次结果（不受普通 k 截断挤掉），普通相关项补足剩余名额。
    const picked = strongIds
      .map((id) => ranked.find((claim) => claim.id === id))
      .filter(Boolean);
    const rest = ranked.filter((claim) => !strongIdSet.has(claim.id));
    const selected = [...picked, ...rest.slice(0, Math.max(0, k - picked.length))];
    if (strongEnabled) {
      this.strongPush.observe(context.session_id, context, claims);
    }
    const guards = [];
    const seenGuards = new Set();
    for (const claim of claims) {
      const guard = guardFromClaim(claim);
      if (!guard || seenGuards.has(guard.claim_id)) continue;
      seenGuards.add(guard.claim_id);
      guards.push(guard);
      if (guards.length >= 50) break;
    }
    const totalTokens = selected.reduce((sum, claim) => sum + claim.tokens, 0);
    try {
      const coreCount = selected.filter((claim) => claim.memory_class === 'core').length;
      const hardCount = selected.filter((claim) => claim.strength === 'hard').length;
      const softCount = selected.filter((claim) => claim.memory_class !== 'core' && claim.strength !== 'hard').length;
      this.db.prepare(`
        INSERT INTO retrieval_log
          (id, at, session_id, turn, step, claim_ids_json, returned_count, core_count, hard_count, soft_count, guard_count, query_tokens, elapsed_ms, truncated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(), nowIso(), context.session_id ?? null,
        Number.isInteger(context.turn) ? context.turn : null,
        Number.isInteger(context.step) ? context.step : null,
        JSON.stringify(selected.map((claim) => claim.id)),
        selected.length, coreCount, hardCount, softCount,
        guards.length, countTokens(text), Date.now() - started, ranked.length > selected.length ? 1 : 0,
      );
    } catch {
      // 统计记录失败不影响检索。
    }
    return {
      server_time: nowIso(),
      service_version: this.serviceVersion,
      capabilities: CAPABILITIES,
      tokenizer: this.tokenizer,
      claims: selected,
      guards,
      meta: {
        elapsed_ms: Date.now() - started,
        query_tokens: countTokens(text),
        budget_used: totalTokens,
        truncated: ranked.length > selected.length,
      },
    };
  }

  observe(request) {
    if (!Array.isArray(request.events) || request.events.length === 0) throw schemaError('events must be a non-empty array');
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO observe_events
        (event_id, type, session_id, turn, seq, observed_at, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let accepted = 0;
    let duplicates = 0;
    const acceptedIds = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const event of request.events) {
        if (!isObject(event)) throw schemaError('each observe event must be an object');
        const eventId = requireString(event.event_id, 'event.event_id');
        if (!EVENT_TYPES.has(event.type)) throw schemaError(`unknown observe event type ${String(event.type)}`);
        const observedAt = timestampOr(event.observed_at, null, 'event.observed_at');
        if (!observedAt) throw schemaError('event.observed_at is required');
        if (!isObject(event.payload)) throw schemaError('event.payload must be an object');
        const result = statement.run(
          eventId, event.type, event.session_id ?? null,
          Number.isInteger(event.turn) ? event.turn : null,
          Number.isInteger(event.seq) ? event.seq : null,
          observedAt, JSON.stringify(event.payload), nowIso(),
        );
        if (result.changes > 0) {
          accepted += 1;
          acceptedIds.push(eventId);
        } else {
          duplicates += 1;
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return { accepted, duplicates, event_ids: acceptedIds };
  }

  feedback(request) {
    if (!Array.isArray(request.items) || request.items.length === 0) throw schemaError('items must be a non-empty array');
    const insert = this.db.prepare(`
      INSERT INTO feedback (id, claim_id, session_id, turn, step, outcome, note, at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const bump = this.db.prepare(`
      UPDATE claims
      SET use_count = use_count + 1, last_used_at = ?, updated_at = ?
      WHERE id = ? AND version = (
        SELECT version FROM claims WHERE id = ? ORDER BY version DESC LIMIT 1
      )
    `);
    const latest = this.db.prepare('SELECT version, status FROM claims WHERE id = ? ORDER BY version DESC LIMIT 1');
    const refute = this.db.prepare(`
      UPDATE claims SET status = 'refuted', review_status = 'rejected', updated_at = ?
      WHERE id = ? AND version = ?
    `);
    const uncertain = this.db.prepare(`
      UPDATE claims SET status = 'uncertain', review_status = 'unreviewed', updated_at = ?
      WHERE id = ? AND version = ?
    `);
    let accepted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of request.items) {
        if (!isObject(item)) throw schemaError('each feedback item must be an object');
        const claimId = requireString(item.claim_id, 'feedback.claim_id');
        if (!FEEDBACK_OUTCOMES.has(item.outcome)) throw schemaError(`unknown feedback outcome ${String(item.outcome)}`);
        const at = timestampOr(item.at, null, 'feedback.at');
        if (!at) throw schemaError('feedback.at is required');
        insert.run(randomUUID(), claimId, item.session_id ?? null,
          Number.isInteger(item.turn) ? item.turn : null,
          Number.isInteger(item.step) ? item.step : null,
          item.outcome, item.note ?? null, at, nowIso());
        if (item.outcome === 'used' || item.outcome === 'verified') {
          bump.run(at, nowIso(), claimId, claimId);
        } else {
          const row = latest.get(claimId);
          if (row && (row.status === 'active' || row.status === 'uncertain')) {
            if (item.outcome === 'refuted') refute.run(nowIso(), claimId, row.version);
            else if (item.outcome === 'misapplied') uncertain.run(nowIso(), claimId, row.version);
          }
        }
        accepted += 1;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return { accepted, duplicates: 0 };
  }

  remember(request) {
    const input = request.claim;
    if (!isObject(input)) throw schemaError('claim must be an object');
    const requestedBy = request.requested_by;
    if (!['agent', 'user', 'system'].includes(requestedBy)) throw schemaError('requested_by must be agent, user, or system');
    const kind = input.kind;
    if (!KINDS.has(kind)) throw schemaError(`unknown claim kind ${String(kind)}`);
    const title = requireString(input.title, 'claim.title');
    const scope = normalizeScope(input.scope);
    const now = nowIso();
    let id = typeof input.id === 'string' && input.id.length > 0 ? input.id : null;
    const inputFactKey = optionalString(input.fact_key, 'claim.fact_key');
    const factKey = inputFactKey || id || `claim_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    const memoryClass = input.memory_class ?? 'retrieval';
    const strength = input.strength ?? 'soft';
    if (!MEMORY_CLASSES.has(memoryClass)) throw schemaError(`unknown memory_class ${String(memoryClass)}`);
    if (!STRENGTHS.has(strength)) throw schemaError(`unknown strength ${String(strength)}`);
    if ((memoryClass === 'core' || strength === 'hard') && kind !== 'constraint') {
      throw schemaError('core/hard claims must be kind=constraint');
    }
    if (input.visibility !== undefined && !VISIBILITIES.has(input.visibility)) throw schemaError(`unknown visibility ${String(input.visibility)}`);
    for (const field of [
      'title', 'gist', 'applies_when', 'must', 'must_not', 'instead', 'because',
      'symptom', 'situation', 'action', 'result', 'lesson',
    ]) {
      checkTextFieldLength(input[field], `claim.${field}`);
    }

    const active = this.db.prepare(`
      SELECT * FROM claims
      WHERE fact_key = ? AND scope_key = ? AND status = 'active' AND forgotten_at IS NULL
      LIMIT 1
    `).get(factKey, scope.json);
    if (!id && active) id = active.id;
    if (!id) id = factKey;

    const tombstone = this.db.prepare(`
      SELECT 1 FROM forgotten_claims
      WHERE (claim_id IS NOT NULL AND claim_id = ?)
         OR (fact_key IS NOT NULL AND fact_key = ? AND scope_key = ?)
      LIMIT 1
    `).get(id, factKey, scope.json);
    if (tombstone) throw new ServiceError('FORBIDDEN', 'this claim or fact_key was forgotten; it cannot be recreated implicitly');

    const maxVersion = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM claims WHERE id = ?').get(id).version;
    const version = Number(maxVersion) + 1;
    const reviewStatus = requestedBy === 'user' ? 'approved' : 'unreviewed';
    const status = requestedBy === 'user' ? 'active' : 'uncertain';
    const authority = requestedBy === 'user' ? 'user' : requestedBy === 'system' ? 'imported' : 'inferred';
    const evidence = Array.isArray(request.evidence) ? request.evidence
      : Array.isArray(input.evidence) ? input.evidence : [];
    const newClaim = {
      id, version, fact_key: factKey, kind, memory_class: memoryClass, strength, title,
      gist: optionalString(input.gist, 'claim.gist'),
      applies_when: optionalString(input.applies_when, 'claim.applies_when'),
      must: optionalString(input.must, 'claim.must'),
      must_not: optionalString(input.must_not, 'claim.must_not'),
      instead: optionalString(input.instead, 'claim.instead'),
      because: optionalString(input.because, 'claim.because'),
      symptom: optionalString(input.symptom, 'claim.symptom'),
      failure_match: validateFailureMatch(input.failure_match),
      verify: validateVerify(input.verify),
      situation: optionalString(input.situation, 'claim.situation'),
      action: optionalString(input.action, 'claim.action'),
      result: optionalString(input.result, 'claim.result'),
      lesson: optionalString(input.lesson, 'claim.lesson'),
      scope: scope.scope,
      scope_json: scope.json,
      scope_key: scope.json,
      visibility: input.visibility ?? 'private',
      status,
      review_status: reviewStatus,
      authority,
      confidence: typeof input.confidence === 'number' ? Math.min(1, Math.max(0, input.confidence)) : undefined,
      evidence_count: evidence.length,
      memory_limit_tokens: Number.isInteger(input.memory_limit_tokens) ? input.memory_limit_tokens : undefined,
      importance: typeof input.importance === 'number' ? Math.min(1, Math.max(0, input.importance)) : undefined,
      use_count: 0,
      owner: input.owner,
      categories: Array.isArray(input.categories) ? input.categories : undefined,
      tags: Array.isArray(input.tags) ? input.tags : undefined,
      relations: Array.isArray(input.relations) ? input.relations : undefined,
      source: input.source,
      observed_at: timestampOr(input.observed_at, now, 'claim.observed_at'),
      valid_from: timestampOr(input.valid_from, now, 'claim.valid_from'),
      valid_to: timestampOr(input.valid_to, null, 'claim.valid_to'),
      invalidated_at: null,
      verified_at: timestampOr(input.verified_at, null, 'claim.verified_at'),
      supersedes: active ? [`${active.id}@${active.version}`] : undefined,
      created_at: now,
      updated_at: now,
    };
    newClaim.tokens = claimCardTokens(newClaim);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (active && requestedBy === 'user') {
        this.db.prepare(`
          UPDATE claims
          SET status = 'superseded', superseded_by = ?, invalidated_at = ?, updated_at = ?
          WHERE id = ? AND version = ?
        `).run(`${id}@${version}`, now, now, active.id, active.version);
      }
      insertClaim(this.db, newClaim);
      const evidenceStatement = this.db.prepare(`
        INSERT INTO evidence
          (id, claim_id, claim_version, event_id, type, source_json, observed_at, excerpt, hash, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const item of evidence) {
        if (!isObject(item)) throw schemaError('each evidence item must be an object');
        const evidenceId = typeof item.id === 'string' && item.id.length > 0 ? item.id : randomUUID();
        const type = item.type ?? 'imported';
        if (!EVENT_TYPES.has(type)) throw schemaError(`unknown evidence type ${String(type)}`);
        const observedAt = timestampOr(item.observed_at, now, 'evidence.observed_at');
        const source = item.source ?? input.source ?? {};
        evidenceStatement.run(
          evidenceId, id, version, item.event_id ?? null, type,
          JSON.stringify(source), observedAt,
          typeof item.excerpt === 'string' ? item.excerpt : null,
          evidenceHash(item), now,
        );
      }
      audit(this.db, requestedBy, 'remember', id, version, null, { fact_key: factKey });
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return { claim_id: id, review_status: reviewStatus };
  }

  read(request) {
    const claimId = requireString(request.claim_id, 'claim_id');
    const row = this.db.prepare(`
      SELECT c.* FROM claims c
      WHERE c.id = ? AND c.forgotten_at IS NULL
      ORDER BY CASE WHEN c.status = 'active' THEN 0 ELSE 1 END, c.version DESC
      LIMIT 1
    `).get(claimId);
    if (!row) throw new ServiceError('NOT_FOUND', `claim ${claimId} not found`);
    return { claim: claimCard(claimFromRow(row)) };
  }

  async search(request) {
    const queryText = requireString(request.query, 'query');
    const scope = normalizeScope(request.scope);
    const now = nowIso();
    const k = Math.min(200, Math.max(1, Number.isInteger(request.k) ? request.k : 10));
    const options = { scopeJson: scope.json, asOf: now };
    const claims = this.activeRows({ ...options, limit: 5000 });
    const fts = this.ftsRanks(queryText, { ...options, limit: 500 });
    const vectors = this.embeddingIndex ? await this.embeddingIndex.queryScores(claims, queryText) : new Map();
    const ranked = this.rankClaims(claims, { text: queryText, fts, vectors, strict: false })
      .filter((claim) => typeof claim.match_reason === 'string' && claim.match_reason.length > 0);
    return { claims: ranked.slice(0, k) };
  }

  guard(request) {
    if (!isObject(request.tool)) throw schemaError('tool must be an object');
    const toolName = requireString(request.tool.name, 'tool.name');
    const argsText = typeof request.tool.arguments === 'string' ? request.tool.arguments : JSON.stringify(request.tool.arguments ?? {});
    const contextScope = request.context?.scope;
    const scopeJson = isObject(contextScope) ? normalizeScope(contextScope).json : null;
    const now = nowIso();
    const rows = this.activeRows({ ...(scopeJson ? { scopeJson } : {}), asOf: now, limit: 2000 });
    for (const claim of rows) {
      if (claim.kind !== 'negative_result') continue;
      if (!matchesToolGuard(claim.failure_match, toolName, argsText)) continue;
      return {
        decision: 'deny',
        reason: claim.symptom || claim.must_not || claim.title,
        ...(claim.instead ? { instead: claim.instead } : {}),
        ...(isObject(claim.verify) ? { verify: claim.verify } : {}),
        claim_ids: [claim.id],
      };
    }
    return { decision: 'allow' };
  }

  forget(request) {
    if (!isObject(request.targets)) throw schemaError('targets must be an object');
    const claimIds = stringList(request.targets.claim_ids, 'targets.claim_ids');
    const factKeys = stringList(request.targets.fact_keys, 'targets.fact_keys');
    if (claimIds.length === 0 && factKeys.length === 0) throw schemaError('targets must contain claim_ids or fact_keys');
    if (request.mode !== 'soft' && request.mode !== 'hard') throw schemaError('mode must be soft or hard');
    const scopeJson = request.targets.scope ? normalizeScope(request.targets.scope).json : null;
    const targetConditions = [];
    const targetParams = [];
    if (claimIds.length > 0) {
      targetConditions.push(`c.id IN (${claimIds.map(() => '?').join(',')})`);
      targetParams.push(...claimIds);
    }
    if (factKeys.length > 0) {
      targetConditions.push(`c.fact_key IN (${factKeys.map(() => '?').join(',')})`);
      targetParams.push(...factKeys);
    }
    let where = `(${targetConditions.join(' OR ')})`;
    const params = [...targetParams];
    if (scopeJson) {
      const scope = scopeSql('c', scopeJson);
      where += ` AND ${scope.sql}`;
      params.push(...scope.params);
    }
    const rows = this.db.prepare(`SELECT c.* FROM claims c WHERE (${where})`).all(...params);
    const ids = [...new Set(rows.map((row) => row.id))];
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        this.db.prepare(`
          INSERT INTO forgotten_claims (claim_id, fact_key, scope_key, mode, forgotten_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(row.id, row.fact_key, row.scope_key, request.mode, now);
      }
      if (factKeys.length > 0 && ids.length === 0 && scopeJson) {
        for (const factKey of factKeys) {
          this.db.prepare(`
            INSERT INTO forgotten_claims (claim_id, fact_key, scope_key, mode, forgotten_at)
            VALUES (NULL, ?, ?, ?, ?)
          `).run(factKey, scopeJson, request.mode, now);
        }
      }
      if (request.mode === 'soft') {
        for (const row of rows) {
          this.db.prepare('UPDATE claims SET forgotten_at = ?, updated_at = ? WHERE id = ? AND version = ?')
            .run(now, now, row.id, row.version);
        }
        for (const id of ids) audit(this.db, 'local', 'forget.soft', id, null, request.reason ?? null, { mode: 'soft' });
        this.db.exec('COMMIT');
        return { removed: 0, tombstoned: ids.length, forgotten_at: now };
      }
      for (const id of ids) {
        this.db.prepare('DELETE FROM claims WHERE id = ?').run(id);
        audit(this.db, 'local', 'forget.hard', id, null, request.reason ?? null, { mode: 'hard' });
      }
      this.db.exec('COMMIT');
      return { removed: ids.length, tombstoned: 0, forgotten_at: now };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  history(request) {
    const claimIds = stringList(request.claim_ids, 'claim_ids', 200);
    const scopeJson = request.scope ? normalizeScope(request.scope).json : null;
    let ids = claimIds;
    if (ids.length === 0) {
      const scope = scopeJson ? scopeSql('c', scopeJson) : { sql: '1 = 1', params: [] };
      ids = this.db.prepare(`SELECT DISTINCT c.id FROM claims c WHERE ${scope.sql} ORDER BY c.id LIMIT 200`)
        .all(...scope.params).map((row) => row.id);
    }
    const items = [];
    for (const id of ids) {
      const rows = this.db.prepare('SELECT c.* FROM claims c WHERE c.id = ? ORDER BY c.version DESC').all(id);
      if (rows.length === 0) continue;
      const transitions = this.db.prepare('SELECT actor, action, at, note, metadata_json FROM audit_log WHERE claim_id = ? ORDER BY at ASC')
        .all(id).map((row) => ({
          actor: row.actor, action: row.action, at: row.at,
          ...(row.note ? { note: row.note } : {}),
          ...(row.metadata_json ? { metadata: JSON.parse(row.metadata_json) } : {}),
        }));
      const last = transitions[transitions.length - 1];
      items.push({
        claim_id: id,
        versions: rows.map(claimFromRow),
        transitions,
        ...(last?.actor ? { actor: last.actor } : {}),
        ...(last?.at ? { time: last.at } : {}),
      });
    }
    return { items };
  }

  restore(request) {
    const claimId = requireString(request.claim_id, 'claim_id');
    const rows = this.db.prepare('SELECT * FROM claims WHERE id = ? ORDER BY version DESC').all(claimId);
    if (rows.length === 0) throw new ServiceError('NOT_FOUND', `claim ${claimId} not found`);
    const wasForgotten = rows.some((row) => row.forgotten_at !== null && row.forgotten_at !== undefined);
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE claims SET forgotten_at = NULL, updated_at = ? WHERE id = ?').run(now, claimId);
      this.db.prepare('DELETE FROM forgotten_claims WHERE claim_id = ? OR (fact_key = ? AND scope_key = ?)')
        .run(claimId, rows[0].fact_key, rows[0].scope_key);
      audit(this.db, 'local', 'restore', claimId, null, null);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return { claim_id: claimId, restored: wasForgotten };
  }

  export(request) {
    const scope = normalizeScope(request.scope);
    const scopeCondition = scopeSql('c', scope.json);
    const rows = this.db.prepare(`
      SELECT c.* FROM claims c
      WHERE c.forgotten_at IS NULL AND ${scopeCondition.sql}
      ORDER BY c.id, c.version
      LIMIT 2000
    `).all(...scopeCondition.params);
    const claims = rows.map(claimFromRow);
    const ids = [...new Set(rows.map((row) => row.id))];
    let evidence = [];
    if (ids.length > 0) {
      evidence = this.db.prepare(`SELECT * FROM evidence WHERE claim_id IN (${ids.map(() => '?').join(',')}) ORDER BY claim_id, claim_version`)
        .all(...ids).map((row) => ({
          id: row.id, claim_id: row.claim_id, claim_version: row.claim_version,
          event_id: row.event_id, type: row.type, source: row.source_json ? JSON.parse(row.source_json) : undefined,
          observed_at: row.observed_at, excerpt: row.excerpt, hash: row.hash,
        }));
    }
    return {
      format: request.format || 'json',
      schema_version: 'memx-v2-1',
      data: { claims, evidence },
    };
  }

  review(request) {
    const claimId = requireString(request.claim_id, 'claim_id');
    if (!REVIEW_ACTIONS.has(request.action)) throw schemaError(`unknown review action ${String(request.action)}`);
    const row = this.db.prepare('SELECT * FROM claims WHERE id = ? ORDER BY version DESC LIMIT 1').get(claimId);
    if (!row) throw new ServiceError('NOT_FOUND', `claim ${claimId} not found`);
    const now = nowIso();
    let reviewStatus = row.review_status;
    let status = row.status;
    let otherActive = null;
    if (request.action === 'approve') {
      reviewStatus = 'approved';
      if (status === 'uncertain') {
        status = 'active';
        otherActive = this.db.prepare(`
          SELECT id, version FROM claims
          WHERE fact_key = ? AND scope_key = ? AND status = 'active'
            AND forgotten_at IS NULL AND NOT (id = ? AND version = ?)
          LIMIT 1
        `).get(row.fact_key, row.scope_key, row.id, row.version);
      }
    } else if (request.action === 'reject') {
      reviewStatus = 'rejected';
      if (status === 'active' || status === 'uncertain') status = 'refuted';
    } else {
      reviewStatus = 'unreviewed';
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (otherActive) {
        this.db.prepare(`
          UPDATE claims
          SET status = 'superseded', superseded_by = ?, invalidated_at = ?, updated_at = ?
          WHERE id = ? AND version = ?
        `).run(`${row.id}@${row.version}`, now, now, otherActive.id, otherActive.version);
      }
      this.db.prepare('UPDATE claims SET review_status = ?, status = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(reviewStatus, status, now, row.id, row.version);
      audit(this.db, request.reviewer ?? 'local', `review.${request.action}`, row.id, row.version, request.note ?? null);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return {
      claim_id: row.id,
      review_status: reviewStatus,
      ...(request.reviewer ? { reviewer: request.reviewer } : {}),
      at: now,
    };
  }
}
