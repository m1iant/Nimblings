import type { ResolvedModelRuntimeConfig } from "../../config";
import { createRuntimeModelProviderAdapters, type ModelProviderAdapter } from "../../model";
import { createModelWebSearchBackend } from "./modelWebSearchBackend";
import {
	type AnyToolHandler,
	type CreateWebFetchToolHandlerInput,
	createWebFetchToolHandler,
	createWebSearchToolHandler,
	type ToolRuntimeCapabilityInput,
	type WebSearchBackend,
	WebToolExecutionError,
} from "../../tools";

export type CreateProductWebRuntimeCapabilitiesInput = Readonly<{
	modelRuntimeConfig?: ResolvedModelRuntimeConfig;
	liveProviderCalls: boolean;
	replayMode?: boolean;
	searchBackend?: WebSearchBackend;
	/** Embedding/test adapters; the OpenAI one, when given, runs searches. */
	modelAdapters?: readonly ModelProviderAdapter[];
	fetch?: CreateWebFetchToolHandlerInput;
}>;

/**
 * Product-host Web capabilities. Replay preserves identical tool specs so the
 * invocation service can reuse an exact durable terminal result, while
 * replacing every network seam with a fail-closed implementation. Ordinary
 * fetch is local and public-only. Search is always an ordinary function tool,
 * so each call is checked against its caller's abilities before it runs: an
 * injected backend, or by default one request of its own to the configured
 * OpenAI model with the provider's search tool (same auth as ModelCalls).
 */
export function createProductWebRuntimeCapabilities(
	input: CreateProductWebRuntimeCapabilitiesInput,
): ToolRuntimeCapabilityInput[] {
	const fetchCapability: ToolRuntimeCapabilityInput = {
		capability_id: "runtime.web.fetch.public_https",
		display_name: "Bounded public HTTPS fetch",
		status: "enabled",
		phase: "phase2",
		handlers: [
			createWebFetchToolHandler(
				input.replayMode ? replayBlockedFetchRuntime() : input.fetch,
			),
		],
	};
	const configuredSearch = resolveProductWebSearchCapability(input);
	const searchCapability: ToolRuntimeCapabilityInput = configuredSearch.handler
		? {
				capability_id: configuredSearch.capabilityId,
				display_name: "Public Web search",
				status: "enabled",
				phase: "phase2",
				handlers: [configuredSearch.handler],
			}
		: {
				capability_id: "runtime.web.search",
				display_name: "Public Web search",
				status: "unavailable",
				phase: "phase2",
				reason: configuredSearch.reason,
			};
	return [fetchCapability, searchCapability];
}

function resolveProductWebSearchCapability(
	input: CreateProductWebRuntimeCapabilitiesInput,
):
	| {
			handler: AnyToolHandler;
			capabilityId: string;
	  }
	| { handler?: undefined; reason: string } {
	if (input.searchBackend) {
		return {
			handler: createWebSearchToolHandler({
				backend: input.replayMode
					? replayBlockedSearchBackend()
					: input.searchBackend,
			}),
			capabilityId: "runtime.web.search.injected",
		};
	}
	const runtime = input.modelRuntimeConfig;
	if (!runtime) {
		return {
			reason:
				"Web search is unavailable because no resolved model runtime configuration exists.",
		};
	}
	const hasOpenAiSelection = [
		runtime.selections.flow_runtime,
		runtime.selections.captain_graph_generator,
		runtime.selections.nimbling_agent,
	].some((selection) => selection.providerId === "openai");
	if (!hasOpenAiSelection) {
		return {
			reason:
				"Web search is unavailable because no selected ModelCall uses OpenAI; inject a supported search backend for another provider.",
		};
	}
	const selection = [
		runtime.selections.flow_runtime,
		runtime.selections.nimbling_agent,
		runtime.selections.captain_graph_generator,
	].find((candidate) => candidate.providerId === "openai")!;
	const adapter = input.modelAdapters?.find((candidate) => candidate.id === "openai")
		?? createRuntimeModelProviderAdapters({ runtimeConfig: runtime, liveProviderCalls: input.liveProviderCalls }).find((candidate) => candidate.id === "openai");
	if (!adapter) return { reason: "Web search is unavailable because the OpenAI provider is not configured." };
	// An ordinary tool: the program checks each call against the caller's abilities before anything is searched.
	return {
		handler: createWebSearchToolHandler({
			backend: input.replayMode
				? replayBlockedSearchBackend()
				: createModelWebSearchBackend({ adapter, model: { provider_id: selection.model.provider_id, model_id: selection.model.model_id } }),
		}),
		capabilityId: "runtime.web.search.openai_model",
	};
}

function replayBlockedSearchBackend(): WebSearchBackend {
	return {
		async search() {
			throw replayNetworkDenied("search");
		},
	};
}

function replayBlockedFetchRuntime(): CreateWebFetchToolHandlerInput {
	return {
		dnsResolver: {
			async resolve() {
				throw replayNetworkDenied("fetch");
			},
		},
		transport: {
			async request() {
				throw replayNetworkDenied("fetch");
			},
		},
	};
}

function replayNetworkDenied(action: "search" | "fetch") {
	return new WebToolExecutionError({
		code: "web_replay_network_denied",
		message: `Web ${action} requires an exact durable Replay result; live network access is disabled.`,
	});
}
