import { queuedInputCommandType } from "./queuedInputKind";
import {
	ConversationInputError,
	type ModelInputContentPart,
	type JsonValue,
} from "../../core";
import {
	parseQueueManagementRequest,
	type QueueManagementEffect,
	type QueueManagementRequest,
} from "../../core";
import { readAcceptedInputContentSync } from "./acceptedInputContent";
import {
	readCommandQueueStateSync,
	readQueueManagementEffectSync,
	readQueueScopeOwnerSync,
} from "./commandQueueState";
import { notifyCommandProgress } from "./commandProgressSignal";
import {
	cancelQueuedCommandInTx,
	CommandAdmissionRejectedError,
	readCommandByClientIdSync,
	readCommandByIdSync,
	submitQueueReplacementInputInTx,
} from "./commandStore";
import type {
	CommandRecord,
	SubmitCommandResult,
} from "./commandTypes";
import { commandConflict, hashStableJson, rejectCommand } from "./commandWriteResults";
import {
	parseEventDraft,
	type StoredEventDraft,
} from "../eventWriter";
import { prepareQueueReplacementContent } from "./queueReplacementContent";
import { conversationInputCommandBody } from "../conversations/conversationInputAdmission";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { newStorageId, nowIso, stableJson } from "../utils";

export function readQueueEditSourceSync(
	tx: StorageReader,
	commandId: string,
): {
	command: CommandRecord;
	input_item_id: string;
	parts: ModelInputContentPart[];
} | null {
	const command = readCommandByIdSync(tx, commandId);
	if (
		command?.status !== "queued" ||
		!isInput(command) ||
		!readQueueScopeOwnerSync(tx, command.queue_scope) ||
		!command.input_item_id
	)
		return null;
	const content = readAcceptedInputContentSync(tx, command.input_item_id);
	return content
		? { command, input_item_id: command.input_item_id, parts: content.parts }
		: null;
}

/** Sole management transaction; selection and publication are never executors. */
export function submitQueueManagementCommand(
	db: SessionDbHandle,
	value: QueueManagementRequest,
): SubmitCommandResult {
	let request: QueueManagementRequest;
	try {
		request = parseQueueManagementRequest(value);
	} catch {
		return {
			kind: "rejected",
			code: "queue_request_invalid",
			message: "Queue management request has an invalid shape or content.",
		};
	}
	if (!db.transactionImmediate)
		throw new Error("Queue management requires BEGIN IMMEDIATE.");
	let prepared: ReturnType<typeof prepareQueueReplacementContent> | undefined;
	try {
		return db.transactionImmediate((tx) => {
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			if (existing) {
				if (
					existing.command_type !== request.command_type ||
					existing.queue_scope !== request.queue_scope
				)
					return commandConflict(existing);
				if (request.command_type === "queue.item.edit") {
					const previous = readQueueManagementEffectSync(
						tx,
						existing.command_id,
					)?.effect;
					if (
						previous?.event_type !== "queue.item.edited" ||
						previous.old_command_id !== request.target_command_id ||
						previous.expected_snapshot_event_seq !==
							request.expected_snapshot_event_seq
					)
						return commandConflict(existing);
					const original = readCommandByIdSync(tx, previous.old_command_id);
					const replacement = readCommandByIdSync(
						tx,
						previous.replacement_command_id,
					);
					if (!original || !replacement?.input_item_id)
						throw new Error("Queue Edit replacement facts are missing.");
					try {
						prepared = prepareQueueReplacementContent(
							db,
							tx,
							request.input_content,
							original,
							replacement.input_item_id,
						);
					} catch (error) {
						if (
							error instanceof CommandAdmissionRejectedError ||
							error instanceof ConversationInputError
						)
							return commandConflict(existing);
						throw error;
					}
				}
				return existing.request_hash ===
					requestHash(request, prepared?.hashParts)
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			}
			const { owner, state, target } = assertQueueManagementAdmissionInTx(tx, request);
			if (request.command_type === "queue.item.edit") {
				prepared = prepareQueueReplacementContent(
					db,
					tx,
					request.input_content,
					target!,
				);
			}
			const at = request.now ?? nowIso();
			const newest = tx.sqlite
				.prepare(
					"SELECT MAX(updated_at) AS at FROM commands WHERE queue_scope=?",
				)
				.get(request.queue_scope) as { at: string | null };
			if (newest.at && at < newest.at)
				rejectCommand(
					"queue_timestamp_stale",
					"Queue command time precedes existing queue facts.",
				);
			const { commandId, application } = insertAppliedManagementCommandInTx(tx, {
				client_command_id: request.client_command_id,
				request_hash: requestHash(request, prepared?.hashParts),
				command_type: request.command_type,
				queue_scope: request.queue_scope,
				owner_conversation_id: owner.conversation_id ?? null,
				at,
			});
			const common = {
				queue_scope: request.queue_scope,
				expected_snapshot_event_seq: request.expected_snapshot_event_seq,
			};
			let effect: QueueManagementEffect;
			switch (request.command_type) {
				case "queue.item.cancel":
					cancelQueuedCommandInTx(tx, request.target_command_id, at);
					effect = {
						...common,
						event_type: "queue.item.cancelled",
						target_command_id: request.target_command_id,
					};
					break;
				case "queue.clear":
					for (const id of state.ordered_command_ids)
						cancelQueuedCommandInTx(tx, id, at);
					effect = {
						...common,
						event_type: "queue.cleared",
						cancelled_command_ids: state.ordered_command_ids,
					};
					break;
				case "queue.item.edit": {
					if (
						!target ||
						!prepared ||
						!target.target_conversation_id ||
						!isInput(target)
					)
						throw new Error("Queue Edit prepared content is missing.");
					const replacement = submitQueueReplacementInputInTx(
						tx,
						target.command_id,
						{
							command_type: queuedInputCommandType(tx, target),
							client_command_id: `queue-edit:${commandId}`,
							conversation_id: target.target_conversation_id,
								input: conversationInputCommandBody(queuedInputCommandType(tx, target), prepared.stored),
							now: at,
						},
						prepared.publish,
					);
					if (replacement.kind !== "accepted")
						throw new Error("Distinct queue replacement was not admitted.");
					cancelQueuedCommandInTx(tx, target.command_id, at);
					effect = {
						...common,
						event_type: "queue.item.edited",
						old_command_id: target.command_id,
						replacement_command_id: replacement.command.command_id,
						effective_position:
							state.ordered_command_ids.indexOf(target.command_id) + 1,
					};
					break;
				}
				case "queue.item.move": {
					const neighbor =
						request.before_command_id ?? request.after_command_id;
					effect = {
						...common,
						event_type: "queue.item.moved",
						target_command_id: request.target_command_id,
						...(request.before_command_id
							? { before_command_id: neighbor }
							: { after_command_id: neighbor }),
					};
					break;
				}
				case "queue.hold":
					effect = { ...common, event_type: "queue.held" };
					break;
				case "queue.release":
					effect = { ...common, event_type: "queue.released" };
					break;
			}
			appendQueueEffectEventInTx(tx, commandId, application, effect, at);
			if (!tx.registerTransactionHooks)
				throw new Error(
					"Queue management requires transaction lifecycle hooks.",
				);
			tx.registerTransactionHooks({
				after_commit: () => notifyCommandProgress(db),
			});
			const command = readCommandByIdSync(tx, commandId);
			if (!command) throw new Error("Queue management command is missing.");
			return { kind: "accepted", command };
		});
	} catch (error) {
		if (
			error instanceof CommandAdmissionRejectedError ||
			error instanceof ConversationInputError
		)
			return { kind: "rejected", code: error.code, message: error.message };
		throw error;
	} finally {
		prepared?.releaseUncommitted();
	}
}

/** One applied queue-management command row and its `command.applied` event: the first half of every management transaction. */
function insertAppliedManagementCommandInTx(
	tx: StorageTransaction,
	input: {
		client_command_id: string;
		request_hash: string;
		command_type: QueueManagementRequest["command_type"];
		queue_scope: string;
		owner_conversation_id: string | null;
		record_acceptance?: boolean;
		at: string;
	},
): { commandId: string; application: number } {
	const commandId = newStorageId("command");
	const sequence = (
		tx.sqlite
			.prepare(
				"SELECT COALESCE(MAX(queue_seq),0)+1 AS value FROM commands WHERE queue_scope=?",
			)
			.get(input.queue_scope) as { value: number }
	).value;
	tx.sqlite
		.prepare(`INSERT INTO commands(command_id,client_command_id,request_hash,command_type,queue_scope,queue_seq,target_conversation_id,status,created_at,updated_at,terminal_at)
			 VALUES(?,?,?,?,?,?,?,'applied',?,?,?)`)
		.run(
			commandId,
			input.client_command_id,
			input.request_hash,
			input.command_type,
			input.queue_scope,
			sequence,
			input.owner_conversation_id,
			input.at,
			input.at,
			input.at,
		);
	if (input.record_acceptance) appendEvent(tx, {
		event_type: "command.accepted", subject_kind: "command", subject_id: commandId,
		occurred_at: input.at, payload: { command_type: input.command_type },
	});
	const application = appendEvent(tx, {
		event_type: "command.applied",
		subject_kind: "command",
		subject_id: commandId,
		occurred_at: input.at,
		payload: { command_type: input.command_type },
	});
	return { commandId, application };
}

/** The effect event of a management command, caused by its `command.applied` event: the second half. */
function appendQueueEffectEventInTx(
	tx: StorageTransaction,
	commandId: string,
	application: number,
	effect: QueueManagementEffect,
	at: string,
): void {
	const { event_type: eventType, ...payload } = effect;
	appendEvent(tx, {
		event_type: eventType,
		subject_kind: "command",
		subject_id: commandId,
		occurred_at: at,
		caused_by_event_seq: application,
		payload,
	} as StoredEventDraft);
}

/**
 * Puts a Queue Hold on one queue inside the caller's transaction (a Session-wide Stop or Kill holds the queues that have a person's
 * input waiting). It is the same command a person's Hold is, written by the same two steps; the caller keeps the returned command id
 * to tell its own hold from the person's. The time is never earlier than the queue's newest fact.
 */
export function holdQueueInTx(
	tx: StorageTransaction,
	input: { queue_scope: string; client_command_id: string; at: string; hold_reason?: { kind: "reopen"; epoch_id: string } },
): { command_id: string } {
	const owner = readQueueScopeOwnerSync(tx, input.queue_scope);
	if (!owner) rejectCommand("queue_scope_unavailable", "The queue owner is missing, terminal, closed or unsupported.");
	const state = readCommandQueueStateSync(tx, input.queue_scope);
	const newest = tx.sqlite
		.prepare("SELECT MAX(updated_at) AS at FROM commands WHERE queue_scope=?")
		.get(input.queue_scope) as { at: string | null };
	const at = newest.at && input.at < newest.at ? newest.at : input.at;
	const request: QueueManagementRequest = {
		command_type: "queue.hold",
		client_command_id: input.client_command_id,
		queue_scope: input.queue_scope,
		expected_snapshot_event_seq: state.snapshot_event_seq,
		now: at,
	};
	const { commandId, application } = insertAppliedManagementCommandInTx(tx, {
		client_command_id: input.client_command_id,
		request_hash: requestHash(request),
		command_type: "queue.hold",
		queue_scope: input.queue_scope,
		owner_conversation_id: owner.conversation_id ?? null,
		record_acceptance: Boolean(input.hold_reason),
		at,
	});
	appendQueueEffectEventInTx(tx, commandId, application, {
		queue_scope: input.queue_scope,
		expected_snapshot_event_seq: state.snapshot_event_seq,
		event_type: "queue.held",
		...(input.hold_reason ? { hold_reason: input.hold_reason } : {}),
	}, at);
	return { command_id: commandId };
}

function isInput(
	command: CommandRecord,
): command is CommandRecord & {
	command_type: "captain.send_message" | "ainode.send_message" | "steer.retarget_as_queue";
} {
	return (
		(command.command_type === "captain.send_message" ||
			command.command_type === "ainode.send_message" || command.command_type === "steer.retarget_as_queue")
	);
}
function requestHash(
	request: QueueManagementRequest,
	parts?: JsonValue[],
): string {
	const { now: ignoredNow, ...normalized } = request;
	return hashStableJson(
		request.command_type === "queue.item.edit"
			? { ...normalized, input_content: { parts } }
			: normalized,
	);
}
function appendEvent(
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
				event.subject_kind,
				event.subject_id,
				event.caused_by_event_seq,
				stableJson(event.payload),
			).lastInsertRowid,
	);
}

/** Pure behavioral admission shared by the management writer and the action table. */
export function assertQueueManagementAdmissionInTx(tx: StorageReader, request: QueueManagementRequest) {
	const owner = readQueueScopeOwnerSync(tx, request.queue_scope);
	if (!owner)
		rejectCommand(
			"queue_scope_unavailable",
			"The queue owner is missing, terminal, closed or unsupported.",
		);
	const state = readCommandQueueStateSync(tx, request.queue_scope);
	if (state.snapshot_event_seq !== request.expected_snapshot_event_seq)
		rejectCommand(
			"queue_snapshot_stale",
			"Queue changed; refresh before retrying.",
		);
	const targetId =
		"target_command_id" in request ? request.target_command_id : undefined;
	const target = targetId ? readCommandByIdSync(tx, targetId) : null;
	if (
		targetId &&
		(target?.status !== "queued" ||
			target.queue_scope !== request.queue_scope ||
			!state.ordered_command_ids.includes(targetId))
	)
		rejectCommand(
			"queue_item_not_queued",
			"Selected input is no longer pending in this queue.",
		);
	if (request.command_type === "queue.item.move") {
		const neighbor = request.before_command_id ?? request.after_command_id;
		if (
			neighbor === targetId ||
			!state.ordered_command_ids.includes(neighbor)
		)
			rejectCommand(
				"queue_neighbor_stale",
				"Move requires another pending neighbor in the same queue.",
			);
	}
	if (request.command_type === "queue.item.edit" && (!target || !isInput(target) || !target.target_conversation_id || target.target_conversation_id !== owner.conversation_id))
		rejectCommand("queue_edit_unsupported", "Only ordinary queued conversation inputs can be edited.");
	return { owner, state, target };
}
