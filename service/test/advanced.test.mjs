import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';
import { ObservationCompiler } from '../src/compiler.js';
import { EmbeddingIndex } from '../src/embedding.js';
import { createModelClient } from '../src/model.js';
import { startServer } from '../src/server.js';

const scope = { user: 'root', project: 'mod-framework' };
const context = {
  session_id: 'session-advanced',
  turn: 1,
  step: 1,
  cwd: '/root/work/mod-framework',
  scope,
  recent: { users: [{ text: '完全不同的问题' }], tools: [], errors: [], paths: [], symbols: [] },
};

function fixture(t, options = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const service = new MemoryService(db, options);
  return { db, service };
}

test('LLM compiler creates unreviewed claims from scoped observations', async (t) => {
  const { db, service } = fixture(t);
  const client = {
    model: 'fake-llm',
    async chat() {
      return JSON.stringify({
        claims: [{
          kind: 'constraint',
          fact_key: 'gpu.no.outer.only',
          title: '不要只改外层',
          must_not: '只改外层',
          instead: '修改核心实现',
          confidence: 0.9,
        }],
      });
    },
  };
  const compiler = new ObservationCompiler({ db, service, client, batchSize: 10 });
  const observed = service.observe({
    events: [{
      event_id: 'observe-1',
      type: 'user_correction',
      session_id: 'session-advanced',
      turn: 1,
      observed_at: new Date().toISOString(),
      payload: { text: '不要只改外层', scope },
    }],
  });
  assert.equal(observed.accepted, 1);
  await compiler.processBatch();
  const claim = db.prepare('SELECT id, status, review_status FROM claims').get();
  assert.equal(claim.status, 'uncertain');
  assert.equal(claim.review_status, 'unreviewed');
  const matchingContext = {
    ...context,
    recent: { ...context.recent, users: [{ text: '不要只改外层' }] },
  };
  assert.equal((await service.retrieve({ context: matchingContext, k: 10 })).claims.length, 0);
  service.review({ claim_id: claim.id, action: 'approve', reviewer: 'tester' });
  const retrieved = await service.retrieve({ context: matchingContext, k: 10 });
  assert.equal(retrieved.claims.length, 1);
  assert.equal(retrieved.claims[0].id, claim.id);
});

test('embedding indexes claims and participates in retrieval', async (t) => {
  const db = openDatabase(':memory:');
  const client = {
    model: 'fake-embed',
    async embed(inputs) { return inputs.map(() => [1, 0, 0]); },
  };
  const embedding = new EmbeddingIndex({ db, client, batchSize: 10, intervalMs: 60_000 });
  const service = new MemoryService(db, { embeddingIndex: embedding });
  t.after(() => db.close());
  service.remember({
    requested_by: 'user',
    claim: { kind: 'fact', fact_key: 'gpu.vector', title: 'GPU fact', scope },
  });
  await embedding.embedPending();
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM claim_vectors').get().count, 1);
  const health = service.health();
  assert.equal(health.embedding_model, 'fake-embed');
  assert.ok(health.retrieval_modes.includes('vector'));
  const retrieved = await service.retrieve({ context, k: 10 });
  assert.equal(retrieved.claims.length, 1);
  assert.match(retrieved.claims[0].match_reason ?? '', /vector/);
});

test('bearer token protects the HTTP endpoint', async (t) => {
  const { db, service } = fixture(t);
  const running = await startServer(service, { host: '127.0.0.1', port: 0, authToken: 'secret' });
  t.after(async () => { await running.close(); });
  const request = (headers) => fetch(running.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ protocol: 2, op: 'health', request_id: 'health-1' }),
  });
  const denied = await request({});
  assert.equal(denied.status, 401);
  const allowed = await request({ authorization: 'Bearer secret' });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).op, 'health');
});

test('token->user mapping rejects a different scope.user', async (t) => {
  const { db, service } = fixture(t);
  const running = await startServer(service, { host: '127.0.0.1', port: 0, authTokens: { 'token-a': 'alice' } });
  t.after(async () => { await running.close(); });
  const body = scopeOverride => ({
    protocol: 2,
    op: 'retrieve',
    request_id: 'retrieve-auth-1',
    k: 10,
    context: { ...context, scope: scopeOverride, recent: {} },
  });
  const request = (scopeOverride) => fetch(running.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer token-a' },
    body: JSON.stringify(body(scopeOverride)),
  });
  const denied = await request({ user: 'bob' });
  assert.equal(denied.status, 200);
  assert.equal((await denied.json()).error.code, 'FORBIDDEN');
  const allowed = await request({ user: 'alice' });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).op, 'retrieve');
});

test('OpenAI-compatible client supports chat and embedding endpoints', async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.endsWith('/chat/completions')) {
      res.end(JSON.stringify({ choices: [{ message: { content: 'local-model-ok' } }] }));
    } else if (req.url?.endsWith('/embeddings')) {
      res.end(JSON.stringify({
        data: body.input.map((_, index) => ({ index, embedding: [index, 1] })),
      }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const client = createModelClient({
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: 'test-local-model',
    timeoutMs: 5000,
  });
  const text = await client.chat({ system: 's', user: 'u' });
  assert.equal(text, 'local-model-ok');
  const vectors = await client.embed(['a', 'b']);
  assert.deepEqual(vectors, [[0, 1], [1, 1]]);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'test-local-model');
});

test('restore clears a soft-forgotten tombstone', (t) => {
  const { service } = fixture(t);
  const remembered = service.remember({
    requested_by: 'user',
    claim: { kind: 'fact', fact_key: 'restore-me', title: 'restore me', scope },
  });
  service.forget({ targets: { claim_ids: [remembered.claim_id] }, mode: 'soft' });
  const restored = service.restore({ claim_id: remembered.claim_id });
  assert.equal(restored.restored, true);
  assert.equal(service.read({ claim_id: remembered.claim_id }).claim.id, remembered.claim_id);
});
