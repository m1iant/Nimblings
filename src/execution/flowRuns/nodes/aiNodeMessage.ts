import {
	readCommandByClientIdSync,
	submitConversationInputCommand,
	type CommandRequest,
	type StorageReader,
} from "../../../storage";
import { flowRunControlTarget } from "../../control/controlResult";
import { nodeRunLimit } from "../../constants";
import { TERMINAL_RUN_STATUSES_SQL } from "../../terminalStatusSets";
import type {
	ExecutionControlCommandResult,
	ExecutionServicesDeps,
	SubmitAINodeUserMessageCommandInput,
} from "../../types";

export async function submitAINodeUserMessage(
	deps: ExecutionServicesDeps,
	input: SubmitAINodeUserMessageCommandInput,
): Promise<ExecutionControlCommandResult> {
	const messageText = input.messageText.trim();
	if (!messageText && !input.inputContent) {
		return failedResult(input.clientCommandId, input.nodeRunId, "", {
			code: "AI_NODE_MESSAGE_EMPTY",
			message: "AINode message text must not be empty.",
		});
	}
	const owner = readAINodeMessageOwner(deps, input.nodeRunId);
	if (!owner) {
		return failedResult(input.clientCommandId, input.nodeRunId, "", {
			code: "NODE_RUN_NOT_FOUND",
			message: `Missing NodeRun ${input.nodeRunId}`,
		});
	}
	const existing = readCommandByClientIdSync(deps.db, input.clientCommandId);
	const request: Extract<CommandRequest, { command_type: "ainode.send_message" }> = {
		client_command_id: input.clientCommandId,
		command_type: "ainode.send_message",
		conversation_id: owner.conversation_id,
		input: { text: messageText },
		...(!existing && deps.ids
			? { server_ids: { input_item_id: deps.ids.next("item") } }
			: {}),
		now: deps.now?.(),
	};
	const options = existing
		? { maxNodeRunsPerFlowRun: nodeRunLimit(deps) }
		: {
				aiNodeAdmissionTarget: {
					flow_run_id: owner.flow_run_id,
					node_run_id: input.nodeRunId,
				},
			};
	const result = submitConversationInputCommand(deps.db, request, input.inputContent, options);
	if (result.kind === "conflict") {
		return {
			commandId: result.existing_command_id,
			commandType: "ai_node.message",
			flowRunId: "",
			status: "command_conflict",
		};
	}
	if (result.kind === "rejected") {
		return failedResult(
			input.clientCommandId,
			input.nodeRunId,
			owner.flow_run_id,
			{ code: result.code, message: result.message },
		);
	}
	const command = result.command;
	if (command.status === "queued") {
		const currentOwner = readCurrentConversationOwner(
			deps,
			command.target_conversation_id ?? owner.conversation_id,
		);
		return {
			commandId: command.command_id,
			commandType: "ai_node.message",
			flowRunId: "",
			status: "retry_same",
			messageId: command.input_item_id ?? undefined,
			conversationId: command.target_conversation_id ?? owner.conversation_id,
			...(currentOwner && ["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(currentOwner.flow_status)
				? { runtimeWakeFlowRunId: currentOwner.flow_run_id }
				: {}),
		};
	}
	if (command.status === "failed" || command.status === "cancelled") {
		return {
			commandId: command.command_id,
			commandType: "ai_node.message",
			flowRunId: "",
			status: "failed",
			diagnostics: [
				commandTerminalDiagnostic({
					status: command.status,
					failure_code: command.failure_code,
					failure_json: command.failure_json,
				}),
			],
		};
	}
	const nodeRunId =
		nodeRunForAppliedTurn(deps.db, command.applied_turn_id);
	return {
		commandId: command.command_id,
		commandType: "ai_node.message",
		...flowRunControlTarget(deps.db, command, owner.flow_run_id),
		...(nodeRunId ? { nodeRunId } : {}),
		messageId: command.input_item_id ?? undefined,
		conversationId: command.target_conversation_id ?? owner.conversation_id,
		turnId: command.applied_turn_id ?? undefined,
		status: result.kind === "idempotent" ? "already_applied" : "completed",
	};
}

type AINodeMessageOwner = {
	flow_run_id: string;
	flow_status: string;
	node_status: string;
	conversation_id: string;
};

function readAINodeMessageOwner(
	deps: ExecutionServicesDeps,
	nodeRunId: string,
): AINodeMessageOwner | undefined {
	return deps.db.sqlite
		.prepare(`
			SELECT node.flow_run_id, flow.status AS flow_status,
			  node.status AS node_status,
			  turn_row.conversation_id
			FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN turns turn_row ON turn_row.node_run_id=node.node_run_id
			WHERE node.node_run_id=?
			ORDER BY turn_row.turn_ordinal DESC LIMIT 1
		`)
		.get(nodeRunId) as AINodeMessageOwner | undefined;
}

function readCurrentConversationOwner(
	deps: ExecutionServicesDeps,
	conversationId: string,
): AINodeMessageOwner | undefined {
	return deps.db.sqlite
		.prepare(`
			SELECT node.flow_run_id, flow.status AS flow_status,
			  node.status AS node_status,
			  turn_row.conversation_id
			FROM turns turn_row
			JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE turn_row.conversation_id=?
			  AND node.status NOT IN ${TERMINAL_RUN_STATUSES_SQL}
			  AND flow.status NOT IN ${TERMINAL_RUN_STATUSES_SQL}
			ORDER BY node.attempt DESC, turn_row.turn_ordinal DESC LIMIT 1
		`)
		.get(conversationId) as AINodeMessageOwner | undefined;
}

function nodeRunForAppliedTurn(
	db: StorageReader,
	turnId: string | null,
): string | undefined {
	if (!turnId) return undefined;
	return (
		(
			db.sqlite
				.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
				.get(turnId) as { node_run_id: string | null } | undefined
		)?.node_run_id ?? undefined
	);
}

function commandTerminalDiagnostic(command: {
	status: "failed" | "cancelled";
	failure_code: string | null;
	failure_json: string | null;
}): { code: string; message: string } {
	let message =
		command.status === "cancelled"
			? "AINode message Command was cancelled before application."
			: "AINode message Command failed before application.";
	if (command.failure_json) {
		try {
			const failure = JSON.parse(command.failure_json) as { message?: unknown };
			if (typeof failure.message === "string") message = failure.message;
		} catch {
			// Preserve the stable terminal diagnostic for damaged legacy payloads.
		}
	}
	return {
		code:
			command.failure_code ??
			(command.status === "cancelled"
				? "AI_NODE_MESSAGE_CANCELLED"
				: "AI_NODE_MESSAGE_FAILED"),
		message,
	};
}

function failedResult(
	commandId: string,
	nodeRunId: string,
	flowRunId: string,
	diagnostic: { code: string; message: string },
): ExecutionControlCommandResult {
	return {
		commandId,
		commandType: "ai_node.message",
		flowRunId: flowRunId,
		nodeRunId,
		status: "failed",
		diagnostics: [diagnostic],
	};
}
