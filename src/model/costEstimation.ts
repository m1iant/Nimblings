import type { ModelUsage } from "./response";

const TOKENS_PER_MILLION = 1_000_000;
const COST_PRECISION = 1_000_000_000_000;

export type ModelUsageCostRates = {
	currency: string;
	inputPerMillionTokens?: number;
	cachedInputPerMillionTokens?: number;
	outputPerMillionTokens?: number;
};

export function estimateModelUsageCost(
	usage: ModelUsage | undefined,
	rates: ModelUsageCostRates | undefined,
): ModelUsage["estimated_cost"] | undefined {
	if (!usage || !rates) return undefined;
	const currency = rates.currency.trim().toUpperCase();
	if (!currency) return undefined;
	const inputTokens = nonNegativeNumber(usage.input_tokens);
	const cachedTokens = boundedCachedTokens(
		nonNegativeNumber(usage.cached_input_tokens),
		inputTokens,
	);
	const uncachedInputTokens =
		inputTokens === undefined
			? undefined
			: Math.max(0, inputTokens - cachedTokens);
	const outputTokens = nonNegativeNumber(usage.output_tokens);
	const cachedInputRate =
		rates.cachedInputPerMillionTokens ?? rates.inputPerMillionTokens;

	let amount = 0;
	let hasBillableUsage = false;
	const add = (tokens: number | undefined, rate: number | undefined) => {
		if (tokens === undefined || rate === undefined) return;
		hasBillableUsage = true;
		amount += (tokens * rate) / TOKENS_PER_MILLION;
	};

	add(uncachedInputTokens, rates.inputPerMillionTokens);
	add(cachedTokens > 0 ? cachedTokens : undefined, cachedInputRate);
	add(outputTokens, rates.outputPerMillionTokens);

	if (!hasBillableUsage) return undefined;
	return {
		amount: roundCost(amount),
		currency,
	};
}

function boundedCachedTokens(
	cachedTokens: number | undefined,
	inputTokens: number | undefined,
): number {
	if (cachedTokens === undefined) return 0;
	if (inputTokens === undefined) return cachedTokens;
	return Math.min(cachedTokens, inputTokens);
}

function nonNegativeNumber(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return undefined;
	}
	return value;
}

function roundCost(amount: number): number {
	return Math.round(amount * COST_PRECISION) / COST_PRECISION;
}
