import { captainShellExitNoticeId, type JsonObject } from "../../../../core";
import {
	completeModelCall,
	completeTurnWithAssistantOutput,
	createActorConversation,
	deliverAgentSpawnNoticesIntoTurn,
	ensureTeammateConversation,
	ensureCaptainActorConversation,
	markManagedShellRunning,
	settleManagedShell,
	spawnAgentChild,
	startInputRequest,
	startManagedShell,
	startModelCall,
	startToolInvocation,
	startTurn,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../storage/operations/operationWriter";
import { pauseTurnAtSafeBoundaryInTx } from "../../../../storage/sessions/executionDependencyFactOwner";
import { completeTestModelToolInvocation } from "../../harnesses/modelToolInvocationFixture";

/**
 * Builds the facts the Teammate idle reader looks at through the real storage writers (Turns, model calls, tool
 * calls, Shell processes, agent spawns, commands), the way the runtime writes them. A Session has one Captain so that
 * Teammates and Nimblings have somebody to belong to.
 */
export type IdleWorld = { db: SessionDbHandle; tick(): string };

export type TeammateHandle = { teammateId: string; actorId: string; conversationId: string };

/** The Session's Captain, as the owner of Turns made with addTurn (it has no Teammate id). */
export const CAPTAIN_HANDLE: TeammateHandle = { teammateId: "", actorId: "actor_captain", conversationId: "conversation_captain" };

export function addTeammate(world: IdleWorld, teammateId: string): TeammateHandle {
	const created = ensureTeammateConversation(world.db, { teammate_id: teammateId, created_at: world.tick() });
	return { teammateId: teammateId, actorId: created.actor_id, conversationId: created.conversation_id };
}

/** A Turn of the Teammate, created queued (as the runtime does for a chat or a spawned task) and optionally started. */
export function addTurn(
	world: IdleWorld,
	teammate: TeammateHandle,
	tag: string,
	options: { start?: boolean; parentTurnId?: string } = {},
): string {
	const turnId = `turn_${tag}`;
	world.db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${tag}`,
			conversation_id: teammate.conversationId,
			item_kind: "user_input",
			text_body: `Work for ${tag}.`,
			created_at: world.tick(),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: teammate.conversationId,
			input_item_id: item.item_id,
			actor_id: teammate.actorId,
			...(teammate.teammateId ? { execution_teammate_id: teammate.teammateId } : {}),
			...(options.parentTurnId ? { parent_turn_id: options.parentTurnId } : {}),
			created_at: world.tick(),
		});
	});
	if (options.start !== false) startTurn(world.db, turnId, world.tick());
	return turnId;
}

export function finishTurn(world: IdleWorld, turnId: string, conversationId: string): void {
	completeTurnWithAssistantOutput(world.db, {
		turn_id: turnId,
		status: "completed",
		assistant: { conversation_id: conversationId, text: "done" },
		terminal_at: world.tick(),
	});
}

/** A model call of the Turn that answered with one tool call; returns the call's ids. */
export function modelToolCall(
	world: IdleWorld,
	turnId: string,
	tag: string,
	toolId: string,
	argumentsJson: JsonObject,
): { modelCallId: string; toolCallItemId: string } {
	const modelCallId = `model_${tag}`;
	const toolCallItemId = `call_${tag}`;
	startModelCall(world.db, { model_call_id: modelCallId, turn_id: turnId, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
	completeModelCall(world.db, {
		model_call_id: modelCallId,
		responses: [{
			item_id: toolCallItemId,
			item_kind: "tool_call",
			json_body: { model_tool_call_id: `model_${tag}_call`, tool_id: toolId, arguments_json: argumentsJson },
		}],
		terminal_at: world.tick(),
	});
	return { modelCallId, toolCallItemId };
}

export function startTool(world: IdleWorld, turnId: string, tag: string, toolId: string, argumentsJson: JsonObject): string {
	const call = modelToolCall(world, turnId, tag, toolId, argumentsJson);
	const toolInvocationId = `tool_${tag}`;
	startToolInvocation(world.db, {
		tool_invocation_id: toolInvocationId,
		tool_id: toolId,
		source: { model_call_id: call.modelCallId, tool_call_item_id: call.toolCallItemId },
		created_at: world.tick(),
	});
	return toolInvocationId;
}

/** Completes the call. The Turn goes back to the ready queue (as in the runtime), so it is started again when it can run. */
export function finishTool(world: IdleWorld, toolInvocationId: string, structured: JsonObject = { ok: true }): void {
	completeTestModelToolInvocation(world.db, {
		tool_invocation_id: toolInvocationId,
		outcome: "success",
		tool_result: { ok: true, summary: "done", modelText: "done", structured },
		terminal_at: world.tick(),
	});
	const turn = world.db.sqlite.prepare(`
		SELECT turn.turn_id FROM tool_invocations tool
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id
		WHERE tool.tool_invocation_id=? AND turn.status='queued' AND turn.started_at IS NOT NULL
	`).get(toolInvocationId) as { turn_id: string } | null;
	if (turn) startTurn(world.db, turn.turn_id, world.tick());
}

/**
 * The Turn calls the Shell tool in async mode; the process is running when this returns. The Turn is not ended.
 * `mode` is what the model wrote in the call (default "background"); the recorded call is what the readers look at.
 */
export function startAsyncShell(
	world: IdleWorld,
	turnId: string,
	tag: string,
	options: { mode?: string | null } = {},
): { processRef: string; toolInvocationId: string } {
	const toolInvocationId = startTool(world, turnId, tag, "tool:shell.exec", {
		command: `run-${tag}`,
		// null: the model left mode out (the default, foreground).
		...(options.mode === null ? {} : { mode: options.mode ?? "background" }),
	});
	const processRef = `process_${tag}`;
	finishTool(world, toolInvocationId, { process_ref: processRef });
	startManagedShell(world.db, { process_ref: processRef, origin_tool_invocation_id: toolInvocationId, command: `run-${tag}`, created_at: world.tick() });
	markManagedShellRunning(world.db, processRef, { started_at: world.tick() });
	return { processRef, toolInvocationId };
}

/**
 * The notice id of a background shell command. There is no source row to write: a background command of Captain, or of a named Teammate
 * outside any graph node, is a notice source by what the recorded call and its process already are.
 */
export function shellExitNoticeId(toolInvocationId: string): string {
	return captainShellExitNoticeId(toolInvocationId);
}

export function endShell(world: IdleWorld, processRef: string, diagnostics?: JsonObject): void {
	const result = settleManagedShell(world.db, {
		process_ref: processRef,
		outcome: diagnostics ? "cancelled" : "success",
		exit_code: diagnostics ? null : 0,
		timed_out: false,
		stdout_bytes: 0,
		stderr_bytes: 0,
		stdout_truncated: false,
		stderr_truncated: false,
		stdout_tail: "",
		stderr_tail: "",
		...(diagnostics ? { diagnostics } : {}),
		terminal_at: world.tick(),
	});
	if (result.kind !== "settled") throw new Error(`Shell ${processRef} did not settle: ${result.kind}`);
}

/**
 * The Turn spawns a child (a Nimbling of the Teammate). In background mode the call has ended at admission and the child Turn
 * is queued; in foreground mode the parent Turn waits for the child's round.
 */
export function spawnChild(
	world: IdleWorld,
	parent: TeammateHandle,
	parentTurnId: string,
	tag: string,
	mode: "foreground" | "background",
): { agentSpawnId: string; childTurnId: string } {
	const childActorId = `actor_nimbling_${tag}`;
	createActorConversation(world.db, {
		actor_id: childActorId,
		actor_kind: "nimbling",
		parent_actor_id: parent.actorId,
		conversation_id: `conversation_nimbling_${tag}`,
		created_at: world.tick(),
	});
	const spawnToolId = startTool(world, parentTurnId, `spawn_${tag}`, "tool:agent.spawn", { task: tag, mode });
	const spawned = spawnAgentChild(world.db, {
		agent_spawn_id: spawnToolId,
		child_actor_id: childActorId,
		input: { task: tag, text: `Task ${tag}` },
		child_turn_id: `turn_nimbling_${tag}`,
		child_input_item_id: `item_nimbling_${tag}`,
		mode,
		created_at: world.tick(),
	});
	if (spawned.kind !== "spawned") throw new Error(`spawn ${tag} rejected: ${spawned.code}`);
	if (mode === "background") finishTool(world, spawnToolId, { agent_spawn_id: spawnToolId });
	return { agentSpawnId: spawnToolId, childTurnId: spawned.child_turn_id };
}

export const spawnNotifyChild = (world: IdleWorld, parent: TeammateHandle, parentTurnId: string, tag: string) =>
	spawnChild(world, parent, parentTurnId, tag, "background");

export function endChild(world: IdleWorld, childTurnId: string, status: "completed" | "cancelled" | "interrupted" = "completed"): void {
	startTurn(world.db, childTurnId, world.tick());
	terminalizeTurn(world.db, { turn_id: childTurnId, status, terminal_at: world.tick() });
}

export function deliverNotice(world: IdleWorld, callerTurnId: string, agentSpawnId: string): void {
	deliverAgentSpawnNoticesIntoTurn(world.db, { turn_id: callerTurnId, notices: [{ agent_spawn_id: agentSpawnId, text: "child ended" }], at: world.tick() });
}

/** Direct-chat input accepted for the Teammate while it is busy: a queued command and no Turn yet. */
export function queueChatMessage(world: IdleWorld, teammate: TeammateHandle, tag: string): string {
	const result = submitCommand(world.db, {
		client_command_id: `client_${tag}`,
		command_type: "ainode.send_message",
		conversation_id: teammate.conversationId,
		input: { text: `Queued ${tag}` },
		server_ids: { command_id: `command_${tag}`, input_item_id: `item_queued_${tag}` },
		now: world.tick(),
	});
	if (result.kind !== "accepted") throw new Error(`queued message ${tag} not accepted: ${result.kind}`);
	return result.command.command_id;
}

export function askUser(world: IdleWorld, turnId: string, tag: string): string {
	const request = startInputRequest(world.db, {
		tool_invocation_id: `input_${tag}`,
		direct: { turn_id: turnId, input: { prompt: "Which one?" } },
		created_at: world.tick(),
	});
	return request.input_request_id;
}

export function pauseTurn(world: IdleWorld, turnId: string): "pausing" | "paused" {
	return world.db.transaction((tx) => pauseTurnAtSafeBoundaryInTx(tx, turnId, world.tick())).status;
}

/** An in-flight model call that has not answered yet, so a Pause leaves the Turn pausing. */
export function startUnansweredModelCall(world: IdleWorld, turnId: string, tag: string): void {
	const modelCallId = `model_${tag}`;
	startModelCall(world.db, { model_call_id: modelCallId, turn_id: turnId, provider_id: "fixture", model_id: "deterministic", created_at: world.tick() });
	world.db.transaction((tx) => transitionOperationRunningInTx(tx, modelCallId, world.tick()));
}
