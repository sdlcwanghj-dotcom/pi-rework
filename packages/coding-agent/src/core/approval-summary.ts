/**
 * The plain-language text of approval prompts: what the AI wants to do, what could happen, whether
 * it can be undone, and a suggestion, in the system language. Every sentence comes from fixed
 * templates filled with the policy's own facts (rule, path, command, host), never from the model:
 * a model steered by injected instructions must not be able to write the summary a person trusts.
 * The model's stated reason is shown on its own line, marked as unverified.
 */

import type { ToolApprovalTarget } from "./extensions/types.ts";

/** The languages approval prompts are written in. */
export type ApprovalLocale = "en" | "zh";

/** How much a confirmed call could cost if it is wrong, by policy rule. */
export type ApprovalRisk = "low" | "medium" | "high";

/** What an approval prompt is built from: the policy's decision and the call. */
export interface ApprovalPromptInput {
	toolName: string;
	rule: string | undefined;
	target: ToolApprovalTarget | undefined;
	/** The policy's technical reason, shown under the details. */
	policyReason: string;
	/** One line describing the call's input, such as the shell command. */
	inputSummary: string;
	/** The model's own explanation of why it needs the call; unverified. */
	justification: string | undefined;
	/** A fact the host adds, such as the folders a global install will write. */
	note?: string;
}

/** The answers an approval prompt offers, in the prompt's language. */
export interface ApprovalChoices {
	once: string;
	/** Absent when the call has no target narrow enough to stop asking about. */
	session?: string;
	/** Absent when the call has no target narrow enough to save. */
	always?: string;
	deny: string;
}

/**
 * The language of approval prompts. Pi has no language setting of its own, so this follows the
 * operating system's locale variables in POSIX priority order; Chinese locales get Chinese text.
 */
export function approvalLocale(env: NodeJS.ProcessEnv): ApprovalLocale {
	const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
	return locale.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/** The full text of an approval prompt: the summary first, the technical details last. */
export function approvalPrompt(input: ApprovalPromptInput, locale: ApprovalLocale): string {
	const words = WORDS[locale];
	const summary = ruleSummary(input, locale);
	const lines = [
		`[${words.risk[summary.risk]}] ${words.wants}${summary.action}`,
		`${words.effect}${summary.effect}`,
		`${words.undo}${summary.undo}`,
		`${words.advice}${summary.advice}`,
	];
	const reason = input.justification === undefined ? undefined : cleanJustification(input.justification);
	if (reason) lines.push(`${words.reason}${reason}`);
	if (input.note) lines.push(input.note);
	const target = input.target === undefined ? "" : ` · ${words.match}${describeTarget(input.target)}`;
	lines.push("", `${words.details}${words.rule}${input.rule ?? "-"}${target}`, input.policyReason, input.inputSummary);
	return lines.join("\n");
}

/** The answers of an approval prompt; `canSave` says whether the call's target is narrow enough to remember. */
export function approvalChoices(input: ApprovalPromptInput, canSave: boolean, locale: ApprovalLocale): ApprovalChoices {
	const words = WORDS[locale];
	if (!canSave) return { once: words.once, deny: words.deny };
	const scope = describeScope(input, locale);
	return {
		once: words.once,
		session: `${words.session}${scope}`,
		always: `${words.always}${scope}`,
		deny: words.deny,
	};
}

/** The prompt shown when a sandboxed command tries to reach a host that is not on the allowlist. */
export function hostApprovalPrompt(host: string, port: number, locale: ApprovalLocale): string {
	const words = WORDS[locale];
	const text = HOST_TEXT[locale];
	return [
		`[${words.risk.medium}] ${text.action(host)}`,
		`${words.effect}${text.effect}`,
		`${words.undo}${text.undo}`,
		`${words.advice}${text.advice}`,
		"",
		`${words.details}${text.details(port)}`,
	].join("\n");
}

/** The answers of a blocked-host prompt. */
export function hostApprovalChoices(host: string, locale: ApprovalLocale): { allow: string; deny: string } {
	return { allow: HOST_TEXT[locale].allow(host), deny: WORDS[locale].deny };
}

/** The question asked before saving a rule beyond the session, and its answers. */
export function saveScopeQuestion(
	projectTrusted: boolean,
	locale: ApprovalLocale,
): { title: string; project?: string; global: string } {
	const words = WORDS[locale];
	return projectTrusted
		? { title: words.saveWhere, project: words.project, global: words.global }
		: { title: words.saveWhereUntrusted, global: words.global };
}

/** The prompt line naming the folders an approved global install may write, or that none were found. */
export function globalInstallNote(manager: string, paths: readonly string[], locale: ApprovalLocale): string {
	if (locale === "zh") {
		return paths.length === 0
			? `Pi 找不到 ${manager} 的安装位置，即使允许，安装也会在沙箱里失败。`
			: `允许后，这次调用可以写入这些文件夹：${paths.join("、")}`;
	}
	return paths.length === 0
		? `Pi could not find where ${manager} installs; inside the sandbox the install will fail even if allowed.`
		: `If allowed, this call may write these folders: ${paths.join(", ")}`;
}

/** A model's reason as one short line: newlines and control characters could fake prompt lines. */
function cleanJustification(text: string): string {
	const line = text
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

function describeTarget(target: ToolApprovalTarget): string {
	return [
		...(target.path === undefined ? [] : [`path:${target.path}`]),
		...(target.command === undefined ? [] : [`command:${target.command}`]),
		...(target.host === undefined ? [] : [`host:${target.host}`]),
	].join(", ");
}

/** What a remembered answer covers, in words: the target, or the whole rule for this tool. */
function describeScope(input: ApprovalPromptInput, locale: ApprovalLocale): string {
	const scope = SCOPE_TEXT[locale];
	const target = input.target;
	if (target?.host !== undefined) return scope.host(target.host);
	if (target?.path !== undefined) return scope.path(target.path);
	if (target?.command !== undefined) return scope.command(target.command);
	return scope.rule(input.rule ?? "-", input.toolName);
}

interface RuleSummary {
	risk: ApprovalRisk;
	action: string;
	effect: string;
	undo: string;
	advice: string;
}

/** The four sentences for the call's rule, with its target filled in. */
function ruleSummary(input: ApprovalPromptInput, locale: ApprovalLocale): RuleSummary {
	const template = RULE_TEXT[locale][input.rule ?? ""] ?? RULE_TEXT[locale].default;
	const target = input.target;
	const subject = target?.path ?? target?.host ?? target?.command ?? input.toolName;
	return { ...template, action: template.action(subject) };
}

type RuleTemplate = Omit<RuleSummary, "action"> & { action: (subject: string) => string };

const WORDS = {
	en: {
		risk: { low: "Low risk", medium: "Medium risk", high: "High risk" },
		wants: "The AI wants to: ",
		effect: "What could happen: ",
		undo: "Can it be undone: ",
		advice: "Suggestion: ",
		reason: "The AI's reason (not verified): ",
		details: "Details: ",
		rule: "rule ",
		match: "match ",
		once: "Allow once",
		session: "Don't ask again this session: ",
		always: "Always allow (save to settings): ",
		deny: "Deny",
		saveWhere: "Save this approval for:",
		saveWhereUntrusted: "Save this approval in your global settings? (This project is not trusted.)",
		project: "This project",
		global: "All projects",
	},
	zh: {
		risk: { low: "低风险", medium: "中风险", high: "高风险" },
		wants: "AI 想要：",
		effect: "可能的后果：",
		undo: "能否撤销：",
		advice: "建议：",
		reason: "AI 给出的理由（未经核实）：",
		details: "技术细节：",
		rule: "规则 ",
		match: "匹配 ",
		once: "允许这一次",
		session: "本次会话内不再询问：",
		always: "永久允许（保存到设置）：",
		deny: "拒绝",
		saveWhere: "这条允许保存到：",
		saveWhereUntrusted: "保存到全局设置吗？（当前项目未被信任）",
		project: "当前项目",
		global: "所有项目",
	},
} as const;

const SCOPE_TEXT: Record<
	ApprovalLocale,
	{
		host: (host: string) => string;
		path: (path: string) => string;
		command: (command: string) => string;
		rule: (rule: string, tool: string) => string;
	}
> = {
	en: {
		host: (host) => `${host} and its subdomains`,
		path: (path) => `${path} and everything under it`,
		command: (command) => `every "${command}" command`,
		rule: (rule, tool) => `every "${rule}" request of ${tool}`,
	},
	zh: {
		host: (host) => `${host} 及其子域名`,
		path: (path) => `${path} 及其下所有内容`,
		command: (command) => `所有 ${command} 命令`,
		rule: (rule, tool) => `${tool} 的所有“${rule}”类请求`,
	},
};

const HOST_TEXT: Record<
	ApprovalLocale,
	{
		action: (host: string) => string;
		effect: string;
		undo: string;
		advice: string;
		details: (port: number) => string;
		allow: (host: string) => string;
	}
> = {
	en: {
		action: (host) =>
			`A command running in the sandbox wants to connect to ${host}, which is not on the allowed list`,
		effect: "Data from your project could be sent to that site, and files from it could be downloaded and run.",
		undo: "No. What is sent over the network cannot be taken back.",
		advice: "Allow only if you recognize the site, for example the download host of a package you are installing.",
		details: (port) => `port ${port} · the permanent list is the setting sandbox.allowedDomains`,
		allow: (host) => `Allow ${host} for this session`,
	},
	zh: {
		action: (host) => `沙箱里运行的命令想连接 ${host}，它不在允许名单里`,
		effect: "你项目里的数据可能被发到这个网站，也可能从它下载文件并运行。",
		undo: "不能。通过网络发出去的东西无法收回。",
		advice: "只有你认识这个网站时才允许，比如你正在安装的软件包的下载地址。",
		details: (port) => `端口 ${port} · 永久名单在设置 sandbox.allowedDomains 里`,
		allow: (host) => `本次会话允许访问 ${host}`,
	},
};

const RULE_TEXT: Record<ApprovalLocale, Record<string, RuleTemplate>> = {
	en: {
		"outside.workspace": {
			risk: "medium",
			action: (subject) => `read or change something outside this project: ${subject}`,
			effect: "Files elsewhere on your computer could be read or changed.",
			undo: "Not by Pi: changes outside the project are not in its checkpoints.",
			advice: "Allow only if you expected the AI to work with this location.",
		},
		"credentials.read": {
			risk: "high",
			action: (subject) => `read a file that holds passwords or keys: ${subject}`,
			effect: "The AI will see the secret; it could appear in its answers or be sent elsewhere.",
			undo: "No. A secret that was read cannot be taken back.",
			advice: "Deny unless you are sure the AI needs this file.",
		},
		"credentials.env": {
			risk: "high",
			action: () => "use a secret from your environment, such as an API key or token",
			effect: "The AI will see the secret; it could appear in its answers or be sent elsewhere.",
			undo: "No. A secret that was read cannot be taken back.",
			advice: "Deny unless you are sure the command needs this secret.",
		},
		"dependency.install": {
			risk: "medium",
			action: (subject) => `download and install software packages for this project (${subject})`,
			effect: "Installed packages run their own setup code and become part of the project.",
			undo: "Project files can be restored, but what the packages did online cannot.",
			advice: "Usually fine for well-known packages you asked for.",
		},
		"dependency.install.global": {
			risk: "high",
			action: (subject) => `install software for the whole computer with ${subject}, not just this project`,
			effect: "The installed programs run whenever you use them later, outside Pi's protection.",
			undo: "Not by Pi; you would have to uninstall it yourself.",
			advice: "Allow only if you asked for this tool.",
		},
		network: {
			risk: "medium",
			action: (subject) => `connect to the internet (${subject})`,
			effect: "Data from your project could be sent out, and content could be downloaded and run.",
			undo: "No. What is sent over the network cannot be taken back.",
			advice: "Allow only if you know and trust where it connects.",
		},
		"privilege.elevation": {
			risk: "high",
			action: (subject) => `run with administrator rights or force-stop other programs (${subject})`,
			effect: "It can change anything on this computer.",
			undo: "No. Pi cannot undo system changes.",
			advice: "Deny unless you asked for exactly this.",
		},
		"privilege.mode": {
			risk: "medium",
			action: (subject) => `change who may read, change, or run files (${subject})`,
			effect: "Files could become runnable, or readable by other users.",
			undo: "Not by Pi: permission changes are not in its checkpoints.",
			advice: "Usually needed only for scripts the AI just created.",
		},
		delete: {
			risk: "high",
			action: (subject) => `delete files: ${subject}`,
			effect: "The files will be removed.",
			undo: "Pi may not be able to restore them: they are outside its checkpoints or ignored by git.",
			advice: "Check the path carefully before allowing.",
		},
		"git.destructive": {
			risk: "high",
			action: () => "change git history or discard work (switch branches, reset, rebase, force push...)",
			effect: "Uncommitted changes, branches, or commits on a remote could be lost.",
			undo: "Only partly: Pi restores working files, not branches, commits, or remote history.",
			advice: "Allow only if you asked for this git operation.",
		},
		"shell.unknown-intent": {
			risk: "medium",
			action: (subject) => `run a command Pi cannot fully check (${subject})`,
			effect: "It could do anything your user account can, unless a sandbox limits it.",
			undo: "Partly: project files can be restored with /tree; anything else cannot.",
			advice: "Allow if you recognize the command and expected it.",
		},
		"unknown.custom-tool": {
			risk: "medium",
			action: (subject) => `use an add-on tool whose effects Pi does not know (${subject})`,
			effect: "It could read, change, or send data.",
			undo: "Unknown; it depends on the tool.",
			advice: "Allow only for add-ons you installed and trust.",
		},
		"unknown.agent-tool": {
			risk: "medium",
			action: (subject) => `let a helper agent use a tool whose effects Pi does not know (${subject})`,
			effect: "It could read, change, or send data.",
			undo: "Unknown; it depends on the tool.",
			advice: "Allow only for add-ons you installed and trust.",
		},
		default: {
			risk: "medium",
			action: (subject) => `use ${subject}`,
			effect: "A safety rule asked for your confirmation; see the details below.",
			undo: "Unknown.",
			advice: "Allow only if you expected this step.",
		},
	},
	zh: {
		"outside.workspace": {
			risk: "medium",
			action: (subject) => `读取或修改项目文件夹以外的内容：${subject}`,
			effect: "你电脑上其他位置的文件可能被读取或修改。",
			undo: "Pi 无法撤销：项目以外的改动不在它的快照里。",
			advice: "只有在你预期 AI 要处理这个位置时才允许。",
		},
		"credentials.read": {
			risk: "high",
			action: (subject) => `读取保存密码或密钥的文件：${subject}`,
			effect: "AI 会看到里面的密钥，它可能出现在回答里，或者被发送出去。",
			undo: "不能。密钥一旦被读取就无法收回。",
			advice: "除非确定 AI 需要这个文件，否则拒绝。",
		},
		"credentials.env": {
			risk: "high",
			action: () => "使用你环境变量里的密钥，比如 API key 或 token",
			effect: "AI 会看到这个密钥，它可能出现在回答里，或者被发送出去。",
			undo: "不能。密钥一旦被读取就无法收回。",
			advice: "除非确定这个命令需要它，否则拒绝。",
		},
		"dependency.install": {
			risk: "medium",
			action: (subject) => `为本项目下载并安装软件包（${subject}）`,
			effect: "安装的软件包会运行自带的安装脚本，并成为项目的一部分。",
			undo: "项目里的文件可以恢复，但软件包联网做过的事无法撤销。",
			advice: "安装你要求的、知名的软件包通常没问题。",
		},
		"dependency.install.global": {
			risk: "high",
			action: (subject) => `用 ${subject} 给整台电脑安装软件，而不只是本项目`,
			effect: "装好的程序以后每次被使用时都会运行，不受 Pi 的保护。",
			undo: "Pi 无法撤销，需要你自己卸载。",
			advice: "只有你要求安装这个工具时才允许。",
		},
		network: {
			risk: "medium",
			action: (subject) => `连接互联网（${subject}）`,
			effect: "项目里的数据可能被发出去，也可能下载内容并运行。",
			undo: "不能。通过网络发出去的东西无法收回。",
			advice: "只有你了解并信任它要连接的地方时才允许。",
		},
		"privilege.elevation": {
			risk: "high",
			action: (subject) => `用管理员权限运行，或者强制结束其他程序（${subject}）`,
			effect: "它可以改动这台电脑上的任何东西。",
			undo: "不能。Pi 无法撤销系统层面的改动。",
			advice: "除非这正是你要求的操作，否则拒绝。",
		},
		"privilege.mode": {
			risk: "medium",
			action: (subject) => `修改文件的读写和执行权限（${subject}）`,
			effect: "文件可能变得可以直接运行，或者能被其他用户读取。",
			undo: "Pi 无法撤销：权限改动不在它的快照里。",
			advice: "通常只有 AI 刚创建的脚本才需要这样做。",
		},
		delete: {
			risk: "high",
			action: (subject) => `删除文件：${subject}`,
			effect: "这些文件会被删除。",
			undo: "Pi 可能无法恢复：它们在快照范围之外，或者被 git 忽略。",
			advice: "允许之前请仔细核对路径。",
		},
		"git.destructive": {
			risk: "high",
			action: () => "修改 git 历史或丢弃工作内容（切换分支、重置、变基、强制推送等）",
			effect: "未提交的改动、分支，或者远端仓库里的提交可能丢失。",
			undo: "只能部分撤销：Pi 能恢复工作区文件，不能恢复分支、提交和远端历史。",
			advice: "只有你要求做这个 git 操作时才允许。",
		},
		"shell.unknown-intent": {
			risk: "medium",
			action: (subject) => `运行一个 Pi 无法完全检查的命令（${subject}）`,
			effect: "如果没有沙箱限制，它能做你这个用户账号能做的任何事。",
			undo: "部分可以：项目文件能用 /tree 恢复，其他改动不能。",
			advice: "你认识这个命令、并且预期它会运行时再允许。",
		},
		"unknown.custom-tool": {
			risk: "medium",
			action: (subject) => `使用一个 Pi 不了解其作用的扩展工具（${subject}）`,
			effect: "它可能读取、修改或发送数据。",
			undo: "不确定，取决于这个工具。",
			advice: "只对你自己安装并信任的扩展允许。",
		},
		"unknown.agent-tool": {
			risk: "medium",
			action: (subject) => `让辅助 agent 使用一个 Pi 不了解其作用的工具（${subject}）`,
			effect: "它可能读取、修改或发送数据。",
			undo: "不确定，取决于这个工具。",
			advice: "只对你自己安装并信任的扩展允许。",
		},
		default: {
			risk: "medium",
			action: (subject) => `使用 ${subject}`,
			effect: "一条安全规则要求你确认，详见下方技术细节。",
			undo: "不确定。",
			advice: "只有你预期会有这一步时才允许。",
		},
	},
};
