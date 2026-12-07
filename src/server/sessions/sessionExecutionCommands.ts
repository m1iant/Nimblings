import { submitCommand } from "../../storage";
import { wakeModelRetries } from "../../model";
import { readCommandQueueStateSync } from "../../storage";
import { commandResultDTOSchema } from "../../core";
import { ExecutionIntentionalYieldError, isSessionRuntimeClosingYield, SESSION_RUNTIME_CLOSING_MESSAGE } from "../../execution";
import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	parseCommandRouteEnvelope,
	parseCommandRouteRequestedBy,
} from "../http/routeBodyPrimitives";

export type SessionExecutionControlRouteParams = {
	sessionId: string;
	action: "pause" | "continue";
};

export async function postSessionExecutionControlRoute(
	context: AppServerContext,
	params: SessionExecutionControlRouteParams,
	body: unknown,
) {
	const parsed = parseCommandRouteEnvelope(body, "Session execution control");
	if (parsed.status === "invalid_request")
		return { http_status: 400 as const, body: parsed };
	const requestedBy = parseCommandRouteRequestedBy(
		parsed.payload.requested_by,
		"Session execution control",
	);
	if (requestedBy.status === "invalid_request")
		return { http_status: 400 as const, body: requestedBy };
	const sequence = parsed.payload.expected_control_sequence;
	if (
		!Number.isSafeInteger(sequence) ||
		Number(sequence) < 0 ||
		Object.keys(parsed.payload).some(
			(key) => key !== "expected_control_sequence" && key !== "requested_by",
		)
	)
		return {
			http_status: 400 as const,
			body: {
				status: "invalid_request",
				code: "invalid_session_control",
				message:
					"An exact expected_control_sequence and requested_by are required.",
			},
		};
	const response = (result: unknown) => ({
		http_status: 200 as const,
		body: commandResultDTOSchema.parse(result),
	});
	const failed = (code: string, message: string) =>
		response({
			status: "failed",
			command_id: parsed.clientCommandId,
			command_type: `session.${params.action}`,
			error: { code, message },
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	if (params.sessionId !== context.sessionId)
		return failed(
			"session_not_found",
			"The target Session is not hosted by this context.",
		);
	const requester = requestedBy.requestedBy;
	const authorized = context.db.sqlite
		.prepare(`
		SELECT 1 FROM actors actor WHERE actor.actor_id=? AND actor.actor_kind='captain'
		AND (? IS NULL OR EXISTS (SELECT 1 FROM conversations conversation WHERE conversation.conversation_id=? AND conversation.owner_actor_id=actor.actor_id))
		AND (? IS NULL OR EXISTS (SELECT 1 FROM turns turn_row WHERE turn_row.turn_id=? AND turn_row.actor_id=actor.actor_id))
	`)
		.get(
			requester.actorId,
			requester.conversationId ?? null,
			requester.conversationId ?? null,
			requester.turnId ?? null,
			requester.turnId ?? null,
		);
	if (!authorized)
		return failed(
			"session_control_not_authorized",
			"Session execution control requires the Session Captain owner and matching optional Conversation/Turn scope.",
		);
	const result = submitCommand(context.db, {
		client_command_id: parsed.clientCommandId,
		command_type: `session.${params.action}`,
		expected_control_sequence: sequence as number,
		now: context.now?.(),
	});
	if (result.kind === "rejected") return failed(result.code, result.message);
	if (result.kind === "conflict")
		return response({
			status: "command_conflict",
			existing_command_id: result.existing_command_id,
			reason: "request_hash_mismatch",
		});
	if (params.action === "continue" && result.kind === "accepted")
		wakeSessionExecution(context);
	if (result.kind === "accepted") wakeModelRetries({session_id:context.sessionId},"checkpoint");
	const sessionRef = {
		kind: "session" as const,
		session_id: context.sessionId,
	};
	return response({
		status: result.kind === "idempotent" ? "already_applied" : "completed",
		...(result.kind === "idempotent"
			? { current_ref: sessionRef }
			: { command_id: result.command.command_id, command_type: result.command.command_type, result_ref: sessionRef }),
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}

/** Starts existing dispatchers only; each retains its existing work ownership. */
export function wakeSessionExecution(context: AppServerContext): void {
	const observe = (work: Promise<unknown> | undefined) => {
		void work?.catch((error) =>
			console.error("[nimblings] Session Continue dispatch failed:", error),
		);
	};
	observe(context.captainInteractionService?.continueSessionExecution?.());
	observe(context.agentRuntime?.drainReadyTurns());
	observe(resumeQueuedFlowRun(context));
	const flowRuns = context.db.sqlite
		.prepare(`
		SELECT flow_run_id FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted')
	`)
		.all() as Array<{ flow_run_id: string }>;
	for (const flowRun of flowRuns) {
		if (context.wakeFlowRuntime) context.wakeFlowRuntime(flowRun.flow_run_id);
		else
			observe(
				context.flowRuntimeService?.kick({ flowRunId: flowRun.flow_run_id }),
			);
	}
}

export async function resumeQueuedFlowRun(context: AppServerContext, isClosing: () => boolean = () => false): Promise<void> {
	if (isClosing()) return;
	const head = readCommandQueueStateSync(context.db, "session:flow").automatic_head_command_id;
	if (!head) return;
	const queued = context.db.sqlite
		.prepare(`
		SELECT client_command_id,target_graph_id,target_graph_snapshot_id FROM commands
		WHERE command_type='graph.run' AND status='queued' AND command_id=?
	`)
		.get(head) as
		| {
				client_command_id: string;
				target_graph_id: string;
				target_graph_snapshot_id: string | null;
		  }
		| undefined;
	if (!queued) return;
	const captainActor = context.db.sqlite
		.prepare("SELECT actor_id FROM actors WHERE actor_kind='captain' LIMIT 1")
		.get() as { actor_id: string } | undefined;
	if (!captainActor)
		throw new Error("Session queued FlowRun requires its Captain owner.");
	const input = {
		graphId: queued.target_graph_id,
		clientCommandId: queued.client_command_id,
		requestedBy: { actorId: captainActor.actor_id },
		beforeAdmission() {
			if (isClosing()) throw new ExecutionIntentionalYieldError(SESSION_RUNTIME_CLOSING_MESSAGE);
		},
	};
	if (isClosing()) return;
	let applied;
	try {
		applied = queued.target_graph_snapshot_id
			? await context.flowRunService.startGraphVersionRun({ ...input, graphVersionId: queued.target_graph_snapshot_id })
			: await context.flowRunService.startSelectedFlowRun?.(input);
	} catch (error) {
		if (isClosing() && isSessionRuntimeClosingYield(error)) return;
		throw error;
	}
	if (isClosing() || !applied?.flowRunId) return;
	if (context.wakeFlowRuntime) context.wakeFlowRuntime(applied.flowRunId);
	else await context.flowRuntimeService?.kick({ flowRunId: applied.flowRunId });
}
