import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSandboxCredentialName, type SandboxEnvRequest, sandboxEnv } from "../src/core/sandbox-env.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function request(overrides: Partial<SandboxEnvRequest> = {}): SandboxEnvRequest {
	return {
		command: "true",
		permit: undefined,
		cacheDir: undefined,
		proxyPort: undefined,
		passEnv: [],
		homeDir: "/home/dev",
		...overrides,
	};
}

function temporary(): string {
	const root = mkdtempSync(join(tmpdir(), "pi-sandbox-env-"));
	roots.push(root);
	return root;
}

describe("credential variables", () => {
	const host = {
		PATH: "/usr/bin",
		GITHUB_TOKEN: "ghp_x",
		OPENAI_API_KEY: "sk-x",
		AWS_SECRET_ACCESS_KEY: "x",
		npm_config__auth: "x",
		DB_PASSWORD: "x",
		SSH_AUTH_SOCK: "/run/agent",
		HOME: "/home/dev",
	};

	it("removes them from a call no person approved, and keeps everything else", () => {
		const env = sandboxEnv(host, request());
		expect(env).toEqual({ PATH: "/usr/bin", npm_config__auth: "x", HOME: "/home/dev" });
	});

	it("keeps the variables the user listed in passEnv", () => {
		const env = sandboxEnv(host, request({ passEnv: ["GITHUB_TOKEN"] }));
		expect(env.GITHUB_TOKEN).toBe("ghp_x");
		expect(env.OPENAI_API_KEY).toBeUndefined();
	});

	it("keeps all of them for a call a person approved", () => {
		expect(sandboxEnv(host, request({ permit: { passCredentials: true } }))).toEqual(host);
	});

	it("matches names in any case and the SSH agent socket", () => {
		for (const name of ["api_key", "Npm_Token", "CLIENT_SECRET", "GOOGLE_APPLICATION_CREDENTIALS", "SSH_AUTH_SOCK"]) {
			expect(isSandboxCredentialName(name), name).toBe(true);
		}
		for (const name of ["PATH", "HOME", "LANG", "SSH_CONNECTION"])
			expect(isSandboxCredentialName(name), name).toBe(false);
	});
});

describe("package caches", () => {
	it("sets pnpm's store and copy import only for a command that runs pnpm", () => {
		const cacheDir = temporary();
		const plain = sandboxEnv({}, request({ cacheDir, command: "npm install" }));
		expect(plain.npm_config_cache).toBe(join(cacheDir, "npm"));
		expect(plain.npm_config_store_dir).toBeUndefined();
		const pnpm = sandboxEnv({}, request({ cacheDir, command: "cd app && pnpm install" }));
		expect(pnpm.npm_config_store_dir).toBe(join(cacheDir, "pnpm-store"));
		expect(pnpm.npm_config_package_import_method).toBe("clone-or-copy");
		expect(sandboxEnv({}, request({ cacheDir, command: "ls pnpm-lock.yaml" })).npm_config_store_dir).toBeUndefined();
	});

	it("gives cargo its own home with the user's configuration linked in", () => {
		const root = temporary();
		const cacheDir = join(root, "cache");
		const cargoHome = join(root, "home", ".cargo");
		mkdirSync(cacheDir);
		mkdirSync(cargoHome, { recursive: true });
		writeFileSync(join(cargoHome, "config.toml"), "[source.crates-io]\n");
		const env = sandboxEnv({}, request({ cacheDir, homeDir: join(root, "home") }));
		expect(env.CARGO_HOME).toBe(join(cacheDir, "cargo"));
		expect(readlinkSync(join(cacheDir, "cargo", "config.toml"))).toBe(join(cargoHome, "config.toml"));
		expect(existsSync(join(cacheDir, "cargo", "credentials.toml"))).toBe(false);
	});

	it("leaves cargo's home alone for an approved cargo install that may write it", () => {
		const cacheDir = temporary();
		const env = sandboxEnv(
			{ CARGO_HOME: "/home/dev/.cargo" },
			request({ cacheDir, permit: { outsideWorkspace: ["/home/dev/.cargo"] } }),
		);
		expect(env.CARGO_HOME).toBe("/home/dev/.cargo");
	});
});

describe("proxy variables", () => {
	it("points HTTP clients at the proxy and drops NO_PROXY", () => {
		const env = sandboxEnv({ NO_PROXY: "example.com" }, request({ proxyPort: 3128 }));
		expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
		expect(env.http_proxy).toBe("http://127.0.0.1:3128");
		expect(env.NODE_USE_ENV_PROXY).toBe("1");
		expect(env.NO_PROXY).toBeUndefined();
	});
});
