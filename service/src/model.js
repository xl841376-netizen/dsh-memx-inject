const DEFAULT_TIMEOUT_MS = 60_000;

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export function providerFromEnv(prefix, overrides = {}) {
  const baseUrl = firstString(overrides.baseUrl, process.env[`${prefix}_BASE_URL`]);
  const model = firstString(overrides.model, process.env[`${prefix}_MODEL`]);
  if (!baseUrl || !model) return null;
  const apiKey = firstString(overrides.apiKey, process.env[`${prefix}_API_KEY`]);
  const timeoutRaw = Number(overrides.timeoutMs ?? process.env[`${prefix}_TIMEOUT_MS`]);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : DEFAULT_TIMEOUT_MS;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    ...(apiKey ? { apiKey } : {}),
    timeoutMs,
  };
}

async function postJson(url, body, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const headers = { 'content-type': 'application/json' };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`model HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('model returned invalid JSON');
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`model request timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

/**
 * 通用 OpenAI-compatible 客户端。
 * 网络服务（DeepSeek/OpenAI/服务商）和本地服务（Ollama/llama.cpp/LM Studio 的 /v1）
 * 使用同一接口，通过 baseUrl/model/apiKey 切换。
 */
export class ModelClient {
  constructor(provider) {
    this.provider = provider;
    this.model = provider.model;
  }

  async chat({ system, user, temperature = 0, maxTokens }) {
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature,
    };
    if (Number.isInteger(maxTokens)) body.max_tokens = maxTokens;
    const data = await postJson(`${this.provider.baseUrl}/chat/completions`, body, this.provider);
    const message = data?.choices?.[0]?.message;
    const text = contentText(message?.content);
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('model chat response contained no text');
    }
    return text;
  }

  async embed(inputs) {
    if (!Array.isArray(inputs) || inputs.length === 0) return [];
    const data = await postJson(`${this.provider.baseUrl}/embeddings`, {
      model: this.model,
      input: inputs,
    }, this.provider);
    const rows = Array.isArray(data?.data) ? [...data.data] : [];
    rows.sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
    const vectors = rows.map((row) => row?.embedding);
    if (vectors.length !== inputs.length || vectors.some((vector) => !Array.isArray(vector) || vector.some((value) => typeof value !== 'number'))) {
      throw new Error('model embedding response was incomplete');
    }
    return vectors;
  }
}

export function createModelClient(provider) {
  return provider ? new ModelClient(provider) : null;
}
