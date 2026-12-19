/**
 * Permission Gate Extension
 *
 * Prompts for confirmation before running potentially dangerous bash commands.
 * Patterns checked: rm -rf, sudo, chmod/chown 777
 *
 * This is only a narrower warning for commands a user already asked for. Run Pi in a container or
 * sandbox when you need a boundary (`docs/containerization.md`).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const dangerousPatterns = [/\brm\s+(-rf?|--recursive)/i, /\bsudo\b/i, /\b(chmod|chown)\b.*777/i];

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;

		const command = typeof event.input.command === "string" ? event.input.command : "";
		const isDangerous = dangerousPatterns.some((p: RegExp) => p.test(command));

		if (isDangerous) {
			if (!ctx.hasUI) {
				return { decision: "deny", reason: "Dangerous command blocked (no UI for confirmation)" };
			}

			const choice = await ctx.ui.select(`Dangerous command:\n\n  ${command}\n\nAllow?`, ["Yes", "No"]);

			if (choice !== "Yes") {
				return { decision: "deny", reason: "Blocked by user" };
			}
		}

		return undefined;
	});
}
