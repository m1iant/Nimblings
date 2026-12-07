import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import { operationDetailReadModelHint, operationRuntimeRef, sessionProcessesReadModelHint, shellProcessLaunchingOperationId } from "../readModel/detailDtos";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { publishShellProcessUpdated } from "../operations/operationShell";
import { parseShellProcessStopRouteBody } from "../http/routeBodyParsers";
import type { AgentSpawnStopRouteParams, AgentSpawnStopRouteResponse } from "../operations/operationRouteContracts";
import { stopNotifySpawn } from "../captain/captainStop";
import { stopSpawnTargetAllowed } from "../../storage";

/**
 * The user's Stop on a background Nimbling's row. It is Captain's agent.stop with the
 * user as the one who stopped it: only a background spawn, only one Captain or a Teammate outside any graph node started, the child
 * Turn and what it owns fenced in one transaction, the owner still told by the cancelled round's ordinary notice. A spawn that
 * already ended answers already_applied and writes nothing, so a repeat, or Captain stopping it first, changes nothing: unless a
 * background command it started is still held by the host. Then the Stop asks the host again, and the answer is "failed" with
 * `agent_stop_cleanup_incomplete` for as long as one stays held (the round itself is stopped; the process is not confirmed
 * ended), so a failed cleanup is never shown as a finished Stop.
 */
export async function stopBackgroundAgentCommand(
	context: AppServerContext,
	input: { agentSpawnId: string; clientCommandId: string },
): Promise<CommandResultDTO> {
	const hint = [sessionProcessesReadModelHint(context), operationDetailReadModelHint(context, input.agentSpawnId)];
	const targetRef = operationRuntimeRef(context, input.agentSpawnId);
	const outcome = await stopNotifySpawn(
		{
			db: () => context.db,
			abortFencedTurns: (turnIds) => { context.agentRuntime?.abortFencedTurns(turnIds); },
			shellProcessController: () => context.shellProcessController,
			now: () => context.now?.() ?? new Date().toISOString(),
		},
		input.agentSpawnId,
		{ kind: "user" },
		stopSpawnTargetAllowed,
	);
	if (outcome.status === "refused") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "agent_spawn.stop",
			error: { code: outcome.code, message: outcome.message },
			read_model_hint: hint[0],
		});
	}
	const unsettled = outcome.unsettled_process_refs ?? [];
	const retried = [...(outcome.retried_process_refs ?? []), ...(outcome.record_written_process_refs ?? [])];
	if (outcome.status === "already_terminal" && unsettled.length === 0 && retried.length === 0) {
		return commandResultDTOSchema.parse({ status: "already_applied", current_ref: targetRef, read_model_hint: hint[1] });
	}
	// The Processes list and this Agent's detail changed (the Agent ended, or a process's Stop failed or was retried).
	await publishShellProcessUpdated(context, [input.agentSpawnId, ...unsettled, ...retried].map((ref) => shellProcessLaunchingOperationId(context, ref) ?? ref));
	if (unsettled.length > 0) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: input.clientCommandId,
			command_type: "agent_spawn.stop",
			error: {
				code: "agent_stop_cleanup_incomplete",
				message: `${outcome.status === "stopped" ? "The Agent's round was stopped" : "The Agent's round had already ended"}, but its background cleanup is not finished. ${outcome.note ?? `Could not confirm these background commands ended: ${unsettled.join(", ")}.`} Stop again (here or on the Processes page), or confirm on the Processes page that they ended. Until then their Teammate stays busy.`,
				details: { process_refs: unsettled },
			},
			read_model_hint: hint[1],
		});
	}
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: input.clientCommandId,
		command_type: "agent_spawn.stop",
		result_ref: targetRef,
		read_model_hint: hint[1],
	});
}

export async function postAgentSpawnStopRoute(
	context: AppServerContext,
	params: AgentSpawnStopRouteParams,
	body: unknown,
): Promise<AgentSpawnStopRouteResponse> {
	const notFound = (): AgentSpawnStopRouteResponse => ({
		http_status: 404,
		body: { status: "not_found", session_id: params.sessionId, agent_spawn_id: params.agentSpawnId },
	});
	if (params.sessionId !== context.sessionId) return notFound();
	const exists = context.db.sqlite.prepare("SELECT 1 FROM agent_spawns WHERE agent_spawn_id=?").get(params.agentSpawnId);
	if (!exists) return notFound();
	const parsed = parseShellProcessStopRouteBody(context, { sessionId: params.sessionId, operationId: params.agentSpawnId }, body);
	if (parsed.status === "invalid_request") {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: parsed.session_id,
				agent_spawn_id: params.agentSpawnId,
				code: parsed.code,
				message: parsed.message,
			},
		};
	}
	return {
		http_status: 200,
		body: await stopBackgroundAgentCommand(context, { agentSpawnId: params.agentSpawnId, clientCommandId: parsed.clientCommandId }),
	};
}
