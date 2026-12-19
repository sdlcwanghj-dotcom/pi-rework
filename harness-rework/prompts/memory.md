# 开工提示词：记忆系统（窗口 4）

把下面整段内容发送给新窗口。

---

工作目录：`/home/user1/projects/pi-rework/memory`
分支：`rework/memory`
当前 HEAD：`2cb487a20`，已包含安全审批的共享执行接口，工作区应干净。

## 任务

按设计文档三阶段实现记忆改造，优先让现有记忆可控、可观察。

## 先完整阅读，不要只看片段

文档：

- `harness-rework/memory-system.md`（设计）
- `harness-rework/assignments/memory.md`（本窗口交付范围）
- `harness-rework/team-workflow.md`
- `packages/coding-agent/docs/compaction.md`
- `packages/coding-agent/docs/session-format.md`
- `packages/coding-agent/docs/skills.md`
- `packages/coding-agent/docs/security.md`（模型内容不可信这一前提）

源码，先理解再改：

- `packages/coding-agent/src/core/resource-loader.ts`：`loadProjectContextFiles`
- `packages/coding-agent/src/core/system-prompt.ts`：`buildSystemPromptSections`、`renderProjectContext`
- `packages/coding-agent/src/core/compaction/compaction.ts`：`shouldCompact`、`findCutPoint`、`SUMMARIZATION_PROMPT`
- `packages/coding-agent/src/core/compaction/utils.ts`：`extractFileOpsFromMessage`、`computeFileLists`
- `packages/coding-agent/src/core/compaction/branch-summarization.ts`
- `packages/coding-agent/src/core/session-manager.ts`：`buildContextEntries`、`buildSessionProjection`
- `packages/coding-agent/src/core/skills.ts`：`formatSkillsForPrompt`

## 可用接口（已合入 main）

- 写操作前会触发 `pre_tool_write`，事件给出绝对 `path`，可用于补全文件追踪的来源。
- 嵌套和子 agent 调用带 `origin` 与 `agentId`，可用于把工具效果归到正确来源。
- 会话可通过 `appendCustomEntry` 追加内部条目。

## 交付

第一阶段：

1. 常驻指令瘦身：领域规则可移到 skills；常驻指令 token 预算和超限告警。
2. 全局与项目指令冲突告警。
3. 压缩可查看、可手动重新压缩、可比较；压缩耗时和成本进入统计。
4. 记忆回归用例。

第二阶段：

5. 任务事实记录：目标、约束、来源、验证结果、未解决问题；压缩时原样保留。
6. 事实失效：来源文件变化后标记过期并要求重新验证。
7. 文件追踪补全：bash 和 MCP 工具影响到的文件；无法确定时标记未知。
8. 事实和任务状态作为固定区块注入，保持前缀稳定。

第三阶段：

9. 跨会话记忆只做可编辑的项目说明；启发式建议带来源和日期，必须重新验证。

## 约束

- 不做全自动长期记忆写入。
- 不改安全审批策略和工具执行入口。
- 不改 subagent 任务协议。
- 会话条目扩展先和主窗口确认字段，避免与文件回溯的 checkpoint 关联冲突。
- 只暂存自己改的文件，不用 `git add -A`。
- 遵守仓库 `AGENTS.md` 的编码规则。

## 完成标准

- `npm run check` 通过。
- 设计文档中的评测用例全部有测试。
- 总结中列出：注入区块顺序、预算计算方式、失效判断时机、改动文件清单。

## 本机环境提醒

- 这是上游的部分克隆，`github.com` 的 git 传输在本机不稳定。不要依赖 `git fetch`/`git push` 交付；提交留在本地分支，由主窗口汇总。
- 提交身份已配置为 `nian_LIU <296805520+sdlcwanghj-dotcom@users.noreply.github.com>`，不要改全局配置。
- `packages/ai/src/providers/data/` 是生成数据，不要提交。
