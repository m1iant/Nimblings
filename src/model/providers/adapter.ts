import type { JsonValue, ModelRequestDiagnostics } from "../../core";
import type { ModelProviderRef, ModelRequest } from "../../modelContext";
import type { ResolvedModelImages } from "../modelInputImages";
import type { ModelStreamEvent } from "../response";

export type ModelCapabilities = {
	/** Only explicit true admits image input for the exact selected model. */
	image_input?: boolean;
};

export type ModelAdapterCallContext = Readonly<{
	model_call_id: string;
	operation_id: string;
}>;

export type AdapterStreamInput = {
	request: ModelRequest;
	/** Opaque request-bound bytes; never part of ModelRequest or persistence. */
	resolvedImages?: ResolvedModelImages;
	call_context?: ModelAdapterCallContext;
	cancellation?: ModelCancellationToken;
	debug?: AdapterDebugHooks;
	/** Bounded body-free facts from the actual wire request, independent of raw debug artifacts. */
	onRequestDiagnostics?: (diagnostics: ModelRequestDiagnostics) => void | Promise<void>;
};

export type ProviderDebugPayload = {
	provider_id: string;
	model_id: string;
	kind: "request" | "response" | "error";
	mime: "application/json" | "text/plain";
	body: JsonValue;
	redaction?: {
		applied: boolean;
		reason?: string;
	};
};

export type AdapterDebugHooks = {
	onProviderRequest?: (
		payload: ProviderDebugPayload,
	) => Promise<string> | string;
	onProviderResponse?: (
		payload: ProviderDebugPayload,
	) => Promise<string> | string;
	onProviderError?: (payload: ProviderDebugPayload) => Promise<string> | string;
};

export type ModelProviderAdapter = {
	id: string;
	capabilities(selection: ModelProviderRef): ModelCapabilities;
	/** Pure metadata/wire-size validation before image resolution and ModelCall start. */
	validateRequest?(request: ModelRequest, resolvedImages?: ResolvedModelImages): void;
	stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent>;
};

export type ModelCancellationReason = "cancelled" | "interrupted" | "shutdown";

export type ModelCancellationToken = {
	readonly aborted: boolean;
	readonly reason?: ModelCancellationReason;
	onAbort(listener: (reason: ModelCancellationReason) => void): void | (() => void);
};
