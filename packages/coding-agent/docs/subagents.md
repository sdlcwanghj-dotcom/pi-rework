# Subagents

Pi's built-in `delegate` extension provides the `task` tool. A task runs in a separate agent context, with its own system prompt, transcript, trace, and budgets, and returns a structured result to the parent. It is read-only: the child can use `read`, `grep`, `find`, and `ls`, and nothing else.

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

Do not delegate when:

- One or two files answer the question; read them directly.
- The steps are strictly ordered, or several steps need the same files; run them in order.
- The task needs a question to the user or an approval. A delegate cannot ask, so a call that needs approval is refused.
- Several workers would write the same workspace. Delegates are read-only and never write.

## Task contract

Every task declares:

- `goal`: what the task must answer or establish.
- `scope`: `.` for the whole workspace, or one relative directory inside it. Absolute paths, `~`, and `..` segments are rejected. Symlinks are resolved, so a link inside the scope cannot reach outside it.
- `stop`: the evidence or point at which the task should stop and report.
- Optional `unchecked`: parts the parent already knows are out of scope.

Explicit tool paths must stay inside the declared scope. A search, find, or list call without a path searches the scope root, not the whole workspace. A refused call is reported under `unchecked` in the result.

## Budgets

Each task has three independent budgets:

| Budget | Default |
|---|---:|
| Tokens, input plus output of every request | 60,000 |
| Tool calls, including refused calls | 20 |
| Wall-clock time | 60 seconds |

A task request may lower any budget, never raise it. Values above the default are clamped to the default.

One `task` call accepts at most four tasks. At most two tasks run at once across the session; further tasks wait for a slot. The limit is shared by all `task` calls in one session.

## Permissions

Delegates have no permission mode of their own. Every child tool call is wrapped with `ctx.runWithParent()`, which routes it through the parent session's tool policy, `pre_tool_execute`, `tool_call`, approval flow, and `tool_result` hooks. The call reports `source: "agent"` and its `agentId`; it never falls back to an implicit allow.

The read-only scope is a second restriction: even if the parent policy allows a call, it still fails when it leaves the task's declared scope. In a non-interactive parent, a child call that requires confirmation is denied by the parent's normal rule.

## Results

`task` returns one result per task in `details.tasks` and renders the same fields into the tool content:

- `status`: `completed`, `partial`, `cancelled`, or `failed`.
- `stopReason`: `tokens`, `toolCalls`, `time`, `cancelled`, or `error`, when applicable.
- `conclusion`, `evidencePaths`, `openQuestions`, and `unchecked`.
- `budget`, `usage`, `model`, `goal`, `scope`, and `index`.

The shape is stable across statuses and survives JSON serialization. A result that ignores the requested report format falls back to the final answer text and records that the format was missing.

A result is input, not evidence. Verify important claims by reading the evidence paths yourself.

## Cancellation and partial results

Aborting the parent aborts its children. A child stops issuing new tool calls, keeps the context it already has, and returns `cancelled` with any partial answer. Tasks waiting for a concurrency slot are cancelled without starting.

Exhausting the token or tool-call budget disables further tools but still lets the child write its partial report. Exhausting the time budget aborts the child and returns `partial` with `stopReason: "time"`. A timeout or budget stop does not leave the parent session in a cancelled state; the next prompt runs normally.

## Session and records

A delegate uses a fresh in-memory `Agent`, not a separate `SessionManager`, so it writes no child JSONL file. The parent session stores only the `task` tool call and its result.

- Child calls are recorded in the parent result's `nestedCalls`, with their `agentId`, status, duration, and bounded arguments. A call the parent policy blocks before execution has no record; a call refused by the task's scope appears as an error record because the scope check runs inside the child tool.
- Child usage is appended to the parent session as a `subagent` usage entry. Its fields are `kind: "subagent"`, the child `provider` and `model`, the combined child `usage`, and a `note` of the form `trace <session id> task <index> <status>`. The index matches `details.tasks[].index`; `status` is `completed`, `partial`, `cancelled`, or `failed`. There is no separate task field.
- Child messages, including its system prompt, task brief, and read results, do not enter the parent transcript.
- The parent's trace is shared with the child and appears in the brief, budget notices, and result rendering.
