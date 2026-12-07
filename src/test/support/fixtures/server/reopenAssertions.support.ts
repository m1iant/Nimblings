import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { waitUntil } from "../../common/wait";
import { postCaptainUserMessageRoute, postCaptainTurnControlRoute } from "../../../../server/runtime/commandHandlers";
import { postQueueManagementRoute } from "../../../../server/conversations/queueCommandHandlers";
import { readCommandQueueStateSync, submitCommand, type SubmitCommandResult } from "../../../../storage";
import { type KeepScript } from "./asyncKeepWorld.support";
import { type RestartEvent, type RestartHostRun } from "./restartHost.support";
import { type ReopenBoundary, type ReopenExit, type ReopenOwner } from "./reopenBoundaries.support";

export async function reachReopenBoundary(run: RestartHostRun, exit: ReopenExit, boundary?: ReopenBoundary) {
	run.startChild();
	const cut = await run.waitForEvent("boundary_ready");
	if (boundary !== "between") run.signalChild(exit === "close" ? "SIGTERM" : "SIGKILL");
	const ended = await run.waitForChildExit();
	if (exit === "close" && (ended.code !== 0 || !run.events().some((event) => event.kind === "close_succeeded")))
		throw new Error(`The real host did not close: ${JSON.stringify(ended)}\n${run.childLog()}`);
	if (exit === "kill" && ended.signal !== "SIGKILL") throw new Error(`Expected real SIGKILL, got ${JSON.stringify(ended)}`);
	return cut;
}

export async function reopenQuietly(run: RestartHostRun, script: KeepScript = () => ({ text: "RESUMED-WORK-COMPLETE" })) {
	const host = await run.startNextHost(script);
	await host.context!.agentRuntime?.drainReadyTurns();
	await host.context!.captainInteractionService?.waitForIdle?.();
	return host;
}

export async function resumeReopenedTurn(run: RestartHostRun, owner: ReopenOwner, cut: RestartEvent, id = "resume_reopened") {
	const host = run.requireHost();
	const body = { client_command_id: id, payload: { conversation_id: String(cut.conversation_id),
		requested_by: { actor_id: String(cut.actor_id), conversation_id: String(cut.conversation_id) } } };
	if (owner === "captain") return (await postCaptainTurnControlRoute(host.context!, { sessionId: host.sessionId, turnId: String(cut.turn_id) }, body, "resume")).body;
	if (owner === "nimbling" || owner === "spawned-nimbling") {
		// HTTP owner qualification belongs to the page group. Exercise the real generic Resume writer
		// and normalized runtime here, returning its actual receipt rather than manufacturing an HTTP DTO.
		const result = submitCommand(host.db!, { command_type: "turn.retry_interrupted", client_command_id: id,
			conversation_id: String(cut.conversation_id), turn_id: String(cut.turn_id), now: host.context!.now?.() });
		if (result.kind === "accepted") {
			await host.context!.agentRuntime!.drainReadyTurns();
			await waitUntil(() => Boolean(host.db!.sqlite.prepare("SELECT 1 FROM turns WHERE retry_of_turn_id=? AND status IN ('completed','failed','cancelled','interrupted')").get(String(cut.turn_id))), "the admitted Nimbling retry settles");
		}
		return result;
	}
	const result = await handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/agent-turns/${cut.turn_id}/resume`, body: JSON.stringify(body) });
	const bodyResult = JSON.parse(result.body) as Record<string, unknown>;
	// The Teammate route acknowledges admission; wait for the real retry before taking request-count baselines.
	if (bodyResult.status === "completed") await waitUntil(() => Boolean(host.db!.sqlite.prepare(
		"SELECT 1 FROM turns WHERE retry_of_turn_id=? AND status IN ('completed','failed','cancelled','interrupted')"
	).get(String(cut.turn_id))), "the admitted Teammate retry settles");
	return bodyResult;
}

export async function sendReopenedMessage(run: RestartHostRun, owner: ReopenOwner, conversation: string, message: string, id: string) {
	const host = run.requireHost();
	if (owner === "captain") return postCaptainUserMessageRoute(host.context!, { sessionId: host.sessionId! }, {
		client_command_id: id, payload: { message_text: message, conversation_id: conversation,
			requested_by: { actor_id: "actor_captain", conversation_id: conversation } },
	}, { completion: "admitted" });
	return handleAppServerHttpMutationRequest(host.context!, { method: "POST", path: `/sessions/${host.sessionId}/conversations/${conversation}/agent-messages`,
		body: JSON.stringify({ client_command_id: id, payload: { message } }) });
}

export async function releaseReopenedQueue(run: RestartHostRun, scope: string, id = "release_reopened") {
	const host = run.requireHost();
	return postQueueManagementRoute(host.context!, { sessionId: host.sessionId, action: "release" }, {
		client_command_id: id, payload: { queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(host.db!, scope).snapshot_event_seq,
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
}

/** The existing generic command admission boundary receives the planned new command. No future export/import
 * is needed in the red commit. A rejection/throw is captured as the actual product result, not a fixture error.
 * Keep this exact request shape aligned with plan-4 §5 when the command writer is implemented.
 */
export function abandonReopenedTurn(run: RestartHostRun, cut: RestartEvent, expected: number, id = "abandon_reopened"):
	SubmitCommandResult | { kind: "threw"; message: string } {
	try {
		return submitCommand(run.requireHost().db!, {
			client_command_id: id, command_type: "turn.abandon_interrupted", conversation_id: String(cut.conversation_id),
			turn_id: String(cut.turn_id), expected_retryable_event_seq: expected,
		});
	} catch (error) { return { kind: "threw", message: error instanceof Error ? error.message : String(error) }; }
}
