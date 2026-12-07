import type { SessionReopenReportsDTO } from "../../server";
import { createClientCommandId } from "../data/commandClient";

// The hand-back routes have no type export from AppServer's public outlet yet.
// Keep this browser wire view here; no storage implementation enters the client.
type Section = SessionReopenReportsDTO["reports"][number]["sections"][number];
export type HandBackItem = Section["items"][number];
export type HandBackSelection = {
	report_ids?: number[]; excluded_conversation_ids?: string[];
	excluded_items?: { report_id: number; kind: HandBackItem["kind"]; object_id: string; boundary_ref: HandBackItem["boundary_ref"] }[];
};
export type HandBackPlan = {
	snapshot_event_seq: number; execution_epoch_id: string | null;
	sections: (Section & { report_id: number; reopened_at: string; excluded_item_keys: string[] })[];
	steps: { step_key: string; stage: "handoff" | "resume" | "continue" | "release"; report_id: number; conversation_id: string;
		object_id: string; boundary_ref: HandBackItem["boundary_ref"]; ids: HandBackItem["object_ids"] }[];
	turns: { captain: number; teammate: number; nimbling: number; total: number };
	flow_run_ids: string[]; reopen_held_queues: string[]; notice_conversation_ids: string[];
	estimated_parallel_turns: number; blockers: string[];
};
export type HandBackAction = {
	action_id: string; execution_epoch_id: string; requested_at: string; scope: HandBackPlan;
	phase: "recorded" | "completed" | "completed_with_failures" | "host_reopened";
	steps: { step_key: string; result: "done" | "already_resolved" | "failed" | "not_attempted_host_reopened";
		detail: Record<string, unknown>; recorded_at: string; retryable: boolean }[];
};
export class ReopenHandBackError extends Error {
	constructor(message: string, readonly code: string, readonly uncertain = false) { super(message); }
}
const base = (sessionId: string) => `/sessions/${encodeURIComponent(sessionId)}/reopen-reports`;
async function responseBody(response: Response): Promise<Record<string, unknown>> {
	try { return await response.json() as Record<string, unknown>; }
	catch { throw new ReopenHandBackError("The server response could not be read. Check the result before starting another hand-back.", "unreadable_response", true); }
}
function refusal(body: Record<string, unknown>): ReopenHandBackError {
	return new ReopenHandBackError(typeof body.message === "string" ? body.message : body.status === "command_conflict"
		? "This command identifier belongs to a different hand-back. Close this preview and refresh the report."
		: body.status === "not_found" ? "This Session or hand-back is no longer available." : "The server did not accept the hand-back.",
		typeof body.code === "string" ? body.code : String(body.status ?? "unexpected_response"));
}
export async function previewHandBack(sessionId: string, selection: HandBackSelection = {}, signal?: AbortSignal): Promise<HandBackPlan & { status: "ok" }> {
	const query = new URLSearchParams();
	for (const [name, value] of Object.entries(selection)) if (value !== undefined) query.set(name, JSON.stringify(value));
	const response = await fetch(`${base(sessionId)}/hand-back-preview${query.size ? `?${query}` : ""}`, { signal });
	const body = await responseBody(response);
	if (!response.ok || body.status !== "ok") throw refusal(body);
	return body as unknown as HandBackPlan & { status: "ok" };
}
export type HandBackCommand = { client_command_id: string; payload: HandBackSelection & { requested_by: { actor_id: "actor_captain" }; note?: string } };
export function handBackCommand(selection: HandBackSelection, note: string): HandBackCommand {
	return { client_command_id: createClientCommandId(), payload: { ...selection, requested_by: { actor_id: "actor_captain" }, ...(note ? { note } : {}) } };
}
export async function postHandBack(sessionId: string, command: HandBackCommand, actionId?: string): Promise<HandBackAction> {
	let response: Response;
	try { response = await fetch(`${base(sessionId)}/hand-back${actionId ? `/${encodeURIComponent(actionId)}/retry` : ""}`, {
		method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command),
	}); } catch { throw new ReopenHandBackError("Connection lost. Check the result with the same command before starting another hand-back.", "network_error", true); }
	const body = await responseBody(response);
	if (!response.ok || (body.status !== "applied" && body.status !== "already_applied")) throw refusal(body);
	const action = body.action as HandBackAction | undefined;
	if (!action || typeof action.action_id !== "string" || !Array.isArray(action.steps) || !Array.isArray(action.scope?.steps))
		throw new ReopenHandBackError("The server response did not contain the hand-back result. Check again with the same command.", "unreadable_result", true);
	return action;
}
export function handBackItemKey(item: Pick<HandBackItem, "kind" | "object_id" | "boundary_ref">): string {
	return JSON.stringify([item.kind, item.object_id, item.boundary_ref.epoch_id, item.boundary_ref.event_seq]);
}
