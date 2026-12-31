import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';

const statsBin = fileURLToPath(new URL('../bin/memx-usage-stats', import.meta.url));

test('retrieve writes retrieval_log and usage stats reports aggregates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memx-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'memory.sqlite');
  const db = openDatabase(dbPath);
  const service = new MemoryService(db);
  const scope = { user: 'root' };
  service.remember({
    requested_by: 'user',
    claim: { kind: 'constraint', title: '中文思考', must: '使用中文', memory_class: 'core', strength: 'hard', memory_limit_tokens: 64, scope },
  });
  service.remember({
    requested_by: 'user',
    claim: { kind: 'fact', title: 'GPU lock', gist: 'GPU lock patch', scope },
  });
  await service.retrieve({ context: { session_id: 's1', turn: 1, step: 1, scope, recent: { users: [{ text: 'GPU lock' }] } }, k: 5 });
  await service.retrieve({ context: { session_id: 's2', turn: 2, step: 3, scope, recent: { users: [{ text: 'nothing-matches-xyz' }] } }, k: 5 });
  db.close();

  const report = JSON.parse(execFileSync(process.execPath, [statsBin, '--db', dbPath, '--push-log', join(dir, 'missing.jsonl')], { encoding: 'utf8' }));
  assert.equal(report.service.retrieves, 2);
  assert.equal(report.service.sessions, 2);
  assert.equal(report.service.core_cards, 2);
  assert.equal(report.service.hard_cards, 2);
  assert.ok(report.service.soft_cards >= 1);
  assert.ok(report.service.top_claims.length >= 1);
});
