import { type ModelRequestProgress, copyTurnSteerSelection, modelRequestProgressSchema, normalizeHostedSearchActivity } from "../../core";
import { type ModelRequest, estimateModelRequestInputTokens, estimateModelRequestProjectContextTokens, prepareModelRequestForDispatch } from "../../modelContext";
import { publishModelTextContentDelta } from "../contentDelta";
import { failedResponse, fatalAdapterError } from "../errors";
import { DurableModelCallIntentionalYieldError, isDurableModelCallIntentionalYieldError } from "../intentionalYield";
import { attachmentStatus, type ResolvedModelImages, prepareModelInputImages, safeImageDebugHooks, safeImageProviderError } from "../modelInputImages";
import { assertModelResponseToolInputAdmission } from "../modelResponseAdmission";
import { applyModelOutputContractValidation } from "../outputContractValidation";
import type { ModelError, ModelResponse, ModelStreamEvent } from "../response";
import { copyModelRetryEpisode } from "../retryState";
import { consumeModelStreamEvent, createFinalizerState, finalizeModelStreamState } from "../streamFinalizer";
import { publishModelToolCallStarted } from "../toolCallActivity";
import type { DurableStreamModelCallInput, ModelCallIds } from "./callPersistence";
import { createDebugHooks, debugArtifactLinks, toJsonValue, type ProviderDebugArtifactIds } from "./providerDebugArtifacts";

async function* streamDurableModelCall(
	input: DurableStreamModelCallInput,
): AsyncIterable<ModelStreamEvent> {
	throwIfHostClosing(input);
	const prepared = await prepareDispatch(input);
	if (!prepared.ok) {
		yield prepared.failure;
		return;
	}
	const { dispatchInput, resolvedImages } = prepared;
	throwIfHostClosing(input);
	const ids = await input.persistence.allocateIds({
		requested_model_call_id: input.execution?.model_call_id,
		requested_operation_id: input.execution?.operation_id,
		request: dispatchInput.request,
	});

	await input.persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: dispatchInput.request.provenance,
		payload: {
			model_call_id: ids.model_call_id,
			operation_id: ids.operation_id,
			provider_id: dispatchInput.request.model.provider_id,
			model_id: dispatchInput.request.model.model_id,
			provenance: dispatchInput.request.provenance,
		},
		request: dispatchInput.request,
	});
	throwIfHostClosing(input);
	const callContext = Object.freeze({
		model_call_id: ids.model_call_id,
		operation_id: ids.operation_id,
	});

	const finalizer = createFinalizerState();
	const debugRefs: ProviderDebugArtifactIds = {};
	const storageErrors = new Set<unknown>();
	const storageFailure = (error: unknown): never => { storageErrors.add(error); throw error; };
	const rawDebug =
		input.persistProviderDebugPayloads === true
			? createDebugHooks(input.persistence, debugRefs, ids.operation_id, storageFailure)
			: undefined;
	const debug = safeImageDebugHooks({
		request: dispatchInput.request,
		resolvedImages,
		debug: rawDebug,
	});
	let lastProgress: ModelRequestProgress | undefined;
	const toolNames = new Map<string, string>();
	const hostedCallIds = new Set<string>();
	const persistProgress = async (progress: ModelRequestProgress) => {
		if (JSON.stringify(lastProgress) === JSON.stringify(progress)) return;
		await input.persistence.appendEvent({
			event_type: "model.model_call.progress", ...ids,
			provenance: dispatchInput.request.provenance,
			payload: toJsonValue({progress}, "Model request progress"),
		});
		lastProgress = progress;
	};

	let providerFailed = false;
	let providerError: unknown;
	// The adapter's own failures are told apart from failed durable writes (progress, diagnostics, debug payloads, content, the
	// terminal): only while a named Agent's host is closing does that difference matter (see the catch below).
	async function* providerEvents(): AsyncIterable<ModelStreamEvent> {
		try {
			yield* dispatchInput.adapter.stream({
			request: dispatchInput.request,
			resolvedImages,
			call_context: callContext,
			cancellation: input.cancellation,
			debug,
			onRequestDiagnostics: async (diagnostics) => {
				try {
					await input.persistence.appendEvent({ event_type: "model.model_call.request_diagnostics", ...ids,
						provenance: dispatchInput.request.provenance, payload: toJsonValue(diagnostics, "Model request diagnostics") });
				} catch (error) { storageFailure(error); }
			},
			});
		} catch (error) {
			if (storageErrors.has(error) || isDurableModelCallIntentionalYieldError(error)) throw error;
			providerFailed = true;
			providerError = error;
		}
	}
	const streamState: StreamEventState = { input, dispatchInput, ids, finalizer, toolNames, hostedCallIds, persistProgress, sequence: 0 };
	// Set while the error, if any, is the model call's own (the provider's failure or its response failing validation).
	let modelSide = false;
	try {
		await persistProgress({phase:"preparing_provider_request",evidence:"model_call_started"});
		throwIfHostClosing(input);
		for await (const event of providerEvents()) {
			await handleStreamEvent(event, streamState);
			yield event;
		}

		// A provider may catch a diagnostics/debug callback error; the failed durable write still counts.
		if (storageErrors.size) throw storageErrors.values().next().value;
		modelSide = true;
		if (providerFailed) throw providerError;
		const response = withEstimatedInputTokens(applyModelOutputContractValidation(
			dispatchInput.request,
			finalizeModelStreamState(finalizer),
		), dispatchInput.request, part => attachmentStatus({ request: dispatchInput.request, resolvedImages }, part) === "missing");
		assertModelResponseToolInputAdmission(response);
		modelSide = false;
		if (response.status !== "completed") throwIfHostClosing(input);
		await persistTerminalResponse(dispatchInput, ids, response, debugRefs);
	} catch (error) {
		if (isDurableModelCallIntentionalYieldError(error)) throw error;
		// While a named Agent's host is closing, a failed durable write is passed on as it is: it is the storage's failure, not the
		// model's, and the owner must see it. Otherwise any failure here is one failed model call, as it always was.
		if (!modelSide && isHostClosing(input)) throw error;
		const modelError = normalizeThrownError(error, dispatchInput.request.model);
		modelError.message = safeImageProviderError(
			{ request: dispatchInput.request, resolvedImages },
			modelError.code,
			modelError.message,
		);
		throwIfHostClosing(input);
		await persistTerminalResponse(dispatchInput, ids, failedResponse(modelError), debugRefs);
		yield { kind: "failed", error: modelError };
	}
}


/**
 * The request as it goes to the adapter: the user's current model choice, the caller's preparation, a plain
 * JSON copy that keeps the Guide selection and retry episode, and the resolved images (or the image failure).
 */
async function prepareDispatch(input: DurableStreamModelCallInput): Promise<
	| { ok: true; dispatchInput: DurableStreamModelCallInput; resolvedImages: ResolvedModelImages | undefined }
	| { ok: false; failure: ModelStreamEvent }
> {
	const selectedRequest = input.persistence.resolveModelSelection?.(input.request) ?? input.request;
	const preparedRequest = input.prepareRequest?.(selectedRequest) ?? selectedRequest;
	const dispatchInput: DurableStreamModelCallInput = {
		...input,
		request: prepareModelRequestForDispatch(preparedRequest),
	};
	copyTurnSteerSelection(preparedRequest, dispatchInput.request);
	copyModelRetryEpisode(input.request, dispatchInput.request);
	let resolvedImages: ResolvedModelImages | undefined;
	try {
		resolvedImages = await prepareModelInputImages(
			dispatchInput.request,
			dispatchInput.adapter,
			input.imageResolver,
		);
	} catch (error) {
		return {
			ok: false,
			failure: {
				kind: "failed",
				error: {
					code: "adapter_configuration_error",
					retryable: false,
					message:
						error instanceof Error ? error.message : "Invalid model image input.",
					provider_id: dispatchInput.request.model.provider_id,
					model_id: dispatchInput.request.model.model_id,
				},
			},
		};
	}
	return { ok: true, dispatchInput, resolvedImages };
}

/** What the stream loop keeps across events: where to write and publish, and the running content sequence. */
type StreamEventState = {
	input: DurableStreamModelCallInput;
	dispatchInput: DurableStreamModelCallInput;
	ids: ModelCallIds;
	finalizer: ReturnType<typeof createFinalizerState>;
	toolNames: Map<string, string>;
	hostedCallIds: Set<string>;
	persistProgress: (progress: ModelRequestProgress) => Promise<void>;
	sequence: number;
};

/**
 * One provider event before it is passed on: progress (until the first terminal event), the finalizer,
 * hosted search activity, and live text, reasoning-summary and tool-call-started updates.
 */
async function handleStreamEvent(event: ModelStreamEvent, state: StreamEventState): Promise<void> {
	if (state.finalizer.terminalCount === 0) {
		const progress = observedProgress(event, state.toolNames, state.hostedCallIds);
		if (progress) await state.persistProgress(progress);
	}
	consumeModelStreamEvent(state.finalizer, event);
	if (event.kind === "hosted_tool_call") {
		const activity = normalizeHostedSearchActivity(event.tool_call);
		if (activity) await state.input.persistence.appendEvent({
			event_type: "model.model_call.hosted_activity", operation_id: state.ids.operation_id,
			model_call_id: state.ids.model_call_id, provenance: state.dispatchInput.request.provenance,
			payload: toJsonValue({activity}, "Hosted search activity"),
		});
	}
	if (event.kind === "text_delta") {
		await publishModelTextContentDelta({
			request: state.dispatchInput.request,
			execution: state.input.execution,
			sink: state.input.sink,
			modelCallId: state.ids.model_call_id,
			sequence: state.sequence,
			text: event.text,
			messageId: event.message_id,
			messagePhase: event.message_phase,
		});
		state.sequence += 1;
	}
	if (event.kind === "reasoning_summary_delta" && event.text.length > 0) {
		// Readable reasoning summaries stream to the UI like text, on their own content kind.
		await publishModelTextContentDelta({
			request: state.dispatchInput.request,
			execution: state.input.execution,
			sink: state.input.sink,
			modelCallId: state.ids.model_call_id,
			sequence: state.sequence,
			text: event.text,
			contentKind: "model_reasoning",
			messageId: `${event.item_id ?? "reasoning"}#${event.summary_index ?? 0}`,
		});
		state.sequence += 1;
	}
	if (event.kind === "tool_call_started") {
		await publishModelToolCallStarted({
			request: state.dispatchInput.request,
			execution: state.input.execution,
			sink: state.input.sink,
			modelCallId: state.ids.model_call_id,
			toolCallId: event.tool_call_id,
			toolId: event.tool_id,
		});
	}
}

function isHostClosing(input: DurableStreamModelCallInput): boolean {
	return Boolean(input.cancellation?.aborted && input.cancellation.reason === "shutdown" && input.shouldYieldForHostClose?.());
}

export function throwIfHostClosing(input: DurableStreamModelCallInput): void {
	if (isHostClosing(input)) throw new DurableModelCallIntentionalYieldError("Named Agent yielded for host close.");
}

/** Record the application estimate beside the provider's real usage so later calls can calibrate. */
function withEstimatedInputTokens(response: ModelResponse, request: ModelRequest, imageMissing?: import("../../core").InputImageResolver["imageMissing"]): ModelResponse {
	if (response.status !== "completed" || !response.usage || response.usage.input_tokens === undefined) return response;
	return { ...response, usage: { ...response.usage,
		estimated_input_tokens: estimateModelRequestInputTokens(request, imageMissing),
		estimated_project_context_tokens: estimateModelRequestProjectContextTokens(request, imageMissing) } };
}

/** Content-free phase transitions; repeated chunks never become durable token writes. */
function observedProgress(event: ModelStreamEvent, toolNames: Map<string, string>, hostedCallIds: Set<string>): ModelRequestProgress | undefined {
	if (event.kind === "hosted_tool_call") {
		hostedCallIds.add(event.tool_call.provider_tool_call_id);
		return undefined;
	}
	if (event.kind === "request_progress") return modelRequestProgressSchema.parse(event.progress);
	if (event.kind === "reasoning_item_completed") return {phase:"reasoning_complete",evidence:"reasoning_item_completed"};
	if ((event.kind === "reasoning_delta" || event.kind === "reasoning_summary_delta") && event.text.length > 0)
		return {phase:"reasoning",evidence:"reasoning_event"};
	if (event.kind === "text_delta" && event.text.length > 0) return {phase:"body",evidence:"text_delta"};
	if (event.kind === "tool_call_started" || event.kind === "tool_call_completed" || event.kind === "tool_call_delta") {
		const call = event.kind === "tool_call_completed" ? event.tool_call : event;
		// Provider-hosted activity also emits tool_call_started. Its search status
		// is authoritative; it is not local argument construction.
		if (hostedCallIds.has(call.tool_call_id)) return undefined;
		if ("tool_id" in call) toolNames.set(call.tool_call_id, call.tool_id);
		const toolId = toolNames.get(call.tool_call_id);
		return event.kind === "tool_call_completed"
			? {phase:"tool_call_received",evidence:"tool_call_completed",tool_call_id:call.tool_call_id,...(toolId ? {tool_id:toolId} : {})}
			: {phase:"tool_arguments",evidence:"tool_call_event",tool_call_id:call.tool_call_id,...(toolId ? {tool_id:toolId} : {})};
	}
	return undefined;
}

export async function generateDurableModel(
	input: DurableStreamModelCallInput,
): Promise<ModelResponse> {
	const finalizer = createFinalizerState();
	for await (const event of streamDurableModelCall(input)) {
		consumeModelStreamEvent(finalizer, event);
	}
	return withEstimatedInputTokens(applyModelOutputContractValidation(
		input.request,
		finalizeModelStreamState(finalizer),
	), input.request, input.imageResolver?.imageMissing);
}

async function persistTerminalResponse(
	input: DurableStreamModelCallInput,
	ids: ModelCallIds,
	response: ModelResponse,
	debugRefs: ProviderDebugArtifactIds,
): Promise<void> {
	const terminal = terminalEventFor(response);
	const basePayload = {
		model_call_id: ids.model_call_id,
		operation_id: ids.operation_id,
		...(debugRefs.provider_request_artifact_id
			? {
					provider_request_artifact_id: debugRefs.provider_request_artifact_id,
				}
			: {}),
		...(debugRefs.provider_response_artifact_id
			? {
					provider_response_artifact_id:
						debugRefs.provider_response_artifact_id,
				}
			: {}),
		...(response.usage ? { usage: response.usage } : {}),
		...(response.stop_reason ? { stop_reason: response.stop_reason } : {}),
		outcome: terminal.outcome,
		operation_status: terminal.operation_status,
	};
	await input.persistence.appendEvent({
		event_type: terminal.event_type,
		operation_id: ids.operation_id,
		model_call_id: ids.model_call_id,
		provenance: input.request.provenance,
		payload: toJsonValue(
			terminal.outcome === "success"
				? basePayload
				: {
						...basePayload,
						...(response.error
							? {
									error: {
										...response.error,
										...((response.error.raw_error_ref ??
										debugRefs.raw_error_artifact_id)
											? {
													raw_error_ref:
														response.error.raw_error_ref ??
														debugRefs.raw_error_artifact_id,
												}
											: {}),
									},
								}
							: {}),
					},
			"ModelCall terminal payload",
		),
		response,
		artifact_links: debugArtifactLinks(debugRefs),
	});
}

function terminalEventFor(response: ModelResponse): {
	event_type:
		| "model.model_call.completed"
		| "model.model_call.failed"
		| "model.model_call.cancelled"
		| "model.model_call.interrupted";
	outcome: "success" | "failure" | "cancelled" | "interrupted";
	operation_status: "finished" | "crashed";
} {
	if (response.status === "completed") {
		return {
			event_type: "model.model_call.completed",
			outcome: "success",
			operation_status: "finished",
		};
	}
	if (response.status === "cancelled") {
		return {
			event_type: "model.model_call.cancelled",
			outcome: "cancelled",
			operation_status: "finished",
		};
	}
	if (response.status === "interrupted") {
		return {
			event_type: "model.model_call.interrupted",
			outcome: "interrupted",
			operation_status: "finished",
		};
	}
	return {
		event_type: "model.model_call.failed",
		outcome: "failure",
		operation_status:
			response.error?.code === "fatal_adapter_error" ? "crashed" : "finished",
	};
}

function normalizeThrownError(
	error: unknown,
	selection: { provider_id?: string; model_id?: string },
): ModelError {
	if (isModelError(error)) return error;
	return fatalAdapterError(
		error instanceof Error
			? error.message
			: "Model adapter threw an unknown error.",
		selection,
	);
}

function isModelError(error: unknown): error is ModelError {
	if (!error || typeof error !== "object") return false;
	const candidate = error as Partial<ModelError>;
	return (
		typeof candidate.code === "string" &&
		typeof candidate.message === "string" &&
		typeof candidate.retryable === "boolean"
	);
}
