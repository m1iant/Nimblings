import { runSessionExecutionStart, sessionExecutionTargetStoppedSync } from "../sessions/sessionExecutionControl";
import type {
	ToolArtifactReadResult,
	ToolArtifactWriteInput,
	ToolInvocationIds,
	ToolInvocationPersistence,
	ToolInvocationPersistenceEvent,
	ToolInvocationRequestIdentity,
	ToolResult,
} from "../../tools";
import { linkNormalizedArtifactInTx } from "./artifactLinkFactOwner";
import { createToolAttachmentAccess } from "./accessibleArtifactContent";
import {
	transitionOperationRunningInTx,
} from "./operationWriter";
import {
	completeToolInvocationInTx,
	startToolInvocationInTx,
} from "./toolInvocationWriter";
import {
	attachInputRequestInTx,
	cancelPendingInputRequestInTx,
} from "../commands/inputRequestWriter";
import {
	markManagedShellRunningInTx,
	publishArtifactInTx,
	startManagedShellInTx,
} from "./executionArtifactFactOwner";
import { assertToolInputWithinLimit } from "../storagePolicy";
import {
	materializeToolResult,
	normalizeToolResult,
} from "./toolResultCodec";
import {
	prepareToolResultItemInTx,
} from "./toolResultItemWriter";
import {
	readNormalizedToolResultItemSync,
} from "./toolResultItemReader";
import type { JsonObject, JsonValue } from "../../core";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import { newStorageId, nowIso, parseJsonValue, renderArtifactValue, stableJson } from "../utils";
import { admitToolWorkInTx } from "./toolWorkCountPolicy";

const TERMINAL_WRITE_ATTEMPTS = 3;
const NativePromise = Promise;
const nativeSetTimeout = setTimeout;

export type StorageToolInvocationPersistenceInput = {
	db: SessionDbHandle;
	ids?: { next(prefix: string): string };
	now?: () => string;
};

export function createStorageToolInvocationPersistence(
	input: StorageToolInvocationPersistenceInput,
): ToolInvocationPersistence {
	return new StorageToolInvocationPersistence(input);
}

/**
 * Composition primitive for an already-open owner transaction. It writes only
 * normalized Operation/ToolInvocation/ConversationItem facts and their Events.
 */
export function appendStorageToolInvocationPersistenceEventInTx(
	tx: StorageTransaction,
	event: ToolInvocationPersistenceEvent,
	occurredAt?: string,
): void {
	assertSharedToolIdentity(event);
	if (event.event_type === "tools.tool_invocation.started") {
		const identity = event.request_identity;
		if (!identity) {
			throw new Error("ToolInvocation started persistence requires identity.");
		}
		assertToolStartedProvenance(event, identity);
		assertToolInputWithinLimit(identity.input);
		const source = resolveToolSourceInTx(tx, identity);
		const workCount = admitToolWorkInTx(tx, identity);
		startToolInvocationInTx(tx, {
			tool_invocation_id: event.tool_invocation_id,
			tool_id: identity.tool_id,
			...source,
			...(workCount ? { work_count: workCount } : {}),
			created_at: occurredAt,
		});
		transitionOperationRunningInTx(tx, event.operation_id, occurredAt);
		// A refused questionnaire never asks: an InputRequest opened for it could never be answered or cancelled.
		if (identity.tool_id === "tool:user.input_request" && !event.refused) {
			attachInputRequestInTx(tx, {
				input_request_id: event.tool_invocation_id,
				created_at: occurredAt,
			});
		}
		return;
	}

	const result = event.result;
	if (!result) {
		throw new Error("Terminal ToolInvocation persistence requires its result.");
	}
	const terminal = terminalToolShape(event, result);
	linkTerminalArtifactsInTx(tx, event);
	const persistedResult = persistedToolResult(result);
	const terminalError =
		terminal.outcome === "success"
			? undefined
			: (result.error ?? {
					code: terminal.outcome,
					message: result.summary,
					retryable: false,
				});
	const normalizedResult = terminalError
		? { ...result, error: terminalError }
		: result;
	const terminalIsFenced = ["cancelled", "interrupted", "unknown"].includes(
		terminal.outcome,
	);
	const preparedResultItem =
		!terminalIsFenced &&
		isModelOriginToolInvocationInTx(tx, event.tool_invocation_id)
			? prepareToolResultItemInTx(tx, {
					tool_invocation_id: event.tool_invocation_id,
					result: normalizedResult,
					created_at: occurredAt,
				})
			: undefined;
	completeToolInvocationInTx(tx, {
		tool_invocation_id: event.tool_invocation_id,
		result: persistedResult,
		prepared_result_item: preparedResultItem,
		error: terminalError ? jsonValue(terminalError) : undefined,
		outcome: terminal.outcome,
		operation_status: terminal.operation_status,
		terminal_at: occurredAt,
	});
	if (terminal.outcome === "cancelled" || terminal.outcome === "interrupted")
		cancelPendingInputRequestInTx(tx, { input_request_id: event.tool_invocation_id, at: occurredAt });
	const shell = managedShellLaunch(result);
	if (terminal.outcome === "success" && shell) {
		startManagedShellInTx(tx, {
			process_ref: shell.processRef,
			origin_tool_invocation_id: event.tool_invocation_id,
			command: shell.command,
			cwd: shell.cwd,
			shell: shell.shell,
			created_at: occurredAt,
		});
		markManagedShellRunningInTx(tx, shell.processRef, {
			readiness: shell.readiness,
			started_at: occurredAt,
		});
	}
}

/**
 * Persists the result of a Tool whose original handler process exited while
 * the call stayed durably open (a Captain graph.run re-attached after restart).
 * Writes at most once: false when the call already settled or its Turn ended.
 */
export function completeReattachedToolInvocation(
	db: SessionDbHandle,
	input: { tool_invocation_id: string; result: ToolResult; now?: string },
): boolean {
	if (!db.transactionImmediate) {
		throw new Error("ToolInvocation persistence requires BEGIN IMMEDIATE authority.");
	}
	return db.transactionImmediate((tx) => {
		const open = tx.sqlite
			.prepare(`
				SELECT 1 FROM tool_invocations tool
				JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				WHERE tool.tool_invocation_id=?
				  AND operation.operation_status IN ('starting','running')
				  AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			`)
			.get(input.tool_invocation_id);
		if (!open) return false;
		const outcome = input.result.ok ? "success" : "failure";
		appendStorageToolInvocationPersistenceEventInTx(
			tx,
			{
				event_type: input.result.ok
					? "tools.tool_invocation.completed"
					: "tools.tool_invocation.failed",
				operation_id: input.tool_invocation_id,
				tool_invocation_id: input.tool_invocation_id,
				provenance: {},
				payload: jsonValue({
					tool_invocation_id: input.tool_invocation_id,
					operation_id: input.tool_invocation_id,
					operation_status: "finished",
					outcome,
					...(input.result.error ? { error: input.result.error } : {}),
				}),
				result: input.result,
			},
			input.now,
		);
		return true;
	});
}

function isModelOriginToolInvocationInTx(
	tx: StorageReader,
	toolInvocationId: string,
): boolean {
	const row = tx.sqlite
		.prepare(
			"SELECT source_model_call_id FROM tool_invocations WHERE tool_invocation_id=?",
		)
		.get(toolInvocationId) as { source_model_call_id: string | null } | undefined;
	if (!row) throw new Error(`Missing started ToolInvocation ${toolInvocationId}.`);
	return row.source_model_call_id !== null;
}

function persistedToolResult(result: ToolResult): JsonValue {
	if (result.structured !== undefined) return jsonValue(result.structured);
	if (result.modelText !== undefined) return result.modelText;
	return result.summary;
}

function managedShellLaunch(result: ToolResult):
	| {
			processRef: string;
			command: string;
			cwd?: string;
			shell?: string;
			readiness?: JsonValue;
	  }
	| undefined {
	const structured = optionalJsonObject(result.structured);
	if (structured.mode !== "background") return undefined;
	const processRef = nonemptyString(structured.process_ref);
	const command = nonemptyString(structured.command_display);
	if (!processRef || !command) return undefined;
	return {
		processRef,
		command,
		cwd: nonemptyString(structured.cwd),
		shell: nonemptyString(structured.shell),
		readiness: structured.readiness,
	};
}

function optionalJsonObject(value: JsonValue | undefined): JsonObject {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

function nonemptyString(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

class StorageToolInvocationPersistence implements ToolInvocationPersistence {
	readonly supportsDeferredCompletion = true as const;
	readonly attachments;
	constructor(private readonly input: StorageToolInvocationPersistenceInput) { this.attachments = createToolAttachmentAccess(input.db); }

	allocateIds(
		input: Parameters<ToolInvocationPersistence["allocateIds"]>[0],
	): ToolInvocationIds {
		if (input.tool_id !== input.request_identity.tool_id) {
			throw new Error("ToolInvocation request identity is inconsistent.");
		}
		assertToolInputWithinLimit(input.request_identity.input);
		const requestedTool = input.requested_tool_invocation_id;
		const requestedOperation = input.requested_operation_id;
		if (
			requestedTool !== undefined &&
			requestedOperation !== undefined &&
			requestedTool !== requestedOperation
		) {
			throw new Error(
				"ToolInvocation and Operation must use the same normalized identity.",
			);
		}
		const id =
			requestedTool ??
			requestedOperation ??
			this.input.ids?.next("tool_invocation") ??
			newStorageId("tool_invocation");
		if (requestedTool !== undefined || requestedOperation !== undefined) {
			const recorded = readRecordedToolInvocation(
				this.input.db,
				id,
				requestedOperation,
				input.request_identity,
			);
			if (recorded) return recorded;
		}
		if (
			this.input.db.sqlite
				.prepare(
					"SELECT 1 FROM operations WHERE operation_id=? UNION ALL SELECT 1 FROM tool_invocations WHERE tool_invocation_id=? LIMIT 1",
				)
				.get(id, id)
		) {
			throw new Error(`Conflicting ToolInvocation identity: ${id}`);
		}
		return { tool_invocation_id: id, operation_id: id };
	}

	async writeArtifact(input: ToolArtifactWriteInput): Promise<string> {
		const operationId = requiredString(
			input.operation_id,
			"Tool Artifact Operation",
		);
		const bytes =
			input.bytes === undefined
				? Buffer.from(renderArtifactValue(input), "utf8")
				: Uint8Array.from(input.bytes);
		const role = toolArtifactOperationRole(input.role);
		const publish = (tx: StorageTransaction) =>
			publishArtifactInTx(tx, {
				artifact_kind: input.role,
				mime: input.mime ?? "application/json",
				bytes,
				storage_preference: input.storage_preference,
				// One call can write several Artifacts under the same role: each takes the next slot.
				links: [
					{
						operation_id: operationId,
						role,
						ordinal: nextOperationArtifactOrdinalInTx(tx, operationId, role),
					},
				],
			}).artifact_id;
		const db = this.input.db;
		return db.transactionImmediate ? db.transactionImmediate(publish) : db.transaction(publish);
	}

	async readArtifact(artifactId: string): Promise<ToolArtifactReadResult | null> {
		const record = this.attachments.resolve(artifactId);
		if (!record) return null;
		const bytes = await this.attachments.readBytes(artifactId, 20 * 1024 * 1024);
		return {
			artifact_id: record.artifact_id,
			artifact_kind: record.artifact_kind,
			mime: record.mime,
			size_bytes: record.size_bytes,
			bytes,
		};
	}

	async appendEvent(event: ToolInvocationPersistenceEvent): Promise<void> {
		if (event.event_type === "tools.tool_invocation.started") {
			await runSessionExecutionStart(this.input.db, () => this.inImmediateTransaction((tx) =>
				appendStorageToolInvocationPersistenceEventInTx(
					tx,
					event,
					this.input.now?.(),
				),
			), { stopped: () => sessionExecutionTargetStoppedSync(this.input.db, event.provenance) });
			return;
		}
		for (let attempt = 1; attempt <= TERMINAL_WRITE_ATTEMPTS; attempt += 1) {
			try {
				this.inImmediateTransaction((tx) => {
					if (isRecordedHostClosingShellTerminalInTx(tx, event)) return;
					appendStorageToolInvocationPersistenceEventInTx(
						tx,
						event,
						this.input.now?.(),
					);
				});
				return;
			} catch (error) {
				if (
					!isRetryableSqliteWriteError(error) ||
					attempt === TERMINAL_WRITE_ATTEMPTS
				) {
					throw new Error("ToolInvocation terminal persistence failed.", {
						cause: error,
					});
				}
				await new NativePromise<void>((resolve) =>
					nativeSetTimeout(resolve, attempt * 5),
				);
			}
		}
	}

	fenceTerminalPersistenceFailure(event: ToolInvocationPersistenceEvent): void {
		if (event.event_type !== "tools.tool_invocation.failed") {
			throw new Error("Terminal persistence fallback must fence as failure.");
		}
		this.inImmediateTransaction((tx) =>
			appendStorageToolInvocationPersistenceEventInTx(
				tx,
				event,
				this.input.now?.(),
			),
		);
	}

	private inImmediateTransaction<T>(fn: (tx: StorageTransaction) => T): T {
		const transactionImmediate = this.input.db.transactionImmediate;
		if (!transactionImmediate) {
			throw new Error(
				"ToolInvocation persistence requires BEGIN IMMEDIATE authority.",
			);
		}
		return transactionImmediate(fn);
	}
}

/** A retry of an uncertain commit accepts only the same shell's exact result. */
function isRecordedHostClosingShellTerminalInTx(tx: StorageReader, event: ToolInvocationPersistenceEvent): boolean {
	if (event.event_type !== "tools.tool_invocation.failed" || event.result?.error?.code !== "shell_host_closing") return false;
	assertSharedToolIdentity(event);
	const terminal = terminalToolShape(event, event.result);
	if (terminal.operation_status !== "finished" || terminal.outcome !== "failure") return false;
	const payload = jsonObject(event.payload);
	if (payload.tool_invocation_id !== event.tool_invocation_id || payload.operation_id !== event.operation_id) return false;
	const row = tx.sqlite.prepare(`SELECT tool.tool_id, tool.source_model_call_id, tool.result_item_id, tool.error_json,
		operation.operation_kind, operation.operation_status, operation.outcome
		FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		WHERE tool.tool_invocation_id=?`).get(event.tool_invocation_id) as {
		tool_id: string; source_model_call_id: string | null; result_item_id: string | null; error_json: string | null;
		operation_kind: string; operation_status: string; outcome: string | null;
	} | undefined;
	if (!row || row.tool_id !== "tool:shell.exec" || !row.source_model_call_id || !row.result_item_id || row.operation_kind !== "tool" || row.operation_status !== "finished" || row.outcome !== "failure") return false;
	if (stableJson(parseJsonValue(row.error_json) ?? null) !== stableJson(event.result.error) || stableJson(payload.error ?? null) !== stableJson(event.result.error)) return false;
	return stableJson(readNormalizedToolResultItemSync(tx, row.result_item_id)) === stableJson(normalizeToolResult(tx, event.tool_invocation_id, event.result));
}

function toolArtifactOperationRole(artifactKind: string): string {
	switch (artifactKind) {
		case "input":
		case "output":
		case "diagnostic":
		case "attachment":
		case "model.provider.request":
		case "model.provider.response":
		case "model.provider.error":
		case "tool.file.write.diff":
		case "tool.result.artifact":
			return artifactKind;
		default:
			return "tool.result.artifact";
	}
}

type RecordedToolInvocationRow = {
	operation_kind: string;
	operation_status: string;
	outcome: string | null;
	tool_invocation_id: string | null;
	tool_id: string | null;
	source_model_call_id: string | null;
	source_tool_call_item_id: string | null;
	direct_turn_id: string | null;
	direct_node_run_id: string | null;
	direct_input_json: string | null;
	result_json: string | null;
	error_json: string | null;
	result_item_id: string | null;
	result_item_json: string | null;
	source_item_json: string | null;
	turn_id: string | null;
	conversation_id: string | null;
	actor_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
	graph_node_id: string | null;
};

function readRecordedToolInvocation(
	db: StorageReader,
	toolInvocationId: string,
	requestedOperationId: string | undefined,
	identity: ToolInvocationRequestIdentity,
): ToolInvocationIds | undefined {
	const row = db.sqlite
		.prepare(`
			SELECT operation.operation_kind, operation.operation_status,
			       operation.outcome, tool.tool_invocation_id, tool.tool_id,
			       tool.source_model_call_id, tool.source_tool_call_item_id,
			       tool.direct_turn_id, tool.direct_node_run_id,
			       tool.direct_input_json, tool.result_json, tool.error_json,
			       tool.result_item_id,
			       result_item.json_body AS result_item_json,
			       source_item.json_body AS source_item_json,
			       COALESCE(model.turn_id, tool.direct_turn_id) AS turn_id,
			       turn_row.conversation_id,
			       COALESCE(
			         turn_row.actor_id,
			         CASE WHEN tool.direct_node_run_id IS NOT NULL
			              THEN 'flow_runtime' END
			       ) AS actor_id,
			       COALESCE(turn_row.node_run_id, tool.direct_node_run_id) AS node_run_id,
			       node_run.flow_run_id, node_run.graph_node_id
			FROM operations operation
			LEFT JOIN tool_invocations tool
			  ON tool.tool_invocation_id=operation.operation_id
			LEFT JOIN model_calls model
			  ON model.model_call_id=tool.source_model_call_id
			LEFT JOIN conversation_items source_item
			  ON source_item.item_id=tool.source_tool_call_item_id
			LEFT JOIN conversation_items result_item
			  ON result_item.item_id=tool.result_item_id
			LEFT JOIN turns turn_row
			  ON turn_row.turn_id=COALESCE(model.turn_id, tool.direct_turn_id)
			LEFT JOIN node_runs node_run
			  ON node_run.node_run_id=COALESCE(turn_row.node_run_id, tool.direct_node_run_id)
			WHERE operation.operation_id=?
		`)
		.get(toolInvocationId) as RecordedToolInvocationRow | undefined;
	if (!row) return undefined;
	if (
		row.operation_kind !== "tool" ||
		row.tool_invocation_id !== toolInvocationId ||
		(requestedOperationId !== undefined &&
			requestedOperationId !== toolInvocationId) ||
		(row.operation_status !== "finished" &&
			row.operation_status !== "crashed") ||
		!recordedToolRequestMatches(db, row, identity)
	) {
		throw new Error("Conflicting ToolInvocation retry identity.");
	}
	return {
		tool_invocation_id: toolInvocationId,
		operation_id: toolInvocationId,
		recorded_terminal_result: recordedTerminalToolResult(
			db,
			toolInvocationId,
			row,
		),
	};
}

function recordedToolRequestMatches(
	db: StorageReader,
	row: RecordedToolInvocationRow,
	identity: ToolInvocationRequestIdentity,
): boolean {
	if (row.tool_id !== identity.tool_id) return false;
	if (
		identity.provenance.session_id !== undefined &&
		identity.provenance.session_id !== db.session.session_id
	) {
		return false;
	}
	const sourceBody = row.source_model_call_id
		? jsonObjectFromStored(row.source_item_json)
		: undefined;
	const storedInput = sourceBody
		? sourceBody.arguments_json
		: parseJsonValue(row.direct_input_json);
	if (stableJson(storedInput) !== stableJson(identity.input)) return false;
	if (row.source_model_call_id) {
		if (
			identity.provenance.model_call_id !== row.source_model_call_id ||
			identity.model_tool_call_id !== sourceBody?.model_tool_call_id ||
			sourceBody?.tool_id !== identity.tool_id
		) {
			return false;
		}
	} else {
		if (
			identity.provenance.model_call_id !== undefined ||
			identity.model_tool_call_id !== undefined
		) {
			return false;
		}
		if (row.direct_turn_id) {
			if (
				identity.provenance.turn_id !== row.direct_turn_id ||
				identity.invocation_surface === "tool_node" ||
				identity.invocation_surface === "shell_node"
			) {
				return false;
			}
		} else if (
			identity.provenance.node_run_id !== row.direct_node_run_id ||
			(identity.invocation_surface !== "tool_node" &&
				identity.invocation_surface !== "shell_node")
		) {
			return false;
		}
	}
	for (const [expected, actual] of [
		[identity.provenance.actor_id, row.actor_id],
		[identity.provenance.conversation_id, row.conversation_id],
		[identity.provenance.turn_id, row.turn_id],
		[identity.provenance.node_run_id, row.node_run_id],
		[identity.provenance.flow_run_id, row.flow_run_id],
		[identity.provenance.graph_node_id, row.graph_node_id],
	] as const) {
		if (expected !== undefined && expected !== actual) return false;
	}
	return true;
}

function recordedTerminalToolResult(
	db: StorageReader,
	toolInvocationId: string,
	row: RecordedToolInvocationRow,
): ToolResult {
	if (row.outcome !== "success") {
		const stored = optionalJsonObject(parseJsonValue(row.error_json));
		const code = nonemptyString(stored.code) ?? row.outcome ?? "failure";
		const message =
			nonemptyString(stored.message) ?? "Tool invocation did not succeed.";
		return {
			ok: false,
			summary: message,
			error: {
				code,
				message,
				retryable: stored.retryable === true,
				...(stored.detail_json === undefined
					? {}
					: { detail_json: stored.detail_json }),
			},
		};
	}
	if (row.source_model_call_id && row.result_item_id) {
		return materializeToolResult(
			db,
			readNormalizedToolResultItemSync(db, row.result_item_id),
		);
	}
	const stored = parseJsonValue(row.result_item_json ?? row.result_json);
	const artifactIds = (
		db.sqlite
			.prepare(`
				SELECT artifact_id FROM artifact_links
				WHERE operation_id=? AND role='tool.result.artifact'
				ORDER BY ordinal
			`)
			.all(toolInvocationId) as Array<{ artifact_id: string }>
	).map((artifact) => artifact.artifact_id);
	return {
		ok: true,
		summary: typeof stored === "string" ? stored : "Tool invocation completed.",
		...(stored === undefined || typeof stored === "string"
			? {}
			: { structured: stored }),
		...(artifactIds.length === 0 ? {} : { contentRefs: artifactIds }),
	};
}

function resolveToolSourceInTx(
	tx: StorageReader,
	identity: ToolInvocationRequestIdentity,
):
	| { source: { model_call_id: string; tool_call_item_id: string } }
	| { direct: { turn_id: string; input: JsonValue } }
	| { direct: { node_run_id: string; input: JsonValue } } {
	const modelCallId = identity.provenance.model_call_id;
	const modelToolCallId = identity.model_tool_call_id;
	if (Boolean(modelCallId) !== Boolean(modelToolCallId)) {
		throw new Error(
			"Model-origin ToolInvocation source identity is incomplete.",
		);
	}
	if (modelCallId && modelToolCallId) {
		const rows = tx.sqlite
			.prepare(`
				SELECT item.item_id, item.json_body
				FROM model_calls call
				JOIN operations operation ON operation.operation_id=call.model_call_id
				JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				JOIN conversation_items first_item
				  ON first_item.item_id=call.response_first_item_id
				JOIN conversation_items last_item
				  ON last_item.item_id=call.response_last_item_id
				JOIN conversation_items item
				  ON item.conversation_id=turn_row.conversation_id
				 AND item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
				WHERE call.model_call_id=? AND operation.operation_status='finished'
				  AND operation.outcome='success' AND item.item_kind='tool_call'
				  AND item.producer_turn_id=call.turn_id
				ORDER BY item.item_ordinal
			`)
			.all(modelCallId) as Array<{ item_id: string; json_body: string | null }>;
		const matches = rows.filter((row) => {
			const body = jsonObjectFromStored(row.json_body);
			return (
				body.model_tool_call_id === modelToolCallId &&
				body.tool_id === identity.tool_id &&
				body.arguments_json !== undefined &&
				stableJson(body.arguments_json) === stableJson(identity.input)
			);
		});
		const [match] = matches;
		if (!match || matches.length !== 1) {
			throw new Error(
				`Model-origin ToolInvocation source Item is not exact: ${modelCallId}/${modelToolCallId}`,
			);
		}
		return {
			source: {
				model_call_id: modelCallId,
				tool_call_item_id: match.item_id,
			},
		};
	}
	if (identity.provenance.turn_id) {
		return {
			direct: {
				turn_id: identity.provenance.turn_id,
				input: identity.input,
			},
		};
	}
	if (identity.provenance.node_run_id) {
		return {
			direct: {
				node_run_id: identity.provenance.node_run_id,
				input: identity.input,
			},
		};
	}
	throw new Error("Direct ToolInvocation requires a Turn or NodeRun owner.");
}

function assertToolStartedProvenance(
	event: ToolInvocationPersistenceEvent,
	identity: ToolInvocationRequestIdentity,
): void {
	for (const key of [
		"actor_id",
		"conversation_id",
		"turn_id",
		"flow_run_id",
		"node_run_id",
		"model_call_id",
	] as const) {
		if (event.provenance[key] !== identity.provenance[key]) {
			throw new Error(`ToolInvocation provenance mismatch at ${key}.`);
		}
	}
}

function assertSharedToolIdentity(event: ToolInvocationPersistenceEvent): void {
	if (event.tool_invocation_id !== event.operation_id) {
		throw new Error(
			"ToolInvocation and Operation must use the same normalized identity.",
		);
	}
}

function terminalToolShape(
	event: ToolInvocationPersistenceEvent,
	result: ToolResult,
): {
	outcome:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted";
	operation_status: "finished" | "crashed";
} {
	const outcome =
		event.event_type === "tools.tool_invocation.completed"
			? "success"
			: event.event_type === "tools.tool_invocation.failed"
				? "failure"
				: event.event_type === "tools.tool_invocation.denied"
					? "denied"
					: event.event_type === "tools.tool_invocation.invalid"
						? "invalid"
						: event.event_type === "tools.tool_invocation.cancelled"
							? "cancelled"
							: "interrupted";
	if (result.ok !== (outcome === "success")) {
		throw new Error("ToolInvocation terminal Event/result outcome mismatch.");
	}
	const payload = jsonObject(event.payload);
	if (payload.outcome !== outcome) {
		throw new Error("ToolInvocation terminal Event/payload outcome mismatch.");
	}
	const rawStatus = payload.operation_status;
	if (rawStatus !== "finished" && rawStatus !== "crashed") {
		throw new Error("ToolInvocation terminal operation status is required.");
	}
	if (
		rawStatus === "crashed" &&
		outcome !== "failure" &&
		outcome !== "interrupted"
	) {
		throw new Error("ToolInvocation terminal status/outcome matrix mismatch.");
	}
	return { outcome, operation_status: rawStatus };
}

function linkTerminalArtifactsInTx(
	tx: StorageTransaction,
	event: ToolInvocationPersistenceEvent,
): void {
	for (const link of event.artifact_links ?? []) {
		// An Artifact the tool already wrote during execution keeps the slot it was linked at.
		const linked = tx.sqlite
			.prepare(
				"SELECT 1 FROM artifact_links WHERE operation_id=? AND role=? AND artifact_id=? LIMIT 1",
			)
			.get(event.operation_id, link.role, link.artifact_id);
		if (linked) continue;
		linkNormalizedArtifactInTx(tx, link.artifact_id, {
			operation_id: event.operation_id,
			role: link.role,
			ordinal: nextOperationArtifactOrdinalInTx(tx, event.operation_id, link.role),
		});
	}
}

/** The first free slot of one Operation role: 0 for its first Artifact, then in write order. */
function nextOperationArtifactOrdinalInTx(
	tx: StorageReader,
	operationId: string,
	role: string,
): number {
	const row = tx.sqlite
		.prepare(
			"SELECT COALESCE(MAX(ordinal) + 1, 0) AS ordinal FROM artifact_links WHERE operation_id=? AND role=?",
		)
		.get(operationId, role) as { ordinal: number };
	return row.ordinal;
}

function jsonObjectFromStored(value: string | null): JsonObject {
	const parsed = parseJsonValue(value);
	return jsonObject(parsed);
}

function jsonObject(value: JsonValue | null | undefined): JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("ToolInvocation JSON body must be an object.");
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

function isRetryableSqliteWriteError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as Error & { code?: unknown }).code;
	return (
		code === "SQLITE_BUSY" ||
		code === "SQLITE_BUSY_SNAPSHOT" ||
		code === "SQLITE_LOCKED"
	);
}
