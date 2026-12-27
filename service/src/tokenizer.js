import { serializeCard } from '../../src/v2/cards.js';

export const TOKENIZER_ID = 'chars-mixed-v1';

const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;

/**
 * 确定性 token 估算：汉字按 1，其他字符按 1/4，向上取整。
 * 这是服务端的正式计量口径，health/retrieve 必须如实上报这个 id。
 */
export function countTokens(text) {
  const value = String(text ?? '');
  if (value.length === 0) return 0;
  let han = 0;
  let other = 0;
  for (const char of value) {
    if (HAN_RE.test(char)) han += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(han + other / 4));
}

export function claimCardTokens(claim) {
  return countTokens(serializeCard(claim));
}
