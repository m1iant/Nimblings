import { foldCommandLifecycle } from "../repositoryReaders/lifecycleAtEvent";
import { TURN_INTERRUPT_COMMAND_TYPES,type TurnInterruptSummary } from "../../core";
import { readTurnInterruptSummarySync,readTurnInterruptForInputSync } from "../conversations/turnInterruptState";
import { TURN_STEER_COMMAND_TYPES } from "../../core";
import { readSteerSummaryForCommandSync, type TurnSteerSummary } from "../conversations/turnSteerState";
import { QUEUE_MANAGEMENT_COMMAND_TYPES, type QueueManagementEffect } from "../../core";
import { readCommandQueueStateSync, readQueueManagementEffectSync } from "./commandQueueState";
import {
	assertFactViewBoundary,
	type FactViewBoundary,
	throughEventSeqOf,
} from "../../core";
import type { CommandType } from "./commandTypes";
import {
	readConversationTurnAtEventSync,
} from "../repositoryReaders/conversationHistoryAtEvent";
import {
	readConversationTurnSync,
} from "../repositoryReaders/conversations";
import type {
	StorageTransaction,
	StorageReader,
} from "../types";

const COMMAND_TYPES = [
	...TURN_INTERRUPT_COMMAND_TYPES,
	...TURN_STEER_COMMAND_TYPES,
	...QUEUE_MANAGEMENT_COMMAND_TYPES,
	"session.pause",
	"session.continue",
	"captain.send_message",
	"ainode.send_message",
	"graph.run",
	"input.answer",
	"turn.pause",
	"turn.continue",
	"turn.retry_interrupted",
	"turn.abandon_interrupted",
	"flow.pause",
	"flow.continue",
	"flow.stop",
	"flow.restart",
	"reminder.cancel",
	"conversation.interrupt",
] as const satisfies readonly CommandType[];

const QUEUEABLE_COMMAND_TYPES = new Set<CommandType>([
	"turn.steer", "steer.retarget_as_queue",
	"captain.send_message",
	"ainode.send_message",
	"graph.run",
]);

export type AcceptedMessageCommandFactErrorCode =
	| "accepted_message_fact_invalid"
	| "command_fact_invalid";

export class AcceptedMessageCommandFactError extends Error {
	readonly code: AcceptedMessageCommandFactErrorCode;

	constructor(code: AcceptedMessageCommandFactErrorCode, message: string) {
		super(message);
		this.name = "AcceptedMessageCommandFactError";
		this.code = code;
	}
}

export type CommandTargetFact =
	| {kind:"turn_interrupt";conversation_id:string;turn_id?:string;input_item_id?:string}
	| { kind: "turn_steer"; conversation_id: string; turn_id: string; input_item_id?: string }
	| { kind: "queue_management"; queue_scope: string }
	| { kind: "session" }
	| { kind: "reminder"; reminder_id: string; conversation_id: string }
	| {
			kind: "conversation_send";
			conversation_id: string;
			input_item_id: string;
			turn_id?: string;
			captain_pending_choice?: "abandon_and_send" | "resume_with_report";
			flow_run_id?: string;
	  }
	| { kind: "graph"; graph_id: string; graph_snapshot_id?: string }
	| { kind: "input_request"; input_request_id: string }
	| { kind: "turn"; conversation_id: string; turn_id: string }
	| {
			kind: "flow";
			flow_run_id: string;
	  };

export type CommandEffectFact =
	| { kind: "turn"; turn_id: string; node_run_id?: string }
	| { kind: "flow_run"; flow_run_id: string }
	| { kind: "node_run"; node_run_id: string }
	| { kind: "none" };

export type CommandDetailFacts = {
	interrupt?:TurnInterruptSummary;
	view_boundary: FactViewBoundary;
	command_id: string;
	command_type: CommandType;
	queue_scope: string;
	queue_seq: number;
	queue_position?: number;
	status: "queued" | "applied" | "cancelled" | "failed";
	target: CommandTargetFact;
	effect?: CommandEffectFact;
	management?: { event_seq: number; effect: QueueManagementEffect };
	steer?: TurnSteerSummary;
	failure_code?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	creation_event_seq: number;
	last_event_seq: number;
};

export function readCommandDetailFactsSync(
	tx: StorageReader,
	commandId: string,
	viewBoundary: FactViewBoundary = { kind: "current_latest" },
): CommandDetailFacts | null {
	try {
		assertReaderInput(commandId, viewBoundary);
		const row = readCommandRow(tx, commandId);
		if (!row) return null;
		const events = readCommandEvents(tx, commandId, viewBoundary);
		if (events.length === 0) return null;
		const state = commandStateFromEvents(row, events);
		if (viewBoundary.kind === "current_latest") {
			assertCurrentCommandRowMatchesState(row, state);
		}
		const management = (row.command_type.startsWith("queue.") && row.command_type!=="queue.item.run_now")
			? readQueueManagementEffectSync(tx, commandId, throughEventSeqOf(viewBoundary))
			: null;
		if ((row.command_type.startsWith("queue.") && row.command_type!=="queue.item.run_now") && viewBoundary.kind === "current_latest" && !management) throw new Error("queue_management_effect_missing");
		const steer = (row.input_item_id || TURN_STEER_COMMAND_TYPES.includes(row.command_type as (typeof TURN_STEER_COMMAND_TYPES)[number])) ? readSteerSummaryForCommandSync(tx, commandId, throughEventSeqOf(viewBoundary)) : undefined;
		const steerEvent = steer ? tx.sqlite.prepare("SELECT MAX(event_seq) AS event_seq FROM events WHERE subject_kind='command' AND subject_id=? AND event_type IN ('steer.applied','steer.cancelled','steer.retargeted','steer.from_queue') AND event_seq<=?")
			.get(steer.steer_command_id, viewBoundary.kind === "event_snapshot" ? viewBoundary.event_seq : Number.MAX_SAFE_INTEGER) as { event_seq: number | null } : undefined;
		const interrupt=readTurnInterruptSummarySync(tx,commandId,{throughEventSeq:throughEventSeqOf(viewBoundary)}) ?? (row.input_item_id?readTurnInterruptForInputSync(tx,row.input_item_id,{throughEventSeq:throughEventSeqOf(viewBoundary)}):null);
		const interruptEvent=interrupt?tx.sqlite.prepare("SELECT MAX(event_seq) AS event_seq FROM events WHERE subject_kind='command' AND subject_id=? AND event_type LIKE 'interrupt.%' AND event_seq<=?").get(interrupt.interrupt_command_id,viewBoundary.kind==="event_snapshot"?viewBoundary.event_seq:Number.MAX_SAFE_INTEGER) as {event_seq:number|null}:undefined;
		const target = commandTargetFromRow(row);
		const effect =
			state.status === "applied" ? commandEffectFromRow(row) : undefined;
		if (effect) assertEffectTargetExists(tx, row, effect, viewBoundary);
		const queuePosition =
			state.status === "queued" && row.command_type !== "turn.steer"
				? readQueuePosition(tx, row, viewBoundary)
				: undefined;
		return {
			view_boundary: viewBoundary,
			command_id: row.command_id,
			command_type: row.command_type,
			queue_scope: row.queue_scope,
			queue_seq: row.queue_seq,
			...(queuePosition !== undefined
				? { queue_position: queuePosition }
				: {}),
			status: state.status,
			target,
			...(effect ? { effect } : {}),
			...(management ? { management } : {}),
			...(steer ? { steer } : {}),
			...(interrupt?{interrupt}:{}),
			...(state.failure_code ? { failure_code: state.failure_code } : {}),
			created_at: state.created_at,
			updated_at: state.updated_at,
			...(state.terminal_at ? { terminal_at: state.terminal_at } : {}),
			creation_event_seq: events[0]!.event_seq,
			last_event_seq: Math.max(interruptEvent?.event_seq??0, management?.event_seq ?? 0, steerEvent?.event_seq ?? 0, events.at(-1)!.event_seq),
		};
	} catch (error) {
		if (error instanceof AcceptedMessageCommandFactError) throw error;
		throw new AcceptedMessageCommandFactError(
			"command_fact_invalid",
			`Command ${commandId} facts are contradictory: ${internalErrorMessage(error)}`,
		);
	}
}

export function assertReaderInput(id: string, boundary: FactViewBoundary): void {
	if (!id || id.length > 256) {
		throw new AcceptedMessageCommandFactError(
			"command_fact_invalid",
			"Fact identity is invalid.",
		);
	}
	assertFactViewBoundary(boundary);
}

export function boundaryEventSeq(
	tx: StorageReader,
	boundary: FactViewBoundary,
): number {
	if (boundary.kind === "event_snapshot") return boundary.event_seq;
	return (
		tx.sqlite.prepare("SELECT COALESCE(MAX(event_seq), 0) AS seq FROM events")
			.get() as { seq: number }
	).seq;
}

function readCommandRow(
	tx: StorageReader,
	commandId: string,
): CommandDetailSqlRow | null {
	const row = tx.sqlite
		.prepare(`
			SELECT command_id, command_type, queue_scope, queue_seq,
			       input_item_id, answer_json, target_graph_id,
			       target_graph_snapshot_id, target_conversation_id,
			       target_turn_id, captain_pending_choice, expected_retryable_event_seq, target_flow_run_id,
			       target_reminder_id, target_input_request_id,
			       status, applied_turn_id,
			       applied_flow_run_id, failure_code, failure_json,
			       created_at, updated_at, terminal_at
			FROM commands WHERE command_id=?
		`)
		.get(commandId) as CommandDetailSqlRow | undefined;
	if (!row) return null;
	assertCommandRowBase(row);
	return row;
}

function assertCommandRowBase(row: CommandDetailSqlRow): void {
	if (
		!row.command_id ||
		!COMMAND_TYPES.includes(row.command_type as CommandType) ||
		!row.queue_scope ||
		!Number.isSafeInteger(row.queue_seq) ||
		row.queue_seq < 1 ||
		!row.created_at ||
		!row.updated_at ||
		!(["queued", "applied", "cancelled", "failed"] as const).includes(
			row.status,
		)
	) {
		throw new Error("command_row_base_invalid");
	}
}

function readCommandEvents(
	tx: StorageReader,
	commandId: string,
	boundary: FactViewBoundary,
): CommandEventRow[] {
	const rows = tx.sqlite
		.prepare(`
			SELECT event_seq, event_type, occurred_at, payload_json
			FROM events
			WHERE subject_kind='command' AND subject_id=?
			  AND event_type IN ('command.accepted','command.applied','command.cancelled','command.failed')
			  AND (? IS NULL OR event_seq<=?)
			ORDER BY event_seq LIMIT 3
		`)
		.all(
			commandId,
			boundary.kind === "event_snapshot" ? boundary.event_seq : null,
			boundary.kind === "event_snapshot" ? boundary.event_seq : null,
		) as CommandEventRow[];
	if (rows.length > 2) throw new Error("command_event_cardinality_invalid");
	return rows;
}

function commandStateFromEvents(
	row: CommandDetailSqlRow,
	events: CommandEventRow[],
): DerivedCommandState {
	const first = events[0]!;
	const firstPayload = exactJsonObject(first.payload_json);
	if (first.event_type === "command.accepted") {
		assertExactKeys(firstPayload, ["command_type"]);
		assertEventCommandType(row, firstPayload.command_type);
		if (!QUEUEABLE_COMMAND_TYPES.has(row.command_type)) {
			throw new Error("nonqueueable_command_accepted");
		}
		const terminal = events[1];
		if (terminal) assertTerminalCommandEvent(row, terminal);
		return foldCommandLifecycle(events);
	}
	if (first.event_type !== "command.applied") {
		throw new Error("command_creation_event_invalid");
	}
	assertAppliedCommandPayload(row, firstPayload);
	if (events.length !== 1 || isQueuedAdmissionRow(row)) {
		throw new Error("command_immediate_history_invalid");
	}
	return foldCommandLifecycle(events);
}

function assertTerminalCommandEvent(
	row: CommandDetailSqlRow,
	event: CommandEventRow,
): void {
	const payload = exactJsonObject(event.payload_json);
	if (event.event_type === "command.applied") {
		assertAppliedCommandPayload(row,payload);
		return;
	}
	if (event.event_type === "command.cancelled") {
		assertExactKeys(payload, []);
		return;
	}
	if (event.event_type === "command.failed") {
		assertExactKeys(payload, ["command_type", "failure_code"]);
		assertEventCommandType(row, payload.command_type);
		if (typeof payload.failure_code !== "string" || !payload.failure_code) {
			throw new Error("command_failure_code_invalid");
		}
		return;
	}
	throw new Error("command_terminal_event_invalid");
}

/** Match the existing application event schema, including its frozen reopen reminder membership. */
function assertAppliedCommandPayload(row: CommandDetailSqlRow, payload: Record<string,unknown>): void {
	assertExactKeys(payload, Object.hasOwn(payload,"reopen_fired_reminder_ids") ? ["command_type","reopen_fired_reminder_ids"] : ["command_type"]);
	if (Object.hasOwn(payload,"reopen_fired_reminder_ids") && (!Array.isArray(payload.reopen_fired_reminder_ids) || payload.reopen_fired_reminder_ids.some(id => typeof id !== "string" || !id.length)))
		throw new Error("command_reopen_reminder_snapshot_invalid");
	assertEventCommandType(row,payload.command_type);
}

function assertCurrentCommandRowMatchesState(
	row: CommandDetailSqlRow,
	state: DerivedCommandState,
): void {
	if (
		row.status !== state.status ||
		row.created_at !== state.created_at ||
		row.updated_at !== state.updated_at ||
		row.terminal_at !== (state.terminal_at ?? null) ||
		row.failure_code !== (state.failure_code ?? null) ||
		(row.status === "failed") !== (row.failure_json !== null)
	) {
		throw new Error("command_current_state_mismatch");
	}
	if (row.status !== "applied") {
		if (
			row.applied_turn_id !== null ||
			row.applied_flow_run_id !== null
		) {
			throw new Error("command_nonapplied_effect_invalid");
		}
	}
}

/** Checks that a Command row carries exactly the target its type needs: the first matching reader decides, otherwise it is a Flow target. */
function commandTargetFromRow(row: CommandDetailSqlRow): CommandTargetFact {
	const type = row.command_type;
	const reader = COMMAND_TARGET_READERS.find((entry) => entry.matches(type));
	return reader ? reader.read(row, type) : flowRunTarget(row, type);
}

const COMMAND_TARGET_READERS: ReadonlyArray<{
	matches: (type: CommandType) => boolean;
	read: (row: CommandDetailSqlRow, type: CommandType) => CommandTargetFact;
}> = [
	{ matches: (type) => type==="turn.interrupt_and_run"||type==="queue.item.run_now", read: turnInterruptTarget },
	{ matches: (type) => type === "turn.steer" || type === "steer.cancel" || type === "steer.retarget_as_queue", read: turnSteerTarget },
	{ matches: (type) => type.startsWith("queue."), read: queueManagementTarget },
	{ matches: (type) => type === "session.pause" || type === "session.continue", read: sessionTarget },
	{ matches: (type) => type === "captain.send_message" || type === "ainode.send_message", read: conversationSendTarget },
	{ matches: (type) => type === "reminder.cancel", read: reminderTarget },
	{ matches: (type) => type === "graph.run", read: graphTarget },
	{ matches: (type) => type === "input.answer", read: inputRequestTarget },
	{ matches: (type) => type.startsWith("turn.") || type === "conversation.interrupt", read: turnTarget },
];

function turnInterruptTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
  if(!row.target_conversation_id || row.queue_scope!==`conversation:${row.target_conversation_id}` || (type==="turn.interrupt_and_run"&&(!row.target_turn_id||!row.input_item_id)))throw new Error("command_interrupt_target_invalid");
  return {kind:"turn_interrupt",conversation_id:row.target_conversation_id,...(row.target_turn_id?{turn_id:row.target_turn_id}:{}),...(row.input_item_id?{input_item_id:row.input_item_id}:{})};
}

function turnSteerTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		if (!row.target_conversation_id || !row.target_turn_id || row.answer_json !== null || COMMAND_TARGET_COLUMNS.some((column) => !["target_conversation_id","target_turn_id"].includes(column) && row[column] !== null) || (type === "steer.cancel" ? row.input_item_id !== null : !row.input_item_id) || row.queue_scope !== (type === "steer.retarget_as_queue" ? `conversation:${row.target_conversation_id}` : `turn-steer:${row.target_turn_id}`)) throw new Error("command_steer_target_invalid");
		return { kind: "turn_steer", conversation_id: row.target_conversation_id, turn_id: row.target_turn_id, ...(row.input_item_id ? {input_item_id:row.input_item_id} : {}) };
}

function queueManagementTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		if (row.input_item_id !== null || row.answer_json !== null || COMMAND_TARGET_COLUMNS.some((column) => column !== "target_conversation_id" && row[column] !== null) ||
			!(row.queue_scope === "session:flow" ? row.target_conversation_id === null : row.target_conversation_id !== null && row.queue_scope === `conversation:${row.target_conversation_id}`)) throw new Error("command_queue_management_target_invalid");
		return { kind: "queue_management", queue_scope: row.queue_scope };
}

function sessionTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		if (row.queue_scope !== "session:execution-control" || row.input_item_id !== null || row.answer_json !== null ||
			COMMAND_TARGET_COLUMNS.some((column) => row[column] !== null)) throw new Error("command_session_target_invalid");
		return { kind: "session" };
}

function reminderTarget(row: CommandDetailSqlRow): CommandTargetFact {
	assertOnlyTarget(row, "target_reminder_id", ["target_conversation_id"]);
	if (!row.target_conversation_id || row.queue_scope !== `reminder:${row.target_reminder_id}`) throw new Error("command_reminder_target_invalid");
	return {kind:"reminder",reminder_id:row.target_reminder_id!,conversation_id:row.target_conversation_id};
}

function conversationSendTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		const pendingCaptain = type === "captain.send_message" && row.captain_pending_choice !== null;
		if (pendingCaptain && (!row.target_turn_id || !row.expected_retryable_event_seq || !["abandon_and_send","resume_with_report"].includes(row.captain_pending_choice!)))
			throw new Error("command_captain_pending_target_invalid");
		if (
			!row.input_item_id ||
			!row.target_conversation_id ||
			row.answer_json !== null ||
			row.target_graph_id !== null ||
			row.target_graph_snapshot_id !== null ||
			(!pendingCaptain && row.target_turn_id !== null) ||
			row.target_input_request_id !== null ||
			row.target_flow_run_id !== null
		) {
			throw new Error("command_send_target_invalid");
		}
		const expectedScope = `conversation:${row.target_conversation_id}`;
		if (row.queue_scope !== expectedScope) {
			throw new Error("command_send_queue_scope_invalid");
		}
		return {
			kind: "conversation_send",
			conversation_id: row.target_conversation_id,
			input_item_id: row.input_item_id,
			...(pendingCaptain ? {turn_id:row.target_turn_id!,captain_pending_choice:row.captain_pending_choice!} : {}),
			...(row.target_flow_run_id
				? { flow_run_id: row.target_flow_run_id }
				: {}),
		};
}

function graphTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		assertOnlyTarget(row, "target_graph_id", ["target_graph_snapshot_id"]);
		if (row.queue_scope !== "session:flow") {
			throw new Error("command_graph_queue_scope_invalid");
		}
		return {
			kind: "graph",
			graph_id: row.target_graph_id!,
			...(row.target_graph_snapshot_id
				? { graph_snapshot_id: row.target_graph_snapshot_id }
				: {}),
		};
}

function inputRequestTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		assertOnlyTarget(row, "target_input_request_id", [], true);
		if (row.queue_scope !== `input:${row.target_input_request_id}`) {
			throw new Error("command_input_queue_scope_invalid");
		}
		return { kind: "input_request", input_request_id: row.target_input_request_id! };
}

function turnTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
		assertOnlyTarget(row, "target_conversation_id", ["target_turn_id"]);
		if (!row.target_turn_id) throw new Error("command_turn_target_invalid");
		if (row.queue_scope !== `turn-control:${row.target_turn_id}`) {
			throw new Error("command_turn_queue_scope_invalid");
		}
		return {
			kind: "turn",
			conversation_id: row.target_conversation_id!,
			turn_id: row.target_turn_id,
		};
}

function flowRunTarget(row: CommandDetailSqlRow, type: CommandType): CommandTargetFact {
	assertOnlyTarget(row, "target_flow_run_id", []);
	if (row.queue_scope !== "session:flow") {
		throw new Error("command_flow_queue_scope_invalid");
	}
	return {
		kind: "flow",
		flow_run_id: row.target_flow_run_id!,
	};
}

function assertOnlyTarget(
	row: CommandDetailSqlRow,
	required: CommandTargetColumn,
	allowedOptional: CommandTargetColumn[],
	allowAnswer = false,
): void {
	const allowed = new Set<CommandTargetColumn>([required, ...allowedOptional]);
	for (const column of COMMAND_TARGET_COLUMNS) {
		if (column === required) {
			if (row[column] === null) throw new Error("command_required_target_missing");
		} else if (!allowed.has(column) && row[column] !== null) {
			throw new Error("command_extra_target_invalid");
		}
	}
	if (row.input_item_id !== null || (!allowAnswer && row.answer_json !== null)) {
		throw new Error("command_body_target_invalid");
	}
	if (allowAnswer && row.answer_json === null) {
		throw new Error("command_answer_missing");
	}
}

function commandEffectFromRow(row: CommandDetailSqlRow): CommandEffectFact {
	switch (row.command_type) {
		case "captain.send_message":
		case "ainode.send_message":
		case "steer.retarget_as_queue":
		case "turn.interrupt_and_run":
			if (!row.applied_turn_id || row.applied_flow_run_id) {
				throw new Error("command_send_effect_invalid");
			}
			return {
				kind: "turn",
				turn_id: row.applied_turn_id,
			};
		case "graph.run":
		case "flow.restart":
			if (!row.applied_flow_run_id || row.applied_turn_id) {
				throw new Error("command_flow_effect_invalid");
			}
			return { kind: "flow_run", flow_run_id: row.applied_flow_run_id };
		case "turn.retry_interrupted":
			if (!row.applied_turn_id || row.applied_flow_run_id) {
				throw new Error("command_retry_effect_invalid");
			}
			return { kind: "turn", turn_id: row.applied_turn_id };
		default:
			if (row.applied_turn_id || row.applied_flow_run_id) {
				throw new Error("command_control_effect_invalid");
			}
			return { kind: "none" };
	}
}

function assertEffectTargetExists(
	tx: StorageReader,
	row: CommandDetailSqlRow,
	effect: CommandEffectFact,
	boundary: FactViewBoundary,
): void {
	if (effect.kind === "none") return;
	if (effect.kind === "turn") {
		const turn =
			boundary.kind === "event_snapshot"
				? readConversationTurnAtEventSync(tx, effect.turn_id, boundary.event_seq)
				: readConversationTurnSync(tx, effect.turn_id);
		if (!turn) throw new Error("command_effect_turn_missing");
		if (
			row.command_type === "captain.send_message" ||
			row.command_type === "ainode.send_message"
		) {
			const resumedReport = row.command_type === "captain.send_message" && row.captain_pending_choice === "resume_with_report";
			const original = resumedReport ? (boundary.kind === "event_snapshot"
				? readConversationTurnAtEventSync(tx,row.target_turn_id!,boundary.event_seq)
				: readConversationTurnSync(tx,row.target_turn_id!)) : undefined;
			if (
				turn.conversation_id !== row.target_conversation_id ||
				(resumedReport ? !original || original.conversation_id !== turn.conversation_id || turn.retry_of_turn_id !== original.turn_id || turn.input_item_id !== original.input_item_id
					: turn.input_item_id !== row.input_item_id)
			) {
				throw new Error("command_effect_turn_mismatch");
			}
		}
		return;
	}
	const table = effect.kind === "flow_run" ? "flow_runs" : "node_runs";
	const column = effect.kind === "flow_run" ? "flow_run_id" : "node_run_id";
	const exists = tx.sqlite
		.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`)
		.get(effect.kind === "flow_run" ? effect.flow_run_id : effect.node_run_id);
	if (!exists) throw new Error("command_effect_target_missing");
	if (boundary.kind === "event_snapshot") {
		const subject = effect.kind === "flow_run" ? "flow_run" : "node_run";
		const createdType =
			effect.kind === "flow_run" ? "flow_run.created" : "node_run.created";
		const visible = tx.sqlite
			.prepare(`
				SELECT 1 FROM events WHERE subject_kind=? AND subject_id=?
				  AND event_type=? AND event_seq<=? LIMIT 1
			`)
			.get(
				subject,
				effect.kind === "flow_run" ? effect.flow_run_id : effect.node_run_id,
				createdType,
				boundary.event_seq,
			);
		if (!visible) throw new Error("command_effect_target_not_visible");
	}
}

function readQueuePosition(
	tx: StorageReader,
	row: CommandDetailSqlRow,
	boundary: FactViewBoundary,
): number {
	const state = readCommandQueueStateSync(tx, row.queue_scope, boundary.kind === "event_snapshot" ? { throughEventSeq: boundary.event_seq } : {});
	const position = state.ordered_command_ids.indexOf(row.command_id) + 1;
	if (position < 1) throw new Error("command_queue_position_invalid");
	return position;
}

function isQueuedAdmissionRow(row: CommandDetailSqlRow): boolean {
	return (
		row.command_type === "captain.send_message" ||
		row.command_type === "steer.retarget_as_queue" ||
		row.command_type === "turn.steer" ||
		row.command_type === "graph.run" ||
		row.command_type === "ainode.send_message"
	);
}

function assertEventCommandType(
	row: CommandDetailSqlRow,
	value: unknown,
): void {
	if (value !== row.command_type) throw new Error("command_event_type_mismatch");
}

function exactJsonObject(json: string): Record<string, unknown> {
	const value = JSON.parse(json) as unknown;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("command_event_payload_invalid");
	}
	return value as Record<string, unknown>;
}

function assertExactKeys(
	value: Record<string, unknown>,
	keys: readonly string[],
): void {
	const actual = Object.keys(value).sort();
	const expected = [...keys].sort();
	if (
		actual.length !== expected.length ||
		actual.some((key, index) => key !== expected[index])
	) {
		throw new Error("command_event_payload_keys_invalid");
	}
}

const COMMAND_TARGET_COLUMNS = [
	"target_graph_id",
	"target_graph_snapshot_id",
	"target_conversation_id",
	"target_turn_id",
	"target_flow_run_id",
	"target_reminder_id",
	"target_input_request_id",
] as const;
type CommandTargetColumn = (typeof COMMAND_TARGET_COLUMNS)[number];

type CommandDetailSqlRow = {
	command_id: string;
	command_type: CommandType;
	queue_scope: string;
	queue_seq: number;
	input_item_id: string | null;
	answer_json: string | null;
	target_graph_id: string | null;
	target_graph_snapshot_id: string | null;
	target_conversation_id: string | null;
	target_turn_id: string | null;
	captain_pending_choice: "abandon_and_send" | "resume_with_report" | null;
	expected_retryable_event_seq: number | null;
	target_flow_run_id: string | null;
	target_reminder_id: string | null;
	target_input_request_id: string | null;
	status: "queued" | "applied" | "cancelled" | "failed";
	applied_turn_id: string | null;
	applied_flow_run_id: string | null;
	failure_code: string | null;
	failure_json: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
};

type CommandEventRow = {
	event_seq: number;
	event_type: string;
	occurred_at: string;
	payload_json: string;
};

type DerivedCommandState = {
	status: "queued" | "applied" | "cancelled" | "failed";
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	failure_code?: string;
};

export function internalErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "unknown fact error";
}
