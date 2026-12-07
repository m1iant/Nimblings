import type { CaptainPendingTurnChoice, TransportConversationInput } from "../../core";
import { readCommandQueueStateSync, readTurnStatus } from "../../storage";
import {
	assertSessionExecutionAllowedInTx,
	applyQueuedCommand,
	type CommandRecord,
	completeTurnWithAssistantOutput,
	newStorageId,
	nowIso,
	readCommandByIdSync,
	type SessionDbHandle,
	startTurn,
	submitConversationInputCommand,
	type CommandRequest,
	readAcceptedInputContentSync,
} from "../../storage";
import type { JsonObject } from "../../core";
import type { TurnTerminalDiagnostics } from "../../storage";
import type {
	CaptainMessageQueueState,
	CaptainUserMessageRequestedBy,
	CaptainUserMessageServiceInput,
	CaptainUserMessageServiceResult,
} from "../bootstrap/contextTypes";

export type { CaptainCausalHistoryItem } from "./captainCausalHistory";
export { cutCaptainContinuationHistory, readCaptainCausalHistory, captainContextChangeItem } from "./captainCausalHistory";

export type CaptainQueueAuthorityConfig = {
	db: SessionDbHandle;
	sessionId: string;
	projectRoot: string;
	ids?: { next(prefix: string): string };
	now?: () => string;
};

export type CaptainSubmitAdmission =
	| {
			kind: "accepted";
			input: CaptainUserMessageServiceInput;
			persisted: CaptainUserMessageServiceResult;
	  }
	| { kind: "already_applied"; result_ref_json?: JsonObject }
	| { kind: "retry_same"; commandId: string }
	| { kind: "failed_existing"; commandId: string; diagnostics?: JsonObject }
	| { kind: "command_conflict"; commandId: string };

export function admitCaptainUserMessageCommand(
	config: CaptainQueueAuthorityConfig,
	input: {
		clientCommandId: string;
		messageText: string;
		inputContent?: TransportConversationInput;
		reportTeammateNames?: ReadonlyMap<string, string>;
		captainPendingTurn?: CaptainPendingTurnChoice;
		conversationId: string;
		requestedBy: CaptainUserMessageRequestedBy;
	},
): CaptainSubmitAdmission {
	const request: Extract<CommandRequest, { command_type: "captain.send_message" }> = {
		client_command_id: input.clientCommandId,
		command_type: "captain.send_message",
		...(input.captainPendingTurn ? {captain_pending_turn:input.captainPendingTurn} : {}),
		conversation_id: input.conversationId,
		input: { text: input.messageText },
		now: config.now?.(),
	};
	const result = submitConversationInputCommand(config.db, request, input.inputContent, { reportTeammateNames: input.reportTeammateNames });
	if (result.kind === "conflict") {
		return { kind: "command_conflict", commandId: result.existing_command_id };
	}
	if (result.kind === "rejected") {
		throw new Error(`${result.code}: ${result.message}`);
	}
	if (result.kind === "idempotent") {
		if (result.command.status === "applied") {
			const appliedTurnStatus = result.command.applied_turn_id
				? readTurnStatus(config.db, result.command.applied_turn_id)
				: undefined;
			if (appliedTurnStatus === "completed") {
				return {
					kind: "already_applied",
					result_ref_json: commandResultRef(result.command),
				};
			}
			// Command applied only means it is durably bound to a Turn. Until that
			// Turn is terminal, callers must keep reporting accepted/queued work.
			return { kind: "retry_same", commandId: result.command.command_id };
		}
		if (result.command.status === "failed" || result.command.status === "cancelled") {
			return {
				kind: "failed_existing",
				commandId: result.command.command_id,
				diagnostics: result.command.status === "cancelled"
					? { code: "queue_item_cancelled", message: "This queued input was cancelled or replaced." }
					: failureJson(result.command),
			};
		}
		return { kind: "retry_same", commandId: result.command.command_id };
	}
	const command = result.command;
	const accepted = readAcceptedInputContentSync(config.db, command.input_item_id ?? "");
	if (!accepted) throw new Error("Accepted Captain input is missing normalized content.");
	const turnId = command.applied_turn_id ?? captainTurnIdForCommand(command.command_id);
	return {
		kind: "accepted",
		input: {
			sessionId: config.sessionId,
			projectRoot: config.projectRoot,
			commandId: command.command_id,
			clientCommandId: input.clientCommandId,
			messageText: accepted.text,
			acceptedInputContent: accepted.parts,
			conversationId: input.conversationId,
			turnId,
			requestedBy: input.requestedBy,
		},
		persisted: {
			conversationId: input.conversationId,
			turnId,
			userMessageId: command.input_item_id ?? undefined,
			summary: "Captain user input accepted in the normalized Conversation lane.",
		},
	};
}

export function startCaptainPromptExecution(
	config: CaptainQueueAuthorityConfig,
	input: {
		messageInput: CaptainUserMessageServiceInput;
		persisted: CaptainUserMessageServiceResult;
	},
): boolean {
	const command = readCommandByIdSync(
		config.db,
		input.messageInput.commandId,
	) as CommandRecord | null;
	if (!command)
		throw new Error(`Captain Command ${input.messageInput.commandId} is missing.`);
	const at = config.now?.() ?? nowIso();
	if (command.status === "queued") {
		const applied = applyQueuedCommand(
			config.db,
			command.command_id,
			{ turn_id: input.messageInput.turnId },
			at,
		);
		if (applied.status === "queued") {
			assertSessionExecutionAllowedInTx(config.db);
			return false;
		}
		if (applied.status !== "applied") return false;
	} else if (command.status !== "applied" || command.applied_turn_id !== input.messageInput.turnId) {
		return false;
	}
	startTurn(config.db, input.messageInput.turnId, at);
	return true;
}

export function readCaptainQueueState(
	config: CaptainQueueAuthorityConfig,
	conversationId: string,
): CaptainMessageQueueState {
	const active = config.db.sqlite
		.prepare(`
			SELECT turn_id, status, ready_event_seq FROM turns
			WHERE conversation_id=?
			  AND status NOT IN ('completed','failed','cancelled','interrupted')
			ORDER BY turn_ordinal LIMIT 1
		`)
		.get(conversationId) as {
		turn_id: string;
		status: string;
		ready_event_seq: number | null;
	} | null;
	const queueState = readCommandQueueStateSync(config.db, `conversation:${conversationId}`);
	const pendingCount = queueState.pending_count;
	if (!active) {
		return {
			status: pendingCount > 0 ? "queued" : "idle",
			pendingCount,
			held: queueState.held,
		};
	}
	return {
		status: captainQueueStatus(active.status),
		pendingCount,
		held: queueState.held,
		activeTurnId: active.turn_id,
		controllableTurnId: active.turn_id,
	};
}

export function settleCaptainPromptCommand(input: {
	config: CaptainQueueAuthorityConfig;
	messageInput: CaptainUserMessageServiceInput;
	persisted: CaptainUserMessageServiceResult;
	status: "completed" | "failed";
	steer_budget_exhausted?: true;
	assistant?: { text: string; modelCallId?: string };
	diagnostics?: TurnTerminalDiagnostics;
}): { assistantMessageId?: string } {
	const completed = completeTurnWithAssistantOutput(input.config.db, {
		turn_id: required(input.persisted.turnId, "Captain Turn"),
		status: input.status,
		...(input.steer_budget_exhausted ? { steer_budget_exhausted: true as const } : {}),
		diagnostics: input.diagnostics,
		assistant: input.assistant
			? {
					item_id: nextId(input.config, "item"),
					conversation_id: required(
						input.persisted.conversationId,
						"Captain Conversation",
					),
					text: input.assistant.text,
					model_call_id: input.assistant.modelCallId,
				}
			: undefined,
		terminal_at: input.config.now?.(),
	});
	return { assistantMessageId: completed.assistant_item_id };
}

function commandResultRef(command: CommandRecord): JsonObject {
	return {
		kind: "conversation",
		...(command.target_conversation_id
			? { conversation_id: command.target_conversation_id }
			: {}),
		...(command.applied_turn_id ? { turn_id: command.applied_turn_id } : {}),
	};
}

function failureJson(command: CommandRecord): JsonObject | undefined {
	if (!command.failure_code) return undefined;
	return { code: command.failure_code };
}

function captainQueueStatus(status: string): CaptainMessageQueueState["status"] {
	if (status === "pausing" || status === "paused") return status;
	if (status === "queued") return "queued";
	if (status === "running") return "running";
	return "running";
}

function nextId(config: CaptainQueueAuthorityConfig, prefix: string): string {
	return config.ids?.next(prefix) ?? newStorageId(prefix);
}

function required<T>(value: T | null | undefined, label: string): T {
	if (value === null || value === undefined)
		throw new Error(`${label} is required.`);
	return value;
}

/** The Turn a Captain queue Command becomes when it is applied. */
export function captainTurnIdForCommand(commandId: string): string {
	return `turn_${commandId}`;
}
