import { reasoningItemBody } from "../conversations/reasoningItem";
import { applyTurnSteerSelectionInTx } from "../conversations/turnSteerModelStart";
import { readConversationModelOverride } from "../../config";
import {
	copyTurnSteerSelection,
	resolveModelLimits,
	type JsonObject,
	type JsonValue,
	modelRequestDiagnosticsSchema,
	parseModelInputContent,
	parseToolResultImages,
	type ModelInputImagePart,
	type ModelInputFilePart,
} from "../../core";
import { getModelRequestRecordingNormalizationAuthority, markModelRequestForRecordingNormalization, type ModelRequest } from "../../modelContext";
import {
	getModelRetryEpisode,
	type ModelRetryState,
	type ModelArtifactWriteInput,
	type ModelCallIds,
	type ModelCallPersistence,
	type ModelCallPersistenceEvent,
	type ModelResponse,
} from "../../model";
import { admitModelRetryAttemptInTx, recordModelRetryStateInTx } from "./modelRetryState";
import { renderArtifactValue, nowIso, newStorageId, stableJson } from "../utils";
import { transitionOperationRunningInTx } from "./operationWriter";
import { completeModelCallInTx, startModelCallInTx } from "./modelCallWriter";
import { publishArtifact } from "./executionArtifactFactOwner";
import { appendHostedSearchItemsInTx } from "../conversations/conversationContextItems";
import { recordModelHostedSearchActivityInTx } from "./modelHostedSearchFacts";
import { recordModelRequestProgressInTx } from "./modelRequestProgress";
import { sampleModelInputResults } from "./modelInputSampling";
import { type SessionDbHandle, type StorageTransaction, type StorageReader } from "../types";
import { runSessionExecutionStart, sessionExecutionTargetStoppedSync } from "../sessions/sessionExecutionControl";
import { parseEventDraft } from "../eventWriter";
import { assertNormalizedToolResultImage } from "./toolResultImages";
import { readAcceptedInputContentSync } from "../commands/acceptedInputContent";
import { linkNormalizedArtifactInTx } from "./artifactLinkFactOwner";


/** At most one request and one response fact per ModelCall, including calls that fail without usage. */
export function recordModelRequestDiagnosticsInTx(tx: StorageTransaction, input: {
	model_call_id: string; diagnostics: unknown; occurred_at?: string;
}): void {
	const diagnostics = modelRequestDiagnosticsSchema.parse(input.diagnostics);
	const active = tx.sqlite.prepare(`SELECT 1 FROM model_calls call JOIN operations operation ON operation.operation_id=call.model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id
		LEFT JOIN node_runs node ON node.node_run_id=turn.node_run_id
		LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
		WHERE call.model_call_id=? AND operation.operation_status NOT IN ('finished','crashed')
		AND turn.status NOT IN ('completed','failed','cancelled','interrupted')
		AND (node.status IS NULL OR node.status NOT IN ('succeeded','failed','cancelled','interrupted'))
		AND (flow.status IS NULL OR flow.status NOT IN ('succeeded','failed','cancelled','interrupted'))`).get(input.model_call_id);
	if (!active) return;
	if (tx.sqlite.prepare(`SELECT 1 FROM events WHERE operation_id=? AND event_type='model_call.request_diagnostics'
		AND json_extract(payload_json,'$.phase')=? LIMIT 1`).get(input.model_call_id, diagnostics.phase)) return;
	const event = parseEventDraft({ event_type: "model_call.request_diagnostics", operation_id: input.model_call_id,
		occurred_at: input.occurred_at, payload: diagnostics });
	tx.sqlite.prepare("INSERT INTO events(event_type,occurred_at,operation_id,payload_json) VALUES (?,?,?,?)")
		.run(event.event_type, event.occurred_at, event.operation_id, stableJson(event.payload));
}


/** The existing ModelCall owns input links; no parallel request store is created. */
export function linkModelInputImagesInTx(tx: StorageTransaction, modelCallId: string, request: ModelRequest): void {
	let ordinal = 0;
	for (const item of request.input) {
		for (const image of parseToolResultImages(item.tool_result?.images)) {
			if (item.kind !== "tool_result" || item.tool_result?.toolInvocationId !== image.source_tool_invocation_id)
				throw new Error("Tool image is not attached to its originating tool result.");
			assertNormalizedToolResultImage(tx, image);
			linkNormalizedArtifactInTx(tx, image.artifact_id, { operation_id: modelCallId, role: "input", ordinal: ordinal++ });
		}
		if (!item.content) continue;
		for (const part of parseModelInputContent(item.content)) {
			if (part.type === "text") continue;
			assertNormalizedInputAttachment(tx, part);
			linkNormalizedArtifactInTx(tx, part.artifact_id, {
				operation_id: modelCallId, role: "input", ordinal: ordinal++,
			});
		}
	}
}

function assertNormalizedInputAttachment(tx: StorageReader, image: ModelInputImagePart | ModelInputFilePart): void {
	const part = readAcceptedInputContentSync(tx, image.source_item_id)?.parts[image.part_ordinal];
	if (!part || stableJson(part) !== stableJson(image)) {
		throw new Error("Model image is not an exact accepted input part.");
	}
}


export type StorageModelCallPersistenceInput = {
	db: SessionDbHandle;
	ids?: { next(prefix: string): string };
	now?: () => string;
};

const activeModelBases = new WeakMap<SessionDbHandle, Map<string, { turnId: string; model: ModelRequest["model"]; inference: ModelRequest["inference"] }>>();

/** A live Turn retains its acquired base; only model/effort overrides are reloaded. */
export function readActiveConversationModelBase(db: SessionDbHandle, conversationId: string): { model: ModelRequest["model"]; inference: ModelRequest["inference"] } | undefined {
	const entry = activeModelBases.get(db)?.get(conversationId);
	if (!entry) return undefined;
	const turn = db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=? AND conversation_id=?").get(entry.turnId, conversationId) as { status: string } | undefined;
	return turn && !["completed", "failed", "cancelled", "interrupted"].includes(turn.status) ? entry : undefined;
}

export function createStorageModelCallPersistence(
	input: StorageModelCallPersistenceInput,
): ModelCallPersistence {
	return new StorageModelCallPersistence(input);
}

/**
 * Composition primitive for an already-open owner transaction. It writes only
 * the normalized Operation/ModelCall/ConversationItem facts and their Events.
 */
export function appendStorageModelCallPersistenceEventInTx(
	tx: StorageTransaction,
	event: ModelCallPersistenceEvent,
	occurredAt?: string,
): void {
	assertSharedModelIdentity(event);
	if (event.event_type === "model.model_call.started") {
		applyModelCallStartedInTx(tx, event, occurredAt);
		return;
	}
	if (applyModelCallObservationInTx(tx, event, occurredAt)) return;
	applyModelCallTerminalInTx(tx, event, occurredAt);
}

/** model.model_call.started: insert the call, mark its Operation running, link input images, apply a pending Guide, admit a retry attempt. */
function applyModelCallStartedInTx(
	tx: StorageTransaction,
	event: ModelCallPersistenceEvent,
	occurredAt: string | undefined,
): void {
	const request = event.request;
	if (!request) {
		throw new Error("ModelCall started persistence requires its request.");
	}
	const turnId = requiredString(event.provenance.turn_id, "ModelCall Turn");
	assertModelProvenanceInTx(tx, event, turnId);
	startModelCallInTx(tx, {
		model_call_id: event.model_call_id,
		turn_id: turnId,
		provider_id: request.model.provider_id,
		model_id: request.model.model_id,
		created_at: occurredAt,
		model_input_sample: sampleModelInputResults(tx, request, event.model_call_id),
	});
	transitionOperationRunningInTx(tx, event.operation_id, occurredAt);
	linkModelInputImagesInTx(tx, event.model_call_id, request);
	applyTurnSteerSelectionInTx(tx, event.model_call_id, request, occurredAt ?? nowIso());
	const retryEpisode = getModelRetryEpisode(request);
	if (retryEpisode) admitModelRetryAttemptInTx(tx, turnId, event.model_call_id, retryEpisode, occurredAt);
}

/** The four in-progress events. Returns false for any other event type. */
function applyModelCallObservationInTx(
	tx: StorageTransaction,
	event: ModelCallPersistenceEvent,
	occurredAt: string | undefined,
): boolean {
	if (event.event_type === "model.model_call.retry_state") {
		const turnId = requiredString(event.provenance.turn_id, "ModelCall Turn");
		assertModelProvenanceInTx(tx, event, turnId);
		recordModelRetryStateInTx(tx, turnId, event.payload as ModelRetryState, occurredAt);
		return true;
	}

	if (event.event_type === "model.model_call.hosted_activity") {
		const turnId = requiredString(event.provenance.turn_id, "ModelCall Turn");
		assertModelProvenanceInTx(tx, event, turnId);
		const call = tx.sqlite.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?")
			.get(event.model_call_id) as { turn_id: string } | undefined;
		if (!call) return true;
		if (call.turn_id !== turnId) throw new Error("Hosted search provenance does not own its ModelCall.");
		recordModelHostedSearchActivityInTx(tx, {
			model_call_id: event.model_call_id,
			activity: jsonObject(event.payload).activity,
			occurred_at: occurredAt,
		});
		return true;
	}
	if (event.event_type === "model.model_call.request_diagnostics") {
		const turnId = requiredString(event.provenance.turn_id, "ModelCall Turn");
		assertModelProvenanceInTx(tx, event, turnId);
		const call = tx.sqlite.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?").get(event.model_call_id) as { turn_id: string } | undefined;
		if (call && call.turn_id !== turnId) throw new Error("Request diagnostics do not own their ModelCall.");
		recordModelRequestDiagnosticsInTx(tx, { model_call_id: event.model_call_id, diagnostics: event.payload, occurred_at: occurredAt });
		return true;
	}
	if (event.event_type === "model.model_call.progress") {
		const turnId = requiredString(event.provenance.turn_id, "ModelCall Turn");
		assertModelProvenanceInTx(tx, event, turnId);
		const call = tx.sqlite.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?").get(event.model_call_id) as {turn_id:string} | undefined;
		if (!call) return true;
		if (call.turn_id !== turnId) throw new Error("Progress provenance does not own its ModelCall.");
		recordModelRequestProgressInTx(tx,{model_call_id:event.model_call_id,progress:jsonObject(event.payload).progress,occurred_at:occurredAt});
		return true;
	}
	return false;
}

/** Completed, failed, cancelled or interrupted: record hosted searches and the response, then end the call. */
function applyModelCallTerminalInTx(
	tx: StorageTransaction,
	event: ModelCallPersistenceEvent,
	occurredAt: string | undefined,
): void {
	const response = event.response;
	if (!response) {
		throw new Error("Terminal ModelCall persistence requires its response.");
	}
	const terminal = terminalModelShape(event, response);
	for (const activity of response.hosted_tool_calls ?? []) {
		recordModelHostedSearchActivityInTx(tx, {
			model_call_id: event.model_call_id,
			activity,
			occurred_at: occurredAt,
		});
	}
	const callModel = tx.sqlite.prepare("SELECT provider_id, model_id FROM model_calls WHERE model_call_id=?")
		.get(event.model_call_id) as { provider_id: string; model_id: string } | undefined;
	if (terminal.outcome === "success") appendHostedSearchItemsInTx(tx, event.model_call_id);
	completeModelCallInTx(tx, {
		model_call_id: event.model_call_id,
		responses:
			terminal.outcome === "success"
				? normalizedModelResponseItems(response, callModel)
				: undefined,
		usage: response.usage ? jsonValue(response.usage) : undefined,
		stop_reason: response.stop_reason,
		error:
			terminal.outcome === "success"
				? undefined
				: jsonValue(
						response.error ?? {
							code: terminal.outcome,
							message: `ModelCall ended with ${terminal.outcome}.`,
							retryable: false,
						},
					),
		outcome: terminal.outcome,
		operation_status: terminal.operation_status,
		terminal_at: occurredAt,
	});
}

class StorageModelCallPersistence implements ModelCallPersistence {
	constructor(private readonly input: StorageModelCallPersistenceInput) {}

	resolveModelSelection(request: ModelRequest): ModelRequest {
		const conversationId = request.provenance.conversation_id;
		if (!conversationId || request.provenance.session_id !== this.input.db.session.session_id) return request;
		if (request.provenance.turn_id) {
			let bases = activeModelBases.get(this.input.db);
			if (!bases) { bases = new Map(); activeModelBases.set(this.input.db, bases); }
			bases.set(conversationId, { turnId: request.provenance.turn_id, model: { ...request.model }, inference: request.inference ? { ...request.inference } : undefined });
		}
		const selection = readConversationModelOverride(this.input.db.session.db_path, conversationId);
		const model = {
			...request.model,
			provider_id: selection.provider_id ?? request.model.provider_id,
			model_id: selection.model_id ?? request.model.model_id,
		};
		const modelChanged =
			model.model_id !== request.model.model_id ||
			model.provider_id !== request.model.provider_id;
		// Encrypted reasoning only replays to the provider model that produced it: filter against the final model.
		const input = request.input.filter((item) => item.kind !== "reasoning"
			|| (item.reasoning?.model_id === model.model_id && item.reasoning.provider_id === model.provider_id));
		const nextLimits = modelChanged ? resolveModelLimits(model) : undefined;
		const inheritedEffortUnsupported = Boolean(
			modelChanged &&
				selection.reasoning_effort === null &&
				request.inference?.reasoning_effort &&
				nextLimits?.supported_reasoning_efforts !== undefined &&
				!nextLimits.supported_reasoning_efforts.includes(request.inference.reasoning_effort),
		);
		const reasoningEffort = selection.reasoning_effort;
		if (!modelChanged && reasoningEffort === null && !inheritedEffortUnsupported && input.length === request.input.length) return request;
		const nextInference =
			reasoningEffort !== null
				? { ...request.inference, reasoning_effort: reasoningEffort }
				: inheritedEffortUnsupported && request.inference
					? (() => {
							const { reasoning_effort: _dropped, ...rest } = request.inference;
							return rest;
						})()
					: undefined;
		const next: ModelRequest = {
			...request,
			model,
			input,
			// A different final model gets its own limits.
			...(nextLimits ? { limits: nextLimits } : {}),
			...(nextInference ? { inference: nextInference } : {}),
		};
		const authority = getModelRequestRecordingNormalizationAuthority(request);
		if (authority) markModelRequestForRecordingNormalization(next, authority);
		copyTurnSteerSelection(request, next);
		return next;
	}

	allocateIds(
		input: Parameters<ModelCallPersistence["allocateIds"]>[0],
	): ModelCallIds {
		const requestedModel = input.requested_model_call_id;
		const requestedOperation = input.requested_operation_id;
		if (
			requestedModel !== undefined &&
			requestedOperation !== undefined &&
			requestedModel !== requestedOperation
		) {
			throw new Error(
				"ModelCall and Operation must use the same normalized identity.",
			);
		}
		const id =
			requestedModel ??
			requestedOperation ??
			this.input.ids?.next("model_call") ??
			newStorageId("model_call");
		if (
			this.input.db.sqlite
				.prepare(
					"SELECT 1 FROM operations WHERE operation_id=? UNION ALL SELECT 1 FROM model_calls WHERE model_call_id=? LIMIT 1",
				)
				.get(id, id)
		) {
			throw new Error(`Conflicting ModelCall identity: ${id}`);
		}
		return { model_call_id: id, operation_id: id };
	}

	async writeArtifact(input: ModelArtifactWriteInput): Promise<string> {
		const operationId = requiredString(
			input.operation_id,
			"Model debug Artifact Operation",
		);
		const bytes = Buffer.from(renderArtifactValue(input), "utf8");
		return publishArtifact(this.input.db, {
			artifact_kind: input.role,
			mime: input.mime ?? "application/json",
			bytes,
			links: [
				{
					operation_id: operationId,
					role: input.role,
					ordinal: 0,
				},
			],
		}).artifact_id;
	}

	async appendEvent(event: ModelCallPersistenceEvent): Promise<void> {
		const append = () => this.input.db.transaction((tx) =>
			appendStorageModelCallPersistenceEventInTx(
				tx,
				event,
				this.input.now?.(),
			),
		);
		if (event.event_type === "model.model_call.started") {
			await runSessionExecutionStart(this.input.db, append, {
				stopped: () => sessionExecutionTargetStoppedSync(this.input.db, event.provenance),
			});
		} else append();
	}
}

function normalizedModelResponseItems(
	response: ModelResponse,
	model: { provider_id: string; model_id: string } | undefined,
): Array<{
	item_kind: "assistant_output" | "tool_call" | "system";
	text_body?: string;
	json_body?: JsonValue;
	message_phase?: "commentary" | "final_answer";
	refusal?: boolean;
}> {
	const items: Array<{
		item_kind: "assistant_output" | "tool_call" | "system";
		text_body?: string;
		json_body?: JsonValue;
		message_phase?: "commentary" | "final_answer";
		refusal?: boolean;
	}> = [];
	const parts = response.output_parts ?? [];
	for (const part of parts) {
		if (part.kind === "assistant_text") {
			items.push({ item_kind: "assistant_output", text_body: part.text, message_phase: part.message_phase, ...(part.refusal ? { refusal: true } : {}) });
		} else if (part.kind === "reasoning" && part.item_id && model) {
			// The reasoning item keeps response order so later requests replay it before its message or call.
			items.push({ item_kind: "system", json_body: reasoningItemBody({
				item_id: part.item_id, summary: part.summary ?? [], encrypted_content: part.encrypted_content,
				provider_id: model.provider_id, model_id: model.model_id,
			}) });
		} else if (part.kind === "tool_call") {
			items.push({
				item_kind: "tool_call",
				json_body: normalizedToolCallBody(part.tool_call),
			});
		}
	}
	if (parts.length === 0) {
		if (response.assistant_text !== undefined) {
			items.push({
				item_kind: "assistant_output",
				text_body: response.assistant_text,
			});
		}
		for (const call of response.tool_calls ?? []) {
			items.push({ item_kind: "tool_call", json_body: normalizedToolCallBody(call) });
		}
	}
	if (!items.some((item) => item.item_kind !== "system")) {
		// A successful provider response still owns one exact (possibly empty)
		// assistant response Item beside any stored reasoning items.
		items.push({
			item_kind: "assistant_output",
			text_body: response.assistant_text ?? "",
		});
	}
	return items;
}

function normalizedToolCallBody(call: {
	tool_call_id: string;
	tool_id: string;
	arguments_json: JsonValue;
	provider_metadata?: Record<string, JsonValue>;
}): JsonObject {
	return {
		model_tool_call_id: call.tool_call_id,
		tool_id: call.tool_id,
		arguments_json: call.arguments_json,
		...(call.provider_metadata
			? { provider_metadata: call.provider_metadata }
			: {}),
	};
}

function assertSharedModelIdentity(event: ModelCallPersistenceEvent): void {
	if (event.model_call_id !== event.operation_id) {
		throw new Error(
			"ModelCall and Operation must use the same normalized identity.",
		);
	}
}

function assertModelProvenanceInTx(
	tx: StorageReader,
	event: ModelCallPersistenceEvent,
	turnId: string,
): void {
	const row = tx.sqlite
		.prepare(`
			SELECT turn_row.conversation_id, turn_row.actor_id
			FROM turns turn_row WHERE turn_row.turn_id=?
		`)
		.get(turnId) as
		| { conversation_id: string; actor_id: string | null }
		| undefined;
	if (
		!row ||
		(event.provenance.conversation_id !== undefined &&
			event.provenance.conversation_id !== row.conversation_id) ||
		(event.provenance.actor_id !== undefined &&
			event.provenance.actor_id !== row.actor_id)
	) {
		throw new Error("ModelCall provenance does not own its Turn.");
	}
}

function terminalModelShape(
	event: ModelCallPersistenceEvent,
	response: ModelResponse,
): {
	outcome: "success" | "failure" | "cancelled" | "interrupted";
	operation_status: "finished" | "crashed";
} {
	const expected =
		event.event_type === "model.model_call.completed"
			? ({ response: "completed", outcome: "success" } as const)
			: event.event_type === "model.model_call.failed"
				? ({ response: "failed", outcome: "failure" } as const)
				: event.event_type === "model.model_call.cancelled"
					? ({ response: "cancelled", outcome: "cancelled" } as const)
					: ({ response: "interrupted", outcome: "interrupted" } as const);
	if (response.status !== expected.response) {
		throw new Error("ModelCall terminal Event/response status mismatch.");
	}
	const payload = jsonObject(event.payload);
	if (payload.outcome !== expected.outcome) {
		throw new Error("ModelCall terminal Event/payload outcome mismatch.");
	}
	const rawStatus = payload.operation_status;
	if (rawStatus !== "finished" && rawStatus !== "crashed") {
		throw new Error("ModelCall terminal operation status is required.");
	}
	if (
		rawStatus === "crashed" &&
		expected.outcome !== "failure" &&
		expected.outcome !== "interrupted"
	) {
		throw new Error("ModelCall terminal status/outcome matrix mismatch.");
	}
	return { outcome: expected.outcome, operation_status: rawStatus };
}

function jsonObject(value: JsonValue): JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("ModelCall Event payload must be an object.");
	}
	return value;
}

function jsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function requiredString(value: string | undefined, label: string): string {
	if (value) return value;
	throw new Error(`${label} identity is required.`);
}
