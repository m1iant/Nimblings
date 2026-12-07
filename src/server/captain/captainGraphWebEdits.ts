import { createTwoFilesPatch } from "diff";
import type { GraphNode } from "../../graph";
import { graphPreviewIdForSnapshot } from "../../graph";
import { toldGraphSnapshotIds } from "../../execution";
import { turnKeepsHistorySql } from "../../storage";
import { GRAPH_WEB_EDIT_NOTICE } from "../../prompts";
import { getGraphPreviewStore } from "../readModel/sharedReadHelpers";
import type { AppServerContext, GraphPreviewRecord } from "../bootstrap/contextTypes";

/** A task diff longer than this is not sent; Captain reads the revision instead. */
const MAX_TASK_DIFF_CHARS = 3000;
/** At most this many changed nodes are named for a restored revision. */
const MAX_RESTORE_NODES = 10;

/**
 * Graph revisions a person saved on the Graph page (an AINode's task or Teammate, or a restore) that Captain has not
 * been told about, oldest first, each as a notice for the next Captain Turn's context update. Captain is told once, in the
 * Turn that first reaches the model after the save; the change message records which Snapshots it told.
 */
export async function untoldGraphWebEdits(
	context: AppServerContext,
	input: { conversationId: string; turnId: string },
): Promise<{ snapshotIds: string[]; texts: string[] } | undefined> {
	// Only saves since Captain's last Turn that reached the model began: that Turn told it about earlier ones, and a
	// Session from before these notices does not get its whole history of restores at once.
	const since = context.db.sqlite.prepare(`
		SELECT t.started_at FROM turns t
		WHERE t.conversation_id=? AND t.turn_id<>? AND t.started_at IS NOT NULL
		  AND t.status IN ('completed','failed','cancelled','interrupted') AND ${turnKeepsHistorySql("t")}
		ORDER BY t.turn_ordinal DESC LIMIT 1
	`).get(input.conversationId, input.turnId) as { started_at: string } | null | undefined;
	const rows = context.db.sqlite.prepare(`
		SELECT graph_snapshot_id FROM graph_snapshots
		WHERE json_extract(graph_json, '$.authoring.requester.kind')='web_command' AND created_at>=?
		ORDER BY created_at, graph_id, revision_no
	`).all(since?.started_at ?? "") as Array<{ graph_snapshot_id: string }>;
	if (rows.length === 0) return undefined;
	const told = toldGraphSnapshotIds(context.db, input.conversationId, input.turnId);
	const store = getGraphPreviewStore(context);
	const snapshotIds: string[] = [];
	const texts: string[] = [];
	for (const row of rows) {
		if (told.has(row.graph_snapshot_id)) continue;
		const preview = await store.read(graphPreviewIdForSnapshot(row.graph_snapshot_id));
		if (!preview) continue;
		const parent = preview.parent_preview_id ? await store.read(preview.parent_preview_id) : null;
		const restored = preview.restored_from_preview_id ? await store.read(preview.restored_from_preview_id) : null;
		const latest = await store.readLatestByGraph(preview.graph_id);
		snapshotIds.push(row.graph_snapshot_id);
		texts.push(GRAPH_WEB_EDIT_NOTICE({
			graphName: preview.name,
			graphId: preview.graph_id,
			previewId: preview.graph_preview_id,
			...(parent ? { fromRevision: parent.revision_ordinal } : {}),
			toRevision: preview.revision_ordinal,
			...(restored ? { restoredRevision: restored.revision_ordinal } : {}),
			...(latest && latest.revision_ordinal !== preview.revision_ordinal ? { latestRevision: latest.revision_ordinal } : {}),
			changes: parent ? nodeChanges(parent, preview, { namesOnly: Boolean(restored) }) : [],
		}));
	}
	return snapshotIds.length ? { snapshotIds, texts } : undefined;
}

/** What changed node by node between two revisions: an AINode's task (as a diff) and Teammate, or that a node changed. */
function nodeChanges(before: GraphPreviewRecord, after: GraphPreviewRecord, options: { namesOnly: boolean }): string[] {
	const old = new Map(before.draft_graph.nodes.map((node) => [node.graph_node_id, node]));
	const now = new Map(after.draft_graph.nodes.map((node) => [node.graph_node_id, node]));
	const lines: string[] = [];
	for (const [id, node] of now) {
		const earlier = old.get(id);
		if (!earlier) { lines.push(`${name(node)} was added.`); continue; }
		if (JSON.stringify(earlier) === JSON.stringify(node)) continue;
		if (options.namesOnly) { lines.push(`${name(node)} differs from the previous revision.`); continue; }
		const parts: string[] = [];
		if (node.kind === "AINode" && earlier.kind === "AINode") {
			const from = earlier.teammate_ref?.teammateId;
			const to = node.teammate_ref?.teammateId;
			if (from !== to) parts.push(!to ? `no longer uses Teammate ${from}` : !from ? `now uses Teammate ${to}` : `Teammate changed from ${from} to ${to}`);
			if (earlier.config.initial_prompt !== node.config.initial_prompt) parts.push(taskChange(earlier.config.initial_prompt, node.config.initial_prompt, after.graph_preview_id));
			const rest = (each: typeof node) => JSON.stringify({ ...each, teammate_ref: undefined, config: { ...each.config, initial_prompt: undefined } });
			if (rest(earlier) !== rest(node)) parts.push("other fields changed too");
		} else parts.push("changed");
		lines.push(`${name(node)}: ${parts.join("; ")}`);
	}
	for (const [id, node] of old) if (!now.has(id)) lines.push(`${name(node)} was removed.`);
	if (options.namesOnly && lines.length > MAX_RESTORE_NODES) return [...lines.slice(0, MAX_RESTORE_NODES), `and ${lines.length - MAX_RESTORE_NODES} more nodes.`];
	return lines;
}

function taskChange(before: string, after: string, previewId: string): string {
	const patch = createTwoFilesPatch("before", "after", before, after, undefined, undefined, { context: 2 })
		.split("\n").filter((line) => !/^={3,}$/.test(line) && !line.startsWith("\\ No newline")).slice(2).join("\n").trimEnd();
	if (patch.length > MAX_TASK_DIFF_CHARS) return `task rewritten (now ${after.length} characters; read graph_preview_id ${previewId} for the full text)`;
	return `task changed (unified diff):\n${patch}`;
}

function name(node: GraphNode): string {
	return `${node.kind} ${node.graph_node_id}${node.label ? ` "${node.label}"` : ""}`;
}
