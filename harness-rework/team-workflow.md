# 四人并行协作说明

本文件定义四个功能分支、四个窗口的任务说明和合并顺序。目标是在多人同时开发时，把冲突限制在已知文件和已知接口，而不是等到合并阶段才处理。

## 分支与窗口

| 功能 | 分支 | 本地 worktree | 任务说明 | 合并顺序 |
|---|---|---|---|---|
| 安全审批 | `rework/safety-approval` | `/home/user1/projects/pi-rework/safety-approval` | [assignments/safety-approval.md](assignments/safety-approval.md) | 1 |
| 文件回溯 | `rework/git-file-rewind` | `/home/user1/projects/pi-rework/git-file-rewind` | [assignments/git-file-rewind.md](assignments/git-file-rewind.md) | 2 |
| 只读 subagent | `rework/subagents` | `/home/user1/projects/pi-rework/subagents` | [assignments/subagents.md](assignments/subagents.md) | 3 |
| 记忆系统 | `rework/memory` | `/home/user1/projects/pi-rework/memory` | [assignments/memory.md](assignments/memory.md) | 4 |

分支都从 `main` 的同一提交拉出，且都已包含 `harness-rework/` 设计文档。每个窗口在自己的 worktree 中工作，不要跨目录切换分支。

## 角色

- **集成负责人**：一个人。维护 `main`、审接口、决定合并顺序、跑回归。其他人不直接合并到 `main`。
- **功能负责人**：每个分支一个人，负责实现、测试、自测报告和 rebase。
- 接口变更先由功能负责人提给集成负责人，确认后单独提交，不混在实现提交里。

## 合并规则

- 每个分支从最新 `main` rebase，再按上表顺序合入。
- 合并前必须 `npm run check` 通过；涉及测试的分支还要运行对应测试。
- 只暂存自己修改的文件，不使用 `git add -A`。
- 合并后通知其余功能负责人立即 rebase，任何分支不要落后超过两天。
- `harness-rework/backlog.md` 只由集成负责人更新状态；各功能只改自己的设计文档和任务说明。

## 共享接口（安全审批负责先落地）

以下接口由安全审批分支先行定义并提交，文件回溯、subagent、记忆都基于它开发：

- 统一工具执行前的调用钩子：输入工具名、参数、父调用和会话上下文，输出允许、确认或拒绝。
- 策略查询接口：按工具能力和路径判断，返回决定和依据。
- 嵌套调用与 subagent 调用必须走同一钩子。

在接口落地之前，其他分支可以写实现草案和测试，但不要新增第二套执行入口。

## 已确认的环境事实

- 当前 `origin` 是上游 `earendil-works/pi`，登录账号只有读权限。
- 需要推送到可写的 fork 或团队仓库后，四个分支才能共享给其他开发人员。
- 本地提交身份目前未配置，提交前需要用团队约定的身份。

## 远端协作

两种方式，二选一：

1. **Fork 模式**：每个开发人员 fork 上游仓库，自己拥有四类分支之一，向上游开 PR。适合向上游贡献。
2. **团队仓库模式**：把四个分支推到团队共有的仓库，PR 在团队仓库内合并。适合内部改造。

无论哪种方式，都按分支归属推送，不从彼此的 `rework/*` 分支拉代码。
