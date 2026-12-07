import {
	getArtifactTextSync,
	readGraphSnapshotSync,
	type SessionDbHandle,
	type StorageTransaction,
	stableJson,
	turnKeepsHistorySql,
	type StorageReader,
} from "../storage";
import { readConversationTurnAtEventSync } from "../storage";
import { nodeInterruptedTaskFrameSql } from "../storage";

/** Leave room for the node task, current tools and output in the shared request budget. */
const MAX_SELECTED_CAPTAIN_CONTEXT_BYTES = 64_000;
const MAX_SELECTED_CAPTAIN_ITEM_BYTES = 20_000;

type SelectedCaptainContextItem = {
	event_seq: number;
	turn_id: string;
	role: "user" | "assistant" | "tool";
	text: string;
	tool_id?: string;
};

type SelectedAINodeContext = {
	schema_version: 1;
	items: SelectedCaptainContextItem[];
};

/** Resolve the most recent Captain authoring coordinate in this immutable revision's ancestry. */
export function forkCaptainCoordinateForGraphSnapshot(
	tx: StorageReader,
	graphSnapshotId: string,
): { parent_conversation_id: string; through_turn_id: string; through_event_seq: number } | undefined {
	let snapshotId: string | undefined = graphSnapshotId;
	const seen = new Set<string>();
	while (snapshotId && !seen.has(snapshotId)) {
		seen.add(snapshotId);
		const snapshot = readGraphSnapshotSync(tx, snapshotId);
		if (!snapshot) return undefined;
		const authoring = snapshot.document.authoring;
		if (authoring?.requester.kind === "captain_tool") {
			const captainTurn = tx.sqlite.prepare(`SELECT 1 FROM turns turn_row
				JOIN actors actor ON actor.actor_id=turn_row.actor_id AND actor.actor_kind='captain'
				WHERE turn_row.turn_id=? AND turn_row.conversation_id=?`).get(
				authoring.requester.captain_turn_id, authoring.requester.captain_conversation_id,
			);
			const cutoff = tx.sqlite.prepare(`SELECT event_seq FROM events
				WHERE subject_kind='graph_snapshot' AND subject_id=? AND event_type='graph.snapshot_created'
				ORDER BY event_seq LIMIT 1`).get(snapshotId) as { event_seq: number } | undefined;
			if (!captainTurn || !cutoff) return undefined;
			return {
				parent_conversation_id: authoring.requester.captain_conversation_id,
				through_turn_id: authoring.requester.captain_turn_id,
				through_event_seq: cutoff.event_seq,
			};
		}
		snapshotId = authoring?.parent_snapshot_id;
	}
	return undefined;
}

/** Current Captain facts are selected at every AINode start; no copied prompt is persisted. */
export function readForkCaptainContextForGraphSnapshot(db: SessionDbHandle, graphSnapshotId: string): string {
	return db.transaction(tx => {
		const coordinate = forkCaptainCoordinateForGraphSnapshot(tx, graphSnapshotId);
		if (!coordinate) throw new Error(`fork_captain_origin_missing: ${graphSnapshotId}`);
		const selection: SelectedAINodeContext = { schema_version: 1, items: selectCaptainContextItems(tx, coordinate) };
		assertNoGraphAuthorityInSelectedContext(normalizedSelectedContext(selection.items));
		return boundedSelectedContextAsText(selection);
	});
}

function boundedSelectedContextAsText(selection: SelectedAINodeContext): string {
	const items = selection.items;
	const firstUserIndex = items.findIndex(item => item.role === "user");
	const newestFirst = items.map((_, index) => index).reverse();
	const candidates = firstUserIndex < 0 ? newestFirst : [firstUserIndex, ...newestFirst.filter(index => index !== firstUserIndex)];
	const chosen = new Map<number, string>();
	let remaining = MAX_SELECTED_CAPTAIN_CONTEXT_BYTES - 256;
	for (const index of candidates) {
		const item = items[index];
		if (!item) continue;
		const rendered = `${item.role.toUpperCase()}: ${boundedCaptainItemText(item.text)}`;
		const cost = Buffer.byteLength(rendered, "utf8") + 2;
		if (cost > remaining) continue;
		chosen.set(index, rendered);
		remaining -= cost;
	}
	const selected = [...chosen].sort(([left], [right]) => left - right).map(([, text]) => text);
	const omitted = items.length - chosen.size;
	if (omitted > 0) selected.push(`[${omitted} earlier Captain history item${omitted === 1 ? "" : "s"} omitted from this request. Read an exact missing source only if this node requires it.]`);
	return selected.join("\n\n");
}

function boundedCaptainItemText(text: string): string {
	if (Buffer.byteLength(text, "utf8") <= MAX_SELECTED_CAPTAIN_ITEM_BYTES) return text;
	const chars = Array.from(text);
	let flank = Math.min(4_000, Math.floor(chars.length / 2));
	let excerpt = "";
	while (flank > 0) {
		const omitted = chars.length - flank * 2;
		excerpt = `${chars.slice(0, flank).join("")}\n[${omitted} characters omitted from this Captain item]\n${chars.slice(-flank).join("")}`;
		if (Buffer.byteLength(excerpt, "utf8") <= MAX_SELECTED_CAPTAIN_ITEM_BYTES) break;
		flank = Math.floor(flank / 2);
	}
	return excerpt;
}

export function assertNoGraphAuthorityInSelectedContext(text: string): void {
	const forbidden = [
		/"tool_id"\s*:\s*"tool:graph\./u,
		/"draft_graph"\s*:/u,
		/"execution_profile"\s*:/u,
		/"graph_preview_id"\s*:/u,
		/"graph_version_id"\s*:/u,
		/nimblings\.graphId/u,
		/nimblings\.graphPreviewId/u,
	];
	if (forbidden.some((pattern) => pattern.test(text))) {
		throw new Error(
			"Selected AINode context contains Graph authoring authority.",
		);
	}
}

function selectCaptainContextItems(
	tx: StorageReader,
	input: {
		parent_conversation_id: string;
		through_turn_id: string;
		through_event_seq: number;
	},
): SelectedCaptainContextItem[] {
	const cutoffTurn = readConversationTurnAtEventSync(
		tx,
		input.through_turn_id,
		input.through_event_seq,
	);
	const latestTurnEvent = tx.sqlite.prepare(`SELECT MAX(event_seq) AS event_seq FROM events
		WHERE subject_kind='turn' AND subject_id=?`).get(input.through_turn_id) as { event_seq: number | null };
	const graphAuthoringCutoff = tx.sqlite.prepare(`SELECT 1 FROM events event
		JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=event.subject_id
		WHERE event.event_seq=? AND event.event_type='graph.snapshot_created'
		  AND event.subject_kind='graph_snapshot'
		  AND json_extract(snapshot.graph_json, '$.authoring.requester.kind')='captain_tool'
		  AND json_extract(snapshot.graph_json, '$.authoring.requester.captain_turn_id')=?
		  AND json_extract(snapshot.graph_json, '$.authoring.requester.captain_conversation_id')=?`).get(
		input.through_event_seq, input.through_turn_id, input.parent_conversation_id,
	);
	if (
		!cutoffTurn ||
		cutoffTurn.conversation_id !== input.parent_conversation_id ||
		(latestTurnEvent.event_seq === null || latestTurnEvent.event_seq > input.through_event_seq) && !graphAuthoringCutoff
	) {
		throw new Error(
			"Captain fork cutoff does not identify a durable Turn boundary.",
		);
	}

	const rows = tx.sqlite
		.prepare(`
			SELECT item.item_id, item.item_kind, item.text_body, item.json_body,
			       published.event_seq,
			       COALESCE(
			         item.producer_turn_id,
			         (
			           SELECT input_turn.turn_id
			           FROM turns input_turn
			           JOIN events ready
			             ON ready.subject_kind='turn'
			            AND ready.subject_id=input_turn.turn_id
			            AND ready.event_type='turn.ready'
			            AND ready.event_seq<=@through_event_seq
			           WHERE input_turn.input_item_id=item.item_id
			           ORDER BY input_turn.turn_ordinal, input_turn.turn_id
			           LIMIT 1
			         )
			       ) AS turn_id,
			       COALESCE(
			         (
			           SELECT source_tool.tool_id
			           FROM tool_invocations source_tool
			           WHERE source_tool.source_tool_call_item_id=item.item_id
			           LIMIT 1
			         ),
			         (
			           SELECT result_tool.tool_id
			           FROM tool_invocations result_tool
			           WHERE result_tool.result_item_id=item.item_id
			           LIMIT 1
			         )
			       ) AS tool_id,
			       (
			         SELECT link.artifact_id
			         FROM events linked
			         JOIN artifact_links link
			           ON link.artifact_link_id=CAST(
			             json_extract(linked.payload_json, '$.artifact_link_id') AS INTEGER
			           )
			         WHERE linked.subject_kind='conversation_item'
			           AND linked.subject_id=item.item_id
			           AND linked.event_type='conversation_item.artifact_linked'
			           AND linked.event_seq<=@through_event_seq
			           AND link.conversation_item_id=item.item_id
			         ORDER BY link.ordinal, link.artifact_id
			         LIMIT 1
			       ) AS artifact_id
			FROM conversation_items item
			LEFT JOIN turns node_interrupt_current ON node_interrupt_current.turn_id=@through_turn_id
			JOIN events published
			  ON published.subject_kind='conversation_item'
			 AND published.subject_id=item.item_id
			 AND published.event_type='conversation_item.published'
			 AND published.event_seq<=@through_event_seq
			WHERE item.conversation_id=@conversation_id
			  -- A Turn that ended before any model call answered it contributes nothing, as in every other
			  -- history read. A message shared by a failed Turn and its successful retry stays.
			  AND (item.producer_turn_id IS NULL OR item.producer_turn_id=@through_turn_id
			    OR EXISTS (SELECT 1 FROM turns producer WHERE producer.turn_id=item.producer_turn_id
			      AND (${turnKeepsHistorySql("producer")} OR (item.item_id=producer.input_item_id AND ${nodeInterruptedTaskFrameSql("producer", "node_interrupt_current")}))))
			  AND (item.producer_turn_id IS NOT NULL
			    OR NOT EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id)
			    OR EXISTS (SELECT 1 FROM turns used WHERE used.input_item_id=item.item_id
			      AND (used.turn_id=@through_turn_id OR ${turnKeepsHistorySql("used")} OR ${nodeInterruptedTaskFrameSql("used", "node_interrupt_current")})))
			ORDER BY published.event_seq, item.item_id
    `)
		.all({
			conversation_id: input.parent_conversation_id,
			through_event_seq: input.through_event_seq,
			through_turn_id: input.through_turn_id,
		}) as CaptainContextItemSqlRow[];

	return rows.flatMap((row) => {
		const role = selectedRole(row);
		const text = materializeSelectedItemText(tx, row);
		if (!role || !row.turn_id || text === undefined) return [];
		const toolId = row.tool_id ?? undefined;
		if (toolId?.startsWith("tool:graph.") || containsGraphAuthoringAuthority(text)) return [];
		return [
			{
				event_seq: row.event_seq,
				turn_id: row.turn_id,
				role,
				text,
				...(toolId ? { tool_id: toolId } : {}),
			},
		];
	});
}

function containsGraphAuthoringAuthority(text: string): boolean {
	return /"(?:draft_graph|execution_profile|graph_preview_id|graph_version_id)"\s*:|nimblings\.graph(?:Id|PreviewId)/u.test(text);
}

function materializeSelectedItemText(
	tx: StorageReader,
	item: CaptainContextItemSqlRow,
): string | undefined {
	if (item.text_body !== null) return item.text_body;
	if (item.json_body !== null) return stableJson(JSON.parse(item.json_body));
	if (item.artifact_id !== null) {
		return getArtifactTextSync(tx, item.artifact_id) ?? undefined;
	}
	return undefined;
}

function selectedRole(
	row: CaptainContextItemSqlRow,
): SelectedCaptainContextItem["role"] | undefined {
	if (row.item_kind === "user_input") return "user";
	if (row.item_kind === "assistant_output" || row.item_kind === "tool_call") {
		return "assistant";
	}
	if (row.item_kind === "tool_result" || row.item_kind === "result_handoff") {
		return "tool";
	}
	return undefined;
}

function normalizedSelectedContext(items: SelectedCaptainContextItem[]): string {
	return stableJson({ schema_version: 1, items });
}

type CaptainContextItemSqlRow = {
	item_id: string;
	item_kind: string;
	text_body: string | null;
	json_body: string | null;
	event_seq: number;
	turn_id: string | null;
	tool_id: string | null;
	artifact_id: string | null;
};
