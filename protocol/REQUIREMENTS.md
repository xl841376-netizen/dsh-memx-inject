# dsh-memx 协议 v2 需求清单

状态：草案（2026-12-25；在首版基础上按审计结果补充）

Wire protocol 见 [v2/README.md](v2/README.md)，JSON Schema 见 [v2/schema.json](v2/schema.json)。

## 1. 职责边界

插件必须只承担 DSH 侧能力：

- 采集当前 step 的上下文（session/turn/step、cwd、最近 user/assistant、tool call/result、错误、路径、符号）；
- 调服务、按 token 预算选择、按策略去重、渲染、插入；
- 执行 `tools/pre-execute` / `tools/post-execute` 护栏；
- 上报失败、用户纠正、工具结果等原始证据；
- 在需要时把 DSH 工具请求转发给服务的按需记忆接口（可选）。

服务必须承担：

- 原始证据、claims、版本、有效期、scope、所有权、权限、状态；
- 写入时去重、合并、冲突判定、`superseded`/`invalidated`、审核；
- 检索、排序、token 计数、guard 规则生成、失败模式归档；
- 人工审核/人类可读文档/离线摘要生成/生命周期维护。

插件禁止：调用 LLM 改写记忆、做语义相关性阈值、判断新旧/矛盾、直接读写记忆库、在每轮重跑记忆形成管线。

## 2. 传输与版本

- 请求和响应都是单一 UTF-8 JSON 对象；
- 两端都必须带 `protocol`（本版本为 `2`）；版本不匹配必须明确报错，不能静默回退；
- 顶层用 `op` 区分操作；`request_id` 用于同一个请求的响应关联；
- 必须有超时、取消、幂等和失败降级语义；
- 未知的附加字段可以忽略；改变字段语义、枚举语义或删除字段时必须升版本；
- 传输优先本地服务（Unix socket/HTTP/长期 stdio），不能让每轮都重启一个加载模型的进程；
- 每次响应可以带 `capabilities`、`service_version`、`tokenizer`、`server_time`，便于插件和服务协商；
- 服务端必须限制请求/响应大小、单条字段长度、返回 claim 数；截断时必须通过 `meta.truncated` 或错误显式说明，不能静默截断。

## 3. 操作

| op | 方向 | 要求 | 说明 |
|---|---|---|---|
| `retrieve` | 插件 → 服务，同步 | 必须 | pre-step 取候选、guard 规则 |
| `observe` | 插件 → 服务，异步/批量 | 必须 | 原始证据、失败、纠正、成功 |
| `guard` | 插件 → 服务 | 至少提供等价机制；推荐必须 | 对具体工具调用求值；也可用 retrieve 返回的 guards 本地匹配 |
| `feedback` | 插件 → 服务 | 建议/必须实现 | 记忆是否被使用、误用、验证或反驳 |
| `health` | 插件 → 服务 | 建议 | 版本、能力、服务时间、tokenizer、限制 |
| `forget` | 插件/管理端 → 服务 | 必须（隐私） | 软遗忘（tombstone）或硬删除/脱敏 |
| `restore` | 管理端 → 服务 | 可选 | 恢复被 soft forgotten 的 claim |
| `history` | 插件/管理端 → 服务 | 建议 | 版本、状态变化、证据历史 |
| `export` | 管理端 → 服务 | 可选 | 导出 claims/evidence |
| `review` | 管理端 → 服务 | 可选/建议 | 人工批准、拒绝、要求修改 |
| `search` / `read` | 插件 → 服务 | 可选 | 模型按需查记忆 |
| `remember` | 插件 → 服务 | 可选 | 模型/用户提出新记忆，进入待审核 |

插件不必向模型暴露全部操作；但服务必须实现 `retrieve`、`observe`、`forget`，并至少提供一种 guard 匹配方式。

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
      "org": "personal",
      "user": "root",
      "project": "mod-framework",
      "agent": "main",
      "session": "session_...",
      "platform": "SM8150",
      "kernel": "7.3"
    },
    "origin": "main",
    "parent_session_id": null,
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
          "call_id": "call_...",
          "name": "bash",
          "arguments_excerpt": "{\"command\":\"...\"}",
          "is_error": true,
          "error": "exit 124: timed out",
          "result_excerpt": "……",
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
  "render": {
    "format": "jsonl-v1",
    "version": 1
  },
  "tokenizer": "deepseek-v3",
  "exclude": {
    "claim_ids": ["claim_..."],
    "fact_keys": ["platform.sm8150.ccu.non_periodic"]
  },
  "capabilities": ["guards", "token-counts", "as-of", "memory-tools"]
}
```

要求：

- `context` 必须包含当前 `step`，不能只传初始用户消息；
- `scope` 必须带隔离维度（至少 user/org 或 project/session/agent）；服务不得跨这些维度匹配记忆；
- `origin` 记录 main/subagent/side/rewind 等来源（普通会话可用 `main`），`parent_session_id` 用于子代理共享边界；
- `recent.tools` 必须使用 `is_error`（对应 DSH `ToolResultMessage.isError`），并保留 `call_id` 与错误文本；`ok` 不再是协议字段；
- `cwd`、`scope` 用于项目/环境过滤；
- `as_of` 可选，用于回放/评测；在线注入不传时服务端使用自己的当前时间；
- `budget.tokens` 是总上限；`max_per_claim` 是单条上限；
- `render`、`tokenizer` 用于让服务按插件实际注入格式计 token；
- `exclude` 由插件传入当前会话已经展示过的 claim id / fact_key；
- `capabilities` 声明插件能消费 guard、token 计数、tool memory 等能力。

## 5. retrieve 响应字段

```json
{
  "protocol": 2,
  "op": "retrieve",
  "request_id": "req_...",
  "server_time": "2026-12-25T09:00:00Z",
  "service_version": "0.1.0",
  "capabilities": ["guards", "token-counts", "as-of", "memory-tools"],
  "tokenizer": "deepseek-v3",
  "claims": [],
  "guards": [],
  "meta": {
    "elapsed_ms": 12,
    "query_tokens": 120,
    "budget_used": 62,
    "truncated": false
  }
}
```

必须满足：

- `claims` 只能包含 `status=active` 且当前有效、`scope` 匹配的 claim；
- 按服务端优先级排序：`hard` / 失败约束在前，`soft` 知识在后；顺序是权威的，插件只能按预算从尾部裁剪；
- 同一 `fact_key` 在同一 `scope` 下最多一条 active；
- 每条 claim 必须带 `tokens`；
- `guards` 可以为空；提供时必须能被插件本地匹配；
- `capabilities`、`tokenizer` 必须与实际响应一致；
- 没有结果时返回空数组，不能用错误代替“无候选”。

## 6. claim 字段

| 字段 | 必须 | 含义 |
|---|---|---|
| `id` | 是 | 稳定标识 |
| `version` | 是 | 同 id 内容版本，单调递增 |
| `fact_key` | 是 | 同一事实的归并键 |
| `kind` | 是 | `fact` / `constraint` / `procedure` / `negative_result` / `episodic` |
| `memory_class` | 是 | `retrieval` / `core`；core 表示常驻核心记忆（见第 12 节） |
| `strength` | 是 | `hard` / `soft`；hard 不参与普通会话去重 |
| `title` | 是 | 短标题 |
| `gist` | 建议 | 一句结论；模型卡片主要读它 |
| `applies_when` | 条件类必须 | 结构化适用条件 |
| `must` / `must_not` | 约束/失败类必须 | 必须做 / 禁止做 |
| `instead` | 失败/约束类必须 | 正确替代路径 |
| `because` | 建议 | 根因，供理解，不替代结构化字段 |
| `symptom` | `negative_result` 必须 | 可识别的症状/错误文本 |
| `failure_match` | `negative_result`（hard 必须） | 机器可匹配的失败签名（工具、错误码/正则、路径、参数片段等） |
| `situation` / `action` / `result` / `lesson` | `episodic` 必须 | 情景经过与教训 |
| `verify` | `negative_result` 必须；constraint 建议 | `command` + `expect` 等验证方式 |
| `scope` | 是 | 见第 7 节的标准维度 |
| `owner` | 建议 | `{kind: user/agent/system, id}` |
| `visibility` | 是 | `private` / `shared` / `global`，默认 `private` |
| `tags` / `categories` | 可选 | 检索/分类标签 |
| `status` | 是 | `active` / `uncertain` / `refuted` / `superseded` |
| `review_status` | 建议 | `unreviewed` / `approved` / `rejected`；hard/core 应为 approved |
| `authority` | 建议 | `user` / `verified` / `imported` / `inferred`，用于冲突优先级 |
| `confidence` | 建议 | 0–1，不替代证据 |
| `importance` | 建议 | 0–1，由服务维护，影响排序/衰减 |
| `evidence_count` | 是 | 独立证据数量，不是重复转述次数 |
| `evidence` | 事实/失败/情景必须 | 证据引用数组，见下 |
| `last_used_at` / `use_count` | 建议 | 最近使用/使用次数，用于强度/衰减 |
| `valid_from` / `valid_to` | 建议/可变事实必须 | 生效区间；`valid_to: null` 表示不设过期 |
| `observed_at` | 事实/失败/情景必须 | 证据发生时间 |
| `created_at` | 建议 | 服务记录/得知该 claim 的时间 |
| `updated_at` | 建议 | 最近一次记录修改时间 |
| `verified_at` | 建议 | 最后一次验证时间 |
| `invalidated_at` | 有失效时 | 服务得知它不再成立的时间（对应 Graphiti 的 learned-invalid） |
| `supersedes` | 有旧版本时 | 被本次替代的 claim/version |
| `superseded_by` | 被替代时 | 替代它的 claim/version |
| `relations` | 可选 | `[{type: supports/contradicts/derived_from/related_to, target: claim_id}]` |
| `source` | 事实/失败/情景必须；约束建议 | 文档/来源定位，见下 |
| `tokens` | 是 | 按请求的 `render` 与 `tokenizer` 渲染后的 token 数 |
| `memory_limit_tokens` | core 必须 | core 记忆的专用 token 限额 |
| `score` | 可选（响应） | 服务端相关性/价值分，供诊断；插件不重新打分 |
| `rank` | 可选（响应） | 服务端排序序号；数组顺序仍是权威 |
| `match_reason` | 可选（响应） | 命中依据（如 `tool_error`、`path`、`semantic`、`hard_guard`） |

`evidence` 至少包含每条的引用：

```json
{
  "event_id": "session:12:240:tool-result",
  "type": "tool_failure",
  "session": "session_...",
  "turn": 12,
  "seq": 240,
  "observed_at": "2026-12-25T09:00:00Z",
  "signature": "sha256:..."
}
```

`source` 至少包含：

```json
{
  "doc_id": "doc_09-crux-gpu-patches",
  "path": "/root/work/notes/09-crux-gpu-patches.md",
  "lines": [135, 190],
  "hash": "sha256:...",
  "heading": "CCU non-periodic fault",
  "session": "session_...",
  "turn": 12,
  "seq": 240
}
```

- 文档编辑后 `lines` 可能漂移，因此必须保留 `doc_id`、`hash`（或 revision）以及可选 `heading`；
- `pinned` 在 v2 中表示为 `kind=constraint + strength=hard`；
- hard/core 的 claim 必须经过 `review_status=approved` 或有明确的 `authority`/`verify`；
- 模型只在响应中需要 `score`/`rank`/`match_reason` 时使用，持久化字段不必包含。

## 7. 名称空间与所有权

`scope` 的标准维度：

- `org`：组织/租户；
- `user`：用户；
- `project`：项目/工作区；
- `session`：会话；
- `agent`：代理/子代理；
- `platform`、`kernel`、`version` 等环境过滤维度。

规则：

- 默认按 `org + user + project` 隔离，`session`/`agent` 只有在显式共享时才交叉；
- `visibility=private` 只对 owner 可见，`shared` 对同 project/同 user 的指定对象可见，`global` 需要审核；
- 子代理继承父 session 的哪些记忆必须由服务端 `parent_session_id`/`origin` 规则决定，不能默认共享全部；
- 请求中缺少隔离维度时，服务不得使用“最后一个请求”的记忆库；应拒绝或使用显式配置的默认值；
- 记忆导出、删除、审核必须带相同的 scope 和权限校验。

## 8. 不变量

1. 同一 `fact_key` + `scope` 只能有一条 active；
2. 默认响应不能返回 `superseded`、`refuted`、`uncertain` 或已过期记录；
3. 不能同时返回相互矛盾的 active claim；无法判定时服务端置 `uncertain`，不进入默认注入；
4. 摘要/转述不能增加 `evidence_count`；证据按 provenance 去重；
5. 复合事实必须带 `applies_when`，不能只用“这个”“暂不处理”这类自然语言条件；
6. 没有 `source`/`evidence` 的事实和失败记忆不能成为 `hard`；
7. 没有 `verify` 或 guard 的 hard 约束不能进入 hard 通道；
8. 自然语言段落不能代替结构化字段；
9. `confidence` 低不等于可以注入矛盾内容；状态和版本优先；
10. `core` 记忆必须进入固定的 core 预算，不能因为普通检索预算被裁掉；
11. 跨 `org`/`user`/`project` 的记忆不得互相检索或覆盖；
12. 冲突权威顺序：用户明确纠正 > 实测/验证结果 > 导入资料 > 模型推断；时间只作为排序/tie-breaker；
13. hard/core、跨 user/project 共享以及自动抽取的冲突 claim 必须可进入审核队列。

## 9. 时间规则

- 所有时间用 RFC3339 且带时区；服务端统一内部 UTC；
- 请求的 `as_of` 只用于查询/回放；在线是否过期由服务端当前时间判定；
- `valid_from <= now < valid_to` 才算有效；`valid_to: null` 表示无固定过期；
- 易变事实（路径、内核版本、端口、当前分支、依赖版本）必须有 TTL 或 `valid_to`；
- 新旧判断以 `version` / `supersedes` / 证据为主，时间只做排序和过期，不单独证明“新旧”；
- 必须区分：`observed_at`（事件发生）、`created_at`（服务得知/写入）、`valid_from/valid_to`（语义有效区间）、`invalidated_at`（服务得知它失效）、`verified_at`（最后一次验证）；
- 渲染只输出必要时间（`as_of`、`valid_to`、`verified_at`），不要每条塞满时间字段；
- 回放/评测必须能用 `as_of` 还原当时可见的 active 集合。

## 10. 去重、重复与新鲜度

写入侧：

- 同一 `fact_key` + `scope` 合并证据，不新增 active；
- 同义转述做规范化/聚类合并，保留一个 canonical 表述；
- 证据按 `session/turn/seq/event_id` 去重；同一条证据被转述多次不能增加 `evidence_count`；
- 冲突优先进入人工队列或 `uncertain`，不能自动新增第二条 active；
- 新 claim 继承/更新 `source`、`relations`、`tags`、`importance` 时不能丢来源；
- 生命周期内需要合并重复、归档 superseded、重新验证过期项（见第 17 节）。

读取侧：

- 插件传 `exclude.claim_ids` / `exclude.fact_keys`；
- 插件维护会话级已推送 soft claim 集合；
- `hard` / failure claim 不参与普通去重，条件匹配时每一步都可重新出现；
- `core` 记忆不参与普通去重，始终走 core 预算；
- compaction/rewind 后允许重新出现，但旧版本本身仍受第 9 节约束。

## 11. 失败/反例与情景记忆

`kind=negative_result` 至少要有：

- `applies_when`（触发环境/条件）；
- `symptom`（错误文本/症状）；
- `failure_match`（工具、错误码/正则、路径、参数片段）；
- `must_not`（错误路径）；
- `instead`（正确替代）；
- `verify`（如何确认避免复发）；
- `source` / `evidence`（原始失败证据）；
- `evidence_count`（独立失败/纠正次数）。

`failure_match` 示例：

```json
{ "tool": "bash", "exit_code": 124, "arguments_contains": "..." }
```

`kind=episodic` 用于过去经历（成功或失败任务）：

- `situation`、`action`、`result`、`lesson`；
- 可选 `success`、`failure`；失败教训通常应升级成 `negative_result`；
- 必须带 `source`/`evidence` 和 `observed_at`，可被反馈更新 `importance`/`last_used_at`。

仅写“这个方案不好”“别再犯”不属于可用的失败记忆。

## 12. 核心记忆、Profile 与按需工具

- `memory_class=core` 的记忆不参与普通语义检索，只要 `scope` 匹配就每轮进入固定 core 预算；
- core 适用于用户偏好、长期约定、必须始终遵守的约束、稳定的 profile；必须有 `memory_limit_tokens`；
- core 的更新必须经过审核或用户确认，旧版本 `superseded` 后不再进入 core；
- 建议提供按需记忆接口（可选）：
  - `search`：按 query/scope 查 claim；
  - `read`：按 id 取完整 claim/evidence；
  - `remember`：提出新记忆或证据，默认 `review_status=unreviewed`；
  - 这些接口必须走相同 scope/权限校验，不能绕过 active/冲突规则。

按需接口的最小形状：

```json
{ "protocol": 2, "op": "search", "query": "...", "scope": { "...": "..." }, "k": 5 }
{ "protocol": 2, "op": "read", "claim_id": "claim_...", "include": ["evidence", "history"] }
{ "protocol": 2, "op": "remember", "claim": { "...": "..." }, "evidence": [], "requested_by": "agent" }
```

## 13. token、渲染与预算

- 预算单位必须是 token，不是字符；
- 请求必须声明 `render`（格式/版本）和 `tokenizer`；服务按该契约计算 `tokens`，插件按服务返回值裁剪；
- 推荐默认 `render.format=jsonl-v1`：每条 claim 一行完整 JSON，字段顺序固定；改变格式必须改变 `render.version`；
- 每条 claim 必须返回 `tokens`；
- 插件按服务端顺序在 `budget.tokens` 内选择；不得用字符 `maxChars` 估算；
- 必须给 `core` 预留独立预算；`hard` claim 优先；预算不足时不能静默丢弃所有 hard/core 约束；
- 服务端 `tokenizer` 的名称/版本必须可在响应/health 中确认；客户端估算值只能作 fallback；
- 排序可以结合 `confidence`、`importance`、`match_reason`，但顺序由服务端决定；插件不重新打分。

## 14. guard（工具护栏）

`retrieve` 可以返回可缓存的 `guards`；也可以提供 `guard` 操作对具体工具调用即时求值，二者至少实现一种，推荐同时支持。

**guard 规则**

```json
{
  "claim_id": "claim_...",
  "match": {
    "tool": "bash",
    "arguments_contains": "rm -rf /",
    "arguments_regex": null,
    "exit_code": null,
    "error_regex": null
  },
  "decision": "deny",
  "reason": "已知失败路径",
  "instead": "先运行 ...",
  "verify": { "command": "...", "expect": "..." },
  "expires_at": "2026-12-26T00:00:00Z"
}
```

**guard 操作**

```json
{
  "protocol": 2,
  "op": "guard",
  "request_id": "guard_...",
  "tool": {
    "call_id": "call_...",
    "name": "bash",
    "arguments": "{\"command\":\"...\"}",
    "session_id": "session_...",
    "turn": 12,
    "step": 3
  },
  "context": { "scope": { "...": "..." } }
}
```

响应：

```json
{
  "protocol": 2,
  "op": "guard",
  "decision": "deny|ask|allow",
  "reason": "...",
  "instead": "...",
  "verify": { "command": "...", "expect": "..." },
  "claim_ids": ["claim_..."]
}
```

要求：

- `match` 必须结构化、可本地匹配；不能只给自然语言；
- 必须说明参数按原始字符串还是 canonical JSON 匹配，正则语法固定，避免歧义；
- 插件在 `tools/pre-execute` 执行 `deny`/`ask`/`allow`，在 `tools/post-execute` 识别失败并上报；
- guard 规则应可缓存并带 `expires_at`，避免每个工具调用都等待服务；
- guard 命中必须可审计到 claim/source；护栏失败不能导致整个对话失败，但必须可诊断。

## 15. 证据上报、反馈与健康检查

**observe**

```json
{
  "protocol": 2,
  "op": "observe",
  "request_id": "obs_...",
  "events": [
    {
      "event_id": "session:12:240:tool-result",
      "type": "tool_failure|tool_success|user_correction|verification|feedback",
      "session_id": "...",
      "turn": 12,
      "seq": 240,
      "observed_at": "2026-12-25T09:00:00Z",
      "payload": {
        "tool": "bash",
        "call_id": "call_...",
        "arguments_excerpt": "...",
        "error": "exit 124",
        "result_excerpt": "...",
        "signature": "sha256:..."
      }
    }
  ]
}
```

响应：

```json
{ "protocol": 2, "op": "observe", "accepted": 1, "duplicates": 0, "event_ids": ["..."] }
```

**feedback**

```json
{
  "protocol": 2,
  "op": "feedback",
  "request_id": "fb_...",
  "items": [
    {
      "claim_id": "claim_...",
      "session_id": "...",
      "turn": 12,
      "step": 3,
      "outcome": "used|ignored|misapplied|verified|refuted",
      "note": "...",
      "at": "2026-12-25T09:01:00Z"
    }
  ]
}
```

**health**

```json
{
  "protocol": 2,
  "op": "health",
  "request_id": "health_...",
  "server_time": "...",
  "service_version": "...",
  "capabilities": ["guards", "token-counts", "as-of", "memory-tools"],
  "tokenizer": "deepseek-v3",
  "limits": {
    "max_request_bytes": 65536,
    "max_response_bytes": 131072,
    "max_claims": 100
  }
}
```

要求：

- `observe` 异步、幂等，重复提交同一 `event_id` 不得重复计证据；
- 失败、用户纠正、工具成功都可上报；由服务端决定哪些能升级为记忆；
- `feedback` 只用于质量/排序/衰减，不能把模型自评直接当成事实证据；
- 原始证据不可变，摘要/claim 可重建；
- 需要保留 session/turn/seq 以便回放；
- `health` 是能力协商的权威来源之一。

## 16. 管理操作：forget / history / export / review

**forget**

```json
{
  "protocol": 2,
  "op": "forget",
  "request_id": "forget_...",
  "targets": {
    "claim_ids": ["claim_..."],
    "fact_keys": ["..."],
    "scope": { "user": "root", "project": "..." }
  },
  "mode": "soft|hard",
  "reason": "user_request"
}
```

- `soft`：标记 tombstone/archived，立即从检索和 core 中排除；
- `hard`：删除内容/证据/索引；受保留策略约束，必须有审计；
- 结果要返回 removed/tombstoned 数量，不能只返回成功。

响应示例：

```json
{ "protocol": 2, "op": "forget", "request_id": "forget_...", "removed": 1, "tombstoned": 2, "forgotten_at": "..." }
```

**history**

- 按 claim id/scope 返回版本、状态迁移、证据引用、审核/变更人、时间；
- 用于审计“为什么旧版本被替换”。
- 响应至少包含 `claim_id`、`versions`、`transitions`、`actor`、`time`。

**export**

- 按 scope 导出 claims/evidence；必须做权限校验；版本化格式。
- 大导出返回数组或文件引用，必须带 `protocol`/`schema` 版本，不能无版本地拼文本。

**review**

- `approve|reject|needs_changes` + reviewer、note、时间；
- `hard`/`core`、跨 user/project 共享、自动抽取的冲突 claim 必须能进入审核队列。
- 响应返回 `claim_id`、`review_status`、`reviewer`、`at`。

## 17. 记忆生命周期：合并、遗忘、强化与再验证

服务必须定义并执行：

- **形成**：热路径/后台形成分开；后台形成从 `observe` 证据抽取，不阻塞插件请求；
- **合并**：同 `fact_key`/同义转述合并；`relations` 链接相关/矛盾证据；
- **遗忘**：按 `valid_to`/TTL/importance/使用强度衰减；用户 `forget` 优先于自动策略；
- **强化**：`evidence_count`、`verified_at`、`feedback(verified)`、`last_used_at`/`use_count` 提升强度；
- **再验证**：易变事实过期后进入复核队列，不能静默当作最新；
- **归档**：`superseded`/`invalidated`/`refuted` 保留历史但不默认注入；
- **审计**：每次状态变化记录 actor/time/reason；自动/人工操作可区分。

## 18. 错误、超时与降级

错误对象：

```json
{
  "protocol": 2,
  "request_id": "req_...",
  "error": {
    "code": "VERSION_MISMATCH|SCHEMA_ERROR|UNAVAILABLE|TIMEOUT|BUDGET_EXCEEDED|FORBIDDEN|NOT_FOUND",
    "message": "...",
    "retryable": true,
    "details": {}
  }
}
```

- schema 错误、版本不匹配、非 2xx、超时、非法 JSON：插件 fail-open，不注入本步候选；
- 失败原因在 `debug`/`MEMX_DEBUG` 下可打印（含服务端错误码/受控 stderr），默认不打断对话；
- 服务端必须限制返回大小和单条字段长度，防止上下文爆炸；
- 错误不能伪装成“无候选”；`meta` 或错误对象要能区分；
- `truncated`、`budget_exceeded` 等状态必须显式返回。

## 19. 隐私、权限与限制

- 默认只允许本地传输；远程服务必须显式配置并认证（token/mTLS/受限 socket）；
- 不传递 API key、凭据、无关环境变量；
- 工具参数/错误文本可能含密钥；插件应按配置做脱敏/截断，服务端应拒绝或脱敏敏感字段；
- `observe`/`export`/`forget` 必须做相同的 scope/权限校验；
- 记忆正文进入模型上下文，服务必须能标记敏感/禁止注入的形状；
- 所有证据、日志、审核保留来源和 actor，便于审计；
- 默认 data retention、导出、删除策略必须在服务配置中明确；`forget` 不得被重建管线“复活”。

## 20. 迁移与兼容

- 协议版本变更必须升 `protocol`；插件运行时不再支持 v1 CLI/legacy 路径，旧字段不进入 v2 claim schema；
- v2 服务必须接受/拒绝协议版本并给出错误码；
- claim 字段新增采用向后兼容的附加字段；破坏性变更（字段含义、枚举、状态机）必须升版本；
- 迁移工具/文档要覆盖从 v1 候选到 claims（证据、来源、状态、时间）的映射。

## 21. 验收与测试

必须提供 fixtures 和测试覆盖：

- `active` 正常返回；
- `superseded` / `refuted` / `expired` / `uncertain` 默认不返回；
- 同 `fact_key` 同时只有一条 active；
- 跨 user/org/project/session/agent 不泄漏；
- `hard` 失败记忆不被会话去重压掉；`core` 不被普通预算裁掉；
- `time` 过期、`as_of` 回放、时区、`invalidated_at` 与 `valid_to` 区分；
- evidence 去重、`evidence_count` 不因转述增加；
- token 预算裁剪与 hard/core 优先级；
- render/tokenizer 版本一致时 token 数可复现；
- guard 匹配与 `tools/pre-execute` 拒绝；
- `observe` 幂等、重复证据不计数；
- `feedback` 不污染事实证据；
- `forget` soft/hard、`history`、`export` 权限校验；
- `review` 对 hard/core 的审批；
- 协议版本不匹配、非法 JSON、超时降级。

## 22. 后端算法与模型边界

### 22.1 原则

- 真值、状态、版本、去重、冲突、预算、权限、guard 匹配必须由确定性算法 + SQL 约束完成；LLM 不得直接改变 `status`、`version`、`supersedes`、`evidence_count` 或 `active`。
- 热路径 `retrieve` 不得调用通用 LLM。允许：SQL 过滤、FTS/BM25、预训练 embedding 相似度、可选的小型 reranker。LLM 只允许在离线/异步编译阶段。
- 语义检索需要预训练 embedding 模型；不要求自训练神经网络、微调或强化学习。没有 embedding 时必须有 FTS/结构化检索的降级路径。
- 写路径（`observe` → 编译）规则优先；LLM 辅助生成 `gist`/根因/`instead`/`verify` 时必须结构化输出、schema 校验、可审核；失败时退回规则/模板或保留原文。
- 同一 `fact_key` 的冲突用确定性规则判定；跨 `fact_key` 的语义矛盾只能作为候选/`uncertain` 提交人工或 review，不能自动改 active。
- guard 使用结构化匹配（`failure_match`、tool、`exit_code`、regex、参数片段），不在 `tools/pre-execute` 调用 LLM。
- `importance`/衰减/排序先用确定性公式（`evidence_count`、`verified_at`、`last_used_at`、`use_count`、feedback）；没有评测数据前不引入自训练模型或学习排序。

### 22.2 检索管线

服务端 `retrieve` 应按以下顺序执行（允许服务端省略不适用的步骤）：

1. SQL 精确过滤 `status=active`、scope/ACL、有效期、kind、strength、memory_class；
2. 结构化匹配当前上下文与 `failure_match`、错误文本、路径、符号、工具名；
3. FTS/BM25 关键词召回；
4. 可选的 embedding 语义召回；
5. 合并去重（id、fact_key）；
6. hard/core 优先，按 token 预算裁剪；
7. 返回 claims，并在 `match_reason`/`score` 中标注召回依据。

要求：

- 服务端必须记录所用 embedding 模型/版本和索引版本；模型/索引变化必须重建或重建标记；
- 不同 embedding 模型的分数不可直接比较；更换模型后旧索引不得继续作为同一向量空间使用；
- `health` 建议暴露 `embedding_model`、`index_version`、`retrieval_modes`（fts/vector）；
- 没有向量索引时必须明确只使用 FTS/结构化检索，不能把关键词结果伪装成语义召回；
- 检索结果排序不能依赖每轮 LLM 重排；如用 reranker，应是本地、可复现、可配置的小模型。

### 22.3 模型使用限制

- embedding：使用预训练模型推理；本地优先；不需要训练；
- LLM：只用于离线/异步编译（抽取、摘要、根因/替代建议、冲突提议）；提示和输出 schema 必须版本化；输出不合法或低置信时进入 review，不能直接成为 `active`/`hard`/`core`；
- 不把完整会话日志发给 LLM；只发送必要的证据摘要和来源；
- embedding 模型与 tokenizer 是两件事，字段和版本分别记录；
- LLM 不可用时，服务必须仍能用规则、FTS、结构化匹配和已有 claims 工作（fail-open）。

### 22.4 MVP 算法

- SQL + FTS/BM25 + 可选 embedding；
- 确定性去重/冲突/状态/预算/guard；
- 可选离线 LLM 编译器，输出进审核队列；
- 不自训练神经网络、不做每轮 LLM；
- 先测 Recall、旧版本误用率、同一失败签名复犯率、延迟和 token，再决定是否引入 reranker 或学习排序。

## 外部参考

见 `protocol/AUDIT-SOURCES.md`（本轮审计用到的 Mem0/LangMem/Graphiti/Letta/A-MEM/MemoryBank/Reflexion/MemOS 等来源）。
