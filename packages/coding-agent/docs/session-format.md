# Session File Format

Sessions are stored as JSONL (JSON Lines) files. Each line is a JSON object with a `type` field. Session entries form a tree structure via `id`/`parentId` fields, enabling in-place branching without creating new files.

For programmatic creation, persistence, and tree navigation, see the [`SessionManager` API](sdk.md#sessionmanager-api).


## File Location

```
~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl
```

By default, `<session-id>` is a UUID. Callers can supply a custom ID through the SDK or `--session-id`. For `<path>`, Pi removes the leading path separator and replaces `/`, `\\`, and `:` with `-`.

## Deleting Sessions

Sessions can be removed by deleting their `.jsonl` files under `~/.pi/agent/sessions/`.

Pi also supports deleting sessions interactively from `/resume` (select a session and press `Ctrl+D`, then confirm). When available, pi uses the `trash` CLI to avoid permanent deletion.

## Session Version

Sessions have a version field in the header:

- **Version 1**: Linear entry sequence (legacy, auto-migrated on load)
- **Version 2**: Tree structure with `id`/`parentId` linking
- **Version 3**: Renamed `hookMessage` role to `custom` (extensions unification)

Existing sessions are automatically migrated to the current version (v3) when loaded.

## Source Files

Source on GitHub ([pi](https://github.com/earendil-works/pi)):
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) - Session entry types and SessionManager
- [Message Types](message-types.md) - Shared message and content-block reference
- [`packages/coding-agent/src/core/messages.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/messages.ts) - Extended message types
- [`packages/ai/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts) - Base message and content-block types
- [`packages/agent/src/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/agent/src/types.ts) - Extensible `AgentMessage` union

For TypeScript definitions in your project, inspect `node_modules/@earendil-works/pi-coding-agent/dist/` and `node_modules/@earendil-works/pi-ai/dist/`.

## Messages

A `message` entry stores an [`AgentMessage`](message-types.md). Message content blocks, roles, usage, and message timestamps are defined in [Message Types](message-types.md).

Session entry timestamps are ISO 8601 strings. The nested message timestamp is a Unix timestamp in milliseconds.

## Entry Base

All entries (except `SessionHeader`) extend `SessionEntryBase`:

```typescript
interface SessionEntryBase {
  type: string;
  id: string;           // Usually an 8-char hex ID; may fall back to a full UUID
  parentId: string | null;  // Parent entry ID (null for a root entry)
  timestamp: string;    // ISO timestamp
}
```

## Entry Types

### SessionHeader

First line of the file. Metadata only, not part of the tree (no `id`/`parentId`).

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project"}
```

For sessions with a parent (created via `/fork`, `/clone`, or `newSession({ parentSession })`):

```json
{"type":"session","version":3,"id":"uuid","timestamp":"2024-12-03T14:00:00.000Z","cwd":"/path/to/project","parentSession":"/path/to/original/session.jsonl"}
```

### SessionMessageEntry

A message in the conversation. The `message` field contains an `AgentMessage`. System messages carry the prompt and tool loadout: the first request of a session persists one with every prompt section and tool declaration, and later changes persist as system messages that patch `sections` by name (`null` removes one) and list `toolsAdded`/`toolsRemoved`. Replaying them in order yields the current prompt and tools; there is no separate prompt state entry.

```json
{"type":"message","id":"a0b1c2d3","parentId":null,"timestamp":"2024-12-03T14:00:00.000Z","message":{"role":"system","content":"","sections":{"preamble":"You are an expert coding assistant...","tools":"<tools>\n- read: ...\n</tools>","cwd":"/project"},"toolsAdded":[{"name":"read","description":"...","parameters":{}}],"timestamp":1733234400000}}
{"type":"message","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:04:00.000Z","message":{"role":"system","content":"","sections":{"skills":"<skills>...</skills>"},"toolsRemoved":[{"name":"write"}],"timestamp":1733234640000}}
```

Sessions created before system messages existed have no leading system message; the first request declares the current prompt as a later system message, which replays the same way.

```json
{"type":"message","id":"a1b2c3d4","parentId":"prev1234","timestamp":"2024-12-03T14:00:01.000Z","message":{"role":"user","content":"Hello","timestamp":1733234401000}}
{"type":"message","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:00:02.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Hi!"}],"api":"anthropic-messages","provider":"anthropic","model":"claude-sonnet-4-5","usage":{...},"stopReason":"stop","timestamp":1733234402000}}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"2024-12-03T14:00:03.000Z","message":{"role":"toolResult","toolCallId":"call_123","toolName":"bash","content":[{"type":"text","text":"output"}],"isError":false,"timestamp":1733234403000}}
```

Assistant messages name the model that produced them. Newer messages also record `thinkingLevel`, the Pi thinking level requested for that response.

### ModelChangeEntry

Emitted when the user switches models mid-session. The latest entry is the selected model, which may be a [virtual model](virtual-models.md); assistant messages then name the physical model that answered.

```json
{"type":"model_change","id":"d4e5f6g7","parentId":"c3d4e5f6","timestamp":"2024-12-03T14:05:00.000Z","provider":"openai","modelId":"gpt-4o"}
```

### ThinkingLevelChangeEntry

Emitted when the user changes the thinking/reasoning level.

```json
{"type":"thinking_level_change","id":"e5f6g7h8","parentId":"d4e5f6g7","timestamp":"2024-12-03T14:06:00.000Z","thinkingLevel":"high"}
```

### UsageEntry

Records model-attributed usage that is not an assistant message and does not participate in LLM context. `kind` is an arbitrary string identifying the operation; for example, cache warming uses `"cache_warm"` and a read-only task delegate uses `"subagent"`. Extensions write usage entries with [`pi.appendUsage()`](extensions.md#piappendusagerecord).

```json
{"type":"usage","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:08:00.000Z","kind":"cache_warm","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":0,"output":0,"cacheRead":50000,"cacheWrite":0,"totalTokens":50000,"cost":{"input":0,"output":0,"cacheRead":0.015,"cacheWrite":0,"total":0.015}}}
```

Fields:
- `kind`: the operation that produced the usage. It is not a closed union; readers must accept kinds they do not know.
- `provider`, `model`: the model that produced the usage.
- `usage`: token counts and cost for that operation.
- `note`: optional human-readable qualifier. For `subagent` entries it is `trace <session id> task <index> <status>`, where `index` matches `details.tasks[].index` in the parent `task` result and `status` is `completed`, `partial`, `cancelled`, or `failed`.

```json
{"type":"usage","id":"g7h8i9j0","parentId":"f6g7h8i9","timestamp":"2024-12-03T14:09:00.000Z","kind":"subagent","provider":"anthropic","model":"claude-sonnet-4-5","usage":{"input":1200,"output":300,"cacheRead":0,"cacheWrite":0,"totalTokens":1500,"cost":{"input":0.0036,"output":0.0045,"cacheRead":0,"cacheWrite":0,"total":0.0081}},"note":"trace session-123 task 1 completed"}
```

Usage entries contribute to session token and cost totals. Pi hides them from the conversation tree. Consumers should treat unknown `kind` values as normal usage rather than rejecting them.

### CompactionEntry

Created when context is compacted. Stores a summary of earlier messages and a complete system prompt/tool checkpoint.

```json
{"type":"compaction","id":"f6g7h8i9","parentId":"e5f6g7h8","timestamp":"2024-12-03T14:10:00.000Z","summary":"User discussed X, Y, Z...","firstKeptEntryId":"c3d4e5f6","tokensBefore":50000,"systemMessage":{"role":"system","content":"You are a coding assistant.","toolsAdded":[],"timestamp":1733235000000}}
```

`firstKeptEntryId` is required. It identifies the first entry retained from before the compaction entry. When rebuilding context, Pi replaces older summarized entries with the compaction summary and keeps the range beginning at this entry. A retain-none compaction stores its own ID in this field, so no preceding entries are retained.

Optional fields:
- `systemMessage`: The replayed prompt sections and tool declarations at the compaction boundary; it becomes the leading system message of the compacted context, and system messages among the kept entries are dropped in its favor. It is absent on older session entries.
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: Implementation-specific data (e.g., `{ readFiles: string[], modifiedFiles: string[], unknownFiles?: string[] }` for default, or custom data for extensions)
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)
- `reason`: Why compaction ran: `manual` (`/compact`), `threshold`, or `overflow`
- `elapsedMs`: Wall-clock time spent generating the summary, including retries

### ContextEditEntry

Append-only edit of one earlier context-producing entry. It changes only future model context; the target entry and its metadata remain unchanged in raw history, UI, exports, and session accounting.

```json
{"type":"context_edit","id":"g6h7i8j9","parentId":"f6g7h8i9","timestamp":"2024-12-03T14:11:00.000Z","targetId":"c3d4e5f6","replacement":null}
```

Targets may be user, assistant, tool-result, or custom-message entries. `replacement: null` omits the target from model context. A non-null `replacement` replaces only the target message content. String replacements for assistant and tool-result entries are normalized to one text block because those roles require content arrays. If several edits target the same entry, the latest edit on the active branch wins. Edits are branch-relative: navigating to a point before the edit reveals the target's original contribution again.

### BranchSummaryEntry

Created when switching branches via `/tree` with an LLM generated summary of the left branch up to the common ancestor. Captures context from the abandoned path.

```json
{"type":"branch_summary","id":"g7h8i9j0","parentId":"a1b2c3d4","timestamp":"2024-12-03T14:15:00.000Z","fromId":"f6g7h8i9","summary":"Branch explored approach A..."}
```

`parentId` is the entry from which the new branch continues. `fromId` is the previous leaf whose abandoned path was summarized.

Optional fields:
- `usage`: LLM usage from generating the summary; included in session token and cost totals
- `details`: File tracking data (`{ readFiles: string[], modifiedFiles: string[] }`) for default, or custom data for extensions
- `fromHook`: `true` if generated by an extension, `false`/`undefined` if pi-generated (legacy field name)

### CustomEntry

Extension state persistence. Does NOT participate in LLM context.

```json
{"type":"custom","id":"h8i9j0k1","parentId":"g7h8i9j0","timestamp":"2024-12-03T14:20:00.000Z","customType":"my-extension","data":{"count":42}}
```

Use `customType` to identify your extension's entries on reload. Interactive mode can render custom entries via `pi.registerEntryRenderer(customType, renderer)`, but they still do not participate in LLM context.

Pi stores [virtual model](virtual-models.md) router state as custom entries with `customType` `pi.virtual-model-state` and `data` `{ provider, modelId, state }`.

Pi stores git file-rewind checkpoints as custom entries with `customType` `pi.git-checkpoint`. `data` names the unreferenced checkpoint commit and its tree, the `HEAD` at creation, the creation time, the session entry the file state belongs to (`anchorId`), and the worktree root and session scope the checkpoint applies to:

```json
{"type":"custom","id":"m3n4o5p6","parentId":"l2m3n4o5","timestamp":"2024-12-03T14:36:00.000Z","customType":"pi.git-checkpoint","data":{"checkpoint":"0123456789abcdef0123456789abcdef01234567","tree":"89abcdef0123456789abcdef0123456789abcdef","baseHead":"fedcba9876543210fedcba9876543210fedcba98","createdAt":"2024-12-03T14:36:00.000Z","anchorId":"l2m3n4o5","worktree":"/project","scope":""}}
```

Checkpoint objects live only in the repository's object database. Pi creates no refs for them and does not move `HEAD`, the current branch, or the user's index.

Fields:
- `checkpoint`: unreferenced commit id holding the captured tree
- `tree`: captured tree id; two checkpoints with the same tree describe the same files
- `baseHead`: `HEAD` when the checkpoint was created, or `null` before the first commit
- `createdAt`: ISO 8601 creation time
- `anchorId`: the session entry whose file state this checkpoint records, or `null` before the first entry. Pi stores the checkpoint as a side child of the current leaf and keeps the conversation leaf unchanged; lookup follows this anchor back to the conversation entry.
- `worktree`, `scope`: the absolute worktree root and the session directory relative to it. A checkpoint is only used for the same worktree and scope.
- `landing`: `true` when `/tree` recorded the files it arrived with on an entry that already existed; otherwise absent

The first checkpoint of an entry holds its original files, the last one its latest files. If the first one is a `landing`, or the entry has none, the original files are those of the nearest ancestor with a checkpoint, as of the time the conversation continued from that ancestor.

Pi creates a checkpoint before each allowed `write`/`edit` call (including nested `ctx.executeTool()` and child-agent calls routed through the parent session), before each allowed shell call the policy does not classify as read-only, at idle turn starts and agent settlement, and when `/tree` leaves a workspace. Denied or non-interactive-confirmed calls never reach these hooks, so they create no checkpoint. A shell checkpoint covers the whole session scope because the files the command will write are not known in advance. After the command ends, Pi snapshots the workspace again and attributes the paths that changed to that call, so `pi.memory.file-effects` records the files the shell actually wrote instead of an "unknown effects" guess.

The checkpoint captures tracked files and untracked files that git does not ignore inside `scope`. Ignored paths, dependency directories, secret-looking untracked files, and files outside `scope` are not captured and are not overwritten or deleted on restore. One exception: before a restore, `/tree` also captures files that the destination checkpoint holds but git ignores now, since the restore overwrites them; secret-looking ones are left untouched instead. Checkpoints are unreferenced objects: a later `git gc --prune` can remove them, after which Pi reports the checkpoint as missing and only navigates.

File rewind and memory are separate records. A checkpoint is written before the file changes; `pi.memory.file-effects` is written after the tool call and marks affected verified facts stale. On `/tree`, Pi restores files after moving the leaf, refreshes verified facts, persists newly stale facts, and then emits `session_tree`, so listeners see the post-restore state. Memory snapshots are branch entries too: navigating can restore a fact snapshot from the target branch, so a fact stays verified when the restored file still matches its recorded fingerprint and becomes stale only when the target checkpoint differs from that fingerprint.
Pi stores structured task state and facts as `pi.memory.task` custom entries on the active branch. The newest valid entry is injected as the fixed `task_state` and `task_facts` sections, so compaction does not remove it. `data` is a snapshot with `version`, `updatedAt`, `task`, and `facts`. Each fact has a stable `id`, `statement`, `sources`, `status`, optional `verifiedBy`/`verifiedAt`, and optional `staleReason`. Sources record a project-relative path and, after verification, a `kind` and content or directory fingerprint used to detect later changes.

```json
{"type":"custom","id":"n4o5p6q7","parentId":"m3n4o5p6","timestamp":"2024-12-03T14:37:00.000Z","customType":"pi.memory.task","data":{"version":1,"updatedAt":"2024-12-03T14:37:00.000Z","task":{"goal":"Fix the parser","constraints":["Keep the public API"],"acceptance":["npm run check"],"blockers":[],"openQuestions":[]},"facts":[{"id":"f1","statement":"The parser rejects empty input","sources":[{"path":"src/parser.ts","kind":"file","fingerprint":"sha256:..."}],"status":"verified","verifiedBy":"read src/parser.ts","verifiedAt":"2024-12-03T14:37:00.000Z"}]}}
```

The `task_facts` section has a budget of about 2000 tokens. Over it, Pi leaves out the oldest stale facts first, then unverified ones, then verified ones, and names the omitted ids in one line; they stay stored in the snapshot.

When a tool call's file effects are unknown, Pi fingerprints the sources of every verified fact again and marks stale only the facts whose sources changed. A directory source with more than 1000 entries is fingerprinted only partly (`partial:` prefix); such a fact still goes stale after any call with unknown effects, because a recheck cannot clear it.

Entries written before the `version` field existed are read as version 1. A stored `verified` fact without a `verifiedBy` value is read as `unverified`. Malformed facts are dropped rather than stopping session loading.

The `propose_memory` tool records a proposed project note as a `pi.memory.proposal` custom entry (`id`, `text`, `source`, `date`). It writes no project file. `/remember` lists the proposals without a resolution and records the user's choice for each as a `pi.memory.proposal-resolution` entry (`id`, `outcome`: `note`, `suggestion`, or `discarded`).

Pi records the files one tool call read or modified as `pi.memory.file-effects` custom entries. These entries are keyed by `toolCallId` and preserve the call origin, so compaction and branch summarization can include bash, MCP, nested `ctx.executeTool()`, and child-agent effects instead of relying only on `read`/`write`/`edit` arguments.

```json
{"type":"custom","id":"o5p6q7r8","parentId":"n4o5p6q7","timestamp":"2024-12-03T14:38:00.000Z","customType":"pi.memory.file-effects","data":{"toolCallId":"call-1","toolName":"bash","source":"model","read":[],"modified":["/project/src/parser.ts"]}}
```

Fields:
- `toolCallId`, `toolName`: the call that produced the effects
- `source`: `model`, `nested` (`ctx.executeTool()`), or `agent` (a tool-started child agent)
- `agentId`, `parentToolCallId`: present for nested and child-agent calls
- `read`, `modified`: absolute paths
- `unknown`: set when the effects could not be determined; the call is treated as possibly modifying any source

Unknown custom types are ignored by consumers that do not recognize them and do not prevent the rest of the session from loading.

### CustomMessageEntry

Extension-injected messages that DO participate in LLM context.

```json
{"type":"custom_message","id":"i9j0k1l2","parentId":"h8i9j0k1","timestamp":"2024-12-03T14:25:00.000Z","customType":"my-extension","content":"Injected context...","display":true}
```

Fields:
- `content`: String or `(TextContent | ImageContent)[]` (same as UserMessage)
- `display`: `true` = show in TUI with distinct styling, `false` = hidden
- `details`: Optional extension-specific metadata (not sent to LLM)

### LabelEntry

User-defined bookmark/marker on an entry.

```json
{"type":"label","id":"j0k1l2m3","parentId":"i9j0k1l2","timestamp":"2024-12-03T14:30:00.000Z","targetId":"a1b2c3d4","label":"checkpoint-1"}
```

Set `label` to `undefined` to clear a label.

### SessionInfoEntry

Session metadata (e.g., user-defined display name). Set via `/name`, `--name` / `-n`, or `pi.setSessionName()` in extensions.

```json
{"type":"session_info","id":"k1l2m3n4","parentId":"j0k1l2m3","timestamp":"2024-12-03T14:35:00.000Z","name":"Refactor auth module"}
```

The session name is displayed in the session selector (`/resume`) instead of the first message when set.

## Tree Structure

Entries normally form one tree, but navigation APIs can create multiple roots:
- A root entry has `parentId: null`; the first entry is initially the root
- Each non-root entry points to its parent via `parentId`
- Branching creates new children from an earlier entry
- The "leaf" is the current position in the tree
- Calling `resetLeaf()` or `branchWithSummary(null, ...)` allows a later entry to become another root

```
[user msg] ─── [assistant] ─── [user msg] ─── [assistant] ─┬─ [user msg] ← current leaf
                                                            │
                                                            └─ [branch_summary] ─── [user msg] ← alternate branch
```

## Context Building

`buildContextEntries()` walks from the current leaf to the root, producing the active entry list while honoring compaction:

1. Collects all entries on the path
2. If one or more `CompactionEntry` values are on the path, uses the latest one:
   - Includes the compaction entry first
   - Includes non-system entries from `firstKeptEntryId` up to, but not including, the compaction entry
   - Includes entries after the compaction entry
3. Preserves non-message entries in the selected range so interactive mode can render them

`buildSessionProjection()` then applies the latest `context_edit` for each selected target. It returns the model-visible messages together with their source entries. Omitted targets produce no message; replacements retain the source entry's role and metadata while changing only content. The raw selected entries are not modified.

`buildSessionContext()` builds on that projection to produce the message list for the LLM:

1. Extracts current model and thinking level settings from the full path
2. Converts selected entries to messages:
   - `message` -> stored `AgentMessage`
   - `compaction` -> complete system checkpoint followed by `compactionSummary`
   - `branch_summary` -> `branchSummary`
   - `custom_message` -> `CustomMessage`
   - `context_edit` -> no context message of its own
   - `usage` and `custom` -> no context message

The compaction summary replaces entries before `firstKeptEntryId`. Pre-compaction system messages are folded into the complete checkpoint rather than replayed from the retained range. Retained non-system entries and all entries after the compaction remain available to the LLM.

## Parsing Example

```typescript
import { readFileSync } from "fs";

const lines = readFileSync("session.jsonl", "utf8").trim().split("\n");

for (const line of lines) {
  const entry = JSON.parse(line);

  switch (entry.type) {
    case "session":
      console.log(`Session v${entry.version ?? 1}: ${entry.id}`);
      break;
    case "message":
      console.log(`[${entry.id}] ${entry.message.role}: ${JSON.stringify(entry.message.content)}`);
      break;
    case "compaction":
      console.log(`[${entry.id}] Compaction: ${entry.tokensBefore} tokens summarized`);
      break;
    case "branch_summary":
      console.log(`[${entry.id}] Branch from ${entry.fromId}`);
      break;
    case "usage":
      console.log(`[${entry.id}] Usage (${entry.kind}): ${entry.usage.totalTokens} tokens`);
      break;
    case "custom":
      console.log(`[${entry.id}] Custom (${entry.customType}): ${JSON.stringify(entry.data)}`);
      break;
    case "custom_message":
      console.log(`[${entry.id}] Extension message (${entry.customType}): ${entry.content}`);
      break;
    case "label":
      console.log(`[${entry.id}] Label "${entry.label}" on ${entry.targetId}`);
      break;
    case "model_change":
      console.log(`[${entry.id}] Model: ${entry.provider}/${entry.modelId}`);
      break;
    case "thinking_level_change":
      console.log(`[${entry.id}] Thinking: ${entry.thinkingLevel}`);
      break;
  }
}
```
