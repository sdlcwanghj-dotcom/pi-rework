# Run Pi safely

Treat model-generated commands and code as untrusted. Pi can read, change, and execute files with the permissions of the account that started it, and it does not ask for approval before every tool call. Extensions, package installers, language servers, and other child processes run with those same permissions unless an operating-system or virtualization boundary restricts them.

Files, comments, instructions, command output, and model responses can steer the model through prompt injection. Project trust controls which project resources load at startup, but it does not make that content or the resulting actions safe.

Safety comes from limiting the files, credentials, processes, and network services Pi can access and affect if a generated action is wrong or hostile. Watching the transcript, using project trust, and reviewing changes do not create a security boundary.

## Default tool policy and local shell sandbox

Pi applies a deterministic policy to every tool call the model initiates, including calls another tool makes through `ctx.executeTool()` and calls made by an agent a tool starts. The policy does not ask a model to judge a command and it does not trust tool annotations. By default it:

- allows reads and writes under the working folder;
- confirms paths outside the working folder, network access, dependency installs, credential files and credential environment variables, `sudo`, permission changes, deletes, destructive Git operations, and unknown MCP or custom tools;
- confirms a shell command whose real intent it cannot determine, such as one hidden in a script, interpreter, substitution, `awk`, `xargs`, or `find -exec`.

An interactive confirmation explains the call in plain words, in the system language (`LC_ALL`, `LC_MESSAGES`, or `LANG`; Chinese locales get Chinese, others English): a risk level, what the AI wants to do, what could happen, whether it can be undone, and a suggestion, with the rule, target, and command under "Details". These sentences come from fixed templates per policy rule filled with the policy's own facts, never from the model, so a model steered by injected instructions cannot write a reassuring summary. The model may explain itself through the shell tools' `justification` argument; the prompt shows it on its own line marked as not verified, cut to one line of at most 200 characters with control characters removed, so it cannot fake further prompt lines.

The confirmation offers: allow once; don't ask again this session for the call's target (a session rule, like Codex's "don't ask again for this command"); always allow it, saved to this project's or the global settings; or deny. Rules are stored at session, project, or global scope and can be listed or revoked with `/approvals`. A saved rule is limited to its policy rule, tool, and target: a path prefix, a shell command's first word, or a host and its subdomains. `outside.workspace`, `network`, `delete`, and `dependency.install.global` rules require a target. Project rules load and can be written only when the project is trusted.

In print, JSON, and other non-interactive runs, a call that needs confirmation is denied unless the host supplied a policy that allows it, the shell sandbox bounds it, or a checkpoint can undo it (below).

On Linux, when `bwrap` is installed and can start, local shell tools run with the host read-only, the workspace writable, a private `/tmp`, credential directories masked, and no direct network. On macOS, `sandbox-exec` limits writes to the workspace and temporary folders, hides credential directories, and denies direct network access. Package managers' caches point at a writable directory of Pi's own (`sandbox-cache` in the agent directory), so the host's caches stay read-only and installs inside the sandbox still work. Cargo gets its own cargo home there, with the user's `config.toml` and credentials files linked in. pnpm gets its store there only for commands that run `pnpm` (npm warns about the variable otherwise), and copies packages into `node_modules` instead of hard-linking them, so a sandboxed write to one project's packages cannot change another project's.

Credential environment variables (names containing `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, or `CREDENTIAL`, in any case, and `SSH_AUTH_SOCK`) reach only shell calls a person approved, once or through a saved rule, and `!` commands the user typed. Calls the policy allowed by itself or the sandbox approved run without them, unless the name is listed in `sandbox.passEnv`. This follows Codex's default exclusion by name; a secret under another name, such as a password inside `DATABASE_URL`, still passes.

Other tools' credential files under the home folder are hidden the same way: `~/.npmrc`, `~/.yarnrc.yml`, `~/.pypirc`, `~/.netrc`, `~/.pgpass`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.config/gh`, `~/.config/hub`, cargo's and RubyGems' credentials, Composer's `auth.json`, `~/.config/gcloud`, `~/.azure`, Terraform's credentials, `~/.vault-token`, `~/.s3cfg`, `~/.boto`, rclone's config, `~/.config/op`, and `~/.password-store`. A hidden file reads as empty and a hidden folder as an empty folder; calls a person approved see them. Hiding `~/.npmrc` also hides a registry mirror set there, which then applies only to approved calls. Pi's own `auth.json` and `models.json` in the agent directory are hidden from every shell call, approved or not. Credential files in other places, such as a project's `.env`, are not hidden.

A shell call without network approval reaches the network only through Pi's local proxy, which connects to the hosts in `sandbox.allowedDomains` on ports 80 and 443 and puts every other host on ports 80 and 443 to the person: the connection waits while Pi asks whether sandboxed commands may reach that host for the rest of the session. The answer is remembered per host for the session, so a retrying installer asks once; without a person to ask (print or JSON mode), or when the answer is no, the proxy refuses with a 403 that names the setting. By default the list holds package registries' download hosts. Programs that ignore `HTTP_PROXY`/`HTTPS_PROXY` have no network. On Linux the proxy needs `socat`, which bridges the sandbox's private network to the proxy's socket; without it the startup note says so and calls have no network. An approved network call removes the network restriction for the duration of the shell call; approval does not create a host allowlist, so the command can reach any destination reachable from the sandbox. An approved outside path is made writable through its nearest existing ancestor, so a new file can be created.

A global install (`npm i -g`, `pnpm add -g`, `bun add -g`, `yarn global`, `cargo install`, `go install`, `pipx`, `uv tool install`, `pip install --user`, `brew install`) is the rule `dependency.install.global`, which always asks: such an install puts programs where every shell finds them, so code it runs could run later outside the sandbox. The prompt names the folders the package manager installs into, found by asking it from the home directory (`npm prefix -g`, `brew --prefix`, and so on) so a project's configuration cannot redirect them. Approval gives that one call the network and those folders as writable.

### Sandbox-bounded approval

Some confirmations would grant nothing the sandbox does not already bound. Approving a shell command the policy cannot read (`shell.unknown-intent`, such as `make build` or `python script.py`) gives it no network and no path outside the workspace: the sandbox applies either way. Approving a dependency install (`dependency.install`) gives it the network, which the proxy already narrows to package registries. With `sandbox.autoApprove` on (the default), such calls of the built-in `bash` and `powershell` tools run without asking, also in non-interactive runs, and are recorded with approval `sandbox`.

This applies only while a sandbox is active, only to Pi's own shell tools (not a `bash` tool an extension or SDK registered), and dependency installs only while the proxy is available and the list is not empty. A saved rule is checked first; its approval keeps giving the whole network. Every other rule still asks. A call approved this way also gets `.git/hooks`, `.git/config`, the project's Pi folder, and `.agents` (project skills) mounted read-only, since a write there would run code or load instructions outside the sandbox later. Linux can protect only a path that exists, so Pi creates the two folders empty first; git ignores empty folders, and an empty Pi folder does not ask for project trust. A repository without `.git` is not protected from a command that runs `git init` and adds hooks.

### Undoable approval

A delete of workspace files (`rm`, `rmdir`, `unlink`, `shred`) and a reset of working files (`git restore <paths>`, `git checkout -- <paths>`) run without asking when the checkpoint Pi takes before every shell call that may write can bring back everything they remove. The policy marks such a call only when its paths are literal workspace paths (no patterns or expansions) and the rest of the command line is allowed by itself; `rm -rf build && curl ...` still asks. Before the call, Pi asks git whether the deleted paths hold any file no checkpoint captures: an ignored file such as `.env`, or a secret-looking untracked file. Ignored build and dependency output (`node_modules`, `dist`, `build`, `target`, `out`, `coverage`, caches, virtual environments) counts as recreatable. If anything would be lost, or the workspace is not a git worktree, the call asks as before. Such calls are recorded with approval `checkpoint` and can be undone with `/tree`. The global setting `autoApproveUndoable` (default on) turns this off. Branch, history, and remote changes (`git reset --hard`, `git push --force`, branch deletes) always ask: no checkpoint restores them.

The allowlist narrows what an auto-approved command can reach but is not a guarantee against exfiltration: a package registry accepts uploads with an attacker's own token, and a secret in a file Pi does not list or a variable whose name the filter misses can still be read. Pi's package cache is shared by all projects, so a sandboxed command can change cached packages that another project installs later.

### Delegate shells and worktrees

The `task` tool's delegates have no person to ask, so the session decides their shell calls itself; they run only where the OS sandbox exists ([Subagents](subagents.md#permissions)).

- A read-only task's shell changes nothing on the host. On Linux the workspace gets a throwaway overlay (bubblewrap's `--tmp-overlay`), so tests and tools that write caches run and every write vanishes when the command ends; where overlays are unavailable the workspace is mounted read-only, and macOS refuses all writes. The home folder is an empty tmpfs except the `PATH` folders under it, the folders their programs are installed in (with the links leading there), and toolchain homes (`.rustup`, `.cargo`, `go`, `.nvm`, `.bun`, `.deno`, `.volta`, `.pyenv`); credential folders and files stay hidden. There is no network, no package cache, and no credential variable.
- A worktree task works in a detached git worktree made from a checkpoint of the workspace. Its file tools may use only paths whose real location is inside that worktree; its shell runs in the sandbox with the worktree as its only writable folder, no network, and no package cache. The parent's `node_modules` and `.venv` are linked in read-only. Its changes come back as a patch; nothing reaches the workspace until the parent or a person applies it.
- In both, a confirmation whose only consequence is a write (`shell.unknown-intent`, `delete`, `git.destructive`, `privilege.mode`) runs without asking, recorded with approval `read-only` or `worktree`. Any other confirmation (network, credentials, paths outside, global installs) is refused at once, also in an interactive session: approving it would grant nothing the delegate's shell can use. Such calls take no checkpoint and record no file effects.

## Known limitations

- Windows and platforms without a usable OS sandbox are policy-only. A startup warning says so, there is no process or filesystem boundary, and no call is approved by the sandbox.
- The sandbox proxy connects directly to allowed hosts; it does not chain through `httpProxy` or a corporate proxy. Installs whose scripts download from other hosts (GitHub releases, CDNs) fail until the host is listed or the call is approved with network access through a saved rule.
- A global install whose package manager Pi cannot ask for its folders (or one Pi does not recognize, such as `gem install`) fails inside the sandbox even when approved.
- Extensions execute inside the Pi process and are not constrained by the shell sandbox.
- A read-only delegate's shell can read the whole workspace and every host path outside the home folder; its task scope limits only the `read`, `grep`, `find`, and `ls` tools. Without a network, what it reads reaches only the parent's context.
- A worktree task sees only files a checkpoint captures (tracked files and untracked files git does not ignore), plus the linked dependency folders; other ignored files, such as build output or `.env`, are missing there.
- `!` commands the user runs directly in interactive mode do not pass through this policy approval. They run in the sandbox with the user's credentials.

The policy constrains calls issued by the model and agents it starts. When an OS sandbox is active it covers the built-in local shell tools, not extension tools or the Pi process itself.

## Choose how to run Pi

Different ways of running Pi place different limits on what generated commands can access:

| How Pi runs | What remains protected |
|---|---|
| Directly, with the permissions of its operating-system user and the built-in shell sandbox | The default policy and, on Linux or macOS, an OS sandbox around local shell tools. This is not a boundary around Pi, extensions, or unsupported platforms. |
| Directly, with the permissions of its operating-system user and no usable OS sandbox | Anything that user cannot access. A dedicated user account can narrow those permissions, but Pi still shares the operating system and network with other users. |
| Entirely inside a container, virtual machine, or sandbox | Host files and processes that you do not expose to the environment. Credentials and network services remain accessible if you make them available inside it. This is usually the strongest practical option. |
| Outside the isolated environment, with only its built-in tools running inside | Host resources are protected from actions performed through those tools. Pi itself and other extensions remain outside the boundary, so this is a narrower form of isolation. |

The working folder controls resource discovery and the default location for tools, but it does not prevent commands from accessing other paths available to the Pi process.

Whichever option you choose, only provide the files and services required for the task. Keep credentials outside the environment where possible, or use narrowly scoped, short-lived credentials. Restrict network access when commands do not need it.

For setup instructions and the limitations of each isolation method, see [Run Pi in an isolated environment](containerization.md).

<a id="project-trust"></a>

## Understand project trust

Project trust controls whether Pi loads most settings and resources supplied by a working folder. It prevents a folder from silently loading executable extensions before you approve it.

Project trust is not a complete startup boundary. Pi reads the project `sessionDir` setting while selecting or creating a session, before it resolves project trust. Declining trust prevents the remaining project settings and protected resources from loading, but it cannot undo that initial session-directory lookup.

Project trust does not limit what tool calls can access or affect. After Pi starts, enabled tools still use the operating-system permissions of the Pi process. Instructions and other content in the folder can also influence the model.

### Resources protected by project trust

Pi requires a project-trust decision when it finds any of these resources from the current working directory:

- `.pi/settings.json`
- `.pi/mcp.json`
- `.pi/extensions`, `.pi/skills`, `.pi/prompts`, or `.pi/themes`
- `.pi/SYSTEM.md` or `.pi/APPEND_SYSTEM.md`
- project `.agents/skills` in the current directory or an ancestor directory

A bare `.pi` directory does not require project trust.

Granting project trust allows Pi to load:

- project settings
- project MCP servers from `.pi/mcp.json`
- extensions, skills, prompt templates, themes, and system-prompt files under `.pi`
- missing packages configured through project settings
- project-local and project-package extensions
- editable project memory from `.pi/memory.md` and candidate notes from `.pi/memory-suggestions.jsonl`

Declining project trust skips those protected resources, except for the initial `sessionDir` lookup described above.

Project memory follows the same trust boundary even though those two files do not by themselves trigger a trust prompt. When the project is not trusted, Pi loads neither file. Trusted notes are still editable model input, not verified facts. Every suggestion in `.pi/memory-suggestions.jsonl` must carry `text`, `source`, and a `YYYY-MM-DD` `date`; Pi renders it with `[re-verify]` and the model must check the source again before relying on it. The model cannot write either file: its `propose_memory` tool only records a proposal in the session, and the user saves or discards each proposal with `/remember`.

Context files such as `AGENTS.override.md`, `AGENTS.md`, and `CLAUDE.md` load regardless of project trust unless you disable context loading. Treat instructions in a folder as untrusted input even when you decline project trust.

### How Pi chooses a trust decision

A command-line `--approve` or `--no-approve` override applies first. When protected resources exist and there is no command-line override:

1. User-level and command-line extensions can handle the `project_trust` event. The first extension that returns yes or no owns the decision.
2. If no extension decides, Pi looks for a saved decision for the current directory or one of its parents. The closest decision applies.
3. If no saved decision applies, Pi follows the global `defaultProjectTrust` setting, whose default is `"ask"`.

Saved decisions use canonical directory paths and live in:

```text
~/.pi/agent/trust.json
```

Use `/trust` to save a decision for future Pi processes.

### Project trust without an interactive prompt

Print, JSON, and RPC modes cannot show the built-in trust prompt. If no command-line override, extension, or saved decision applies:

- `defaultProjectTrust: "always"` loads protected project resources.
- `defaultProjectTrust: "ask"` or `"never"` skips them.

Use `--approve` or `--no-approve` when an automated run needs an explicit one-time decision.

## Reduce impact and improve recovery

These practices do not replace isolation, but they reduce exposure or make recovery easier:

- Give Pi access only to files and services required for the task.
- Use snapshots, backups, or version control before substantial changes.
- Review extensions and packages before loading them. Extensions execute inside the Pi process.
- Prefer narrowly scoped, short-lived credentials.
- Review diffs and generated output before applying results to another system.
- Review sessions before exporting or sharing them. They can contain prompts, tool arguments, command output, file contents, and credentials exposed during the conversation.

## Report a security issue

Follow the repository [Security Policy](https://github.com/earendil-works/pi/blob/main/SECURITY.md). Do not open a public issue for a security-sensitive report.

Expected local-agent behavior, prompt injection from untrusted content, policy-only platforms that clearly reported no OS sandbox, and behavior from user-installed extensions or skills are generally outside the security boundary unless the report demonstrates a privilege-boundary bypass or access that the local user did not already have.
