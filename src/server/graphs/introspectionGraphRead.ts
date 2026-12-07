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
import { exportGraphSource, GRAPH_SOURCE_FORMAT } from "../../graph";
import type { AuthoredGraphRevision } from "../../graph";
import { readGraphSnapshotSync } from "../../storage";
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
			return buildIntrospectionResult(
				"graph",
				request.view,
				introspectionGraphView(identity, program, request),
				Number(raw.snapshot_event_seq),
				request,
			);
		},
	);
}
