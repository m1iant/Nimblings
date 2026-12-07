import type { JsonValue } from "../../core";
import type { SqliteDatabase } from "../sqlite/driverTypes";

/** A graph.create or graph.update call as recorded: its arguments and whether its own result marks it as a rejected candidate. */
export interface GraphCandidateCall {
	toolInvocationId: string;
	toolId: string;
	args: Record<string, JsonValue>;
	/** The call's error carries a repair note naming this call, written only when its candidate was rejected. */
	rejected: boolean;
}

export function readGraphCandidateCallSync(sqlite: SqliteDatabase, toolInvocationId: string): GraphCandidateCall | undefined {
	const row = sqlite.prepare(`
		SELECT tool.tool_invocation_id, tool.tool_id, tool.error_json,
		       json_extract(source.json_body, '$.arguments_json') AS arguments_json
		FROM tool_invocations tool
		JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
		WHERE tool.tool_invocation_id=?
	`).get(toolInvocationId) as { tool_invocation_id: string; tool_id: string; error_json: string | null; arguments_json: string | null } | null | undefined;
	if (!row) return undefined;
	const error = row.error_json ? JSON.parse(row.error_json) as { detail_json?: { repair?: { rejected_invocation_id?: unknown } } } : undefined;
	const args = row.arguments_json ? JSON.parse(row.arguments_json) as unknown : undefined;
	return {
		toolInvocationId: row.tool_invocation_id,
		toolId: row.tool_id,
		args: args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, JsonValue> : {},
		rejected: error?.detail_json?.repair?.rejected_invocation_id === row.tool_invocation_id,
	};
}

/** A source-protocol graph.update whose base is an earlier create or update call fixes that call's candidate. */
function sourceCandidateBaseSync(sqlite: SqliteDatabase, args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const base = (args as Record<string, unknown>).base;
	if (typeof base !== "string") return undefined;
	const call = readGraphCandidateCallSync(sqlite, base);
	return call && (call.toolId === "tool:graph.create" || call.toolId === "tool:graph.update") ? base : undefined;
}

/** Whether a graph.update is based on an earlier rejected candidate. */
export function isGraphCandidateFixSync(sqlite: SqliteDatabase, toolId: string, args: unknown): boolean {
	return toolId === "tool:graph.update" && sourceCandidateBaseSync(sqlite, args) !== undefined;
}

/** The Graph of the graph_preview_id a source-protocol base names. */
export function graphIdOfSourceBaseSync(sqlite: SqliteDatabase, base: unknown): string | undefined {
	if (typeof base !== "string") return undefined;
	const snapshot = sqlite.prepare("SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id=?").get(`snapshot_${base}`) as { graph_id: string } | null | undefined;
	return snapshot?.graph_id;
}

/** The create or update a Graph authoring call stands for: a repair counts as the call that submitted its candidate. */
export function graphAuthoringOriginSync(sqlite: SqliteDatabase, toolId: string, args: unknown): GraphCandidateCall | undefined {
	// A source-protocol fix follows its bases back to the call that first submitted the candidate.
	let sourceBase = toolId === "tool:graph.update" ? sourceCandidateBaseSync(sqlite, args) : undefined;
	for (let depth = 0; sourceBase !== undefined && depth < 64; depth += 1) {
		const call = readGraphCandidateCallSync(sqlite, sourceBase)!;
		const next = call.toolId === "tool:graph.update" ? sourceCandidateBaseSync(sqlite, call.args) : undefined;
		if (next === undefined) return call;
		sourceBase = next;
	}
	if (sourceBase !== undefined) return undefined;
	return { toolInvocationId: "", toolId, args: (args && typeof args === "object" && !Array.isArray(args) ? args : {}) as Record<string, JsonValue>, rejected: false };
}
