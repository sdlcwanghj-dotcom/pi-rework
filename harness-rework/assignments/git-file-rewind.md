# 任务说明：文件回溯（窗口 2）

分支：`rework/git-file-rewind`
Worktree：`/home/user1/projects/pi-rework/git-file-rewind`
设计文档：[git-file-rewind.md](../git-file-rewind.md)

## 目标

让 `/tree` 导航同时恢复文件状态，并复用 checkpoint 支撑失败恢复。

## 交付

- Checkpoint 存储：临时 `GIT_INDEX_FILE` 加 `write-tree`/`commit-tree`，不碰 `HEAD`、当前分支或用户 index；按显式文件列表捕获 untracked 和未忽略文件。
- 会话关联：checkpoint id、基线 HEAD、时间戳，以内部条目或 label 关联当前会话条目。
- `/tree` 导航流程：先给当前工作区做 checkpoint，展示差异，确认后恢复，不自动移动 `HEAD`。
- 脏工作区处理：无法归属的用户修改或多会话修改时阻止或询问，不覆盖。
- 非 git 目录明确降级。

## 边界

- 不改工具执行钩子和审批策略，审批通过现有接口调用。
- 不改 subagent 协议。
- 不改压缩和摘要格式。

## 依赖

第一轮先做扩展原型，验证 `session_before_tree` 行为；等安全审批的接口合入后再接核心执行层。

## 完成标准

- 设计文档中的评测用例全部有测试，包括 untracked、脏修改、非 git 目录和崩溃恢复。
- `npm run check` 通过。
- 自测报告写清：checkpoint 存放位置、忽略规则和已验证的 git 版本。
