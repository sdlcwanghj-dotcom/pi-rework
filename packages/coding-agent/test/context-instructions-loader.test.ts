import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("context instruction diagnostics from the loader", () => {
	it("reports the budget and a global/project conflict on reload", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-context-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir);
		mkdirSync(cwd);
		writeFileSync(join(agentDir, "AGENTS.md"), "Never run the full test suite before checking types\n");
		writeFileSync(join(cwd, "AGENTS.md"), "Always run the full test suite before checking types\n");
		const loader = new DefaultResourceLoader({ cwd, agentDir, contextInstructionsBudget: 5 });
		await loader.reload();
		const messages = loader
			.getAgentsFiles()
			.diagnostics.map((diagnostic) => diagnostic.message)
			.join("\n");
		expect(messages).toContain("over the 5-token budget");
		expect(messages).toContain("Global and project instructions conflict");
	});
});
