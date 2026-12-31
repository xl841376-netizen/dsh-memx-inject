import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';
import { StrongPushManager } from '../src/strong-push.js';

test('strong push judge runs by step interval and consumes picks only once', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const calls = [];
  const client = {
    async chat(req) {
      calls.push(req);
      return JSON.stringify({ ids: ['rule-a', 'not-in-candidates', 'rule-b'] });
    },
  };
  const strongPush = new StrongPushManager({
    client,
    stepInterval: 3,
    maxItems: 2,
    minIntervalMs: 0,
  });
  const service = new MemoryService(db, { strongPush });
  const scope = { user: 'root' };
  for (const id of ['rule-a', 'rule-b', 'rule-c']) {
    service.remember({
      requested_by: 'user',
      claim: { id, fact_key: id, kind: 'constraint', title: `规则 ${id}`, must: '测试约束', scope },
    });
  }
  service.remember({
    requested_by: 'user',
    claim: { kind: 'constraint', title: '中文思考', must: '中文', memory_class: 'core', strength: 'hard', memory_limit_tokens: 64, scope },
  });

  const ctx = (step, text = '完全无关的日常话题 xyz') => ({
    session_id: 'sp-session', turn: 1, step, scope, recent: { users: [{ text }] },
  });

  const first = await service.retrieve({ context: ctx(1), k: 10 });
  assert.equal(first.claims.length, 0, 'core/hard must not be force-pushed on every step');
  await strongPush.idle();
  assert.equal(calls.length, 1);

  const second = await service.retrieve({ context: ctx(2), k: 10 });
  assert.deepEqual(second.claims.map((c) => c.id), ['rule-a', 'rule-b']);

  const third = await service.retrieve({ context: ctx(3), k: 10 });
  assert.equal(third.claims.length, 0, 'consumed strong push must not repeat on next step');
  assert.equal(calls.length, 1, 'must not re-judge before step interval');

  await service.retrieve({ context: ctx(4), k: 10 });
  await strongPush.idle();
  assert.equal(calls.length, 2, 'must re-judge after stepInterval steps');
});
