import type { AppServerContext } from "../bootstrap/contextTypes";
import {
	executeCaptainGraphInspect,
	executeCaptainGraphList,
} from "../captain/captainGraphReads";
import {
	asObject,
	IntrospectionReadError,
} from "../../introspection";
import { readContent, introspectionGraphView } from "../../introspection";
import { exportGraphSource, GRAPH_SOURCE_FORMAT, graphPreviewIdForSnapshot, graphSnapshotIdForPreview } from "../../graph";
import type { AuthoredGraphRevision } from "../../graph";
import { parseGraphSnapshot, readGraphSnapshotSync } from "../../storage";
import { boundedList, buildIntrospectionResult } from "../../introspection";
import type { IntrospectionRequest } from "../../introspection";

export async function readIntrospectionGraph(
	context: AppServerContext,
	request: IntrospectionRequest,
) {
	if (request.view === "list")
		return executeCaptainGraphList(context, 0, {
			name: request.name as string | undefined,
			project: (rows, snapshot) =>
				buildIntrospectionResult(
					"graph",
					"list",
					boundedList(rows, { total: rows.length, defer:Boolean(request.grep) }),
					snapshot,
					request,
				),
		});
	return executeCaptainGraphInspect(
		context,
		{
			graph_id: request.graph_id,
			...(request.graph_preview_id
				? { graph_preview_id: request.graph_preview_id }
				: {}),
			...(request.graph_version_id
				? { graph_version_id: request.graph_version_id }
				: {}),
		},
		(raw) => {
			const selected = asObject(
				raw.selected_kind === "preview"
					? raw.selected_preview
					: raw.selected_version,
			);
			const program = selected.draft_graph ?? selected.graph;
			if (!program)
				throw new IntrospectionReadError(
					"introspection_graph_revision_missing",
					"No readable revision exists for this Graph.",
				);
			const identity = {
				graph_id: raw.graph_id!,
				name: selected.name ?? "Graph",
				revision: selected.revision_ordinal ?? 1,
				status: raw.status!,
				...(request.include_hashes && selected.preview_hash
					? { preview_hash: selected.preview_hash }
					: {}),
				...(raw.selected_kind === "preview"
					? { graph_preview_id: selected.graph_preview_id! }
					: { graph_version_id: selected.graph_version_id! }),
			};
			if (request.view === "source") {
				// A revision saved from source text shows that text; an older one is written in the source format. A
				// selected version is read from its own Snapshot, which keeps the source and the authored draft.
				const snapshot = raw.selected_kind === "version" && typeof raw.selected_version_id === "string"
					? readGraphSnapshotSync(context.db, raw.selected_version_id)?.document : undefined;
				const authored = snapshot?.authoring;
				const saved = typeof selected.source_text === "string" ? selected.source_text : authored?.source?.text;
				const draft = selected.draft_graph ?? authored?.draft_graph;
				const exported = saved === undefined && draft
					? exportGraphSource({ name: selected.name, execution_profile: selected.execution_profile, draft_graph: draft } as unknown as AuthoredGraphRevision)
					: undefined;
				if (saved === undefined && !exported?.ok)
					throw new IntrospectionReadError("introspection_graph_source_unavailable",
						`This revision cannot be written in the Graph source format${exported && !exported.ok ? ` (${exported.reason})` : ""}; read view program instead.`);
				const text = saved ?? (exported as { ok: true; text: string }).text;
				return buildIntrospectionResult("graph", request.view,
					{ ...identity, source_format: GRAPH_SOURCE_FORMAT, ...(saved === undefined ? { written_from_revision: true } : {}), source: readContent(text, request.read) },
					Number(raw.snapshot_event_seq), request);
			}
			const viewData = introspectionGraphView(identity, program, request);
			const selectedSnapshotId =
				raw.selected_kind === "version" && typeof raw.selected_version_id === "string"
					? raw.selected_version_id
					: typeof selected.graph_preview_id === "string"
						? graphSnapshotIdForPreview(selected.graph_preview_id)
						: undefined;
			const enriched =
				request.view === "summary" || request.view === "structure"
					? enrichWithSubgraphReferences(
							context,
							String(raw.graph_id),
							selectedSnapshotId,
							viewData,
						)
					: viewData;
			return buildIntrospectionResult(
				"graph",
				request.view,
				enriched,
				Number(raw.snapshot_event_seq),
				request,
			);
		},
	);
}

function enrichWithSubgraphReferences(
	context: AppServerContext,
	graphId: string,
	snapshotId: string | undefined,
	viewData: import("../../core").JsonValue,
): import("../../core").JsonValue {
	if (!viewData || typeof viewData !== "object" || Array.isArray(viewData)) return viewData;
	const snapshot = snapshotId ? readGraphSnapshotSync(context.db, snapshotId)?.document : undefined;
	const latestSnapshotForGraph = (targetGraphId: string): string | undefined => {
		const row = context.db.sqlite.prepare(
			`SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=? ORDER BY revision_no DESC LIMIT 1`,
		).get(targetGraphId) as { graph_snapshot_id: string } | undefined;
		return row?.graph_snapshot_id;
	};
	const subgraphCalls = snapshot?.graph.subgraph_calls?.map((call) => {
		const target = context.db.sqlite.prepare(
			`SELECT graph_id, selected_snapshot_id FROM graphs WHERE graph_id=?`,
		).get(call.target_graph_id) as { graph_id: string; selected_snapshot_id: string | null } | undefined;
		const latestSnapshotId = latestSnapshotForGraph(call.target_graph_id) ?? target?.selected_snapshot_id ?? undefined;
		const latestPreviewId = latestSnapshotId ? graphPreviewIdForSnapshot(latestSnapshotId) : undefined;
		const deleted = !target && !latestSnapshotId;
		const outdated = !deleted && Boolean(latestSnapshotId && latestSnapshotId !== call.target_snapshot_id);
		return {
			...call,
			outdated,
			...(deleted ? { source_graph_deleted: true } : {}),
			...(outdated && latestSnapshotId ? { latest_snapshot_id: latestSnapshotId, latest_preview_id: latestPreviewId! } : {}),
		};
	});
	// Reverse references: which other active Graphs' latest snapshots call this Graph.
	const otherGraphs = context.db.sqlite.prepare(`
		SELECT g.graph_id, s.graph_snapshot_id, s.graph_json
		FROM graphs g
		JOIN graph_snapshots s ON s.graph_snapshot_id = (
			SELECT s2.graph_snapshot_id FROM graph_snapshots s2
			WHERE s2.graph_id = g.graph_id
			ORDER BY s2.revision_no DESC LIMIT 1
		)
		WHERE g.graph_id <> ?
	`).all(graphId) as Array<{ graph_id: string; graph_snapshot_id: string; graph_json: string }>;
	const thisLatestSnapshotId = latestSnapshotForGraph(graphId);
	const referencedBy: Array<{
		caller_graph_id: string;
		caller_graph_name: string;
		call_site_id: string;
		target_preview_id: string;
		outdated: boolean;
	}> = [];
	for (const row of otherGraphs) {
		try {
			const parsed = parseGraphSnapshot(JSON.parse(row.graph_json));
			for (const call of parsed.graph.subgraph_calls ?? []) {
				if (call.target_graph_id !== graphId) continue;
				referencedBy.push({
					caller_graph_id: row.graph_id,
					caller_graph_name: parsed.name,
					call_site_id: call.call_site_id,
					target_preview_id: call.target_preview_id,
					outdated: Boolean(thisLatestSnapshotId && thisLatestSnapshotId !== call.target_snapshot_id),
				});
			}
		} catch {
			// Skip unreadable snapshots.
		}
	}
	return {
		...viewData,
		...(subgraphCalls?.length ? { subgraph_calls: subgraphCalls } : {}),
		...(referencedBy.length ? { referenced_by: referencedBy } : {}),
	};
}
