# Pi Harness 改造讲解（通俗版）

这份文档讲清楚 `/home/user1/projects/pi` 这次 harness 改造做了什么、为什么这么做、具体落在哪些代码里。结论都能指到文件行号，行号按本次基线核对。

## 先对齐基线

- 分支 `main`，HEAD `de44d74f6`。
- 改造起点 `e5d29bdc411a740a5a37055fef21e1ef8d15b916`。
- `git log --oneline e5d29bdc..HEAD` 共 30 个提交，从 `9658b11b5` 到 `de44d74f6`。最后四个提交是“减少人工审批”这一轮：`187bc12e5`（沙箱兜底自动审批 + 网络白名单代理）、`83d8ed6bb`（凭据环境变量隔离 + 全局安装）、`fd84f91e5`（凭据文件隔离）、`de44d74f6`（大白话审批弹窗、可撤销操作自动放行、代理拦截时当场询问）。
- `git diff --stat e5d29bdc..HEAD`：129 个文件，+16307/−267。主体是 `harness-rework/` 设计文档，以及 `packages/coding-agent` 里策略、沙箱、记忆、checkpoint、子 agent 的代码和测试。
- **子 agent 第二轮（`f106baf1a`）**：HEAD 之后又有两个提交。`d6ee4bee4` 是另一路的 `/tree` 恢复修正；`f106baf1a` 是子 agent 第二轮，包括只读但能执行的 shell、按档位选模型和金额预算、在 worktree 里改代码的子 agent、`echo`/`printf` 误判修正、子 agent 的重试，以及自建的 benchmark。第四节“子 agent 专用的两种通行证”、第七节，以及其他标了“第二轮”的地方讲的就是它。**这些地方的行号按 `f106baf1a` 核对**；其余行号仍按 `de44d74f6`，在新提交里会往后错开。
- 有几处改动是上游兼容性修正，不算这次改造的功能：GLM 测试模型从 `glm-4.5v` 换成 `glm-4.6v`（`packages/ai/test/image-tool-result.test.ts:277`），codemode 描述补充“没有 Node/browser API”（`9658b11b5`），还有几处只改测试格式的提交。

> 术语先解释一下：**harness** 可以理解成“包住模型、负责执行工具和管理会话的那层壳”。**checkpoint** 是一次文件快照。**entry** 是会话 JSONL 里的一行记录。**transcript** 是对话记录。

## 一、一句话总览

这次改造围绕五件事：

1. **所有工具调用走同一条路**，不管调用来自模型、别的工具还是子 agent。
2. **默认策略加审批**：沙箱兜得住的、快照能撤销的调用自动放行；真正危险的命令先问人，弹窗用大白话说明风险；没人可问就拒绝。
3. **给本地 shell 套操作系统沙箱**，让 shell 就算被批准也逃不出文件和网络边界；网络只能经 Pi 的代理去白名单里的包仓库，凭据（环境变量和凭据文件）不交给没人看过的命令。
4. **会话树导航时顺带恢复文件**，并且把任务状态和“事实”从会被压缩掉的历史里拿出来，单独存。
5. **加一个子 agent**，让它独立上下文、独立预算地查东西，结果带证据回到父会话。第二轮又给它加了三样：一个改动全部丢弃、不联网的 shell；按档位选模型和按金额的预算；在单独的 git worktree 里改代码、只交回 patch。

| 模块 | 解决什么问题 | 主要文件 | 和上游原来的关系 |
|---|---|---|---|
| 统一执行层 | 工具、嵌套调用、子 agent 各走各的路，策略容易漏 | `agent-session.ts:964`、`agent-loop.ts:817`、`extensions/types.ts:1434`、`nested-tool-calls.ts:185` | 在原 `tool_call`/`tool_result` 钩子前后加策略、审批和 `pre_tool_*` 阶段 |
| 默认策略与审批 | 上游只在启动时问“信不信这个项目”，运行时不限制工具 | `tool-policy.ts`、`approval-rules.ts`、`approval-summary.ts`、`agent-session.ts:1217`、`:1428`、`:1508` | 新功能；设置里加 `approvalRules`、`sandbox.autoApprove`、`autoApproveUndoable` |
| shell 沙箱 | 审批只管模型“要不要跑”，管不住 shell 实际干什么 | `tool-sandbox.ts`、`sandbox-proxy.ts`、`sandbox-env.ts`、`global-install-paths.ts`、`bash.ts` | 新功能；只包内置 bash/powershell；设置里加 `sandbox.allowedDomains`、`sandbox.passEnv` |
| 文件 checkpoint 与 `/tree` | `/tree` 原来只切对话位置，文件还留在旧分支的样子 | `git-checkpoint.ts`、`git-rewind.ts`、`agent-session.ts:5359` | 接在已有 `/tree` 导航上，不动 git 历史和 index |
| 记忆 | compaction 摘要会丢约束和事实；文件追踪只认 `path` 参数 | `memory/*.ts`、`context-instructions.ts` | 复用已有 custom entry、系统提示区块、压缩文件列表 |
| 子 agent | 上游只有“工具调工具”，没有独立上下文和预算 | `extensions/delegate/`、`sandbox-home-tools.ts`、`agent-session.ts` 的子调用边界 | 新内置扩展 `task`，默认不激活；设置里加 `delegate.fastModel`、`delegate.maxCostPerTask`、`delegate.maxCostPerSession` |
| 压缩可观察、版本识别 | 压缩原因和成本看不见；改造版要和 stock pi 区分 | `compaction-report.ts`、`session-manager.ts`、`config.ts`、`pi-logo.ts` | 在原有条目和配置机制上补字段 |

## 二、统一执行层：一个入口

### 问题

上游的模型工具调用会经过 `tool_call` 和 `tool_result` 两个钩子。但工具自己用 `ctx.executeTool()` 再调工具、或者工具里起一个子 `Agent` 时，子 agent 有自己的循环和工具。如果没有统一入口，检查一条路径，另一条就能绕过去。

### 调用链

```
模型发起 tool call
  -> Agent 循环 beforeToolCall
     -> _beforeToolCall（agent-session.ts:964）
        -> _decideToolExecute（:1196）
           -> _hookToolExecute（:1217）
              pre_tool_execute -> policy.query -> tool_call
              -> [确认：已保存规则 -> 沙箱兜底 -> 快照可撤销 -> 问人（大白话弹窗）]
              -> pre_tool_write（写文件）或 pre_tool_may_write（可能写文件的 shell）
              -> 生成这次调用的 permit（:1443）
  -> 执行工具（shell 在沙箱里跑，按 permit 决定网络、可写路径、凭据）
  -> afterToolCall -> _afterToolCall（:1673）
     -> 记录 shell 快照结果、文件效果、跑 tool_result
```

- 模型直接调用：`agent-session.ts:815` 把钩子装到 agent 上。
- 工具调工具：`nested-tool-calls.ts:185` 用 `runToolCall()`，它和模型调用一样做参数准备、schema 校验、before/after 钩子（`packages/agent/src/agent-loop.ts:817`）。新增的 `parentToolCallId` 告诉钩子“我是被哪个调用发起的”（`agent-loop.ts:745`、`packages/agent/src/types.ts:115`）。
- 子 agent：`ctx.runWithParent(agent, run, name)` 由扩展 runner 注入（`extensions/runner.ts:1001`）。`agent-session.ts:1038` 临时包住子 agent 的 hooks：子 agent 自己的钩子先跑，会话钩子后跑，后面的只能收紧、不能放宽（`:1050`）；跑完恢复原钩子（`:1075`）。所以同一个父调用下并发的多个子 agent 也能各自区分。第二轮给它加了第四个参数 `{ worktree }`（`extensions/types.ts:407`）：绑定了 worktree 的子 agent，每次调用都按那个 worktree 判（第七节）。

### 为什么

把检查放在 `beforeToolCall`，而不是每个工具内部各写一遍，就只有一个入口。工具作者给的 annotations 只当提示，不当策略依据（`agent-session.ts:1185`）。代价是每次调用多一次策略查询和事件记录，但策略是确定性的函数，不调模型。

## 三、安全审批：默认规则、自动放行、人工确认

### 一句话

规则是固定的，不是让模型判断“安不安全”。两种确认不问人直接放行：批准了也不会多给命令任何权限（沙箱照样兜着），或者执行前的快照能把它删掉的东西全部找回来。其余危险操作先问人，弹窗用大白话讲清楚风险；没人可问就拒绝。

### 规则表

规则名是稳定契约，审批规则靠它匹配（`tool-policy.ts:32`）。“自动放行”一列说的是相应开关打开时的行为（沙箱兜底要求沙箱可用、`sandbox.autoApprove` 打开；快照兜底要求在 git 仓库里、`autoApproveUndoable` 打开）：

| 规则 | 什么时候触发 | 自动放行 |
|---|---|---|
| `workspace.read` / `workspace.write` | 路径在工作区里，也不是凭据路径 | 本来就允许 |
| `outside.workspace` | 读写路径、重定向目标、命令里的路径参数跑到 cwd 外面 | 否 |
| `credentials.read` | 路径像是密钥：`.ssh`、`.aws`、`.kube`、`.docker`、`.gnupg`、`.env`、`id_rsa`、`.pem` 等（`tool-policy.ts:53`） | 否 |
| `credentials.env` | 命令读取或设置 `*_TOKEN`、`*_API_KEY`、`SECRET` 这类环境变量 | 否 |
| `dependency.install` | 装到工作区里：`npm install`、`pip install`、`npx`、`bun install`、`go get` 等 | 是，前提是白名单代理可用 |
| `dependency.install.global` | 装给整台机器：`npm i -g`、`pnpm/bun add -g`、`yarn global`、`cargo install`、`go install`、`pipx`、`uv tool install`、`pip install --user`、`brew install`（`tool-policy.ts:916`） | 否，永远问人 |
| `network` | `curl`、`ssh`、`git fetch/push`、带 URL 的参数、`npm publish` 等 | 否 |
| `privilege.elevation` | `sudo`、`doas`、`pkexec`、`kill -9` | 否 |
| `privilege.mode` | `chmod`、`chown`、`setfacl`、`icacls` 等 | 否 |
| `delete` | `rm`、`rmdir`、`shred`、`unlink` 等 | 工作区内、快照能找回时放行（快照兜底，不需要沙箱） |
| `git.destructive` | `checkout/switch/restore/merge/rebase`、`reset --hard`、`clean -f`、强推、删分支/标签 | 只有 `git restore <路径>`、`git checkout -- <路径>` 在快照能找回时放行；动分支、历史、远端的永远问人 |
| `shell.unknown-intent` | 解释器、脚本、`awk`、`xargs`、`find -exec`、读不懂的命令、无法解析的变量 | 是 |
| `unknown.agent-tool` / `unknown.custom-tool` | 没声明能力、策略没法判断的扩展工具 | 否 |

### 怎么判

`decideDefaultToolCall()`（`tool-policy.ts:258`）先按工具名分：

- 只读工具：看路径是否在工作区、是不是密钥。
- `write`/`edit`：看目标路径。
- `bash`：用 `parseShell()` 拆词（`utils/shell-words.ts:68`），先处理命令替换和重定向（`tool-policy.ts:325`、`:404`），再去掉 `env`、`timeout`、`nice` 这些包装（`:460`），最后按程序名判。包管理器先判是不是全局安装，再判是不是普通安装（`:570`）。

多条命令拼在一起时，取“最重”的决定：拒绝 > 确认 > 允许；同等级时更具体的风险优先（`:991`、`:1000`）。比如 `curl $(cat token)` 会报 `network`，而不是笼统的“看不懂”（`:336`、`:337`）。这一点对自动放行很重要：`python x.py && curl ...` 会报 `network`，不会因为前半句是 `shell.unknown-intent` 就被自动放行。

删除和还原类命令，策略还会在确认结果里附一个 `undo` 字段，写明“快照能找回哪些路径”（`ToolUndoScope`，`extensions/types.ts:1469`；`tool-policy.ts:364`、`:738`）。只有路径是写死的工作区路径（没有通配符、变量），并且整行命令其余部分本来就是允许的，才会附上（`:339`）。比如 `rm -rf build && curl ...` 不会带 `undo`，因为后半句要联网，快照管不了。

第二轮修了一处误判：以前 `echo "// checked" >> src/a.ts` 里的 `// checked` 像路径，会判成 `outside.workspace`；在父会话里只是多问一次，在子 agent 里就直接拒绝了。现在 `echo`、`printf` 只是把参数打印出来，参数不再当路径检查，直接按 `workspace.read` 允许（`tool-policy.ts:203`、`:501`）。重定向照常检查，`echo x > /etc/hosts` 仍然要确认。

> 注意：这是“字面规则”。`rg -F 'danger'` 会被 `-F` 这个参数挡一下；`2>&1` 这种文件描述符复制也会被当成普通重定向目标跳过，不影响只读判断。复杂脚本一律落到 `shell.unknown-intent` 去确认。

### 审批规则

保存的规则长这样：`{ rule, toolName?, target? }`（`approval-rules.ts:14`）。target 可以是路径前缀、命令首词或域名。

- `outside.workspace`、`network`、`delete`、`dependency.install.global` 必须有 target 才能“始终允许”，否则规则太宽（`approval-rules.ts:11`）。
- 路径按边界匹配：`/build` 覆盖 `/build/out`，不覆盖 `/build-old`（`:90`）。
- 域名覆盖子域：`example.com` 覆盖 `api.example.com`，不覆盖 `badexample.com`（`:96`）。
- 没 target 的规则只匹配没 target 的调用（`:41`）。

弹窗的选项是：允许这一次 / 本次会话内不再询问 / 永久允许（保存到设置，再选当前项目或所有项目）/ 拒绝。“本次会话内不再询问”参照 Codex 的“这类命令不再询问”，一键保存成 session 规则；选项文字会写明覆盖范围，比如“所有 make 命令”“example.com 及其子域名”（`agent-session.ts:1565`、`:1661`）。

规则分 session、project、global 三层，按 session 到 global 的顺序查找（`agent-session.ts:1096`）。project 规则只在项目被信任时加载和写入（`settings-manager.ts` 的 `updateProjectSettings`；`interactive-mode.ts:7253` 有 UI 保护）。`/approvals` 可以列出和撤销（`slash-commands.ts:37`、`interactive-mode.ts:7238`）。

### 沙箱兜底的自动审批

**问题**：人工批准一个 `shell.unknown-intent` 命令（比如 `make build`），批准后它照样没网络、写不了工作区外，批准没有多给任何权限，只是让人多点一次。审批太多，人会习惯性点“允许”，反而不安全。

**做法**（`agent-session.ts:1428` 的 `_sandboxBounds`）：确认阶段的顺序是“已保存规则 -> 沙箱兜底 -> 问人”（`:1304`）。同时满足下面几条就直接放行，事件里记成 `approval: { kind: "sandbox" }`：

- 沙箱可用，工具是 Pi 自带的 `bash`/`powershell`。扩展或 SDK 注册的同名工具不算，因为它不一定跑在沙箱里。
- 规则是 `shell.unknown-intent`；或者规则是 `dependency.install`，并且网络白名单代理可用（安装能联网，但只能去包仓库）。
- 全局设置 `sandbox.autoApprove` 打开（默认开）。
- 钩子把决定收紧成 confirm 时规则名会丢，不会被自动放行。

自动放行的调用额外挂只读：`.git/hooks`、`.git/config`、项目的 `.pi-rework` 目录、`.agents`（项目技能）（`:1479`）。原因是写这些地方的东西，会在以后、在沙箱外被执行或加载（git 钩子、项目设置里的审批规则、扩展）。Linux 的 bwrap 只能给已存在的路径挂只读，所以先在主机上建好这两个空目录；git 不跟踪空目录，空的 `.pi-rework` 也不会触发项目信任提示。

非交互模式也受益：`print`/`json` 下这两类调用现在能跑，其他确认仍然拒绝。

**和主流方案的对应**：思路接近 Codex CLI 的 `workspace-write` 沙箱加 `on-request` 审批，也就是“沙箱里随便跑，越界才问”；Claude Code 的沙箱加域名白名单代理也是同一个方向。没有采用“用模型分类器判断安全”的做法，保持决策确定性。

### 快照兜底：能撤销的操作不问人

**问题**：`rm notes.md`、`git restore src/a.ts` 这类操作每次都弹窗，但 Pi 在每个可能写文件的 shell 命令之前都会拍一次 git 快照（第六节），删错了可以用 `/tree` 找回来。能撤销的事情没必要问人。

**做法**（`agent-session.ts:1508` 的 `_checkpointUndoes`，确认顺序里排在沙箱兜底之后，`:1312`）：

1. 策略给出的决定带 `undo`（见上面“怎么判”），规则是 `delete` 或 `git.destructive`，工具是 Pi 自带的 shell（`:1520`），设置 `autoApproveUndoable` 打开（默认开）。
2. 问 git：要删的路径下，有没有快照装不进去的文件（`git-rewind.ts:340`、`git-checkpoint.ts:351`）。快照只装“已跟踪的文件 + 没被忽略的未跟踪文件”，并跳过像密钥的文件，所以用 `git ls-files` 列出被忽略的文件和像密钥的未跟踪文件；只要有一个就照样问人。`node_modules`、`dist`、`build`、`target`、缓存、虚拟环境这类能重新生成的不算（`git-checkpoint.ts:72`）。
3. `git restore`（不带 `--source`）只会把已跟踪文件改回某个版本，而工作区里的已跟踪文件每次快照都会装进去，所以只检查路径在会话范围内。带 `--source` 时可能覆盖未跟踪文件，按删除来检查。
4. 不在 git 仓库里就没有快照，照样问人。

放行后事件里记成 `approval: { kind: "checkpoint" }`。这类调用拿不到凭据（和策略直接允许的调用一样）。`git reset --hard`、强推、删分支这些改动的是分支、历史、远端，快照恢复不了，永远问人。

### 审批弹窗：用大白话讲风险

**问题**：一次次点审批，人会不认真看；不懂技术的人看了命令原文也看不懂。

**做法**（`approval-summary.ts`）：弹窗第一屏固定回答四个问题，技术细节放到最后：

```
[中风险] AI 想要：连接互联网（example.com）
可能的后果：项目里的数据可能被发出去，也可能下载内容并运行。
能否撤销：不能。通过网络发出去的东西无法收回。
建议：只有你了解并信任它要连接的地方时才允许。
AI 给出的理由（未经核实）：下载安装脚本

技术细节：规则 network · 匹配 host:example.com
……策略原因和命令原文……
```

- **摘要不让模型写**：每条规则一套固定模板（`approval-summary.ts:263`），填入的路径、网址、命令都来自策略自己的判断（`:52`）。原因是需要审批的操作，往往正是模型可能被提示注入骗去做的操作；被骗的模型写出来的摘要也会骗人。
- **AI 的理由单独显示**：bash/powershell 工具加了可选参数 `justification`（`tools/bash.ts:45`），模型用一句话说明为什么要执行。弹窗单独一行显示并标“未经核实”；会压成一行、最长 200 字、去掉控制字符（`approval-summary.ts:125`），防止模型伪造一行“[低风险]”冒充摘要。这一点参照 Codex 让模型申请权限时附理由的做法。
- **风险分档**：按规则固定分低、中、高三档。
- **语言跟随系统**：Pi 没有自己的语言设置，按 `LC_ALL` / `LC_MESSAGES` / `LANG` 判断，中文系统显示中文，其他显示英文（`:46`）。
- 全局安装的弹窗会额外写明“允许后这些文件夹可写”。

### 从审批到沙箱的“通行证”

审批通过后，不是让沙箱再猜一次，而是用这次决定里的规则和 target 生成 `permit`（`agent-session.ts:1443`）：

- 规则是 `network`、`dependency.install` 或 `dependency.install.global` -> `allowNetwork: true`（完整网络，不走白名单）
- 规则是 `outside.workspace` 或 `delete`，并且决定里带路径 -> `outsideWorkspace: [path]`
- 规则是 `dependency.install.global` -> `outsideWorkspace` 是这个包管理器的全局安装目录（下面单独讲）
- 人看过的调用（这次点了允许，或者命中人保存的规则）-> `passCredentials: true`，可以用用户的凭据
- 沙箱自动放行的调用 -> 只有 `readOnlyPaths`，没有网络许可、没有凭据

permit 按工具调用 id 存在 `_executionPermits`（`:654`）。bash/powershell 创建时拿到的是“按 id 查 permit”的函数（`:4901`），执行时取出（`bash.ts:440`）。调用一结束，`_afterToolCall()` 就删掉 permit（`agent-session.ts:1678`），所以下一次调用复用不了。模型传什么参数都不能直接给自己加权限。

### 全局安装：永远问人，批准后真的能装

全局安装会把程序放进 `/usr/local/bin`、`~/.cargo/bin` 这类每个终端都会用的目录。比如装一个自带 `git` 命令的包，以后用户自己在沙箱外敲 `git` 跑的就是它，所以不能自动放行。

以前的问题是批准了也装不上：批准只给网络，不给写系统目录的权限。现在弹窗会写明“批准后这些目录可写”。目录是 Pi 去问包管理器得来的（`npm prefix -g`、`brew --prefix`、`uv tool dir` 等，`global-install-paths.ts:14`），在用户主目录下问，项目里的 `.npmrc` 改不了答案；每个包管理器每个会话只问一次（`agent-session.ts:1494`、`:1527`）。

### 拒绝时工具会不会执行

不会。`_beforeToolCall()` 对不是 allow 的结果返回 `{ block: true, reason }`（`agent-session.ts:981`）。agent 循环看到 block 就直接生成一条错误结果，不调用工具的 `execute()`（`agent-loop.ts:752`）。测试 `agent-session-safety-approval.test.ts:144` 断言 `ran === false`（`:162`）。策略如果返回带 `terminate` 的 deny，还会结束这一轮。

### 非交互模式

走到“问人”这一步时（已保存规则、沙箱兜底、快照兜底都没放行），`_confirmToolDecision()`（`agent-session.ts:1537`）的判断：

- 没有 UI，或者模式是 `print`/`json` -> 直接拒绝，规则记成 `non-interactive`（`:1547`），原因里写 “denied by default”。
- 有 UI -> 弹出大白话弹窗，给四个选项（见上面“审批规则”）；如果这个规则没法安全限定目标，就只给“允许这一次 / 拒绝”（`:1585`）。
- 并行执行时遇到要确认的调用，会临时切成顺序执行，避免别的工具在这时候继续跑（`:1552`）。

## 四、沙箱：真正兜底的是操作系统边界

审批只约束“模型发起的调用”，但命令跑起来以后能干什么，要靠沙箱。`createToolSandbox()`（`tool-sandbox.ts:135`）会在启动时选最强的可用方案，并探测一次（探测不启动代理、不建缓存目录，`:431`）。

| 平台 | 行为 |
|---|---|
| Linux + bwrap | 整个 `/` 只读挂载，`/dev`、`/proc` 正常挂，`/tmp` 是私有 tmpfs；会话 cwd 读写挂载；`~/.ssh`、`~/.aws`、`~/.kube`、`~/.gnupg`、`~/.docker` 用 tmpfs 遮住（`:317`）；包缓存目录读写挂载；批准的工作区外路径通过它最近的已存在祖先读写挂载，所以新文件也能建（`:323`）；permit 里的只读路径和凭据文件最后挂，盖住前面的可写挂载（`:327`、`:330`）；网络命名空间隔离，没有完整网络许可就 `--unshare-net`（`:336`） |
| macOS + sandbox-exec | 默认允许，然后禁止所有文件写；只放行工作区、`/dev/null`、`/private/tmp`、`/private/var/folders`、包缓存目录和已批准路径；只读路径和凭据文件用后写的 deny 规则覆盖；没有完整网络许可就加 `(deny network*)`，只放行到代理端口（`:366`、`:390`） |
| Windows 等无沙箱平台 | 退化成 `policy-only`，启动时明确警告“命令用 Pi 自己的权限跑，只有策略兜底”（`:151`、`:191`），也不会有任何调用被沙箱自动放行。装了 bwrap/sandbox-exec 但探测失败也会降级并说明原因（`:157`） |

启动诊断在 `createAgentSessionServices()` 里加进启动提示（`agent-session-services.ts:207`）。

### 网络：只能经 Pi 的代理去白名单

没有完整网络许可的 shell 调用，只能通过 Pi 进程里的本地 HTTP 代理上网（`sandbox-proxy.ts:33`）。代理只放行 `sandbox.allowedDomains` 里的主机、只放 80/443 端口（`:23`、`:158`）。不在名单里的主机（端口是 80/443 时），连接先挂起，由 Pi 当场问人：“沙箱里运行的命令想连接 X，它不在允许名单里”，选项是“本次会话允许访问 X / 拒绝”（`sandbox-proxy.ts:147`；`agent-session.ts:1629`）。同一个主机本次会话只问一次，安装工具重试时不会反复弹窗；每次选择记进会话日志。没人可问（print/json 模式）或者选了拒绝，就返回 403，提示里写着设置名，模型从命令输出里能看到原因。这参照的是 Claude Code 沙箱遇到新域名时当场询问的做法。默认白名单只有包仓库的下载域名（npm、PyPI、crates.io、Go 模块代理、RubyGems），不含 github.com；写法上普通条目精确匹配，`*.example.com` 才匹配子域（`:72`）。

- Linux：bwrap 隔离网络，沙箱里用 socat 在 `127.0.0.1:3128` 起一个桥，转到挂进沙箱的代理 Unix socket（`tool-sandbox.ts:357`）。没装 socat 就完全断网，启动提示会说明（`:153`）。
- macOS：代理听本机一个随机端口，sandbox-exec 规则只放行到这个端口的连接。
- 不认 `HTTP_PROXY` 的程序直接没网，属于安全的一侧。
- 代理按需启动、只启动一次（`tool-sandbox.ts:270`）；启动失败时这次调用就断网跑，下次再试。
- 沙箱是在会话之前创建的，所以会话通过 `onBlockedHost()` 把“问人”的函数挂上去，会话销毁时只取消自己挂的那个（`tool-sandbox.ts:260`）。

### 包缓存：放到 Pi 自己的可写目录

主机上的 `~/.npm` 这类缓存在沙箱里是只读的，以前即使人批准了 `npm install` 也会报 EROFS 失败。现在 npm、yarn、bun、pip、uv、go 的缓存都指到 `<agentDir>/sandbox-cache`（`sandbox-env.ts:58`）：

- cargo：下载缓存和配置在同一个目录，所以给它单独一个 cargo home，把用户的 `config.toml` 等配置链接进去（`:96`）；批准过的 `cargo install` 仍然写真正的 `~/.cargo`。
- pnpm：只在命令里出现 pnpm 时才设置它的 store（否则每个 npm 命令都会报警告），并且改成复制而不是硬链接，防止改一个项目的 `node_modules` 连带改掉 store 和其他项目（`:70`、`:72`）。

### 凭据：没人看过的命令拿不到

**环境变量**（`sandbox-env.ts:26`、`:39`）：名字里带 KEY、SECRET、TOKEN、PASSWORD、CREDENTIAL（不分大小写）的变量，以及 `SSH_AUTH_SOCK`，只交给人看过的调用：这次点了允许、命中人保存的规则，或者用户自己敲的 `!` 命令。其他调用（策略直接允许的、沙箱自动放行的）拿不到，除非列在 `sandbox.passEnv` 里。这参照的是 Codex CLI 默认按名字排除 KEY/SECRET/TOKEN 的做法。

**凭据文件**（`tool-sandbox.ts:108`、`:217`）：`~/.npmrc`、`~/.git-credentials`、`~/.config/gh`、`~/.pypirc`、`~/.netrc`、云 CLI 配置等，对没人看过的调用同样隐藏（文件读出来是空的，目录是空目录）；人批准的 `gh pr create`、HTTPS 的 `git push` 照常能用。Pi 自己的 `auth.json`、`models.json` 对所有 shell 调用都隐藏，批准了也看不到。

其他 agent 更彻底的做法是凭据根本不进沙箱，由出口代理替请求加上认证（云端 agent 常见），或者凭据只在准备阶段可用（Codex 云端版）。这里先做了按名字过滤和挡文件，成本最低。

### 子 agent 专用的两种通行证（第二轮）

permit 多了两个开关（`tool-sandbox.ts:53`、`:55`），只有会话发给子 agent 的 shell 会带上（第七节）：

| 开关 | 给谁 | Linux（bwrap） | macOS |
|---|---|---|---|
| `readOnly` | 只读任务的 shell | 工作区盖一层“临时写入层”（`--overlay-src` + `--tmp-overlay`，`:402`）：命令能改能删，写入都进一层看不见的 tmpfs，命令结束就扔掉，主机文件一个字节不变。bwrap 不支持就退回只读挂载（探测一次，`:424`） | 禁止所有写入（只留 `/dev/null`），真只读 |
| `offline` | worktree 任务的 shell | 和普通沙箱一样，但强制断网、不挂包缓存 | 同左 |

两个开关都不联网，也不走白名单代理。原因：一是包仓库可以上传，白名单防不住外泄；二是代理拦到名单外的主机会当场问人，子 agent 跑到一半弹窗，正违背“子 agent 不打扰人”。

`readOnly` 还会把**整个主目录**用 tmpfs 盖住（`:386`、`:480`），不只是 `.ssh` 那几个：子 agent 读到的东西会进父上下文，而父 agent 有经人批准、能联网的调用，所以别的项目、`~/.bashrc` 也不让它看。盖住以后 `~/.local/bin/node` 这类装在主目录里的工具就没了，`homeTools()`（`sandbox-home-tools.ts:22`）会沿着 `PATH` 一级级跟着符号链接找到真正的安装目录，只把这些目录重新只读挂回来。

“临时写入层”让测试能跑：vitest 写 `node_modules/.cache`、tsc 写 buildinfo、pytest 写 `__pycache__`，完全只读的话这些都会报错。另外设了 `GIT_OPTIONAL_LOCKS=0`（`sandbox-env.ts:33`），`git status` 不去刷新 index。

## 五、记忆：把“不能丢的东西”从摘要里拿出来

### 三类数据分别放哪

1. **任务记忆（task memory）**  
   存在会话的 `pi.memory.task` custom entry 里，内容是当前分支最新的任务状态和事实列表（`task-memory.ts:14`、`:48`）。只有模型显式调用 `task_memory` 工具才会写（`extensions/memory/tool.ts:86`），每写一次追加一条快照，旧的不改。读取时从分支末尾往前找最新一条合法快照（`task-memory.ts:188`）；坏数据跳过，老版本没有 `version` 的按 v1 读（`:120`）。

2. **文件效果（file effects）**  
   每次工具调用记录一条 `pi.memory.file-effects`，包含 `toolCallId`、`toolName`、来源（`model`/`nested`/`agent`）、读写了哪些绝对路径、以及有没有 `unknown`（`task-memory.ts:16`、`:56`）。它在工具跑完之后记录（`agent-session.ts:1685`、`:1758`）。被策略拒绝或非交互拒绝的调用根本进不到 after，所以不会留记录（`memory-integration.test.ts:168`）。

3. **项目记忆（project memory）**  
   就是项目里的两个可编辑文件：`.pi/memory.md` 和 `.pi/memory-suggestions.jsonl`，只在项目被信任时读取（`project-memory.ts:15`、`:79`）。建议每行必须有 `text`、`source`、`YYYY-MM-DD` 日期（`:36`），渲染时永远带 `[re-verify]`（`:102`）。它只是“候选提示”，不是已核实事实。

### 什么时候写、什么时候读

- **写任务记忆**：模型调 `task_memory` 时（`extensions/memory/tool.ts:102`）；事实因为文件变化变成过期时，下一次准备提示也会把新快照写回分支（`agent-session.ts:2885` 的 `_memoryPromptSections(true)`）。
- **写文件效果**：每次工具完成后，`_recordToolFileEffects()`（`agent-session.ts:1729`）。bash 如果做过 git 快照，就用“前后两棵树对比出来的真实变更路径”当修改列表（`:1743`）；静态解析看不懂时，也用这份实测路径代替“未知”（`file-effects.ts:585`）。
- **读**：每次组系统提示时，读任务记忆、检查是否过期、读项目记忆，分别填进固定区块 `task_state`、`task_facts`、`project_memory`（`agent-session.ts:2879`、`system-prompt.ts:204`）。压缩和分支摘要通过 `readRecordedFileEffects()` 和 `extractFileOpsFromMessage()` 读取文件效果（`compaction/compaction.ts:61`、`:92`）。

### 怎么判断过期（stale）

有两条路：

- **工具调用后**：`applyToolFileEffects()`（`task-memory.ts:335`）只把“已验证”且来源被这次修改碰到的事实标成过期；目录来源按整棵子树判断（`file-effects.ts:678`）。如果效果是 `unknown`，所有带来源的已验证事实都过期。
- **时间流逝或外部修改后**：`refreshTaskMemoryStaleness()`（`task-memory.ts:285`）重新给每个来源算指纹。小文件（≤512 KiB）按内容算 sha256；大文件按 `stat:size:mtimeMs`；目录按最多 1000 个条目的名字、大小、修改时间（`:81`、`:250`）。文件没了、类型变了或者指纹不同，就过期并写原因。

### 和 compaction 的关系

任务记忆是 custom entry，`buildSessionContext()` 不会把它塞进模型消息（`session-format.md:301`）；系统提示每次从分支快照重建。压缩只压消息，所以任务状态和事实不会跟着被摘要掉。压缩时用到的文件列表现在会合并 `pi.memory.file-effects`，不再只认 `read`/`write`/`edit` 的 `path`（`compaction.ts:92`）。压缩条目新增了 `reason` 和 `elapsedMs`，`buildCompactionReport()` 能给出历史和成本（`compaction-report.ts:30`），`/context` 可以查看和比较。

### 重新验证的规矩

改事实的陈述或者来源路径，事实会自动变回“未验证”；只有提供 `verifiedBy` 才能重新变成“已验证”（`task-memory.ts:446` 的 `updatedFact`）。这样一次随手编辑不会悄悄恢复信任。

### 常驻指令预算

`context-instructions.ts` 用 `ceil(字符数/4)` 估算 token，默认预算 6000（`:14`）；超了会在 `/context` 告警，并列出“自己就超过预算 80%”的文件（`:61`）。冲突检查只看字面：全局和项目文件里同一组词、极性相反的两行会告警（`:218`）；意思不同但实际冲突的规则检测不到。诊断由 `resource-loader.ts:715` 生成。

## 六、文件 checkpoint 与 `/tree` 回滚

### 为什么需要

上游 `/tree` 只是在同一个会话文件里移动“当前 leaf”，对话位置变了，但工作区文件还是后一个分支留下的样子。于是同一个分支下面出现两套代码版本。

### checkpoint 什么时候生成

通过一个隐藏的内部扩展 `createGitRewindExtension()` 注册：

- 允许执行的 `write`/`edit`，在真正改文件之前（`git-rewind.ts:503`、`:258`）。
- 允许执行、且策略不判为只读的 `bash`/`powershell`，在命令之前（`:506`、`:292`）。被拒绝、非交互拒绝的不会触发。
- 空闲输入和 `agent_settled` 各做一次 turn 边界快照（`:510`、`:520`）；steer/follow-up 输入不算 turn 起点（`:515`）。
- `/tree` 离开前，先给当前工作区建一个 snapshot（`:174`）。

### 存什么

`snapshot()` 用一个临时的 `GIT_INDEX_FILE`，加上 `git update-index --add --stdin` 和 `write-tree` 生成一棵 tree（`git-checkpoint.ts:142`、`:154`）；`createCheckpoint()` 用 `commit-tree` 生成一个没有 ref 指向的 commit（`:183`）。不碰 `HEAD`、分支、用户 index。

捕获范围是会话 cwd 所在的 worktree，再按 `scope` 限定：tracked 文件，加上没被 git ignore 的 untracked 文件。ignored 文件、依赖目录、疑似密钥的 untracked 文件（`.env`、`.pem`、`node_modules` 等）不捕获（`:28`、`:52`、`:481`）。会话条目字段见 `session-format.md:190`。

### anchorId 是什么

`appendGitCheckpointEntry()`（`git-rewind.ts:120`）先记住当前 leaf，追加 checkpoint entry，再把 leaf 恢复回去。于是 checkpoint 成了 leaf 的“侧子节点”，不会进对话链。查找某个位置的文件状态时，沿着分支往上找最近的 anchor，再取这个 anchor 最新的 checkpoint（`:572` 的 `findPositionCheckpoint`）。

### `/tree` 怎么恢复文件

1. `agent-session.ts:5359` 在切换 leaf 之前调用 `beforeTreeNavigation()`：先快照当前工作区，找到目标位置的 checkpoint，算两棵树差异。
2. 交互式 UI 会列出 `M/A/D` 路径和“未归属修改”，让你选“恢复并导航 / 只导航 / 取消”。
3. 切换 leaf 后，`afterTreeNavigation()`（`git-rewind.ts:214`）再快照一次；如果等你确认期间工作区又变了，就放弃恢复并提示（`:223`）。
4. 否则 `restoreTree()` 只写/删“这两棵树里捕获过的文件”（`git-checkpoint.ts:278`），ignored 文件和范围外的文件不动。恢复完再快照一次，和目标树一致才算成功；不一致提示“只恢复了一部分”。
5. 最后把这个位置关联到实际的文件树（`git-rewind.ts:253`）。

### 什么情况会提示“无法归属的修改”

`findUnattributedChanges()`（`git-rewind.ts:454`）以当前 leaf 的 checkpoint 为基线，找“恢复会覆盖或删除、但不是本次会话 write/bash 造成的”路径。本次会话允许的写入会记在 `attributedWrites` 里（`:258`、`:313`）。同目录里别的会话改了、或者用户自己手改了，就会出现在确认框里。

它只是**提前告诉你**“这些路径会被覆盖”，不是硬阻止。你选恢复就会覆盖；选取消文件不动；选只导航文件保持原样，只是把新位置关联到当前文件树。

### HEAD 和 index 会不会变

不会。测试 `git-file-rewind.test.ts:134` 和 `:180` 在快照、恢复前后比较 HEAD、分支、refs、`write-tree` 和 staged diff，结果完全一致。

### 非 git 和非交互

非 git（或者没装 git）只提示一次“文件回溯不可用”，然后继续进行纯对话导航（`git-rewind.ts:410`）。没有 UI 时只导航、不恢复（`:194`）。

## 七、子 agent（`task`）

第一轮的子 agent 像一个只能翻资料的实习生：只有 read/grep/find/ls，跑不了 `git log`，也跑不了测试，永远用父模型，不能改代码。第二轮按“**后果关死就不问人**”的思路给了它三样东西：一台改动全部丢弃的电脑（只读 shell）、按活儿派人和按金额的预算、一份能改的复印件（worktree）。

### 怎么创建的

内置扩展 `delegate` 注册一个 `task` 工具，默认不激活（`delegate/index.ts:20`、`:32`）。用它要显式开：`--tools task`、`defaultTools`，或者 `setActiveToolsByName()`（`docs/subagents.md:8`）。

每次执行 `task`：`prepareTasks()` 先校验每个任务的 goal、scope、stop、数量，以及第二轮新增的 `tier`、`mode`、`costUsd`（`schema.ts:48`、`:54`、`:60`）。然后每个任务由 `DelegateSession` 创建一个全新的内存 `Agent`，`messages: []`，系统提示只说明任务本身。它不创建子 `SessionManager`，所以没有子 JSONL 文件。

工具按模式给（`session.ts:107`）：

| 模式 | 文件工具 | shell |
|---|---|---|
| `read-only`（默认） | read/grep/find/ls 的 scope 包装版 | 有沙箱时多一个 `bash`，permit 是 `readOnly`（改动全丢、不联网、主目录盖住） |
| `worktree` | 再加 write/edit，都以 worktree 为根 | 有沙箱时多一个 `bash`，permit 是 `offline`（只有 worktree 可写、不联网） |

shell 是会话自己造的（`agent-session.ts:1584` 的 `_createReadOnlyShell`、`:1602` 的 `_createWorktreeShell`），扩展只能通过 `ctx.readOnlyShell()` / `ctx.worktreeShell(root)` 拿到（`extensions/types.ts:467`、`:473`），会话按对象身份认出它。Windows 没有沙箱，就不给 shell，worktree 任务直接失败。

### 子 agent 的调用怎么审批（第二轮）

子 agent 的每次调用仍然走 `runWithParent`，经过父会话的策略和钩子。会话在 `_runWithParent` 的 before 钩子里给这次调用打一个“边界”标记（`ChildCallBound`，`agent-session.ts:373`、`:1105`）：用的是会话发的只读 shell，还是绑定了某个 worktree。带标记的调用：

- 策略要求确认时，交给 `childCallDecision()`（`:1348`、`:5856`）。只造成写入的四条规则直接放行，事件里记 `approval: { kind: "read-only" }` 或 `{ kind: "worktree" }`；这四条是 `shell.unknown-intent`、`delete`、`git.destructive`、`privilege.mode`（`CHILD_WRITE_RULES`，`:380`）。只读 shell 的写入反正会丢，worktree 的写入只落在复印件里。
- 其他确认（联网、凭据、工作区外路径）立刻拒绝，交互模式下也不弹窗：批准了，这个 shell 也给不了网络和凭据，问了白问。原因写着“没有网络、凭据、工作区外路径，也没人可问”。
- 不触发 `pre_tool_write` / `pre_tool_may_write`，所以不拍 checkpoint、不记文件效果（`:1804`）。只读 shell 什么都留不下；worktree 的改动不在父工作区。否则每次 bash 都会给大仓库拍一次快照，非 git 目录还会记成 `unknown`，把所有已验证的事实标成过期。

worktree 任务的调用另走 `_decideWorktreeCall()`（`:1621`）：
- 路径以 worktree 为基准解析；
- 真实路径（跟过符号链接）离开 worktree 就拒绝，包括经链接进来的 `node_modules` 写回父工作区；
- 其余用以 worktree 为工作区的默认策略判；
- 会话自己的策略说拒绝的，照样拒绝；
- 绑定了 worktree 的子 agent 只能用会话为同一个 worktree 发的 shell，换一个 shell 一律拒绝。

### 预算怎么限制

默认 60,000 token（输入+输出）、20 次工具调用、60 秒；第二轮加了金额（`costUsd`）。单次请求只能调低，调高会被夹回默认值（`limits.ts:99`）。

- token、金额：每轮结束累加 usage 后判断（`session.ts:254`）。金额按模型标价算，没标价的模型算 0。
- 工具次数：在子 agent 自己的 `beforeToolCall` 里计数，排在父策略之前（`session.ts:124`），所以 shell 调用、被父策略拒绝的调用都算。代价是超预算被拒的那次调用不会出现在 `nestedCalls` 里。
- 时间：用 `setTimeout` 中断 `Agent`。
- token、工具次数或金额耗尽：下一轮把 tools 清空，并塞一条隐藏提示，让子 agent 直接写部分报告。
- 时间耗尽：直接结束，返回 `partial` + `time`。

一个 `task` 调用最多 4 个任务；整个会话共享 2 个并发槽，后面的排队。

### 按档位选模型、按金额设上限（第二轮）

- **只让父 agent 选档位，不让它填模型名**（`models.ts:12`、`:39`）：`default` 用父模型，`fast` 用设置 `delegate.fastModel`（`settings-schema.ts:262`）。原因是模型可能填一个不存在或者更贵的模型。
- **便宜模型用不了就退回父模型**：没设置、找不到、没有凭据时，任务照常跑，结果里带 `modelNote` 写明原因。思考级别降到那个模型支持的档位。
- **两层金额上限**：`delegate.maxCostPerTask` 管每个任务，任务的 `costUsd` 只能更低；`delegate.maxCostPerSession` 管整个会话，从所有分支的 `kind: "subagent"` usage 里累加（`index.ts:115`），花掉的钱就是花掉了。额度用完后，新任务直接失败（`stopReason: "cost"`），一个请求也不发（`runner.ts:118`）。两个任务同时跑，合起来可能超出总额，最多超出各自领到的额度。

### 临时网络错误会重试（第二轮）

benchmark 跑出来过一次 TLS 连接被重置，子任务直接失败了，而父会话遇到同样的错误会自动重试。现在子 agent 用父会话同一套判断（`isRetryableAssistantError`，上下文溢出除外）和同一组 `retry` 设置（`index.ts:51`）：丢掉失败的那次回复，按退避等待，再 `continue()`（`session.ts:182`）。等完会超出时间预算的不等；父取消或超时会打断等待；`retry.enabled: false` 时不重试。`401` 这类永久错误不重试。

### 在 worktree 里改代码（第二轮）

`mode: "worktree"` 的流程（`runner.ts:132`、`worktree.ts`）：

1. 给当前工作区拍一个 checkpoint（含父 agent 还没提交的改动），用它建一个 detached worktree，放在临时目录（`worktree.ts:49`）。建的时候设 `core.hooksPath=/dev/null`（`:58`），否则仓库里的 post-checkout 钩子会在沙箱外运行。
2. 父工作区的 `node_modules`、`.venv` 以链接接进去（`:43`），测试不用联网重装。
3. 子 agent 在复印件里读、写、跑离线 shell。
4. 结束后 `collectTaskChanges()`（`:86`）先删掉这些链接，再 `git add -A`，对 checkpoint 生成二进制 patch，存到临时文件。先删链接，是因为父仓库的 `.gitignore` 通常忽略 `node_modules`，链接还在的话 `git add` 会报错，patch 就丢了。这个 bug 是 benchmark 发现的。
5. 删掉 worktree（`:105`），不论成功失败。

**为什么子 agent 不 commit**：commit 要写主仓库的 `.git/objects` 和 refs，正是现有只读保护不让碰的地方；交 patch 也更方便审。结果里列出改动的文件和 patch 路径，提示父 agent 先读 patch，再用 `git -C <仓库根> apply <patch>` 应用（`report.ts:213`、`:222`）。

### 取消怎么传播

父会话的 `AbortSignal` 被监听，一触发就 `agent.abort()`，也会打断重试等待。还在排队的任务会被移出队列并返回 `cancelled`。父取消后，任务返回 `cancelled`，已经写出的文字保留成结论（测试 `agent-session-delegate.test.ts:580`）。

### scope 限制

每个文件工具调用先在 `authorize()`（`session.ts:220`）里规范化路径，字面路径和解析符号链接后的真实路径都检查（`limits.ts:122`）。越界就返回工具错误，并记进 `unchecked`。搜索/列表不带路径时默认从 scope 根开始。这是第二道限制：父策略就算允许，越界也还是会被拒。shell 不受 scope 限制，它从工作区根开始跑：scope 引导它，沙箱兜住它。

### 结果怎么回父会话

`TaskResult` 写进 `task` 工具结果的 `details.tasks`，同时渲染成文字，包括 status、stopReason、conclusion、evidencePaths、openQuestions、unchecked、budget、usage、model，第二轮又加了 `tier`、`modelNote`、`mode` 和 worktree 任务的 `changes`（`report.ts`）。`stopReason` 多了 `cost`（`report.ts:18`）。子 agent 如果没按 `<report>` 格式回答，就拿全文当结论，并在 `openQuestions` 里记一笔；便宜模型更常这样，正好被这个兜底接住。父提示会明确说：结果是输入，不是已证事实。

### usage 怎么记、为什么子消息不进父 transcript

每个子任务的 usage 由 assistant 消息求和。只要发过请求，就通过 `pi.appendUsage` 写一条 `kind: "subagent"` 的 usage entry，记的是实际用的模型（fast 档就是那个便宜模型），`note` 是 `trace <session id> task <index> <status>`。它计入会话统计和会话金额上限，但不进 LLM 上下文（`session-format.md:120`）。

子 agent 的调用在 `_runWithParent` 里用 `recordAgentCall()` 写进父结果的 `nestedCalls`，带 `agentId`（比如 `task-1`）、状态、耗时和大小受限的参数。父策略在调用前拒绝的子调用、超预算被拒的调用都没有 nested 记录；scope 拒绝发生在子工具内部，会作为错误记录。

子 agent 有自己的 messages 和系统提示，只把结构化结论交给父。这正是委托的意义：中间搜索和日志内容大到不值得塞进父上下文。代价是父拿到的是有损摘要，需要按证据路径复核。测试 `agent-session-delegate.test.ts:365` 验证父 transcript 里没有子 agent 的系统提示。

### 怎么验证：自建 benchmark（第二轮）

两层，都在 `packages/coding-agent/test/` 下，作为独立脚本手动跑，不进测试套件：

**第一层，机制**（`delegate-bench.ts`，不调模型，用真实 bwrap 和 faux 模型）：`node --conditions=source test/delegate-bench.ts`。结果 30/30 通过：
- 隔离：只读 shell 改文件、`rm -rf`、`git checkout` 后主机文件不变；联网、读 `~/.ssh`、读 `~/.npmrc`、拿 `GITHUB_TOKEN`、`ls ..` 全部拿不到（假主目录里埋了秘密字符串，输出里一个都没出现）；经两层符号链接装的工具能跑；worktree 能看到未提交改动、patch 能干净应用、越界写和联网被拦、不留残余 worktree。
- 开销（中位数）：

| 测什么 | 结果 |
|---|---|
| 一次 shell 调用：无沙箱 / 普通沙箱 / 只读 overlay / 离线 | 3.6 / 10.4 / 16.9 / 9.6 ms |
| 主目录工具查找 | 2.6 ms |
| worktree 建 + 收 patch + 删 | 1k 文件约 140 ms，10k 文件约 560 ms |

- 预算与路由：工具次数预算、档位路由和回退、会话金额上限都按设计生效。

**第二层，端到端**（`delegate-eval.ts`，真实模型 `third-party/gpt-6.2-sol`，每次新建一个带干扰项的小仓库）：`node --conditions=source test/delegate-eval.ts --runs 3 --max-cost 3`。三轮共约 $0.23（模型没配价格，按 OpenAI 目录价估）：

| 配置 | 任务 | 通过 | 中位 token | 中位耗时 |
|---|---|---|---|---|
| 只读，无 shell | 查提交历史 | 2/3 | 15,349 | 48.9s |
| 只读，有 shell | 查提交历史 | 3/3 | 3,115 | 13.8s |
| 只读，无 shell / 有 shell | 报告失败的测试 | 3/3 / 3/3 | 8,986 / 10,028 | 41s / 22.8s |
| worktree | 修 bug（应用 patch 后跑测试） | 3/3 | 12,685 | 29.6s |

shell 主要省钱、省时间：查历史的费用约降到 1/3.4，用时约降到 1/3.5。“报告失败的测试”这题没 shell 也能靠读代码推出来，区分度不够，以后要换更难的题。

## 八、关键契约与风险

### 模块依赖顺序

1. **安全审批先落地**：定义 `ToolPolicy`、`ToolCapabilityQuery`、`ToolPolicyDecision`、`pre_tool_*`、`ToolExecutionPermit` 和 `runWithParent`（`extensions/types.ts:1434`、`:406`）。
2. **文件回溯**：依赖 `pre_tool_write` / `pre_tool_may_write`，以及 leaf 切换前后的调用点（`git-rewind.ts:491`）。
3. **子 agent**：依赖 `runWithParent` 和统一策略。第二轮又依赖沙箱的 `readOnly`/`offline` 通行证、会话发的 shell、checkpoint 的 `GitCheckpointStore`（worktree 从它拍的快照建）和 `runGit`（`git-checkpoint.ts` 里改成了导出）。
4. **记忆**：依赖策略/审批之后的 after 钩子、`file-effects`，以及 checkpoint 提供的 shell 实测路径（`agent-session.ts:1684`）。

`harness-rework/team-workflow.md:7` 记录了同样的合并顺序。

### 哪些行为只能靠测试保证

- 决策强弱、规则名稳定、审批目标边界：`tool-policy.test.ts`、`approval-rules.test.ts`。
- 被拒调用不执行、非交互默认拒绝、permit 只对一次调用生效：`agent-session-safety-approval.test.ts:144`、`:791`、`:887`。
- 沙箱自动放行的条件和边界（只放行两类规则、已保存规则优先、扩展注册的 bash 不算、关掉设置就恢复询问）、人批准才给凭据、全局安装的弹窗和可写目录：`agent-session-safety-approval.test.ts:906` 到 `:1063`。
- “本次会话不再询问”和保存到项目/全局：`agent-session-safety-approval.test.ts:232`；拦截主机当场询问（同一主机只问一次、没人可问就拒绝、会话销毁后取消）和弹窗里的 AI 理由：`:1108`、`:1149`。
- 弹窗文本（中英文、风险分档、理由压成一行防伪造、选项范围描述）：`approval-summary.test.ts`。
- 快照兜底：哪些路径算“找不回”、会话范围外不算覆盖、在真实 git 仓库里删可撤销的文件直接执行、删被忽略的 `.env` 照样问、带联网的整行照样问：`git-file-rewind.test.ts:608`；策略什么时候附 `undo`：`tool-policy.test.ts`。
- 全局安装的识别：`tool-policy.test.ts`；问包管理器要目录（从主目录问）：`global-install-paths.test.ts`。
- 凭据变量过滤、包缓存重定向、代理变量：`sandbox-env.test.ts`；代理的白名单、端口判断和当场询问：`sandbox-proxy.test.ts`。
- 沙箱参数和平台降级：`tool-sandbox.test.ts` 主要用假的 bwrap / sandbox-exec 检查参数（包括凭据文件遮挡，`:399`）。另有一个在真实 bwrap + socat 上跑的用例（`:475`，机器上没有这些工具就跳过）：经代理访问不在白名单的主机得到 403、缓存目录可写、只读路径写不进、Pi 的 `auth.json` 读出来是空的。macOS 的规则只做了参数检查，没有真机验证。
- checkpoint 不碰 HEAD/index、untracked/可执行位/symlink/ignored 的恢复：`git-file-rewind.test.ts:134`、`:180`。
- 恢复前工作区又变了、未归属修改提示：`:312`、`:337`。
- 记忆过期的四个触发时机（工具后、外部修改后、`/tree` 恢复后、旧快照随分支回退）：`memory-integration.test.ts:86`、`:119`、`:399`。
- 子 agent 的预算/取消/并发/usage/序列化：`agent-session-delegate.test.ts` 前半部分。
- （第二轮）档位路由和回退、单任务与会话金额上限、临时错误重试与永久错误不重试：`agent-session-delegate.test.ts:886` 起；worktree 任务（未提交改动可见、patch、越界拒绝、无沙箱失败、`.gitignore` 忽略 `node_modules` 时仍拿到 patch）：`:1028` 起（回归用例 `:1137`）；只读 shell（审批放行规则、拒绝不弹窗、不拍 checkpoint、预算计数）：`:1203` 起。
- （第二轮）只读/离线 permit 的 bwrap 和 sandbox-exec 参数：`tool-sandbox.test.ts:480`；真实 bwrap 上的临时写入层（沙箱里改得动、主机不变）：`:594`（没有 bwrap 就跳过）；主目录工具的链接解析：`sandbox-home-tools.test.ts`；`echo`/`printf` 不当路径：`tool-policy.test.ts:130`。
- （第二轮）端到端行为：两个 benchmark 脚本（第七节最后），手动运行，不进测试套件。

### 还没覆盖或覆盖不全的地方

- **shell 写入归因不精确**：checkpoint 只能在命令前后各快照一次再比对；非 git 目录没有实测路径，记忆只能记 `unknown`，并把所有已验证事实标成过期（`git-file-rewind.md:80`、`file-effects.ts:526`）。
- **非交互模式**：沙箱兜得住的两类调用、快照能撤销的删除和还原会自动放行，其余需要确认的操作在 `print`/`json` 等模式下一律拒绝，拦截主机也直接拒绝；脚本化使用必须显式给策略或保存规则（`security.md:21`）。
- **快照兜底的边界**：只在 git 仓库里生效；`rm a; rm b` 这种一行里有多个删除命令的照样会问（只认整行唯一的那条风险命令）；带通配符、变量的路径照样会问。
- **当场询问没有命令上下文**：代理是所有命令共用的，弹窗只能说“沙箱里的命令想连 X”，说不出是哪条命令。
- **弹窗只有中英文**：其他语言的系统显示英文。AI 理由是模型自己写的，只做了格式净化，内容真假需要人判断。
- **扩展仍在 Pi 进程内**：沙箱只包内置 bash/powershell，不约束扩展工具和 Pi 自身（`security.md:50`、`:53`）。Windows 只有策略，没有文件/进程边界（`security.md:47`）。
- **`!` 命令绕过审批**：用户在交互模式直接执行的 `!` 命令不走这套策略；它在沙箱里跑，带着用户的凭据（`security.md:51`）。
- **白名单不等于防外泄**：包仓库允许用攻击者自己的 token 上传；名字不像凭据的变量（比如 `DATABASE_URL` 里的密码）、Pi 没列出的凭据文件、项目里的 `.env` 仍然读得到（`security.md:43`）。
- **包缓存所有项目共用**：沙箱里的命令可以改缓存里的包，影响之后从缓存安装的其他项目。改成每个项目一份缓存能解决，代价是重复下载，暂未做。
- **没有 `.git` 的目录**：命令可以先 `git init` 再写钩子，只读保护管不到；要等用户之后在那里用 git 才会触发。
- **代理不转发到公司代理**：沙箱代理直连目标主机，不经过 `httpProxy`；内网环境下沙箱里的安装会失败。目前没有内网使用需求，暂未做。
- **全局安装的覆盖面**：Pi 不认识的包管理器（比如 `gem install`）或问不出安装目录时，批准了也装不上。
- **`.npmrc` 被挡的副作用**：写在 `~/.npmrc` 里的镜像源只对人批准的调用生效，自动放行的安装走默认仓库。
- **checkpoint 会被 gc 清掉**：没有 ref 保护，`git gc --prune` 后 `/tree` 会提示缺失并只导航（`session-format.md:203`、`git-file-rewind.md:75`）。每次 write/turn 都枚举范围文件写临时 index，大仓库有成本（`:76`）。LFS/filter 文件不保证还原（`:77`）。
- **无 UI 的 `/tree` 不恢复文件**：只导航（`git-file-rewind.md:101`）；确认期间工作区变了会放弃恢复（`git-rewind.ts:223`）。index 始终不动，所以恢复后 worktree 和暂存区可能对不上。
- **未归属修改只是提示**：不强制阻止；同一个 worktree 多个会话时没有跨进程锁（`git-file-rewind.md:104`）。
- **记忆只靠模型显式写**：不会从摘要自动提炼（`memory-system.md:50`）。过期检查在工具后、写入后、每次组提示前，不依赖文件监听；没有工具调用、也不发新请求时不会立刻发现变化。
- **指令冲突只看字面**：同义不同词、跨文件的结构性冲突检测不到（`context-instructions.ts:5`）。
- **子 agent 默认不激活、不能向用户提问**：需要审批又不在四条“只造成写入”规则里的子调用一律拒绝，交互模式也不弹窗。
- **（第二轮）应用 patch 没有强制人审**：父 agent 用 `git apply` 应用 worktree 的 patch 时走普通策略，多半会被沙箱或快照兜底自动放行，可以用 `/tree` 撤销，但默认不会停下来让人看 diff。要强制人审，需要再加一条规则。
- **（第二轮）只读 shell 的边界**：Linux 的临时写入层要求 bwrap 支持 `--tmp-overlay`，不支持时退回只读挂载，写缓存的测试会失败；macOS 只有真只读，并且只核对了生成的规则，没在真机上跑。shell 不受 scope 限制，能读整个工作区。没有单独的 CPU、内存、进程数限制，每次调用只受任务时间预算约束，两个并发任务同时跑测试会拖慢机器。
- **（第二轮）worktree 的边界**：只在 git 仓库里能用；被忽略的文件（`.env`、构建产物）不在复印件里，只有 `node_modules`、`.venv` 会以链接接进去；Windows 没有沙箱，不能用。
- **（第二轮）金额是估算**：按模型标价算，没标价的模型算 0；两个并发任务合起来可能超出会话上限，最多超出各自领到的额度。
- **子任务 usage 的关联信息在文本里**：`note` 里写着 trace、task、status，没有独立字段，读取方要解析文本（`session-format.md:120`）。

### 整体评价

这次改造的关键思路是：**一个入口、确定策略、真正的边界交给沙箱、记录只用于提示和复核**。在此基础上再加一条：**批准不扩权、或者能撤销，就不打扰人；真要问人，就问得让人看得懂**。只有当批准会真正放开权限（联网、写工作区外、用凭据、装到整台机器）或者造成找不回的后果时才问人；沙箱兜得住的、快照能找回的调用自动放行，没人看过的调用也拿不到凭据。问人时弹窗由固定模板生成大白话摘要，不让模型自己解释自己，模型给的理由只作为“未经核实”的参考。第二轮把同一个思路用到子 agent 上：不靠“问人”，靠“后果关死”。子 agent 能跑命令、跑测试、改代码，但只读 shell 的改动会被丢掉，worktree 的改动只落在复印件里，两者都不联网、拿不到主目录和凭据；真正落到用户代码上的那一步（应用 patch）留给父 agent。它没有把安全交给模型判断，也没有把文件状态混进 git 历史；同时明确承认 shell、扩展、平台沙箱、凭据过滤和子 agent 摘要这几处做不到完全精确，用测试和显式降级把边界固定住。
