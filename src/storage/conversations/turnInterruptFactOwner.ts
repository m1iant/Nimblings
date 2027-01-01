import { reopenConversationReminderSnapshotInTx } from "./conversationReopenPolicy";
import { queuedChatParentSql } from "../agents/directChatParent";
import { ConversationInputError } from "../../core";
import { readReminderCommandFlowRunBlockSync, REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE } from "../notices/reminderFlowPolicy";
import {
	parseTurnInterruptRequest,
	parseQueueRunNowRequest,
	turnInterruptTransitionSchema,
	turnInterruptCleanupProgressSchema,
	turnInterruptCleanupRetrySchema,
	turnInterruptCleanupStepSchema,
	type TurnInterruptRequest,
	type QueueRunNowRequest,
	type TurnInterruptSummary,
	type TurnInterruptCleanupScope,
	type TurnInterruptTransition,
} from "../../core";
import {
	appendAcceptedItemInTx,
} from "./conversationItemWriter";
import {
	createTurnInTx,
} from "./turnWriter";
import {
	applySelectedQueueInputInTx,
	CommandAdmissionRejectedError,
	readCommandByClientIdSync,
	readCommandByIdSync,
} from "../commands/commandStore";
import type {
	CommandRecord,
	SubmitCommandResult,
} from "../commands/commandTypes";
import { commandConflict, hashStableJson, rejectCommand, rejectedCommandResult } from "../commands/commandWriteResults";
import { readCommandQueueStateSync } from "../commands/commandQueueState";
import { notifyCommandProgress } from "../commands/commandProgressSignal";
import { recomposeExecutionDependenciesInTx } from "../sessions/executionDependencyFactOwner";
import { stopExactTurnInTx } from "../sessions/executionScopeStop";
import {
	parseEventDraft,
	type StoredEventDraft,
} from "../eventWriter";
import { assertReusableInputAllowedInTx } from "../commands/conversationAttachmentPolicy";
import { prepareInputContent } from "../commands/inputContentPreparation";
import {
	readConversationInterruptTargetSync,
	readTurnInterruptSummarySync,
	turnInterruptCleanupKeys,
} from "./turnInterruptState";
import { notifySessionExecutionChanged } from "../sessions/sessionExecutionControl";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { newStorageId, nowIso, stableJson } from "../utils";
import { appendTurnInterruptCleanupNoteInTx } from "./turnInterruptCleanupNote";

let failureInjector:
	| ((point: "after_old_turn_fence" | "after_replacement_created") => void)
	| undefined;
export function setTurnInterruptFailureInjectorForTesting(
	value: typeof failureInjector,
) {
	failureInjector = value;
}
export function submitTurnInterruptCommand(
	db: SessionDbHandle,
	value: TurnInterruptRequest,
	options: { runtimeAvailable: boolean } = { runtimeAvailable: false },
): SubmitCommandResult {
	let request: TurnInterruptRequest;
	try {
		request = parseTurnInterruptRequest(value);
	} catch {
		return rejectedCommandResult(
			"interrupt_request_invalid",
			"Invalid interruption request.",
		);
	}
	let prepared: ReturnType<typeof prepareInputContent> | undefined;
	try {
		return immediate(db, (tx) => {
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			if (existing) {
				if (
					existing.command_type !== "turn.interrupt_and_run" ||
					!existing.input_item_id
				)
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
				return existing.request_hash === interruptRequestHash(request, prepared.stored)
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			}
			if (!options.runtimeAvailable)
				rejectCommand(
					"interrupt_runtime_unsupported",
					"Runtime interruption cleanup is unavailable.",
				);
			const target = validatedTarget(tx, request.conversation_id, request);
			prepared = prepareInputContent(db, tx, request.input_content, { targetConversationId: request.conversation_id, allowRestartReport: false });
			const at = request.now ?? nowIso();
			const item = appendAcceptedItemInTx(tx, {
				conversation_id: request.conversation_id,
				item_kind: "user_input",
				json_body: prepared.stored,
				created_at: at,
			});
			const id = newStorageId("command");
			const summary = transitionInTx(tx, {
				command_id: id,
				command_type: "turn.interrupt_and_run",
				input_item_id: item.item_id,
				input_command_id: id,
				target,
				at,
			});
			const command = insertControl(tx, {
				id,
				clientId: request.client_command_id,
				hash: interruptRequestHash(request, prepared.stored),
				type: "turn.interrupt_and_run",
				conversationId: request.conversation_id,
				oldTurn: request.expected_turn_id,
				itemId: item.item_id,
				replacementTurn: summary.replacement_turn_id,
				at,
			});
			publishTransition(tx, command, summary, at);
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
export function submitQueueRunNowCommand(
	db: SessionDbHandle,
	value: QueueRunNowRequest,
	options: { runtimeAvailable: boolean } = { runtimeAvailable: false },
): SubmitCommandResult {
	let request: QueueRunNowRequest;
	try {
		request = parseQueueRunNowRequest(value);
	} catch {
		return rejectedCommandResult("interrupt_request_invalid", "Invalid Run now request.");
	}
	try {
		return immediate(db, (tx) => {
			const { now: ignoredNow, ...normalized } = request;
			const hash = hashStableJson({
				command_type: "queue.item.run_now",
				...normalized,
			});
			const existing = readCommandByClientIdSync(tx, request.client_command_id);
			if (existing)
				return existing.command_type === "queue.item.run_now" &&
					existing.request_hash === hash
					? { kind: "idempotent", command: existing }
					: commandConflict(existing);
			const { target, selected, conversationId } = assertQueueRunNowAdmissionInTx(tx, request, options);
			const at = request.now ?? nowIso(),
				id = newStorageId("command");
			const summary = transitionInTx(tx, {
				command_id: id,
				command_type: "queue.item.run_now",
				input_item_id: selected.input_item_id!,
				input_command_id: selected.command_id,
				selected_command_id: selected.command_id,
				target,
				at,
			});
			const command = insertControl(tx, {
				id,
				clientId: request.client_command_id,
				hash,
				type: "queue.item.run_now",
				conversationId,
				oldTurn: target.expected_turn_id ?? undefined,
				at,
			});
			publishTransition(tx, command, summary, at);
			notifyAfterCommit(tx, db);
			return { kind: "accepted", command };
		});
	} catch (error) {
		return knownRejection(error);
	}
}
function validatedTarget(
	tx: StorageReader,
	conversationId: string,
	expectation: {
		expected_turn_id: string | null;
		expected_node_run_id?: string;
	},
) {
	const target = readConversationInterruptTargetSync(tx, conversationId);
	if (!target.available)
		rejectCommand(target.reason, "The current execution cannot be replaced.");
	if (
		target.expected_turn_id !== expectation.expected_turn_id ||
		(target.kind === "ainode"
			? target.node_run_id !== expectation.expected_node_run_id
			: expectation.expected_node_run_id !== undefined)
	)
		rejectCommand("interrupt_target_stale", "The exact active/idle target changed.");
	return target;
}
function transitionInTx(
	tx: StorageTransaction,
	input: {
		command_id: string;
		command_type: TurnInterruptTransition["command_type"];
		input_item_id: string;
		input_command_id: string;
		selected_command_id?: string;
		target: Extract<
			ReturnType<typeof readConversationInterruptTargetSync>,
			{ available: true }
		>;
		at: string;
	},
) {
	const { target, at } = input;
	const reopenReminderSnapshot = target.node_run_id ? {} : reopenConversationReminderSnapshotInTx(tx, target.conversation_id);
	const old = target.expected_turn_id;
	// "Send now" stops what the Turn is doing or waiting for (a questionnaire
	// included) and hands the message over at once. Inside a node's room the
	// replacement Turn continues that node; the Flow keeps running.
	const stopped = old
		? stopExactTurnInTx(tx, old, "interrupted", at, "turn_and_everything_started", () =>
				failureInjector?.("after_old_turn_fence"),
			)
		: undefined;
	// The cleanup scope keeps its stored shape: the whole closure and its operations.
	const scope = stopped ? { turn_ids: stopped.turn_ids, node_run_ids: stopped.node_run_ids, operations: stopped.operations } : undefined;
	const replacement = newStorageId("turn");
	if (input.selected_command_id)
		applySelectedQueueInputInTx(tx, input.selected_command_id, replacement, at, target.node_run_id ?? undefined);
	else {
		// Replacement is a new direct-chat Turn, with the same provenance as queued input.
		const parent = tx.sqlite.prepare(`SELECT ${queuedChatParentSql("?", "?")} AS turn_id`)
			.get(target.actor_id ?? null, target.conversation_id, target.actor_id ?? null) as { turn_id: string | null };
		createTurnInTx(tx, {
			turn_id: replacement,
			conversation_id: target.conversation_id,
			input_item_id: input.input_item_id,
			actor_id: target.actor_id,
			parent_turn_id: parent.turn_id ?? undefined,
			actor_discriminator: target.actor_discriminator,
			execution_teammate_id: target.execution_teammate_id,
			...(target.node_run_id ? { node_run_id: target.node_run_id } : {}),
			created_at: at,
		});
	}
	failureInjector?.("after_replacement_created");
	const {
		available: ignoredAvailable,
		kind: ignoredKind,
		expected_turn_id: ignoredExpected,
		...identity
	} = target;
	const transition = turnInterruptTransitionSchema.parse({
		...identity,
		command_type: input.command_type,
		...(old ? { old_turn_id: old } : {}),
		replacement_turn_id: replacement,
		input_command_id: input.input_command_id,
		input_item_id: input.input_item_id,
		...(input.selected_command_id
			? { selected_command_id: input.selected_command_id }
			: {}),
	});
	return { ...transition, scope, reopenReminderSnapshot: reopenReminderSnapshot };
}
function insertControl(
	tx: StorageTransaction,
	input: {
		id: string;
		clientId: string;
		hash: string;
		type: TurnInterruptTransition["command_type"];
		conversationId: string;
		oldTurn?: string;
		itemId?: string;
		replacementTurn?: string;
		at: string;
	},
): CommandRecord {
	const scope = `conversation:${input.conversationId}`;
	const sequence = tx.sqlite
		.prepare(
			"SELECT COALESCE(MAX(queue_seq),0)+1 AS n,MAX(updated_at) AS at FROM commands WHERE queue_scope=?",
		)
		.get(scope) as { n: number; at: string | null };
	if (sequence.at && input.at < sequence.at)
		rejectCommand(
			"interrupt_timestamp_stale",
			"Interruption time precedes current facts.",
		);
	tx.sqlite
		.prepare(
			"INSERT INTO commands(command_id,client_command_id,request_hash,command_type,queue_scope,queue_seq,input_item_id,target_conversation_id,target_turn_id,status,applied_turn_id,created_at,updated_at,terminal_at) VALUES(?,?,?,?,?,?,?,?,?,'applied',?,?,?,?)",
		)
		.run(
			input.id,
			input.clientId,
			input.hash,
			input.type,
			scope,
			sequence.n,
			input.itemId ?? null,
			input.conversationId,
			input.oldTurn ?? null,
			input.replacementTurn ?? null,
			input.at,
			input.at,
			input.at,
		);
	const command = readCommandByIdSync(tx, input.id);
	if (!command) throw new Error("Interrupt Command insert was lost.");
	return command;
}
function publishTransition(
	tx: StorageTransaction,
	command: CommandRecord,
	value: TurnInterruptTransition & { scope?: TurnInterruptCleanupScope; reopenReminderSnapshot: { reopen_fired_reminder_ids?: string[] } },
	at: string,
) {
	const { scope, reopenReminderSnapshot: reopenReminderSnapshot, ...transition } = value;
	const applied = appendInterruptEventInTx(tx, {
		event_type: "command.applied",
		subject_kind: "command",
		subject_id: command.command_id,
		occurred_at: at,
		payload: { command_type: command.command_type, ...reopenReminderSnapshot },
	});
	const event = appendInterruptEventInTx(tx, {
		event_type: "interrupt.transitioned",
		subject_kind: "command",
		subject_id: command.command_id,
		occurred_at: at,
		caused_by_event_seq: applied,
		payload: transition,
	});
	if (scope)
		appendInterruptEventInTx(tx, {
			event_type: "interrupt.cleanup_required",
			subject_kind: "command",
			subject_id: command.command_id,
			occurred_at: at,
			caused_by_event_seq: event,
			payload: { transition_event_seq: event, scope },
		});
	if (transition.node_run_id)
		recomposeExecutionDependenciesInTx(
			tx,
			{ turn_id: transition.replacement_turn_id },
			at,
			{ continued_by_event_seq: event },
		);
}
type CleanupStep = {
	command_id: string;
	required_event_seq: number;
	scope: TurnInterruptCleanupScope;
	now?: string;
};
export function markTurnInterruptCleanupProgress(
	db: SessionDbHandle,
	input: CleanupStep & { completed_keys: string[] },
): TurnInterruptSummary {
	return markCleanup(db, input, "interrupt.cleanup_progress");
}
export function markTurnInterruptCleanupRetryRequired(
	db: SessionDbHandle,
	input: CleanupStep & { failure_codes: string[] },
): TurnInterruptSummary {
	return markCleanup(db, input, "interrupt.cleanup_retry_required");
}
export function markTurnInterruptCleanupPrepared(
	db: SessionDbHandle,
	input: CleanupStep,
): TurnInterruptSummary {
	return markCleanup(db, input, "interrupt.cleanup_prepared");
}
function markCleanup(
	db: SessionDbHandle,
	input: CleanupStep & { completed_keys?: string[]; failure_codes?: string[] },
	eventType:
		| "interrupt.cleanup_progress"
		| "interrupt.cleanup_retry_required"
		| "interrupt.cleanup_prepared",
): TurnInterruptSummary {
	return immediate(db, (tx) => {
		const summary = readTurnInterruptSummarySync(tx, input.command_id);
		if (
			!summary ||
			summary.cleanup.required_event_seq !== input.required_event_seq ||
			stableJson(summary.cleanup.scope) !== stableJson(input.scope)
		)
			throw new Error("interrupt_cleanup_scope_stale");
		const { command_id: ignoredId, now: ignoredNow, ...raw } = input;
		const base = {
			subject_kind: "command" as const,
			subject_id: input.command_id,
			occurred_at: input.now ?? nowIso(),
			caused_by_event_seq: input.required_event_seq,
		};
		const event =
			eventType === "interrupt.cleanup_progress"
				? {
						...base,
						event_type: eventType,
						payload: turnInterruptCleanupProgressSchema.parse(raw),
					}
				: eventType === "interrupt.cleanup_retry_required"
					? {
							...base,
							event_type: eventType,
							payload: turnInterruptCleanupRetrySchema.parse(raw),
						}
					: {
							...base,
							event_type: eventType,
							payload: turnInterruptCleanupStepSchema.parse(raw),
						};
		const allowed = turnInterruptCleanupKeys(input.scope),
			done = new Set(summary.cleanup.completed_keys);
		if (event.event_type === "interrupt.cleanup_progress") {
			if (event.payload.completed_keys.some((key) => !allowed.includes(key)))
				throw new Error("interrupt_cleanup_key_invalid");
			if (event.payload.completed_keys.every((key) => done.has(key)))
				return summary;
		}
		if (summary.cleanup.status === "prepared") return summary;
		if (
			eventType === "interrupt.cleanup_prepared" &&
			allowed.some((key) => !done.has(key))
		)
			throw new Error("interrupt_cleanup_incomplete");
		appendInterruptEventInTx(tx, event);

		notifyAfterCommit(tx, db);
		const result = readTurnInterruptSummarySync(tx, input.command_id);
		if (!result) throw new Error("Interrupt summary disappeared.");
		if (eventType === "interrupt.cleanup_prepared") appendTurnInterruptCleanupNoteInTx(tx, result, base.occurred_at);
		return result;
	});
}
function appendInterruptEventInTx(
	tx: StorageTransaction,
	draft: StoredEventDraft,
): number {
	const e = parseEventDraft(draft);
	return Number(
		tx.sqlite
			.prepare(
				"INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES(?,?,?,?,?,?)",
			)
			.run(
				e.event_type,
				e.occurred_at,
				e.subject_kind,
				e.subject_id,
				e.caused_by_event_seq,
				stableJson(e.payload),
			).lastInsertRowid,
	);
}
function interruptRequestHash(request: TurnInterruptRequest, content: unknown) {
	const { now: ignoredNow, input_content: ignoredContent, ...normalized } = request;
	return hashStableJson({
		command_type: "turn.interrupt_and_run",
		...normalized,
		input_content: content,
	});
}
function immediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate)
		throw new Error("Interrupt requires BEGIN IMMEDIATE.");
	return db.transactionImmediate(fn);
}
function notifyAfterCommit(tx: StorageTransaction, db: SessionDbHandle) {
	if (!tx.registerTransactionHooks)
		throw new Error("Interrupt requires transaction hooks.");
	tx.registerTransactionHooks({
		after_commit: () => {
			notifyCommandProgress(db);
			notifySessionExecutionChanged(db);
		},
	});
}
function knownRejection(error: unknown): SubmitCommandResult {
	if (
		error instanceof CommandAdmissionRejectedError ||
		error instanceof ConversationInputError
	)
		return rejectedCommandResult(error.code, error.message);
	throw error;
}

/** Real Run-now admission without creating a replacement or issuing cleanup. */
export function assertQueueRunNowAdmissionInTx(tx: StorageReader, request: QueueRunNowRequest, options: {runtimeAvailable:boolean}) {
	if (!options.runtimeAvailable)
		rejectCommand(
			"interrupt_runtime_unsupported",
			"Runtime interruption cleanup is unavailable.",
		);
	if (!request.queue_scope.startsWith("conversation:"))
		rejectCommand(
			"interrupt_queue_unsupported",
			"Only an ordinary Conversation input may Run now.",
		);
	const conversationId = request.queue_scope.slice("conversation:".length);
	const target = validatedTarget(tx, conversationId, request);
	const queue = readCommandQueueStateSync(tx, request.queue_scope);
	if (queue.snapshot_event_seq !== request.expected_snapshot_event_seq)
		rejectCommand(
			"interrupt_queue_stale",
			"Queue changed; refresh before Run now.",
		);
	const selected = readCommandByIdSync(tx, request.target_command_id);
	if (
		!selected ||
		selected.status !== "queued" ||
		selected.queue_scope !== request.queue_scope ||
		!selected.input_item_id ||
		!queue.ordered_command_ids.includes(selected.command_id) ||
		![
			"captain.send_message",
			"ainode.send_message",
			"steer.retarget_as_queue",
		].includes(selected.command_type)
	)
		rejectCommand(
			"interrupt_selected_stale",
			"The exact queued input is no longer available.",
		);
	assertReusableInputAllowedInTx(tx, conversationId, selected.input_item_id);
	if (readReminderCommandFlowRunBlockSync(tx, selected)) rejectCommand(REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE);
	return { target, selected, conversationId };
}
