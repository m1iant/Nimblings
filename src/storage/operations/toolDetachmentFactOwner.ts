import { readToolMoveCallerFacts, type ToolMoveCallerFacts } from "../sessions/runtimeCallerFacts";
import { toolMoveAllowed } from "../sessions/runtimeAdmissionRules";
export { MOVABLE_TOOL_IDS } from "../sessions/runtimeAdmissionRules";
import type { SessionDbHandle, StorageTransaction } from "../types";

/**
 * The fact that the user moved a running foreground call of Captain to the background.
 * One row per call in `tool_invocation_detachments`, written once and never changed. The table's insert trigger checks the same
 * conditions as `classifyCall` below (it is the last word); this file decides which answer the click gets.
 */

type Source = { sqlite: SessionDbHandle["sqlite"] };

type ToolMoveState = { can_move: boolean; moved_at?: string; /** Who moved it: the user's button or the handback time the caller asked for. */ moved_by?: "user" | "handback" };

type RecordToolDetachmentResult =
	| { kind: "recorded" }
	| { kind: "already_detached" }
	/** The call is not running (it ended, or has not started), or there is no such call. */
	| { kind: "not_running" }
	/** The call runs, but is not Captain's foreground shell.exec or graph.run call. */
	| { kind: "not_movable" };

const isRunning = (row: ToolMoveCallerFacts) => row.operation_status === "starting" || row.operation_status === "running";
export type ToolCallMoveClass = "moved" | "movable" | "not_running" | "not_movable";

/** Where a call stands with respect to the click, without writing anything; undefined for a call that does not exist. */
export function classifyToolCallMoveSync(source: Source, toolInvocationId: string): ToolCallMoveClass | undefined {
	const row = readToolMoveCallerFacts(source, toolInvocationId);
	if (!row) return undefined;
	if (row.moved_at !== null) return "moved";
	if (!isRunning(row)) return "not_running";
	return toolMoveAllowed(row, "user") ? "movable" : "not_movable";
}

/** What the page may offer on this call's row now; undefined for a call that does not exist. */
export function readToolMoveStateSync(source: Source, toolInvocationId: string): ToolMoveState | undefined {
	const row = readToolMoveCallerFacts(source, toolInvocationId);
	if (!row) return undefined;
	// A moved call that did not end in success (its result could not be stored and the process was stopped, or recovery crashed it) is
	// not shown as moved: the row says what really happened.
	const failed = row.operation_status === "crashed" || (row.operation_status === "finished" && row.outcome !== "success");
	if (row.moved_at !== null) return failed ? { can_move: false } : { can_move: false, moved_at: row.moved_at, ...(row.moved_by === "handback" ? { moved_by: "handback" as const } : {}) };
	return { can_move: isRunning(row) && toolMoveAllowed(row, "user") };
}

/**
 * Writes the fact in the caller's transaction, with no await between the decision and the write: two clicks never both record. An ended
 * or unknown call and a call of another kind write nothing.
 */
export function recordToolDetachmentInTx(tx: StorageTransaction, input: { tool_invocation_id: string; at: string; /** Default `user` (the button). */ by?: "user" | "handback" }): RecordToolDetachmentResult {
	const by = input.by ?? "user";
	const row = readToolMoveCallerFacts(tx, input.tool_invocation_id);
	if (!row) return { kind: "not_running" };
	if (row.moved_at !== null) return { kind: "already_detached" };
	if (!isRunning(row)) return { kind: "not_running" };
	if (!toolMoveAllowed(row, by)) return { kind: "not_movable" };
	tx.sqlite.prepare("INSERT INTO tool_invocation_detachments (tool_invocation_id, detached_by, detached_at) VALUES (?, ?, ?)")
		.run(input.tool_invocation_id, by, input.at);
	return { kind: "recorded" };
}

type OpenDetachedShellCall = { tool_invocation_id: string; turn_id: string; detached_by: "user" | "handback"; /** Whose Turn it is: the one that goes on from the stored result is that agent's own runtime. */ actor_kind: "captain" | "teammate" };

/**
 * Shell calls the user moved (Captain's) or the host handed back (Captain's or a named Teammate's) whose result was never stored (the host
 * stopped between the moment and the result), with the caller's Turn still open: Captain's, or a named Teammate's outside any graph
 * node (its direct chat or a task delegated to it), the same Turns the handback is admitted for. A restart settles each once (`settleDetachedShellCalls`); a call with a result is no longer open.
 */
export function readOpenDetachedShellCalls(source: Source): OpenDetachedShellCall[] {
	return source.sqlite.prepare(`
		SELECT tool.tool_invocation_id, caller.turn_id, moved.detached_by, caller_actor.actor_kind
		FROM tool_invocation_detachments moved
		JOIN tool_invocations tool ON tool.tool_invocation_id=moved.tool_invocation_id
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns caller ON caller.turn_id=call.turn_id
		JOIN actors caller_actor ON caller_actor.actor_id=caller.actor_id
		  -- The same Turns isMovableKind admits: Captain's, or a named Teammate's outside any graph node, a delegated task included.
		  AND caller.node_run_id IS NULL
		  AND (caller_actor.actor_kind='captain' OR (caller_actor.actor_kind='teammate' AND caller_actor.teammate_id IS NOT NULL))
		WHERE tool.tool_id='tool:shell.exec'
		  AND operation.operation_status IN ('starting','running')
		  AND caller.status NOT IN ('completed','failed','cancelled','interrupted')
		ORDER BY operation.created_at, tool.tool_invocation_id
	`).all() as OpenDetachedShellCall[];
}
