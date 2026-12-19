# 开工提示词：只读 subagent（窗口 3）

把下面整段内容发送给新窗口。

---

工作目录：`/home/user1/projects/pi-rework/subagents`
分支：`rework/subagents`
当前 HEAD：`2cb487a20`，已包含安全审批的共享执行接口，工作区应干净。

## 任务

实现只读 subagent：独立上下文、独立预算、结构化返回，不写文件、不执行命令。

## 先完整阅读，不要只看片段

文档：

- `harness-rework/subagents.md`（设计）
- `harness-rework/assignments/subagents.md`（本窗口交付范围）
- `harness-rework/team-workflow.md`
- `packages/coding-agent/docs/sdk.md`
- `packages/coding-agent/docs/extensions.md` 中工具与事件相关章节

源码，先理解再改：

- `packages/coding-agent/src/core/agent-session.ts`：`ctx.executeTool()`、`_executeNestedToolCall`、`runWithParent`、`nestedCalls`
- `packages/coding-agent/src/core/extensions/types.ts`：`RunToolCallOptions`、`ToolCallScope.agentId`、`ToolCallSource`、`ToolLifecycleHooks`
- `packages/coding-agent/src/core/nested-tool-calls.ts`
- `packages/coding-agent/src/core/system-prompt.ts`
- `packages/coding-agent/src/core/sdk.ts`（`createAgentSession` 的边界）

## 依赖的接口（已合入 main，不要重复定义）

- 每次工具调用都经过 `_beforeToolCall`，`source` 为 `"model"`、`"nested"` 或 `"agent"`。
- 工具发起的子 agent 用 `ctx.runWithParent(agent, run, name?)`，`source` 为 `"agent"`，并带 `agentId`。
- 子 agent 的调用共享父调用记录，也经过策略和审批。
- 嵌套调用的 id 为 `<parent id>/<n>`，结果记在父结果的 `nestedCalls`。

## 交付

1. 任务工具：父 agent 声明目标、范围和停止条件；子 agent 只获得 read、grep、find、ls。
2. 子会话：独立上下文，共享 trace 关联，有 token、耗时、工具调用次数预算。
3. 结构化结果：结论、证据路径、未解决问题、未检查内容。
4. 取消传播：父任务取消时子任务停止并返回部分结果。
5. 系统提示中的委托规则：只在上下文隔离、真正并行或能力隔离时委托；列出不委托的反例。
6. 评测：同一任务开启/关闭委托的对比、三个反例、预算耗尽的部分结果。

## 约束

- 只做只读版本，不做可写 subagent，不做多 worker 合并。
- 不改安全审批策略，不改文件回溯 checkpoint，不改压缩格式。
- 所有子调用必须走已有执行钩子，不新增第二套入口。
- 只暂存自己改的文件，不用 `git add -A`。
- 遵守仓库 `AGENTS.md` 的编码规则。

## 完成标准

- `npm run check` 通过。
- 新增和修改的测试全部通过。
- 总结中列出：子会话保存方式、预算默认值、取消行为、提示词新增的段落。

## 本机环境提醒

- 这是上游的部分克隆，`github.com` 的 git 传输在本机不稳定。不要依赖 `git fetch`/`git push` 交付；提交留在本地分支，由主窗口汇总。
- 提交身份已配置为 `nian_LIU <296805520+sdlcwanghj-dotcom@users.noreply.github.com>`，不要改全局配置。
- `packages/ai/src/providers/data/` 是生成数据，不要提交。
