import { isRegisteredEventPayload } from "../eventWriter";
import { foldInputRequestLifecycle } from "../repositoryReaders/lifecycleAtEvent";
import {
	inputRequestQuestion,
	type JsonValue,
} from "../../core";
import {
	asOperationDetailFactError,
	operationDetailFactError,
} from "./operationDetailFactErrors";
import {
	readNormalizedInputAnswerJson,
	readNormalizedToolResultItemSync,
} from "./toolResultItemReader";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";
import { parseJsonValue, stableJson } from "../utils";
import {
	type InputRequestDetailFact,
	type OperationDetailFacts,
	type ToolInvocationDetailFact,
	type InputRequestLifecycle,
	type VisibleInputAnswerCommand,
	asRecord,
	requiredJsonValue,
} from "./operationDetailFactReader";

export function inputSubtypeVisible(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
	viewBoundary: OperationDetailFacts["view_boundary"],
): boolean {
	if (tool.tool_id !== "tool:user.input_request") return false;
	if (viewBoundary.kind === "current_latest") return true;
	return Boolean(
		tx.sqlite
			.prepare(`
				SELECT 1 FROM events
				WHERE event_type='input_request.created'
				  AND subject_kind='input_request' AND subject_id=?
				  AND event_seq<=?
				LIMIT 1
			`)
			.get(tool.tool_invocation_id, viewBoundary.event_seq),
	);
}

export function inputRequestFromRow(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
	viewBoundary: OperationDetailFacts["view_boundary"],
): InputRequestDetailFact | null {
	const row = tx.sqlite
		.prepare("SELECT status FROM input_requests WHERE input_request_id=?")
		.get(tool.tool_invocation_id) as { status: string } | undefined;
	if (!row) {
		// Refusal before creation is valid; losing an already-visible question
		// is corruption, regardless of how its Operation later ended.
		const created = tx.sqlite
			.prepare(`
			SELECT 1 FROM events
			WHERE event_type='input_request.created'
			  AND subject_kind='input_request' AND subject_id=@input_request_id
			  AND (@event_seq IS NULL OR event_seq<=@event_seq)
			LIMIT 1
			`)
			.get({
				input_request_id: tool.tool_invocation_id,
				event_seq:
					viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : null,
			});
		if (created) {
			return operationDetailFactError(
				"operation_subtype_invalid",
				`InputRequest ${tool.tool_invocation_id} was created but its row is missing.`,
			);
		}
		return null;
	}
	if (
		tool.source_kind !== "model" &&
		(tool.source_kind !== "direct_node" ||
			tool.invocation_surface !== "framework")
	) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${tool.tool_invocation_id} has an invalid source owner.`,
		);
	}
	const input = asRecord(tool.input_json);
	// A model asks a questionnaire (shown as Markdown); an InputNode asks its plain prompt.
	const asked = input ? inputRequestQuestion(input) : {};
	const question = asked.prompt;
	const answerLabel = input?.answer_label;
	if (
		!input ||
		typeof question !== "string" ||
		question.length === 0 ||
		(answerLabel !== undefined &&
			(typeof answerLabel !== "string" || answerLabel.length === 0))
	) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${tool.tool_invocation_id} has invalid normalized arguments.`,
		);
	}
	const lifecycle = readInputRequestLifecycleSync(
		tx,
		tool.tool_invocation_id,
		viewBoundary,
	);
	if (!lifecycle) return null;
	if (
		viewBoundary.kind === "current_latest" &&
		row.status !== lifecycle.status
	) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${tool.tool_invocation_id} lifecycle row mismatches its Events.`,
		);
	}
	const command = readVisibleInputAnswerCommandSync(
		tx,
		tool.tool_invocation_id,
		viewBoundary,
	);
	if (
		viewBoundary.kind === "current_latest" &&
		(lifecycle.status === "answered") !== (command !== undefined)
	) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${tool.tool_invocation_id} has an invalid answer Command cardinality.`,
		);
	}
	let answer: JsonValue | undefined;
	if (command) {
		answer = requiredJsonValue(
			command.answer_json,
			"operation_input_request_invalid",
			`InputRequest ${tool.tool_invocation_id} answer Command body is invalid`,
		);
		const resultBody = inputAnswerResultBodySync(tx, tool);
		if (
			resultBody !== command.answer_json ||
			stableJson(answer) !== resultBody
		) {
			return operationDetailFactError(
				"operation_input_request_invalid",
				`InputRequest ${tool.tool_invocation_id} answer owners disagree.`,
			);
		}
	}
	return {
		input_request_id: tool.tool_invocation_id,
		flow_run_id: tool.flow_run_id,
		node_run_id: tool.node_run_id,
		graph_node_id: tool.graph_node_id,
		conversation_id: tool.conversation_id,
		turn_id: tool.turn_id,
		source_kind:
			tool.source_kind === "model" ? "model_tool_call" : "input_node",
		status: lifecycle.status,
		arguments_json: tool.input_json as JsonValue,
		question,
		answer_label: typeof answerLabel === "string" ? answerLabel : undefined,
		...(command
			? {
					answer: answer as JsonValue,
					answer_command_id: command.command_id,
					answer_result_kind:
						tool.source_kind === "model"
							? ("conversation_item" as const)
							: ("direct_result" as const),
					answer_result_item_id:
						tool.source_kind === "model" ? tool.result_item_id : undefined,
				}
			: {}),
		tool_invocation_id: tool.tool_invocation_id,
		model_call_id: tool.source_model_call_id,
		created_at: lifecycle.created_at,
		answered_at: lifecycle.answered_at,
		cancelled_at: lifecycle.cancelled_at,
	};
}

function readInputRequestLifecycleSync(
	tx: StorageReader,
	inputRequestId: string,
	viewBoundary: OperationDetailFacts["view_boundary"],
): InputRequestLifecycle | null {
	const rows = tx.sqlite
		.prepare(`
			SELECT event_type, occurred_at, payload_json
			FROM events
			WHERE subject_kind='input_request' AND subject_id=@input_request_id
			  AND (@event_seq IS NULL OR event_seq<=@event_seq)
			ORDER BY event_seq
		`)
		.all({
			input_request_id: inputRequestId,
			event_seq:
				viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : null,
		}) as Array<{
		event_type: string;
		occurred_at: string;
		payload_json: string;
	}>;
	const created = rows.filter(
		(row) => row.event_type === "input_request.created",
	);
	if (created.length === 0) return null;
	if (created.length !== 1 || rows[0] !== created[0]) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${inputRequestId} has invalid creation cardinality.`,
		);
	}
	let terminal = false;
	for (const event of rows) {
		const payload = parseJsonValue(event.payload_json);
		if (
			![
				"input_request.created",
				"input_request.answered",
				"input_request.cancelled",
			].includes(event.event_type) ||
			!isRegisteredEventPayload(event.event_type, payload)
		) {
			return operationDetailFactError(
				"operation_input_request_invalid",
				`InputRequest ${inputRequestId} has an invalid lifecycle Event.`,
			);
		}
		if (event.event_type !== "input_request.created") {
			if (terminal) {
				return operationDetailFactError(
					"operation_input_request_invalid",
					`InputRequest ${inputRequestId} has multiple terminal Events.`,
				);
			}
			terminal = true;
		}
	}
	return foldInputRequestLifecycle(rows);
}

export function inputAnswerCommandEventVisibleSync(
	tx: StorageReader,
	inputRequestId: string,
	viewBoundary: OperationDetailFacts["view_boundary"],
): boolean {
	return Boolean(
		tx.sqlite
			.prepare(`
				SELECT 1
				FROM commands command
				JOIN events event
				  ON event.subject_kind='command'
				 AND event.subject_id=command.command_id
				 AND event.event_type='command.applied'
				WHERE command.target_input_request_id=@input_request_id
				  AND (@event_seq IS NULL OR event.event_seq<=@event_seq)
				LIMIT 1
			`)
			.get({
				input_request_id: inputRequestId,
				event_seq:
					viewBoundary.kind === "event_snapshot"
						? viewBoundary.event_seq
						: null,
			}),
	);
}

function readVisibleInputAnswerCommandSync(
	tx: StorageReader,
	inputRequestId: string,
	viewBoundary: OperationDetailFacts["view_boundary"],
): VisibleInputAnswerCommand | undefined {
	const rows = tx.sqlite
		.prepare(`
			SELECT command.command_id, command.answer_json, command.command_type,
			       command.queue_scope, command.queue_seq, command.status,
			       command.input_item_id, command.target_graph_id,
			       command.target_graph_snapshot_id, command.target_conversation_id,
			       command.target_turn_id, command.target_flow_run_id,
			       command.applied_turn_id,
			       command.applied_flow_run_id, command.failure_code,
			       command.failure_json, command.created_at, command.updated_at,
			       command.terminal_at, event.occurred_at AS event_at,
			       event.payload_json AS event_payload_json
			FROM commands command
			JOIN events event
			  ON event.subject_kind='command'
				 AND event.subject_id=command.command_id
				 AND event.event_type='command.applied'
			WHERE command.target_input_request_id=@input_request_id
			  AND (@event_seq IS NULL OR event.event_seq<=@event_seq)
			ORDER BY command.command_id, event.event_seq
			LIMIT 3
		`)
		.all({
			input_request_id: inputRequestId,
			event_seq:
				viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : null,
		}) as Array<Record<string, string | number | null>>;
	if (rows.length > 1) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${inputRequestId} has multiple visible answer Commands.`,
		);
	}
	const row = rows[0];
	if (!row) return undefined;
	const payload = parseJsonValue(row.event_payload_json as string);
	if (
		row.command_type !== "input.answer" ||
		row.queue_scope !== `input:${inputRequestId}` ||
		!Number.isSafeInteger(row.queue_seq) ||
		(row.queue_seq as number) < 1 ||
		row.status !== "applied" ||
		typeof row.answer_json !== "string" ||
		row.input_item_id !== null ||
		row.target_graph_id !== null ||
		row.target_graph_snapshot_id !== null ||
		row.target_conversation_id !== null ||
		row.target_turn_id !== null ||
		row.target_flow_run_id !== null ||
		row.applied_turn_id !== null ||
		row.applied_flow_run_id !== null ||
		row.failure_code !== null ||
		row.failure_json !== null ||
		row.created_at !== row.event_at ||
		row.updated_at !== row.event_at ||
		row.terminal_at !== row.event_at ||
		!payload ||
		typeof payload !== "object" ||
		Array.isArray(payload) ||
		Object.keys(payload).length !== 1 ||
		payload.command_type !== "input.answer"
	) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`InputRequest ${inputRequestId} answer Command is invalid.`,
		);
	}
	return {
		command_id: row.command_id as string,
		answer_json: row.answer_json as string,
	};
}

function inputAnswerResultBodySync(
	tx: StorageReader,
	tool: ToolInvocationDetailFact,
): string {
	if (tool.source_kind === "model") {
		if (!tool.result_item_id) {
			return operationDetailFactError(
				"operation_input_request_invalid",
				`Answered InputRequest ${tool.tool_invocation_id} has no result Item.`,
			);
		}
		try {
			return readNormalizedInputAnswerJson(
				tx,
				readNormalizedToolResultItemSync(tx, tool.result_item_id),
			);
		} catch (error) {
			throw asOperationDetailFactError(
				error,
				"operation_input_request_invalid",
				`Answered InputRequest ${tool.tool_invocation_id} result Item is invalid`,
			);
		}
	}
	if (tool.result_item_id !== undefined) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`Direct InputRequest ${tool.tool_invocation_id} cannot own a result Item.`,
		);
	}
	const row = tx.sqlite
		.prepare(
			"SELECT result_json FROM tool_invocations WHERE tool_invocation_id=?",
		)
		.get(tool.tool_invocation_id) as { result_json: string | null } | undefined;
	if (!row || row.result_json === null) {
		return operationDetailFactError(
			"operation_input_request_invalid",
			`Answered InputRequest ${tool.tool_invocation_id} has no direct result.`,
		);
	}
	return row.result_json;
}
