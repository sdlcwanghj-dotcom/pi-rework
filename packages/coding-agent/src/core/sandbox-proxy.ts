/**
 * The local HTTP proxy through which sandboxed shell commands reach the network. A sandboxed command
 * has no network of its own; the proxy connects it to allowlisted hosts only, on ports 80 and 443.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

/** Where a running proxy listens: a Unix socket (bound into a Linux sandbox) or a loopback TCP port (macOS). */
export type SandboxProxyEndpoint = { kind: "unix"; path: string } | { kind: "tcp"; port: number };

/** A running proxy. It does not keep the process alive and removes its socket directory at exit. */
export interface SandboxProxy {
	endpoint: SandboxProxyEndpoint;
	close(): void;
}

/** Ports a sandboxed command may reach on an allowlisted host. */
const ALLOWED_PORTS = new Set([80, 443]);

/** Asks whether a host that is not on the allowlist may be reached; resolves false to refuse it. */
export type SandboxHostApprover = (host: string, port: number) => Promise<boolean>;

/**
 * Start the proxy and resolve once it listens. `allowedHosts` is read on every connection, so a
 * settings change applies to the next request. A host not on the list is put to `askHost` (on an
 * allowed port only); the connection waits for the answer.
 */
export async function startSandboxProxy(
	kind: SandboxProxyEndpoint["kind"],
	allowedHosts: () => readonly string[],
	askHost: SandboxHostApprover = async () => false,
): Promise<SandboxProxy> {
	const gate: Gate = { allowedHosts, askHost };
	const server = createServer((request, response) => void forwardHttp(request, response, gate));
	server.on("connect", (request: IncomingMessage, client: Duplex) => void tunnel(request, client, gate));
	server.on("clientError", (_error, socket) => socket.destroy());
	const listening = new Promise<void>((resolve, reject) => {
		server.once("listening", resolve);
		server.once("error", reject);
	});
	if (kind === "unix") {
		const directory = mkdtempSync(join(tmpdir(), "pi-proxy-"));
		const path = join(directory, "proxy.sock");
		const removeDirectory = () => rmSync(directory, { recursive: true, force: true });
		process.once("exit", removeDirectory);
		server.listen(path);
		server.unref();
		await listening;
		return {
			endpoint: { kind, path },
			close() {
				server.close();
				process.off("exit", removeDirectory);
				removeDirectory();
			},
		};
	}
	server.listen(0, "127.0.0.1");
	server.unref();
	await listening;
	// A server listening on a TCP address reports an AddressInfo; the string form is for pipes.
	const { port } = server.address() as AddressInfo;
	return { endpoint: { kind, port }, close: () => server.close() };
}

/** True when `host` is listed exactly, or a `*.domain` entry covers it as a subdomain. */
export function sandboxHostAllowed(host: string, allowed: readonly string[]): boolean {
	const name = host.toLowerCase().replace(/\.$/, "");
	for (const entry of allowed) {
		const pattern = entry.toLowerCase().replace(/\.$/, "");
		if (pattern.startsWith("*.")) {
			if (name.endsWith(pattern.slice(1))) return true;
		} else if (name === pattern) return true;
	}
	return false;
}

/** What decides a connection: the allowlist, then the person for a host not on it. */
interface Gate {
	allowedHosts: () => readonly string[];
	askHost: SandboxHostApprover;
}

/** HTTPS and other TLS traffic: `CONNECT host:port`, then a byte tunnel. */
async function tunnel(request: IncomingMessage, client: Duplex, gate: Gate): Promise<void> {
	const target = parseAuthority(request.url ?? "");
	const refusal = target === undefined ? "the CONNECT target is not host:port" : await decide(target, gate);
	if (refusal !== undefined || target === undefined) {
		client.end(
			`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${refusal ?? "refused"}\n`,
		);
		return;
	}
	const upstream: Socket = connect(target.port, target.host, () => {
		client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		upstream.pipe(client);
		client.pipe(upstream);
	});
	upstream.on("error", () => client.destroy());
	client.on("error", () => upstream.destroy());
}

/** Plain HTTP: the request names an absolute URL, which the proxy forwards. */
async function forwardHttp(request: IncomingMessage, response: ServerResponse, gate: Gate): Promise<void> {
	let url: URL | undefined;
	try {
		url = new URL(request.url ?? "");
	} catch {
		url = undefined;
	}
	const target =
		url === undefined || url.protocol !== "http:"
			? undefined
			: { host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port === "" ? 80 : Number(url.port) };
	const refusal = target === undefined ? "the proxy forwards only absolute http:// URLs" : await decide(target, gate);
	if (refusal !== undefined || url === undefined || target === undefined) {
		response.writeHead(403, { "Content-Type": "text/plain", Connection: "close" });
		response.end(`${refusal ?? "refused"}\n`);
		return;
	}
	const headers = { ...request.headers };
	delete headers["proxy-connection"];
	delete headers["proxy-authorization"];
	const upstream = httpRequest(
		{
			host: target.host,
			port: target.port,
			method: request.method,
			path: `${url.pathname}${url.search}`,
			headers,
		},
		(upstreamResponse) => {
			response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
			upstreamResponse.pipe(response);
		},
	);
	upstream.on("error", () => response.destroy());
	request.pipe(upstream);
}

/** Why a target is refused, after asking about a host not on the list; undefined when allowed. */
async function decide(target: { host: string; port: number }, gate: Gate): Promise<string | undefined> {
	const refusal = refuse(target, gate.allowedHosts());
	if (refusal === undefined || !ALLOWED_PORTS.has(target.port)) return refusal;
	try {
		return (await gate.askHost(target.host, target.port)) ? undefined : refusal;
	} catch {
		return refusal;
	}
}

/** Why a target is refused, in words the command's output shows to the model; undefined when allowed. */
function refuse(target: { host: string; port: number }, allowed: readonly string[]): string | undefined {
	if (!ALLOWED_PORTS.has(target.port)) {
		return `Pi sandbox: port ${target.port} is not allowed; sandboxed commands reach only ports 80 and 443.`;
	}
	if (!sandboxHostAllowed(target.host, allowed)) {
		return `Pi sandbox: ${target.host} is not in the network allowlist (setting sandbox.allowedDomains). Ask the user to allow it or to run the command with network approval.`;
	}
	return undefined;
}

/** `host:port` or `[ipv6]:port`, as a CONNECT request names its target. */
function parseAuthority(authority: string): { host: string; port: number } | undefined {
	const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(authority);
	if (match === null) return undefined;
	const host = (match[1] ?? match[2]) as string;
	return { host, port: Number(match[3]) };
}
