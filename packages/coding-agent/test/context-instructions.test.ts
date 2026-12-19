import { describe, expect, it } from "vitest";
import {
	checkContextInstructionBudget,
	checkContextInstructionConflicts,
	estimateContextTokens,
} from "../src/core/context-instructions.ts";

function files(...contents: Array<[string, string]>) {
	return contents.map(([path, content]) => ({ path, content }));
}

describe("context instruction budget", () => {
	it("stays quiet under the budget and warns above it, naming the dominant file", () => {
		const small = files(["/repo/AGENTS.md", "Run npm run check before committing."]);
		expect(checkContextInstructionBudget(small, 1000)).toBeUndefined();

		const large = files(["/repo/AGENTS.md", "rule line\n".repeat(1000)], ["/repo/packages/app/AGENTS.md", "short"]);
		expect(estimateContextTokens(large)).toBeGreaterThan(100);
		const warning = checkContextInstructionBudget(large, 100);
		expect(warning?.message).toContain("over the 100-token budget");
		expect(warning?.message).toContain("/repo/AGENTS.md");
		expect(warning?.path).toBe("/repo/AGENTS.md");
	});
});

describe("context instruction conflicts", () => {
	const global = (file: { path: string }) => file.path.startsWith("/home/agent/");

	it("reports a global rule contradicted by a project rule", () => {
		const diagnostics = checkContextInstructionConflicts(
			files(
				["/home/agent/AGENTS.md", "Never run the test suite during a build"],
				["/repo/AGENTS.md", "Always run the test suite during a build"],
			),
			global,
			"/repo",
		);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0].message).toContain("AGENTS.md:1");
		expect(diagnostics[0].message).toContain("conflicts with");
	});

	it("does not treat two negations as a conflict", () => {
		const diagnostics = checkContextInstructionConflicts(
			files(
				["/home/agent/AGENTS.md", "Never run tests, not even the slow ones"],
				["/repo/AGENTS.md", "Run tests, not even the slow ones"],
			),
			global,
			"/repo",
		);
		expect(diagnostics).toEqual([]);
	});

	it("compares CJK directives without spaces", () => {
		const diagnostics = checkContextInstructionConflicts(
			files(["/home/agent/AGENTS.md", "不要修改公共接口定义"], ["/repo/AGENTS.md", "修改公共接口定义"]),
			global,
			"/repo",
		);
		expect(diagnostics).toHaveLength(1);
		expect(diagnostics[0].message).toContain("不要修改公共接口定义");
	});

	it("does not report identical polarity", () => {
		const diagnostics = checkContextInstructionConflicts(
			files(
				["/home/agent/AGENTS.md", "Always run the full test suite"],
				["/repo/AGENTS.md", "Always run the full test suite"],
			),
			global,
			"/repo",
		);
		expect(diagnostics).toEqual([]);
	});
});
