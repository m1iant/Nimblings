import { z } from "zod";
import { planReopenHandBackSync, type ReopenHandBackSelection } from "../../storage";
import { readReopenHandBackSync, runReopenHandBackAction, submitReopenHandBack, type HandBackResult, type ReopenHandBackAction } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { parseCommandRouteEnvelope, parseCommandRouteRequestedBy } from "../http/routeBodyPrimitives";
import { deliverAgentSpawnNoticesAndKick, deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../captain/captainRuntimeNotices";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../captain/captainFlowTerminalNotices";
import { kickFlowRunRuntimeAfterDurableCommand } from "../runtime/runtimeKick";
import { wakeSessionQueueRuntime } from "../conversations/queueRuntimeWake";
import type { ReopenHandBackRouteResponse } from "./reopenHandbackContracts";

const id = z.string().min(1).max(500);
const seq = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const selectionSchema = z.object({
	report_ids: z.array(seq).optional(), excluded_conversation_ids: z.array(id).optional(),
	excluded_items: z.array(z.object({ report_id: seq, kind: id, object_id: id,
		boundary_ref: z.object({ epoch_id: id.nullable(), event_seq: seq.nullable() }).strict() }).strict()).optional(),
}).strict();
const invalid = (message: string): ReopenHandBackRouteResponse => ({ http_status: 400, body: { status: "invalid_request", code: "handback_request_invalid", message } });
const missing = (sessionId: string): ReopenHandBackRouteResponse => ({ http_status: 404, body: { status: "not_found", session_id: sessionId } });

export function getReopenHandBackPreviewRoute(context: AppServerContext, params: { sessionId: string; query?: URLSearchParams }): ReopenHandBackRouteResponse {
	if (params.sessionId !== context.sessionId) return missing(params.sessionId);
	try {
		const values: Record<string, unknown> = {};
		for (const key of params.query?.keys() ?? []) {
			if (params.query!.getAll(key).length !== 1) return invalid("Duplicate hand-back selection field.");
			values[key] = JSON.parse(params.query!.get(key)!);
		}
		return { http_status: 200, body: { status: "ok", session_id: context.sessionId, ...planReopenHandBackSync(context.db, selectionSchema.parse(values)) } };
	} catch (error) { return invalid(error instanceof Error ? error.message : String(error)); }
}

function checked(context: AppServerContext, params: { sessionId: string }, body: unknown, retry: boolean) {
	if (params.sessionId !== context.sessionId) return { response: missing(params.sessionId) };
	const envelope = parseCommandRouteEnvelope(body, "Hand everything back");
	if (envelope.status !== "ok") return { response: invalid(envelope.message) };
	const requester = parseCommandRouteRequestedBy(envelope.payload.requested_by, "Hand everything back");
	if (requester.status !== "ok") return { response: invalid(requester.message) };
	const owner = context.db.sqlite.prepare(`SELECT conversation.conversation_id FROM actors actor JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
	 WHERE actor.actor_id=? AND actor.actor_kind='captain'`).get(requester.requestedBy.actorId) as { conversation_id: string } | null;
	if (!owner || (requester.requestedBy.conversationId && requester.requestedBy.conversationId !== owner.conversation_id) || requester.requestedBy.turnId)
		return { response: { http_status: 403, body: { status: "rejected", code: "handback_not_authorized", message: "Hand-back requires the Session Captain owner on the user's page." } } as ReopenHandBackRouteResponse };
	try {
		const { requested_by: ignoredBy, note, ...selectionFields } = envelope.payload;
		const selection: ReopenHandBackSelection = selectionSchema.parse(selectionFields);
		if (note !== undefined && (typeof note !== "string" || note.length > 24_000)) return { response: invalid("User note must be text of at most 24000 characters.") };
		if (retry && (Object.keys(selectionFields).length || note !== undefined)) return { response: invalid("Retry uses the original action's selection and note.") };
		return { clientCommandId: envelope.clientCommandId, requestedBy: { actor_id: requester.requestedBy.actorId, conversation_id: owner.conversation_id }, selection, note: note as string | undefined };
	} catch { return { response: invalid("Hand-back selection is malformed.") }; }
}

export async function postReopenHandBackRoute(context: AppServerContext, params: { sessionId: string }, body: unknown): Promise<ReopenHandBackRouteResponse> {
	const request = checked(context, params, body, false);
	if (request.response) return request.response;
	let result: HandBackResult;
	try { result = submitReopenHandBack(context.db, { ...request.selection, client_command_id: request.clientCommandId!, requested_by: request.requestedBy!, ...(request.note !== undefined ? { note: request.note } : {}), now: context.now?.() }); }
	catch (error) { return invalid(error instanceof Error ? error.message : String(error)); }
	if (result.kind === "applied" || result.kind === "already_applied") await wakeAfterHandBack(context, result.action);
	return response(result);
}
export async function postReopenHandBackRetryRoute(context: AppServerContext, params: { sessionId: string; actionId: string }, body: unknown): Promise<ReopenHandBackRouteResponse> {
	const request = checked(context, params, body, true);
	if (request.response) return request.response;
	if (!readReopenHandBackSync(context.db, params.actionId)) return missing(context.sessionId);
	const result = runReopenHandBackAction(context.db, params.actionId, { retry: true, now: context.now?.() });
	if (result.kind === "applied") await wakeAfterHandBack(context, result.action);
	return response(result);
}
const response = (result: HandBackResult): ReopenHandBackRouteResponse => result.kind === "rejected"
	? { http_status: 409, body: { status: "rejected", code: result.code, message: result.message } }
	: result.kind === "conflict" ? { http_status: 409, body: { status: "command_conflict", action_id: result.action_id } }
	: { http_status: 200, body: { status: result.kind, action: result.action } };

/** All durable steps precede asynchronous dispatch; the existing runtime owners decide what can actually start. */
export async function wakeAfterHandBack(context: AppServerContext, action: ReopenHandBackAction): Promise<void> {
	if (action.phase === "host_reopened") return;
	// Queue the original notices synchronously before any resumed Flow can claim its Teammate.
	// These real notice inputs hold the same conversation lane as an already recorded Resume.
	deliverCaptainFlowRunTerminalNoticesAndKick(context);
	deliverAgentSpawnNoticesAndKick(context);
	deliverCaptainRuntimeNoticesAndKick(context);
	deliverTeammateRuntimeNoticesAndKick(context);
	const work: Promise<unknown>[] = [];
	for (const result of action.steps) {
		const step = action.scope.steps.find(step => step.step_key === result.step_key);
		const section = action.scope.sections.find(section => section.conversation_id === step?.conversation_id);
		if (result.result === "done" && step?.stage === "resume" && section?.actor.actor_kind === "captain" && typeof result.detail.turn_id === "string") work.push(Promise.resolve(context.captainInteractionService?.recoverTurn?.(result.detail.turn_id)));
	}
	work.push(Promise.resolve(context.agentRuntime?.drainReadyTurns()));
	for (const id of action.scope.flow_run_ids) work.push(kickFlowRunRuntimeAfterDurableCommand(context, { flowRunId: id }));
	for (const scope of new Set([...action.scope.reopen_held_queues, ...action.scope.sections.map(section => `conversation:${section.conversation_id}`)])) work.push(wakeSessionQueueRuntime(context, scope));
	for (const result of await Promise.allSettled(work)) if (result.status === "rejected") console.error("[nimblings] Hand-back dispatch failed after durable commit:", result.reason);
}
