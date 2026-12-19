import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatStockProvidersHint, readStockProviderIds } from "../src/core/auth-guidance.ts";

describe("auth guidance", () => {
	it("names the providers a stock install holds and skips unreadable files", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-auth-guidance-"));
		try {
			const path = join(dir, "auth.json");
			writeFileSync(path, JSON.stringify({ anthropic: { type: "oauth" }, openai: { type: "api_key" } }));
			expect(readStockProviderIds(path)).toEqual(["anthropic", "openai"]);
			expect(formatStockProvidersHint(["anthropic"])).toContain("anthropic");
			expect(formatStockProvidersHint([])).toBeUndefined();
			expect(readStockProviderIds(join(dir, "missing.json"))).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
