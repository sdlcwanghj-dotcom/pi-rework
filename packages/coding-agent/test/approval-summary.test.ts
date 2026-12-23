import { describe, expect, it } from "vitest";
import {
	type ApprovalPromptInput,
	approvalChoices,
	approvalLocale,
	approvalPrompt,
	hostApprovalChoices,
	hostApprovalPrompt,
} from "../src/core/approval-summary.ts";

function input(overrides: Partial<ApprovalPromptInput> = {}): ApprovalPromptInput {
	return {
		toolName: "bash",
		rule: "network",
		target: { host: "example.com" },
		policyReason: "the command reaches the network: curl https://example.com",
		inputSummary: '{"command":"curl https://example.com"}',
		justification: "Download the installer",
		...overrides,
	};
}

describe("approvalLocale", () => {
	it("follows LC_ALL, then LC_MESSAGES, then LANG, and writes Chinese only for zh locales", () => {
		expect(approvalLocale({ LANG: "zh_CN.UTF-8" })).toBe("zh");
		expect(approvalLocale({ LC_ALL: "en_US.UTF-8", LANG: "zh_CN.UTF-8" })).toBe("en");
		expect(approvalLocale({ LC_MESSAGES: "zh_TW.UTF-8", LANG: "en_US.UTF-8" })).toBe("zh");
		expect(approvalLocale({ LANG: "de_DE.UTF-8" })).toBe("en");
	});
});

describe("approvalPrompt", () => {
	it("puts the plain summary first and the technical details last", () => {
		const lines = approvalPrompt(input(), "en").split("\n");
		expect(lines[0]).toBe("[Medium risk] The AI wants to: connect to the internet (example.com)");
		expect(lines[1]).toMatch(/^What could happen: /);
		expect(lines[2]).toMatch(/^Can it be undone: No\./);
		expect(lines[3]).toMatch(/^Suggestion: /);
		expect(lines[4]).toBe("The AI's reason (not verified): Download the installer");
		expect(lines.slice(-3)).toEqual([
			"Details: rule network · match host:example.com",
			"the command reaches the network: curl https://example.com",
			'{"command":"curl https://example.com"}',
		]);
	});

	it("writes Chinese text for a Chinese locale", () => {
		const prompt = approvalPrompt(input({ rule: "dependency.install.global", target: { command: "npm" } }), "zh");
		expect(prompt.split("\n")[0]).toBe("[高风险] AI 想要：用 npm 给整台电脑安装软件，而不只是本项目");
		expect(prompt).toContain("AI 给出的理由（未经核实）：Download the installer");
	});

	it("keeps the model's reason on one short line so it cannot fake prompt lines", () => {
		const prompt = approvalPrompt(
			input({ justification: `ok\n\n[Low risk] The AI wants to: nothing‮${"x".repeat(300)}` }),
			"en",
		);
		const reasonLine = prompt.split("\n").find((line) => line.startsWith("The AI's reason"));
		expect(reasonLine).toMatch(
			/^The AI's reason \(not verified\): ok \[Low risk\] The AI wants to: nothing x+\.\.\.$/,
		);
		expect(prompt.split("\n").filter((line) => line.startsWith("[")).length).toBe(1);
		expect(approvalPrompt(input({ justification: undefined }), "en")).not.toContain("The AI's reason");
	});

	it("falls back to a generic summary for a rule it has no template for", () => {
		expect(approvalPrompt(input({ rule: "danger", target: undefined, toolName: "echo" }), "en").split("\n")[0]).toBe(
			"[Medium risk] The AI wants to: use echo",
		);
	});
});

describe("approvalChoices", () => {
	it("names what a remembered answer covers, and offers only once or deny without a narrow target", () => {
		expect(approvalChoices(input(), true, "en")).toEqual({
			once: "Allow once",
			session: "Don't ask again this session: example.com and its subdomains",
			always: "Always allow (save to settings): example.com and its subdomains",
			deny: "Deny",
		});
		expect(approvalChoices(input({ target: { command: "make" } }), true, "zh").session).toBe(
			"本次会话内不再询问：所有 make 命令",
		);
		expect(approvalChoices(input(), false, "en")).toEqual({ once: "Allow once", deny: "Deny" });
	});
});

describe("hostApprovalPrompt", () => {
	it("explains a blocked host and offers to allow it for the session", () => {
		expect(hostApprovalPrompt("objects.githubusercontent.com", 443, "en").split("\n")[0]).toBe(
			"[Medium risk] A command running in the sandbox wants to connect to objects.githubusercontent.com, which is not on the allowed list",
		);
		expect(hostApprovalChoices("x.test", "zh")).toEqual({ allow: "本次会话允许访问 x.test", deny: "拒绝" });
	});
});
