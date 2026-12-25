import { randomUUID } from 'node:crypto';
import { buildV2Context } from './context.js';
import { serviceRequest } from './client.js';
import { selectClaims, renderBlock, headerTokenReserve } from './cards.js';

const MAX_TRACKED_SESSIONS = 200;

export function applyV2(ctx, config = {}) {
  const enabled = config.enabled !== false;
  const service = config.service && typeof config.service === 'object' ? config.service : {};
  const serviceUrl = config.serviceUrl || service.url;
  const serviceSocket = config.serviceSocket || service.socketPath;
  const servicePath = config.servicePath || service.path || '/v2';
  const timeoutMs = config.timeoutMs ?? 6000;
  const maxResponseBytes = config.maxResponseBytes ?? 256 * 1024;
  const maxTokens = config.maxTokens ?? 900;
  const coreBudgetTokens = Math.min(maxTokens, config.coreBudgetTokens ?? 512);
  const headerTokens = config.headerTokens ?? headerTokenReserve();
  const k = config.k ?? config.topK ?? 10;
  const maxPerClaim = config.maxPerClaim ?? 120;
  const renderFormat = config.render?.format ?? config.renderFormat ?? 'jsonl-v1';
  const renderVersion = config.render?.version ?? config.renderVersion ?? 1;
  const tokenizer = config.tokenizer || process.env.MEMX_TOKENIZER || 'unknown';
  const queryEveryStep = config.queryEveryStep !== false;
  const historyEvents = config.historyEvents ?? 400;
  const maxSeenPerSession = config.maxSeenPerSession ?? 2000;
  const maxExcludeIds = config.maxExcludeIds ?? 500;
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

  ctx.effect(() => {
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
          log,
        });
        if (payload.signal?.aborted) return base;

        if (Array.isArray(response.guards) && response.guards.length > 0) {
          log?.('guards returned, but v2 guard execution is not implemented yet');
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
    return () => { try { off(); } catch {} };
  }, 'memx-inject v2 lifecycle');
}
