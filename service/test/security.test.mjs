import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { MemoryService } from '../src/service.js';
import { CAPABILITIES, LIMITS, PROTOCOL_VERSION, RETRIEVAL_MODES, SERVICE_VERSION } from '../src/service.js';
import { PROTOCOL_OPERATIONS } from '../src/server.js';
import { DEFAULT_STRONG_RULES } from '../../src/v2/strong-rules.js';
import { SECURITY_PROMPT } from '../../src/v2/security.js';

const scope = { user: 'root', project: 'mod-framework' };

function fixture(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  return { db, service: new MemoryService(db) };
}

test('declaration page matches protocol constants and code references', () => {
  const declaration = JSON.parse(fs.readFileSync(new URL('../../protocol/v2/declaration.json', import.meta.url), 'utf8'));
  assert.equal(declaration.protocolVersion, PROTOCOL_VERSION);
  assert.equal(declaration.serviceVersion, SERVICE_VERSION);
  assert.deepEqual(declaration.service.capabilities, CAPABILITIES);
  assert.deepEqual(declaration.service.retrievalModes, RETRIEVAL_MODES);
  assert.equal(declaration.service.limits.max_text_chars, LIMITS.max_text_chars);
  assert.deepEqual(declaration.service.operations, [...PROTOCOL_OPERATIONS]);
  assert.deepEqual(
    declaration.defaultStrongRules.rules.map((rule) => rule.id),
    DEFAULT_STRONG_RULES.map((rule) => rule.id),
  );
  for (const rule of DEFAULT_STRONG_RULES) assert.match(SECURITY_PROMPT, new RegExp(rule.id.replace('.', '\\.')));
  for (const ref of declaration.codeReferences) {
    assert.equal(fs.existsSync(fileURLToPath(new URL(`../../${ref}`, import.meta.url))), true, ref);
  }
});

test('hard and core claims must be constraint claims', (t) => {
  const { service } = fixture(t);
  assert.throws(() => service.remember({
    requested_by: 'agent',
    claim: { fact_key: 'strong-fact', kind: 'fact', memory_class: 'core', title: 'not allowed', scope },
  }), /kind=constraint/);
  assert.throws(() => service.remember({
    requested_by: 'agent',
    claim: { fact_key: 'strong-negative', kind: 'negative_result', strength: 'hard', title: 'not allowed', scope },
  }), /kind=constraint/);
});

test('failure_match and verify reject malformed or oversized guard definitions', (t) => {
  const { service } = fixture(t);
  assert.throws(() => service.remember({
    requested_by: 'user',
    claim: {
      fact_key: 'bad-guard-regex',
      kind: 'negative_result',
      title: 'bad regex',
      failure_match: { tool: 'bash', arguments_regex: '(' },
      scope,
    },
  }), /not a valid regex/);
  assert.throws(() => service.remember({
    requested_by: 'user',
    claim: {
      fact_key: 'bad-guard-key',
      kind: 'negative_result',
      title: 'bad key',
      failure_match: { tool: 'bash', unexpected: 'value' },
      scope,
    },
  }), /unknown failure_match key/);
  assert.throws(() => service.remember({
    requested_by: 'user',
    claim: {
      fact_key: 'bad-verify-key',
      kind: 'negative_result',
      title: 'bad verify',
      verify: { command: 'echo ok', unknown: 'value' },
      scope,
    },
  }), /unknown verify key/);
});
