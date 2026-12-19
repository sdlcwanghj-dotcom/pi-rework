/**
 * The `task_memory` tool as a built-in extension. The CLI loads it; SDK users add
 * `createMemoryExtension()` to their extension factories.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createTaskMemoryToolDefinition } from "./tool.ts";

export function createMemoryExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool(
			createTaskMemoryToolDefinition({ appendEntry: (customType, data) => pi.appendEntry(customType, data) }),
		);
	};
}

export default createMemoryExtension();
