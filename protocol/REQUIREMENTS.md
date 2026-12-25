# dsh-memx 协议 v2 需求清单

状态：草案（2026-12-25，供后端与插件共同实现）

## 1. 职责边界

插件必须只承担 DSH 侧能力：

- 采集当前 step 的上下文（session/turn/step、cwd、最近 user/assistant、tool call/result、错误、路径、符号）；
- 调服务、按 token 预算选择、按策略去重、渲染、插入；
- 执行 `tools/pre-execute` / `tools/post-execute` 护栏；
- 上报失败、用户纠正等原始证据。

服务必须承担：

- 原始证据、claims、版本、有效期、scope、状态；
- 写入时去重、合并、冲突判定、`superseded`；
- 检索、排序、token 计数、guard 规则生成、失败模式归档；
- 人工审核/人类可读文档/离线摘要生成。

插件禁止：调用 LLM 改写记忆、做语义相关性阈值、判断新旧/矛盾、直接读写记忆库。

## 2. 传输与版本

- 请求和响应都是单一 UTF-8 JSON 对象；
- 两端都必须带 `protocol`（本版本为 `2`）；版本不匹配必须明确报错，不能静默回退；
- 顶层用 `op` 区分操作；`request_id` 用于同一个请求的响应关联；
- 必须有超时、取消、幂等和失败降级语义；
- 未知的附加字段可以忽略；改变字段语义、枚举语义或删除字段时必须升版本；
- 传输优先本地服务（Unix socket/HTTP/长期 stdio），不能让每轮都重启一个加载模型的进程。

## 3. 操作

| op | 方向 | 要求 |
|---|---|---|
| `retrieve` | 插件 → 服务，同步 | 必须 |
| `observe` | 插件 → 服务，异步/批量 | 必须 |
| `guard` | 插件 → 服务 | 至少提供一种等价机制；见第 12 节 |
| `feedback` | 插件 → 服务 | 可选（某条记忆是否被使用/误用） |
| `health` | 插件 → 服务 | 建议（版本、能力、服务时间） |

## 4. retrieve 请求字段

```json
{
  "protocol": 2,
  "op": "retrieve",
  "request_id": "req_...",
  "context": {
    "session_id": "session_...",
    "turn": 12,
    "step": 3,
    "cwd": "/root/work/mod-framework",
    "scope": {
      "project": "mod-framework",
      "platform": "SM8150",
      "kernel": "7.3"
    },
    "as_of": "2026-12-25T09:00:00Z",
    "recent": {
      "users": [
        { "text": "要 立即重启，然后并测试。", "time": "2026-12-25T08:59:00Z" }
      ],
      "assistant": {
        "text": "上一轮结论……",
        "time": "2026-12-25T08:59:30Z"
      },
      "tools": [
        {
          "name": "bash",
          "arguments": "{\"command\":\"...\"}",
          "ok": false,
          "error": "exit 124: timed out",
          "time": "2026-12-25T08:59:40Z"
        }
      ],
      "paths": ["/root/work/mod-framework/..."],
      "symbols": ["some_function"],
      "errors": ["exit 124: timed out"]
    }
  },
  "k": 12,
  "budget": {
    "tokens": 900,
    "max_per_claim": 120
  },
  "exclude": {
    "claim_ids": ["claim_..."],
    "fact_keys": ["platform.sm8150.ccu.non_periodic"]
  },
  "capabilities": ["guards", "token-counts", "as-of"]
}
```

要求：

- `context` 必须包含当前 `step`，不能只传初始用户消息；
- `recent.tools` 必须能表示最近工具调用的成功/失败和错误文本；
- `cwd`、`scope` 用于项目/环境过滤；
- `as_of` 可选，用于回放/评测；在线注入不传时服务端使用自己的当前时间；
- `budget.tokens` 是总上限；`max_per_claim` 是单条上限；
- `exclude` 由插件传入当前会话已经展示过的 claim id / fact_key；
- `capabilities` 让服务知道插件是否能消费 guard 和 token 计数。

## 5. retrieve 响应字段

```json
{
  "protocol": 2,
  "op": "retrieve",
  "request_id": "req_...",
  "server_time": "2026-12-25T09:00:00Z",
  "claims": [],
  "guards": [],
  "meta": {
    "elapsed_ms": 12,
    "query_tokens": 120,
    "budget_used": 62
  }
}
```

必须满足：

- `claims` 只能包含 `status=active` 且当前有效、scope 匹配的 claim；
- 按服务端优先级排序：`hard` / 失败约束在前，`soft` 知识在后；
- 同一 `fact_key` 在同一 `scope` 下最多一条 active；
- 每条 claim 必须带 `tokens`；
- `guards` 可以为空，但提供时必须能被插件本地匹配；
- 没有结果时返回空数组，不能用错误代替“无候选”。

## 6. claim 字段

| 字段 | 必须 | 含义 |
|---|---|---|
| `id` | 是 | 稳定标识 |
| `version` | 是 | 同 id 内容版本，单调递增 |
| `fact_key` | 是 | 同一事实的归并键 |
| `kind` | 是 | `fact` / `constraint` / `procedure` / `negative_result` |
| `strength` | 是 | `hard` / `soft`；hard 不参与普通会话去重 |
| `title` | 是 | 短标题 |
| `gist` | 建议 | 一句结论；模型卡片主要读它 |
| `applies_when` | 条件类必须 | 结构化适用条件 |
| `must` / `must_not` | 约束/失败类必须 | 必须做 / 禁止做 |
| `instead` | 失败/约束类必须 | 正确替代路径 |
| `because` | 建议 | 根因，供理解，不替代结构化字段 |
| `symptom` | `negative_result` 必须 | 可识别的症状/错误文本 |
| `verify` | `negative_result` 必须；constraint 建议 | `command` + `expect` 等验证方式 |
| `scope` | 是 | 项目/平台/版本等范围 |
| `status` | 是 | `active` / `uncertain` / `refuted` / `superseded` |
| `confidence` | 建议 | 0–1，不替代证据 |
| `evidence_count` | 是 | 独立证据数量，不是重复转述次数 |
| `valid_from` / `valid_to` | 建议/可变事实必须 | 生效区间；`valid_to: null` 表示不设过期 |
| `observed_at` | 事实/失败类必须 | 证据发生时间 |
| `created_at` / `updated_at` | 建议 | 写入/修改时间 |
| `verified_at` | 建议 | 最后一次验证时间 |
| `supersedes` | 有旧版本时 | 被本次替代的 claim/version |
| `source` | 事实/失败类必须 | `path`、`lines`、`session`、`turn`、`seq` |
| `tokens` | 是 | 该卡片渲染后的 token 数 |

`pinned` 在 v2 中表示为 `kind=constraint + strength=hard`，不再需要单独的 `pinned` 布尔字段。

## 7. 不变量

1. 同一 `fact_key` + `scope` 只能有一条 active；
2. 默认响应不能返回 `superseded`、`refuted`、`uncertain` 或已过期记录；
3. 不能同时返回相互矛盾的 active claim；无法判定时服务端置 `uncertain`，不进入默认注入；
4. 摘要/转述不能增加 `evidence_count`；证据按 provenance 去重；
5. 复合事实必须带 `applies_when`，不能只用“这个”“暂不处理”这类自然语言条件；
6. 没有 `source` 的事实和失败记忆不能成为 `hard`；
7. 自然语言段落不能代替结构化字段；
8. `confidence` 低不等于可以注入矛盾内容；状态和版本优先。

## 8. 时间规则

- 所有时间用 RFC3339 且带时区；服务端统一内部 UTC；
- 请求的 `as_of` 只用于查询/回放；在线是否过期由服务端的当前时间判定；
- `valid_from <= now < valid_to` 才算有效；`valid_to: null` 表示无固定过期；
- 易变事实（路径、内核版本、端口、当前分支、依赖版本）必须有 TTL 或 `valid_to`；
- 新旧判断以 `version` / `supersedes` / 证据为主，时间只做排序和过期，不单独证明“新旧”；
- 渲染时只输出必要时间（如 `as_of`、`valid_to`、`verified_at`），不要每条塞满时间字段。

## 9. 去重、重复与新鲜度

写入侧：

- 同一 `fact_key` + `scope` 合并证据，不新增 active；
- 同义转述做规范化/聚类合并，保留一个 canonical 表述；
- 证据按 session/turn/seq/event_id 去重；
- 冲突优先进人工队列或 `uncertain`，不能自动新增第二条 active。

读取侧：

- 插件传 `exclude.claim_ids` / `exclude.fact_keys`；
- 插件维护会话级已推送 soft claim 集合；
- `hard` / failure claim 不参与普通去重，条件匹配时每一步都可重新出现；
- compaction/rewind 后允许重新出现，但旧版本本身仍受第 8 节约束。

## 10. 失败/反例记忆

`kind=negative_result` 至少要有：

- `applies_when`（触发环境/条件）；
- `symptom`（错误文本/症状，可被后续匹配）；
- `must_not`（错误路径）；
- `instead`（正确替代）；
- `verify`（如何确认避免复发）；
- `source`（原始失败证据）；
- `evidence_count`（独立失败/纠正次数）。

仅写“这个方案不好”“别再犯”不属于可用的失败记忆。

## 11. token 与预算

- 预算单位必须是 token，不是字符；
- 每条 claim 必须返回 `tokens`；
- 插件按服务端顺序在 `budget.tokens` 内选择；不得用字符 `maxChars` 估算；
- `hard` claim 优先；如果预算不足，插件可以牺牲后面的 soft claim，但不能静默丢弃所有 hard 约束；
- 服务端 `token` 计数所基于的 tokenizer 必须在协议/能力中说明；客户端估算值只能作 fallback。

## 12. guard（工具护栏）

服务端必须能提供可执行的 guard 规则；插件负责执行。建议形式：

```json
{
  "claim_id": "claim_...",
  "match": {
    "tool": "bash",
    "arguments_contains": "rm -rf /"
  },
  "decision": "deny",
  "reason": "已知失败路径",
  "instead": "先运行 ...",
  "verify": { "command": "...", "expect": "..." }
}
```

要求：

- `match` 必须结构化、可本地匹配；不能只给自然语言；
- 插件在 `tools/pre-execute` 执行 `deny`/`ask`/`allow`，在 `tools/post-execute` 识别失败并上报；
- guard 规则应可缓存并带过期时间，避免每个工具调用都等待服务；
- 护栏失败不能导致整个对话失败，但必须可诊断。

## 13. observe（证据上报）

```json
{
  "protocol": 2,
  "op": "observe",
  "request_id": "obs_...",
  "events": [
    {
      "event_id": "session:turn:seq:tool-result",
      "type": "tool_failure",
      "session_id": "...",
      "turn": 12,
      "seq": 240,
      "observed_at": "2026-12-25T09:00:00Z",
      "payload": {
        "tool": "bash",
        "arguments": "...",
        "error": "exit 124",
        "result_excerpt": "..."
      }
    }
  ]
}
```

要求：

- `observe` 异步、幂等，重复提交同一 `event_id` 不得重复计证据；
- 失败、用户纠正、工具成功都可上报；由服务端决定哪些能升级为记忆；
- 原始证据不可变，摘要/claim 可重建；
- 需要保留 session/turn/seq 以便回放。

## 14. 错误、超时与降级

- schema 错误、版本不匹配、非 2xx、超时、非法 JSON：插件 fail-open，不注入本步候选；
- 失败原因在 `debug`/`MEMX_DEBUG` 下可打印（含服务端错误码/受控 stderr），默认不打断对话；
- 服务端必须限制返回大小和单条字段长度，防止上下文爆炸；
- 错误不能伪装成“无候选”；`meta` 或错误对象要能区分。

## 15. 隐私与限制

- 默认只允许本地传输；远程服务必须显式配置并认证；
- 不传递 API key、凭据、无关环境变量；
- 请求中的工具参数/错误文本应允许服务端声明需要哪些字段，插件做长度截断；
- 记忆正文进入模型上下文，记忆服务必须能标记敏感内容/禁止写入的形状；
- 所有证据和日志要保留来源，便于审计。

## 16. 验收与测试

必须提供 fixtures 和测试覆盖：

- `active` 正常返回；
- `superseded` / `refuted` / `expired` / `uncertain` 默认不返回；
- 同 `fact_key` 同时只有一条 active；
- `hard` 失败记忆不被会话去重压掉；
- `time` 过期、`as_of` 回放、时区；
- token 预算裁剪与 hard 优先级；
- guard 匹配与 `tools/pre-execute` 拒绝；
- `observe` 幂等、重复证据不计数；
- 协议版本不匹配、非法 JSON、超时降级。
