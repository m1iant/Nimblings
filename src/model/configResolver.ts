import type { ModelRuntimeSlot, ResolvedModelRuntimeConfig } from "../config";
import type { ModelProviderRef } from "../modelContext";

export type RuntimeModelRefsInput = {
	runtimeConfig?: ResolvedModelRuntimeConfig;
	flowRuntimeModel?: ModelProviderRef;
	captainGraphGeneratorModel?: ModelProviderRef;
	nimblingModel?: ModelProviderRef;
};

export type RuntimeModelRefs = {
	flowRuntimeModel: ModelProviderRef;
	captainGraphGeneratorModel: ModelProviderRef;
	nimblingModel: ModelProviderRef;
};

export function resolveRuntimeModelRefs(
	input: RuntimeModelRefsInput,
): RuntimeModelRefs {
	return {
		nimblingModel: resolveRuntimeModelRef({
			slot: "nimbling_agent",
			// A direct Flow adapter/model is the existing all-child override used by Replay.
			directModel: input.nimblingModel ?? input.flowRuntimeModel,
			runtimeConfig: input.runtimeConfig,
		}),
		flowRuntimeModel: resolveRuntimeModelRef({
			slot: "flow_runtime",
			directModel: input.flowRuntimeModel,
			runtimeConfig: input.runtimeConfig,
		}),
		captainGraphGeneratorModel: resolveRuntimeModelRef({
			slot: "captain_graph_generator",
			directModel: input.captainGraphGeneratorModel,
			runtimeConfig: input.runtimeConfig,
		}),
	};
}

function resolveRuntimeModelRef(input: {
	slot: ModelRuntimeSlot;
	directModel?: ModelProviderRef;
	runtimeConfig?: ResolvedModelRuntimeConfig;
}): ModelProviderRef {
	const model =
		input.directModel ?? input.runtimeConfig?.selections[input.slot].model;
	if (!model) {
		throw new Error(`Missing model runtime selection for ${input.slot}.`);
	}
	return normalizeModelProviderRef(model, input.slot);
}

function normalizeModelProviderRef(
	model: ModelProviderRef,
	source: string,
): ModelProviderRef {
	if (!model.provider_id || model.provider_id.trim() === "") {
		throw new Error(`${source} model provider_id must be a non-empty string.`);
	}
	if (!model.model_id || model.model_id.trim() === "") {
		throw new Error(`${source} model model_id must be a non-empty string.`);
	}
	return {
		provider_id: model.provider_id,
		model_id: model.model_id,
	};
}

/** Resolve role effort before request construction so persistence and adapters agree. */
export function resolveRuntimeModelInference(input: {
	slot: ModelRuntimeSlot;
	model: ModelProviderRef;
	runtimeConfig?: ResolvedModelRuntimeConfig;
}): import("../modelContext").ModelRequest["inference"] | undefined {
	if (input.model.provider_id !== "openai") return undefined;
	const selection = input.runtimeConfig?.selections[input.slot];
	const effort =
		selection?.reasoningEffort ??
		input.runtimeConfig?.providers.openai?.reasoningEffort;
	return effort ? { reasoning_effort: effort } : undefined;
}
