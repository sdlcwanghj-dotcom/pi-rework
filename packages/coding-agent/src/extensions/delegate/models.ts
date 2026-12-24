/**
 * Which model a task runs on. A task names a tier, never a model id: `default` is the parent's
 * model, `fast` is the cheaper model the user configured for searches and surveys. The parent
 * model cannot pick an unknown or more expensive model by writing its id.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { findExactModelReferenceMatch } from "../../core/model-resolver.ts";

/** The model tiers a task may ask for. */
export const TASK_TIERS = ["default", "fast"] as const;

export type TaskTier = (typeof TASK_TIERS)[number];

/** The model one task runs on, and why it is not the tier's model when it fell back to the parent's. */
export interface TaskModel {
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	/** Set when `fast` fell back to the parent's model. */
	note?: string;
}

/** What choosing a model needs from the session. */
export interface TaskModelContext {
	parent: Model<Api>;
	parentThinking: ThinkingLevel;
	/** Models with credentials, from the parent's model registry. */
	available: readonly Model<Api>[];
	/** The `delegate.fastModel` setting, `provider/id`. */
	fastModel: string | undefined;
}

/**
 * Choose the model of a task's tier. `fast` uses `delegate.fastModel` when it names a model with
 * credentials, else the parent's model with a note. The parent's thinking level is kept where the
 * model supports it and lowered to the nearest level it does.
 */
export function chooseTaskModel(tier: TaskTier, context: TaskModelContext): TaskModel {
	if (tier === "default") return { model: context.parent, thinkingLevel: context.parentThinking };
	if (context.fastModel === undefined || context.fastModel.trim() === "") {
		return parentWithNote(context, "tier fast asked, but the delegate.fastModel setting is not set");
	}
	const model = findExactModelReferenceMatch(context.fastModel, context.available);
	if (model === undefined) {
		return parentWithNote(
			context,
			`tier fast asked, but delegate.fastModel \`${context.fastModel}\` is unknown or has no credentials`,
		);
	}
	return { model, thinkingLevel: clampThinkingLevel(model, context.parentThinking) as ThinkingLevel };
}

function parentWithNote(context: TaskModelContext, note: string): TaskModel {
	return { model: context.parent, thinkingLevel: context.parentThinking, note: `${note}; ran on the parent's model` };
}
