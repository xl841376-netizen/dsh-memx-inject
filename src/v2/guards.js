function canonicalArguments(args) {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return String(args ?? '');
  }
}

function validExpiry(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 把 retrieve 返回的 guard 固定在本地缓存里。
 * 没有 expires_at 的 guard 使用本次 retrieve 的缓存 TTL。
 */
export function prepareGuards(guards, options = {}) {
  if (!Array.isArray(guards)) return [];
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? Math.max(0, options.ttlMs) : 5 * 60 * 1000;
  const prepared = [];
  for (const guard of guards) {
    if (!guard || typeof guard !== 'object' || typeof guard.claim_id !== 'string') continue;
    if (!guard.match || typeof guard.match !== 'object' || typeof guard.match.tool !== 'string') continue;
    const decision = guard.decision;
    if (decision !== 'deny' && decision !== 'ask') continue;
    const expiresAt = validExpiry(guard.expires_at)
      ?? (ttlMs > 0 ? nowMs + ttlMs : null);
    if (expiresAt !== null && expiresAt <= nowMs) continue;
    prepared.push({
      ...guard,
      ...(expiresAt === null ? { expires_at: undefined } : { expires_at: new Date(expiresAt).toISOString() }),
    });
  }
  return prepared;
}

function matches(guard, exec) {
  const match = guard.match;
  if (String(exec.name || '') !== match.tool) return false;
  // exit_code/error_regex 需要在工具执行后判断，不在 pre-execute 里用无依据的条件拒绝。
  if (match.exit_code !== undefined || match.error_regex !== undefined) return false;
  const args = canonicalArguments(exec.arguments);
  if (typeof match.arguments_contains === 'string' && !args.includes(match.arguments_contains)) return false;
  if (typeof match.arguments_regex === 'string') {
    let pattern;
    try {
      pattern = new RegExp(match.arguments_regex);
    } catch {
      return false;
    }
    if (!pattern.test(args)) return false;
  }
  return true;
}

/** 返回第一条命中且未过期的 deny/ask guard。 */
export function findGuard(guards, exec, nowMs = Date.now()) {
  if (!Array.isArray(guards) || !exec) return null;
  for (const guard of guards) {
    if (!guard || typeof guard !== 'object' || !guard.match) continue;
    const expiresAt = validExpiry(guard.expires_at);
    if (expiresAt !== null && expiresAt <= nowMs) continue;
    if (!matches(guard, exec)) continue;
    return guard;
  }
  return null;
}

/** 把 guard 转成 DSH 的 pre-execute 决策。 */
export function guardDecision(guard) {
  if (!guard || (guard.decision !== 'deny' && guard.decision !== 'ask')) return null;
  const parts = [];
  const fallback = `Blocked by memory guard for ${guard.claim_id}`;
  parts.push(typeof guard.reason === 'string' && guard.reason.length > 0 ? guard.reason : fallback);
  if (typeof guard.instead === 'string' && guard.instead.length > 0) parts.push(`instead: ${guard.instead}`);
  const verify = guard.verify;
  if (verify && typeof verify === 'object') {
    if (typeof verify.command === 'string' && verify.command.length > 0) {
      parts.push(`verify: ${verify.command}${typeof verify.expect === 'string' && verify.expect.length > 0 ? ` -> ${verify.expect}` : ''}`);
    } else if (typeof verify.check === 'string' && verify.check.length > 0) {
      parts.push(`verify: ${verify.check}`);
    }
  }
  return {
    kind: guard.decision === 'ask' ? 'ask' : 'deny',
    reason: parts.join('; '),
  };
}
