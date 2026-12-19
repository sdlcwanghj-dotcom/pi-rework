# 开工提示词：文件回溯（窗口 2）

把下面整段内容发送给新窗口。

---

工作目录：`/home/user1/projects/pi-rework/git-file-rewind`
分支：`rework/git-file-rewind`
当前 HEAD：`2cb487a20`，已包含安全审批的共享执行接口，工作区应干净。

## 任务

实现“文件回溯”：让 `/tree` 导航同时恢复文件状态，并复用 checkpoint 支撑失败恢复。

## 先完整阅读，不要只看片段

文档：

- `harness-rework/git-file-rewind.md`（设计）
- `harness-rework/assignments/git-file-rewind.md`（本窗口交付范围）
- `harness-rework/team-workflow.md`（共享接口、合并规则）
- `packages/coding-agent/docs/sessions.md`
- `packages/coding-agent/docs/session-format.md`

源码，先理解再改：

- `packages/coding-agent/src/core/session-manager.ts`（append-only 树、leaf、`appendCustomEntry`、`appendContextEdit`）
- `packages/coding-agent/src/core/extensions/types.ts` 中的 `SessionBeforeTreeEvent`、`SessionTreeEvent`、`ToolLifecycleHooks`、`PreToolWriteEvent`
- `packages/coding-agent/src/core/agent-session.ts` 中 `pre_tool_write` 的触发位置
- `packages/coding-agent/src/core/extensions/runner.ts`（钩子如何注册和派发）
- `packages/coding-agent/examples/extensions/git-checkpoint.ts`（现有原型，只作参考，不照搬）

## 依赖的接口（已合入 main，不要重复定义）

- 写操作前：`pre_tool_write`，事件给出绝对 `path`、`origin`、`cwd`、`tool`、`context`。
- 树导航前：`session_before_tree`，可取消；导航后：`session_tree`。
- 会话追加：`appendCustomEntry`，用于把 checkpoint 关联到当前会话条目。

## 交付

1. Checkpoint 存储：临时 `GIT_INDEX_FILE` + `write-tree`，以显式文件列表包含 untracked 和未忽略文件；不碰 `HEAD`、当前分支或用户 index。
2. 会话关联：checkpoint id、基线 HEAD、时间戳；以内部条目或 label 关联当前会话条目。
3. `/tree` 流程：先给当前工作区做 checkpoint，展示差异，确认后恢复，不自动移动 `HEAD`。
4. 脏工作区处理：无法归属的修改、多会话修改、目标路径变化时阻止或询问，不覆盖。
5. 非 git 目录明确降级为“文件回溯不可用”。
6. 评测用例按设计文档逐条覆盖：切走切回、untracked、脏修改、非 git、崩溃恢复、index 和分支不变。

## 约束

- 不改安全审批的策略实现和工具入口。
- 不改 subagent 协议、压缩和摘要格式。
- 只暂存自己改的文件，不用 `git add -A`。
- 遵守仓库 `AGENTS.md`：无 `any`、无内联导入、类型化联合用 `kind` 标签、不做冗余运行时校验。
- 先做扩展原型验证 `session_before_tree` 行为，再接核心，避免过早改会话格式。

## 完成标准

- `npm run check` 通过。
- 新增和修改的测试全部通过。
- 总结中列出：改动文件、checkpoint 存放位置、忽略规则、已验证的 git 版本、恢复语义的最终决定。

## 本机环境提醒

- 这是上游的部分克隆，`github.com` 的 git 传输在本机不稳定。不要依赖 `git fetch`/`git push` 交付；提交留在本地分支，由主窗口汇总。
- 提交身份已配置为 `nian_LIU <296805520+sdlcwanghj-dotcom@users.noreply.github.com>`，不要改全局配置。
- `packages/ai/src/providers/data/` 是生成数据，不要提交。
