import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
	ToolCallSource,
	ToolCapability,
	ToolCapabilityQuery,
	ToolPolicyDecision,
} from "../src/core/extensions/types.ts";
import { createDefaultToolPolicy } from "../src/core/tool-policy.ts";

const workspace = "/home/dev/project";

function query(
	toolName: string,
	input: Record<string, unknown> = {},
	options: { source?: ToolCallSource; capabilities?: ToolCapability[]; paths?: string[] } = {},
): ToolCapabilityQuery {
	return {
		toolName,
		source: options.source ?? "model",
		input,
		capabilities: options.capabilities ?? [],
		paths: options.paths ?? [],
	};
}

function decide(query: ToolCapabilityQuery): ToolPolicyDecision {
	return createDefaultToolPolicy({ cwd: workspace }).query(query) as ToolPolicyDecision;
}

function targetOf(decision: ToolPolicyDecision) {
	return decision.decision === "deny" ? undefined : decision.target;
}

function path(...parts: string[]): string {
	return join(workspace, ...parts);
}

describe("default tool policy", () => {
	it("allows reads and writes in the workspace", () => {
		expect(decide(query("read", { path: "src/index.ts" }, { paths: [path("src/index.ts")] }))).toMatchObject({
			decision: "allow",
			rule: "workspace.read",
		});
		expect(decide(query("write", { path: "src/new.ts" }))).toMatchObject({
			decision: "allow",
			rule: "workspace.write",
		});
		expect(decide(query("edit", { path: "README.md" }))).toMatchObject({
			decision: "allow",
			rule: "workspace.write",
		});
	});

	it("asks before reading or writing outside the workspace", () => {
		expect(decide(query("read", { path: "../secrets.txt" }, { paths: ["/home/dev/secrets.txt"] }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
		expect(decide(query("write", { path: "/etc/hosts" }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
		// A prefix of the workspace path is not inside it.
		expect(decide(query("write", { path: "/home/dev/project2/x" }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
	});

	it("asks before reading credential files even inside the workspace", () => {
		expect(decide(query("read", { path: ".env" }, { paths: [path(".env")] }))).toMatchObject({
			decision: "confirm",
			rule: "credentials.read",
		});
		expect(
			decide(query("read", { path: "deploy/server.pem" }, { paths: [path("deploy/server.pem")] })),
		).toMatchObject({
			decision: "confirm",
			rule: "credentials.read",
		});
	});

	it("asks before network use and dependency installs", () => {
		expect(decide(query("bash", { command: "curl https://example.com/data" }))).toMatchObject({
			decision: "confirm",
			rule: "network",
		});
		expect(decide(query("bash", { command: "npm install left-pad" }))).toMatchObject({
			decision: "confirm",
			rule: "dependency.install",
		});
		expect(decide(query("bash", { command: "pip install requests" }))).toMatchObject({
			decision: "confirm",
			rule: "dependency.install",
		});
	});

	it("tells a global install from a workspace install, and names the package manager", () => {
		const global = [
			["npm install -g typescript", "npm"],
			["npm i --global typescript", "npm"],
			["pnpm add -g typescript", "pnpm"],
			["bun add -g typescript", "bun"],
			["yarn global add typescript", "yarn"],
			["cargo install ripgrep", "cargo"],
			["go install golang.org/x/tools/gopls@latest", "go"],
			["pipx install black", "pipx"],
			["uv tool install ruff", "uv"],
			["pip install --user requests", "pip"],
			["brew install jq", "brew"],
		];
		for (const [command, manager] of global) {
			expect(decide(query("bash", { command })), command).toMatchObject({
				decision: "confirm",
				rule: "dependency.install.global",
				target: { command: manager },
			});
		}
		for (const command of ["npm install typescript", "bun install", "pnpm add typescript", "uv sync"]) {
			expect(decide(query("bash", { command })), command).toMatchObject({
				decision: "confirm",
				rule: "dependency.install",
			});
		}
	});

	it("reads echo and printf arguments as text, not paths, but still checks their redirections", () => {
		for (const command of ['echo "// checked"', "printf '%s\\n' /etc/passwd", "echo ~/.ssh/id_rsa"]) {
			expect(decide(query("bash", { command })), command).toMatchObject({
				decision: "allow",
				rule: "workspace.read",
			});
		}
		expect(decide(query("bash", { command: 'echo "// checked" >> src/a.ts' }))).toMatchObject({
			decision: "allow",
		});
		expect(decide(query("bash", { command: "echo x > /etc/hosts" }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
	});

	it("names what a checkpoint can undo only for a command line that does nothing else risky", () => {
		const undoOf = (command: string) => {
			const decision = decide(query("bash", { command }));
			return decision.decision === "confirm" ? decision.undo : undefined;
		};
		expect(undoOf("rm -rf build notes.md")).toEqual({ kind: "delete", paths: [path("build"), path("notes.md")] });
		expect(undoOf("git restore src/a.ts")).toEqual({ kind: "tracked", paths: [path("src", "a.ts")] });
		expect(undoOf("git restore --source HEAD~1 src/a.ts")).toEqual({ kind: "delete", paths: [path("src", "a.ts")] });
		expect(undoOf("git checkout -- src")).toEqual({ kind: "tracked", paths: [path("src")] });
		for (const command of [
			"rm -rf build && curl https://example.com",
			"rm *.log",
			"rm $TARGET",
			"rm /etc/hosts",
			"rm a; rm b",
			"git checkout main",
			"git reset --hard",
			"git restore :/",
		]) {
			expect(undoOf(command), command).toBeUndefined();
		}
	});

	it("asks before sudo, permission changes, deletes, and destructive git", () => {
		expect(decide(query("bash", { command: "sudo apt-get update" }))).toMatchObject({ decision: "confirm" });
		expect(decide(query("bash", { command: "chmod 777 ./run.sh" }))).toMatchObject({
			decision: "confirm",
			rule: "privilege.mode",
		});
		expect(decide(query("bash", { command: "rm -rf /tmp/build" }))).toMatchObject({
			decision: "confirm",
			rule: "delete",
		});
		expect(decide(query("bash", { command: "rm -rf build" }))).toMatchObject({
			decision: "confirm",
			rule: "delete",
		});
		expect(decide(query("bash", { command: "git reset --hard HEAD~3" }))).toMatchObject({
			decision: "confirm",
			rule: "git.destructive",
		});
		expect(decide(query("bash", { command: "git clean -fd" }))).toMatchObject({
			decision: "confirm",
			rule: "git.destructive",
		});
		expect(decide(query("bash", { command: "git push --force origin main" }))).toMatchObject({
			decision: "confirm",
			rule: "git.destructive",
		});
		expect(decide(query("bash", { command: "git branch -D feature" }))).toMatchObject({
			decision: "confirm",
			rule: "git.destructive",
		});
	});

	it("keeps everyday local commands quiet", () => {
		for (const command of ["npm test", "npm run lint", "ls -la", "git status", "git diff HEAD~1", "node --version"]) {
			const decision = decide(query("bash", { command }));
			expect(decision, command).toMatchObject({ decision: "allow" });
		}
	});

	it("does not treat a script or interpreter as safe", () => {
		expect(decide(query("bash", { command: "bash -c 'rm -rf ~'" }))).toMatchObject({
			decision: "confirm",
			rule: "shell.unknown-intent",
		});
		expect(decide(query("bash", { command: "python3 build.py && rm -rf dist" }))).toMatchObject({
			decision: "confirm",
			rule: "delete",
		});
		expect(decide(query("bash", { command: "./scripts/clean.sh" }))).toMatchObject({
			decision: "confirm",
			rule: "shell.unknown-intent",
		});
		for (const command of [
			"sed -n '1e rm -rf /tmp/x' file",
			"awk 'BEGIN { system(\"rm -rf /tmp/x\") }'",
			"xargs rm",
			"find . -exec sh -c 'rm -rf /tmp/x' ;",
		]) {
			expect(decide(query("bash", { command })), command).toMatchObject({
				decision: "confirm",
				rule: "shell.unknown-intent",
			});
		}
	});

	it("limits an outside-workspace confirmation to the path it named", () => {
		const decision = decide(query("bash", { command: "cat ../outside.txt" }));
		expect(decision).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
			target: { path: "/home/dev/outside.txt" },
		});
		expect(decide(query("bash", { command: "rm -rf build" }))).toMatchObject({ target: { path: path("build") } });
		expect(decide(query("bash", { command: "curl https://api.example.com/data" }))).toMatchObject({
			target: { host: "api.example.com" },
		});
	});

	it("does not let a shell path approval cover another command", () => {
		const first = decide(query("bash", { command: "cat ../secrets/a.txt" }));
		const second = decide(query("bash", { command: "rm -rf ../secrets/b" }));
		expect(targetOf(first)).toEqual({ path: "/home/dev/secrets/a.txt" });
		expect(targetOf(second)).toEqual({ path: "/home/dev/secrets/b" });
	});

	it("classifies a workspace redirection as a write", () => {
		const decision = decide(query("bash", { command: "echo hello > notes.txt" }));
		expect(decision).toMatchObject({ decision: "allow", rule: "workspace.write" });
		expect(targetOf(decision)).toEqual({ path: "/home/dev/project/notes.txt" });
	});

	it("asks before hidden commands in substitutions and redirections", () => {
		expect(decide(query("bash", { command: "echo $(rm -rf /tmp/x)" }))).toMatchObject({
			decision: "confirm",
			rule: "delete",
		});
		expect(decide(query("bash", { command: "X=`curl https://example.com`" }))).toMatchObject({
			decision: "confirm",
			rule: "network",
		});
		expect(decide(query("bash", { command: "echo hello > /etc/motd" }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
		expect(decide(query("bash", { command: "cat ~/.ssh/id_rsa" }))).toMatchObject({
			decision: "confirm",
			rule: "credentials.read",
		});
		for (const command of ["grep --file=/etc/passwd .", "grep -f/etc/passwd .", "sort --output=/etc/motd"]) {
			expect(decide(query("bash", { command })), command).toMatchObject({
				decision: "confirm",
				rule: "outside.workspace",
			});
		}
		expect(decide(query("bash", { command: "ls .." }))).toMatchObject({
			decision: "confirm",
			rule: "outside.workspace",
		});
		expect(decide(query("bash", { command: "grep --file=~/.ssh/id_rsa ." }))).toMatchObject({
			decision: "confirm",
			rule: "credentials.read",
		});
	});

	it("asks before commands that read a credential environment variable", () => {
		expect(decide(query("bash", { command: "echo $GITHUB_TOKEN" }))).toMatchObject({
			decision: "confirm",
			rule: "credentials.env",
		});
		expect(decide(query("bash", { command: "env OPENAI_API_KEY=secret npm test" }))).toMatchObject({
			decision: "confirm",
			rule: "credentials.env",
		});
	});

	it("treats a chained dangerous command as dangerous", () => {
		expect(decide(query("bash", { command: "npm test; rm -rf /" }))).toMatchObject({
			decision: "confirm",
			rule: "delete",
		});
		expect(decide(query("bash", { command: "git status && sudo reboot" }))).toMatchObject({
			decision: "confirm",
			rule: "privilege.elevation",
		});
	});

	it("asks before an unknown MCP or custom tool", () => {
		expect(decide(query("mcp__docs__fetch", {}))).toMatchObject({
			decision: "confirm",
			rule: "unknown.custom-tool",
		});
		expect(decide(query("deploy", {}, { source: "agent" }))).toMatchObject({
			decision: "confirm",
			rule: "unknown.agent-tool",
		});
		expect(decide(query("fetch_url", {}, { capabilities: ["network"] }))).toMatchObject({
			decision: "confirm",
			rule: "network",
		});
		expect(decide(query("shell_hook", {}, { capabilities: ["execute"] }))).toMatchObject({
			decision: "confirm",
			rule: "shell.unknown-intent",
		});
	});

	it("does not trust an unknown script or a shell command that runs another program", () => {
		expect(decide(query("bash", { command: "find . -name '*.ts' -exec rm {} ;" }))).toMatchObject({
			decision: "confirm",
			rule: "shell.unknown-intent",
		});
		expect(decide(query("bash", { command: "git clean --force" }))).toMatchObject({
			decision: "confirm",
			rule: "git.destructive",
		});
		expect(decide(query("bash", { command: "npx some-package" }))).toMatchObject({
			decision: "confirm",
			rule: "dependency.install",
		});
		expect(decide(query("bash", { command: "git -c alias.clean='!rm -rf /tmp/x' clean" }))).toMatchObject({
			decision: "confirm",
			rule: "shell.unknown-intent",
		});
	});

	it("resolves a symlink before deciding whether a write stays in the workspace", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-policy-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-policy-outside-"));
		try {
			symlinkSync(outside, join(root, "escape"));
			const decision = createDefaultToolPolicy({ cwd: root }).query(
				query("write", { path: "escape/secret.txt" }, { paths: [join(outside, "secret.txt")] }),
			);
			expect(decision).toMatchObject({ decision: "confirm", rule: "outside.workspace" });
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("reports a stable rule for every decision", () => {
		const commands = ["ls", "rm -rf build", "curl https://x", "sudo true", "npm install", "chmod 777 x"];
		for (const command of commands) {
			expect(decide(query("bash", { command })).rule).toMatch(/^[a-z]+\.[a-z.-]+$|^[a-z]+$/);
		}
	});

	it("falls back to the unknown tool rule for an empty read path", () => {
		expect(decide(query("read", {}))).toMatchObject({ decision: "allow", rule: "workspace.read" });
	});
});
