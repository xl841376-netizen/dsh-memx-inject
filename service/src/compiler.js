import { nowIso } from './db.js';

const KINDS = new Set(['fact', 'constraint', 'procedure', 'negative_result', 'episodic']);
const MAX_CLAIMS = 3;

const SYSTEM_PROMPT = `你从一条 DSH 观察事件中提取可长期复用的记忆候选。
只根据事件内容作答，不要编造事件中没有的事实；不确定的内容不要提取。
只输出一个 JSON 对象，不要输出 Markdown 或其他文字：
{"claims":[{"kind":"fact|constraint|procedure|negative_result|episodic","fact_key":"stable-key","title":"short title","gist":"optional summary","applies_when":"optional trigger","must":"optional requirement","must_not":"optional prohibition","instead":"optional alternative","because":"optional reason","symptom":"optional failure symptom","situation":"optional episodic situation","action":"optional episodic action","result":"optional episodic result","lesson":"optional episodic lesson","failure_match":{"tool":"bash","arguments_contains":"optional substring","arguments_regex":"optional regex","error_regex":"optional regex"},"verify":{"command":"optional command","expect":"optional output"},"confidence":0.0}]}
规则：
- 最多 3 条；没有值得长期保留的内容时返回 {"claims":[]}；
- tool_failure 优先提取 negative_result，并尽量给出可匹配的 failure_match（工具名、参数片段或错误 regex）；
- user_correction 优先提取 constraint 或 negative_result，保留用户真正的限制/纠正；
- 不把一次性的日常对话、临时状态或未经证实的原因写成长期事实；
- 删除密钥、令牌、路径中的私密数据；不要复制整段会话。`;

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function parseClaims(text) {
  let cleaned = String(text ?? '').trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('compiler response was not a JSON object');
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || !Array.isArray(parsed.claims)) throw new Error('compiler response lacks claims[]');
  return parsed.claims;
}

function cleanClaim(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!KINDS.has(raw.kind)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) return null;
  const claim = {
    kind: raw.kind,
    title: clip(title, 240),
    memory_class: 'retrieval',
    strength: 'soft',
  };
  const stringFields = [
    'fact_key', 'gist', 'applies_when', 'must', 'must_not', 'instead', 'because',
    'symptom', 'situation', 'action', 'result', 'lesson',
  ];
  for (const field of stringFields) {
    if (typeof raw[field] === 'string' && raw[field].trim().length > 0) {
      claim[field] = clip(raw[field].trim(), field === 'fact_key' ? 200 : 2000);
    }
  }
  if (raw.failure_match && typeof raw.failure_match === 'object' && !Array.isArray(raw.failure_match)) {
    claim.failure_match = raw.failure_match;
  }
  if (raw.verify && typeof raw.verify === 'object' && !Array.isArray(raw.verify)) {
    claim.verify = raw.verify;
  }
  if (typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)) {
    claim.confidence = Math.min(1, Math.max(0, raw.confidence));
  }
  return claim;
}

/**
 * 观察事件 -> 候选记忆的异步编译器。
 * 模型只允许用于这个离线/异步步骤，不能直接修改 claim 状态或版本。
 * 产出的 claim 一律是 retrieval/soft/unreviewed，等待 review。
 */
export class ObservationCompiler {
  constructor({ db, service, client, batchSize = 5, intervalMs = 5000, log } = {}) {
    this.db = db;
    this.service = service;
    this.client = client;
    this.batchSize = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 5;
    this.intervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 5000;
    this.log = typeof log === 'function' ? log : null;
    this.timer = undefined;
    this.running = false;
    this.enabled = Boolean(client);
  }

  start() {
    if (!this.enabled || this.timer !== undefined) return;
    this.timer = setInterval(() => { void this.processBatch(); }, this.intervalMs);
    this.timer.unref?.();
    void this.processBatch();
  }

  stop() {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async processBatch() {
    if (!this.enabled || this.running) return;
    this.running = true;
    try {
      const events = this.db.prepare(`
        SELECT event_id, type, session_id, turn, seq, observed_at, payload_json
        FROM observe_events
        WHERE processed_at IS NULL
        ORDER BY created_at ASC
        LIMIT ?
      `).all(this.batchSize);
      for (const event of events) {
        let result;
        try {
          result = await this.compileEvent(event);
        } catch (error) {
          result = { error: clip(error?.message ?? String(error), 1000), model: this.client.model };
          this.log?.(`compiler failed for ${event.event_id}: ${result.error}`);
        }
        this.db.prepare('UPDATE observe_events SET processed_at = ?, result_json = ? WHERE event_id = ?')
          .run(nowIso(), JSON.stringify(result), event.event_id);
      }
    } catch (error) {
      this.log?.(`compiler batch failed: ${error?.message ?? String(error)}`);
    } finally {
      this.running = false;
    }
  }

  async compileEvent(event) {
    let payload;
    try {
      payload = JSON.parse(event.payload_json);
    } catch {
      throw new Error('observed event payload is invalid JSON');
    }
    const scope = payload?.scope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
      throw new Error('observed event has no scope; configure plugin scope so compiler can assign claims');
    }
    const subject = JSON.stringify({
      event_id: event.event_id,
      type: event.type,
      session_id: event.session_id,
      turn: event.turn,
      payload,
    }).slice(0, 8000);
    const text = await this.client.chat({
      system: SYSTEM_PROMPT,
      user: subject,
      maxTokens: 1600,
    });
    const rawClaims = parseClaims(text).slice(0, MAX_CLAIMS);
    const claimIds = [];
    for (const raw of rawClaims) {
      const claim = cleanClaim(raw);
      if (!claim) continue;
      const remembered = this.service.remember({
        requested_by: 'agent',
        claim: { ...claim, scope },
        evidence: [{
          event_id: event.event_id,
          type: event.type,
          session: event.session_id,
          turn: event.turn,
          seq: event.seq,
          observed_at: event.observed_at,
          source: { kind: 'observation', event_id: event.event_id, event_type: event.type },
          excerpt: clip(JSON.stringify(payload), 1000),
        }],
      });
      claimIds.push(remembered.claim_id);
    }
    return { model: this.client.model, claim_ids: claimIds, claims: claimIds.length };
  }
}
