import {
	type SubmitCommandResult,
	type CommandRecord,
	type CommandRequest,
	submitCommand,
} from "../../storage";
import { flowRunControlTarget } from "./controlResult";
import { reconcileTerminalScratchScopes } from "./scratchScopeCleanup";
import { nodeRunLimit } from "../constants";
import {
	type FlowRunControlCommandInput,
	type ExecutionControlCommandResult,
	type ExecutionServicesDeps,
	type InterruptConversationCommandInput,
	type RecoveryCommandInput,
	type RestartFlowRunCommandInput,
	type AnswerInputRequestCommandInput,
} from "../types";


export async function answerInputRequest(
	deps: ExecutionServicesDeps,
	input: AnswerInputRequestCommandInput,
): Promise<ExecutionControlCommandResult> {
	const owner = deps.db.sqlite
		.prepare(`
			SELECT node.flow_run_id
			FROM input_requests request
			JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			LEFT JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=COALESCE(call.turn_id, tool.direct_turn_id)
			LEFT JOIN node_runs node ON node.node_run_id=COALESCE(turn_row.node_run_id, tool.direct_node_run_id)
			WHERE request.input_request_id=?
		`)
		.get(input.inputRequestId) as { flow_run_id: string | null } | undefined;
	const result = submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: "input.answer",
		input_request_id: input.inputRequestId,
		answer: input.answer,
		now: deps.now?.(),
	});
	const flowRunId = owner?.flow_run_id ?? "";
	if (result.kind === "conflict") {
		return {
			commandId: result.existing_command_id,
			commandType: "input_request.answer",
			flowRunId: flowRunId,
			inputRequestId: input.inputRequestId,
			status: "command_conflict",
		};
	}
	if (result.kind === "rejected") {
		return {
			commandId: input.clientCommandId,
			commandType: "input_request.answer",
			flowRunId: flowRunId,
			inputRequestId: input.inputRequestId,
			status: "failed",
			diagnostics: [{ code: result.code, message: result.message }],
		};
	}
	return {
		commandId: result.command.command_id,
		commandType: "input_request.answer",
		...flowRunControlTarget(deps.db, result.command, flowRunId),
		inputRequestId: input.inputRequestId,
		status: result.kind === "idempotent" ? "already_applied" : "completed",
	};
}


export async function pauseFlowRun(
	deps: ExecutionServicesDeps,
	input: FlowRunControlCommandInput,
): Promise<ExecutionControlCommandResult> {
	const result = submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: "flow.pause",
		flow_run_id: input.flowRunId,
		now: deps.now?.(),
	});
	if (result.kind === "conflict") {
		return {
			commandId: result.existing_command_id,
			commandType: "flow_run.pause",
			flowRunId: input.flowRunId,
			status: "command_conflict",
		};
	}
	if (result.kind === "rejected") {
		return {
			// Never stored, so no Command id of its own: the request's client command id names it.
			commandId: input.clientCommandId,
			commandType: "flow_run.pause",
			flowRunId: input.flowRunId,
			status: "failed",
			diagnostics: [{ code: result.code, message: result.message }],
		};
	}
	return {
		commandId: result.command.command_id,
		commandType: "flow_run.pause",
		...flowRunControlTarget(deps.db, result.command, input.flowRunId),
		status: result.kind === "idempotent" ? "already_applied" : "completed",
	};
}


export { isTerminalTurnStatus } from "./turnStatus";

export async function resumeFlowRun(
	deps: ExecutionServicesDeps,
	input: FlowRunControlCommandInput,
): Promise<ExecutionControlCommandResult> {
	return applyFlowRunControl(deps, input, "flow.continue", "flow_run.resume");
}

/**
 * Stop Run. Besides the answer, the Turns the cancellation ended (`endedTurnIds`, only when this request applied it): the caller aborts
 * them in memory, so a child a node spawned in the foreground stops now instead of when its model reply comes back.
 */
export async function cancelFlowRun(
	deps: ExecutionServicesDeps,
	input: FlowRunControlCommandInput,
): Promise<ExecutionControlCommandResult & { endedTurnIds?: string[] }> {
	const result = submitFlowRunControl(deps, input, "flow.stop");
	if (result.kind === "accepted" || result.kind === "idempotent") {
		reconcileTerminalScratchScopes(deps.db, deps.scratchManager);
	}
	return {
		...controlResult(deps, result, "flow_run.cancel", input.flowRunId, undefined, input.clientCommandId),
		...(result.kind === "accepted" && result.ended_turn_ids ? { endedTurnIds: result.ended_turn_ids } : {}),
	};
}

/** Restart a failed or interrupted Flow: a fresh FlowRun of the same Snapshot, optionally with variable overrides. */
export async function restartFlowRun(
	deps: ExecutionServicesDeps,
	input: RestartFlowRunCommandInput,
): Promise<ExecutionControlCommandResult> {
	const result = submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: "flow.restart",
		flow_run_id: input.flowRunId,
		...(input.initialVariables !== undefined
			? { initial_variables: input.initialVariables }
			: {}),
		now: commandNow(deps),
	}, { teammateIdleRuntime: deps.teammateIdleRuntime });
	return controlResult(deps, result, "flow_run.restart", input.flowRunId, undefined, input.clientCommandId);
}

/**
 * Interrupt what a Conversation is doing right now without ending it. The
 * durable Command fences this Turn and its foreground scope. A node keeps its
 * room and waits for cleanup observations before accepting a new user reply.
 */
export async function interruptConversation(
	deps: ExecutionServicesDeps,
	input: InterruptConversationCommandInput,
): Promise<ExecutionControlCommandResult & { interruptedTurn?: InterruptedConversationTurn }> {
	const result = submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: "conversation.interrupt",
		conversation_id: input.conversationId,
		...(input.expectedTurnId ? { expected_turn_id: input.expectedTurnId } : {}),
		now: commandNow(deps),
	});
	if (result.kind === "conflict" || result.kind === "rejected") {
		return { ...controlResult(deps, result, "conversation.interrupt", "", undefined, input.clientCommandId), conversationId: input.conversationId };
	}
	reconcileTerminalScratchScopes(deps.db, deps.scratchManager);
	const read = readInterruptedConversationTurn(deps, result.command.target_turn_id);
	// The Turns this Interrupt ended (the clicked Turn and the children it waited for); none on an idempotent retry.
	const interruptedTurn = read && result.kind === "accepted" && result.ended_turn_ids ? { ...read, endedTurnIds: result.ended_turn_ids } : read;
	return {
		commandId: result.command.command_id,
		commandType: "conversation.interrupt",
		flowRunId: interruptedTurn?.flowRunId ?? "",
		status: result.kind === "idempotent" ? "already_applied" : "completed",
		conversationId: input.conversationId,
		...(interruptedTurn ? { turnId: interruptedTurn.turnId } : {}),
		...(interruptedTurn?.nodeRunId ? { nodeRunId: interruptedTurn.nodeRunId } : {}),
		interruptedTurn,
	};
}

export type InterruptedConversationTurn = {
	turnId: string;
	nodeRunId?: string;
	flowRunId?: string;
	/** The exact Turns the Interrupt ended, to abort in memory. */
	endedTurnIds?: string[];
};

function readInterruptedConversationTurn(
	deps: ExecutionServicesDeps,
	turnId: string | null,
): InterruptedConversationTurn | undefined {
	if (!turnId) return undefined;
	const row = deps.db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.node_run_id, node.flow_run_id
			FROM turns turn_row LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			WHERE turn_row.turn_id=?
		`)
		.get(turnId) as { turn_id: string; node_run_id: string | null; flow_run_id: string | null } | undefined;
	if (!row) return undefined;
	return {
		turnId: row.turn_id,
		...(row.node_run_id ? { nodeRunId: row.node_run_id } : {}),
		...(row.flow_run_id ? { flowRunId: row.flow_run_id } : {}),
	};
}

export async function recoveryCancel(
	deps: ExecutionServicesDeps,
	input: RecoveryCommandInput,
): Promise<ExecutionControlCommandResult> {
	return applyFlowRunControl(deps, input, "flow.stop", "recovery.cancel");
}

export async function recoveryRestart(
	deps: ExecutionServicesDeps,
	input: RecoveryCommandInput,
): Promise<ExecutionControlCommandResult> {
	const result = submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: "flow.restart",
		flow_run_id: input.flowRunId,
		...(input.initialVariables !== undefined
			? { initial_variables: input.initialVariables }
			: {}),
		now: commandNow(deps),
	}, { teammateIdleRuntime: deps.teammateIdleRuntime });
	return controlResult(
		deps,
		result,
		"recovery.restart",
		input.flowRunId,
		input.recoveryId,
		input.clientCommandId,
	);
}

async function applyFlowRunControl(
	deps: ExecutionServicesDeps,
	input: FlowRunControlCommandInput,
	commandType: "flow.continue" | "flow.stop",
	resultType: "flow_run.resume" | "flow_run.cancel" | "recovery.cancel",
): Promise<ExecutionControlCommandResult> {
	const result = submitFlowRunControl(deps, input, commandType);
	if (commandType === "flow.stop" && (result.kind === "accepted" || result.kind === "idempotent")) {
		reconcileTerminalScratchScopes(deps.db, deps.scratchManager);
	}
	return controlResult(deps, result, resultType, input.flowRunId, undefined, input.clientCommandId);
}

function submitFlowRunControl(deps: ExecutionServicesDeps, input: FlowRunControlCommandInput, commandType: "flow.continue" | "flow.stop"): SubmitCommandResult {
	return submitCommand(deps.db, {
		client_command_id: input.clientCommandId,
		command_type: commandType,
		flow_run_id: input.flowRunId,
		now: commandNow(deps),
	}, commandType === "flow.stop"
		? {
				flowStopShellOutcome: deps.shellProcessController
					? "cancelled"
					: "unknown",
			}
		: {maxNodeRunsPerFlowRun:nodeRunLimit(deps)});
}

function controlResult(
	deps: ExecutionServicesDeps,
	result: SubmitCommandResult,
	commandType: ExecutionControlCommandResult["commandType"],
	flowRunId: string,
	nodeRunId?: string,
	/** What a refused Command is named by in the answer: it was never stored, so it has no Command id of its own; the request's client command id names it. */
	refusedAs = "",
): ExecutionControlCommandResult {
	if (result.kind === "conflict") {
		return {
			commandId: result.existing_command_id,
			commandType,
			flowRunId: flowRunId,
			status: "command_conflict",
		};
	}
	if (result.kind === "rejected") {
		return {
			commandId: refusedAs,
			commandType,
			flowRunId: flowRunId,
			status: "failed",
			...(nodeRunId ? { nodeRunId } : {}),
			diagnostics: [{ code: result.code, message: result.message, ...(result.details ? {details:result.details} : {}) }],
		};
	}
	return {
		commandId: result.command.command_id,
		commandType,
		...flowRunControlTarget(deps.db, result.command, flowRunId),
		status: result.kind === "idempotent" ? "already_applied" : "completed",
		...(nodeRunId ? { nodeRunId } : {}),
	};
}

function commandNow(deps: ExecutionServicesDeps): string {
	return deps.now?.() ?? new Date().toISOString();
}

export type FlowRunCommandRecord = CommandRecord;
