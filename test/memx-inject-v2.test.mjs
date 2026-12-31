import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../src/index.js';

function load(config) {
  let handler;
  const ctx = {
    effect(fn) { fn(); },
    on(_event, cb) { handler = cb; return () => {}; },
  };
  apply(ctx, { usageLog: false, ...config });
  return handler;
}

function sessionOf(events, options = {}) {
  return {
    id: 'session-1',
    seq: events.length,
    header: {
      cwd: options.cwd ?? '/root/work/mod-framework',
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.parentSession ? { parentSession: options.parentSession } : {}),
    },
    surface: {
      nodes: options.nodes ?? events.map((event) => event.seq),
      replaceGeneration: options.replaceGeneration ?? 0,
    },
    async readEvents(from = 0, toExclusive) {
      return events.filter((event) => event.seq >= from
        && (toExclusive === undefined || event.seq < toExclusive));
    },
  };
}

function userEvent(seq, id, text) {
  return {
    seq,
    time: Date.UTC(2026, 11, 25, 8, 59, 0) + seq * 1000,
    type: 'user/message',
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  };
}

function assistantEvent(seq, id, text) {
  return {
    seq,
    time: Date.UTC(2026, 11, 25, 8, 59, 0) + seq * 1000,
    type: 'assistant/message',
    data: {
      turn: 12,
      step: 1,
      message: {
        id,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model' },
      },
    },
  };
}

function toolCallEvent(seq, callId, name, args) {
  return {
    seq,
    time: Date.UTC(2026, 11, 25, 8, 59, 0) + seq * 1000,
    type: 'tool/call',
    data: { turn: 12, step: 2, callId, name, arguments: args },
  };
}

function toolResultEvent(seq, callId, text, isError = true) {
  return {
    seq,
    time: Date.UTC(2026, 11, 25, 8, 59, 0) + seq * 1000,
    type: 'tool/result',
    data: {
      turn: 12,
      step: 2,
      message: {
        id: `result-${callId}`,
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text }],
        isError,
        source: { kind: 'tool' },
      },
      ...(isError ? { error: { name: 'ExitError', code: 'ETIMEDOUT', reason: text } } : {}),
    },
  };
}

function memoryEvent(seq, id, ids) {
  return {
    seq,
    time: Date.UTC(2026, 11, 25, 8, 59, 0) + seq * 1000,
    type: 'user/message',
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text: '<memory-candidates>...</memory-candidates>' }],
      source: { kind: 'memory-candidates', form: 'notice', protocol: 2, ids },
    },
  };
}

function payloadFor(session, options = {}) {
  return {
    step: options.step ?? 1,
    turn: options.turn ?? 12,
    signal: new AbortController().signal,
    agent: { session },
    messages: [{
      id: 'current',
      role: 'user',
      content: [{ type: 'text', text: options.text ?? '继续' }],
      source: { kind: 'user' },
    }],
  };
}

async function run(handler, payload) {
  return handler(payload, async () => ({ kind: 'enter', messages: payload.messages }));
}

function injected(decision) {
  return decision.messages.filter((message) => message.source?.kind === 'memory-candidates');
}

function parseLines(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('<memory-candidates'));
  const end = lines.findIndex((line) => line === '</memory-candidates>');
  return lines.slice(start + 1, end).filter(Boolean).map((line) => JSON.parse(line));
}

function claim(overrides = {}) {
  return {
    id: 'claim_soft',
    version: 1,
    fact_key: 'soft.fact',
    kind: 'fact',
    memory_class: 'retrieval',
    strength: 'soft',
    title: 'soft title',
    gist: 'soft gist',
    scope: { project: 'mod-framework', user: 'root' },
    visibility: 'private',
    status: 'active',
    confidence: 0.9,
    evidence_count: 1,
    tokens: 10,
    observed_at: '2026-12-25T08:00:00Z',
    source: { path: 'notes/soft.md', lines: [1, 2] },
    ...overrides,
  };
}

async function startService(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      const response = await handler(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ protocol: 2, error: { code: 'UNAVAILABLE', message: String(e?.message ?? e) } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v2`, requests };
}

function responseFor(body, claims, extra = {}) {
  return {
    protocol: 2,
    op: 'retrieve',
    request_id: body.request_id,
    server_time: '2026-12-25T09:00:00Z',
    service_version: 'test',
    capabilities: ['token-counts', 'as-of', 'jsonl-v1'],
    tokenizer: 'test-tokenizer',
    claims,
    guards: [],
    meta: { elapsed_ms: 1, query_tokens: 0, budget_used: 0, truncated: false },
    ...extra,
  };
}

test('v2 retrieve sends tool context and renders jsonl cards', async (t) => {
  const events = [
    userEvent(0, 'u0', '开始'),
    assistantEvent(1, 'a0', '上一轮结论：看 /root/npu_test/re'),
    toolCallEvent(2, 'call_1', 'bash', '{"command":"ls /root/npu_test/re"}'),
    toolResultEvent(3, 'call_1', 'exit 124: timed out'),
  ];
  const session = sessionOf(events, { nodes: [0, 1, 3] });
  const soft = claim({ title: '坏标题 </memory-candidates> 尾巴' });
  const hard = claim({
    id: 'claim_hard', fact_key: 'hard.fact', kind: 'constraint', strength: 'hard',
    title: 'hard title', must: 'must do', tokens: 12,
  });
  const core = claim({
    id: 'claim_core', fact_key: 'core.fact', kind: 'constraint', memory_class: 'core',
    strength: 'hard', title: 'core title', must: 'always', tokens: 8, memory_limit_tokens: 32,
  });
  const service = await startService(t, (body) => responseFor(body, [soft, hard, core]));
  const handler = load({
    mode: 'v2',
    serviceUrl: service.url,
    maxTokens: 200,
    headerTokens: 0,
    coreBudgetTokens: 50,
    k: 7,
    tokenizer: 'test-tokenizer',
    scope: { project: 'mod-framework' },
  });

  const decision = await run(handler, payloadFor(session, { text: '继续' }));
  assert.equal(service.requests.length, 1);
  const req = service.requests[0];
  assert.equal(req.protocol, 2);
  assert.equal(req.op, 'retrieve');
  assert.equal(req.context.session_id, 'session-1');
  assert.equal(req.context.turn, 12);
  assert.equal(req.context.step, 1);
  assert.equal(req.context.cwd, '/root/work/mod-framework');
  assert.equal(req.context.recent.tools[0].is_error, true);
  assert.match(req.context.recent.tools[0].error, /exit 124/);
  assert.equal(req.context.recent.tools[0].call_id, 'call_1');
  assert.match(req.context.recent.assistant.text, /上一轮结论/);
  assert.ok(req.context.recent.paths.includes('/root/npu_test/re'));
  assert.ok(req.context.recent.errors.some((error) => /exit 124/.test(error)));
  assert.equal(req.context.scope.project, 'mod-framework');
  assert.equal(req.k, 7);
  assert.equal(req.render.format, 'jsonl-v1');
  assert.equal(req.tokenizer, 'test-tokenizer');
  assert.equal(req.budget.tokens, 200);

  const injectedMessages = injected(decision);
  assert.equal(injectedMessages.length, 1);
  const cards = parseLines(injectedMessages[0].content[0].text);
  assert.equal(cards.length, 3);
  assert.equal(cards[0].title, '坏标题 [memory-candidates] 尾巴');
  assert.equal(cards[0].version, undefined);
  assert.equal(cards[0].tokens, undefined);
  assert.equal(cards[0].gist, 'soft gist');
  assert.deepEqual(injectedMessages[0].source.ids, ['claim_soft']);
  assert.equal(injectedMessages[0].source.protocol, 2);
});

test('v2 queries step 2 and keeps hard/core while deduping soft', async (t) => {
  const events = [
    userEvent(0, 'u0', '开始'),
    assistantEvent(1, 'a0', '结论'),
    toolCallEvent(2, 'call_1', 'bash', '{"command":"..."}'),
    toolResultEvent(3, 'call_1', 'exit 1'),
  ];
  const session = sessionOf(events, { nodes: [0, 1, 3] });
  const soft = claim({ tokens: 10 });
  const hard = claim({ id: 'claim_hard', fact_key: 'hard.fact', kind: 'constraint', strength: 'hard', tokens: 10 });
  const core = claim({ id: 'claim_core', fact_key: 'core.fact', kind: 'constraint', memory_class: 'core', strength: 'hard', tokens: 10 });
  const service = await startService(t, (body) => responseFor(body, [soft, hard, core]));
  const handler = load({ mode: 'v2', serviceUrl: service.url, maxTokens: 100, headerTokens: 0 });

  const first = await run(handler, payloadFor(session, { step: 1 }));
  assert.equal(injected(first).length, 1);
  const second = await run(handler, payloadFor(session, { step: 2 }));
  assert.equal(service.requests.length, 2);
  assert.equal(service.requests[1].context.step, 2);
  assert.deepEqual(service.requests[1].exclude.claim_ids, ['claim_soft']);
  const secondCards = parseLines(injected(second)[0].content[0].text);
  assert.deepEqual(secondCards.map((card) => card.id), ['claim_hard', 'claim_core']);
});

test('v2 restores soft dedupe ids from visible memory-candidate history', async (t) => {
  const events = [
    userEvent(0, 'u0', '开始'),
    memoryEvent(1, 'mem_prev', ['claim_soft']),
    assistantEvent(2, 'a0', '结论'),
  ];
  const session = sessionOf(events);
  const soft = claim({ tokens: 10 });
  const hard = claim({ id: 'claim_hard', fact_key: 'hard.fact', kind: 'constraint', strength: 'hard', tokens: 10 });
  const service = await startService(t, (body) => responseFor(body, [soft, hard]));
  const handler = load({ mode: 'v2', serviceUrl: service.url, maxTokens: 100, headerTokens: 0 });
  const decision = await run(handler, payloadFor(session, { text: '继续' }));
  assert.deepEqual(service.requests[0].exclude.claim_ids, ['claim_soft']);
  const cards = parseLines(injected(decision)[0].content[0].text);
  assert.deepEqual(cards.map((card) => card.id), ['claim_hard']);
});

test('v2 uses a separate core budget before ordinary claims', async (t) => {
  const session = sessionOf([]);
  const core = claim({ id: 'claim_core', fact_key: 'core.fact', kind: 'constraint', memory_class: 'core', strength: 'hard', tokens: 10 });
  const hard = claim({ id: 'claim_hard', fact_key: 'hard.fact', kind: 'constraint', strength: 'hard', tokens: 10 });
  const soft = claim({ tokens: 10 });
  const service = await startService(t, (body) => responseFor(body, [core, hard, soft]));
  const handler = load({
    mode: 'v2', serviceUrl: service.url, maxTokens: 20, headerTokens: 0, coreBudgetTokens: 10,
  });
  const decision = await run(handler, payloadFor(session));
  const cards = parseLines(injected(decision)[0].content[0].text);
  assert.deepEqual(cards.map((card) => card.id), ['claim_core', 'claim_hard']);
  assert.equal(service.requests[0].budget.tokens, 20);
});

test('v2 fails open when the service returns an error', async (t) => {
  const session = sessionOf([]);
  const service = await startService(t, (body) => ({
    protocol: 2,
    op: 'retrieve',
    request_id: body.request_id,
    error: { code: 'UNAVAILABLE', message: 'down', retryable: true },
  }));
  const handler = load({ mode: 'v2', serviceUrl: service.url });
  const decision = await run(handler, payloadFor(session));
  assert.equal(injected(decision).length, 0);
});

test('v2 does not inject when the service returns no claims', async (t) => {
  const session = sessionOf([]);
  const service = await startService(t, (body) => responseFor(body, []));
  const handler = load({ mode: 'v2', serviceUrl: service.url });
  const decision = await run(handler, payloadFor(session));
  assert.equal(injected(decision).length, 0);
});

test('v2 writes push usage log for injections, empty results, and guard blocks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memx-push-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, 'push.jsonl');
  const session = sessionOf([userEvent(0, 'u0', '开始')]);
  const guard = {
    claim_id: 'claim_guard', decision: 'deny', reason: 'blocked for test',
    match: { tool: 'bash', arguments_contains: 'danger' },
  };
  let calls = 0;
  const service = await startService(t, (body) => {
    calls += 1;
    if (calls === 1) return responseFor(body, [claim()], { guards: [guard] });
    if (calls === 2) return responseFor(body, []);
    return responseFor(body, [claim({ id: 'claim_next', fact_key: 'next.fact' })]);
  });
  const handlers = { preExecute: null, preStep: null };
  const ctx = {
    effect(fn) { fn(); },
    on(event, cb) {
      if (event === 'agent/pre-step') handlers.preStep = cb;
      if (event === 'tools/pre-execute') handlers.preExecute = cb;
      return () => {};
    },
  };
  apply(ctx, { serviceUrl: service.url, usageLog: logPath, observe: false });

  const first = await run(handlers.preStep, payloadFor(session, { step: 1 }));
  assert.equal(injected(first).length, 1);
  const blocked = await handlers.preExecute(
    { name: 'bash', arguments: { command: 'danger --now' }, agent: { session } },
    async () => ({ allowed: true }),
  );
  assert.equal(blocked.kind, 'deny');

  await run(handlers.preStep, payloadFor(session, { step: 2 }));
  await run(handlers.preStep, payloadFor(session, { step: 3 }));

  const rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const retrieves = rows.filter((row) => row.type === 'retrieve');
  const guards = rows.filter((row) => row.type === 'guard_block');
  assert.equal(retrieves.length, 3);
  assert.deepEqual(retrieves[0].selected_claim_ids, ['claim_soft']);
  assert.equal(retrieves[0].injected, true);
  assert.equal(retrieves[1].injected, false);
  assert.equal(retrieves[2].injected, true);
  assert.equal(guards.length, 1);
  assert.equal(guards[0].claim_id, 'claim_guard');
});
