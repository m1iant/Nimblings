import { type ModelReasoningEffort, resolveModelLimits } from "../../../core";
import type { ResolvedEffectiveModelProxy } from "../../../config";
import type { CodexChatGptAuthSource, ModelProviderClock, ModelProviderEnvReader, ModelProviderFetch } from "../../../codexAccount";
import { CodexStickyRouting } from "../codex/stickyRouting";
import { anthropicMessagesRequestBody } from "../anthropic/messagesRequestBody";
import { codexChatGptTransportModelId, openAiResponsesRequestBody } from "../openai/responsesRequestBody";
import { ProviderRequestLifetime, ProviderRequestTimeoutError, readProviderResponseText } from "./requestLifetime";
import { createProviderToolMappings } from "./toolNameMapping";
import { ProviderRequestDiagnosticsTracker } from "./requestDiagnostics";
import type { ModelUsageCostRates } from "../../costEstimation";
import { assertModelImageInputShape, assertResolvedModelImages, safeImageDebugHooks, validateImageWireBudget } from "../../modelInputImages";
import { parseModelRetryAfterMs } from "../../retryBackoff";
import type { AdapterStreamInput, ModelCapabilities, ModelProviderAdapter } from "../adapter";
import type { ModelProviderRef } from "../../../modelContext";
import type { ModelStreamEvent } from "../../response";
import { streamAnthropicMessages } from "../anthropic/messagesStream";
import { streamOpenAiResponses } from "../openai/responsesStream";
import { isProviderSecurityBlock, providerHttpError } from "./providerErrors";
import { createModelProxyFetch } from "./proxyFetch";
import { type ResolveRealProviderRequestAuthResult, defaultModelProviderEnvReader, resolveRealProviderRequestAuth } from "./requestAuth";
import { failedConfigurationEvent, failedProviderEvent, modelCancellationEvent } from "./streamEvents";

export type RealModelProviderFamily = string;
export type RealModelProviderProtocol = "openai_responses" | "anthropic_messages";

export type {
	ModelProviderClock,
	ModelProviderEnvReader,
	ModelProviderFetch,
} from "../../../codexAccount";
export type RealModelProviderAuthSource =
	| { type: "api_key"; api_key?: string }
	| { type: "api_key_env"; api_key_env?: string; api_key?: string }
	| CodexChatGptAuthSource
	| { type: "claude_oauth"; claude_home?: string };

export type ConfiguredRealProviderAdapterInput = {
	provider_id: RealModelProviderFamily;
	protocol?: RealModelProviderProtocol;
	api_key_env?: string;
	authSource?: RealModelProviderAuthSource;
	liveProviderCalls?: boolean;
	readEnv?: ModelProviderEnvReader;
	fetch?: ModelProviderFetch;
	now?: ModelProviderClock;
	baseUrl?: string;
	defaultReasoningEffort?: ModelReasoningEffort;
	usageCostRates?: ModelUsageCostRates;
	requestTimeoutMs?: number;
	effectiveProxy?: ResolvedEffectiveModelProxy;
};

const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 600_000;

export class HttpModelProviderAdapter implements ModelProviderAdapter {
	readonly id: RealModelProviderFamily;
	private readonly family: RealModelProviderFamily;
	private readonly protocol: RealModelProviderProtocol;
	private readonly apiKeyEnv: string;
	private readonly authSource: RealModelProviderAuthSource;
	private readonly liveProviderCalls: boolean;
	private readonly readEnv: ModelProviderEnvReader;
	private readonly fetch: ModelProviderFetch;
	private readonly fetchWasInjected: boolean;
	private readonly now: ModelProviderClock;
	private readonly baseUrl?: string;
	private readonly defaultReasoningEffort?: ModelReasoningEffort;
	private readonly usageCostRates?: ModelUsageCostRates;
	private readonly requestTimeoutMs: number;
	/** Codex backend only: conversation headers plus the per-Turn sticky-routing token. */
	private readonly codexRouting = new CodexStickyRouting();
	private readonly requestDiagnostics = new ProviderRequestDiagnosticsTracker();

	constructor(input: ConfiguredRealProviderAdapterInput) {
		this.id = input.provider_id;
		this.family = input.provider_id;
		this.protocol =
			input.protocol ??
			(input.provider_id === "anthropic"
				? "anthropic_messages"
				: "openai_responses");
		this.apiKeyEnv = input.api_key_env?.trim() ?? "";
		this.authSource = input.authSource ?? {
			type: "api_key_env",
			api_key_env: this.apiKeyEnv,
		};
		this.liveProviderCalls = input.liveProviderCalls === true;
		this.readEnv = input.readEnv ?? defaultModelProviderEnvReader;
		this.fetch =
			input.fetch ??
			createModelProxyFetch(input.effectiveProxy, { readEnv: this.readEnv });
		this.fetchWasInjected = input.fetch !== undefined;
		this.now = input.now ?? Date.now;
		this.baseUrl = input.baseUrl;
		this.defaultReasoningEffort = input.defaultReasoningEffort;
		this.usageCostRates = input.usageCostRates;
		this.requestTimeoutMs =
			input.requestTimeoutMs ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS;
	}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return {
			// The model's own definition (catalog, built-in table, Settings) says whether it reads images.
			image_input:
				selection.provider_id === this.id &&
				resolveModelLimits(selection).image_input,
		};
	}

	validateRequest(request: AdapterStreamInput["request"], resolvedImages?: AdapterStreamInput["resolvedImages"]): void {
		const images = assertModelImageInputShape(
			request,
			this.capabilities(request.model), resolvedImages,
		);
		if (!images.length) return;
		const mappings = createProviderToolMappings(request.tools);
		const encodeImage = () => "";
		const codex = this.authSource.type === "codex_chatgpt";
		const isOpenAiWire = this.protocol === "openai_responses";
		const body = isOpenAiWire
			? openAiResponsesRequestBody({ request, resolvedImages }, mappings, {
					encodeImage,
					defaultReasoningEffort: this.defaultReasoningEffort,
					modelId: codex
						? codexChatGptTransportModelId(request.model.model_id)
						: request.model.model_id,
					requireInstructions: codex,
					storeFalse: codex,
					omitMaxOutputTokens: codex,
				})
			: anthropicMessagesRequestBody({ request, resolvedImages }, mappings, encodeImage, {
					defaultReasoningEffort: this.defaultReasoningEffort,
				});
		validateImageWireBudget(isOpenAiWire ? "openai" : "anthropic", images, body);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		if (input.request.model.provider_id !== this.id) {
			yield failedConfigurationEvent(
				input,
				`${this.id} adapter received a request for ${input.request.model.provider_id}.`,
			);
			return;
		}

		try {
			this.validateRequest(input.request, input.resolvedImages);
			assertResolvedModelImages(input);
		} catch (error) {
			yield failedConfigurationEvent(
				input,
				error instanceof Error ? error.message : "Invalid image input.",
			);
			return;
		}
		input = { ...input, debug: safeImageDebugHooks(input) };

		if (!this.liveProviderCalls) {
			yield failedConfigurationEvent(
				input,
				`Live ${this.id} model calls are disabled.`,
				"Pass liveProviderCalls: true when constructing model adapters for an explicit live-provider run.",
			);
			return;
		}

		const lifetime = new ProviderRequestLifetime(input.cancellation, this.requestTimeoutMs);
		try {
			const cancelled = modelCancellationEvent(input, lifetime.signal);
			if (cancelled) { yield cancelled; return; }
			yield {kind:"request_progress",progress:{phase:"authenticating",evidence:"auth_resolution_started"}};
			let authTransportFailure: ModelStreamEvent | undefined;
			let authResult: ResolveRealProviderRequestAuthResult;
			try {
				authResult = await resolveRealProviderRequestAuth({
					providerId: this.id, protocol: this.protocol, authSource: this.authSource, apiKeyEnv: this.apiKeyEnv,
					readEnv: this.readEnv, fetchWasInjected: this.fetchWasInjected,
					now: this.now, baseUrl: this.baseUrl, signal: lifetime.signal,
					fetch: async (url, init) => {
						try {
							const response = await lifetime.fetch(this.fetch, String(url), init ?? {});
							if (!response.ok) {
								await response.body?.cancel().catch(() => undefined);
								const error = providerHttpError(response.status, isProviderSecurityBlock(response, ""));
								authTransportFailure = failedProviderEvent(input, error.code,
									`Authentication refresh returned HTTP ${response.status}.`, {
										retryable:error.retryable, providerStatus:response.status,
										retryAfterMs:parseModelRetryAfterMs(response.headers.get("retry-after"),this.now()),
									});
								throw new Error("Authentication refresh rejected.");
							}
							const text = await readProviderResponseText(response,lifetime);
							lifetime.signal.throwIfAborted();
							return new Response(text,{status:response.status,statusText:response.statusText,headers:response.headers});
						} catch (error) {
							authTransportFailure ??= failedProviderEvent(input,
								error instanceof ProviderRequestTimeoutError ? "provider_timeout" : "provider_unavailable",
								"Could not complete authentication refresh. Waiting to reconnect.", {retryable:true});
							throw error;
						}
					},
				});
			} catch (error) {
				yield modelCancellationEvent(input,lifetime.signal) ?? authTransportFailure ??
					(error instanceof SyntaxError
						? failedProviderEvent(input,"provider_stream_protocol_error","Authentication refresh returned invalid JSON.",{retryable:false})
						: failedConfigurationEvent(input,"Authentication could not be loaded or saved. Check the configured login."));
				return;
			}
			if (!authResult.ok) {
				yield failedConfigurationEvent(input,authResult.message,authResult.recoveryHint);
				return;
			}

			if (this.protocol === "openai_responses") {
				yield* streamOpenAiResponses(input, {
					auth: authResult.auth,
					fetch: this.fetch,
					now: this.now,
					defaultReasoningEffort: this.defaultReasoningEffort,
					usageCostRates: this.usageCostRates,
					lifetime,
					...(authResult.auth.usesCodexChatGptModelRouting ? { routing: this.codexRouting } : {}),
					diagnostics: this.requestDiagnostics,
				});
				return;
			}

			yield* streamAnthropicMessages(input, {
				auth: authResult.auth,
				fetch: this.fetch,
				now: this.now,
				defaultReasoningEffort: this.defaultReasoningEffort,
				usageCostRates: this.usageCostRates,
				lifetime,
			});
		} finally { lifetime.dispose(); }
	}
}
