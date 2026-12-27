import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = '2';
const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url));

export function nowIso() {
  return new Date().toISOString();
}

export function normalizeIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function parseJson(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function claimFromRow(row) {
  if (!row) return null;
  const claim = {
    id: row.id,
    version: row.version,
    fact_key: row.fact_key,
    kind: row.kind,
    memory_class: row.memory_class,
    strength: row.strength,
    title: row.title,
    scope: parseJson(row.scope_json) ?? {},
    visibility: row.visibility,
    status: row.status,
    review_status: row.review_status,
    authority: row.authority,
    evidence_count: row.evidence_count,
    tokens: row.tokens,
    observed_at: row.observed_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  const optional = {
    gist: row.gist,
    applies_when: row.applies_when,
    must: row.must,
    must_not: row.must_not,
    instead: row.instead,
    because: row.because,
    symptom: row.symptom,
    situation: row.situation,
    action: row.action,
    result: row.result,
    lesson: row.lesson,
    confidence: row.confidence,
    memory_limit_tokens: row.memory_limit_tokens,
    importance: row.importance,
    use_count: row.use_count,
    last_used_at: row.last_used_at,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    invalidated_at: row.invalidated_at,
    verified_at: row.verified_at,
    superseded_by: row.superseded_by,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== null && value !== undefined) claim[key] = value;
  }
  const jsonFields = {
    failure_match: row.failure_match,
    verify: row.verify,
    owner: row.owner_json,
    categories: row.categories_json,
    tags: row.tags_json,
    relations: row.relations_json,
    source: row.source_json,
    supersedes: row.supersedes_json,
  };
  for (const [key, raw] of Object.entries(jsonFields)) {
    const value = parseJson(raw);
    if (value !== undefined) claim[key] = value;
  }
  return claim;
}

export function openDatabase(dbPath) {
  const target = dbPath === ':memory:' ? dbPath : resolve(dbPath);
  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(target);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (target !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schema);
  const version = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  const current = version ? Number(version.value) : 0;
  if (!Number.isInteger(current) || current > Number(SCHEMA_VERSION)) {
    db.close();
    throw new Error(`unsupported database schema version ${version?.value ?? 'unknown'}; max supported ${SCHEMA_VERSION}`);
  }
  if (current < Number(SCHEMA_VERSION)) {
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
  }
  if (!db.prepare('SELECT value FROM meta WHERE key = ?').get('tokenizer')) {
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('tokenizer', 'chars-mixed-v1');
  }
  return db;
}
