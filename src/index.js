/**
 * memx-inject —— DSH 侧的 memx Protocol v2 适配器。
 *
 * 只负责采集当前 step 的上下文、请求记忆服务、按预算选择/渲染/注入
 * memory-candidates，以及桥接 observe/guard 与 /memory 命令。
 * 不包含候选生成、长期存储或 v1 CLI 兼容路径。
 */
import { applyV2 } from './v2/index.js';

export const name = 'memx-inject';
export const inject = ['agentLoop', 'systemPrompt'];

export function apply(ctx, config = {}) {
  applyV2(ctx, config);
}
