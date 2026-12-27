import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { LIMITS, MemoryService, PROTOCOL_VERSION, ServiceError } from './service.js';

const OPS = new Set([
  'retrieve', 'observe', 'guard', 'feedback', 'health', 'forget',
  'history', 'export', 'review', 'search', 'read', 'remember', 'restore',
]);
export const PROTOCOL_OPERATIONS = Object.freeze([...OPS]);

function authorize(req, auth) {
  if (!auth.authToken && auth.authTokens.size === 0) return { ok: true };
  const header = req.headers.authorization;
  const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
  const token = bearer ?? (typeof req.headers['x-memx-token'] === 'string' ? req.headers['x-memx-token'] : '');
  if (!token) return { ok: false };
  if (auth.authToken) {
    const left = Buffer.from(token);
    const right = Buffer.from(auth.authToken);
    if (left.length === right.length && left.length > 0 && timingSafeEqual(left, right)) return { ok: true };
  }
  if (auth.authTokens.has(token)) return { ok: true, user: auth.authTokens.get(token) };
  return { ok: false };
}

function checkActorScope(request, actor) {
  if (!actor?.user) return;
  const scopes = [
    request?.context?.scope,
    request?.scope,
    request?.claim?.scope,
    request?.targets?.scope,
  ];
  for (const scope of scopes) {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) continue;
    if (typeof scope.user === 'string' && scope.user.length > 0 && scope.user !== actor.user) {
      throw new ServiceError('FORBIDDEN', `token is bound to user ${actor.user}, not ${scope.user}`);
    }
  }
}

function sendJson(res, status, value, maxBytes) {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    const fallback = JSON.stringify({
      protocol: PROTOCOL_VERSION,
      op: value?.op,
      request_id: value?.request_id ?? '',
      error: { code: 'BUDGET_EXCEEDED', message: 'response exceeds configured limit' },
    });
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(fallback);
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > LIMITS.max_request_bytes) {
      throw new ServiceError('BUDGET_EXCEEDED', 'request exceeds configured limit');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new ServiceError('SCHEMA_ERROR', 'request body is not valid JSON');
  }
}

function errorBody(op, requestId, error) {
  return {
    protocol: PROTOCOL_VERSION,
    ...(typeof op === 'string' ? { op } : {}),
    request_id: typeof requestId === 'string' ? requestId : '',
    error: {
      code: error.code || 'UNAVAILABLE',
      message: error.message || String(error),
      ...(error.retryable === true ? { retryable: true } : {}),
      ...(error.details === undefined ? {} : { details: error.details }),
    },
  };
}

async function dispatch(service, request, actor) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new ServiceError('SCHEMA_ERROR', 'request must be a JSON object');
  }
  if (request.protocol !== PROTOCOL_VERSION) {
    throw new ServiceError('VERSION_MISMATCH', `expected protocol ${PROTOCOL_VERSION}, got ${String(request.protocol)}`);
  }
  if (typeof request.op !== 'string' || !OPS.has(request.op)) {
    throw new ServiceError('SCHEMA_ERROR', `unknown op ${String(request.op)}`);
  }
  if (typeof request.request_id !== 'string' || request.request_id.length === 0) {
    throw new ServiceError('SCHEMA_ERROR', 'request_id must be a non-empty string');
  }
  checkActorScope(request, actor);
  const fields = await service[request.op](request);
  return {
    protocol: PROTOCOL_VERSION,
    op: request.op,
    request_id: request.request_id,
    ...fields,
  };
}

export function createHttpServer(service, options = {}) {
  const servicePath = options.servicePath || '/v2';
  const log = typeof options.log === 'function' ? options.log : null;
  const auth = {
    authToken: typeof options.authToken === 'string' && options.authToken.length > 0 ? options.authToken : null,
    authTokens: new Map(Object.entries(options.authTokens && typeof options.authTokens === 'object' ? options.authTokens : {})),
  };
  return http.createServer(async (req, res) => {
    const actor = authorize(req, auth);
    if (!actor.ok) {
      sendJson(res, 401, errorBody(undefined, undefined, new ServiceError('FORBIDDEN', 'authentication required')), LIMITS.max_response_bytes);
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, errorBody(undefined, undefined, new ServiceError('SCHEMA_ERROR', 'POST required')), LIMITS.max_response_bytes);
      return;
    }
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {}
    if (pathname !== servicePath) {
      sendJson(res, 404, errorBody(undefined, undefined, new ServiceError('NOT_FOUND', `unknown path ${pathname}`)), LIMITS.max_response_bytes);
      return;
    }
    let request;
    try {
      request = await readJson(req);
      const response = await dispatch(service, request, actor);
      sendJson(res, 200, response, LIMITS.max_response_bytes);
    } catch (error) {
      const status = error instanceof ServiceError && error.code === 'SCHEMA_ERROR' ? 400 : 200;
      const body = errorBody(
        request && typeof request === 'object' ? request.op : undefined,
        request && typeof request === 'object' ? request.request_id : undefined,
        error,
      );
      log?.(`request failed: ${error?.code || 'UNAVAILABLE'}: ${error?.message ?? String(error)}`);
      sendJson(res, status, body, LIMITS.max_response_bytes);
    }
  });
}

export async function startServer(service, options = {}) {
  const socketPath = options.socketPath;
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) ? options.port : 39000;
  const servicePath = options.servicePath || '/v2';
  const server = createHttpServer(service, {
    servicePath,
    log: options.log,
    authToken: options.authToken,
    authTokens: options.authTokens,
  });
  if (socketPath) {
    if (process.platform !== 'win32') {
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    if (process.platform !== 'win32') await chmod(socketPath, 0o600);
    return {
      server,
      endpoint: `unix:${socketPath}`,
      url: null,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}${servicePath}`;
  return {
    server,
    endpoint: url,
    url,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export { MemoryService };
