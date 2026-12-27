import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { serviceRequest } from './client.js';

const USAGE = [
  '/memory health',
  '/memory search <query>',
  '/memory read <claim_id>',
  '/memory history [claim_id ...]',
  '/memory remember <claim JSON>',
  '/memory forget <claim_id ...> [--hard]',
  '/memory restore <claim_id>',
  '/memory feedback <claim_id> <used|ignored|misapplied|verified|refuted> [note]',
  '/memory review <claim_id> <approve|reject|needs_changes> [note]',
  '/memory export',
].join('\n');

const OUTCOMES = new Set(['used', 'ignored', 'misapplied', 'verified', 'refuted']);
const ACTIONS = new Set(['approve', 'reject', 'needs_changes']);
const MAX_TEXT = 12000;

function clip(value, max = MAX_TEXT) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)` : text;
}

function render(value) {
  try {
    return clip(JSON.stringify(value, null, 2));
  } catch {
    return clip(String(value));
  }
}

function scopeOf(config, invocation) {
  const scope = { ...(config.scope && typeof config.scope === 'object' ? config.scope : {}) };
  if (!scope.user && process.env.USER) scope.user = process.env.USER;
  if (!scope.project) {
    const cwd = invocation?.agent?.session?.header?.cwd;
    if (typeof cwd === 'string' && cwd.length > 0) scope.project = basename(cwd);
  }
  if (Object.keys(scope).length === 0) scope.project = 'default';
  return scope;
}

/**
 * /memory 命令：把协议里默认不自动触发的操作暴露给本地使用者。
 * 运行时不经过模型，不要求模型“决定”是否忘记或审核。
 */
export function createMemoryCommandHandler(config = {}) {
  const serviceUrl = config.serviceUrl;
  const serviceSocket = config.serviceSocket;
  const servicePath = config.servicePath || '/v2';
  const timeoutMs = config.timeoutMs ?? 6000;
  const maxResponseBytes = config.maxResponseBytes ?? 256 * 1024;
  const log = typeof config.log === 'function' ? config.log : null;
  const authToken = typeof config.authToken === 'string' && config.authToken.length > 0 ? config.authToken : undefined;
  const send = typeof config.send === 'function' ? config.send : serviceRequest;

  const call = (op, fields, signal) => send({
    protocol: 2,
    op,
    request_id: randomUUID(),
    ...fields,
  }, {
    serviceUrl,
    serviceSocket,
    servicePath,
    timeoutMs,
    maxResponseBytes,
    signal,
    authToken,
    log,
  });

  return async function handler(invocation) {
    const raw = String(invocation?.rawInput ?? '').trim();
    if (raw === '' || raw === 'help') return { kind: 'success', text: USAGE };
    const match = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const subcommand = match?.[1] ?? '';
    const restText = match?.[2] ?? '';
    const rest = restText.split(/\s+/).filter(Boolean);
    const signal = invocation?.signal;
    try {
      if (subcommand === 'health') {
        const response = await call('health', {}, signal);
        return {
          kind: 'success',
          text: render({
            service_version: response.service_version,
            tokenizer: response.tokenizer,
            embedding_model: response.embedding_model,
            index_version: response.index_version,
            capabilities: response.capabilities,
            retrieval_modes: response.retrieval_modes,
            limits: response.limits,
            server_time: response.server_time,
          }),
        };
      }
      if (subcommand === 'search') {
        if (restText.trim().length === 0) return { kind: 'error', text: 'Usage: /memory search <query>' };
        const response = await call('search', {
          query: restText.trim(),
          scope: scopeOf(config, invocation),
          k: config.searchK ?? 10,
        }, signal);
        return { kind: 'success', text: render(response.claims) };
      }
      if (subcommand === 'read') {
        if (rest.length !== 1) return { kind: 'error', text: 'Usage: /memory read <claim_id>' };
        const response = await call('read', { claim_id: rest[0] }, signal);
        return { kind: 'success', text: render(response.claim) };
      }
      if (subcommand === 'history') {
        const fields = { scope: scopeOf(config, invocation) };
        if (rest.length > 0) fields.claim_ids = rest;
        const response = await call('history', fields, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'remember') {
        if (restText.trim().length === 0) return { kind: 'error', text: 'Usage: /memory remember <claim JSON>' };
        let claim;
        try {
          claim = JSON.parse(restText);
        } catch {
          return { kind: 'error', text: 'remember 需要一个 JSON claim 对象' };
        }
        if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
          return { kind: 'error', text: 'remember 需要一个 JSON claim 对象' };
        }
        if (claim.scope === undefined) claim.scope = scopeOf(config, invocation);
        const response = await call('remember', { claim, requested_by: 'user' }, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'forget') {
        const hard = rest.includes('--hard');
        const ids = rest.filter((item) => item !== '--hard');
        if (ids.length === 0) return { kind: 'error', text: 'Usage: /memory forget <claim_id ...> [--hard]' };
        const response = await call('forget', {
          targets: { claim_ids: ids },
          mode: hard ? 'hard' : 'soft',
          reason: 'user command',
        }, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'restore') {
        if (rest.length !== 1) return { kind: 'error', text: 'Usage: /memory restore <claim_id>' };
        const response = await call('restore', { claim_id: rest[0] }, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'feedback') {
        if (rest.length < 2) {
          return { kind: 'error', text: 'Usage: /memory feedback <claim_id> <used|ignored|misapplied|verified|refuted> [note]' };
        }
        const [claimId, outcome, ...note] = rest;
        if (!OUTCOMES.has(outcome)) {
          return { kind: 'error', text: `unknown outcome "${outcome}"` };
        }
        const item = {
          claim_id: claimId,
          outcome,
          at: new Date().toISOString(),
        };
        const sessionId = invocation?.agent?.session?.id;
        if (typeof sessionId === 'string' && sessionId.length > 0) item.session_id = sessionId;
        if (note.length > 0) item.note = note.join(' ');
        const response = await call('feedback', { items: [item] }, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'review') {
        if (rest.length < 2) {
          return { kind: 'error', text: 'Usage: /memory review <claim_id> <approve|reject|needs_changes> [note]' };
        }
        const [claimId, action, ...note] = rest;
        if (!ACTIONS.has(action)) {
          return { kind: 'error', text: `unknown review action "${action}"` };
        }
        const fields = { claim_id: claimId, action, reviewer: 'user' };
        if (note.length > 0) fields.note = note.join(' ');
        const response = await call('review', fields, signal);
        return { kind: 'success', text: render(response) };
      }
      if (subcommand === 'export') {
        const response = await call('export', {
          scope: scopeOf(config, invocation),
          format: 'json',
        }, signal);
        return { kind: 'success', text: render(response) };
      }
      return { kind: 'error', text: `unknown subcommand "${subcommand}"\n${USAGE}` };
    } catch (error) {
      return { kind: 'error', text: error?.message ?? String(error) };
    }
  };
}

/** 仅在 commands 服务存在时注册；plugin 仍可在没有命令能力的 profile 中使用。 */
export function registerMemoryCommand(ctx, config) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      name: 'memory',
      description: 'Inspect or manage memx v2 memory',
      input: { hint: 'health | search <q> | read <id> | history | remember <json> | forget <ids> | feedback <id> <outcome> | review <id> <action> | export' },
      handler: createMemoryCommandHandler(config),
    });
  });
}
