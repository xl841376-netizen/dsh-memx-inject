import http from 'node:http';
import https from 'node:https';

/**
 * 向 v2 本地服务发送一个 JSON 请求。
 * 支持 http(s) URL 和 Unix domain socket（HTTP over socketPath）。
 */
export function serviceRequest(request, options = {}) {
  return new Promise((resolve, reject) => {
    const {
      serviceUrl, serviceSocket, servicePath = '/v2',
      timeoutMs = 6000, signal, maxResponseBytes = 256 * 1024, authToken,
    } = options;
    if (!serviceUrl && !serviceSocket) {
      reject(new Error('v2 serviceUrl/serviceSocket is not configured'));
      return;
    }

    let transport;
    let requestOptions;
    try {
      if (serviceSocket) {
        transport = http;
        requestOptions = {
          socketPath: serviceSocket,
          path: servicePath,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          agent: false,
        };
      } else {
        const url = new URL(serviceUrl);
        transport = url.protocol === 'https:' ? https : http;
        requestOptions = {
          hostname: url.hostname,
          port: url.port || undefined,
          path: `${url.pathname || '/'}${url.search}`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          agent: false,
        };
      }
    } catch (e) {
      reject(e);
      return;
    }

    const body = Buffer.from(JSON.stringify(request), 'utf8');
    requestOptions.headers['content-length'] = body.length;
    if (typeof authToken === 'string' && authToken.length > 0) {
      requestOptions.headers.authorization = `Bearer ${authToken}`;
    }

    const controller = new AbortController();
    let settled = false;
    let timer;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try { req?.destroy(); } catch {}
      fn(value);
    };
    const timedOut = () => controller.signal.aborted === true && !signal?.aborted;
    const combined = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    requestOptions.signal = combined;

    timer = setTimeout(() => controller.abort(), timeoutMs);

    let req;
    try {
      req = transport.request(requestOptions, (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          bytes += chunk.length;
          if (bytes > maxResponseBytes) {
            settle(reject, new Error(`service response exceeded ${maxResponseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            settle(reject, new Error(`service HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch (e) {
            settle(reject, new Error('service returned invalid JSON'));
            return;
          }
          if (parsed && typeof parsed === 'object' && parsed.error) {
            const code = parsed.error.code || 'SERVICE_ERROR';
            settle(reject, new Error(`${code}: ${parsed.error.message || 'service error'}`));
            return;
          }
          if (parsed?.protocol !== 2) {
            settle(reject, new Error(`service protocol mismatch: ${parsed?.protocol}`));
            return;
          }
          if (parsed.op !== request.op) {
            settle(reject, new Error(`service op mismatch: ${parsed.op}`));
            return;
          }
          if (parsed.request_id !== request.request_id) {
            settle(reject, new Error('service request_id mismatch'));
            return;
          }
          settle(resolve, parsed);
        });
        res.on('error', (e) => settle(reject, e));
      });
    } catch (e) {
      settle(reject, e);
      return;
    }
    req.on('error', (e) => {
      if (settled) return;
      if (timedOut()) settle(reject, new Error(`service request timed out after ${timeoutMs}ms`));
      else if (signal?.aborted) settle(reject, new Error('service request aborted'));
      else settle(reject, e);
    });
    req.end(body);
  });
}
