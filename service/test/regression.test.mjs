import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';

const scope = { user: 'root', project: 'mod-framework' };

function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return { db, service: new MemoryService(db) };
}

test('keyword search ranks a matching fact above an unrelated negative result', async (t) => {
  const { service } = fixture(t);
  service.remember({
    requested_by: 'user',
    claim: { fact_key: 'unrelated-negative', kind: 'negative_result', title: 'unrelated failure', scope },
  });
  const fact = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'unique-token', kind: 'fact', title: 'unique-token is the test keyword', scope },
  });
  const result = await service.search({ query: 'unique-token', scope, k: 10 });
  assert.equal(result.claims[0]?.id, fact.claim_id);
});

test('two-character Chinese keywords still match claims', async (t) => {
  const { service } = fixture(t);
  const fact = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'battery-short-query', kind: 'fact', title: '电池容量测试', scope },
  });
  const result = await service.search({ query: '电池', scope, k: 10 });
  assert.equal(result.claims[0]?.id, fact.claim_id);
});

test('refuted feedback removes a claim from active retrieval', async (t) => {
  const { service } = fixture(t);
  const fact = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'feedback-refute', kind: 'fact', title: 'feedback refute unique keyword', scope },
  });
  assert.equal((await service.search({ query: 'feedback refute unique', scope, k: 10 })).claims.length > 0, true);
  service.feedback({ items: [{ claim_id: fact.claim_id, outcome: 'refuted', at: new Date().toISOString() }] });
  assert.equal((await service.search({ query: 'feedback refute unique', scope, k: 10 })).claims.length, 0);
  assert.equal(service.read({ claim_id: fact.claim_id }).claim.status, 'refuted');
});

test('misapplied feedback moves a claim to uncertain and requires review', async (t) => {
  const { service } = fixture(t);
  const fact = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'feedback-misapplied', kind: 'fact', title: 'feedback misapplied unique keyword', scope },
  });
  service.feedback({ items: [{ claim_id: fact.claim_id, outcome: 'misapplied', at: new Date().toISOString() }] });
  assert.equal(service.read({ claim_id: fact.claim_id }).claim.status, 'uncertain');
  assert.equal((await service.search({ query: 'feedback misapplied unique', scope, k: 10 })).claims.length, 0);
  service.review({ claim_id: fact.claim_id, action: 'approve', reviewer: 'tester' });
  assert.equal((await service.search({ query: 'feedback misapplied unique', scope, k: 10 })).claims[0]?.id, fact.claim_id);
});

test('retrieve returns contextual matches instead of unrelated soft facts', async (t) => {
  const { service } = fixture(t);
  const matching = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'retrieve-match', kind: 'fact', title: 'retrieve-match token', scope },
  });
  service.remember({
    requested_by: 'user',
    claim: { fact_key: 'retrieve-unrelated', kind: 'fact', title: 'unrelated content', scope },
  });
  const result = await service.retrieve({
    context: { recent: { users: [{ text: 'retrieve-match token' }] }, scope },
    k: 10,
  });
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0].id, matching.claim_id);
});

test('retrieve stays quiet on off-topic queries and single generic title words', async (t) => {
  const { service } = fixture(t);
  service.remember({
    requested_by: 'user',
    claim: { fact_key: 'zygisk.inject', kind: 'fact', title: 'Zygisk 注入时机与重载', scope },
  });
  service.remember({
    requested_by: 'user',
    claim: { fact_key: 'ci.limit', kind: 'fact', title: '云端工作流限制与 Release 副作用', scope },
  });
  const battery = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'battery.calc', kind: 'fact', title: '电池容量计算与充电参数分层', scope },
  });

  const cooking = await service.retrieve({
    context: { scope, recent: { users: [{ text: '今晚红烧肉放多少冰糖' }] } },
    k: 10,
  });
  assert.equal(cooking.claims.length, 0);

  const genericInject = await service.retrieve({
    context: { scope, recent: { users: [{ text: '动态注入是根据缓存判断的吗' }] } },
    k: 10,
  });
  assert.equal(genericInject.claims.some((c) => c.id !== battery.claim_id), false);

  const charge = await service.retrieve({
    context: { scope, recent: { users: [{ text: '电池充电电流限制怎么设置' }] } },
    k: 10,
  });
  assert.equal(charge.claims[0]?.id, battery.claim_id);
});

test('remember rejects text over max_text_chars', (t) => {
  const { service } = fixture(t);
  assert.throws(() => service.remember({
    requested_by: 'user',
    claim: { fact_key: 'too-long', kind: 'fact', title: 'too long', gist: 'x'.repeat(16001), scope },
  }), /max_text_chars/);
});

test('search keeps an old claim visible after more than 1000 active claims', async (t) => {
  const { service } = fixture(t);
  const old = service.remember({
    requested_by: 'user',
    claim: { fact_key: 'old-memory', kind: 'fact', title: 'old-memory unique keyword', scope },
  });
  for (let i = 0; i < 1001; i += 1) {
    service.remember({
      requested_by: 'user',
      claim: { fact_key: `bulk-${i}`, kind: 'fact', title: `bulk item ${i}`, scope },
    });
  }
  const result = await service.search({ query: 'old-memory unique', scope, k: 10 });
  assert.equal(result.claims.some((claim) => claim.id === old.claim_id), true);
});
