import { randomUUID } from 'node:crypto';
import { buildV2Context } from './context.js';
import { serviceRequest } from './client.js';
import { selectClaims, renderBlock, headerTokenReserve } from './cards.js';
import { createObserver } from './observe.js';
import { findGuard, guardDecision, prepareGuards } from './guards.js';
import { registerMemoryCommand } from './command.js';
import { MEMORY_TRUST, SECURITY_PROMPT } from './security.js';

const MAX_TRACKED_SESSIONS = 200;

export function applyV2(ctx, config = {}) {
  const enabled = config.enabled !== false;
  const service = config.service && typeof config.service === 'object' ? config.service : {};
  const serviceUrl = config.serviceUrl || service.url;
  const serviceSocket = config.serviceSocket || service.socketPath;
  const servicePath = config.servicePath || service.path || '/v2';
  const serviceToken = config.serviceToken || service.token || config.authToken;
  const timeoutMs = config.timeoutMs ?? 6000;
  const maxResponseBytes = config.maxResponseBytes ?? 256 * 1024;
  const maxTokens = config.maxTokens ?? 900;
  const coreBudgetTokens = Math.min(maxTokens, config.coreBudgetTokens ?? 512);
  const headerTokens = config.headerTokens ?? headerTokenReserve();
  const k = config.k ?? config.topK ?? 10;
  const maxPerClaim = config.maxPerClaim ?? 120;
  const renderFormat = config.render?.format ?? config.renderFormat ?? 'jsonl-v1';
  const renderVersion = config.render?.version ?? config.renderVersion ?? 1;
  const tokenizer = config.tokenizer || process.env.MEMX_TOKENIZER || 'chars-mixed-v1';
  const queryEveryStep = config.queryEveryStep !== false;
  const historyEvents = config.historyEvents ?? 400;
  const maxSeenPerSession = config.maxSeenPerSession ?? 2000;
  const maxExcludeIds = config.maxExcludeIds ?? 500;
  const guardEnabled = config.guard !== false;
  const guardTtlMs = config.guardTtlMs ?? 5 * 60 * 1000;
  const observeEnabled = config.observe !== false;
  const capabilities = Array.isArray(config.capabilities)
    ? config.capabilities
    : ['token-counts', 'as-of', renderFormat];
  const debug = config.debug === true || Boolean(process.env.MEMX_DEBUG);
  const log = debug ? (...args) => console.error('[memx-inject:v2]', ...args) : undefined;

  if (!serviceUrl && !serviceSocket) {
    log?.('v2 serviceUrl/serviceSocket is not configured; retrieve will be skipped');
  }

  const pushed = new Map();
  const commitState = (sid, state) => {
    if (pushed.has(sid)) pushed.delete(sid);
    pushed.set(sid, state);
    while (pushed.size > MAX_TRACKED_SESSIONS) {
      const oldest = pushed.keys().next().value;
      if (oldest === sid) break;
      pushed.delete(oldest);
    }
  };
  const remember = (seen, id) => {
    if (seen.has(id)) return;
    seen.add(id);
    while (seen.size > maxSeenPerSession) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
  };

  const guardCache = new Map();
  const observeScopes = new Map();
  const commitGuards = (sid, guards) => {
    if (guardCache.has(sid)) guardCache.delete(sid);
    guardCache.set(sid, guards);
    while (guardCache.size > MAX_TRACKED_SESSIONS) {
      const oldest = guardCache.keys().next().value;
      if (oldest === sid) break;
      guardCache.delete(oldest);
    }
  };
  const observer = createObserver({
    enabled: observeEnabled,
    serviceUrl,
    serviceSocket,
    servicePath,
    timeoutMs,
    maxResponseBytes,
    batchMs: config.observeBatchMs,
    batchSize: config.observeBatchSize,
    observeToolSuccess: config.observeToolSuccess === true,
    authToken: serviceToken,
    scope: config.scope,
    getScope: (sid) => observeScopes.get(String(sid)),
    log,
  });

  ctx.effect(() => {
    const offToolResult = ctx.on('tools/result', (exec, result) => {
      if (!enabled) return;
      try {
        observer.observeToolResult(exec, result);
      } catch (e) {
        log?.('observe tool result error:', e?.message ?? String(e));
      }
    });
    const offPreExecute = ctx.on('tools/pre-execute', async (exec, next) => {
      if (!enabled || !guardEnabled) return next();
      try {
        const sid = exec?.agent?.session?.id;
        if (typeof sid !== 'string' || sid.length === 0) return next();
        const matched = findGuard(guardCache.get(sid), exec, Date.now());
        if (!matched) return next();
        log?.(`guard matched claim=${matched.claim_id} tool=${exec.name}`);
        return guardDecision(matched) ?? next();
      } catch (e) {
        log?.('guard error:', e?.message ?? String(e));
        return next();
      }
    });
    const off = ctx.on('agent/pre-step', async (payload, next) => {
      const base = await next();
      if (!enabled || !base || base.kind !== 'enter') return base;
      if (!queryEveryStep && payload.step !== 1) return base;
      if (payload.signal?.aborted) return base;
      try {
        const built = await buildV2Context(payload.agent, payload, {
          historyEvents,
          scope: config.scope,
          cwd: config.cwd,
          asOf: config.asOf,
          log,
        });
        const sid = String(built.context.session_id || 'default');
        observeScopes.delete(sid);
        observeScopes.set(sid, built.context.scope);
        while (observeScopes.size > MAX_TRACKED_SESSIONS) {
          const oldest = observeScopes.keys().next().value;
          if (oldest === sid) break;
          observeScopes.delete(oldest);
        }
        for (const item of Array.isArray(payload.messages) ? payload.messages : []) {
          if (!item || item.role !== 'user') continue;
          if (item.source && item.source.kind !== 'user') continue;
          observer.observeUserCorrection(sid, payload.turn, item, built.context.scope);
        }
        const state = pushed.get(sid);
        let seen;
        if (!state) {
          seen = new Set(built.visibleIds);
        } else if (state.generation !== built.replaceGeneration) {
          log?.(`surface replaced for ${sid}; rebuilding dedupe set`);
          seen = new Set(built.visibleIds);
        } else {
          seen = state.seen;
          for (const id of built.visibleIds) remember(seen, id);
        }

        const requestBudget = Math.max(0, maxTokens - headerTokens);
        const excludeIds = [...seen].slice(-maxExcludeIds);
        const request = {
          protocol: 2,
          op: 'retrieve',
          request_id: randomUUID(),
          context: built.context,
          k,
          budget: { tokens: requestBudget, max_per_claim: maxPerClaim },
          render: { format: renderFormat, version: renderVersion },
          tokenizer,
          capabilities,
        };
        if (excludeIds.length > 0) request.exclude = { claim_ids: excludeIds };

        const response = await serviceRequest(request, {
          serviceUrl,
          serviceSocket,
          servicePath,
          timeoutMs,
          signal: payload.signal,
          maxResponseBytes,
          authToken: serviceToken,
          log,
        });
        if (payload.signal?.aborted) return base;

        if (Array.isArray(response.guards)) {
          commitGuards(sid, prepareGuards(response.guards, {
            nowMs: Date.now(),
            ttlMs: guardTtlMs,
          }));
        }
        const serverTimeMs = Date.parse(response.server_time);
        const selection = selectClaims(Array.isArray(response.claims) ? response.claims : [], {
          totalBudget: requestBudget,
          coreBudget: Math.min(coreBudgetTokens, requestBudget),
          seen,
          nowMs: Number.isFinite(serverTimeMs) ? serverTimeMs : Date.now(),
        });
        if (selection.selected.length === 0) {
          log?.(`v2 retrieve: 0 selected (service claims=${Array.isArray(response.claims) ? response.claims.length : 0}, skipped=${selection.skipped})`);
          return base;
        }

        const block = renderBlock(selection.selected);
        const softIds = selection.softIds;
        for (const id of softIds) remember(seen, id);
        commitState(sid, { seen, generation: built.replaceGeneration });

        const message = {
          id: `memc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'user',
          content: [{ type: 'text', text: block }],
          source: {
            kind: 'memory-candidates',
            form: 'notice',
            summary: `memx: ${selection.selected.length} claims`,
            ids: softIds,
            protocol: 2,
            trust: MEMORY_TRUST,
          },
        };

        const arr = base.messages || [];
        let at = arr.length;
        for (let i = arr.length - 1; i >= 0; i--) {
          const item = arr[i];
          if (item && item.role === 'user' && (!item.source || item.source.kind === 'user')) {
            at = i;
            break;
          }
        }
        log?.(`v2 retrieve: ${selection.selected.length} claims, ${selection.tokens} tokens`);
        return { ...base, messages: [...arr.slice(0, at), message, ...arr.slice(at)] };
      } catch (e) {
        log?.('v2 error:', e?.message ?? String(e));
        return base;
      }
    });
    return () => {
      observer.dispose();
      try { off(); } catch {}
      try { offPreExecute?.(); } catch {}
      try { offToolResult?.(); } catch {}
    };
  }, 'memx-inject v2 lifecycle');

  ctx.effect(() => {
    if (!enabled || !ctx.systemPrompt?.section) return undefined;
    const section = ctx.systemPrompt.section({
      name: 'local:memx-untrusted-data',
      order: 10150,
      interpolate: false,
      text: SECURITY_PROMPT,
      replacement: 'The memx untrusted-data boundary has changed.',
      retirement: 'The memx untrusted-data boundary no longer applies.',
    });
    return typeof section === 'function' ? section : undefined;
  }, 'memx-inject untrusted-data boundary');

  registerMemoryCommand(ctx, {
    serviceUrl,
    serviceSocket,
    servicePath,
    timeoutMs,
    maxResponseBytes,
    authToken: serviceToken,
    scope: config.scope,
    searchK: config.searchK,
    log,
  });
}
