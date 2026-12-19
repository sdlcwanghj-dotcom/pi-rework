import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createToolSandbox, type ToolSandbox, type ToolSandboxSelection } from "../src/core/tool-sandbox.ts";
import { createLocalShellOperations } from "../src/core/tools/bash.ts";

const fakeBwrap = `#!/bin/sh
exit 0
`;

function fakeSelection(
	platform: NodeJS.Platform,
	prefix: string,
	script: string,
): {
	selection: ToolSandboxSelection;
	root: string;
} {
	const root = mkdtempSync(join(tmpdir(), "pi-sandbox-"));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const executable = join(bin, prefix);
	writeFileSync(executable, script);
	chmodSync(executable, 0o755);
	const selection = createToolSandbox({
		platform,
		homeDir: join(root, "home"),
		env: { PATH: bin },
		...(prefix === "sandbox-exec" ? { sandboxExecPath: executable } : {}),
	});
	return { selection, root };
}

function valuesAfter(args: readonly string[], option: string): string[] {
	const values: string[] = [];
	for (let index = 0; index < args.length; index++) {
		if (args[index] === option && args[index + 1] !== undefined) values.push(args[index + 1] as string);
	}
	return values;
}

describe("tool sandbox", () => {
	it("passes one --dir argument per created ancestor for a workspace under /tmp", () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "pi-sandbox-workspace-"));
		const workspace = join(workspaceRoot, "one", "two");
		mkdirSync(workspace, { recursive: true });
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				expect(selection.sandbox?.mode).toBe("bwrap");
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined);
				expect(valuesAfter(wrapped.args, "--dir")).toEqual([workspaceRoot, join(workspaceRoot, "one"), workspace]);
				expect(wrapped.args.filter((arg) => arg === "--dir")).toHaveLength(3);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
	});

	it("omits --unshare-net only when the permit allows the network", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-network-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				expect(
					sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined).args,
				).toContain("--unshare-net");
				expect(
					sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, { allowNetwork: true })
						.args,
				).not.toContain("--unshare-net");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("uses the macOS profile's write deny and network switch", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-mac-"));
		try {
			const { selection, root } = fakeSelection("darwin", "sandbox-exec", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const denied = sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined);
				const allowed = sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					{ allowNetwork: true },
				);
				expect(denied.args[1]).toContain("(deny file-write*)");
				expect(denied.args[1]).toContain("(allow file-write*");
				expect(denied.args[1]).toContain("(deny network*)");
				expect(allowed.args[1]).not.toContain("(deny network*)");
				expect(denied.args.at(-1)).toBe("true");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("binds an approved outside path read-write through its existing ancestor", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-permit-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-sandbox-outside-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const args = sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					{ outsideWorkspace: [join(outside, "new", "file.txt")] },
				).args;
				const bind = valuesAfter(args, "--bind").find((path) => path === outside);
				expect(bind).toBe(outside);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	it("masks credential directories with a tmpfs", () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-credentials-"));
		const root = mkdtempSync(join(tmpdir(), "pi-sandbox-home-"));
		const home = join(root, "home");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		try {
			const bin = join(root, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "bwrap"), fakeBwrap);
			chmodSync(join(bin, "bwrap"), 0o755);
			const selection = createToolSandbox({ platform: "linux", homeDir: home, env: { PATH: bin } });
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const args = sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined).args;
				expect(valuesAfter(args, "--tmpfs")).toContain(join(home, ".ssh"));
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it.each(["argv", "stdin", "env"] as const)("keeps the command in the %s shell transport", (transport) => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-transport-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const args = sandbox.wrapShell(
					{ shell: "/bin/sh", args: transport === "stdin" ? ["-s"] : ["-c"], commandTransport: transport },
					"echo ok",
					workspace,
					{},
					undefined,
				).args;
				expect(args).toContain(transport === "argv" ? "echo ok" : transport === "stdin" ? "-s" : "-c");
				if (transport !== "argv") expect(args).not.toContain("echo ok");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("writes the command to stdin and reads it from the environment through a sandboxed shell", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-run-"));
		try {
			const stdinSandbox: ToolSandbox = {
				mode: "bwrap",
				wrapShell: () => ({
					command: process.execPath,
					args: [
						"-e",
						'let data="";process.stdin.on("data",c=>data+=c);process.stdin.on("end",()=>process.stdout.write(data))',
					],
				}),
			};
			const stdinChunks: string[] = [];
			const stdin = await createLocalShellOperations(
				"bash",
				() => ({
					shell: process.execPath,
					args: [
						"-e",
						'let data="";process.stdin.on("data",c=>data+=c);process.stdin.on("end",()=>process.stdout.write(data))',
					],
					commandTransport: "stdin",
				}),
				{ current: () => stdinSandbox },
			).exec("echo stdin", workspace, { onData: (data) => stdinChunks.push(data.toString()) });
			expect(stdin.exitCode).toBe(0);
			expect(stdinChunks.join("")).toBe("echo stdin");

			const envSandbox: ToolSandbox = {
				mode: "bwrap",
				wrapShell: () => ({
					command: process.execPath,
					args: ["-e", "process.stdout.write(process.env.PI_BASH_COMMAND ?? '')"],
				}),
			};
			const envChunks: string[] = [];
			const env = await createLocalShellOperations(
				"bash",
				() => ({
					shell: process.execPath,
					args: ["-e", "process.stdout.write(process.env.PI_BASH_COMMAND ?? '')"],
					commandTransport: "env",
				}),
				{ current: () => envSandbox },
			).exec("echo env", workspace, { onData: (data) => envChunks.push(data.toString()) });
			expect(env.exitCode).toBe(0);
			expect(envChunks.join("")).toBe("echo env");
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});
});
