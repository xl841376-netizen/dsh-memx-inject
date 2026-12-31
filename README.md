# dsh-memx-inject

DeepSeek Harness（DSH）插件：通过 [memx Protocol v2](./protocol/v2/README.md) 从本地记忆服务取 claims，按预算选择后以 `memory-candidates` 注入当前 step 的上下文。

> **免责声明**：本插件按 MIT「AS IS」发布，不保证可用性、正确性、兼容性或安全性。它会读取 Session 事件、调用你配置的记忆服务，并把返回内容注入模型上下文。上线前请自行审计。
>
> **只支持 Protocol v2**：v1 的 `cand_cli`/legacy 路径已移除；插件不再 spawn 候选子进程。
>
> **注入内容的显示方式**：插件把消息标为 `role: "user"` + `source.kind: "memory-candidates"`（非 `user`）。DSH 0.3.0-rc.3 会把它归为 `context` 节点，在 Web 聊天区显示为可折叠的 context 行；更早的 DSH 客户端可能隐藏。
>
> 本插件按 DSH 0.3.0-rc.3 的 `agent/pre-step`、`tools/pre-execute`、`tools/result` 和 `/memory` command 接口编写，`package.json` 声明 `engines.dsh: ">=0.3.0-rc.3"`。

## 设计要点

### 1. 注入位置为缓存让路

DeepSeek 的上下文硬盘缓存要求**从第 0 个 token 开始相同**才算命中。插件把记忆卡片插在“最新一条真人消息之前”：

```text
system → 历史 → [memory-candidates] → 用户本轮输入
         ↑ 前缀稳定
```

### 2. 后端决定候选，插件决定预算

`retrieve` 返回按服务端优先级排好的 claims。插件只做：

- `soft` 记忆按会话去重；`hard` 不参与去重；`core` 使用独立预算；
- 按 `budget.tokens` 选择卡片，不能挤掉 `core`；
- 选择结果来自服务端给每条 claim 的 token 数，不用字符数估算。

### 3. 卡片是给模型看的定位信息

默认 `render.format=jsonl-v1`，每条 claim 是固定字段投影的单行 JSON；插件负责固定字段投影、空值省略、标签清洗和 header token 预留。

## 安装

作为 bundle 安装，或把仓库挂到 profile 的 `node_modules`：

```bash
cd "$DSH_HOME/profiles/web"
ln -sfn /path/to/dsh-memx-inject node_modules/dsh-memx-inject
```

`package.json` 的 `dependencies` 加：

```json
"dsh-memx-inject": "link:/path/to/dsh-memx-inject"
```

以 bundle 方式启用后，会在 profile 中插入 `memx-inject` 行；服务地址需要在自己的 `cordis.patch.yml` 中覆盖：

```yaml
- id: memx-inject
  config:
    serviceUrl: http://127.0.0.1:39000/v2
    # 或者 serviceSocket: /run/dsh-memx.sock
```

本仓库的 `service/` 提供本地 SQLite 记忆服务；没有启动或配置 service 时，插件不会注入任何内容。

### 启动本地 SQLite 服务

```bash
node service/bin/memx-service \
  --db "$HOME/.dsh/memx/memory.sqlite" \
  --host 127.0.0.1 --port 39000
```

服务默认只监听本机；也可以用 `--socket /run/user/$UID/dsh-memx.sock`，然后在插件配置里改用 `serviceSocket`。可选启用：

- 原规则提取/LLM compiler：`MEMX_LLM_*`；网络服务和本地 OpenAI-compatible 服务共用一套接口（例如本地 Ollama 的 `/v1`）；
- embedding/vector 检索：`MEMX_EMBEDDING_*`；
- HTTP/Unix socket 的 bearer token：`MEMX_AUTH_TOKEN`，插件侧配置 `serviceToken`。

详细变量见 [service/README.md](./service/README.md)。

## 配置

```yaml
- id: memx-inject
  config:
    serviceUrl: http://127.0.0.1:39000/v2
    tokenizer: chars-mixed-v1
    maxTokens: 900
    coreBudgetTokens: 512
    k: 10
    queryEveryStep: true
    scope:
      org: personal
      user: root
      project: mod-framework
```

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关闭所有插件行为 |
| `serviceUrl` / `serviceSocket` / `servicePath` | 无 / 无 / `/v2` | v2 服务地址；HTTP(S) 或 Unix socket |
| `serviceToken` | 无 | 服务端启用 `MEMX_AUTH_TOKEN` 时发送 `Authorization: Bearer` |
| `timeoutMs` | `6000` | 服务调用超时；失败 fail-open |
| `tokenizer` | `MEMX_TOKENIZER` 或 `chars-mixed-v1` | 传给服务的 tokenizer 标识 |
| `maxTokens` | `900` | 注入卡片的 token 预算；先预留 header |
| `coreBudgetTokens` | `min(maxTokens, 512)` | core 记忆的独立预算 |
| `headerTokens` | 按 header/close 估算 | 外框 token 预留 |
| `k` / `maxPerClaim` | `10` / `120` | 候选上限 / 单条卡片 token 上限 |
| `queryEveryStep` | `true` | 每个 step 调用 retrieve；`false` 时只在 step 1 调用 |
| `render` | `{format: jsonl-v1, version: 1}` | 渲染契约 |
| `scope` | 从 `USER` 和 session cwd 推导 | 传给服务的隔离维度 |
| `maxResponseBytes` | `262144` | 服务响应最大字节数 |
| `maxExcludeIds` / `maxSeenPerSession` | `500` / `2000` | 去重请求 id 上限 / 会话内去重集合上限 |
| `historyEvents` | `400` | 构造上下文时读取的最近 Session 事件数 |
| `guard` | `true` | 在 `tools/pre-execute` 执行 retrieve 返回的 guard |
| `guardTtlMs` | `300000` | 没有 `expires_at` 的 guard 缓存时长 |
| `observe` | `true` | 上报工具失败和用户纠正；无 service 时自动跳过 |
| `observeBatchMs` / `observeBatchSize` | `1500` / `20` | observe 批量上报等待时间 / 条数阈值 |
| `usageLog` | `~/.dsh/memx/push.jsonl` | 推送与 guard 使用记录（JSONL）；传文件路径可自定义，传 `false` 关闭。也可用环境变量 `MEMX_USAGE_LOG` |

### 推送使用记录

- 插件侧默认把每次 `retrieve`（含 0 条选中）、检索异常和 guard 拦截追加到 `~/.dsh/memx/push.jsonl`（权限 `0600`）；
- 服务端每次 `retrieve` 返回的候选也会写入 SQLite 表 `retrieval_log`（记录候选 ID、core/hard/soft 数、guard 数、耗时和截断标记），不需要重启 DSH Web 即可开始统计；
- 查看汇总统计（可直接在宿主机运行）：

```bash
node service/bin/memx-usage-stats
# 可选：--since 2026-12-31T00:00:00Z --limit 10 --db <sqlite> --push-log <jsonl>
```
| `observeToolSuccess` | `false` | 是否也上报成功的工具调用 |
| `searchK` | `10` | `/memory search` 的候选数 |
| `asOf` / `cwd` | 无 / session cwd | 回放时间 / 工作目录覆盖（测试用） |
| `debug` | `false` | 输出诊断到 stderr；也支持 `MEMX_DEBUG=1` |

## 协议操作

插件端已接入：

- `retrieve`：每个 step 构造上下文（最近 user/assistant、tool call/result、错误、路径、符号、cwd、scope、origin 等），按预算选择和渲染后注入；
- `observe`：工具失败和用户纠正批量上报；默认不阻塞 step，失败只记 debug 日志；
- `guard`：缓存 retrieve 返回的 guard，在工具执行前执行 `deny`/`ask`；
- `/memory`：人工调用健康检查、检索、读取、历史、写入、遗忘、反馈、审核和导出。

`guard` 的参数匹配语义、缓存 TTL、以及 `exit_code`/`error_regex` 这类需要执行结果的 guard 的处理方式见 [Protocol v2 wire spec 第 7 节](./protocol/v2/README.md)。

## `/memory` 命令

仅当 profile 中存在 `commands` 服务时注册；命令不经过模型：

```text
/memory health
/memory search <query>
/memory read <claim_id>
/memory history [claim_id ...]
/memory remember <claim JSON>
/memory forget <claim_id ...> [--hard]
/memory restore <claim_id>
/memory feedback <claim_id> <used|ignored|misapplied|verified|refuted> [note]
/memory review <claim_id> <approve|reject|needs_changes> [note]
/memory export
```

`remember` 的 JSON 至少需要 `kind`、`title`；缺少 `scope` 时使用配置的 `scope`（或从 `USER`/session cwd 推导）。`forget` 默认 soft，只有 `--hard` 才 hard。

当前 `search`/`read`/`remember` 是人工命令，不是模型可调用的工具。

## 去重状态的恢复

同一会话已推过的 soft claim id 写进注入消息的 `source.ids`。之后每次 pre-step：

- 从 Session 最近历史里仍可见的 `memory-candidates` 消息恢复已推 id；
- `surface.replaceGeneration` 变化后，只保留仍然可见的 id，被替换掉的记忆之后可以重新推送；
- `hard`/`core` 不参与普通去重。

## 调试与测试

`debug: true`（或 `MEMX_DEBUG=1`）会把 retrieve/observe/guard 的失败和数量诊断写到 stderr；默认静默 fail-open。

```bash
npm test
```

## 隐私

- 注入内容会进入模型请求，不要返回密钥、令牌、个人信息；
- `observe` 会上报工具失败的错误文本和参数摘要，可能含敏感信息；服务端应做脱敏；
- `/memory` 命令直接调用服务，不经过模型；
- 服务默认应只监听本地地址，远程访问必须显式配置认证。

## 协议与开发文档

- [协议需求清单](./protocol/REQUIREMENTS.md)
- [Protocol v2 wire spec](./protocol/v2/README.md)
- [Protocol v2 JSON Schema](./protocol/v2/schema.json)
- [协议审计来源](./protocol/AUDIT-SOURCES.md)
- [SQLite 记忆服务实现](./service/README.md)

## License

MIT，见 [LICENSE](./LICENSE)。
