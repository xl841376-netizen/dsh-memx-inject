import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { MemoryService, ServiceError } from '../src/service.js';

function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return { db, service: new MemoryService(db) };
}

const scope = { user: 'root', project: 'mod-framework' };
const context = {
  session_id: 'session-1',
  turn: 1,
  step: 1,
  cwd: '/root/work/mod-framework',
  scope,
  recent: {
    users: [{ text: 'GPU fault patch 怎么处理' }],
    tools: [],
    errors: [],
    paths: [],
    symbols: [],
  },
};

test('health reports the SQLite service identity', (t) => {
  const { service } = fixture(t);
  const health = service.health();
  assert.equal(health.service_version, '0.1.0');
  assert.equal(health.tokenizer, 'chars-mixed-v1');
  assert.deepEqual(health.retrieval_modes, ['fts', 'structured']);
});

test('remember -> retrieve -> search -> read', async (t) => {
  const { service } = fixture(t);
  const remembered = service.remember({
    requested_by: 'user',
    claim: {
      kind: 'fact',
      fact_key: 'gpu.lock',
      title: 'GPU fault patch uses the lock',
      gist: 'GPU fault patch requires lock before programming',
      must: 'take the GPU lock',
      scope,
    },
  });
  assert.equal(remembered.review_status, 'approved');
  const retrieved = await service.retrieve({ context, k: 10 });
  assert.equal(retrieved.claims.length, 1);
  assert.equal(retrieved.claims[0].id, remembered.claim_id);
  assert.ok(retrieved.claims[0].tokens > 0);
  const searched = await service.search({ query: 'GPU lock', scope, k: 10 });
  assert.equal(searched.claims.length, 1);
  const read = service.read({ claim_id: remembered.claim_id });
  assert.equal(read.claim.title, 'GPU fault patch uses the lock');
});

test('remember creates versions and supersedes the old active claim', (t) => {
  const { service } = fixture(t);
  const first = service.remember({
    requested_by: 'user',
    claim: { kind: 'constraint', fact_key: 'answer.style', title: 'short answer', scope },
  });
  const second = service.remember({
    requested_by: 'user',
    claim: { kind: 'constraint', fact_key: 'answer.style', title: 'answer with evidence', scope },
  });
  assert.equal(first.claim_id, second.claim_id);
  const history = service.history({ claim_ids: [first.claim_id] });
  assert.equal(history.items[0].versions.length, 2);
  assert.equal(history.items[0].versions[0].title, 'answer with evidence');
  assert.equal(history.items[0].versions[1].status, 'superseded');
});

test('observe is idempotent by event_id', (t) => {
  const { service } = fixture(t);
  const event = {
    event_id: 'event-1',
    type: 'tool_failure',
    session_id: 'session-1',
    turn: 1,
    observed_at: new Date().toISOString(),
    payload: { tool: 'bash', error: 'exit 1' },
  };
  const first = service.observe({ events: [event] });
  const second = service.observe({ events: [event] });
  assert.deepEqual([first.accepted, first.duplicates], [1, 0]);
  assert.deepEqual([second.accepted, second.duplicates], [0, 1]);
});

test('negative_result produces guards and blocks matching tool calls', async (t) => {
  const { service } = fixture(t);
  service.remember({
    requested_by: 'user',
    claim: {
      kind: 'negative_result',
      fact_key: 'gpu.ccu.non_periodic',
      title: 'do not run gpu reset',
      symptom: 'GPU reset hangs',
      failure_match: { tool: 'bash', arguments_contains: 'gpu-reset' },
      instead: 'check the target first',
      scope,
    },
  });
  const retrieved = await service.retrieve({ context, k: 10 });
  assert.equal(retrieved.guards.length, 1);
  const guard = service.guard({
    tool: { name: 'bash', arguments: '{"command":"gpu-reset"}' },
    context: { scope },
  });
  assert.equal(guard.decision, 'deny');
  assert.equal(guard.claim_ids[0], retrieved.guards[0].claim_id);
});

test('soft forget removes a claim from retrieval and read', async (t) => {
  const { service } = fixture(t);
  const remembered = service.remember({
    requested_by: 'user',
    claim: { kind: 'fact', fact_key: 'temp', title: 'temporary fact', scope },
  });
  const forgot = service.forget({ targets: { claim_ids: [remembered.claim_id] }, mode: 'soft' });
  assert.equal(forgot.tombstoned, 1);
  assert.throws(
    () => service.read({ claim_id: remembered.claim_id }),
    (error) => error instanceof ServiceError && error.code === 'NOT_FOUND',
  );
  assert.equal((await service.retrieve({ context, k: 10 })).claims.length, 0);
});
