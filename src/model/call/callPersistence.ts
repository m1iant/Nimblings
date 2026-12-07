import type { InputImageResolver, JsonValue } from "../../core";
import type { ModelRequest, ModelRequestProvenance } from "../../modelContext";
import type { ModelCancellationToken, ModelProviderAdapter } from "../providers/adapter";
import type { ModelResponse } from "../response";
import type { ModelRetryExecutionOptions } from "../retryExecution";
import type { ModelExecutionContext, ModelStreamSink } from "./liveStreamUpdates";

export type StreamModelCallInput = {
	request: ModelRequest;
	execution?: ModelExecutionContext;
	sink?: ModelStreamSink;
	cancellation?: ModelCancellationToken;
};

export type ModelCallIds = {
	model_call_id: string;
	operation_id: string;
};

export type ModelArtifactWriteInput = {
	role:
		| "model.provider.request"
		| "model.provider.response"
		| "model.provider.error";
	value: JsonValue;
	mime?: "application/json" | "text/plain";
	/** Normalized Operation owner for the debug Artifact link. */
	operation_id?: string;
};

export type ModelCallPersistenceEvent = {
	event_type:
		| "model.model_call.started"
		| "model.model_call.progress"
		| "model.model_call.request_diagnostics"
		| "model.model_call.hosted_activity"
		| "model.model_call.retry_state"
		| "model.model_call.completed"
		| "model.model_call.failed"
		| "model.model_call.cancelled"
		| "model.model_call.interrupted";
	operation_id: string;
	model_call_id: string;
	provenance: ModelRequestProvenance;
	payload: JsonValue;
	request?: ModelRequest;
	response?: ModelResponse;
	artifact_links?: readonly { artifact_id: string; role: string }[];
};

export type ModelCallPersistence = {
	/** Resolve only model/effort for this exact new request, before final preparation. */
	resolveModelSelection?(request: ModelRequest): ModelRequest;
	allocateIds(input: {
		requested_model_call_id?: string;
		requested_operation_id?: string;
		request: ModelRequest;
	}): Promise<ModelCallIds> | ModelCallIds;
	writeArtifact(input: ModelArtifactWriteInput): Promise<string> | string;
	appendEvent(event: ModelCallPersistenceEvent): Promise<void> | void;
};

/**
 * Optional composition seam for hosts that must observe an already-durable
 * product ModelCall event. Ordinary product construction leaves it absent.
 */
export type ModelCallPersistenceDecorator = (
	persistence: ModelCallPersistence,
) => ModelCallPersistence;

export type DurableStreamModelCallInput = StreamModelCallInput & {
	/** Host-owned memory authority; never forwarded to a provider or stored in a request. */
	shouldYieldForHostClose?: () => boolean;
	/** Runs at each attempt after current model/effort resolution. Must preserve request identity. */
	prepareRequest?: (request: ModelRequest) => ModelRequest;
	adapter: ModelProviderAdapter;
	persistence: ModelCallPersistence;
	imageResolver?: InputImageResolver;
	persistProviderDebugPayloads?: boolean;
};

export type DurableGenerateModelWithRetryInput = DurableStreamModelCallInput & {
	retry?: ModelRetryExecutionOptions;
	prepareRetryRequest?: (previous: ModelRequest, attempt: number) => ModelRequest | Promise<ModelRequest>;
};
