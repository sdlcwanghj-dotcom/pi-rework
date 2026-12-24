# Subagents

Pi's built-in `delegate` extension provides the `task` tool. A task runs in a separate agent context, with its own system prompt, transcript, trace, and budgets, and returns a structured result to the parent.

A task has one of two modes:

- `read-only` (default): the child uses `read`, `grep`, `find`, and `ls`, and, where the platform has a shell sandbox, a `bash` that has no network and keeps no change (git history, `rg`, tests, type checks). It cannot change the workspace.
- `worktree`: the child works in a private git worktree of the workspace as it is now, with `read`, `grep`, `find`, `ls`, `write`, `edit`, and an offline `bash`. Its changes come back as a patch; nothing reaches the workspace until the parent or a person applies it. It needs a git repository and the shell sandbox.

## Activation

`task` is registered inactive. A session that has not activated it neither declares it to the model nor starts a child:

```bash
pi --tools task
pi --tools +task
```

The `defaultTools` setting accepts the same names:

```json
{ "defaultTools": ["task"] }
```

In the SDK, activate it after the extension is loaded:

```typescript
session.setActiveToolsByName([...session.getActiveToolNames(), "task"]);
```

SDK sessions do not load the CLI's built-in extensions. Add `createDelegateExtension()` to the resource loader's extension factories before activating `task`. The `<delegation>` system-prompt section is added only while `task` is active.

## When to delegate

Delegate only when at least one of these holds:

- Context isolation: the intermediate output is large (a repository-wide search, log analysis, or survey of many files), and the parent needs only the conclusion.
- True parallelism: two or more independent investigations can run at the same time.
- Capability isolation: a review or investigation should be unable to change the workspace.
- A self-contained change (`mode: "worktree"`) whose result the parent wants to review as one patch.

Do not delegate when:

- One or two files answer the question; read them directly.
- The steps are strictly ordered, or several steps need the same files; run them in order.
- The task needs a question to the user or an approval. A delegate cannot ask, so a call that needs approval is refused.
- Several worktree tasks would change the same files: their patches then conflict when applied.

## Task contract

Every task declares:

- `goal`: what the task must answer or establish.
- `scope`: `.` for the whole workspace, or one relative directory inside it. Absolute paths, `~`, and `..` segments are rejected. Symlinks are resolved, so a link inside the scope cannot reach outside it.
- `stop`: the evidence or point at which the task should stop and report.
- Optional `unchecked`: parts the parent already knows are out of scope.
- Optional `mode`: `read-only` (default) or `worktree`.
- Optional `tier`: `default` (the parent's model) or `fast` (see [Models and cost](#models-and-cost)).

Explicit file tool paths must stay inside the declared scope. A search, find, or list call without a path searches the scope root, not the whole workspace. A refused call is reported under `unchecked` in the result. The shell starts at the workspace root and is not held to the scope: the scope guides it, the sandbox bounds it.

## Budgets

Each task has three independent budgets:

| Budget | Default |
|---|---:|
| Tokens, input plus output of every request | 60,000 |
| Tool calls, including refused calls | 20 |
| Wall-clock time | 60 seconds |
| Cost (`costUsd`) | none, or the `delegate` cost settings |

A task request may lower any budget, never raise it. Values above the default are clamped to the default. Every tool call counts, shell calls and calls the parent's policy refuses included.

A request that fails with a transient provider error (a dropped connection, a 5xx, a rate limit) is repeated with the parent session's `retry` settings: the same number of attempts and the same backoff. A wait that would pass the time budget is not started, and a cancel ends it. Other errors, and every error with `retry.enabled: false`, fail the task.

One `task` call accepts at most four tasks. At most two tasks run at once across the session; further tasks wait for a slot. The limit is shared by all `task` calls in one session.

## Models and cost

A task names a tier, never a model id, so the parent model cannot pick an unknown or more expensive model:

- `default` runs on the parent's model and thinking level.
- `fast` runs on the `delegate.fastModel` setting (`provider/id`), with the parent's thinking level lowered to what that model supports. Use it for searches, surveys, and log reading. When the setting is unset, or names a model that is unknown or has no credentials, the task runs on the parent's model and its result carries `modelNote`.

Cost limits use the model's prices, so a model without prices costs nothing by them:

- `delegate.maxCostPerTask` caps every task; a task's `costUsd` may ask for less. A task over its cost budget stops like one over its token budget, with `stopReason: "cost"`.
- `delegate.maxCostPerSession` caps all tasks of a session together, counted from the session's `subagent` usage entries on every branch. A task gets what is left as its cost budget; a task that starts once nothing is left fails with `stopReason: "cost"` and sends no request. Two tasks running at once can together pass the limit by up to what each was given.

## Permissions

Delegates have no permission mode of their own. Every child tool call is wrapped with `ctx.runWithParent()`, which routes it through the parent session's tool policy, `pre_tool_execute`, `tool_call`, approval flow, and `tool_result` hooks. The call reports `source: "agent"` and its `agentId`; it never falls back to an implicit allow.

The read-only scope is a second restriction: even if the parent policy allows a call, it still fails when it leaves the task's declared scope. In a non-interactive parent, a child call of a file tool that requires confirmation is denied by the parent's normal rule.

The shell is the session's own (`ctx.readOnlyShell()` and `ctx.worktreeShell()` for extensions), and the session decides its calls without asking anyone:

- A confirmation whose only consequence is a write (`shell.unknown-intent`, `delete`, `git.destructive`, `privilege.mode`) runs: the read-only shell keeps no change, and a worktree shell changes only its worktree. It is recorded with approval `read-only` or `worktree`.
- Any other confirmation (network, credentials, paths outside the workspace) is refused at once, also in an interactive session.
- These calls take no checkpoint and record no file effects.

A worktree task's child runs with `runWithParent(agent, run, name, { worktree })`: every call it makes is decided by the default policy with the worktree as its workspace, a deny of the session's own policy still applies, a path whose real location leaves the worktree (through a link) is refused, and its only shell is the worktree shell of the same folder. The sandbox details are in [Security](security.md#delegate-shells-and-worktrees).

On platforms without a shell sandbox (Windows), read-only tasks have no shell and worktree tasks fail before they start.

## Worktree tasks

1. Pi takes a checkpoint of the workspace (tracked files and untracked files git does not ignore) and adds a detached worktree from it in a temporary folder, with git hooks off. The parent's uncommitted work is there; ignored files are not, except `node_modules` and `.venv`, which are linked from the parent read-only.
2. The child works there. Its shell has no network, so it cannot install dependencies.
3. When the child stops, for any reason, Pi stages its changes in the worktree's own index (the links excluded) and writes `git diff --binary` against the checkpoint to a temporary patch file. Then it removes the worktree.
4. The result's `changes` lists the changed paths with git's status letter, the patch file, the checkpoint commit, and the repository root. The parent reviews the patch and applies it with `git -C <root> apply <patch>`, which runs through the normal policy and checkpoint, or leaves it.

The patch applies cleanly while the files it changes are as they were at the checkpoint; if the parent changed them in the meantime, `git apply` refuses and says where.

## Results

`task` returns one result per task in `details.tasks` and renders the same fields into the tool content:

- `status`: `completed`, `partial`, `cancelled`, or `failed`.
- `stopReason`: `tokens`, `toolCalls`, `time`, `cost`, `cancelled`, or `error`, when applicable.
- `conclusion`, `evidencePaths`, `openQuestions`, and `unchecked`.
- `budget`, `usage`, `model`, `tier`, `mode`, `goal`, `scope`, and `index`.
- `modelNote` when a `fast` task fell back to the parent's model, and `changes` for a worktree task.

The shape is stable across statuses and survives JSON serialization. A result that ignores the requested report format falls back to the final answer text and records that the format was missing.

A result is input, not evidence. Verify important claims by reading the evidence paths yourself.

## Cancellation and partial results

Aborting the parent aborts its children. A child stops issuing new tool calls, keeps the context it already has, and returns `cancelled` with any partial answer. Tasks waiting for a concurrency slot are cancelled without starting.

Exhausting the token, tool-call, or cost budget disables further tools but still lets the child write its partial report. Exhausting the time budget aborts the child and returns `partial` with `stopReason: "time"`. A timeout or budget stop does not leave the parent session in a cancelled state; the next prompt runs normally.

## Session and records

A delegate uses a fresh in-memory `Agent`, not a separate `SessionManager`, so it writes no child JSONL file. The parent session stores only the `task` tool call and its result.

- Child calls are recorded in the parent result's `nestedCalls`, with their `agentId`, status, duration, and bounded arguments. A call the parent policy blocks before execution, or the tool-call budget refuses, has no record; a call refused by the task's scope appears as an error record because the scope check runs inside the child tool.
- Child usage is appended to the parent session as a `subagent` usage entry. Its fields are `kind: "subagent"`, the child `provider` and `model`, the combined child `usage`, and a `note` of the form `trace <session id> task <index> <status>`. The index matches `details.tasks[].index`; `status` is `completed`, `partial`, `cancelled`, or `failed`. There is no separate task field.
- Child messages, including its system prompt, task brief, and read results, do not enter the parent transcript.
- The parent's trace is shared with the child and appears in the brief, budget notices, and result rendering.
