# Git 文件回溯

## 问题

`/tree` 在 append-only 的会话 JSONL 中移动当前 leaf（`packages/coding-agent/src/core/session-manager.ts`）。它恢复的是对话状态，不是文件状态。回到较早的位置时，工作区仍是后一条分支留下的版本，于是同一个“分支”下出现了两套代码版本。

现有示例 `packages/coding-agent/examples/extensions/git-checkpoint.ts` 在 turn 开始时执行 `git stash create`，并在 fork 时询问是否恢复。它说明了需求，但有缺口：

- 不处理 `/tree` 导航。
- 不处理 untracked 文件、index 或用户冲突修改。
- 会话里没有记录哪个对话点对应哪个文件状态。

## 设计原则

会话树和 git 松耦合。会话条目指向一个 checkpoint；不意味着提交、移动分支或改写历史。

## Checkpoint

- 在写批次之前，或在每个 turn 边界创建 checkpoint。
- 通过临时的 `GIT_INDEX_FILE` 加上 `write-tree`/`commit-tree` 生成，使 checkpoint 只存在于对象库中，不碰 `HEAD`、当前分支或用户 index。这是优先于 `git stash` 的原因。
- 保存 checkpoint id、基线 HEAD 和时间戳。以内部条目或 label 关联到当前会话条目。
- 排除被忽略的路径、依赖目录和密钥。
- 捕获被忽略文件和 untracked 文件时，需要按显式文件列表构建临时 index；直接 `write-tree` 只能看到暂存区里的内容。
- 非 git 目录应明确报告“文件回溯不可用”，不要假装支持。

### 生成时机

- 每次允许执行的 `write`/`edit` 调用之前，由 `pre_tool_write` 创建 write checkpoint。事件同时覆盖模型直接调用、`ctx.executeTool()` 的嵌套调用，以及通过父会话统一执行入口运行的子 agent 调用；事件给出绝对 `path`、`origin`、`agentId`（子 agent）和会话 `cwd`。
- 每个 turn 的起点（空闲 `input`）和 `agent_settled` 创建 turn checkpoint；steer/follow-up 输入不作为 turn 起点。
- `/tree` 导航在移动 leaf 之前，为即将离开的工作区创建 departure checkpoint。
- 导航完成后，如果没有恢复文件，或用户选择只导航，则把实际工作区状态关联到目标位置。
- 被策略拒绝、需要确认但处于非交互模式，或审批被拒绝的写调用不会触发 `pre_tool_write`，因此不会产生 write checkpoint。

### 会话关联与 anchorId

`pi.git-checkpoint` 是挂在当前 leaf 旁的内部 custom entry，不参与 LLM context。`anchorId` 是这条文件状态所属的会话条目：通常就是当前 leaf；在第一条会话条目之前为 `null`。写入 checkpoint entry 后会立即把内存中的 leaf 恢复到原来的会话条目，后续消息不会以 checkpoint 为父节点。

查找某个位置的 checkpoint 时，先沿当前分支找最近的 anchor，再通过 checkpoint entry 的 `anchorId` 回到会话条目；同一个 anchor 有多条记录时取文件顺序最新的一条。这样即使 session 重新打开后最后一条 entry 是 checkpoint，也能回到正确的对话位置。

### 文件作用域

checkpoint 以会话启动时的 `cwd` 为范围：解析到包含它的 git worktree，并记录 `worktree` 绝对路径和相对于 worktree 根的 `scope`。只捕获 scope 内的 tracked 文件，以及未被 git ignore 的 untracked 文件；ignored 路径、依赖目录、敏感未跟踪文件、scope 外的文件都不会进入 tree，也不会在恢复时被覆盖或删除。

对象仍然写入该 worktree 的 `.git/objects`，不使用单独的 store。会话在仓库子目录中启动时，checkpoint 只覆盖该子目录；跨 worktree 的 checkpoint 通过 `worktree`/`scope` 过滤，不能用于另一个 worktree。

### 与记忆系统的先后顺序

两套记录回答不同问题：`pi.git-checkpoint` 是某个对话位置的文件树快照；`pi.memory.file-effects` 是一次工具调用的读/写路径以及事实失效依据。

- write checkpoint 在 `pre_tool_write` 中、文件真正改变之前生成。
- 记忆系统在工具调用返回后记录 `pi.memory.file-effects`，并用 `applyToolFileEffects` 把受影响的 verified fact 标为 stale。
- `/tree` 恢复在 leaf 切换之后、`session_tree` 事件之前写入文件；因此 `session_tree` handler 看到的是恢复后的磁盘状态。
- 记忆系统当前在准备下一次请求时调用 `refreshTaskMemoryStaleness`。要立即在回滚后标记 fact stale，记忆窗口应增加 `session_tree` handler 复查所有 verified fact，或提供一个由回滚调用的同一接口；不需要新的路径 payload，重新 fingerprint 即可。
- memory snapshot 本身也挂在会话分支上：如果回滚目标在写操作之前，导航会同时恢复写之前的 verified snapshot，此时恢复后的文件通常又与它的 fingerprint 一致，fact 仍为 verified。只有 fact entry 位于目标分支、而目标 checkpoint 的文件与它的 fingerprint 不一致时，复查才会转 stale；这是正确的，因为“verified”描述的是该分支上的文件状态。

跨系统测试的依赖：`TaskMemorySnapshot`、`TaskFact`、`RecordedFileEffects`、`ToolFileEffects`、`TASK_MEMORY_ENTRY_TYPE`、`FILE_EFFECTS_ENTRY_TYPE`、`emptyTaskMemory`、`updateTaskMemory`、`readTaskMemory`、`writeTaskMemory`、`applyToolFileEffects`、`refreshTaskMemoryStaleness`、`readRecordedFileEffects`（`packages/coding-agent/src/core/memory/task-memory.ts`）以及 `resolveToolFileEffects`（`file-effects.ts`）。可执行测试：在状态 B 记录并 verified 一个 fact，令该 fact 位于目标 entry 之前；在后续位置把工作区改成状态 A，并用 `GitFileRewind.recordTurnBoundary` 为该位置建 checkpoint；再推进 leaf 并让工作区回到 B；`/tree` 导航回状态 A 的 entry，恢复文件后调用 `refreshTaskMemoryStaleness`，断言 fact 因 source changed 变为 stale。另一条用例验证工具写入后 `pi.memory.file-effects` 被记录，以及回滚到写之前的 branch 时 verified snapshot 随分支恢复。

## 导航

执行 `/tree` 导航时：

1. 先给当前工作区做 checkpoint，避免丢失即将离开的工作。
2. 计算当前工作区与目标 checkpoint 的差异并展示。
3. 用户确认后再恢复文件。
4. 不要自动移动 `HEAD`。文件状态和提交历史是两件事。

如果工作区中有无法归属到当前会话的修改，或目标路径在此期间发生了变化，应阻止或询问，不要直接覆盖。同一个 worktree 里有多个 pi 会话时，同样视为无法归属的修改。

恢复可以改写或删除目标 checkpoint 中存在的已捕获文件；确认框会列出将覆盖的路径，用户未提交的 staged/unstaged 修改不会单独保存。index 保持不变，所以 staged 内容与恢复后的 worktree 可能不一致。ignored 文件、排除路径和 scope 外文件不删除。

恢复不使用 `git checkout`、`git restore`、`git reset` 或 `git clean`，因此不会触发安全审批对破坏性 git 命令的确认；它使用自己的 `/tree` 确认框。反过来，bash 里的破坏性 git 命令仍由安全审批拦截，允许执行后也不会触发 `pre_tool_write`，而是由 `pre_tool_may_write` 生成 shell 检查点。

## 限制

- **GC**：checkpoint 是不被 ref 保护的 commit/tree/blob。`git gc --prune` 可能删除它们；之后 `/tree` 会提示 checkpoint 缺失并只导航，失败恢复也无法使用。当前设计刻意不创建 ref，避免污染用户的分支和引用。
- **性能**：每次 write/turn/导航都会枚举 scope 内所有 tracked 和未跟踪文件，并把内容写入临时 index；文件多、文件大或 LFS 对象多时，耗时和对象库增长与文件数和字节数成正比。当前没有增量快照或大小阈值。
- **LFS 与 filter**：临时 index 走 git 的 filter/index 规则；LFS 受管文件可能以过滤后的 blob 进入对象库，恢复不保证重新 smudge 出原始大文件。需要 LFS 保真时应单独设计。
- **脏工作区**：恢复会覆盖或删除用户未提交的已捕获修改，但会先展示 diff 和未归属修改；确认期间工作区再次变化则拒绝恢复。index 不动。
- **非 git / 跨 worktree / 子目录**：非 git 明确降级为只导航；跨 worktree 不共享 checkpoint；子目录会话只恢复自己的子树，仓库其它路径不动。
- **shell 写入**：`pre_tool_write` 覆盖命名了 `path` 的 `write`/`edit`；`pre_tool_may_write` 覆盖策略判定可能写文件的 `bash`/`powershell` 调用。后者在命令执行前对整个会话范围做 checkpoint，命令结束后再快照一次，用两棵树对比出实际变化的路径，登记为该次 shell 调用的写入。代价是每次非只读 shell 调用要扫描两次工作区；只读命令不触发。写入被静态解析误判为 unknown 时，这份实测路径会代替推测结果，记忆据此精确标记受影响的事实。
- **子 agent worktree**：通过父会话 `runWithParent` 的调用会走父会话的 `pre_tool_write` 和父 worktree 的 relative path；独立 AgentSession/worktree 的子 agent 由它自己的会话记录 checkpoint，父会话不会看到跨 worktree 的写入。

## 扩展与复用

- `session_before_tree` 和 `session_tree` 已经存在（`packages/coding-agent/src/core/extensions/types.ts`），可以先用扩展做原型；等 checkpoint 关联成为会话契约的一部分，再进入核心。
- 同一套 checkpoint 存储也服务于失败恢复（见 [backlog.md](backlog.md) 第 4 项）和崩溃恢复，而不只是 `/tree`。
- 可写 subagent 各自使用独立 worktree；这是 [subagents.md](subagents.md) 中隔离方案的文件侧。

## 评测

- 切走再切回：文件与 checkpoint 一致，对话与树 leaf 一致。
- Untracked 文件：被 checkpoint 捕获时应恢复，不能被悄悄丢弃。
- 用户脏修改：阻止或确认，不能在未决定的情况下覆盖。
- 非 git 目录：明确降级行为。
- checkpoint 和恢复之间崩溃：已保存的 checkpoint 仍可恢复。
- 以上流程都不能改变用户 index 或当前分支。
- 安全审批：允许的直接/嵌套/子 agent 写入触发 `pre_tool_write`；拒绝和非交互确认不触发；沙箱通过嵌套 `write` 写入时路径是父工作区的绝对路径。

## 待定问题

- 已决定：交互式恢复总是展示 diff 并确认；无 UI 时只导航。
- 已决定：turn 边界和每次允许的 write 都做 checkpoint；重复的 tree 会去重。
- 已决定：对象写入包含会话 cwd 的 worktree 的 `.git/objects`，子目录会话只捕获自己的 scope。
- 当前处理：同一 worktree 的多个会话通过各自的 anchor/checkpoint 比对，无法归属的修改在确认框中提示；没有跨进程锁。
