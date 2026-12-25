# 协议需求补充：外部来源

日期：2026-12-25

本轮对照的来源如下。链接内容是外部资料，仅作为设计参考，不构成协议约束；实际约束以 `protocol/REQUIREMENTS.md` 为准。

## Mem0

- [How Mem0 Works](https://docs.mem0.ai/core-concepts/how-it-works)：说明记忆层由应用负责决定把哪些检索结果放入 prompt，对应本协议的插件预算职责。
- [Add Memory](https://docs.mem0.ai/core-concepts/memory-operations/add)、[Search Memory](https://docs.mem0.ai/core-concepts/memory-operations/search)、[Update Memory](https://docs.mem0.ai/core-concepts/memory-operations/update)、[Delete Memory](https://docs.mem0.ai/core-concepts/memory-operations/delete)：支持新增、检索、更新、删除四类操作，说明本协议需要补齐管理操作。
- [记忆标注与组织](https://docs.mem0.com.cn/cookbooks/essentials/tagging-and-organizing-memories)：按用户/实体组织与自定义分类、标签，对应本协议的 scope/namespace、tags/categories。

## LangMem

- [核心概念](https://github.langchain.ac.cn/langmem/concepts/conceptual_guide/)：
  - 记忆类型：语义记忆（事实）、情景记忆（过去经历）、程序性记忆（系统指令）；
  - 记忆可组织成 namespaces（组织/用户/应用层级）；
  - 相关度应结合语义相似、重要性和最近/频繁使用的“强度”；
  - 记忆形成分热路径与后台形成。
  - 对应本协议补充的 `episodic`、namespace/scope、`importance`/`last_used_at`/`use_count`、后台形成与生命周期要求。

## Graphiti / Zep

- [Graphiti](https://www.getzep.com/platform/graphiti/)：
  - 每条边带四种时间：事实何时有效、何时失效、系统何时得知它、系统何时得知它已不再成立；
  - 支持 point-in-time 查询；
  - 旧事实保留为历史，从当前状态移除；
  - 检索为 vector、full-text、graph traversal 的混合。
  - 对应本协议补充的 `observed_at`/`created_at`/`valid_from`/`valid_to`/`invalidated_at`、`supersedes`/`superseded_by`、`relations` 与 `as_of` 回放。

## Letta

- [Memory blocks (core memory)](https://docs.letta.com/v1-sdk/memory/memory-blocks/)
- [Archival memory](https://docs.letta.com/v1-sdk/memory/archival-memory)
- [Shared memory](https://docs.letta.com/v1-sdk/memory/shared-memory)
- 对应本协议补充的 `memory_class=core`、固定 core 预算、共享记忆/权限，以及可选的模型主动记忆工具。

## A-MEM

- [A-MEM: Agentic Memory for LLM Agents](https://arxiv.org/abs/2502.12110)
- 记忆以带上下文描述、关键词、标签的结构化 note 存储，并动态建立链接、更新已有记忆属性（memory evolution）。
- 对应本协议补充的 `tags`、`relations`、来源与元数据演化要求。

## MemoryBank

- [MemoryBank: Enhancing Large Language Models with Long-Term Memory](https://arxiv.org/abs/2305.10250)
- 以艾宾浩斯遗忘曲线为启发，根据时间和记忆相对重要性进行遗忘与强化。
- 对应本协议补充的 `importance`、使用频率/时间、衰减与再验证生命周期。

## Reflexion

- [Reflexion: Language Agents with Verbal Reinforcement Learning](https://arxiv.org/abs/2303.11366)
- 代理在收到任务反馈后形成言语反思，保存在情景记忆缓冲区，用于后续尝试。
- 对应本协议的 `negative_result`/`episodic` 与 feedback 机制。

## MemOS

- [MemOS: A Memory OS for AI System](https://arxiv.org/abs/2507.03724)
- 以 MemCube 作为基本单元，携带内容、provenance、versioning，并支持组合、迁移、融合；记忆有生命周期与调度。
- 对应本协议补充的 provenance、版本、生命周期与合并/归档要求。

## 记忆研究综述

- [Memory in the Age of AI Agents](https://arxiv.org/abs/2512.13564)
- 从 forms（token/parametric/latent）、functions（factual/experiential/working）、dynamics（形成/演化/检索）三个视角分类，并将 memory automation、多代理、多模态、trustworthiness 列为前沿。
- 对应本协议补充的 `episodic`/working/core 区分、生命周期、多代理共享、权限与可信度要求。
