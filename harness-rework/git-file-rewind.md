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

## 导航

执行 `/tree` 导航时：

1. 先给当前工作区做 checkpoint，避免丢失即将离开的工作。
2. 计算当前工作区与目标 checkpoint 的差异并展示。
3. 用户确认后再恢复文件。
4. 不要自动移动 `HEAD`。文件状态和提交历史是两件事。

如果工作区中有无法归属到当前会话的修改，或目标路径在此期间发生了变化，应阻止或询问，不要直接覆盖。同一个 worktree 里有多个 pi 会话时，同样视为无法归属的修改。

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

## 待定问题

- 恢复前总是展示 diff，还是也提供自动模式？
- Checkpoint 按 turn、按写批次，还是两者都做？
- 工作区是更大仓库的子目录时，checkpoint 对象放在哪里？
- 同一个 worktree 中的多个 pi 会话如何处理？
