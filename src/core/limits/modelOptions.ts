/** Values accepted by model configuration; availability remains provider-specific. */
export const MODEL_REASONING_EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
] as const;
export type ModelReasoningEffort = (typeof MODEL_REASONING_EFFORTS)[number];

/** Convenient model IDs, not an account entitlement or provider capability list. */
export const OPENAI_MODEL_PRESETS = [
	{ value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
	{ value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
	{ value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
	{ value: "gpt-6-luna", label: "GPT-6 Luna" },
];
export const ANTHROPIC_MODEL_PRESETS = [
	{ value: "claude-opus-5-5", label: "Claude Opus 5.5" },
	{ value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
	{ value: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
	{ value: "claude-fable-5-2", label: "Claude Fable 5.2" },
];
export const MODEL_PRESETS = [
	...OPENAI_MODEL_PRESETS,
	...ANTHROPIC_MODEL_PRESETS,
];

const previousModelDisplayNames = new Map([
	["gpt-6.1-sol", "GPT-6.1 Sol"],
	["gpt-5.6-sol", "GPT-5.6 Sol"],
	["gpt-6-astra", "GPT-6 Astra"],
	["gpt-5.6-terra", "GPT-5.6 Terra"],
	["gpt-5.6-luna", "GPT-5.6 Luna"],
	["gpt-5.5", "GPT-5.5"],
	["claude-sonnet-4-6", "Claude Sonnet 4.6"],
]);

export function modelDisplayName(modelId: string): string {
	return (
		MODEL_PRESETS.find((model) => model.value === modelId)?.label ??
		previousModelDisplayNames.get(modelId) ??
		modelId
	);
}

export function providerShortLabel(providerId: string): string {
	const normalized = providerId.trim();
	if (normalized === "openai") return "OAI";
	if (normalized === "anthropic") return "ANT";
	return normalized;
}

export function modelCompactDisplayName(
	modelId: string,
	aliasName?: string | null,
): string {
	const alias = aliasName?.trim();
	if (alias) return alias;
	const slash = modelId.lastIndexOf("/");
	const leaf = slash >= 0 && slash < modelId.length - 1 ? modelId.slice(slash + 1) : modelId;
	return modelDisplayName(leaf);
}

export function effortDisplayName(effort: string): string {
	return effort === "xhigh"
		? "X High"
		: effort[0]?.toUpperCase() + effort.slice(1);
}
