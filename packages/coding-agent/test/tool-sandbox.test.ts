import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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
	options: { extraTools?: readonly string[]; allowedHosts?: readonly string[] } = {},
): {
	selection: ToolSandboxSelection;
	root: string;
} {
	const root = mkdtempSync(join(tmpdir(), "pi-sandbox-"));
	const bin = join(root, "bin");
	mkdirSync(bin);
	const executable = join(bin, prefix);
	for (const name of [prefix, ...(options.extraTools ?? [])]) {
		writeFileSync(join(bin, name), script);
		chmodSync(join(bin, name), 0o755);
	}
	const selection = createToolSandbox({
		platform,
		homeDir: join(root, "home"),
		env: { PATH: bin },
		cacheDir: join(root, "cache"),
		...(options.allowedHosts ? { allowedHosts: () => options.allowedHosts ?? [] } : {}),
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
	it("passes one --dir argument per created ancestor for a workspace under /tmp", async () => {
		const workspaceRoot = mkdtempSync(join(tmpdir(), "pi-sandbox-workspace-"));
		const workspace = join(workspaceRoot, "one", "two");
		mkdirSync(workspace, { recursive: true });
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				expect(selection.sandbox?.mode).toBe("bwrap");
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					undefined,
				);
				expect(valuesAfter(wrapped.args, "--dir")).toEqual([workspaceRoot, join(workspaceRoot, "one"), workspace]);
				expect(wrapped.args.filter((arg) => arg === "--dir")).toHaveLength(3);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
	});

	it("omits --unshare-net only when the permit allows the network", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-network-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				expect(
					(await sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined)).args,
				).toContain("--unshare-net");
				expect(
					(
						await sandbox.wrapShell(
							{ shell: "/bin/sh", args: ["-c"] },
							"true",
							workspace,
							{},
							{ allowNetwork: true },
						)
					).args,
				).not.toContain("--unshare-net");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("uses the macOS profile's write deny and network switch", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-mac-"));
		try {
			const { selection, root } = fakeSelection("darwin", "sandbox-exec", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const denied = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					undefined,
				);
				const allowed = await sandbox.wrapShell(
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

	it("binds an approved outside path read-write through its existing ancestor", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-permit-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-sandbox-outside-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const args = (
					await sandbox.wrapShell(
						{ shell: "/bin/sh", args: ["-c"] },
						"true",
						workspace,
						{},
						{ outsideWorkspace: [join(outside, "new", "file.txt")] },
					)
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

	it("masks credential directories with a tmpfs", async () => {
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
				const args = (await sandbox.wrapShell({ shell: "/bin/sh", args: ["-c"] }, "true", workspace, {}, undefined))
					.args;
				expect(valuesAfter(args, "--tmpfs")).toContain(join(home, ".ssh"));
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		} finally {
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it.each(["argv", "stdin", "env"] as const)("keeps the command in the %s shell transport", async (transport) => {
		const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-transport-"));
		try {
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const args = (
					await sandbox.wrapShell(
						{ shell: "/bin/sh", args: transport === "stdin" ? ["-s"] : ["-c"], commandTransport: transport },
						"echo ok",
						workspace,
						{},
						undefined,
					)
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
				defaultNetwork: () => "none",
				wrapShell: async () => ({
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
				defaultNetwork: () => "none",
				wrapShell: async () => ({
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

	describe("network allowlist and package caches", () => {
		const sh = { shell: "/bin/sh", args: ["-c"] };

		it("routes a call without a network permit through the proxy bridge when socat and a list exist", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-proxy-"));
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap, {
				extraTools: ["socat"],
				allowedHosts: ["registry.npmjs.org"],
			});
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				expect(sandbox.defaultNetwork()).toBe("allowlist");
				const wrapped = await sandbox.wrapShell(
					sh,
					"npm install",
					workspace,
					{ NO_PROXY: "example.com" },
					undefined,
				);
				expect(wrapped.args).toContain("--unshare-net");
				expect(wrapped.args).toContain("--unshare-pid");
				expect(wrapped.args.at(-1)).toBe("npm install");
				expect(wrapped.args.slice(-4, -1)).toEqual(["pi-sandbox", "/bin/sh", "-c"]);
				expect(wrapped.env?.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
				expect(wrapped.env?.NO_PROXY).toBeUndefined();

				const approved = await sandbox.wrapShell(sh, "curl x", workspace, {}, { allowNetwork: true });
				expect(approved.args).not.toContain("--unshare-net");
				expect(approved.args).not.toContain("--unshare-pid");
				expect(approved.env?.HTTPS_PROXY).toBeUndefined();
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("keeps the network off without socat or with an empty list", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-offline-"));
			const noSocat = fakeSelection("linux", "bwrap", fakeBwrap, { allowedHosts: ["registry.npmjs.org"] });
			const emptyList = fakeSelection("linux", "bwrap", fakeBwrap, { extraTools: ["socat"], allowedHosts: [] });
			try {
				for (const { selection } of [noSocat, emptyList]) {
					const sandbox = selection.sandbox as ToolSandbox;
					expect(sandbox.defaultNetwork()).toBe("none");
					const wrapped = await sandbox.wrapShell(sh, "true", workspace, {}, undefined);
					expect(wrapped.args).toContain("--unshare-net");
					expect(wrapped.args).not.toContain("--unshare-pid");
					expect(wrapped.env?.HTTPS_PROXY).toBeUndefined();
				}
				expect(noSocat.selection.diagnostic.message).toContain("install socat");
			} finally {
				rmSync(noSocat.root, { recursive: true, force: true });
				rmSync(emptyList.root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("binds the package cache writable and points package managers at it", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-cache-"));
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const wrapped = await (selection.sandbox as ToolSandbox).wrapShell(sh, "true", workspace, {}, undefined);
				const cache = join(root, "cache");
				expect(valuesAfter(wrapped.args, "--bind")).toContain(cache);
				expect(wrapped.env?.npm_config_cache).toBe(join(cache, "npm"));
				expect(wrapped.env?.XDG_CACHE_HOME).toBe(join(cache, "xdg"));
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("mounts a permit's read-only paths over the writable workspace", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-readonly-"));
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap);
			try {
				const hooks = join(workspace, ".git", "hooks");
				const args = (
					await (selection.sandbox as ToolSandbox).wrapShell(
						sh,
						"true",
						workspace,
						{},
						{
							readOnlyPaths: [hooks],
						},
					)
				).args;
				expect(valuesAfter(args, "--ro-bind-try")).toEqual([hooks]);
				expect(args.indexOf("--ro-bind-try")).toBeGreaterThan(args.lastIndexOf("--bind"));
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("lets the macOS profile reach only the proxy port and denies writes to read-only paths", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-mac-proxy-"));
			const { selection, root } = fakeSelection("darwin", "sandbox-exec", fakeBwrap, {
				allowedHosts: ["registry.npmjs.org"],
			});
			try {
				const wrapped = await (selection.sandbox as ToolSandbox).wrapShell(
					sh,
					"true",
					workspace,
					{},
					{
						readOnlyPaths: [join(workspace, ".git", "hooks")],
					},
				);
				const profile = wrapped.args[1] as string;
				const port = Number(new URL(wrapped.env?.HTTPS_PROXY ?? "").port);
				expect(port).toBeGreaterThan(0);
				expect(profile).toContain("(deny network*)");
				expect(profile).toContain(`(allow network-outbound (remote ip "localhost:${port}"))`);
				expect(profile).toContain(`(subpath ${JSON.stringify(join(root, "cache"))})`);
				expect(
					profile.indexOf(`(deny file-write* (subpath ${JSON.stringify(join(workspace, ".git", "hooks"))}))`),
				).toBeGreaterThan(profile.indexOf("(allow file-write*"));
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	describe("credential files", () => {
		const sh = { shell: "/bin/sh", args: ["-c"] };

		function credentialHome(): { root: string; home: string; secret: string } {
			const root = mkdtempSync(join(tmpdir(), "pi-sandbox-secrets-"));
			const home = join(root, "home");
			mkdirSync(join(home, ".config", "gh"), { recursive: true });
			writeFileSync(join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_x\n");
			const secret = join(root, "agent", "auth.json");
			mkdirSync(join(root, "agent"));
			writeFileSync(secret, "{}");
			return { root, home, secret };
		}

		it("hides other tools' credential files from a call no person approved, and Pi's own from every call", async () => {
			const { root, home, secret } = credentialHome();
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-secrets-ws-"));
			const bin = join(root, "bin");
			mkdirSync(bin);
			writeFileSync(join(bin, "bwrap"), fakeBwrap);
			chmodSync(join(bin, "bwrap"), 0o755);
			try {
				const selection = createToolSandbox({
					platform: "linux",
					homeDir: home,
					env: { PATH: bin },
					cacheDir: join(root, "cache"),
					secretFiles: [secret],
				});
				const sandbox = selection.sandbox as ToolSandbox;
				const unapproved = (await sandbox.wrapShell(sh, "true", workspace, {}, undefined)).args;
				expect(valuesAfter(unapproved, "/dev/null")).toEqual(
					expect.arrayContaining([secret, join(home, ".npmrc")]),
				);
				expect(valuesAfter(unapproved, "--tmpfs")).toContain(join(home, ".config", "gh"));
				// A missing credential path is skipped: bwrap cannot mount over it, and the command cannot create it.
				expect(unapproved).not.toContain(join(home, ".netrc"));

				const approved = (await sandbox.wrapShell(sh, "true", workspace, {}, { passCredentials: true })).args;
				expect(valuesAfter(approved, "/dev/null")).toEqual([secret]);
				expect(valuesAfter(approved, "--tmpfs")).not.toContain(join(home, ".config", "gh"));
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("denies reading them in the macOS profile unless a person approved the call", async () => {
			const { root, home, secret } = credentialHome();
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-secrets-mac-"));
			const executable = join(root, "sandbox-exec");
			writeFileSync(executable, fakeBwrap);
			chmodSync(executable, 0o755);
			try {
				const sandbox = createToolSandbox({
					platform: "darwin",
					homeDir: home,
					sandboxExecPath: executable,
					cacheDir: join(root, "cache"),
					secretFiles: [secret],
				}).sandbox as ToolSandbox;
				const deny = (path: string) => `(deny file-read* (subpath ${JSON.stringify(path)}))`;
				const unapproved = (await sandbox.wrapShell(sh, "true", workspace, {}, undefined)).args[1] as string;
				expect(unapproved).toContain(deny(secret));
				expect(unapproved).toContain(deny(join(home, ".git-credentials")));
				const approved = (await sandbox.wrapShell(sh, "true", workspace, {}, { passCredentials: true }))
					.args[1] as string;
				expect(approved).toContain(deny(secret));
				expect(approved).not.toContain(deny(join(home, ".git-credentials")));
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	describe("read-only calls", () => {
		it("overlays the workspace, hides the home folder, and has no network or package cache", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-ro-"));
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap, {
				extraTools: ["socat"],
				allowedHosts: ["registry.npmjs.org"],
			});
			mkdirSync(join(root, "home"), { recursive: true });
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"git status",
					workspace,
					{ PATH: "/usr/bin", GITHUB_TOKEN: "t" },
					{ readOnly: true },
				);
				expect(valuesAfter(wrapped.args, "--tmp-overlay")).toEqual([workspace]);
				expect(valuesAfter(wrapped.args, "--overlay-src")).toEqual([workspace]);
				expect(valuesAfter(wrapped.args, "--tmpfs")).toContain(join(root, "home"));
				expect(valuesAfter(wrapped.args, "--bind")).toEqual([]);
				expect(wrapped.args).toContain("--unshare-net");
				expect(wrapped.args).toContain("--unshare-pid");
				expect(wrapped.env?.npm_config_cache).toBeUndefined();
				expect(wrapped.env?.HTTPS_PROXY).toBeUndefined();
				expect(wrapped.env?.GITHUB_TOKEN).toBeUndefined();
				expect(wrapped.env?.GIT_OPTIONAL_LOCKS).toBe("0");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("keeps an offline call off the network and the package cache, with its workspace writable", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-offline-"));
			const { selection, root } = fakeSelection("linux", "bwrap", fakeBwrap, {
				extraTools: ["socat"],
				allowedHosts: ["registry.npmjs.org"],
			});
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					{
						offline: true,
					},
				);
				expect(valuesAfter(wrapped.args, "--bind")).toEqual([workspace]);
				expect(wrapped.args).toContain("--unshare-net");
				expect(wrapped.env?.HTTPS_PROXY).toBeUndefined();
				expect(wrapped.env?.npm_config_cache).toBeUndefined();
				expect(wrapped.env?.GIT_OPTIONAL_LOCKS).toBe("0");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("mounts the workspace read-only where bwrap cannot overlay", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-ro-"));
			const noOverlay = `#!/bin/sh
case "$*" in *--tmp-overlay*) exit 1;; esac
exit 0
`;
			const { selection, root } = fakeSelection("linux", "bwrap", noOverlay);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					{
						readOnly: true,
					},
				);
				expect(wrapped.args).not.toContain("--tmp-overlay");
				expect(valuesAfter(wrapped.args, "--ro-bind")).toContain(workspace);
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

		it("refuses every write and the network in the macOS profile and hides the home folder's data", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-ro-"));
			const { selection, root } = fakeSelection("darwin", "sandbox-exec", fakeBwrap);
			try {
				const sandbox = selection.sandbox as ToolSandbox;
				const wrapped = await sandbox.wrapShell(
					{ shell: "/bin/sh", args: ["-c"] },
					"true",
					workspace,
					{},
					{
						readOnly: true,
					},
				);
				const profile = wrapped.args[1] as string;
				expect(profile).toContain('(deny file-write*) (allow file-write* (literal "/dev/null"))');
				expect(profile).not.toContain("/private/tmp");
				expect(profile).toContain(`(deny file-read-data (subpath ${JSON.stringify(join(root, "home"))}))`);
				expect(profile).toContain(`(allow file-read-data (subpath ${JSON.stringify(workspace)})`);
				expect(profile).toContain("(deny network*)");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});
	});

	describe.skipIf(!realOverlaySandbox())("real bubblewrap read-only calls", () => {
		it("discards workspace writes, hides the home folder but runs its tools, and has no network", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-ro-real-"));
			const home = mkdtempSync(join(tmpdir(), "pi-sandbox-ro-home-"));
			try {
				writeFileSync(join(workspace, "file.txt"), "original");
				writeFileSync(join(home, ".bash_history"), "private");
				const toolBin = join(home, ".local", "share", "tool", "v1", "bin");
				mkdirSync(toolBin, { recursive: true });
				writeFileSync(join(toolBin, "pi-tool"), "#!/bin/sh\necho tool-ran\n");
				chmodSync(join(toolBin, "pi-tool"), 0o755);
				mkdirSync(join(home, ".local", "bin"), { recursive: true });
				symlinkSync("v1", join(home, ".local", "share", "tool", "current"));
				symlinkSync("../share/tool/current/bin/pi-tool", join(home, ".local", "bin", "pi-tool"));
				const selection = createToolSandbox({ homeDir: home, allowedHosts: () => ["registry.npmjs.org"] });
				const sandbox = selection.sandbox as ToolSandbox;
				const output: string[] = [];
				const result = await createLocalShellOperations("bash", () => ({ shell: "/bin/sh", args: ["-c"] }), {
					current: () => sandbox,
				}).exec(
					[
						"echo changed > file.txt && cat file.txt",
						"touch new.txt && echo created",
						`cat ${join(home, ".bash_history")} 2>/dev/null || echo history-hidden`,
						"pi-tool",
						"curl -sS -m 3 -o /dev/null https://registry.npmjs.org 2>/dev/null || echo no-network",
					].join("\n"),
					workspace,
					{
						onData: (data) => output.push(data.toString()),
						permit: { readOnly: true },
						env: { PATH: `${join(home, ".local", "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` },
					},
				);
				const text = output.join("");
				expect(result.exitCode).toBe(0);
				expect(text).toContain("changed");
				expect(text).toContain("created");
				expect(text).toContain("history-hidden");
				expect(text).toContain("tool-ran");
				expect(text).toContain("no-network");
				expect(readFileSync(join(workspace, "file.txt"), "utf-8")).toBe("original");
				expect(existsSync(join(workspace, "new.txt"))).toBe(false);
			} finally {
				rmSync(workspace, { recursive: true, force: true });
				rmSync(home, { recursive: true, force: true });
			}
		});
	});

	describe.skipIf(!realLinuxSandbox())("real bubblewrap with the proxy bridge", () => {
		it("reaches the proxy, which refuses an unlisted host, and keeps read-only paths read-only", async () => {
			const workspace = mkdtempSync(join(tmpdir(), "pi-sandbox-real-"));
			const cache = mkdtempSync(join(tmpdir(), "pi-sandbox-real-cache-"));
			mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
			try {
				const secret = join(cache, "auth.json");
				writeFileSync(secret, "pi-secret");
				const selection = createToolSandbox({
					allowedHosts: () => ["registry.npmjs.org"],
					cacheDir: cache,
					secretFiles: [secret],
				});
				expect(selection.mode).toBe("bwrap");
				const sandbox = selection.sandbox as ToolSandbox;
				const output: string[] = [];
				const result = await createLocalShellOperations("bash", () => ({ shell: "/bin/sh", args: ["-c"] }), {
					current: () => sandbox,
				}).exec(
					[
						"curl -sS -o /dev/null https://unlisted.invalid 2>&1 | head -1",
						'mkdir -p "$npm_config_cache" && touch "$npm_config_cache/ok" && echo cache-writable',
						"touch .git/hooks/pre-commit 2>/dev/null || echo hooks-read-only",
						`echo "secret=[$(cat ${secret})]"`,
					].join("\n"),
					workspace,
					{
						onData: (data) => output.push(data.toString()),
						permit: { readOnlyPaths: [join(workspace, ".git", "hooks")] },
						env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
					},
				);
				const text = output.join("");
				expect(result.exitCode).toBe(0);
				expect(text).toContain("403");
				expect(text).toContain("cache-writable");
				expect(text).toContain("hooks-read-only");
				expect(text).toContain("secret=[]");
			} finally {
				rmSync(workspace, { recursive: true, force: true });
				rmSync(cache, { recursive: true, force: true });
			}
		});
	});
});

/** Whether this machine can run the real Linux sandbox with its proxy bridge and has curl to test it. */
function realLinuxSandbox(): boolean {
	if (process.platform !== "linux") return false;
	return ["bwrap", "socat", "curl"].every((name) =>
		(process.env.PATH ?? "").split(":").some((directory) => directory !== "" && existsSync(join(directory, name))),
	);
}

/** Whether this machine can run the real Linux sandbox with a throwaway overlay, and has curl to test it. */
function realOverlaySandbox(): boolean {
	if (!realLinuxSandbox()) return false;
	const scratch = mkdtempSync(join(tmpdir(), "pi-sandbox-overlay-probe-"));
	try {
		const result = spawnSync(
			"bwrap",
			["--ro-bind", "/", "/", "--dev", "/dev", "--overlay-src", scratch, "--tmp-overlay", scratch, "--", "true"],
			{ stdio: "ignore" },
		);
		return result.status === 0;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
