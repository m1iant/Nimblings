import { assertConversationAttachmentsAllowedInTx, assertReusableInputAllowedInTx } from "./conversationAttachmentPolicy";
import { required } from "../writeChecks";
import { claimCaptainReportPendingInTx, assertCaptainReportBoundarySync } from "../notices/captainReportPending";
import { restartReportBypassesReopenHoldSync } from "../reopening/reopenReportInput";
import { claimFlowRunReopenRetriesInTx } from "../flowRuns/flowReopenRetry";
import { queuedChatParentSql } from "../agents/directChatParent";
import { readNoticeCommandReopenBlockSync, reopenReminderSnapshotInTx } from "../conversations/conversationReopenPolicy";
import { confirmReopenedNodeInterruptsInTx, interruptNodeConversationInTx } from "../flowRuns/nodeConversationInterrupt";
import { readCaptainFlowRunAdmissionBlock, messageAdmissionRejection } from "../sessions/runtimeAdmissionRules";
import { readReminderCommandFlowRunBlockSync, REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE } from "../notices/reminderFlowPolicy";
import { readNoticeCommandInterruptBlockSync } from "../conversations/conversationInterruptNoticePolicy";
import { readConversationRoomSync } from "../conversations/conversationRoom";
import { readConversationInterruptTargetSync } from "../conversations/turnInterruptState";
import { parseGraphSnapshot } from "../graphs/graphSnapshotCodec";
import { validateFlowRunInitialVariables } from "../flowRuns/flowVariablePolicy";
import { readInputDeliveryFenceSync } from "./inputDeliveryFence";
import { resumeNodeWorkInTx } from "../flowRuns/nodeWorkCountPolicy";
import { linkFlowRunAttemptInTx } from "../flowRuns/flowAttemptLinks";
import { queuedInputCommandType } from "./queuedInputKind";
import { readCommandQueueStateSync, readQueueScopeOwnerSync } from "./commandQueueState";
import { readExecutionScopeOperationsInTx } from "../operations/executionOperationScope";
import { admitInputRequestAnswer, type JsonObject } from "../../core";
import { linkAcceptedUserInputArtifactInTx } from "../operations/artifactLinkFactOwner";
import {
	type AINodeSendApplyTarget,
	readQueuedApplicationBlock,
} from "./commandQueueApplicationPolicy";
import type {
	AcceptedInput,
	AcceptedUserInputArtifactAdmission,
	CommandRecord,
	CommandRequest,
	CommandType,
	SubmitCommandResult,
} from "./commandTypes";
export type {
	AcceptedUserInputArtifactAdmission,
	CommandRecord,
	CommandRequest,
	CommandType,
	SubmitCommandResult,
} from "./commandTypes";
import {
	appendAcceptedItemInTx,
	appendAttachmentOnlyAcceptedUserItemInTx,
} from "../conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../conversations/turnWriter";
import {
	completeToolInvocationInTx,
} from "../operations/toolInvocationWriter";
import { insertEventInTx } from "../eventInsert";
import { applyTurnAbandon, applyTurnRetry, assertNamedAgentTurnTarget, assertCaptainTurnTarget } from "./commandTurnRetry";
import {
	assertNamedAgentTurnExactRetryBoundaryInTx,
	continueFlowRunFromPauseInTx,
	continueTurnFromPauseInTx,
	pauseFlowRunAtSafeBoundaryInTx,
	pauseTurnAtSafeBoundaryInTx,
	recomposeExecutionDependenciesInTx,
	reconcileFlowRunWaitingInTx,
} from "../sessions/executionDependencyFactOwner";
import { settleManagedShellInTx } from "../operations/executionArtifactFactOwner";
import { createFlowRunInTx } from "../flowRuns/flowRunWriter";
import { createNodeRunInTx } from "../flowRuns/nodeRunWriter";
import { readSnapshotFlowRunAdmissionBlock } from "../agents/teammateRunAdmission";
import type { TeammateIdleRuntime } from "../agents/teammateIdleFactReader";
import {
	readFlowRunClosure,
	stopExactTurnInTx,
	terminalizeScopeOperations,
	prepareScopeOperationFence,
	terminalizeDescendantTurns,
} from "../sessions/executionScopeStop";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import { prepareInputAnswerToolResultItemInTx } from "../operations/toolResultItemWriter";
import { newStorageId, nowIso, sha256Hex, stableJson } from "../utils";
import { readSessionExecutionStateSync, notifySessionExecutionChanged, sessionExecutionAdmissionRejection } from "../sessions/sessionExecutionControl";
import { readSessionKillInProgressSync } from "../sessions/sessionStopDeferral";
import { isRuntimeNoticeCommand } from "../notices/noticeCommandFacts";

export type CommandStoreFailurePoint =
	| "after_flow_stop_owner_fence";

let commandStoreFailureInjector:
	| ((point: CommandStoreFailurePoint) => void)
	| null = null;

export function setCommandStoreFailureInjectorForTesting(
	injector: ((point: CommandStoreFailurePoint) => void) | null,
): void {
	commandStoreFailureInjector = injector;
}

type FlowRunApplyPreflight = (
	tx: StorageTransaction,
	command: CommandRecord,
) => { ok: true } | { ok: false; code: string; message: string };

type AcceptedUserInputArtifactDescriptor = Omit<
	AcceptedUserInputArtifactAdmission,
	"artifact_id"
> & {
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	sha256: string;
};

type QueuedUserInputCommandRequest = Extract<
	CommandRequest,
	{ command_type: "captain.send_message" | "ainode.send_message" }
>;

export class CommandAdmissionRejectedError extends Error {
	readonly code: string;

	constructor(code: string, message: string, readonly details?: import("../../core").FlowTeammatesBusyDetails) {
		super(message);
		this.name = "CommandRejectedError";
		this.code = code;
	}
}

export function submitCommand(
	db: SessionDbHandle,
	request: CommandRequest,
	options: {
		aiNodeAdmissionTarget?: AINodeSendApplyTarget;
		maxNodeRunsPerFlowRun?: number | null;
		flowStopShellOutcome?: "cancelled" | "unknown";
		/** The host's held processes, for the Teammate idle check a restart makes before it creates a FlowRun. */
		teammateIdleRuntime?: () => TeammateIdleRuntime;
	} = {},
): SubmitCommandResult {
	const result = submitCommandOwned(db, request, options);
	if (result.kind === "accepted" || result.kind === "idempotent") notifySessionExecutionChanged(db);
	return result;
}

/**
 * Command-admission composition point for an existing uploaded Artifact.
 * The allocated Artifact id is a server-side effect identity, while its
 * durable content identity and requested link coordinates participate in the
 * complete normalized request hash.
 */
export function submitCommandWithAcceptedUserInputArtifacts(
	db: SessionDbHandle,
	request: QueuedUserInputCommandRequest,
	artifacts: readonly AcceptedUserInputArtifactAdmission[],
	options: { aiNodeAdmissionTarget?: AINodeSendApplyTarget } = {},
): SubmitCommandResult {
	if (artifacts.length === 0) {
		throw new Error("Accepted user input Artifact admission requires a link.");
	}
	return submitCommandOwned(db, request, {
		aiNodeAdmissionTarget: options.aiNodeAdmissionTarget,
		allow_attachment_only_input: true,
		request_hash_extension: (tx) => {
			if (!readCommandByClientIdSync(tx, request.client_command_id))
				assertConversationAttachmentsAllowedInTx(tx, request.conversation_id, undefined, artifacts.some(a => a.role === "attachment"));
			return { accepted_user_input_artifacts: readAcceptedUserInputArtifactDescriptors(tx, artifacts) };
		},
		afterAccepted: (tx, command) => {
			if (!command.input_item_id) {
				throw new Error("Accepted user input Command is missing its Item.");
			}
			for (const artifact of artifacts) {
				linkAcceptedUserInputArtifactInTx(tx, artifact.artifact_id, {
					conversation_item_id: command.input_item_id,
					command_id: command.command_id,
					role: artifact.role,
					ordinal: artifact.ordinal,
				});
			}
		},
	});
}

/** Internal composition seam; exported only from this module for content admission. */
export function submitCommandOwned(
	db: SessionDbHandle,
	request: CommandRequest,
	options: {
		aiNodeAdmissionTarget?: AINodeSendApplyTarget;
		maxNodeRunsPerFlowRun?: number | null;
		flowStopShellOutcome?: "cancelled" | "unknown";
		teammateIdleRuntime?: () => TeammateIdleRuntime;
		allow_attachment_only_input?: boolean;
		prepareRequest?: (tx: StorageTransaction, request: CommandRequest) => CommandRequest;
		request_hash_extension?: (tx: StorageTransaction) => JsonObject;
		afterAccepted?: (
			tx: StorageTransaction,
			command: CommandRecord,
		) => void;
	} = {},
): SubmitCommandResult {
	if (!["session.pause", "session.continue", "captain.send_message", "ainode.send_message", "graph.run", "input.answer", "turn.pause", "turn.continue", "turn.retry_interrupted", "turn.abandon_interrupted", "flow.pause", "flow.continue", "flow.stop", "flow.restart", "conversation.interrupt"].includes(request.command_type))
		return { kind: "rejected", code: "command_type_unsupported", message: "Unsupported Command type." };
	const admittedRequest = admitInputAnswerCommandRequest(request);
	if (admittedRequest.kind === "rejected") return admittedRequest;
	try {
		return immediate(db, (tx) => {
			// A cancellation receipt fences delayed delivery before image/content admission, including a message
			// that would have answered Captain's questionnaire.
			if ((request.command_type === "captain.send_message" || request.command_type === "ainode.send_message" || request.command_type === "input.answer") &&
				!readCommandByClientIdSync(tx, request.client_command_id) && readInputDeliveryFenceSync(tx, request.client_command_id)) {
				return {kind:"rejected", code:"input_delivery_cancelled", message:"This input was cancelled before delivery."} as const;
			}
			const result = submitCommandInTx(tx, options.prepareRequest?.(tx, admittedRequest.request) ?? admittedRequest.request, {
				aiNodeAdmissionTarget: options.aiNodeAdmissionTarget,
				maxNodeRunsPerFlowRun: options.maxNodeRunsPerFlowRun,
				flowStopShellOutcome: options.flowStopShellOutcome,
				teammateIdleRuntime: options.teammateIdleRuntime,
				allow_attachment_only_input: options.allow_attachment_only_input,
				request_hash_extension: options.request_hash_extension?.(tx),
				afterAccepted: options.afterAccepted,
			});
			return result;
		});
	} catch (error) {
		if (error instanceof CommandAdmissionRejectedError) {
			return { kind: "rejected", code: error.code, message: error.message, ...(error.details ? {details:error.details} : {}) };
		}
		throw error;
	}
}

function admitInputAnswerCommandRequest(
	request: CommandRequest,
):
	| { kind: "admitted"; request: CommandRequest }
	| Extract<SubmitCommandResult, { kind: "rejected" }> {
	if (request.command_type !== "input.answer") {
		return { kind: "admitted", request };
	}
	const admission = admitInputRequestAnswer(request.answer);
	if (!admission.ok) {
		return {
			kind: "rejected",
			code: admission.code,
			message: admission.message,
		};
	}
	return {
		kind: "admitted",
		request: { ...request, answer: admission.answer },
	};
}

function submitCommandInTx(
	tx: StorageTransaction,
	request: CommandRequest,
	options: {
		replacement_source_id?: string;
		aiNodeAdmissionTarget?: AINodeSendApplyTarget;
		maxNodeRunsPerFlowRun?: number | null;
		flowStopShellOutcome?: "cancelled" | "unknown";
		teammateIdleRuntime?: () => TeammateIdleRuntime;
		allow_attachment_only_input?: boolean;
		request_hash_extension?: JsonObject;
		afterAccepted?: (tx: StorageTransaction, command: CommandRecord) => void;
	} = {},
): SubmitCommandResult {
	const requestHash = normalizedRequestHash(
		request,
		options.request_hash_extension,
	);
	const existing = readCommandByClientIdSync(tx, request.client_command_id);
	if (existing) {
		if (existing.request_hash === requestHash)
			return { kind: "idempotent", command: existing };
		return {
			kind: "conflict",
			existing_command_id: existing.command_id,
			existing_request_hash: existing.request_hash,
		};
	}

	const at = request.now ?? nowIso();
	const commandId = request.server_ids?.command_id ?? newStorageId("command");
	const shape = requestShape(request, tx);
	if (!options.replacement_source_id) assertCommandAdmissionInTx(tx, request, options.aiNodeAdmissionTarget);
	const queueSeq = nextQueueSequence(tx, shape.queue_scope);
	let inputItemId: string | undefined;
	if ("input" in request) {
		assertConversationAttachmentsAllowedInTx(tx, request.conversation_id, request.input.json);
		const attachmentOnly =
			request.input.text === undefined && request.input.json === undefined;
		assertAcceptedInput(
			request.input,
			options.allow_attachment_only_input === true,
		);
		inputItemId = attachmentOnly
			? appendAttachmentOnlyAcceptedUserItemInTx(tx, {
					item_id: request.server_ids?.input_item_id,
					conversation_id: request.conversation_id,
					created_at: at,
				}).item_id
			: appendAcceptedItemInTx(tx, {
					item_id: request.server_ids?.input_item_id,
					conversation_id: request.conversation_id,
					item_kind: "user_input",
					text_body: request.input.text,
					json_body: request.input.json,
					created_at: at,
				}).item_id;
	}

	claimCaptainReportPendingInTx(tx, request, at);
	const effect = isQueueableRequest(request)
		? undefined
		: applyImmediateEffect(
				tx,
				request,
				at,
				inputItemId,
				options.maxNodeRunsPerFlowRun,
				options.flowStopShellOutcome,
				options.teammateIdleRuntime,
				commandId,
			);
	insertCommand(tx, {
		command_id: commandId,
		client_command_id: request.client_command_id,
		request_hash: requestHash,
		command_type: request.command_type,
		queue_scope: shape.queue_scope,
		queue_seq: queueSeq,
		input_item_id: inputItemId,
		answer_json:
			request.command_type === "input.answer"
				? stableJson(request.answer)
				: undefined,
		target_graph_id: shape.target_graph_id,
		target_graph_snapshot_id: shape.target_graph_snapshot_id,
		target_conversation_id: shape.target_conversation_id,
		target_turn_id: shape.target_turn_id,
		expected_retryable_event_seq: shape.expected_retryable_event_seq,
		captain_pending_choice: shape.captain_pending_choice,
		target_flow_run_id: shape.target_flow_run_id,
		target_input_request_id: shape.target_input_request_id,
		initial_variables_json: shape.initial_variables_json,
		continue_from_node_run_id: shape.continue_from_node_run_id,
		status: effect ? "applied" : "queued",
		applied_turn_id: effect?.applied_turn_id,
		applied_flow_run_id: effect?.applied_flow_run_id,
		at,
	});
	options.afterAccepted?.(tx, requiredCommand(readCommandByIdSync(tx, commandId), commandId));

	if (effect?.recompose_turn_id) {
		recomposeExecutionDependenciesInTx(
			tx,
			{ turn_id: effect.recompose_turn_id },
			at,
			{
				continued_by_event_seq: effect.continued_by_event_seq,
			},
		);
	} else if (effect?.recompose_node_run_id) {
		recomposeExecutionDependenciesInTx(
			tx,
			{ node_run_id: effect.recompose_node_run_id },
			at,
			{
				continued_by_event_seq: effect.continued_by_event_seq,
			},
		);
	}
	insertEventInTx(tx, {
		event_type: effect ? "command.applied" : "command.accepted",
		subject_kind: "command",
		subject_id: commandId,
		occurred_at: at,
		payload: { command_type: request.command_type, ...reopenReminderSnapshotInTx(tx, effect?.applied_turn_id) },
	});
	return {
		kind: "accepted",
		command: requiredCommand(readCommandByIdSync(tx, commandId), commandId),
		...(effect?.ended_turn_ids ? { ended_turn_ids: effect.ended_turn_ids } : {}),
	};
}

export function applyQueuedCommand(
	db: SessionDbHandle,
	commandId: string,
	serverIds: { turn_id?: string; flow_run_id?: string } = {},
	now = nowIso(),
	options: {
		flowRunPreflight?: FlowRunApplyPreflight;
		/** The host's held processes, for the Teammate idle check made in this transaction before a FlowRun is created. */
		teammateIdleRuntime?: () => TeammateIdleRuntime;
	} = {},
): CommandRecord {
	return immediate(db, (tx) => {
		const command = requiredCommand(
			readCommandByIdSync(tx, commandId),
			commandId,
		);
		if (command.status !== "queued") return command;
		if (readSessionExecutionStateSync(tx).status !== "running") return command;
		// A Kill that has not finished its cleanup lets queued input wait: nothing new starts until its completion step is written.
		if (readSessionKillInProgressSync(tx)) return command;
		if (readAutomaticConversationInputCommandIdSync(tx, command.queue_scope) !== commandId) return command;
		const applicationCommand = command.command_type === "steer.retarget_as_queue" ? { ...command, command_type: queuedInputCommandType(tx, command) } : command;
		const blocked = readQueuedApplicationBlock(tx, applicationCommand);
		if (blocked?.kind === "wait") return command;
		if (blocked?.kind === "stale") {
			return failQueuedCommandInTx(
				tx,
				command,
				blocked.code,
				blocked.message,
				now,
			);
		}
		if (command.command_type === "graph.run" && options.flowRunPreflight) {
			const preflight = options.flowRunPreflight(tx, command);
			if (!preflight.ok) {
				return failQueuedCommandInTx(
					tx,
					command,
					preflight.code,
					preflight.message,
					now,
				);
			}
		}
		if (command.command_type === "graph.run") {
			// The check and the FlowRun's creation share this transaction, so a dispatch cannot slip in between them.
			const snapshotId = command.target_graph_snapshot_id ?? (tx.sqlite
				.prepare("SELECT selected_snapshot_id FROM graphs WHERE graph_id=?")
				.get(command.target_graph_id) as { selected_snapshot_id: string } | undefined | null)?.selected_snapshot_id;
			const busy = snapshotId
				? readSnapshotFlowRunAdmissionBlock(tx, snapshotId, options.teammateIdleRuntime)
				: undefined;
			if (busy) return failQueuedCommandInTx(tx, command, busy.code, busy.message, now, {blockers:busy.blockers});
		}
		let effect: CommandEffect;
		if (
			applicationCommand.command_type === "captain.send_message" ||
			applicationCommand.command_type === "ainode.send_message"
		) {
			try {
				effect = applyQueuedSend(tx, applicationCommand, serverIds.turn_id, now);
			} catch (error) {
				if (!(error instanceof CommandAdmissionRejectedError) || error.code !== "nimbling_attachments_unsupported") throw error;
				return failQueuedCommandInTx(tx, command, error.code, error.message, now);
			}
		} else if (command.command_type === "graph.run") {
			effect = applyQueuedFlowRun(tx, command, serverIds.flow_run_id, now);
		} else {
			throw new Error(
				`Nonqueueable Command was stored queued: ${command.command_type}`,
			);
		}
		return settleQueuedApplicationInTx(tx, command, effect, now);
	});
}

/** A runtime notice was chosen to start (Run now, Guide) while its Teammate is in a graph node's room: it stays owed until it leaves. */
export const RUNTIME_NOTICE_IN_NODE_ROOM_CODE = "runtime_notice_in_node_room";

/**
 * The queued command that may start next in `queueScope`. Skip notices held by a direct user Interrupt, and a Teammate's notices
 * while it is in a graph node's room (rule 7). The stored FIFO is unchanged: its first eligible input goes instead, including a
 * user's message or a notice from newer work. Undefined while the queue is held or all its inputs must wait.
 */
export function readAutomaticConversationInputCommandIdSync(tx: StorageReader, queueScope: string): string | undefined {
	const state = readCommandQueueStateSync(tx, queueScope);
	if (state.held) return state.hold ? state.ordered_command_ids.find(id => restartReportBypassesReopenHoldSync(tx, id, state.hold!)) : undefined;
    return effectiveConversationInputHeadInTx(tx, state.ordered_command_ids);
}

/** Display candidate in original queue order, ignoring Queue Hold. Dispatch must use the automatic reader above. */
export function readEffectiveConversationInputCommandIdSync(tx: StorageReader, queueScope: string): string | undefined {
	return effectiveConversationInputHeadInTx(tx, readCommandQueueStateSync(tx, queueScope).ordered_command_ids);
}

function effectiveConversationInputHeadInTx(tx: StorageReader, orderedCommandIds: readonly string[]): string | undefined {
	const head = orderedCommandIds[0];
	const held = (commandId: string) => isOwedNoticeReopenHeldInTx(tx, commandId) || isOwedNoticeInRoomInTx(tx, commandId)
		|| !!readNoticeCommandInterruptBlockSync(tx, requiredCommand(readCommandByIdSync(tx, commandId), commandId))
		|| !!readReminderCommandFlowRunBlockSync(tx, requiredCommand(readCommandByIdSync(tx, commandId), commandId));
	if (!head || !held(head)) return head;
	return orderedCommandIds.find((commandId) => !held(commandId));
}

function isOwedNoticeReopenHeldInTx(tx: StorageReader, commandId: string): boolean {
	const command = requiredCommand(readCommandByIdSync(tx, commandId), commandId);
	return Boolean(
		command.target_conversation_id &&
		isRuntimeNoticeCommand(tx, command) &&
		readNoticeCommandReopenBlockSync(tx, command),
	);
}

/** A Teammate's queued runtime notice whose Conversation is in a graph node's room right now. */
function isOwedNoticeInRoomInTx(tx: StorageReader, commandId: string): boolean {
	const command = readCommandByIdSync(tx, commandId);
	if (!command || command.command_type !== "ainode.send_message" || !command.target_conversation_id) return false;
	if (!isRuntimeNoticeCommand(tx, command)) return false;
	return readConversationRoomSync(tx, command.target_conversation_id).kind !== "none";
}

/**
 * Applies the automatic head of every idle non-Captain Conversation queue. A
 * queued AINode message waits only for the Conversation to have no working
 * Turn (a paused node Turn does not count); it then becomes a direct chat Turn
 * that the agent runtime answers. Returns the Commands applied in this pass.
 */
export function applyIdleConversationQueuedSends(
	db: SessionDbHandle,
	input: { now?: string; ids?: { next(prefix: string): string } } = {},
): CommandRecord[] {
	failLegacyNimblingSteers(db, input.now ?? nowIso());
	// Every queued input of a non-Captain Conversation: AINode-page messages and
	// Guide input turned back into the queue. Captain keeps its own dispatcher.
	const scopes = db.sqlite
		.prepare(`
			SELECT DISTINCT command.queue_scope FROM commands command
			JOIN conversations conversation ON 'conversation:' || conversation.conversation_id = command.queue_scope
			LEFT JOIN actors actor ON actor.actor_id = conversation.owner_actor_id
			WHERE command.command_type IN ('ainode.send_message','steer.retarget_as_queue')
			  AND command.status='queued' AND (actor.actor_kind IS NULL OR actor.actor_kind <> 'captain')
			ORDER BY command.queue_scope
		`)
		.all() as Array<{ queue_scope: string }>;
	const applied: CommandRecord[] = [];
	for (const scope of scopes) {
		const command = applyIdleConversationQueueHead(db, scope.queue_scope, input);
		if (command) applied.push(command);
	}
	return applied;
}

/**
 * One non-Captain Conversation queue's step of `applyIdleConversationQueuedSends`: its automatic head (none while the queue is held) is
 * applied unless an older chat message sent before it still waits (that one goes first). The head is whatever the queue holds first,
 * not necessarily the command the caller just submitted. Returns the applied command, or undefined when nothing was applied.
 */
export function applyIdleConversationQueueHead(
	db: SessionDbHandle,
	queueScope: string,
	input: { now?: string; ids?: { next(prefix: string): string } } = {},
): CommandRecord | undefined {
	for (;;) {
		const head = readAutomaticConversationInputCommandIdSync(db, queueScope);
		if (!head) return undefined;
		// A chat message sent earlier from the Teammate page is answered first.
		const olderChat = db.sqlite
			.prepare(`
				SELECT 1 FROM commands command
				JOIN conversation_items head_item ON head_item.item_id=command.input_item_id
				JOIN conversation_items chat ON chat.conversation_id=head_item.conversation_id
				WHERE command.command_id=? AND chat.item_id GLOB 'item_agent_direct_*'
				  AND NOT EXISTS(SELECT 1 FROM conversations c JOIN actors a ON a.actor_id=c.owner_actor_id WHERE c.conversation_id=chat.conversation_id AND a.actor_kind='nimbling')
				  AND chat.item_ordinal < head_item.item_ordinal
				  AND NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=chat.item_id)
				LIMIT 1
			`)
			.get(head);
		if (olderChat) return undefined;
		const command = applyQueuedCommand(
			db,
			head,
			{ turn_id: input.ids?.next("turn") },
			input.now ?? nowIso(),
		);
		if (command.status === "failed" && command.failure_code === "nimbling_attachments_unsupported") continue;
		return command.status === "applied" ? command : undefined;
	}
}

/** Caller owns exact active/idle scope checks; deliberately ignores automatic Head/Hold. */
export function applySelectedQueueInputInTx(
	tx: StorageTransaction,
	commandId: string,
	turnId: string,
	at: string,
	/** "Run now" inside a node's room: the replacement Turn continues that node. */
	bindNodeRunId?: string,
): CommandRecord {
	const command = requiredCommand(readCommandByIdSync(tx, commandId), commandId);
	const kind = queuedInputCommandType(tx, command);
	if (command.status !== "queued" || !kind || !command.input_item_id)
		throw new CommandAdmissionRejectedError(
			"interrupt_selected_stale",
			"Selected input is no longer queued.",
		);
	const effect = applyQueuedSend(tx, { ...command, command_type: kind }, turnId, at, bindNodeRunId);
	return settleQueuedApplicationInTx(tx, command, effect, at);
}
function settleQueuedApplicationInTx(
	tx: StorageTransaction,
	command: CommandRecord,
	effect: CommandEffect,
	now: string,
): CommandRecord {
	const commandId = command.command_id;
	const changed = tx.sqlite
		.prepare(`
		UPDATE commands SET status='applied', applied_turn_id=?,
		  applied_flow_run_id=?, updated_at=?, terminal_at=?
		WHERE command_id=? AND status='queued'
		`)
		.run(
			effect.applied_turn_id ?? null,
			effect.applied_flow_run_id ?? null,
			now,
			now,
			commandId,
		);
	requireOne(changed.changes, `command_application_lost: ${commandId}`);
	insertEventInTx(tx, {
		event_type: "command.applied",
		subject_kind: "command",
		subject_id: commandId,
		occurred_at: now,
		payload: { command_type: command.command_type, ...reopenReminderSnapshotInTx(tx, effect.applied_turn_id) },
	});
	return requiredCommand(readCommandByIdSync(tx, commandId), commandId);
}

function failLegacyNimblingSteers(db: SessionDbHandle, at: string) {
	const pending = db.sqlite.prepare(`SELECT q.command_id FROM commands q
		JOIN conversations c ON c.conversation_id=q.target_conversation_id
		JOIN actors a ON a.actor_id=c.owner_actor_id AND a.actor_kind='nimbling'
		WHERE q.command_type='turn.steer' AND q.status='queued'`).all() as { command_id:string }[];
	if (!pending.length) return;
	immediate(db, tx => {
		for (const {command_id} of pending) {
			const command = readCommandByIdSync(tx,command_id);
			if (command?.status !== "queued" || !command.input_item_id || !command.target_conversation_id) continue;
			try { assertReusableInputAllowedInTx(tx,command.target_conversation_id,command.input_item_id); }
			catch (error) {
				if (!(error instanceof CommandAdmissionRejectedError) || error.code !== "nimbling_attachments_unsupported") throw error;
				failQueuedCommandInTx(tx,command,error.code,error.message,at);
			}
		}
	});
}

function failQueuedCommandInTx(
	tx: StorageTransaction,
	command: CommandRecord,
	code: string,
	message: string,
	at: string,
	details?: import("../../core").FlowTeammatesBusyDetails,
): CommandRecord {
	const changed = tx.sqlite
		.prepare(`
			UPDATE commands SET status='failed', failure_code=?, failure_json=?,
			  updated_at=?, terminal_at=?
			WHERE command_id=? AND status='queued'
		`)
		.run(code, stableJson({ message, ...(details ? {details} : {}) }), at, at, command.command_id);
	requireOne(changed.changes, `command_failure_lost: ${command.command_id}`);
	insertEventInTx(tx, {
		event_type: "command.failed",
		subject_kind: "command",
		subject_id: command.command_id,
		occurred_at: at,
		payload: { command_type: command.command_type, failure_code: code },
	});
	return requiredCommand(
		readCommandByIdSync(tx, command.command_id),
		command.command_id,
	);
}

export function cancelQueuedCommand(
	db: SessionDbHandle, commandId: string, now = nowIso(),
): CommandRecord {
	return immediate(db, (tx) => cancelQueuedCommandInTx(tx, commandId, now));
}

export function cancelQueuedCommandInTx(
	tx: StorageTransaction, commandId: string, now = nowIso(),
): CommandRecord {
	const changed = tx.sqlite.prepare(`
		UPDATE commands SET status='cancelled', updated_at=?, terminal_at=?
		WHERE command_id=? AND status='queued'
	`).run(now, now, commandId);
	requireOne(changed.changes, `command_not_queued: ${commandId}`);
	insertEventInTx(tx, {
		event_type: "command.cancelled", subject_kind: "command", subject_id: commandId,
		occurred_at: now, payload: {},
	});
	return requiredCommand(readCommandByIdSync(tx, commandId), commandId);
}

/** Management-only replacement of an exact still-queued ordinary input. */
export function submitQueueReplacementInputInTx(
	tx: StorageTransaction, sourceCommandId: string, request: QueuedUserInputCommandRequest,
	afterAccepted: (tx: StorageTransaction, command: CommandRecord) => void,
): SubmitCommandResult {
	const source = readCommandByIdSync(tx, sourceCommandId);
	if (source?.status !== "queued" || queuedInputCommandType(tx, source) !== request.command_type ||
		source.target_conversation_id !== request.conversation_id ||
		!readQueueScopeOwnerSync(tx, source.queue_scope)) {
		throw new CommandAdmissionRejectedError("queue_edit_target_stale", "Queue input is no longer editable.");
	}
	if (isRuntimeNoticeCommand(tx, source)) throw new CommandAdmissionRejectedError("queue_notice_not_editable", "A runtime notice can be cancelled but not edited.");
	return submitCommandInTx(tx, request, { replacement_source_id: sourceCommandId, afterAccepted: afterAccepted });
}

const COMMAND_COLUMNS = [
	"command_id", "client_command_id", "request_hash", "command_type",
	"queue_scope", "queue_seq", "input_item_id", "answer_json",
	"target_graph_id", "target_graph_snapshot_id", "target_conversation_id",
	"target_turn_id", "expected_retryable_event_seq", "captain_pending_choice", "target_flow_run_id", "target_reminder_id",
	"target_input_request_id", "initial_variables_json", "continue_from_node_run_id", "status", "applied_turn_id",
	"applied_flow_run_id", "failure_code", "failure_json", "created_at",
	"updated_at", "terminal_at",
] satisfies readonly (keyof CommandRecord)[];
const COMMAND_SELECT = COMMAND_COLUMNS.join(", ");

export function readCommandByClientIdSync(
	tx: StorageReader,
	clientCommandId: string,
): CommandRecord | null {
	return tx.sqlite
		.prepare(`SELECT ${COMMAND_SELECT} FROM commands WHERE client_command_id = ?`)
		.get(clientCommandId) as CommandRecord | null;
}

export function readCommandByIdSync(
	tx: StorageReader,
	commandId: string,
): CommandRecord | null {
	return tx.sqlite
		.prepare(`SELECT ${COMMAND_SELECT} FROM commands WHERE command_id = ?`)
		.get(commandId) as CommandRecord | null;
}

function isQueueableRequest(request: CommandRequest): boolean {
	return (
		request.command_type === "captain.send_message" ||
		request.command_type === "graph.run" ||
		request.command_type === "ainode.send_message"
	);
}

function applyImmediateEffect(
	tx: StorageTransaction,
	request: CommandRequest,
	at: string,
	acceptedInputItemId?: string,
	maxNodeRunsPerFlowRun?: number | null,
	flowRunStopShellOutcome: "cancelled" | "unknown" = "cancelled",
	teammateIdleRuntime?: () => TeammateIdleRuntime,
	commandId?: string,
): CommandEffect {
	switch (request.command_type) {
		case "session.pause":
		case "session.continue":
			return {};
		case "captain.send_message":
		case "graph.run":
			throw new Error(
				`${request.command_type} must be applied from its FIFO lane.`,
			);
		case "ainode.send_message":
			throw new Error("ordinary AINode send must be queued");
		case "input.answer":
			return applyInputAnswer(tx, request, at);
		case "turn.pause":
			assertCaptainTurnTarget(tx, request.conversation_id, request.turn_id);
			return applyTurnPause(tx, request.turn_id, at);
		case "turn.continue":
			assertCaptainTurnTarget(tx, request.conversation_id, request.turn_id);
			return applyTurnContinue(tx, request.turn_id, at);
		case "turn.abandon_interrupted":
			assertNamedAgentTurnTarget(tx, request.conversation_id, request.turn_id);
			return applyTurnAbandon(tx, request, at);
		case "turn.retry_interrupted":
			assertNamedAgentTurnTarget(tx, request.conversation_id, request.turn_id);
			return applyTurnRetry(tx, request, at);
		case "flow.pause":
			return applyFlowRunPause(tx, request.flow_run_id, at);
		case "flow.continue":
			return applyFlowRunContinue(tx, request.flow_run_id, at,request.client_command_id,maxNodeRunsPerFlowRun);
		case "flow.stop":
			return applyFlowRunStop(
				tx,
				request.flow_run_id,
				at,
				flowRunStopShellOutcome,
			);
		case "flow.restart":
			return applyFlowRunRestart(tx, request, at, teammateIdleRuntime);
		case "conversation.interrupt":
			return applyConversationInterrupt(tx, request, at, commandId!);
	}
}

/**
 * "Interrupt the conversation": stop what the Conversation is doing right now
 * without closing it. A node Turn ends and keeps its task room until cleanup is
 * observed and the user replies. A direct chat reply and a Captain Turn also end
 * (`interrupted`): their foreground work ends, nothing
 * they started in the background does.
 */
function applyConversationInterrupt(
	tx: StorageTransaction,
	request: Extract<CommandRequest, { command_type: "conversation.interrupt" }>,
	at: string,
	commandId: string,
): CommandEffect {
	const target = assertConversationInterruptAdmissionInTx(tx, request);
	if (target.kind === "ainode" && target.node_run_id && target.flow_run_id) {
		const stopped = interruptNodeConversationInTx(tx, commandId, target.expected_turn_id, at);
		return { ended_turn_ids: stopped.ended_turn_ids, recompose_node_run_id: target.node_run_id };
	}
	// A Captain Turn or a direct chat reply (Teammate, nimbling): the current reply stops, the Conversation stays open for the
	// next message. Only this Turn and what it waits for: its background work (a background command, a notify round, a
	// reminder, a Flow) goes on. A background round's own Interrupt tells the Agent that started it who stopped it.
	// The stored fact is `interrupted` (the Conversation-interrupt rule of the Command table), not Captain Stop's `cancelled`.
	const stopped = stopExactTurnInTx(tx, target.expected_turn_id, "interrupted", at, "this_turn_only", undefined, { kind: "user" });
	return { ended_turn_ids: stopped.ended_turn_ids };
}

/**
 * A queued send becomes a fresh Turn of the Conversation's owner. Outside a node
 * room it is direct chat and binds no NodeRun. When the owner's node waits after
 * a plain-text reply, the send is that reply: its Turn continues the node. Run
 * now inside a node room passes the node to bind (`bindNodeRunId`).
 */
function applyQueuedSend(
	tx: StorageTransaction,
	command: CommandRecord,
	turnId: string | undefined,
	at: string,
	bindNodeRunId?: string,
): CommandEffect {
    if (command.command_type === "captain.send_message" && command.captain_pending_choice === "resume_with_report") {
        assertCaptainReportBoundarySync(tx, command.target_conversation_id!, command.target_turn_id!, command.expected_retryable_event_seq!);
        return applyTurnRetry(tx,{client_command_id:command.client_command_id,command_type:"turn.retry_interrupted",conversation_id:command.target_conversation_id!,turn_id:command.target_turn_id!,server_ids:{turn_id:turnId}},at);
    }
	if (command.input_item_id && command.target_conversation_id && command.command_type === "ainode.send_message")
		assertReusableInputAllowedInTx(tx, command.target_conversation_id, command.input_item_id);
	const owner = tx.sqlite
		.prepare(`
			SELECT c.owner_actor_id, c.owner_discriminator, a.teammate_id,
			  ${queuedChatParentSql("c.conversation_id", "c.owner_actor_id")} AS chat_parent_turn_id
			FROM conversations c LEFT JOIN actors a ON a.actor_id=c.owner_actor_id
			WHERE c.conversation_id=? AND c.closed_at IS NULL
		`)
		.get(command.target_conversation_id) as {
		owner_actor_id: string | null;
		owner_discriminator: "actor_default_ai_node" | null;
		teammate_id: string | null;
		chat_parent_turn_id: string | null;
	} | null;
	if (!owner)
		throw new CommandAdmissionRejectedError(
			"conversation_stale",
			"Conversation is closed or missing.",
		);
	// While an AINode waits after a plain reply (its latest Turn ended
	// without completing the node), the user's message continues that node.
	// At any other time a message to the Conversation is direct chat.
	const room = command.command_type === "ainode.send_message"
		? readConversationRoomSync(tx, required(command.target_conversation_id, "target Conversation"))
		: undefined;
	// A runtime notice is never an answer to a node (rule 7): it is owed while the Teammate is in a node's room. Run now passes
	// the node it captured before stopping the Turn that worked there (after which the room reads as none): that refuses too.
	if ((bindNodeRunId || (room && room.kind !== "none")) && isRuntimeNoticeCommand(tx, command))
		throw new CommandAdmissionRejectedError(
			RUNTIME_NOTICE_IN_NODE_ROOM_CODE,
			"A runtime notice waits until the Teammate has left the graph node.",
		);
	if (readReminderCommandFlowRunBlockSync(tx, command))
		throw new CommandAdmissionRejectedError(REMINDER_NOTICE_FLOW_HELD_CODE, REMINDER_NOTICE_FLOW_HELD_MESSAGE);
	const waitingNode = room?.kind === "waiting_reply" ? { node_run_id: room.node_run_id } : undefined;
	// The reply gives the waiting node work again: its Flow runs, not waits for the user.
	if (room?.kind === "waiting_reply" && !bindNodeRunId) reconcileFlowRunWaitingInTx(tx, room.flow_run_id, true, at);
	const turn = createTurnInTx(tx, {
		turn_id: turnId,
		conversation_id: required(
			command.target_conversation_id,
			"target Conversation",
		),
		input_item_id: required(command.input_item_id, "input Item"),
		actor_id: owner.owner_actor_id ?? undefined,
		parent_turn_id: owner.chat_parent_turn_id ?? undefined,
		actor_discriminator: owner.owner_discriminator ?? undefined,
		node_run_id: bindNodeRunId ?? waitingNode?.node_run_id,
		execution_teammate_id: owner.teammate_id ?? undefined,
		created_at: at,
	});
	return { applied_turn_id: turn.turn_id };
}

function applyQueuedFlowRun(
	tx: StorageTransaction,
	command: CommandRecord,
	flowRunId: string | undefined,
	at: string,
): CommandEffect {
	const graph = tx.sqlite
		.prepare("SELECT selected_snapshot_id FROM graphs WHERE graph_id=?")
		.get(command.target_graph_id) as { selected_snapshot_id: string } | null;
	if (!graph)
		throw new CommandAdmissionRejectedError("graph_stale", "Graph no longer exists.");
	const snapshot =
		command.target_graph_snapshot_id ?? graph.selected_snapshot_id;
	const flowRun = createFlowRunInTx(tx, {
		flow_run_id: flowRunId,
		graph_snapshot_id: snapshot,
		continued_from_node_run_id: command.continue_from_node_run_id ?? undefined,
		created_at: at,
	});
	return { applied_flow_run_id: flowRun.flow_run_id };
}

function applyInputAnswer(
	tx: StorageTransaction,
	request: Extract<CommandRequest, { command_type: "input.answer" }>,
	at: string,
): CommandEffect {
	const pending = tx.sqlite
		.prepare(`
			SELECT t.source_model_call_id
			FROM input_requests r JOIN tool_invocations t
			  ON t.tool_invocation_id=r.input_request_id
			JOIN operations o ON o.operation_id=t.tool_invocation_id
			WHERE r.input_request_id=? AND r.status='pending'
			  AND o.operation_status NOT IN ('finished','crashed')
		`)
		.get(request.input_request_id) as {
		source_model_call_id: string | null;
	} | null;
	if (!pending)
		throw new CommandAdmissionRejectedError(
			"input_request_stale",
			"Input request is not pending.",
		);
	const preparedResultItem = pending.source_model_call_id
		? prepareInputAnswerToolResultItemInTx(tx, {
				tool_invocation_id: request.input_request_id,
				answer: request.answer,
				item_id: request.server_ids?.result_item_id,
				created_at: at,
			})
		: undefined;
	completeToolInvocationInTx(tx, {
		tool_invocation_id: request.input_request_id,
		outcome: "success",
		result: request.answer,
		result_item_id: request.server_ids?.result_item_id,
		prepared_result_item: preparedResultItem,
		terminal_at: at,
	});
	const changed = tx.sqlite
		.prepare(
			"UPDATE input_requests SET status='answered' WHERE input_request_id=? AND status='pending'",
		)
		.run(request.input_request_id);
	requireOne(changed.changes, `input_answer_lost: ${request.input_request_id}`);
	const answeredEvent = insertEventInTx(tx, {
		event_type: "input_request.answered",
		subject_kind: "input_request",
		subject_id: request.input_request_id,
		occurred_at: at,
		payload: {},
	});
	const answeredOwner = tx.sqlite
		.prepare(`
			SELECT COALESCE(call.turn_id, tool.direct_turn_id) AS turn_id,
			  tool.direct_node_run_id AS node_run_id
			FROM tool_invocations tool
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			WHERE tool.tool_invocation_id=?
		`)
		.get(request.input_request_id) as {
			turn_id: string | null;
			node_run_id: string | null;
		};
	if (answeredOwner.turn_id) {
		return {
			recompose_turn_id: answeredOwner.turn_id,
			continued_by_event_seq: answeredEvent.event_seq,
		};
	} else if (answeredOwner.node_run_id) {
		return {
			recompose_node_run_id: answeredOwner.node_run_id,
			continued_by_event_seq: answeredEvent.event_seq,
		};
	} else {
		throw new Error(`input_request_owner_missing: ${request.input_request_id}`);
	}
}

function applyTurnPause(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): CommandEffect {
	try {
		pauseTurnAtSafeBoundaryInTx(tx, turnId, at);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("turn_pause_fenced:")
		) {
			throw new CommandAdmissionRejectedError("turn_stale", "Turn cannot be paused.");
		}
		throw error;
	}
	return {};
}

function applyTurnContinue(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): CommandEffect {
	try {
		continueTurnFromPauseInTx(tx, turnId, at);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("turn_continue_fenced:")
		) {
			throw new CommandAdmissionRejectedError("turn_stale", "Turn is not paused.");
		}
		throw error;
	}
	return {};
}

function applyFlowRunPause(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): CommandEffect {
	try {
		pauseFlowRunAtSafeBoundaryInTx(tx, flowRunId, at);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("flow_pause_fenced:")
		) {
			throw new CommandAdmissionRejectedError("flow_stale", "Flow cannot be paused.");
		}
		throw error;
	}
	return {};
}

function applyFlowRunContinue(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
	clientCommandId:string,
	maxNodeRunsPerFlowRun?:number|null,
): CommandEffect {
	const blocked=resumeNodeWorkInTx(tx,{flow_run_id:flowRunId,client_command_id:clientCommandId,max_flow_entries:maxNodeRunsPerFlowRun,at});
	if(blocked)throw new CommandAdmissionRejectedError(blocked.code,blocked.message);
	try {
		const retryBlocked = claimFlowRunReopenRetriesInTx(tx, flowRunId, at, maxNodeRunsPerFlowRun);
		if (retryBlocked) throw new CommandAdmissionRejectedError(retryBlocked.code, retryBlocked.message);
		confirmReopenedNodeInterruptsInTx(tx, flowRunId, at);
		continueFlowRunFromPauseInTx(tx, flowRunId, at);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("flow_continue_fenced:")
		) {
			throw new CommandAdmissionRejectedError("flow_stale", "Flow is not paused.");
		}
		throw error;
	}
	return {};
}

export function applyFlowRunStop(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
	shellOutcome: "cancelled" | "unknown",
): CommandEffect {
	const closure = readFlowRunClosure(tx, flowRunId);
	const operations = readExecutionScopeOperationsInTx(
		tx,
		closure.turn_ids,
		closure.node_run_ids,
		"all",
	);
	const changed = tx.sqlite
		.prepare(`
			UPDATE flow_runs SET status='cancelled', terminal_at=?
			WHERE flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')
		`)
		.run(at, flowRunId);
	requireOneOrReject(
		changed.changes,
		"flow_stale",
		"Flow is already terminal.",
	);
	commandStoreFailureInjector?.("after_flow_stop_owner_fence");
	const shellOperations = operations.filter(
		(operation) => operation.operation_kind === "shell",
	);
	const immediateOperations = operations.filter(
		(operation) => operation.operation_kind !== "shell",
	);
	prepareScopeOperationFence(tx, immediateOperations, "cancelled");
	for (const shell of shellOperations) {
		if (shellOutcome === "cancelled") {
			prepareScopeOperationFence(tx, [shell], "cancelled");
			continue;
		}
		settleManagedShellInTx(tx, {
			process_ref: shell.operation_id,
			outcome: "unknown",
			exit_code: null,
			signal: null,
			stdout_bytes: 0,
			stderr_bytes: 0,
			stdout_truncated: false,
			stderr_truncated: false,
			stdout_tail: "",
			stderr_tail: "",
			diagnostics: {
				observation_kind: "lost",
				status: "lost",
				duration_ms: 0,
				error: {
					code: "shell_process_lost",
					message:
						"Shell process had no process supervisor during Flow cancellation.",
					retryable: false,
				},
			},
			terminal_at: at,
		});
	}
	const endedTurnIds = terminalizeDescendantTurns(tx, closure.turn_ids, "cancelled", at);
	terminalizeDescendantNodes(tx, closure.node_run_ids, "cancelled", at);
	terminalizeScopeOperations(tx, immediateOperations, "cancelled", at);
	if (shellOutcome === "cancelled") {
		terminalizeScopeOperations(tx, shellOperations, "cancelled", at);
	}
	cancelQueuedFlowRunCommands(tx, flowRunId, at);
	insertEventInTx(tx, {
		event_type: "flow_run.terminal",
		subject_kind: "flow_run",
		subject_id: flowRunId,
		occurred_at: at,
		payload: { status: "cancelled" },
	});
	return { ended_turn_ids: endedTurnIds };
}

function applyFlowRunRestart(
	tx: StorageTransaction,
	request: Extract<CommandRequest, { command_type: "flow.restart" }>,
	at: string,
	teammateIdleRuntime?: () => TeammateIdleRuntime,
): CommandEffect {
	const source = tx.sqlite
		.prepare(
			"SELECT graph_snapshot_id, status FROM flow_runs WHERE flow_run_id=?",
		)
		.get(request.flow_run_id) as {
		graph_snapshot_id: string;
		status: string;
	} | null;
	if (!source)
		throw new CommandAdmissionRejectedError("flow_stale", "Source Flow does not exist.");
	// Restart takes a failed, interrupted or cancelled Flow, which is already terminal: it creates the fresh FlowRun from the
	// same Snapshot and leaves the source as it is. Every other state is refused.
	if (!["interrupted", "failed", "cancelled"].includes(source.status)) {
		throw new CommandAdmissionRejectedError(
			"flow_stale",
			"Restart requires a failed, interrupted or cancelled Flow.",
		);
	}
	assertExactlyOneFlowRunTerminalEvent(tx, request.flow_run_id);
	if (request.initial_variables !== undefined) {
		const snapshot = tx.sqlite
			.prepare("SELECT graph_json FROM graph_snapshots WHERE graph_snapshot_id=?")
			.get(source.graph_snapshot_id) as { graph_json: string } | undefined;
		if (!snapshot) throw new CommandAdmissionRejectedError("flow_stale", "Source Flow Snapshot does not exist.");
		try {
			validateFlowRunInitialVariables(
				parseGraphSnapshot(JSON.parse(snapshot.graph_json)).graph,
				request.initial_variables,
			);
		} catch (error) {
			throw new CommandAdmissionRejectedError(
				"flow_initial_variables_invalid",
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	// The source was already failed or interrupted when it came in, so only work outside it blocks the replacement.
	// A refusal rolls this whole transaction back: the source keeps the state it had and no replacement exists.
	const busy = readSnapshotFlowRunAdmissionBlock(tx, source.graph_snapshot_id, teammateIdleRuntime);
	if (busy) throw new CommandAdmissionRejectedError(busy.code, busy.message, {blockers:busy.blockers});
	const admission = readCaptainFlowRunAdmissionBlock(tx, undefined, teammateIdleRuntime);
	if (admission) throw new CommandAdmissionRejectedError(admission.code, admission.message);
	const fresh = createFlowRunInTx(tx, {
		flow_run_id: request.server_ids?.flow_run_id,
		graph_snapshot_id: source.graph_snapshot_id,
		created_at: at,
	});
	return { applied_flow_run_id: fresh.flow_run_id };
}

/** A restartable source Flow ended exactly once, as `failed` or `interrupted`. */
function assertExactlyOneFlowRunTerminalEvent(
	tx: StorageReader,
	flowRunId: string,
): void {
	const row = tx.sqlite
		.prepare(`
			SELECT count(*) AS count FROM events
			WHERE event_type='flow_run.terminal' AND subject_kind='flow_run'
			  AND subject_id=? AND json_extract(payload_json, '$.status') IN ('failed', 'interrupted', 'cancelled')
		`)
		.get(flowRunId) as { count: number };
	if (row.count !== 1) {
		throw new Error(
			`flow_terminal_event_cardinality: ${flowRunId}; count=${row.count}`,
		);
	}
}

type CommandShape = {
	queue_scope: string;
	initial_variables_json?: string;
	continue_from_node_run_id?: string;
	target_graph_id?: string;
	target_graph_snapshot_id?: string;
	target_conversation_id?: string;
	target_turn_id?: string;
	expected_retryable_event_seq?: number;
	captain_pending_choice?: "abandon_and_send"|"resume_with_report";
	target_flow_run_id?: string;
	target_input_request_id?: string;
};

function requestShape(
	request: CommandRequest,
	tx?: StorageReader,
): CommandShape {
	switch (request.command_type) {
		case "session.pause":
		case "session.continue":
			return { queue_scope: "session:execution-control" };
		case "captain.send_message":
			return {
				...(request.captain_pending_turn ? {target_turn_id:request.captain_pending_turn.turn_id,expected_retryable_event_seq:request.captain_pending_turn.expected_retryable_event_seq,captain_pending_choice:request.captain_pending_turn.choice} : {}),
				queue_scope: `conversation:${request.conversation_id}`,
				target_conversation_id: request.conversation_id,
			};
		case "ainode.send_message":
			return {
				queue_scope: `conversation:${request.conversation_id}`,
				target_conversation_id: request.conversation_id,
			};
		case "graph.run":
			return {
				queue_scope: "session:flow",
				target_graph_id: request.graph_id,
				target_graph_snapshot_id: request.graph_snapshot_id,
				...(request.initial_variables !== undefined
					? { initial_variables_json: stableJson(request.initial_variables) }
					: {}),
				...(request.continue_from_node_run_id !== undefined
					? { continue_from_node_run_id: request.continue_from_node_run_id }
					: {}),
			};
		case "input.answer":
			return {
				queue_scope: `input:${request.input_request_id}`,
				target_input_request_id: request.input_request_id,
			};
		case "turn.abandon_interrupted":
			return { queue_scope: `turn-control:${request.turn_id}`, target_conversation_id: request.conversation_id, target_turn_id: request.turn_id, expected_retryable_event_seq: request.expected_retryable_event_seq };
		case "turn.pause":
		case "turn.continue":
		case "turn.retry_interrupted":
			return {
				queue_scope: `turn-control:${request.turn_id}`,
				target_conversation_id: request.conversation_id,
				target_turn_id: request.turn_id,
			};
		case "flow.pause":
		case "flow.continue":
		case "flow.stop":
			return {
				queue_scope: "session:flow",
				target_flow_run_id: request.flow_run_id,
			};
		case "conversation.interrupt": {
			const current = tx ? readConversationInterruptTargetSync(tx, request.conversation_id, { localStop: true }) : undefined;
			const turnId = current?.available ? current.expected_turn_id ?? undefined : undefined;
			return {
				queue_scope: `turn-control:${turnId ?? request.conversation_id}`,
				target_conversation_id: request.conversation_id,
				...(turnId ? { target_turn_id: turnId } : {}),
			};
		}
		case "flow.restart":
			return {
				queue_scope: "session:flow",
				target_flow_run_id: request.flow_run_id,
				...(request.initial_variables !== undefined
					? { initial_variables_json: stableJson(request.initial_variables) }
					: {}),
			};
	}
}

function normalizedRequestHash(
	request: CommandRequest,
	extension?: JsonObject,
): string {
	const { server_ids: ignoredServerIds, now: ignoredNow, ...normalized } = request;
	return sha256Hex(
		new TextEncoder().encode(
			stableJson(extension ? { ...normalized, ...extension } : normalized),
		),
	);
}

function readAcceptedUserInputArtifactDescriptors(
	tx: StorageReader,
	artifacts: readonly AcceptedUserInputArtifactAdmission[],
): AcceptedUserInputArtifactDescriptor[] {
	const ordered = [...artifacts].sort((left, right) => {
		if (left.role !== right.role) return left.role < right.role ? -1 : 1;
		return left.ordinal - right.ordinal;
	});
	const coordinates = new Set<string>();
	return ordered.map((artifact) => {
		if (!Number.isInteger(artifact.ordinal) || artifact.ordinal < 0) {
			throw new Error("Artifact link ordinal must be a nonnegative integer.");
		}
		const coordinate = `${artifact.role}:${artifact.ordinal}`;
		if (coordinates.has(coordinate)) {
			throw new Error(
				`Accepted user input Artifact coordinate is duplicated: ${coordinate}`,
			);
		}
		coordinates.add(coordinate);
		const row = tx.sqlite
			.prepare(`
				SELECT artifact_kind, mime, size_bytes, sha256
				FROM artifacts WHERE artifact_id=?
			`)
			.get(artifact.artifact_id) as
			| {
					artifact_kind: string;
					mime: string;
					size_bytes: number;
					sha256: string;
			  }
			| undefined;
		if (!row) {
			throw new Error(
				`Artifact link references missing Artifact ${artifact.artifact_id}.`,
			);
		}
		return {
			role: artifact.role,
			ordinal: artifact.ordinal,
			artifact_kind: row.artifact_kind,
			mime: row.mime,
			size_bytes: row.size_bytes,
			sha256: row.sha256,
		};
	});
}

export function assertCommandAdmissionInTx(
	tx: StorageReader,
	request: CommandRequest,
	aiNodeAdmissionTarget?: AINodeSendApplyTarget,
): void {
	const sessionRejection = sessionExecutionAdmissionRejection(tx, request);
	if (sessionRejection) throw new CommandAdmissionRejectedError(sessionRejection.code, sessionRejection.message);
	if (request.command_type === "captain.send_message" || request.command_type === "ainode.send_message") {
		const rejection = messageAdmissionRejection(tx, request, aiNodeAdmissionTarget);
		if (rejection) throw new CommandAdmissionRejectedError(rejection.code, rejection.message);
		return;
	}
	if (request.command_type === "graph.run") {
		const graph = tx.sqlite
			.prepare(`
				SELECT 1 FROM graphs g WHERE g.graph_id=? AND (
				  ? IS NULL OR EXISTS (
				    SELECT 1 FROM graph_snapshots s
				    WHERE s.graph_id=g.graph_id AND s.graph_snapshot_id=?
				  )
				)
			`)
			.get(
				request.graph_id,
				request.graph_snapshot_id ?? null,
				request.graph_snapshot_id ?? null,
			);
		if (!graph)
			throw new CommandAdmissionRejectedError(
				"graph_stale",
				"Graph selector is missing or mismatched.",
			);
		const queued = tx.sqlite
			.prepare(`
				SELECT 1 FROM commands
				WHERE command_type='graph.run' AND status='queued' LIMIT 1
			`)
			.get();
		if (queued) {
			throw new CommandAdmissionRejectedError(
				"queued_graph_run_exists",
				"The Session already owns one queued FlowRun.",
			);
		}
	}
}

function nextQueueSequence(tx: StorageReader, scope: string): number {
	return (
		tx.sqlite
			.prepare(
				"SELECT COALESCE(MAX(queue_seq), 0) + 1 AS next_seq FROM commands WHERE queue_scope=?",
			)
			.get(scope) as { next_seq: number }
	).next_seq;
}

function insertCommand(
	tx: StorageTransaction,
	input: CommandShape & {
		command_id: string;
		client_command_id: string;
		request_hash: string;
		command_type: CommandType;
		queue_seq: number;
		input_item_id?: string;
		answer_json?: string;
		status: "queued" | "applied";
		applied_turn_id?: string;
		applied_flow_run_id?: string;
		at: string;
	},
): void {
	tx.sqlite
		.prepare(`
			INSERT INTO commands (
			  command_id, client_command_id, request_hash, command_type,
			  queue_scope, queue_seq, input_item_id, answer_json,
			  target_graph_id, target_graph_snapshot_id, target_conversation_id,
			  target_turn_id, target_flow_run_id,
			  expected_retryable_event_seq, captain_pending_choice, target_input_request_id, initial_variables_json, continue_from_node_run_id,
			  status, applied_turn_id,
			  applied_flow_run_id, created_at, updated_at, terminal_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`)
		.run(
			input.command_id,
			input.client_command_id,
			input.request_hash,
			input.command_type,
			input.queue_scope,
			input.queue_seq,
			input.input_item_id ?? null,
			input.answer_json ?? null,
			input.target_graph_id ?? null,
			input.target_graph_snapshot_id ?? null,
			input.target_conversation_id ?? null,
			input.target_turn_id ?? null,
			input.target_flow_run_id ?? null,
			input.expected_retryable_event_seq ?? null,
			input.captain_pending_choice ?? null,
			input.target_input_request_id ?? null,
			input.initial_variables_json ?? null,
			input.continue_from_node_run_id ?? null,
			input.status,
			input.applied_turn_id ?? null,
			input.applied_flow_run_id ?? null,
			input.at,
			input.at,
			input.status === "queued" ? null : input.at,
		);
}

function assertAcceptedInput(
	input: AcceptedInput,
	allowAttachmentOnly = false,
): void {
	const hasText = input.text !== undefined;
	const hasJson = input.json !== undefined;
	if ((!hasText && !hasJson && !allowAttachmentOnly) || (hasText && hasJson)) {
		throw new CommandAdmissionRejectedError(
			"invalid_input",
			"Accepted input requires one text/JSON body or named Artifact admission.",
		);
	}
}

function terminalizeDescendantNodes(
	tx: StorageTransaction,
	nodeRunIds: string[],
	status: "cancelled" | "interrupted",
	at: string,
): void {
	for (const nodeRunId of nodeRunIds) {
		const changed = tx.sqlite
			.prepare(`
				UPDATE node_runs SET status=?, terminal_at=?
				WHERE node_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')
			`)
			.run(status, at, nodeRunId);
		if (changed.changes === 1) {
			insertEventInTx(tx, {
				event_type: "node_run.terminal",
				subject_kind: "node_run",
				subject_id: nodeRunId,
				occurred_at: at,
				payload: { status },
			});
		}
	}
}

function cancelQueuedFlowRunCommands(
	tx: StorageTransaction,
	flowRunId: string,
	at: string,
): void {
	const queued = tx.sqlite
		.prepare(
			"SELECT command_id FROM commands WHERE target_flow_run_id=? AND status='queued'",
		)
		.all(flowRunId) as Array<{ command_id: string }>;
	for (const row of queued) {
		tx.sqlite
			.prepare(
				"UPDATE commands SET status='cancelled', updated_at=?, terminal_at=? WHERE command_id=?",
			)
			.run(at, at, row.command_id);
		insertEventInTx(tx, {
			event_type: "command.cancelled",
			subject_kind: "command",
			subject_id: row.command_id,
			occurred_at: at,
			payload: {},
		});
	}
}

function requiredCommand(
	command: CommandRecord | null,
	id: string,
): CommandRecord {
	if (!command) throw new Error(`Command not found: ${id}`);
	return command;
}

function requireOne(changes: number, message: string): void {
	if (changes !== 1) throw new Error(message);
}

function requireOneOrReject(
	changes: number,
	code: string,
	message: string,
): void {
	if (changes !== 1) throw new CommandAdmissionRejectedError(code, message);
}

function immediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error(
			"Session DB does not support BEGIN IMMEDIATE for the normalized Command owner.",
		);
	}
	return db.transactionImmediate(fn);
}

export type CommandEffect = {
	applied_turn_id?: string;
	applied_flow_run_id?: string;
	/** Internal composition coordinates; never persisted as Command effects. */
	recompose_turn_id?: string;
	recompose_node_run_id?: string;
	continued_by_event_seq?: number;
	/** The Turns this command itself ended (not the ones in its scope that had ended before). Internal; never persisted. */
	ended_turn_ids?: string[];
};

/** Conversation Interrupt shares exact live-target admission with its capability. */
export function assertConversationInterruptAdmissionInTx(tx: StorageReader, request: Extract<CommandRequest,{command_type:"conversation.interrupt"}>) {
	const target = readConversationInterruptTargetSync(tx, request.conversation_id, { localStop: true });
	if (!target.available) {
		throw new CommandAdmissionRejectedError(target.reason, "The Conversation has nothing that can be interrupted right now.");
	}
	if (!target.expected_turn_id) {
		throw new CommandAdmissionRejectedError("interrupt_turn_unavailable", "No Turn is running in this Conversation.");
	}
	if (request.expected_turn_id !== undefined && request.expected_turn_id !== target.expected_turn_id) {
		throw new CommandAdmissionRejectedError("interrupt_target_stale", "The running Turn changed before the interruption arrived.");
	}
	return { ...target, expected_turn_id: target.expected_turn_id };
}
