import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';

const scriptPath = fileURLToPath(new URL('../bin/memx-extract-sessions', import.meta.url));
const backfillPath = fileURLToPath(new URL('../bin/memx-backfill-guards', import.meta.url));

function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function zstd(value) {
  return execFileSync('zstd', ['-q', '-c'], { input: value });
}

function writeSession(home, id, { origin = '', delegationDepth = 0, userText = '', lastTime }) {
  const dir = path.join(home, 'sessions', '--test--', id);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    { type: 'session', version: 4, id, createdAt: lastTime, cwd: '/root/work', isSeeded: false, delegationDepth, agentPreset: 'standard', ...(origin ? { origin } : {}) },
    ...(userText ? [{
      type: 'user/message', seq: 1, time: lastTime,
      data: { content: [{ type: 'text', text: userText }], source: { kind: 'user' }, role: 'user', id: `${id}-u` },
    }] : []),
    { type: 'assistant/message', seq: 2, time: lastTime + 1000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged.' }] } } },
  ];
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstd(lines.map((line) => JSON.stringify(line)).join('\n') + '\n'));
}

test('auto session extraction scans idle sessions, handles failure_match, and skips processed state', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memx-extract-test-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'mock',
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            claims: [{
              kind: 'negative_result',
              fact_key: 'mock-session-fact',
              title: 'mock extracted failure',
              gist: 'mock failure for test',
              failure_match: { tool: 'bash', arguments_contains: 'MOCK_SESSION_GUARD' },
              confidence: 0.9,
            }],
          }),
        },
      }],
    }));
  });
  t.after(() => {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const now = Date.now();
  const old = now - 10 * 86400000;
  const recent = now - 3600000;
  writeSession(home, 'session-old', { userText: 'old session useful memory', lastTime: old });
  writeSession(home, 'session-recent', { userText: 'recent session should not be extracted', lastTime: recent });
  writeSession(home, 'session-subagent', { origin: 'subagent', delegationDepth: 1, userText: 'subagent should not be extracted', lastTime: old });
  writeSession(home, 'session-empty', { userText: '', lastTime: old });

  const env = {
    ...process.env,
    DSH_HOME: home,
    DSH_SESSION_ID: '',
    MEMX_LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
    MEMX_LLM_MODEL: 'mock',
    MEMX_LLM_API_KEY: 'test',
    MEMX_LLM_TIMEOUT_MS: '5000',
  };
  const first = await runNode([scriptPath, '--auto', '--idle-days', '7'], env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages[0].content, /failure_match/);
  const db = openDatabase(path.join(home, 'memx', 'memory.sqlite'));
  const rows = db.prepare("SELECT fact_key, failure_match, status, review_status FROM claims").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fact_key, 'mock-session-fact');
  assert.equal(rows[0].status, 'active');
  assert.equal(rows[0].review_status, 'approved');
  assert.match(rows[0].failure_match, /MOCK_SESSION_GUARD/);
  db.close();
  const state = JSON.parse(fs.readFileSync(path.join(home, 'memx', 'session-auto-state.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.sessions), ['session-old']);

  const second = await runNode([scriptPath, '--auto', '--idle-days', '7'], env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(requests.length, 1);
  assert.match(second.stdout, /没有符合条件的会话/);
});

test('guard backfill writes explicit failure matches for known command risks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memx-backfill-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'memory.sqlite');
  const db = openDatabase(dbPath);
  const service = new MemoryService(db);
  service.remember({
    requested_by: 'user',
    claim: { fact_key: 'negative-result-no-kexec', kind: 'negative_result', title: 'mock kexec risk', scope: { user: 'root' } },
  });
  db.close();
  const result = spawnSync(process.execPath, [backfillPath, dbPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /updated 1 claim/);
  const check = openDatabase(dbPath);
  const row = check.prepare("SELECT failure_match FROM claims WHERE fact_key='negative-result-no-kexec'").get();
  check.close();
  assert.match(row.failure_match, /kexec/);
});
