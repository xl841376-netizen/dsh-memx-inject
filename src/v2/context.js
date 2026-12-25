import { basename } from 'node:path';

const MAX_ARGS = 600;
const MAX_RESULT = 800;
const MAX_ERROR = 400;
const MAX_USERS = 2;
const MAX_TOOLS = 8;
const MAX_ERRORS = 8;
const MAX_PATHS = 20;
const MAX_SYMBOLS = 20;

const PATH_RE = /(?:\/(?:root|opt|var|etc|usr|home|tmp|mnt|data|run|srv|proc|sys)\/[\w./@%+-]+|[A-Za-z]:\\[^\s"'`]+)/g;
const SYMBOL_RE = /[A-Za-z_]\w{8,}/g;

function textOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return (message.content || []).map((block) => block?.text || '').join('');
}

function idOf(item) {
  if (item === null || item === undefined) return '';
  const id = item.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : '';
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

function recentSurface(session, from) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return null;
  const visible = new Set();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const seq = nodes[i];
    if (typeof seq !== 'number' || seq < from) break;
    visible.add(seq);
  }
  return visible;
}

function uniqueLast(values, limit) {
  return [...new Set(values)].slice(-limit);
}

/**
 * 从 Session 的可见事件构造 v2 请求上下文。
 * tool/call 是日志事件、不在 surface 上；只把与可见 tool/result 对应的调用放进 recent.tools。
 */
export async function buildV2Context(agent, payload, options = {}) {
  const session = agent?.session;
  const maxEvents = options.historyEvents ?? 400;
  const log = options.log;
  const events = [];
  const end = Number.isSafeInteger(session?.seq) ? session.seq : undefined;
  const from = end === undefined ? 0 : Math.max(0, end - maxEvents);
  if (session && typeof session.readEvents === 'function') {
    try {
      const raw = await session.readEvents(from);
      if (Array.isArray(raw)) events.push(...raw);
    } catch (e) {
      log?.('read history failed:', e?.message ?? String(e));
    }
  }
  const visible = recentSurface(session, from);
  const isVisible = (event) => visible === null || visible.has(event.seq);

  const users = [];
  let assistant = undefined;
  const toolCalls = new Map();
  const tools = [];
  const errors = [];
  const memoryIds = new Set();
  const seenMessageIds = new Set();

  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;

    if (event.type === 'tool/call') {
      const data = event.data || {};
      const callId = String(data.callId ?? '');
      if (callId) {
        toolCalls.set(callId, {
          name: typeof data.name === 'string' ? data.name : undefined,
          arguments: typeof data.arguments === 'string' ? data.arguments : '',
          time: event.time,
        });
      }
      continue;
    }

    if (event.type === 'tool/result') {
      if (!isVisible(event)) continue;
      const data = event.data || {};
      const message = data.message || {};
      const callId = String(message.toolCallId ?? '');
      const call = toolCalls.get(callId) || {};
      const isError = message.isError === true;
      const resultText = textOf(message);
      const errorText = data.error?.reason || data.error?.name || (isError ? resultText : '');
      const tool = {
        name: call.name || 'unknown',
        is_error: isError,
      };
      if (callId) tool.call_id = callId;
      if (call.arguments) tool.arguments_excerpt = clip(call.arguments, MAX_ARGS);
      if (resultText) tool.result_excerpt = clip(resultText, MAX_RESULT);
      if (errorText) tool.error = clip(errorText, MAX_ERROR);
      const time = iso(event.time);
      if (time) tool.time = time;
      tools.push(tool);
      if (isError && errorText) errors.push(clip(errorText, MAX_ERROR));
      continue;
    }

    if (!isVisible(event)) continue;

    if (event.type === 'user/message') {
      const message = event.data;
      if (!message) continue;
      const messageId = idOf(message);
      if (messageId) seenMessageIds.add(messageId);
      if (message.role === 'user' && (!message.source || message.source.kind === 'user')) {
        const text = textOf(message).trim();
        if (text) {
          const entry = { text };
          const time = iso(event.time);
          if (time) entry.time = time;
          users.push(entry);
        }
      } else if (message.source?.kind === 'memory-candidates' && Array.isArray(message.source.ids)) {
        for (const raw of message.source.ids) {
          const id = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
          if (id) memoryIds.add(id);
        }
      }
      continue;
    }

    if (event.type === 'assistant/message') {
      const message = event.data?.message;
      if (message?.role === 'assistant') {
        const text = textOf(message).trim();
        if (text) {
          assistant = { text };
          const time = iso(event.time);
          if (time) assistant.time = time;
        }
      }
    }
  }

  // payload.messages 是本轮认领的新消息（尚未写入 Session）；补进最近用户消息。
  const claimed = Array.isArray(payload.messages) ? payload.messages : [];
  for (const message of claimed) {
    if (!message || message.role !== 'user') continue;
    if (message.source && message.source.kind !== 'user') continue;
    const id = idOf(message);
    if (id && seenMessageIds.has(id)) continue;
    const text = textOf(message).trim();
    if (!text) continue;
    users.push({ text });
  }

  const anchorText = [
    ...users.map((entry) => entry.text),
    assistant?.text || '',
    ...tools.map((tool) => [tool.arguments_excerpt, tool.result_excerpt, tool.error].filter(Boolean).join(' ')),
  ].join('\n');
  const paths = uniqueLast([...anchorText.matchAll(PATH_RE)].map((match) => match[0]), MAX_PATHS);
  const symbols = uniqueLast([...anchorText.matchAll(SYMBOL_RE)].map((match) => match[0]), MAX_SYMBOLS);

  const cwd = session?.header?.cwd || options.cwd || process.cwd();
  const scope = { ...(options.scope || {}) };
  if (!scope.user && process.env.USER) scope.user = process.env.USER;
  if (!scope.project && cwd) scope.project = basename(cwd);
  if (Object.keys(scope).length === 0) scope.project = 'default';

  const recent = {};
  if (users.length > 0) recent.users = users.slice(-MAX_USERS);
  if (assistant?.text) recent.assistant = assistant;
  if (tools.length > 0) recent.tools = tools.slice(-MAX_TOOLS);
  if (paths.length > 0) recent.paths = paths;
  if (symbols.length > 0) recent.symbols = symbols;
  if (errors.length > 0) recent.errors = uniqueLast(errors, MAX_ERRORS);

  const context = {
    session_id: session?.id ?? 'default',
    turn: Number.isInteger(payload.turn) ? payload.turn : 0,
    step: Number.isInteger(payload.step) ? payload.step : 0,
    cwd,
    scope,
    origin: session?.header?.origin || 'main',
    parent_session_id: session?.header?.parentSession ?? null,
    recent,
  };
  if (options.asOf) context.as_of = options.asOf;

  return {
    context,
    visibleIds: memoryIds,
    replaceGeneration: typeof session?.surface?.replaceGeneration === 'number'
      ? session.surface.replaceGeneration : undefined,
  };
}
