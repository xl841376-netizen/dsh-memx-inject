# dsh-memx-service

`dsh-memx-inject` 的本地 SQLite 记忆服务，实现 [Protocol v2](../protocol/v2/README.md) 的服务端操作。

## 启动

```bash
node service/bin/memx-service \
  --db "$HOME/.dsh/memx/memory.sqlite" \
  --host 127.0.0.1 --port 39000
```

Unix socket：

```bash
node service/bin/memx-service \
  --db "$HOME/.dsh/memx/memory.sqlite" \
  --socket "$XDG_RUNTIME_DIR/dsh-memx.sock"
```

然后在 DSH profile 的 `cordis.patch.yml` 配置：

```yaml
- id: memx-inject
  config:
    serviceUrl: http://127.0.0.1:39000/v2
```

## 当前实现

- SQLite（WAL、`foreign_keys`、`busy_timeout`）；
- claims/evidence/observe/feedback/audit/tombstone 表；
- FTS5（trigram）全文检索和 scope 子集过滤；
- `retrieve`：以最新用户输入为主做 FTS + 中文二字滑窗关键词 + 向量语义混合检索，按相关度分数排序；`core/hard` 是否强推由动态强推裁判决定（未启用裁判时才固定带上 `core/hard`）；同时生成 guards；
- `observe`：按 `event_id` 幂等保存；
- `remember`：事务内版本化；用户写入的 active 自动替代旧 active，agent/LLM 写入进入待审核状态；
- `forget`：soft tombstone / hard delete，保留 `forgotten_claims` 记录；`restore` 可恢复 soft forgotten claim；
- `feedback`、`health`、`search`、`read`、`history`、`export`、`review`、`guard`；
- 可选后台 LLM compiler（`observe` → 候选 claims，待 review）；
- 可选 embedding/vector 索引与混合检索；
- 可选 HTTP bearer token；非 loopback 地址默认必须配置 token；
- schema v2，新增 `claim_vectors`；旧 v1 数据库在启动时按增量表迁移。

多用户当前是 `MEMX_AUTH_TOKENS` 的 token→user 映射加 `scope.user` 校验；细粒度权限策略尚未实现。本地 embedding/LLM 只对接 OpenAI-compatible 端点，不负责托管模型进程。

## 检索、语义向量与强推技术摘要（2026-12-31）

### 检索相关性（`service/src/service.js`）

- 关键词查询文本 `retrieveQueryText`：以最新用户输入为主，加上一条用户消息片段（前 400 字）和最近 4 个工具参数中的文件名，不拼接助手上一轮长回复或工具输出正文，避免旧话题自我循环；
- 中文按去停用字后的二字滑窗分词，英文按 ≥3 字符词及分隔符拆分，并过滤 `bash`/`root`/`service` 等通用停用词；`fact_key` 不计入标题命中；
- `retrieve` 的 `strict` 门槛：需结构化参数/错误特征匹配、或向量相似度过线、或标题命中 ≥2 词、正文命中 ≥2 词、标题+正文各 ≥1 词；`search` 用 `strict: false` 保持宽松；
- soft 记忆之间按相关分排序，不再按 `negative_result` 等类型优先级压过相关事实。

### 本地向量语义服务

- 独立 systemd 服务 `memx-embed.service`：`http://127.0.0.1:39001/v1/embeddings`（OpenAI 兼容）；
- 脚本 `/opt/memx-embed/server.py`，Python 环境 `/opt/memx-embed-venv-clean`（干净 venv，官方 `onnxruntime` + `numpy`，不要用 `--system-site-packages` 或 PyPI 上的非官方 `tokenizers 1.0.1`）；
- 模型 `paraphrase-multilingual-MiniLM-L12-v2`（int8 ONNX，384 维）：文件位于 `/var/lib/memx-embed/{model.onnx,tokenizer.json}`；分词直接读 `tokenizer.json` 的 Unigram 词表做 Viterbi 分词（`<s>`=0、`</s>`=2、`<unk>`=3，Metaspace 前缀 `▁`），输出做 mask mean pooling 后 L2 归一化；
- 接入方式：`/etc/systemd/system/memx-service.service.d/embedding.conf` 设置 `MEMX_EMBEDDING_BASE_URL=http://127.0.0.1:39001/v1`、`MEMX_EMBEDDING_MODEL=paraphrase-multilingual-MiniLM-L12-v2`；
- 向量编码文本 `embeddingText` 只用自然语言字段（`title` 重复一次加权，加 `gist/applies_when/must/must_not/instead/because/symptom`），不编码 JSON 键名与 scope 元数据；查询向量 `vectorQueryText` 只用最新用户输入；
- 向量相关门槛：`maxVector` 需达到 `MEMX_EMBEDDING_MIN_SCORE`（默认 `0.34`），入选项需 ≥ `max(embeddingFloor=0.36, maxVector - relativeGap=0.12)`；向量索引存于 `claim_vectors` 表。

### 动态强推（`service/src/strong-push.js`）

- 启用时（`MEMX_STRONG_PUSH_ENABLED != 0`）替代 `core/hard` 每步无条件注入；
- `StrongPushManager` 按会话累计 `retrieve` 次数作为 step 计数：首次判断一次，之后每 `MEMX_STRONG_PUSH_STEP_INTERVAL`（默认 `8`）且距离上次判断超过 `MEMX_STRONG_PUSH_MIN_INTERVAL_MS`（默认 `20000`）触发一次；
- 裁判模型默认 `http://127.0.0.1:3425/v1` 的 `group/auto-pool`（Magpie 网关，本机免密），`maxTokens=2000`（预留 reasoning tokens），只从 `kind=constraint` 候选（最多 60 条）中选出最多 `MEMX_STRONG_PUSH_MAX_ITEMS`（默认 `3`）个 ID，也可返回空数组；
- 异步判断不阻塞 `retrieve`，结果存入 `state.pending` 在下一次 `retrieve` 一次性消费，不每步重复。

### 使用记录

- 服务端表 `retrieval_log`：记录每次 `retrieve` 返回的候选 ID、core/hard/soft 数、guard 数、耗时与截断标记；
- 插件侧 `usageLog`（默认 `~/.dsh/memx/push.jsonl`，插件代码需重启 `dsh-web` 后才加载）：记录实际注入项、空结果、检索异常和 guard 拦截；
- 统计命令：`service/bin/memx-usage-stats [--since <iso>] [--limit <n>]`。

### 生效路径

- 修改 `service/` 代码或配置后只需 `systemctl restart memx-service.service`，不影响 DSH Web 当前会话；
- 修改插件侧 `src/v2/` 代码需重启 `dsh-web.service` 才生效（会中断当前 Web 会话，须先确认）。

## 归档会话提取

`memx-extract-sessions` 从 DSH 的 `session.v4.jsonl.zstd` 归档中提取长期记忆并写入 memx 数据库。它只读取真实用户消息、历史压缩摘要和助手最终文本，不读取工具调用细节；默认跳过当前会话（`DSH_SESSION_ID`）以及没有真实用户消息的会话。

```bash
MEMX_LLM_BASE_URL=http://127.0.0.1:2048/v1 \
MEMX_LLM_MODEL=gemini-4-hydrogen \
MEMX_LLM_API_KEY=... \
node service/bin/memx-extract-sessions \
  --db "$HOME/.dsh/memx/memory.sqlite" \
  --sessions-dir "$DSH_HOME/sessions" \
  --out "$HOME/.dsh/memx/extraction"
```

模型由 `MEMX_LLM_*` 指定（与 LLM compiler 使用同一套 OpenAI-compatible 配置）。提取出的 claims 使用 `scope={user:...}`、`requested_by=agent` 写入，并自动执行 `review approve`；原始模型输出可选保存到 `--out` 目录。命令会输出会话数、片段数、模型调用数、claim 数、耗时和吞吐量。

当前边界：输入只来自会话文本，不读取工作区文件内容（文件仅以对话中的路径字符串出现），也不结合 git diff 做价值判断；落库即自动 approve。若用于动态识别文件/会话是否值得记忆，需另加文件变更输入、证据引用校验和候选审核门槛。

自动模式按最后一次消息时间筛选“冷会话”，默认要求至少 7 天没有新消息：

```bash
node service/bin/memx-extract-sessions --auto --idle-days 7
```

自动模式不往 DSH 会话里写任何标记；它只把已处理会话记录在 `$DSH_HOME/memx/session-auto-state.json` 中，下次扫描时跳过。它跳过子代理会话、没有真实用户消息的会话和当前活跃会话；有有效内容就调用模型提取，没有就跳过。可以用 cron 或 systemd timer 周期执行。

## 可选模型配置

模型接口是 OpenAI-compatible 的 `/chat/completions` 和 `/embeddings`。远端网络服务和本地模型使用同一组变量，只改 `BASE_URL`/`MODEL`；本地模型可以指向 Ollama、llama.cpp 或 LM Studio 的 `/v1`。

完整变量模板见 [config.example.env](./config.example.env)。

### 网络 LLM compiler

```bash
export MEMX_LLM_MODE=llm
export MEMX_LLM_BASE_URL=https://api.deepseek.com/v1
export MEMX_LLM_MODEL=deepseek-chat
export MEMX_LLM_API_KEY=...
```

### 本地 LLM compiler

```bash
export MEMX_LLM_MODE=llm
export MEMX_LLM_BASE_URL=http://127.0.0.1:11434/v1
export MEMX_LLM_MODEL=qwen2.5:7b
# 本地服务通常不需要 MEMX_LLM_API_KEY
```

`MEMX_LLM_MODE` 默认是 `off`；只要显式设为 `llm` 才启用后台 compiler。compiler 读取未处理的 `observe_events`，生成的 claim 固定为 `retrieval`/`soft`/`unreviewed`，需通过 `/memory review <claim_id> approve` 审核后才能进入正常检索。

compiler 从每个 observe 事件的 `payload.scope` 取归属 scope；当前插件会把检索上下文的 scope 一并写入 observe 事件。没有 scope 的旧事件会被标记为处理失败，不会生成 claim。

### Embedding

```bash
export MEMX_EMBEDDING_ENABLED=1
export MEMX_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
export MEMX_EMBEDDING_MODEL=nomic-embed-text
```

也可以把 `MEMX_EMBEDDING_BASE_URL` 指向远端 embedding 服务。未配置 provider 或设为 `MEMX_EMBEDDING_ENABLED=0` 时只使用 FTS/结构化检索。当前 embedding 结果需要提前建索引；`health.index_version` 和 `embedding_model` 会反映启用状态。

可调变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MEMX_LLM_MODE` | `off`（配置了 `MEMX_LLM_BASE_URL`+`MODEL` 且未显式设置时为 `llm`） | `off` / `llm` |
| `MEMX_LLM_BASE_URL` / `MEMX_LLM_MODEL` / `MEMX_LLM_API_KEY` | 无 | LLM 编译器端点 |
| `MEMX_LLM_TIMEOUT_MS` | `60000` | LLM 请求超时 |
| `MEMX_COMPILER_INTERVAL_MS` / `MEMX_COMPILER_BATCH` | `5000` / `5` | compiler 轮询间隔 / 每批事件数 |
| `MEMX_EMBEDDING_ENABLED` | provider 存在即启用，显式 `0` 可关闭 | embedding 开关 |
| `MEMX_EMBEDDING_BASE_URL` / `MEMX_EMBEDDING_MODEL` / `MEMX_EMBEDDING_API_KEY` | 无 | embedding 端点 |
| `MEMX_EMBEDDING_TIMEOUT_MS` | `60000` | embedding 请求超时 |
| `MEMX_EMBEDDING_INTERVAL_MS` / `MEMX_EMBEDDING_BATCH` | `10000` / `16` | 索引轮询间隔 / 每批 claim 数 |
| `MEMX_EMBEDDING_WEIGHT` | `0.75` | 向量分数在检索排序中的权重 |
| `MEMX_AUTH_TOKEN` | 无 | 配置后所有 HTTP 请求要求 `Authorization: Bearer` 或 `X-Memx-Token` |
| `MEMX_AUTH_TOKENS` | 无 | JSON 对象，token → user；用于多 token 场景，并校验请求 scope.user |
| `MEMX_ALLOW_INSECURE_REMOTE` | 无 | 非 loopback host 且无 token 时，显式允许不安全远程监听 |

## 验证

服务启动后用 `/memory health` 检查版本和 tokenizer。当前只实现 `chars-mixed-v1` 的确定性估算；插件默认也使用该标识。实际卡片 token 由服务端按与插件相同的卡片投影计算。

服务代码没有依赖任何第三方 npm 包；需要 Node >= 22.5（使用内置 `node:sqlite`）。
