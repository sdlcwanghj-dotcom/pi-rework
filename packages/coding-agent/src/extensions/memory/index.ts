/**
 * The memory tools as a built-in extension: `task_memory` for the current task, and
 * `propose_memory` with `/remember` for cross-session project memory. The CLI loads it; SDK users
 * add `createMemoryExtension()` to their extension factories.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createProposeMemoryToolDefinition, registerRememberCommand } from "./proposals.ts";
import { createTaskMemoryToolDefinition } from "./tool.ts";

export function createMemoryExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			createTaskMemoryToolDefinition({ appendEntry: (customType, data) => pi.appendEntry(customType, data) }),
		);
		pi.registerTool(createProposeMemoryToolDefinition(pi));
		registerRememberCommand(pi);
	};
}

export default createMemoryExtension();
