import { randomUUID } from 'node:crypto';
import { serviceRequest } from './client.js';

const MAX_EVENT_TEXT = 2000;
const MAX_RESULT_TEXT = 1000;
const MAX_PENDING = 500;
const MAX_SEEN = 5000;

// 用户抱怨/纠正的近似识别。这里只做本地筛选，是否成为长期记忆由后端决定。
const CORRECTION_RE = /(?:不对|错了|又错|还是不|没有改|没改|没做|没写|不干|偷懒|外层|核心|废话|没理由|重来|重新|到底|不是|失败|未修改|只改|只写|敷衍|糊弄|不执行|看不见|没看到|没用|不工作|修不好|wrong|not what I|no reason|lazy|outer layer|didn't|did not)/i;

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function textOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return (message.content || []).map((block) => block?.text || '').join('');
}

function canonicalArguments(args) {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return String(args ?? '');
  }
}

function eventTime() {
  return new Date().toISOString();
}

export function isUserCorrection(text) {
  return typeof text === 'string' && text.trim().length > 0 && CORRECTION_RE.test(text);
}

/**
 * 观察到的证据批量上报器。
 * 只上报工具失败、校正，以及可选的工具成功；不参与 retrieve，也不阻塞 step。
 */
export function createObserver(config = {}) {
  const serviceUrl = config.serviceUrl;
  const serviceSocket = config.serviceSocket;
  const enabled = config.enabled !== false && Boolean(serviceUrl || serviceSocket);
  const send = typeof config.send === 'function' ? config.send : serviceRequest;
  const batchMs = Number.isFinite(config.batchMs) ? Math.max(0, config.batchMs) : 1500;
  const batchSize = Number.isFinite(config.batchSize) ? Math.max(1, config.batchSize) : 20;
  const observeToolSuccess = config.observeToolSuccess === true;
  const log = typeof config.log === 'function' ? config.log : null;
  const authToken = typeof config.authToken === 'string' && config.authToken.length > 0 ? config.authToken : undefined;
  const getScope = typeof config.getScope === 'function' ? config.getScope : null;
  const defaultScope = config.scope && typeof config.scope === 'object' ? config.scope : undefined;

  const pending = [];
  const seen = new Set();
  let timer;
  let inFlight;
  let stopped = false;

  const scopeFor = (sessionId, override) => {
    const scope = override ?? (getScope ? getScope(sessionId) : undefined) ?? defaultScope;
    return scope && typeof scope === 'object' && !Array.isArray(scope) ? { ...scope } : undefined;
  };

  const remember = (id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    while (seen.size > MAX_SEEN) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
    return true;
  };

  const schedule = () => {
    if (!enabled || stopped || timer !== undefined || inFlight || pending.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void flush();
    }, batchMs);
    timer.unref?.();
  };

  const flush = () => {
    if (!enabled || inFlight) return inFlight ?? Promise.resolve();
    if (pending.length === 0) return Promise.resolve();
    const events = pending.splice(0, batchSize);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const request = {
      protocol: 2,
      op: 'observe',
      request_id: randomUUID(),
      events,
    };
    inFlight = Promise.resolve().then(() => send(request, {
      serviceUrl,
      serviceSocket,
      servicePath: config.servicePath || '/v2',
      timeoutMs: config.timeoutMs ?? 6000,
      maxResponseBytes: config.maxResponseBytes ?? 256 * 1024,
      authToken,
      log,
    })).catch((error) => {
      log?.(`observe failed (${events.length} events):`, error?.message ?? String(error));
    }).finally(() => {
      inFlight = undefined;
      if (pending.length > 0) {
        if (pending.length >= batchSize) void flush();
        else schedule();
      }
    });
    return inFlight;
  };

  const push = (event) => {
    if (!enabled || stopped) return;
    if (!event || typeof event.event_id !== 'string' || !remember(event.event_id)) return;
    pending.push(event);
    while (pending.length > MAX_PENDING) pending.shift();
    if (pending.length >= batchSize) void flush();
    else schedule();
  };

  return {
    enabled,
    push,
    flush,
    dispose() {
      stopped = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending.length = 0;
    },
    observeToolResult(exec, result) {
      if (!enabled || !exec || !result) return;
      const sessionId = exec.agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      if (result.isError !== true && !observeToolSuccess) return;
      const tool = String(exec.name || '');
      if (!tool) return;
      const type = result.isError === true ? 'tool_failure' : 'tool_success';
      const callId = String(exec.callId || randomUUID());
      const payload = {
        tool,
        call_id: callId,
        arguments: clip(canonicalArguments(exec.arguments), MAX_EVENT_TEXT),
        is_error: result.isError === true,
        result: clip(textOf(result.content), MAX_RESULT_TEXT),
      };
      const scope = scopeFor(sessionId);
      if (scope) payload.scope = scope;
      if (result.isError === true) {
        payload.error = clip(result.error?.message ?? '', MAX_EVENT_TEXT);
        payload.error_name = result.error?.info?.name;
        payload.error_code = result.error?.info?.code;
        if (typeof result.error?.info?.reason === 'string' && result.error.info.reason.length > 0) {
          payload.error_reason = clip(result.error.info.reason, MAX_EVENT_TEXT);
        }
      }
      push({
        event_id: `${type}:${sessionId}:${callId}`,
        type,
        session_id: sessionId,
        observed_at: eventTime(),
        payload,
      });
    },
    observeUserCorrection(sessionId, turn, message, scopeOverride) {
      if (!enabled || typeof sessionId !== 'string' || sessionId.length === 0) return;
      const text = textOf(message).trim();
      if (!isUserCorrection(text)) return;
      const messageId = typeof message?.id === 'string' && message.id.length > 0
        ? message.id
        : randomUUID();
      const event = {
        event_id: `user_correction:${sessionId}:${messageId}`,
        type: 'user_correction',
        session_id: sessionId,
        observed_at: eventTime(),
        payload: {
          message_id: messageId,
          text: clip(text, MAX_EVENT_TEXT),
        },
      };
      const scope = scopeFor(sessionId, scopeOverride);
      if (scope) event.payload.scope = scope;
      if (Number.isInteger(turn) && turn >= 0) event.turn = turn;
      push(event);
    },
  };
}
