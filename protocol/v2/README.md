# dsh-memx protocol v2

状态：草案（wire protocol）。需求与策略见 [../REQUIREMENTS.md](../REQUIREMENTS.md)，外部来源见 [../AUDIT-SOURCES.md](../AUDIT-SOURCES.md)。

JSON Schema 位于 [./schema.json](./schema.json)。本文件描述线上报文、操作语义和兼容规则；字段策略以 REQUIREMENTS 为准。算法边界（确定性算法、embedding、离线 LLM）见 REQUIREMENTS 第 22 节；本协议不强制具体算法。

安全边界、不可信数据规则、强关联限制和声明页面约定见 [DECLARATION.md](./DECLARATION.md) 与机器可读的 [declaration.json](./declaration.json)。

## 1. 约定

- 传输：本地 Unix socket / HTTP / 长期 stdio 上的 UTF-8 JSON；一次请求一个响应，不做批量流水线；
- 本文的 MUST/SHOULD/MAY 按通常协议含义理解；
- 时间：RFC3339、带时区；服务端内部使用 UTC；
- 枚举值固定为小写 snake_case；
- 未知字段：接收方 MUST 忽略未知的附加字段；改变已知字段语义、枚举语义或删除字段 MUST 升 `protocol`；
- 所有请求带 `protocol`、`op`、`request_id`；所有成功响应回显 `protocol`、`op`、`request_id`；
- 错误响应使用 `$defs/ErrorResponse`，可以不含该操作的业务字段；`op` 在已知时 SHOULD 回显；
- 请求/响应大小、字段长度、`k`、claim 数必须受 `health.limits` 约束；截断 MUST 通过 `meta.truncated` 或错误显式说明。

## 2. 操作一览

| op | 请求/响应 schema | 方向 | 备注 |
|---|---|---|---|
| `retrieve` | `RetrieveRequest` / `RetrieveResponse` | 插件 → 服务，同步 | 每 step 取 claim 与 guard |
| `observe` | `ObserveRequest` / `ObserveResponse` | 插件 → 服务，异步 | 原始证据、失败、成功、纠正 |
| `guard` | `GuardRequest` / `GuardResponse` | 插件 → 服务 | 对具体工具调用求值 |
| `feedback` | `FeedbackRequest` / `FeedbackResponse` | 插件 → 服务 | 使用/误用/验证结果 |
| `health` | `HealthRequest` / `HealthResponse` | 插件 → 服务 | 版本、能力、限制 |
| `forget` | `ForgetRequest` / `ForgetResponse` | 插件/管理端 → 服务 | 软遗忘/硬删除 |
| `restore` | `RestoreRequest` / `RestoreResponse` | 管理端 → 服务 | 恢复被软遗忘的 claim |
| `history` | `HistoryRequest` / `HistoryResponse` | 管理端 → 服务 | 版本与审计 |
| `export` | `ExportRequest` / `ExportResponse` | 管理端 → 服务 | 导出 claims/evidence |
| `review` | `ReviewRequest` / `ReviewResponse` | 管理端 → 服务 | 批准/拒绝/要求修改 |
| `search` | `SearchRequest` / `SearchResponse` | 插件 → 服务 | 按需检索（可选） |
| `read` | `ReadRequest` / `ReadResponse` | 插件 → 服务 | 按 id 读取（可选） |
| `remember` | `RememberRequest` / `RememberResponse` | 插件 → 服务 | 提交新 claim/证据（可选） |

`retrieve`、`observe`、`forget`、guard 匹配、`health` 是 v2 的最小实现集合。`search`/`read`/`remember` 是模型主动记忆工具的可选扩展。

## 3. 请求上下文

`RetrieveRequest.context` MUST 包含：

- `session_id`、`turn`、`step`、`scope`、`recent`；
- `scope` 至少带一个隔离维度（`org`/`user`/`project`/`session`/`agent`），服务不得跨隔离维度匹配；
- `recent` 放最近的 user/assistant 文本、`tools`（含 `call_id`、`name`、`is_error`、错误/结果摘要）、`paths`、`symbols`、`errors`；
- `origin`、`parent_session_id` 用于 subagent/side/rewind 的共享边界；
- 可选 `as_of` 用于回放；在线请求不传时服务端用自己的当前时间。

`tools` 的 `is_error` 对应 DSH `ToolResultMessage.isError`；旧的 `ok` 字段不是 v2 字段。

## 4. claim 与证据

`Claim` 的 schema 见 `$defs/Claim`。关键语义：

- `fact_key` + `scope` 是归并键；同一组合同时最多一条 `status=active`；
- `version` 单调递增；更新产生新版本并通过 `supersedes` 指向旧版本；旧版本 `superseded`，默认不返回；
- `kind`：`fact`、`constraint`、`procedure`、`negative_result`、`episodic`；
- `memory_class`：`retrieval`（正常检索）或 `core`（常驻核心记忆，单独 token 预算）；
- `strength=hard` 的条目不得被普通会话去重压掉；
- `evidence` 是独立证据引用；`evidence_count` 是推导值，转述/重复不增加；
- `source` 至少带文档或会话定位之一（文档类必须有 `doc_id`/`path`/`hash`；行号可带）；
- `status`：`active`、`uncertain`、`refuted`、`superseded`；
- `review_status`：`unreviewed`、`approved`、`rejected`；hard/core 和跨范围共享应经过审核；
- `authority`：`user`、`verified`、`imported`、`inferred`；冲突优先顺序见 REQUIREMENTS；
- `valid_from`/`valid_to` 是语义有效期；`invalidated_at` 是服务得知其失效的时间；`created_at` 是服务得知/写入时间；
- `relations` 表达 `supports`、`contradicts`、`derived_from`、`related_to`。

`negative_result` 另需 `applies_when`、`symptom`、`must_not`、`instead`、`verify`；`strength=hard` 时还需 `failure_match`。

`episodic` 需 `situation`、`action`、`result`、`lesson`。

`memory_class=core` 需 `memory_limit_tokens`、审核/用户确认；旧版本被替换后不再进入 core。

## 5. 响应与排序

`RetrieveResponse.claims` MUST 按服务端优先级排序（hard/失败/约束在前，soft 在后）。插件 MUST 保持顺序，只能在 token 预算内从后半部分裁剪；`core` 使用独立预算，不得被普通检索预算挤掉。

`guards` 可以随 `retrieve` 返回并缓存；也可以用 `guard` 操作对具体工具调用即时求值。至少实现一种。

`meta` 可含 `elapsed_ms`、`query_tokens`、`budget_used`、`truncated`。服务端应在 `health` 中声明 `capabilities`、`tokenizer`、`limits`。

## 6. token 与渲染契约

- 请求 MUST 带 `render.format`/`render.version` 与 `tokenizer`；
- 默认 `render.format=jsonl-v1`：每条 claim 渲染为 `$defs/ModelCard` 投影，键顺序固定为：
  `id, kind, memory_class, strength, title, gist, applies_when, must, must_not, instead, because, symptom, failure_match, verify, scope, status, confidence, evidence_count, observed_at, valid_to, verified_at, source`；
- 渲染时省略值为 `undefined`/`null`/空字符串/空数组/空对象的字段；字符串中的 `<memory-candidates>`/`</memory-candidates>` 必须替换为 `[memory-candidates]`；
- 每条卡片是单行 JSON（无缩进）；插件在卡片前后加固定 header/close，header 的 token 由插件从总预算中预留；
- 服务端按该投影返回每条 claim 的 `tokens`；插件不得用字符数估算替代；
- 改变字段集、顺序或省略规则 MUST 改变 `render.version`；
- 响应/health 的 `tokenizer` 必须与实际计算一致；
- 若 tokenizer 改变但协议版本不变，服务端 MUST 在 `/health` 中暴露新的 tokenizer 标识，插件应重新请求/缓存。

## 7. guard

`Guard` 的 `match` MUST 是可本地匹配的结构化条件（如 `tool`、`arguments_contains`、`arguments_regex`、`exit_code`、`error_regex`）。参数匹配语义 MUST 在实现中固定（原始字符串或 canonical JSON），正则语法固定。

插件在 `tools/pre-execute` 执行 `allow`/`ask`/`deny`；在 `tools/post-execute` 检测失败并把结果交给 `observe`。guard 命中必须能追溯到 `claim_id`/`source`。

当前 DSH 插件实现采用以下固定语义：

- `match.tool` 与工具名精确匹配；
- 参数按 canonical JSON（`JSON.stringify` 解析后的参数对象）匹配；
- `arguments_contains` 为子串匹配，`arguments_regex` 为 JavaScript `RegExp`（无 flags）；
- `exit_code` / `error_regex` 需要工具执行结果，不在 `tools/pre-execute` 中使用；这类 guard 当前插件会跳过；
- `decision=allow` 不拦截，`ask` / `deny` 分别映射为 DSH 的 `ask` / `deny`；`reason`、`instead`、`verify` 会合并到拒绝原因里；
- `expires_at` 到期后失效；没有 `expires_at` 时使用插件 `guardTtlMs`。

## 8. 管理操作

- `forget`：`mode=soft` 标记 tombstone/archived，立即从检索/core 排除；`mode=hard` 删除内容/证据/索引并保留审计；被 forget 的内容不得被重建管线复活；
- `history`：返回版本、状态迁移、证据引用、actor、时间；
- `export`：必须带 `protocol`/schema 版本和权限校验；
- `review`：`approve`/`reject`/`needs_changes`，返回 reviewer 和时间；
- `observe` 幂等：同一 `event_id` 不重复计证据；`feedback` 只影响质量/排序/衰减，不能直接作为事实证据。

## 9. 状态迁移

允许的状态变化（由服务端执行并记录审计）：

- `uncertain → active/refuted/superseded`
- `active → superseded/refuted/uncertain/forgotten(soft)`
- `refuted → active` 只允许新版本/新证据，不能原地改
- 任何 `active` 被新版本替代时写 `superseded_by`/`invalidated_at`
- `forget` 可作用于 active/superseded/refuted；soft tombstone 不再进入任何默认响应
- `core` 的变更必须经过审核或用户确认

## 10. 示例

- [fixtures/retrieve-request.json](./fixtures/retrieve-request.json)
- [fixtures/retrieve-response.json](./fixtures/retrieve-response.json)
- [fixtures/claim-negative-result.json](./fixtures/claim-negative-result.json)
- [fixtures/claim-core.json](./fixtures/claim-core.json)
- [fixtures/guard-request.json](./fixtures/guard-request.json)
- [fixtures/observe-request.json](./fixtures/observe-request.json)
- [fixtures/feedback-request.json](./fixtures/feedback-request.json)
- [fixtures/health-response.json](./fixtures/health-response.json)
- [fixtures/forget-request.json](./fixtures/forget-request.json)
- [fixtures/error-response.json](./fixtures/error-response.json)

## 11. 版本与兼容

- `protocol` 是主版本；新增可选字段可保持同版本，破坏性变更必须升版本；
- 服务端 MUST 对版本不匹配返回 `Error.code=VERSION_MISMATCH`；
- 插件收到错误/超时/非法 JSON 时 MUST fail-open，不注入本步候选；
- v1 的 `id/t/v/s/o/e/snip/pinned` 不进入 v2 claim 字段；插件运行时已不再提供 legacy 适配层；
- 迁移工具必须能从 v1 候选映射出 evidence/source/status/time，而不是只复制文本。
