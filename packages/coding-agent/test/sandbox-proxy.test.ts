import { existsSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import { type SandboxProxy, sandboxHostAllowed, startSandboxProxy } from "../src/core/sandbox-proxy.ts";

/** Send a CONNECT through the proxy's TCP endpoint and return the status line and body it answers with. */
function connectThrough(proxy: SandboxProxy, target: string): Promise<string> {
	return new Promise((resolve, reject) => {
		if (proxy.endpoint.kind !== "tcp") throw new Error("expected a TCP proxy");
		const socket = connect(proxy.endpoint.port, "127.0.0.1", () => {
			socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
		});
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk.toString();
		});
		socket.on("close", () => resolve(data));
		socket.on("error", reject);
	});
}

describe("sandboxHostAllowed", () => {
	it("matches listed hosts exactly and *.domain entries by subdomain", () => {
		const allowed = ["registry.npmjs.org", "*.example.com"];
		expect(sandboxHostAllowed("registry.npmjs.org", allowed)).toBe(true);
		expect(sandboxHostAllowed("REGISTRY.npmjs.org.", allowed)).toBe(true);
		expect(sandboxHostAllowed("npmjs.org", allowed)).toBe(false);
		expect(sandboxHostAllowed("evil-registry.npmjs.org", allowed)).toBe(false);
		expect(sandboxHostAllowed("api.example.com", allowed)).toBe(true);
		expect(sandboxHostAllowed("example.com", allowed)).toBe(false);
		expect(sandboxHostAllowed("badexample.com", allowed)).toBe(false);
	});
});

describe("startSandboxProxy", () => {
	it("refuses a CONNECT to an unlisted host or a port other than 80 and 443", async () => {
		const proxy = await startSandboxProxy("tcp", () => ["registry.npmjs.org"]);
		try {
			const host = await connectThrough(proxy, "unlisted.invalid:443");
			expect(host).toMatch(/^HTTP\/1\.1 403/);
			expect(host).toContain("unlisted.invalid is not in the network allowlist");
			const port = await connectThrough(proxy, "registry.npmjs.org:22");
			expect(port).toMatch(/^HTTP\/1\.1 403/);
			expect(port).toContain("port 22 is not allowed");
		} finally {
			proxy.close();
		}
	});

	it("reads the allowlist at each request", async () => {
		let allowed: string[] = [];
		const proxy = await startSandboxProxy("tcp", () => allowed);
		try {
			expect(await connectThrough(proxy, "localhost:22")).toContain("port 22");
			expect(await connectThrough(proxy, "localhost:443")).toContain("not in the network allowlist");
			allowed = ["localhost"];
			// Listed now: the proxy tries the host, so the answer is no longer the allowlist refusal.
			expect(await connectThrough(proxy, "localhost:443")).not.toContain("not in the network allowlist");
		} finally {
			proxy.close();
		}
	});

	it("asks about an unlisted host on an allowed port, and refuses it when the answer is no", async () => {
		const asked: string[] = [];
		const proxy = await startSandboxProxy(
			"tcp",
			() => [],
			async (host, port) => {
				asked.push(`${host}:${port}`);
				return host === "localhost";
			},
		);
		try {
			expect(await connectThrough(proxy, "unlisted.invalid:443")).toContain("not in the network allowlist");
			// Allowed: the proxy tries the host, so the answer is no longer the allowlist refusal.
			expect(await connectThrough(proxy, "localhost:443")).not.toContain("not in the network allowlist");
			expect(await connectThrough(proxy, "localhost:22")).toContain("port 22");
			expect(asked).toEqual(["unlisted.invalid:443", "localhost:443"]);
		} finally {
			proxy.close();
		}
	});

	it("refuses a plain HTTP request to an unlisted host", async () => {
		const proxy = await startSandboxProxy("tcp", () => []);
		try {
			if (proxy.endpoint.kind !== "tcp") throw new Error("expected a TCP proxy");
			const port = proxy.endpoint.port;
			const status = await new Promise<number | undefined>((resolve, reject) => {
				const req = request(
					{ host: "127.0.0.1", port, path: "http://unlisted.invalid/", headers: { Host: "unlisted.invalid" } },
					(res) => {
						res.resume();
						resolve(res.statusCode);
					},
				);
				req.on("error", reject);
				req.end();
			});
			expect(status).toBe(403);
		} finally {
			proxy.close();
		}
	});

	it("listens on a Unix socket that exists when it returns and is removed on close", async () => {
		const proxy = await startSandboxProxy("unix", () => []);
		if (proxy.endpoint.kind !== "unix") throw new Error("expected a Unix proxy");
		const path = proxy.endpoint.path;
		expect(existsSync(path)).toBe(true);
		proxy.close();
		expect(existsSync(path)).toBe(false);
	});
});
