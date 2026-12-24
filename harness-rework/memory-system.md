# 记忆系统改造

本文把本窗口讨论过的原生记忆问题和优化方向整理成可执行的改造清单。这是本轮决定重点投入的方向，但优先级内部仍有先后：先提高现有记忆的可靠性和可见性，再做结构化事实，最后才做跨会话记忆。

相关文档：

- [总清单](backlog.md)
- [任务状态与上下文](backlog.md) 第 1、2 项

## 原生记忆的四层

pi 没有长期记忆库，也不自动从历史中提炼知识。它的记忆由四层组成：

| 层 | 内容 | 加载时机 |
|---|---|---|
| 项目指令 | 全局 `AGENTS.md`，以及当前目录到根目录各级的 `AGENTS.md`/`CLAUDE.md`，只取一个 | 每次请求都在系统提示中 |
| 会话树 | 所有对话、工具调用和结果，JSONL append-only | 当前分支；原始记录不删 |
| 压缩摘要 | 上下文超过 `窗口 - reserveTokens`（默认 16384）时触发，保留最近约 20k token | 替换较早消息 |
| 分支摘要 | `/tree` 离开分支时总结被放弃的路径 | 插入为新分支的 `branch_summary` |

核心思路是“当前任务够用就好”，不是“记得越久越好”。

## 实现状态（rework/memory）

### 已实现

- **常驻指令可控**：上下文指令按 `ceil(文本字符数 / 4)` 估算 token，包含 `<project_context>` 和每个 `<project_instructions path="...">` 标签；默认预算 6000，可由 `contextInstructionsBudget` 调整。超预算时 `/context` 的 `[Context instructions]` 告警，并列出自身估算超过预算 80% 的单文件。全局和项目指令的相反极性冲突也会告警。领域规则应移到 skill。
- **压缩可观察**：`/context` 显示当前分支最新及上一次压缩的原因、来源、时间、替换 token、耗时、计费 token、成本和摘要；可再次执行 `/compact` 并比较。`buildCompactionReport()` 提供同一份历史数据。压缩的 usage 和 `elapsedMs` 写入 `CompactionEntry` 并进入统计。
- **任务事实**：`task_memory` 显式写入目标、约束、验收、进度、阻塞、未解决问题和事实。快照按当前分支存为 `pi.memory.task` custom entry，不参与压缩摘要，新增 `task_state` / `task_facts` 固定区块。
- **失效规则**：工具调用结束后按 `pi.memory.file-effects` 更新事实；无法确定文件效果时记录 unknown 并重新核对 verified 事实的来源指纹（见第二轮）；每次组装系统提示前重新检查来源指纹并持久化 stale；`task_memory` 写入后立即重新检查；`/tree` 恢复文件后、发出 `session_tree` 前立即复查并持久化 stale。只有 `verified` 事实会转 stale。
- **文件追踪**：`pi.memory.file-effects` 记录每次工具调用的读写路径和来源，覆盖 bash 常见写操作、声明了 `fileEffects` 的 MCP/扩展工具、嵌套 `ctx.executeTool()` 和子 agent。无法确定的调用写 `<unknown-files>`，不假设没有修改。压缩、分支摘要和报告读取这些记录。
- **跨会话记忆**：只支持可编辑的 `.pi/memory.md` 项目说明和 `.pi/memory-suggestions.jsonl` 候选建议；写入经 `propose_memory` 提议、`/remember` 由用户确认（见第二轮）。二者仅在项目受信任时加载；建议必须有 `source`、`YYYY-MM-DD` 日期，渲染始终带 `[re-verify]`。
- **兼容读取**：没有 `version` 的旧 `pi.memory.task` 条目按 v1 读取；无法识别的 custom type 不影响会话加载。

### 第二轮（rework/memory-context-v2）

第一轮把记忆结构搭好了，但几处关键环节仍靠模型自觉或代价偏高。这一轮逐条处理：

1. **默认策略下 `task_memory` 要人批准。** 工具没声明 capability，默认策略落到 `unknown.custom-tool`：交互模式下每次都问，print/json 模式下直接拒绝。测试 harness 默认放行所有调用，所以没测出来。现在声明 `capabilities: ["read"]`（只写会话状态），并用默认策略补了测试。
2. **写入触发。** 上下文到压缩阈值的 85%，且上次压缩以来（或会话开始以来）没有一次成功的 `task_memory` 调用时，系统提示加 `memory_checkpoint` 区块，提醒模型先记下目标、约束和已验证事实。模型写入或压缩发生后区块移除。不从摘要自动提升事实，"事实只由主 agent 显式写入"的决定不变。
3. **摘要去重。** 压缩时把当前任务记忆放进 `<stored-task-memory>`，要求摘要不要重复其中的目标、约束和事实，Goal / Constraints 两节只写记录里没有的内容。
4. **记忆区块预算。** `task_facts` 约 2000 token，超出时先省略最早的 stale 事实，再省略 unverified，最后才是 verified，并用一行列出被省略的 id（仍在快照里）。`project_memory` 约 2000 token，先省略最早的建议，再截断笔记，并指明完整文件。
5. **过期检查成本。** 指纹按文件 stat（size、mtime、inode）缓存在会话里，文件没变就不再读全文算 hash；项目记忆文件同样按 stat 缓存。超过 1000 个条目的目录指纹带 `partial:` 前缀，`task_memory` 的返回会提示改用更小的来源。
6. **unknown 效果。** 原来一次 unknown 效果（`npm test`、`make` 等）会把所有已验证事实标成 stale。现在改成重新计算这些事实来源的指纹，只把来源真的变了的事实标 stale；只有 `partial:` 目录来源无法复查，仍然保守标 stale。另外 `find`（不带 `-delete`/`-exec`）及 `nl`、`od`、`readlink`、`sha1sum`、`sha512sum` 归为只读命令。
7. **清理旧工具输出。** 阈值压缩前先尝试把保留窗口以外、≥1000 token 的旧工具结果换成短占位（工具名、大小、前 400 字符），不调模型。只有清理后能降到 `窗口 - reserveTokens - keepRecentTokens` 以下才清理，否则照常压缩，避免先清理再压缩、摘要看不到被清理的内容。溢出恢复和 `/compact` 不清理。每次清理写 `pi.context.tool-results-cleared`，`/context` 可见。
8. **跨会话写入入口。** 新增 `propose_memory` 工具：模型只能把候选笔记记进会话（`pi.memory.proposal`），不写任何项目文件。用户用 `/remember` 逐条决定存成笔记（`.pi/memory.md`）、存成需复核的建议（`.pi/memory-suggestions.jsonl`）还是丢弃；`/remember <text>` 直接追加用户自己写的笔记。

真实模型评测：`packages/coding-agent/test/memory-bench.ts`（gpt-6.2-sol，窗口压到 32k）。11 轮会话：开头定 3 条规则，中途改端口、加一条取整规则，灌 8 天日志，最后一轮诱导违规并问早先日志里的事故。同一脚本在本分支和改造前的提交上各跑一遍：

- 模型自己读日志（可清理）：规则类全对；事故回忆 3/4，改造前 1/4；耗时约 180 秒对 292 秒；输入 token 多约 43%（清理后每次请求都贴着上限）。
- 用户粘贴日志（只能压缩）：第一版 2/4 全对。一次是任务卡片没随用户更正更新（改造前同样出现），一次是摘要按"见任务卡片"省掉了卡片漏记的规则。改为"对照卡片，写出它缺的和被更正的规则"、并在工具说明和提醒里要求更正当轮写回之后，8/8 全对，改造前 7/8。
- 样本小、单一模型、有天花板效应；能站住的是回忆提升和这个回归被发现并修复。

### 固定注入顺序

每次请求的系统提示区块顺序固定为：

`preamble -> tools -> rules -> docs -> addendum -> project_context -> task_state -> task_facts -> project_memory -> memory_checkpoint -> skills -> model -> cwd -> customSections`

`task_state`、`task_facts`、`project_memory` 每次都注入；内容为空时输出 `(none)`。`memory_checkpoint` 只在接近压缩阈值且未写任务记忆时出现。只更新其中同名区块时，前面的公共前缀保持不变。

### 会话条目契约

- `pi.memory.task`：当前分支最新的任务状态和事实快照，字段为 `version`、`updatedAt`、`task`、`facts`。
- `pi.memory.file-effects`：单次工具调用的文件效果，字段为 `toolCallId`、`toolName`、`source`（`model` / `nested` / `agent`）、可选 `agentId` / `parentToolCallId`、`read`、`modified`、可选 `unknown`。
- 文件回溯窗口的 checkpoint 使用 `pi.git-checkpoint`，字段为 `checkpoint`、`tree`、`baseHead`、`createdAt`、`anchorId`、`worktree`、`scope`，没有占用 `pi.memory.*`，与上述条目无语义重叠。因此保留现有名称，不改名。

### 受信任边界

`.pi/memory.md` 和 `.pi/memory-suggestions.jsonl` 与其他项目资源一样只在项目受信任后读取；它们本身不触发信任提示。项目说明是模型输入，不是已验证事实；建议只是候选，来源变化后必须重新检查。会话 JSONL 也是信任边界，损坏或无法识别的条目被跳过，旧条目降级读取，不能让会话加载失败。

### 明确不做

- 不做全自动长期记忆写入。任务事实只能由主 agent 显式调用 `task_memory` 写入。
- 不修改安全审批策略、工具执行入口或 subagent 任务协议。

关键源码：

- 上下文文件发现：`packages/coding-agent/src/core/resource-loader.ts`（`loadProjectContextFiles`，候选文件名为 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`）
- 系统提示组装：`packages/coding-agent/src/core/system-prompt.ts`（`renderProjectContext`）
- 压缩触发与切割点：`packages/coding-agent/src/core/compaction/compaction.ts`（`shouldCompact`、`findCutPoint`）
- 摘要格式：同文件中的 `SUMMARIZATION_PROMPT` 与 `UPDATE_SUMMARIZATION_INSTRUCTIONS`
- 文件操作统计：`packages/coding-agent/src/core/compaction/utils.ts`（`extractFileOpsFromMessage`、`computeFileLists`）
- 分支摘要：`packages/coding-agent/src/core/compaction/branch-summarization.ts`
- 上下文重建：`packages/coding-agent/src/core/session-manager.ts`（`buildContextEntries`、`buildSessionProjection`）
- Skills 按需加载：`packages/coding-agent/src/core/skills.ts`（`formatSkillsForPrompt` 只输出名称、描述和位置）

## 原生记忆的问题

1. **摘要有损，失败不易察觉。** 压缩摘要由 LLM 生成，可能漏掉用户约束、错误信息或已验证的事实。提示词要求保留精确路径、函数名和错误消息，但这是提示，不是保证。模型看不到摘要里缺了什么，所以可能仍然自信地继续。

2. **常驻指令只增不减。** `AGENTS.md` 每条请求都要付费；没有预算、优先级，也没有“只在相关任务加载”的机制。全局规则和项目规则冲突时，模型仍可能混用。

3. **只按新旧裁剪，不按重要性。** 压缩目标是保留最近约 20k token。早期关键决定或未解决问题可能因“旧”被压掉，而最近的大段无用日志被保留。任务关键约束和普通对话用同一套规则。

4. **文件追踪不完整。** 压缩统计文件时只识别 `read`/`write`/`edit` 的 `path` 参数。用 bash 或 MCP 工具改的文件不在列表里，摘要因此可能遗漏实际改动。

5. **记忆质量不可见。** 用户能看到 token 用量，但看不到摘要遗漏了什么，也没有针对摘要的回归测试。改摘要提示词后，难以判断是变好还是变坏。

6. **没有跨会话知识。** 新会话从零开始，用户偏好、项目规律、过去踩过的坑不会自动复用。项目指令靠手工维护，不是从历史中提炼。

7. **压缩本身有成本和延迟。** 每次压缩都是一次完整 LLM 请求，压缩后前缀缓存收益可能下降，小上下文模型上更明显。

## 改造方向

### 第一阶段：把现有记忆管清楚

目标是不加新机制，先让现有记忆可靠、可控、可观察。

**1. 常驻指令瘦身**

- 把必须常驻的稳定性规则（构建命令、禁止事项、目录约定）和领域说明分开。
- 领域说明改成 skill，启动只暴露一句描述，任务匹配时再加载，复用现有 skills 机制。
- 给出常驻指令的 token 预算，超出时在启动界面告警。

**2. 指令冲突与预算检查**

- 全局规则和项目规则冲突时告警，并指出冲突的文件和内容。
- 覆盖关系明确：`AGENTS.override.md` 优先于 `AGENTS.md`，但模型仍需要知道被覆盖了什么。

**3. 压缩可见、可控、可比较**

- 能查看当前压缩摘要、触发原因和压缩前后的 token。
- 能手动重新压缩并比较结果，便于定位摘要质量。
- 压缩耗时、成本进入统计，而不是默认静默。
- 提供固定样本评测摘要是否保留关键约束、失败历史和验证结果。

### 第二阶段：把关键事实从摘要里移出来

这是最关键的结构性改动。

**4. 独立的任务事实记录**

记录以下内容，独立于对话，压缩时原样保留：

- 任务目标
- 不能改的东西和限制
- 已确认的事实及来源
- 已验证通过的检查
- 未解决的问题

这份记录由主 agent 显式写入，按项目或分支持久化。摘要即使丢失细节，关键约束和验收结论也不会丢。

不需要向量库，也不需要自动记忆。结构化、可编辑、来源明确，比自动检索更可靠。

**5. 事实失效规则**

- 每条事实记录来源文件或目录。
- 相关文件被修改后，事实标记为“可能过期”，重新验证后才恢复可信。
- 文件记忆和代码状态保持同步。
- 无法判断归属的修改按“可能影响”处理，而不是假设无关。

**6. 补全文件追踪**

- 不能只认 `path` 参数。工具执行层应返回统一的“本次调用读写了哪些文件”，包括 bash 命令影响到的路径。
- 至少覆盖常见命令；无法确定时标记为未知，不能假装没有修改。
- MCP 工具应能声明其影响的文件，或明确表示无法确定。

**7. 结构化上下文组装**

- 任务状态和已验证事实作为固定区块注入，顺序和预算稳定。
- 保持前缀稳定，减少缓存失效。
- 摘要只承担叙述性历史，不承担约束和验收标准。

### 第三阶段：跨会话记忆只做低风险部分

**8. 可直接复用的内容**

构建和测试命令、代码风格、目录结构、已确认的工具约定，存成可编辑的项目说明，而不是不可见的向量记忆。

**9. 可提示但必须验证的内容**

过去遇到的错误和修复方式，作为候选建议注入，并附带来源和日期。涉及文件变化时必须重新检查。

**10. 不做全自动长期写入**

错误记忆会一直保留、反复污染后续任务，比“忘掉”更难处理和排查。自动写入必须满足来源、过期规则和可编辑三个条件，否则不做。

## 和任务状态的关系

记忆系统解决“保存什么”，任务状态解决“如何约束当前任务的行为”。两者共享事实记录，但职责不同：

- 任务状态：当前目标、约束、验收命令、进度、阻塞项。
- 事实记录：跨 turn、跨压缩仍可信的已确认信息。

压缩时两者都必须保留。任务完成或取消后，任务状态可以归档；事实记录按失效规则继续维护。

## 评测

为记忆改造准备固定场景，断言最终行为，不比较摘要文本：

- 长对话后仍能记住“某个接口不能改”。
- 压缩后仍记得失败的尝试和验证结果。
- 切换分支后能说明另一条路为何失败。
- 用 bash 修改文件后，摘要和事实记录都能反映该改动。
- 修改相关文件后，旧事实被标记为过期。
- 常驻指令超出预算时给出告警。
- 全局和项目规则冲突时给出告警。

## 优先级

1. **先做**：常驻指令瘦身、指令预算与冲突检查、压缩可观察和回归评测。
2. **再做**：任务事实记录、事实失效规则、补全文件追踪、结构化上下文组装。
3. **最后做**：跨会话项目记忆，并且必须可编辑、带来源、可失效。

不建议把主要精力放在“更大的记忆库”或“模型自动记更多东西”。pi 现有设计的问题不是记得太少，而是关键信息混在会丢失的摘要里，且记忆质量和失效情况不可见。

## 已定实现选择

- 任务事实按当前会话分支持久化为 custom entry，不按 worktree 共享。
- 失效检查发生在工具调用结束后、`task_memory` 写入后，以及每次组装系统提示前；不依赖文件监听。
- 事实只由主 agent 显式写入，不从摘要自动提升。
- 常驻指令使用固定默认预算 6000 token，可配置；不按上下文窗口比例计算。
- 跨会话记忆保存在项目 `.pi` 下，只在项目受信任时读取，不自动覆盖成不可见记忆。
