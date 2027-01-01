import { ConversationInputError, parseStoredConversationInput } from "../../core";
import { readReminderCommandFlowRunBlockSync, REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE } from "../notices/reminderFlowPolicy";
import {
	parseTurnSteerActionRequest,
	parseTurnSteerRequest,
	parseQueueGuideRequest,
	type QueueGuideRequest,
	type TurnSteerActionRequest,
	type TurnSteerRequest,
} from "../../core";
import { appendAcceptedItemInTx } from "./conversationItemWriter";
import {
	readCommandQueueStateSync,
	readQueueScopeOwnerSync,
} from "../commands/commandQueueState";
import { readQueueEditSourceSync } from "../commands/queueManagementFactOwner";
import { isRuntimeNoticeCommand } from "../notices/noticeCommandFacts";
import { readConversationRoomSync } from "./conversationRoom";
import { notifyCommandProgress } from "../commands/commandProgressSignal";
import {
	cancelQueuedCommandInTx,
	CommandAdmissionRejectedError,
	readCommandByClientIdSync,
	readCommandByIdSync,
	RUNTIME_NOTICE_IN_NODE_ROOM_CODE,
} from "../commands/commandStore";
import type {
	CommandRecord,
	SubmitCommandResult,
} from "../commands/commandTypes";
import { commandConflict, hashStableJson, rejectCommand, rejectedCommandResult } from "../commands/commandWriteResults";
import {
	parseEventDraft,
	type StoredEventDraft,
} from "../eventWriter";
import { assertReusableInputAllowedInTx } from "../commands/conversationAttachmentPolicy";
import { prepareInputContent } from "../commands/inputContentPreparation";
import {
	assertSessionExecutionAllowedInTx,
	SessionExecutionPausedError,
} from "../sessions/sessionExecutionControl";
import { readSteerTargetSync, readTurnSteerSync } from "./turnSteerState";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { newStorageId, nowIso } from "../utils";

export function submitTurnSteerCommand(
	db: SessionDbHandle,
	value: TurnSteerRequest,
	options: { modelBackedRuntime: boolean } = { modelBackedRuntime: false },
): SubmitCommandResult {
	let request: TurnSteerRequest;
	try {
		request = parseTurnSteerRequest(value);
	} catch {
		return rejectedCommandResult("steer_request_invalid", "Invalid Steer request.");
	}
	let prepared: ReturnType<typeof prepareInputContent> | undefined;
	try {
		return immediate(db, (tx) => {
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			if (existing) {
				if (existing.command_type !== "turn.steer" || !existing.input_item_id)
					return commandConflict(existing);
				try {
					prepared = prepareInputContent(
						db,
						tx,
						request.input_content,
						{ targetConversationId: request.conversation_id, existingItemId: existing.input_item_id, allowRestartReport: false },
					);
				} catch (error) {
					if (error instanceof ConversationInputError)
						return commandConflict(existing);
					throw error;
				}
				return existing.request_hash === steerHash(request, prepared.stored)
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			}
			if (!options.modelBackedRuntime)
				rejectCommand(
					"steer_runtime_unsupported",
					"This runtime does not support same-Turn Steer.",
				);
			assertSessionExecutionAllowedInTx(tx);
			if (
				!readSteerTargetSync(
					tx,
					request.conversation_id,
					request.expected_turn_id,
				)
			)
				rejectCommand(
					"steer_target_stale",
					"The exact started Turn is no longer an active steerable Captain or AINode Turn.",
				);
			prepared = prepareInputContent(db, tx, request.input_content, { targetConversationId: request.conversation_id, allowRestartReport: false });
			const at = request.now ?? nowIso();
			const item = appendAcceptedItemInTx(tx, {
				conversation_id: request.conversation_id,
				item_kind: "user_input",
				json_body: prepared.stored,
				created_at: at,
			});
			const command = insertSteerCommand(tx, {
				client_command_id: request.client_command_id,
				command_type: "turn.steer",
				request_hash: steerHash(request, prepared.stored),
				conversation_id: request.conversation_id,
				turn_id: request.expected_turn_id,
				input_item_id: item.item_id,
				scope: `turn-steer:${request.expected_turn_id}`,
				status: "queued",
				at,
			});
			appendSteerEventInTx(tx, {
				event_type: "command.accepted",
				subject_kind: "command",
				subject_id: command.command_id,
				occurred_at: at,
				payload: { command_type: command.command_type },
			});
			prepared.publish(tx, command);
			notifyAfterCommit(tx, db);
			return { kind: "accepted", command };
		});
	} catch (error) {
		return knownRejection(error);
	} finally {
		prepared?.releaseUncommitted();
	}
}

/** The queue removal and exact-input Guide admission share one transaction. */
export function submitQueueGuideCommand(
	db: SessionDbHandle,
	value: QueueGuideRequest,
	options: { modelBackedRuntime: boolean } = { modelBackedRuntime: false },
): SubmitCommandResult {
	let request: QueueGuideRequest;
	try {
		request = parseQueueGuideRequest(value);
	} catch {
		return rejectedCommandResult(
			"queue_guide_request_invalid",
			"Invalid queued Guide request.",
		);
	}
	try {
		return immediate(db, (tx) => {
			const { now: ignoredNow, ...normalized } = request;
			const hash = hashStableJson({ action: "queue.guide", ...normalized });
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			// Retry is valid after consumption, terminalization, Pause and restart.
			if (existing)
				return existing.request_hash === hash
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			const { owner, source } = assertQueueGuideAdmissionInTx(tx, request, options);
			const at = request.now ?? nowIso();
			const newest = tx.sqlite
				.prepare(
					"SELECT MAX(updated_at) AS at FROM commands WHERE queue_scope=?",
				)
				.get(request.queue_scope) as { at: string | null };
			if (newest.at && at < newest.at)
				rejectCommand(
					"queue_timestamp_stale",
					"Guide time precedes current queue facts.",
				);
			cancelQueuedCommandInTx(tx, source.command.command_id, at);
			const command = insertSteerCommand(tx, {
				client_command_id: request.client_command_id,
				command_type: "turn.steer",
				request_hash: hash,
				conversation_id: owner.conversation_id,
				turn_id: request.expected_turn_id,
				input_item_id: source.input_item_id,
				scope: `turn-steer:${request.expected_turn_id}`,
				status: "queued",
				at,
			});
			const accepted = appendSteerEventInTx(tx, {
				event_type: "command.accepted",
				subject_kind: "command",
				subject_id: command.command_id,
				occurred_at: at,
				payload: { command_type: "turn.steer" },
			});
			appendSteerEventInTx(tx, {
				event_type: "steer.from_queue",
				subject_kind: "command",
				subject_id: command.command_id,
				occurred_at: at,
				caused_by_event_seq: accepted,
				payload: {
					queue_scope: request.queue_scope,
					source_command_id: source.command.command_id,
					input_item_id: source.input_item_id,
					expected_snapshot_event_seq: request.expected_snapshot_event_seq,
				},
			});
			notifyAfterCommit(tx, db);
			return { kind: "accepted", command };
		});
	} catch (error) {
		return knownRejection(error);
	}
}

export function submitTurnSteerActionCommand(
	db: SessionDbHandle,
	value: TurnSteerActionRequest,
): SubmitCommandResult {
	let request: TurnSteerActionRequest;
	try {
		request = parseTurnSteerActionRequest(value);
	} catch {
		return rejectedCommandResult("steer_request_invalid", "Invalid Steer action.");
	}
	try {
		return immediate(db, (tx) => {
			const { now: ignoredNow, ...normalized } = request;
			const hash = hashStableJson(normalized);
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			if (existing)
				return existing.request_hash === hash
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			const { steer, scope, retarget } = assertTurnSteerActionAdmissionInTx(tx, request);
			const at = request.now ?? nowIso();
			cancelQueuedCommandInTx(tx, steer.command.command_id, at);
			const command = insertSteerCommand(tx, {
				client_command_id: request.client_command_id,
				command_type: request.command_type,
				request_hash: hash,
				conversation_id: request.conversation_id,
				turn_id: steer.target_turn_id,
				...(retarget ? { input_item_id: steer.input_item_id } : {}),
				scope,
				status: retarget ? "queued" : "applied",
				at,
			});
			const accepted = appendSteerEventInTx(tx, {
				event_type: retarget ? "command.accepted" : "command.applied",
				subject_kind: "command",
				subject_id: command.command_id,
				occurred_at: at,
				payload: { command_type: command.command_type },
			});
			appendSteerEventInTx(tx, {
				event_type: retarget ? "steer.retargeted" : "steer.cancelled",
				subject_kind: "command",
				subject_id: command.command_id,
				occurred_at: at,
				caused_by_event_seq: accepted,
				payload: { steer_command_id: steer.command.command_id },
			});
			notifyAfterCommit(tx, db);
			return { kind: "accepted", command };
		});
	} catch (error) {
		return knownRejection(error);
	}
}

export function appendSteerEventInTx(
	tx: StorageTransaction,
	draft: StoredEventDraft,
): number {
	const event = parseEventDraft(draft);
	return Number(
		tx.sqlite
			.prepare(
				"INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?,?)",
			)
			.run(
				event.event_type,
				event.occurred_at,
				event.subject_kind ?? null,
				event.subject_id ?? null,
				event.caused_by_event_seq ?? null,
				JSON.stringify(event.payload),
			).lastInsertRowid,
	);
}
function insertSteerCommand(
	tx: StorageTransaction,
	input: {
		client_command_id: string;
		command_type: "turn.steer" | "steer.cancel" | "steer.retarget_as_queue";
		request_hash: string;
		conversation_id: string;
		turn_id: string;
		input_item_id?: string;
		scope: string;
		status: "queued" | "applied";
		at: string;
	},
): CommandRecord {
	const last = tx.sqlite
		.prepare(
			"SELECT MAX(updated_at) AS at,COALESCE(MAX(queue_seq),0)+1 AS seq FROM commands WHERE queue_scope=?",
		)
		.get(input.scope) as { at: string | null; seq: number };
	if (last.at && input.at < last.at)
		rejectCommand("steer_timestamp_stale", "Steer time precedes current facts.");
	const id = newStorageId("command");
	tx.sqlite
		.prepare(
			"INSERT INTO commands(command_id,client_command_id,request_hash,command_type,queue_scope,queue_seq,input_item_id,target_conversation_id,target_turn_id,status,created_at,updated_at,terminal_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
		)
		.run(
			id,
			input.client_command_id,
			input.request_hash,
			input.command_type,
			input.scope,
			last.seq,
			input.input_item_id ?? null,
			input.conversation_id,
			input.turn_id,
			input.status,
			input.at,
			input.at,
			input.status === "applied" ? input.at : null,
		);
	const command = readCommandByIdSync(tx, id);
	if (!command) throw new Error("Steer Command insert was lost.");
	return command;
}
function steerHash(request: TurnSteerRequest, content: unknown): string {
	return hashStableJson({
		command_type: "turn.steer",
		conversation_id: request.conversation_id,
		expected_turn_id: request.expected_turn_id,
		input_content: content,
	});
}
function immediate<T>(
	db: SessionDbHandle,
	action: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate)
		throw new Error("Steer requires BEGIN IMMEDIATE.");
	return db.transactionImmediate(action);
}
function notifyAfterCommit(tx: StorageTransaction, db: SessionDbHandle): void {
	if (!tx.registerTransactionHooks)
		throw new Error("Steer requires transaction hooks.");
	tx.registerTransactionHooks({
		after_commit: () => notifyCommandProgress(db),
	});
}
function knownRejection(error: unknown): SubmitCommandResult {
	if (
		error instanceof CommandAdmissionRejectedError ||
		error instanceof ConversationInputError
	)
		return rejectedCommandResult(error.code, error.message);
	if (error instanceof SessionExecutionPausedError)
		return rejectedCommandResult(
			"steer_session_paused",
			"Continue the Session before submitting Steer.",
		);
	throw error;
}

/** Queue-to-Guide behavioral admission; never prepares content or writes facts. */
export function assertQueueGuideAdmissionInTx(tx: StorageReader, request: QueueGuideRequest, options: {modelBackedRuntime:boolean}) {
	if (!options.modelBackedRuntime)
		rejectCommand(
			"steer_runtime_unsupported",
			"This runtime does not support same-Turn Guide.",
		);
	try { assertSessionExecutionAllowedInTx(tx); }
	catch (error) { if (error instanceof SessionExecutionPausedError) rejectCommand("steer_session_paused", "Continue the Session before submitting Steer."); throw error; }
	const owner = readQueueScopeOwnerSync(tx, request.queue_scope);
	if (!owner || owner.kind === "graph" || !owner.conversation_id)
		rejectCommand(
			"queue_scope_unavailable",
			"The queue has no current Captain or AINode owner.",
		);
	const state = readCommandQueueStateSync(tx, request.queue_scope);
	if (state.snapshot_event_seq !== request.expected_snapshot_event_seq)
		rejectCommand(
			"queue_snapshot_stale",
			"Queue changed; refresh before retrying.",
		);
	const source = readQueueEditSourceSync(tx, request.target_command_id);
	if (
		!source ||
		source.command.queue_scope !== request.queue_scope ||
		source.command.target_conversation_id !== owner.conversation_id ||
		source.input_item_id !== request.expected_input_item_id ||
		!state.ordered_command_ids.includes(request.target_command_id)
	)
		rejectCommand(
			"queue_guide_source_stale",
			"The selected input is no longer queued in this Conversation.",
		);
	const input = assertReusableInputAllowedInTx(tx, owner.conversation_id, source.input_item_id);
	if (input.json_body && parseStoredConversationInput(JSON.parse(input.json_body)).parts.some(part => part.type === "restart_report"))
		rejectCommand("restart_report_requires_new_turn", "A reopen report must start a new Turn as a new message. Wait for it to reach the front of the queue, or choose Run now.");
	// A runtime notice is never an answer to a node (rule 7), a Guide included: it stays owed while the Teammate is in a room.
	if (readReminderCommandFlowRunBlockSync(tx, source)) rejectCommand(REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE);
	if (isRuntimeNoticeCommand(tx, source) && readConversationRoomSync(tx, owner.conversation_id).kind !== "none")
		rejectCommand(
			RUNTIME_NOTICE_IN_NODE_ROOM_CODE,
			"A runtime notice waits until the Teammate has left the graph node.",
		);
	if (
		!readSteerTargetSync(
			tx,
			owner.conversation_id,
			request.expected_turn_id,
		)
	)
		rejectCommand(
			"steer_target_stale",
			"The exact started Turn is no longer an active steerable Captain or AINode Turn.",
		);
	return { owner: { ...owner, conversation_id: owner.conversation_id }, source };
}

/** The selected Guide and destination must still be eligible at either read or write. */
export function assertTurnSteerActionAdmissionInTx(tx: StorageReader, request: TurnSteerActionRequest) {
	const steer = readTurnSteerSync(tx, request.steer_command_id);
	if (
		!steer ||
		steer.command.target_conversation_id !== request.conversation_id
	)
		rejectCommand(
			"steer_source_missing",
			"Selected Steer does not belong to this Conversation.",
		);
	const retarget = request.command_type === "steer.retarget_as_queue";
	if (
		retarget
			? steer.status !== "needs_retarget"
			: !["pending", "needs_retarget"].includes(steer.status)
	)
		rejectCommand(
			"steer_state_stale",
			"Steer state changed; refresh before retrying.",
		);
	const scope = retarget
		? `conversation:${request.conversation_id}`
		: `turn-steer:${steer.target_turn_id}`;
	if (retarget) {
		assertReusableInputAllowedInTx(tx, request.conversation_id, steer.input_item_id);
		const owner = readQueueScopeOwnerSync(tx, scope);
		if (!owner || owner.kind === "graph")
			rejectCommand(
				"steer_retarget_unavailable",
				"The original Conversation has no current input queue owner.",
			);
		// A Teammate or anonymous-node Conversation stays open after its node
		// or Flow ends, so the retargeted input simply queues as direct chat.
	}
	return { steer, scope, retarget };
}
