import { ProviderRequestTimeoutError } from "./requestLifetime";
import { createProviderToolMappings } from "./toolNameMapping";
import { type ModelUsageCostRates, estimateModelUsageCost } from "../../costEstimation";
import { safeImageProviderError } from "../../modelInputImages";
import type { AdapterStreamInput } from "../adapter";
import type { ModelError, ModelResponse, ModelStreamEvent } from "../../response";

export function providerToolCallStartedEvent(
	mappings: ReturnType<typeof createProviderToolMappings>,
	providerName: string | undefined,
	toolCallId: string,
): Extract<ModelStreamEvent, { kind: "tool_call_started" }> | undefined {
	if (!providerName) return undefined;
	const mapping = mappings.byProviderName.get(providerName);
	if (!mapping) return undefined;
	return {
		kind: "tool_call_started",
		tool_call_id: toolCallId,
		tool_id: mapping.tool.id,
	};
}

export function usageWithMetrics(
	usage: ModelResponse["usage"] | undefined,
	input: {
		latencyMs?: number;
		usageCostRates?: ModelUsageCostRates;
	},
): ModelResponse["usage"] | undefined {
	if (usage === undefined && input.latencyMs === undefined) return usage;
	const normalized = {
		...(usage ?? {}),
		...(input.latencyMs !== undefined ? { latency_ms: input.latencyMs } : {}),
	};
	const estimatedCost = estimateModelUsageCost(
		normalized,
		input.usageCostRates,
	);
	return estimatedCost
		? { ...normalized, estimated_cost: estimatedCost }
		: normalized;
}

export function elapsedMs(startedAtMs: number, completedAtMs: number): number {
	return Math.max(0, completedAtMs - startedAtMs);
}

export function modelCancellationEvent(
	input: AdapterStreamInput,
	signal?: AbortSignal,
): ModelStreamEvent | undefined {
	const reason = modelCancellationReason(input, signal);
	if (!reason) return undefined;
	const interrupted = reason === "interrupted";
	const code = interrupted ? "interrupted" : "cancelled";
	return {
		kind: "failed",
		error: {
			code,
			message: `Model call was ${interrupted ? "interrupted" : "cancelled"}.`,
			retryable: false,
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
		},
	};
}

function modelCancellationReason(
	input: AdapterStreamInput,
	signal?: AbortSignal,
): "cancelled" | "interrupted" | undefined {
	if (input.cancellation?.aborted !== true && (signal?.aborted !== true || signal.reason instanceof ProviderRequestTimeoutError)) {
		return undefined;
	}
	const reason = input.cancellation?.reason ?? signalReason(signal);
	return reason === "interrupted" || reason === "shutdown"
		? "interrupted"
		: "cancelled";
}

function signalReason(signal: AbortSignal | undefined): string | undefined {
	return typeof signal?.reason === "string" ? signal.reason : undefined;
}

export function failedConfigurationEvent(
	input: AdapterStreamInput,
	message: string,
	recoveryHint?: string,
): ModelStreamEvent {
	return {
		kind: "failed",
		error: {
			code: "adapter_configuration_error",
			message,
			retryable: false,
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			...(recoveryHint ? { recovery_hint: recoveryHint } : {}),
		},
	};
}

export function failedProviderEvent(
	input: AdapterStreamInput,
	code: ModelError["code"],
	message: string,
	options: {
		retryable?: boolean;
		providerStatus?: number;
		providerErrorCode?: string;
		retryAfterMs?: number;
	} = {},
): ModelStreamEvent {
	return {
		kind: "failed",
		error: {
			code,
			message: safeImageProviderError(input, code, message),
			retryable: options.retryable ?? false,
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			provider_error_code: input.resolvedImages
				? undefined
				: options.providerErrorCode,
			provider_status: options.providerStatus,
			retry_after_ms: options.retryAfterMs,
		},
	};
}
