/** Approval rules a user saved after confirming a tool call, and the scopes they live in. */

import type { ToolApprovalTarget } from "./extensions/types.ts";

/** Where a saved rule applies: this session only, this project's settings, or every project. */
export type ToolApprovalScope = "session" | "project" | "global";

export type { ToolApprovalTarget } from "./extensions/types.ts";

/** Policy rules whose approval must name the path, command, or host it covers. */
const RULES_REQUIRING_TARGET = new Set(["outside.workspace", "network", "delete", "dependency.install.global"]);

/** A saved rule: a policy rule name, limited to one tool and, when the policy names one, one target. */
export interface ToolApprovalRule {
	rule: string;
	toolName?: string;
	/** The call's target; absent only for rules that apply to every call of the rule and tool. */
	target?: ToolApprovalTarget;
}

/** A saved rule together with the scope that holds it. */
export interface ScopedToolApprovalRule extends ToolApprovalRule {
	scope: ToolApprovalScope;
}

/** True when both rules name the same rule, tool, and target. */
export function approvalRulesEqual(left: ToolApprovalRule, right: ToolApprovalRule): boolean {
	return (
		left.rule === right.rule && left.toolName === right.toolName && approvalTargetsEqual(left.target, right.target)
	);
}

/** True when `rule` was saved for a call of `toolName` under `policyRule` and `target` it covers. */
export function approvalRuleMatches(
	rule: ToolApprovalRule,
	toolName: string,
	policyRule: string | undefined,
	target: ToolApprovalTarget | undefined,
): boolean {
	if (rule.rule !== policyRule || (rule.toolName !== undefined && rule.toolName !== toolName)) return false;
	if (rule.target === undefined) return target === undefined;
	return target !== undefined && approvalTargetCovers(rule.target, target);
}

/** Whether a saved rule must carry a target to be narrow enough for its policy rule. */
export function approvalRuleRequiresTarget(policyRule: string): boolean {
	return RULES_REQUIRING_TARGET.has(policyRule);
}

/** True when every field of `saved` covers the matching field of `call`. */
export function approvalTargetCovers(saved: ToolApprovalTarget, call: ToolApprovalTarget): boolean {
	if (saved.path !== undefined && (call.path === undefined || !pathPrefixCovers(saved.path, call.path))) return false;
	if (saved.command !== undefined && saved.command !== call.command) return false;
	if (saved.host !== undefined && (call.host === undefined || !hostCovers(saved.host, call.host))) return false;
	return true;
}

/** Add a rule unless an equal one is already listed. */
export function addUniqueApprovalRule(rules: readonly ToolApprovalRule[], rule: ToolApprovalRule): ToolApprovalRule[] {
	return rules.some((existing) => approvalRulesEqual(existing, rule)) ? [...rules] : [...rules, rule];
}

/** Remove every rule equal to `rule`; returns the remaining list. */
export function removeApprovalRule(rules: readonly ToolApprovalRule[], rule: ToolApprovalRule): ToolApprovalRule[] {
	return rules.filter((existing) => !approvalRulesEqual(existing, rule));
}

/** A rule's one-line form for `/approvals` and approval prompts. */
export function formatApprovalRule(rule: ToolApprovalRule): string {
	const parts = [rule.rule];
	if (rule.toolName !== undefined) parts.push(`for ${rule.toolName}`);
	if (rule.target !== undefined) parts.push(`(${describeApprovalTarget(rule.target)})`);
	return parts.join(" ");
}

/** A target's fields as `path:`, `command:`, and `host:` text, separated by commas. */
export function describeApprovalTarget(target: ToolApprovalTarget): string {
	return [
		...(target.path === undefined ? [] : [`path:${target.path}`]),
		...(target.command === undefined ? [] : [`command:${target.command}`]),
		...(target.host === undefined ? [] : [`host:${target.host}`]),
	].join(", ");
}

function approvalTargetsEqual(left: ToolApprovalTarget | undefined, right: ToolApprovalTarget | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	return left.path === right.path && left.command === right.command && left.host === right.host;
}

/** `/build` covers `/build/out`, but `/build` does not cover `/build-old`. */
function pathPrefixCovers(prefix: string, path: string): boolean {
	const normalizedPrefix = prefix.length > 1 && prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
	return path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`);
}

/** `example.com` covers `api.example.com`, but not `badexample.com`. */
function hostCovers(saved: string, host: string): boolean {
	const normalizedHost = host.toLowerCase();
	const normalizedSaved = saved.toLowerCase();
	return normalizedHost === normalizedSaved || normalizedHost.endsWith(`.${normalizedSaved}`);
}
