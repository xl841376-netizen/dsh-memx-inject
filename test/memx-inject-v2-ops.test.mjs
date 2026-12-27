import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createObserver, isUserCorrection } from '../src/v2/observe.js';
import { guardDecision, findGuard, prepareGuards } from '../src/v2/guards.js';
import { createMemoryCommandHandler } from '../src/v2/command.js';

test('observe reports tool failures and user corrections in batches', async () => {
  const requests = [];
  const observer = createObserver({
    serviceUrl: 'http://example.invalid/v2',
    batchMs: 0,
    batchSize: 10,
    send: async (request) => {
      requests.push(request);
      return {
        protocol: 2, op: request.op, request_id: request.request_id,
        accepted: request.events.length, duplicates: 0,
      };
    },
  });
  const exec = {
    name: 'bash',
    callId: 'call-1',
    arguments: { command: 'false' },
    agent: { session: { id: 'session-1' } },
  };
  observer.observeToolResult(exec, {
    isError: true,
    content: [{ type: 'text', text: 'exit 1' }],
    error: { message: 'boom', info: { name: 'ExitError', code: 'EXIT_1', reason: 'exit 1' } },
  });
  await observer.flush();
  assert.equal(requests[0].op, 'observe');
  assert.equal(requests[0].events[0].type, 'tool_failure');
  assert.equal(requests[0].events[0].event_id, 'tool_failure:session-1:call-1');
  assert.equal(requests[0].events[0].payload.tool, 'bash');
  assert.equal(requests[0].events[0].payload.error_code, 'EXIT_1');

  assert.equal(isUserCorrection('你又偷懒了'), true);
  assert.equal(isUserCorrection('继续'), false);
  observer.observeUserCorrection('session-1', 12, {
    id: 'message-1',
    content: [{ type: 'text', text: '你又偷懒了' }],
  });
  observer.observeUserCorrection('session-1', 12, {
    id: 'message-2',
    content: [{ type: 'text', text: '继续' }],
  });
  await observer.flush();
  assert.equal(requests[1].events.length, 1);
  assert.equal(requests[1].events[0].type, 'user_correction');
  assert.equal(requests[1].events[0].turn, 12);
  observer.dispose();
});

test('observe can report successful tool calls when enabled', async () => {
  const requests = [];
  const observer = createObserver({
    serviceUrl: 'http://example.invalid/v2',
    batchMs: 0,
    batchSize: 1,
    observeToolSuccess: true,
    send: async (request) => {
      requests.push(request);
      return { protocol: 2, op: request.op, request_id: request.request_id, accepted: 1, duplicates: 0 };
    },
  });
  observer.observeToolResult({
    name: 'read', callId: 'call-2', arguments: { file_path: '/tmp/a' },
    agent: { session: { id: 'session-1' } },
  }, { isError: false, content: [{ type: 'text', text: 'ok' }] });
  await observer.flush();
  assert.equal(requests[0].events[0].type, 'tool_success');
  observer.dispose();
});

test('guard matches canonical arguments, honours expiry, and skips post-only conditions', () => {
  const now = Date.UTC(2026, 11, 26, 0, 0, 0);
  const guards = prepareGuards([
    {
      claim_id: 'claim-bash',
      match: { tool: 'bash', arguments_contains: '"command":"rm -rf /"' },
      decision: 'deny',
      reason: 'known failure',
      instead: 'run target check first',
      expires_at: new Date(now + 60_000).toISOString(),
    },
    {
      claim_id: 'claim-post',
      match: { tool: 'bash', error_regex: 'timed out' },
      decision: 'deny',
    },
    {
      claim_id: 'claim-expired',
      match: { tool: 'bash', arguments_regex: 'rm' },
      decision: 'deny',
      expires_at: new Date(now - 1).toISOString(),
    },
  ], { nowMs: now, ttlMs: 60_000 });
  assert.equal(guards.length, 2);
  const match = findGuard(guards, { name: 'bash', arguments: { command: 'rm -rf /' } }, now);
  assert.equal(match?.claim_id, 'claim-bash');
  const decision = guardDecision(match);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /run target check first/);
  assert.equal(findGuard(guards, { name: 'bash', arguments: { command: 'ls' } }, now), null);
  assert.equal(findGuard(guards, { name: 'read', arguments: { command: 'rm -rf /' } }, now), null);
});

test('/memory command maps protocol operations', async () => {
  const calls = [];
  const handler = createMemoryCommandHandler({
    serviceUrl: 'http://example.invalid/v2',
    scope: { project: 'project-1' },
    send: async (request) => {
      calls.push(request);
      const base = { protocol: 2, op: request.op, request_id: request.request_id };
      if (request.op === 'health') {
        return { ...base, server_time: '2026-12-26T00:00:00Z', service_version: 'test', capabilities: [], tokenizer: 'test' };
      }
      if (request.op === 'search') return { ...base, claims: [] };
      if (request.op === 'read') return { ...base, claim: { id: request.claim_id } };
      if (request.op === 'forget') return { ...base, removed: 0, tombstoned: 2 };
      if (request.op === 'feedback') return { ...base, accepted: 1, duplicates: 0 };
      if (request.op === 'remember') return { ...base, claim_id: 'claim-new' };
      return { ...base };
    },
  });
  const invocation = (rawInput) => ({
    rawInput,
    signal: new AbortController().signal,
    agent: { session: { id: 'session-1', header: { cwd: '/root/work/project-1' } } },
  });

  assert.equal((await handler(invocation(' health'))).kind, 'success');
  assert.equal(calls[0].op, 'health');

  await handler(invocation(' search  hello   world'));
  assert.equal(calls[1].op, 'search');
  assert.equal(calls[1].query, 'hello   world');
  assert.equal(calls[1].scope.project, 'project-1');

  await handler(invocation(' forget claim-1 claim-2 --hard'));
  assert.equal(calls[2].op, 'forget');
  assert.deepEqual(calls[2].targets.claim_ids, ['claim-1', 'claim-2']);
  assert.equal(calls[2].mode, 'hard');

  await handler(invocation(' feedback claim-1 used 因为命中了 guard'));
  assert.equal(calls[3].op, 'feedback');
  assert.equal(calls[3].items[0].claim_id, 'claim-1');
  assert.equal(calls[3].items[0].outcome, 'used');
  assert.equal(calls[3].items[0].note, '因为命中了 guard');
  assert.equal(calls[3].items[0].session_id, 'session-1');

  await handler(invocation(' remember {"kind":"fact","title":"  a  b  "}'));
  assert.equal(calls[4].op, 'remember');
  assert.equal(calls[4].claim.title, '  a  b  ');
  assert.equal(calls[4].claim.scope.project, 'project-1');
  assert.equal(calls[4].requested_by, 'user');

  await handler(invocation(' review claim-1 approve 看过了'));
  assert.equal(calls[5].op, 'review');
  assert.equal(calls[5].action, 'approve');
  assert.equal(calls[5].note, '看过了');
});
