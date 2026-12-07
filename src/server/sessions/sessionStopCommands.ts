import {
	listSessionStopActionsSync,
	planSessionStopScopeSync,
	readSessionExecutionStateSync,
	readSessionKillInProgressSync,
	readSessionStopActionSync,
	submitSessionStop,
	type SessionStopActionDto,
	type SessionStopKind,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { shellProcessHostStartedAtMs } from "../operations/shellProcessRuntimeState";
import { parseCommandRouteEnvelope, parseCommandRouteRequestedBy } from "../http/routeBodyPrimitives";
import type {
	SessionKillRetryRouteParams,
	SessionKillRetryRouteResponse,
	SessionStopPreviewDTO,
	SessionStopPreviewRouteParams,
	SessionStopPreviewRouteResponse,
	SessionStopRouteBody,
	SessionStopRouteParams,
	SessionStopRouteResponse,
} from "./sessionStopRouteContracts";

/**
 * The Session-wide Stop and Kill routes. The storage transaction decides and
 * records everything (session-stop-fact-owner.ts); this file is the envelope, who may ask, the plain answer for each outcome, and what
 * the host is told after the commit: the Turns the transaction ended are aborted in memory, the cancelled Flows are woken, and a Kill's
 * cleanup service is started (it aborts the Kill's Turns itself). A Stop or a Kill is never a `session:execution-control` command: a paused Session stays
 * paused, and the page asks the person, not the model.
 */

/** What only this host's memory knows: the commands it still holds (read just before the plan, so a release in between only makes the cleanup say already_ended). */
export const hostFacts = (context: AppServerContext) => ({ heldProcessRefs: new Set(context.shellProcessController?.heldProcessRefs?.() ?? []), hostStartedAtMs: shellProcessHostStartedAtMs() });

const KINDS = ["stop", "kill"] as const;
const asKind = (value: unknown): SessionStopKind | undefined => KINDS.find((kind) => kind === value);

const LABEL: Record<SessionStopKind, string> = { stop: "Session Stop", kill: "Session Kill" };

type RequestCheck =
	| { status: "ok"; clientCommandId: string }
	| { status: "answer"; response: { http_status: 200 | 400 | 404; body: SessionStopRouteBody } };

/** The envelope, the requester and the rule that only the Session's Captain owner (the page's person) may ask. */
function checkRequest(context: AppServerContext, sessionId: string, label: string, body: unknown): RequestCheck {
	if (sessionId !== context.sessionId) return { status: "answer", response: { http_status: 404, body: { status: "not_found", session_id: sessionId } } };
	const invalid = (code: string, message: string): RequestCheck => ({ status: "answer", response: { http_status: 400, body: { status: "invalid_request", code, message } } });
	const envelope = parseCommandRouteEnvelope(body, label);
	if (envelope.status === "invalid_request") return invalid(envelope.code, envelope.message);
	const requestedBy = parseCommandRouteRequestedBy(envelope.payload.requested_by, label);
	if (requestedBy.status === "invalid_request") return invalid(requestedBy.code, requestedBy.message);
	if (Object.keys(envelope.payload).some((key) => key !== "requested_by"))
		return invalid("invalid_session_stop", `${label} takes only requested_by in its payload.`);
	const owner = context.db.sqlite.prepare("SELECT 1 FROM actors WHERE actor_id = ? AND actor_kind = 'captain'").get(requestedBy.requestedBy.actorId);
	if (!owner)
		return { status: "answer", response: { http_status: 200, body: { status: "failed", code: "session_stop_not_authorized", message: `${label} requires the Session Captain owner.` } } };
	return { status: "ok", clientCommandId: envelope.clientCommandId };
}

export async function postSessionStopRoute(context: AppServerContext, params: SessionStopRouteParams, body: unknown): Promise<SessionStopRouteResponse> {
	const kind = params.action;
	const checked = checkRequest(context, params.sessionId, LABEL[kind], body);
	if (checked.status === "answer") return checked.response;
	// The page is the person: a request through this route is the user's, whichever actor id the owner's page sends.
	const result = submitSessionStop(context.db, { kind, client_command_id: checked.clientCommandId, requested_by: { kind: "user" }, now: context.now?.(), host: hostFacts(context) });
	switch (result.kind) {
		case "already_applied":
			return { http_status: 200, body: { status: "already_applied", kind, action: result.action } };
		case "conflict":
			return { http_status: 200, body: { status: "command_conflict", reason: "request_hash_mismatch", existing_stop_action_id: result.existing_stop_action_id } };
		case "rejected":
			return { http_status: 200, body: { status: "session_kill_in_progress", code: "session_kill_in_progress", stop_action_id: result.stop_action_id, message: `A Session Kill is still cleaning up (${result.stop_action_id}); nothing else can be applied until it has finished.` } };
		case "nothing_to_stop":
			return { http_status: 200, body: { status: result.code, code: result.code, message: result.code === "nothing_to_kill" ? "No Agent run, Flow, background command or reminder is left to kill." : "No Agent run or Flow is running; a Stop leaves background commands and reminders alone." } };
		case "applied": {
			const cleanup = await tellHostAfterCommit(context, result.action);
			return { http_status: 200, body: { status: "applied", kind, action: result.action, ...(kind === "kill" ? { cleanup } : {}) } };
		}
	}
}

/**
 * After the commit: abort in memory every Turn the transaction ended (the same two calls the interrupt route makes: Captain's and the
 * Agent runtime's, each ignoring a Turn it does not own), wake the Flows it cancelled, and start a Kill's cleanup if a service exists.
 * Nothing here can undo the commit, so a failure is logged and the durable record stays the truth.
 */
async function tellHostAfterCommit(context: AppServerContext, action: SessionStopActionDto): Promise<"started" | "not_started"> {
	// A Kill's cleanup service owns the Turn aborts (it records a step for each); without one the route aborts them itself.
	const cleanupOwnsTurns = action.kind === "kill" && context.sessionKillCleanupService !== undefined;
	for (const turnId of cleanupOwnsTurns ? [] : action.scope.turn_ids) {
		try {
			context.captainInteractionService?.abortFencedTurn?.(turnId);
			context.agentRuntime?.abortFencedTurns([turnId]);
		} catch (error) {
			console.error(`[nimblings] Aborting Turn ${turnId} after ${LABEL[action.kind]} failed:`, error);
		}
	}
	// A Kill's cleanup service ends the cancelled Flows' commands itself, after every Agent was told to stop (a hanging Flow cleanup must
	// not hold the other Agents' abort back); a Stop, or a Kill without the service, ends them here.
	if (!cleanupOwnsTurns) await abortCancelledFlowRuns(context, action.scope.flow_run_ids, LABEL[action.kind]);
	if (action.kind !== "kill" || !context.sessionKillCleanupService) return "not_started";
	void context.sessionKillCleanupService.run(action.stop_action_id).catch((error: unknown) => console.error(`[nimblings] Session Kill cleanup ${action.stop_action_id} failed:`, error));
	return "started";
}

/**
 * A cancelled Flow's running node commands end through the Flow runtime's own cancellation (the one Stop FlowRun uses), not a second
 * kill path; a host without that service only wakes the scheduler. A failure is logged: the durable record stays the truth.
 */
export async function abortCancelledFlowRuns(context: AppServerContext, flowRunIds: readonly string[], label: string): Promise<void> {
	for (const flowRunId of flowRunIds) {
		try {
			if (context.executionControlService?.abortCancelledFlowRun) await context.executionControlService.abortCancelledFlowRun({ flowRunId: flowRunId });
			else if (context.wakeFlowRuntime) context.wakeFlowRuntime(flowRunId);
			else void context.flowRuntimeService?.kick({ flowRunId: flowRunId })?.catch?.((error: unknown) => console.error("[nimblings] Flow wake after Session Stop failed:", error));
		} catch (error) {
			console.error(`[nimblings] Ending Flow ${flowRunId} after ${label} failed:`, error);
		}
	}
}

/** What the confirmation box shows: the same plan the transaction uses, read without writing. */
export async function getSessionStopPreviewRoute(context: AppServerContext, params: SessionStopPreviewRouteParams): Promise<SessionStopPreviewRouteResponse> {
	if (params.sessionId !== context.sessionId) return { http_status: 404, body: { status: "not_found", session_id: params.sessionId } };
	const kind = asKind(params.kind);
	if (!kind)
		return { http_status: 400, body: { status: "invalid_request", code: "session_stop_preview_kind_invalid", message: "The kind query must be stop or kill." } };
	// One synchronous stretch: the plan, the pause and the Kill under way describe one moment.
	const plan = planSessionStopScopeSync(context.db, kind, hostFacts(context));
	const role = (name: string) => plan.turns.filter((turn) => turn.role === name).length;
	const killInProgress = readSessionKillInProgressSync(context.db);
	const body: SessionStopPreviewDTO = {
		status: "ok",
		session_id: context.sessionId,
		kind,
		session_paused: readSessionExecutionStateSync(context.db).status !== "running",
		turns: { captain: role("captain"), teammate: role("teammate"), nimbling: role("nimbling"), node: role("node"), other: role("other"), total: plan.turns.length },
		flow_run_ids: plan.flow_run_ids,
		recovery_flow_run_ids: plan.recovery_flow_run_ids,
		background_shells: plan.process_refs.length,
		process_refs: plan.process_refs,
		reminders: plan.reminder_ids.length,
		held_queues: plan.held_queues,
		// By queued command, as the summary counts them (one command may report several notices).
		queued_notices: new Set(plan.folded_notice_commands.map((entry) => entry.command_id)).size,
		retained: plan.retained,
		...(killInProgress ? { kill_in_progress: killInProgress } : {}),
		...(killInProgress && context.sessionKillCleanupService?.isRunning && !context.sessionKillCleanupService.isRunning(killInProgress.stop_action_id) ? { kill_stalled: true as const } : {}),
		numbers_may_differ: true,
	};
	return { http_status: 200, body };
}

/**
 * Retry of a finished Kill's failed steps. The route only checks and hands over: the Kill must exist, be a Kill, be finished with
 * failures; the cleanup service redoes the steps (a retry is its own idempotent act: it takes up only the steps still failed, so no
 * client command id is stored for it).
 */
export async function postSessionKillRetryRoute(context: AppServerContext, params: SessionKillRetryRouteParams, body: unknown): Promise<SessionKillRetryRouteResponse> {
	const checked = checkRequest(context, params.sessionId, "Session Kill retry", body);
	if (checked.status === "answer") return checked.response as SessionKillRetryRouteResponse;
	const failed = (code: Extract<SessionKillRetryRouteResponse["body"], { status: "failed" }>["code"], message: string): SessionKillRetryRouteResponse => ({ http_status: 200, body: { status: "failed", code, message } });
	const action = readSessionStopActionSync(context.db, params.stopActionId);
	if (!action) return { http_status: 404, body: { status: "not_found", session_id: context.sessionId, stop_action_id: params.stopActionId } };
	if (action.kind !== "kill") return failed("session_stop_not_a_kill", "Only a Session Kill has a cleanup to retry.");
	const service = context.sessionKillCleanupService;
	// Still recorded: running now (retry when it has finished), or stopped on a failed write (nothing runs it: Retry runs it again).
	if (action.phase === "recorded" && (!service || (service.isRunning ? service.isRunning(action.stop_action_id) : true)))
		return failed("session_kill_cleanup_running", "The Kill's cleanup has not finished yet; retry when it has.");
	if (action.phase === "completed") return failed("session_kill_nothing_to_retry", "Every step of this Kill finished.");
	if (!service) return failed("session_kill_cleanup_unavailable", "This host has no Kill cleanup service, so its failed steps cannot be retried.");
	const retried = await service.retry(action.stop_action_id);
	return { http_status: 200, body: { status: "retry_started", stop_action_id: action.stop_action_id, ...retried } };
}

/**
 * A Kill still `recorded` is either being worked on by this host's cleanup (`running`: it must not be retried) or stalled (its record is
 * unfinished and nothing of this host runs it: Retry resumes it). A host that cannot tell (no cleanup service, or one that does not say)
 * leaves it out.
 */
export function withKillCleanupState(context: AppServerContext, actions: SessionStopActionDto[]): SessionStopActionDto[] {
	const service = context.sessionKillCleanupService;
	if (!service?.isRunning) return actions;
	return actions.map((action) => action.kind === "kill" && action.phase === "recorded" ? { ...action, cleanup_state: service.isRunning!(action.stop_action_id) ? "running" : "stalled" } : action);
}

/** The actions the Session page lists, newest first, at most this many. */
export const SESSION_PAGE_STOP_ACTION_LIMIT = 10;
export function readSessionPageStopActions(context: AppServerContext): SessionStopActionDto[] {
	return withKillCleanupState(context, listSessionStopActionsSync(context.db, hostFacts(context)).slice(0, SESSION_PAGE_STOP_ACTION_LIMIT));
}
