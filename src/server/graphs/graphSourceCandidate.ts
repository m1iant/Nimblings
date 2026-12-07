import { createHash } from "node:crypto";
import type { JsonValue } from "../../core";
import type {
	AuthoredGraphRevision,
	GraphTemplateSnapshot,
} from "../../graph";
import {
	applyGraphSourceReplacements,
	exportGraphSource,
	GraphSourceCreateArgsSchema,
	GraphSourceUpdateArgsSchema,
	isGraphSourceArgs,
} from "../../graph";
import {
	graphPreviewIdForSnapshot,
} from "../../graph";
import { readGraphCandidateCallSync, type SessionDbHandle, type StorageReader } from "../../storage";
import { getGraphPreviewStore } from "../readModel/sharedReadHelpers";
import type { AppServerContext, GraphPreviewRecord } from "../bootstrap/contextTypes";

/** How deep a chain of fixes to rejected candidates may go before the whole source must be resent. */
export const SOURCE_CANDIDATE_DEPTH = 16;

/** What a source call's text applies to: a new Graph, or the latest Preview of an existing one. */
type SourceTarget =
	| { action: "create" }
	| { action: "update"; graph_id: string; base_preview_id: string; base_preview_hash: string };

/** The text a call submitted (or a Preview holds), what saving it would do, and the force a candidate was given. */
export type ResolvedSource = { text: string; target: SourceTarget; retainedNodeIds: ReadonlySet<string>; snapshots?: Record<string, GraphTemplateSnapshot>; force?: boolean };

export class GraphSourceReferenceError extends Error {}

export function sourceSha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * The source a base names: the latest Preview of a Graph (its saved text, or the revision written in the source format
 * when it was saved without one), or a rejected candidate rebuilt from the calls that made it.
 */
export async function resolveBase(context: AppServerContext, base: string, depth: number): Promise<ResolvedSource> {
	const store = getGraphPreviewStore(context);
	const preview = await store.read(base);
	if (preview) {
		const latest = await store.readLatestByGraph(preview.graph_id);
		if (latest && latest.graph_preview_id !== preview.graph_preview_id)
			throw new GraphSourceReferenceError(`${base} is not the latest Preview of Graph ${preview.graph_id}; the latest is ${latest.graph_preview_id}. Apply the change to that one.`);
		return previewSource(preview);
	}
	// A graph_id is not a base: a candidate made against "the latest" would silently move to a newer revision.
	const latestOfGraph = await store.readLatestByGraph(base);
	if (latestOfGraph) throw new GraphSourceReferenceError(`${base} is a graph_id; base is an exact graph_preview_id. The latest Preview of this Graph is ${latestOfGraph.graph_preview_id}.`);
	const call = readGraphCandidateCallSync(context.db.sqlite, base);
	if (!call || (call.toolId !== "tool:graph.create" && call.toolId !== "tool:graph.update"))
		throw new GraphSourceReferenceError(`${base} names no Preview or rejected candidate of this Session. Use the graph_preview_id a save returned, or the rejected_invocation_id of a failed result.`);
	if (!isGraphSourceArgs(call.toolId, call.args))
		throw new GraphSourceReferenceError(`${base} has no valid source call to continue; submit the whole source.`);
	if (!call.rejected)
		throw new GraphSourceReferenceError(`${base} was not rejected for its Graph content, so it holds no candidate to fix. Use the latest graph_preview_id of the Graph, or the rejected_invocation_id of a failed result.`);
	const saved = savedCandidate(context.db, base);
	if (saved) throw new GraphSourceReferenceError(`The candidate ${base} was already fixed and saved as Graph ${saved.graphId} (graph_preview_id ${saved.previewId}). Change that Graph with graph.update {base: "${saved.previewId}"}.`);
	if (depth >= SOURCE_CANDIDATE_DEPTH) throw new GraphSourceReferenceError(`This candidate has been fixed ${depth} times in a row; submit the whole corrected source.`);
	const rebuilt = await rebuildCandidate(context, call.toolId, call.args, depth);
	const recorded = candidateHash(context.db, base);
	if (recorded && recorded !== sourceSha256(rebuilt.text))
		throw new GraphSourceReferenceError(`The candidate ${base} cannot be rebuilt exactly (its base changed since); submit the whole corrected source.`);
	return { ...rebuilt, snapshots: { ...rebuilt.snapshots, ...candidateSnapshots(context.db, base) } };
}

async function rebuildCandidate(context: AppServerContext, toolId: string, args: Record<string, JsonValue>, depth: number): Promise<ResolvedSource> {
	if (toolId === "tool:graph.create") {
		const parsed = GraphSourceCreateArgsSchema.safeParse(args);
		if (!parsed.success) throw new GraphSourceReferenceError("The candidate's create call holds no readable source; submit the whole source.");
		return { text: parsed.data.source, target: { action: "create" }, retainedNodeIds: new Set(), ...(parsed.data.force !== undefined ? { force: parsed.data.force } : {}) };
	}
	const parsed = GraphSourceUpdateArgsSchema.safeParse(args);
	if (!parsed.success) throw new GraphSourceReferenceError("The candidate's update call holds no readable change; submit the whole source.");
	const base = await resolveBase(context, parsed.data.base, depth + 1);
	const force = parsed.data.force ?? base.force;
	const withForce = force !== undefined ? { force } : {};
	if (parsed.data.source !== undefined) return { ...base, ...withForce, text: parsed.data.source };
	const edited = applyGraphSourceReplacements(base.text, parsed.data.replacements ?? []);
	if (!edited.ok) throw new GraphSourceReferenceError("The candidate cannot be rebuilt from its base; submit the whole corrected source.");
	return { ...base, ...withForce, text: edited.text };
}

function previewSource(preview: GraphPreviewRecord): ResolvedSource {
	const target: SourceTarget = { action: "update", graph_id: preview.graph_id, base_preview_id: preview.graph_preview_id, base_preview_hash: preview.preview_hash };
	const retainedNodeIds = new Set(preview.draft_graph.nodes.map((node) => node.graph_node_id));
	if (preview.source_text !== undefined) return { text: preview.source_text, target, retainedNodeIds, snapshots: preview.template_snapshots };
	const exported = exportGraphSource({ name: preview.name, execution_profile: preview.execution_profile, draft_graph: preview.draft_graph } as AuthoredGraphRevision);
	if (!exported.ok) throw new GraphSourceReferenceError(`Preview ${preview.graph_preview_id} cannot be written in the source format (${exported.reason}); change it with a whole new source.`);
	return { text: exported.text, target, retainedNodeIds };
}

/** The candidate's source hash as its rejection recorded it, to check that rebuilding gives the same text. */
export function candidateHash(db: StorageReader, invocationId: string): string | undefined {
	const row = db.sqlite.prepare("SELECT json_extract(error_json, '$.detail_json.repair.source_sha256') AS hash FROM tool_invocations WHERE tool_invocation_id=?")
		.get(invocationId) as { hash: string | null } | null | undefined;
	return row?.hash ?? undefined;
}

/** Snapshots on rejected calls freeze the resolution while Captain fixes that candidate. */
function candidateSnapshots(db: StorageReader, invocationId: string): Record<string, GraphTemplateSnapshot> {
	const row = db.sqlite.prepare("SELECT json_extract(error_json, '$.detail_json.template_snapshots') AS templates FROM tool_invocations WHERE tool_invocation_id=?")
		.get(invocationId) as { templates: string | null } | undefined;
	return row?.templates ? JSON.parse(row.templates) as Record<string, GraphTemplateSnapshot> : {};
}

/**
 * A later source call that saved this candidate (directly or through more fixes), so it is not saved twice. A save is
 * found by the call's success result or, when the host stopped after the Snapshot was written but before the result
 * was, by the Snapshot that names the call as its requester.
 */
function savedCandidate(db: StorageReader, candidateId: string): { graphId: string; previewId: string } | undefined {
	const snapshots = new Map((db.sqlite.prepare(`
		SELECT graph_id, graph_snapshot_id, json_extract(graph_json, '$.authoring.requester.tool_invocation_id') AS requester
		FROM graph_snapshots WHERE json_extract(graph_json, '$.authoring.requester.tool_invocation_id') IS NOT NULL
	`).all() as { graph_id: string; graph_snapshot_id: string; requester: string }[]).map((row) => [row.requester, row]));
	const rows = db.sqlite.prepare(`
		SELECT tool.tool_invocation_id AS id,
		       json_extract(source.json_body, '$.arguments_json.base') AS base,
		       json_extract(result.json_body, '$.payload.structured.graph_id') AS graph_id,
		       json_extract(result.json_body, '$.payload.structured.graph_preview_id') AS preview_id,
		       tool.error_json IS NULL AS ok
		FROM tool_invocations tool
		JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
		LEFT JOIN conversation_items result ON result.item_id=tool.result_item_id
		WHERE tool.tool_id='tool:graph.update' AND json_extract(source.json_body, '$.arguments_json.base') IS NOT NULL
	`).all() as { id: string; base: string; graph_id: string | null; preview_id: string | null; ok: number }[];
	const children = new Map<string, typeof rows>();
	for (const row of rows) children.set(row.base, [...(children.get(row.base) ?? []), row]);
	const queue = [candidateId];
	for (let index = 0; index < queue.length && index < 256; index += 1) {
		for (const child of children.get(queue[index]!) ?? []) {
			if (child.ok && child.graph_id && child.preview_id) return { graphId: child.graph_id, previewId: child.preview_id };
			const snapshot = snapshots.get(child.id);
			if (snapshot) return { graphId: snapshot.graph_id, previewId: graphPreviewIdForSnapshot(snapshot.graph_snapshot_id) };
			queue.push(child.id);
		}
	}
	return undefined;
}
