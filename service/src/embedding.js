import { claimFromRow, nowIso } from './db.js';

function vectorToBuffer(vector) {
  const floats = new Float32Array(vector);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

function bufferToVector(value) {
  if (!value) return null;
  const buffer = value instanceof Uint8Array ? value : Buffer.from(value);
  if (buffer.byteLength === 0 || buffer.byteLength % 4 !== 0) return null;
  const floats = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
  return Array.from(floats);
}

function cosine(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return null;
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    dot += x * y;
    a += x * x;
    b += y * y;
  }
  if (a === 0 || b === 0) return null;
  return dot / Math.sqrt(a * b);
}

export function embeddingText(claim) {
  const title = typeof claim.title === 'string' ? claim.title.trim() : '';
  const fields = [
    claim.gist, claim.applies_when, claim.must, claim.must_not, claim.instead, claim.because, claim.symptom,
  ].filter((value) => typeof value === 'string' && value.trim().length > 0);
  // 只用自然语言字段，避免 JSON 键名、scope、status 等元数据干扰向量语义。
  return [title, title, ...fields].filter(Boolean).join('。').slice(0, 2000);
}

/**
 * 可选的后台向量索引。provider 可以指向远端 embedding 服务，
 * 也可以指向本机的 OpenAI-compatible embedding 服务。
 */
export class EmbeddingIndex {
  constructor({ db, client, batchSize = 16, intervalMs = 10_000, weight = 0.75, log } = {}) {
    this.db = db;
    this.client = client;
    this.batchSize = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 16;
    this.intervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 10_000;
    this.weight = Number.isFinite(weight) ? weight : 0.75;
    this.log = typeof log === 'function' ? log : null;
    this.timer = undefined;
    this.running = false;
    this.enabled = Boolean(client);
    this.model = client?.model;
  }

  health() {
    return this.enabled ? {
      embedding_model: this.model,
      index_version: 'claim-vectors-1',
      retrieval_modes: ['fts', 'vector', 'structured'],
    } : null;
  }

  start() {
    if (!this.enabled || this.timer !== undefined) return;
    this.timer = setInterval(() => { void this.embedPending(); }, this.intervalMs);
    this.timer.unref?.();
    void this.embedPending();
  }

  stop() {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async embedPending() {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      const rows = this.db.prepare(`
        SELECT c.* FROM claims c
        LEFT JOIN claim_vectors v
          ON v.claim_id = c.id AND v.claim_version = c.version AND v.model = ?
        WHERE v.claim_id IS NULL
          AND c.forgotten_at IS NULL
          AND c.status IN ('active', 'uncertain')
        ORDER BY c.rowid DESC
        LIMIT ?
      `).all(this.model, this.batchSize);
      if (rows.length === 0) return;
      const claims = rows.map(claimFromRow);
      const texts = claims.map(embeddingText);
      const vectors = await this.client.embed(texts);
      const statement = this.db.prepare(`
        INSERT INTO claim_vectors
          (claim_id, claim_version, model, dimension, vector, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(claim_id, claim_version, model) DO UPDATE SET
          dimension = excluded.dimension,
          vector = excluded.vector,
          updated_at = excluded.updated_at
      `);
      const now = nowIso();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (let i = 0; i < claims.length; i += 1) {
          const claim = claims[i];
          const vector = vectors[i];
          if (!Array.isArray(vector) || vector.length === 0) continue;
          statement.run(claim.id, claim.version, this.model, vector.length, vectorToBuffer(vector), now);
        }
        this.db.exec('COMMIT');
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } catch (error) {
      this.log?.(`embedding index failed: ${error?.message ?? String(error)}`);
    } finally {
      this.running = false;
    }
  }

  async queryScores(claims, text) {
    if (!this.enabled || !Array.isArray(claims) || claims.length === 0) return new Map();
    if (typeof text !== 'string' || text.trim().length === 0) return new Map();
    let query;
    try {
      const vectors = await this.client.embed([text.slice(0, 4000)]);
      query = vectors[0];
    } catch (error) {
      this.log?.(`embedding query failed: ${error?.message ?? String(error)}`);
      return new Map();
    }
    if (!Array.isArray(query) || query.length === 0) return new Map();
    const rows = this.db.prepare('SELECT claim_id, claim_version, vector FROM claim_vectors WHERE model = ?').all(this.model);
    const byKey = new Map();
    for (const row of rows) {
      const vector = bufferToVector(row.vector);
      if (vector) byKey.set(`${row.claim_id}@${row.claim_version}`, vector);
    }
    const scores = new Map();
    for (const claim of claims) {
      const vector = byKey.get(`${claim.id}@${claim.version}`);
      if (!vector) continue;
      const score = cosine(query, vector);
      if (score !== null) scores.set(claim.id, score);
    }
    return scores;
  }
}
