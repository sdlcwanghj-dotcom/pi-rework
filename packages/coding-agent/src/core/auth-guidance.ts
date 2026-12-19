import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getDocsPath } from "../config.ts";
import { stripBom } from "../utils/text.ts";

const UNKNOWN_PROVIDER = "unknown";

export function getProviderLoginHelp(): string {
	return [
		"Use /login to log into a provider via OAuth or API key. See:",
		`  ${join(getDocsPath(), "providers.md")}`,
		`  ${join(getDocsPath(), "models.md")}`,
	].join("\n");
}

export function formatNoModelsAvailableMessage(): string {
	return `No models available. ${getProviderLoginHelp()}`;
}

/**
 * A rework build uses its own agent directory, so a provider logged into the stock install is not
 * logged into this one. Listing those providers lets the user log in only to what they already use.
 */
export function formatStockProvidersHint(providerIds: readonly string[]): string | undefined {
	if (providerIds.length === 0) return undefined;
	return `Stock pi install has credentials for: ${providerIds.join(", ")}. Log in to the providers you need here as well.`;
}

/** Provider ids that hold a credential in `auth.json`; unreadable entries are skipped. */
export function readStockProviderIds(stockAuthPath: string): string[] {
	try {
		const data = JSON.parse(stripBom(readFileSync(stockAuthPath, "utf-8"))) as unknown;
		if (typeof data !== "object" || data === null || Array.isArray(data)) return [];
		return Object.keys(data);
	} catch {
		return [];
	}
}

export function formatNoModelSelectedMessage(): string {
	return `No model selected.\n\n${getProviderLoginHelp()}\n\nThen use /model to select a model.`;
}

export function formatNoApiKeyFoundMessage(provider: string): string {
	const providerDisplay = provider === UNKNOWN_PROVIDER ? "the selected model" : provider;
	return `No API key found for ${providerDisplay}.\n\n${getProviderLoginHelp()}`;
}
