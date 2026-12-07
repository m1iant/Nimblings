import { type CommandResultDTO, commandResultDTOSchema } from "../../core";
import { classifyToolCallMoveSync, notifyCommandProgress, recordToolDetachmentInTx, type ToolCallMoveClass } from "../../storage";
import { SHELL_EXEC_TOOL_ID, shellProcessRefForToolInvocation } from "../../tools";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { operationDetailReadModelHint, operationRuntimeRef, sessionProcessesReadModelHint } from "../readModel/detailDtos";
import { parseShellProcessStopRouteBody } from "../http/routeBodyParsers";
import type { ShellProcessStopRouteParams, ShellProcessStopRouteResponse } from "./operationRouteContracts";
import { createTargetUpdatedPush } from "../live/pushEvents";
import { readLatestEventSeq } from "../../storage";

const COMMAND_TYPE = "tool_call.move_to_background";

/**
 * The user's "Move to background" on the row of a running foreground shell.exec or graph.run call of Captain. The call ends with a "moved to the background" result; the command or Flow it started keeps running and its end reaches
 * Captain as a runtime notice. What happens next is Captain's to decide.
 *
 * The decision and the durable fact (tool_invocation_detachments) are written in one synchronous step with no await between them, so two
 * clicks never both write: the second finds the fact and answers already_applied. A call that ended, never started, or is of another kind
 * answers a plain "not running" / "not movable" failure and writes nothing.
 *  - shell.exec: the supervisor releases the running foreground command (the fact is written first, inside `beforeRelease`, so it is
 *    durable before the call's result is stored: that result starts the managed process and registers the exit notice).
 *  - graph.run: the fact is written; the waiting call reads it (its next read, woken at once) and returns the background-style result.
 */
export function moveToolCallToBackground(context: AppServerContext, input: { operationId: string; clientCommandId: string }): CommandResultDTO {
	const hints = moveHints(context, input.operationId);
	const failed = (code: string, message: string) => commandResultDTOSchema.parse({
		status: "failed", command_id: input.clientCommandId, command_type: COMMAND_TYPE, error: { code, message }, read_model_hint: hints.detail,
	});
	const answerFor = (cls: ToolCallMoveClass | undefined): CommandResultDTO | undefined => {
		if (cls === "moved") return commandResultDTOSchema.parse({ status: "already_applied", current_ref: operationRuntimeRef(context, input.operationId), read_model_hint: hints.page });
		if (cls === "not_movable") return failed("tool_call_not_movable", "Only a running foreground shell.exec or graph.run call of Captain can be moved to the background.");
		if (cls === "not_running" || cls === undefined) return failed("tool_call_not_running", "This call is not running any more, so there is nothing to move to the background.");
		return undefined;
	};
	const completed = () => {
		publishMoved(context, input.operationId);
		return commandResultDTOSchema.parse({ status: "completed", command_id: input.clientCommandId, command_type: COMMAND_TYPE, result_ref: operationRuntimeRef(context, input.operationId), read_model_hint: hints.page });
	};

	const before = classifyToolCallMoveSync(context.db, input.operationId);
	const early = answerFor(before);
	if (early) return early;
	const at = context.now?.() ?? new Date().toISOString();
	const toolId = (context.db.sqlite.prepare("SELECT tool_id FROM tool_invocations WHERE tool_invocation_id=?").get(input.operationId) as { tool_id: string }).tool_id;
	const write = () => context.db.transaction((tx) => recordToolDetachmentInTx(tx, { tool_invocation_id: input.operationId, at }));

	if (toolId === SHELL_EXEC_TOOL_ID) {
		const source = context.shellForegroundSource;
		if (!source) return failed("tool_call_not_running", "This host holds no running foreground command for this call.");
		let written: ReturnType<typeof write> | undefined;
		const outcome = source.detachForeground(shellProcessRefForToolInvocation(input.operationId), () => {
			written = write();
			return written.kind === "recorded";
		});
		if (outcome === "detached") return completed();
		if (outcome === "refused") {
			// The fact could not be written (the call changed since the check): say what it is now.
			return answerFor(classifyToolCallMoveSync(context.db, input.operationId)) ?? failed("tool_call_not_running", "This call is not running any more, so there is nothing to move to the background.");
		}
		// This host does not hold it as a running foreground command (it ended or is being stopped).
		return failed("tool_call_not_running", "The command is no longer running in the foreground, so there is nothing to move to the background.");
	}

	const result = write();
	if (result.kind === "recorded") {
		// Wake the waiting call at once; its own timer would find the fact within 100 ms anyway.
		notifyCommandProgress(context.db);
		return completed();
	}
	return answerFor(result.kind === "already_detached" ? "moved" : result.kind) ?? failed("tool_call_not_running", "This call is not running any more, so there is nothing to move to the background.");
}

function moveHints(context: AppServerContext, operationId: string) {
	const turn = context.db.sqlite.prepare(`
		SELECT turn.conversation_id FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn ON turn.turn_id=call.turn_id WHERE tool.tool_invocation_id=?
	`).get(operationId) as { conversation_id: string } | undefined;
	return {
		detail: operationDetailReadModelHint(context, operationId),
		page: turn
			? { kind: "conversation_page" as const, session_id: context.sessionId, conversation_id: turn.conversation_id }
			: operationDetailReadModelHint(context, operationId),
	};
}

/** Open pages re-read the conversation row, the call's detail and the Processes list (best effort: the stored fact is the truth). */
function publishMoved(context: AppServerContext, operationId: string): void {
	if (!context.serverPushBus) return;
	try {
		const hints = moveHints(context, operationId);
		void readLatestEventSeq(context.db).then((latestEventSeq) => {
			try {
				context.serverPushBus?.publish(createTargetUpdatedPush({
					sessionId: context.sessionId,
					serverMessageId: `server_push_tool_call_moved_${operationId}`,
					latestEventSeq,
					affectedTargets: [operationRuntimeRef(context, operationId)],
					readModelHints: [hints.page, hints.detail, sessionProcessesReadModelHint(context)],
				}));
			} catch {
				// Live notifications are best-effort.
			}
		});
	} catch {
		// Live notifications are best-effort.
	}
}

export async function postToolCallMoveToBackgroundRoute(
	context: AppServerContext,
	params: ShellProcessStopRouteParams,
	body: unknown,
): Promise<ShellProcessStopRouteResponse> {
	const notFound = (): ShellProcessStopRouteResponse => ({
		http_status: 404,
		body: { status: "not_found", session_id: params.sessionId, operation_id: params.operationId },
	});
	if (params.sessionId !== context.sessionId) return notFound();
	if (!context.db.sqlite.prepare("SELECT 1 FROM tool_invocations WHERE tool_invocation_id=?").get(params.operationId)) return notFound();
	const parsed = parseShellProcessStopRouteBody(context, params, body);
	if (parsed.status === "invalid_request") return { http_status: 400, body: parsed };
	return { http_status: 200, body: moveToolCallToBackground(context, { operationId: params.operationId, clientCommandId: parsed.clientCommandId }) };
}
