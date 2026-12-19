import { describe, expect, it } from "vitest";
import {
	approvalRuleMatches,
	approvalRuleRequiresTarget,
	approvalTargetCovers,
	formatApprovalRule,
} from "../src/core/approval-rules.ts";

describe("approval rules", () => {
	it("matches a path prefix only on a path boundary", () => {
		expect(approvalTargetCovers({ path: "/srv/build" }, { path: "/srv/build" })).toBe(true);
		expect(approvalTargetCovers({ path: "/srv/build" }, { path: "/srv/build/out" })).toBe(true);
		expect(approvalTargetCovers({ path: "/srv/build" }, { path: "/srv/build-old" })).toBe(false);
		expect(approvalTargetCovers({ path: "/srv/build/" }, { path: "/srv/build/out" })).toBe(true);
	});

	it("matches a command only by its normalized first word", () => {
		expect(approvalTargetCovers({ command: "rm" }, { command: "rm" })).toBe(true);
		expect(approvalTargetCovers({ command: "rm" }, { command: "git" })).toBe(false);
	});

	it("matches a host and its subdomains, not a lookalike suffix", () => {
		expect(approvalTargetCovers({ host: "example.com" }, { host: "api.example.com" })).toBe(true);
		expect(approvalTargetCovers({ host: "example.com" }, { host: "EXAMPLE.com" })).toBe(true);
		expect(approvalTargetCovers({ host: "example.com" }, { host: "badexample.com" })).toBe(false);
	});

	it("does not let a targetless rule cover a call with a target", () => {
		expect(approvalRuleMatches({ rule: "delete", toolName: "bash" }, "bash", "delete", { path: "/srv/a" })).toBe(
			false,
		);
		expect(approvalRuleMatches({ rule: "delete", toolName: "bash" }, "bash", "delete", undefined)).toBe(true);
	});

	it("requires a target for rules that would otherwise be too broad", () => {
		expect(approvalRuleRequiresTarget("outside.workspace")).toBe(true);
		expect(approvalRuleRequiresTarget("network")).toBe(true);
		expect(approvalRuleRequiresTarget("delete")).toBe(true);
		expect(approvalRuleRequiresTarget("custom-tool")).toBe(false);
	});

	it("formats every target field in one line", () => {
		expect(
			formatApprovalRule({
				rule: "outside.workspace",
				toolName: "bash",
				target: { path: "/srv/build", command: "rm", host: "example.com" },
			}),
		).toBe("outside.workspace for bash (path:/srv/build, command:rm, host:example.com)");
	});
});
