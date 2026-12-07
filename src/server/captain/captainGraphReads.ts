import { isJsonObject, asJsonObject, utf8PrefixWithinByteLimit, type JsonValue } from "../../core";
import type { GraphDiagnostic } from "../../graph";
import type { ToolResult } from "../../tools";
import { GraphReadOptionsSchema, parseGraphSnapshotDocumentStrict, inspectGraphView, graphObject, type GraphSnapshotDocument, type GraphReadOptions } from "../../graph";
import { CAPTAIN_GRAPH_NOT_FOUND_MESSAGE, GRAPH_PROGRAM_PAGE_GUIDANCE, GRAPH_PROGRAM_READ_GUIDANCE } from "../../prompts";
import { getGraphPreviewStore } from "../readModel/sharedReadHelpers";
import type { AppServerContext, GraphPreviewRecord } from "../bootstrap/contextTypes";

export async function executeCaptainGraphList(
	context: AppServerContext,
	offset = 0,
	behavioral?: { name?: string; project: (rows: JsonValue[], snapshot: number) => ToolResult },
): Promise<ToolResult> {
	const facts = context.db.transaction((tx) => {
		const rows = tx.sqlite
			.prepare(`
				SELECT graph.graph_id, graph.selected_snapshot_id,
				  graph.created_at, graph.updated_at, snapshot.revision_no,
				  snapshot.graph_json,
				  (SELECT MIN(created.event_seq) FROM events created
				   WHERE created.subject_kind='graph' AND created.subject_id=graph.graph_id
				     AND created.event_type='graph.created') AS created_event_seq
				FROM graphs graph
				JOIN graph_snapshots snapshot
				  ON snapshot.graph_id=graph.graph_id
				 AND snapshot.graph_snapshot_id=graph.selected_snapshot_id
				ORDER BY graph.created_at, graph.graph_id
			`)
			.all() as Array<{
			graph_id: string;
			selected_snapshot_id: string;
			created_at: string;
			updated_at: string;
			revision_no: number;
			graph_json: string;
			created_event_seq: number | null;
		}>;
		const graphs = rows.map((row) => ({
			...row,
			document: parseCaptainGraphSnapshotDocument(row),
		}));
		const snapshotEventSeq = (
			tx.sqlite
				.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
				.get() as { event_seq: number }
		).event_seq;
		return { graphs, snapshotEventSeq };
	});
	const summaries = new Map<string, GraphListSummary>(
		facts.graphs.map((graph) => [
			graph.graph_id,
			{
				graph_id: graph.graph_id,
				status: "confirmed",
				selected_snapshot_id: graph.selected_snapshot_id,
				revision_ordinal: graph.revision_no,
				name: graph.document.name,
				node_count: graph.document.graph.nodes.length,
				edge_count: graph.document.graph.edges.length,
				program_bytes: Buffer.byteLength(JSON.stringify(graph.document.graph)),
				execution_profile: graph.document.execution_profile,
				created_at: graph.created_at,
				updated_at: graph.updated_at,
			},
		]),
	);
	const previews = await getGraphPreviewStore(context).listBySession(
		context.sessionId,
	);
	const unconfirmedSnapshots = new Set(
		previews.filter((preview) => !preview.confirmed_graph_version_id)
			.map((preview) => preview.graph_snapshot_id),
	);
	for (const summary of summaries.values()) {
		if (summary.selected_snapshot_id && unconfirmedSnapshots.has(summary.selected_snapshot_id)) {
			summary.selected_snapshot_id = null;
		}
	}
	for (const preview of previews.sort(comparePreviews)) {
		if (preview.session_id !== context.sessionId) continue;
		const existing = summaries.get(preview.graph_id);
		summaries.set(preview.graph_id, {
			graph_id: preview.graph_id,
			status: preview.confirmed_graph_version_id ? "confirmed" : "unconfirmed",
			selected_snapshot_id: existing?.selected_snapshot_id ?? null,
			latest_preview_id: preview.graph_preview_id,
			preview_hash: preview.preview_hash,
			revision_ordinal: preview.revision_ordinal,
			name: preview.name,
			node_count: preview.draft_graph.nodes.length,
			edge_count: preview.draft_graph.edges.length,
			program_bytes: Buffer.byteLength(JSON.stringify(preview.draft_graph)),
			execution_profile: preview.execution_profile,
			created_at: existing?.created_at ?? preview.created_at,
			updated_at:
				existing && existing.updated_at > preview.created_at
					? existing.updated_at
					: preview.created_at,
		});
	}
	const admissionByGraph = new Map(facts.graphs.map(graph => [graph.graph_id, graph.created_event_seq]));
	const ordered = [...summaries.values()].sort(
		(left, right) =>
			left.created_at.localeCompare(right.created_at) ||
			(admissionByGraph.get(left.graph_id) ?? Number.MAX_SAFE_INTEGER) -
				(admissionByGraph.get(right.graph_id) ?? Number.MAX_SAFE_INTEGER) ||
			left.graph_id.localeCompare(right.graph_id),
	);
	if (behavioral) return behavioral.project(ordered.filter(row => !behavioral.name || row.name.includes(behavioral.name)).map(row => ({ graph_id: row.graph_id, name: row.name, revision: row.revision_ordinal, status: row.status, node_count: row.node_count, edge_count: row.edge_count, program_bytes: row.program_bytes })), facts.snapshotEventSeq);
	const visibleGraphs = ordered.slice(offset, offset + 50).map(graph => ({ graph_id: graph.graph_id, name: graph.name,
		revision: graph.revision_ordinal, status: graph.status, node_count: graph.node_count, edge_count: graph.edge_count,
		program_bytes: graph.program_bytes }));
	while (visibleGraphs.length > 1 && Buffer.byteLength(JSON.stringify(visibleGraphs)) > 10 * 1024) visibleGraphs.pop();
	const structured = asJsonValue({
		view: "list",
		total_count: ordered.length,
		graph_summaries: visibleGraphs,
		truncated: ordered.length > offset + visibleGraphs.length,
		...(ordered.length > offset + visibleGraphs.length ? { next_read: { view: "list", list_offset: offset + visibleGraphs.length } } : {}),
	});
	return {
		ok: true,
		summary: "Listed Session Graphs.",
		modelText: JSON.stringify(structured),
		structured,
	};
}

export async function executeCaptainGraphInspect(
	context: AppServerContext,
	rawInput: unknown,
	project?: (raw: Record<string, JsonValue>) => ToolResult,
): Promise<ToolResult> {
	if (!isJsonObject(rawInput)) {
		return captainGraphInputFailure(
			"captain_graph_inspect_invalid",
			"Graph inspect input must be an exact object.",
		);
	}
	const keys = Object.keys(rawInput).sort();
	if (rawInput.view === "list") {
		if (keys.some(key => key !== "view" && key !== "list_offset") || (rawInput.list_offset !== undefined && (!Number.isSafeInteger(rawInput.list_offset) || Number(rawInput.list_offset) < 0))) return captainGraphInputFailure("captain_graph_inspect_invalid", "list view accepts only view and non-negative list_offset.");
		return executeCaptainGraphList(context, Number(rawInput.list_offset ?? 0));
	}
	const viewFields = ["view", "node_ids", "fields", "include_hashes", "node_offset", "edge_offset", "content_offset"];
	const viewInput = Object.fromEntries(Object.entries(rawInput).filter(([key]) => viewFields.includes(key)));
	const legacyProgram = rawInput.view === "program" || rawInput.program_offset !== undefined;
	const parsedView = GraphReadOptionsSchema.safeParse(legacyProgram ? {} : viewInput);
	if (!parsedView.success || (legacyProgram && (Object.keys(viewInput).some(key => key !== "view" && key !== "include_hashes") || (rawInput.view !== undefined && rawInput.view !== "program") || (rawInput.include_hashes !== undefined && typeof rawInput.include_hashes !== "boolean")))) return captainGraphInputFailure("captain_graph_inspect_invalid", parsedView.success ? "program view accepts revision selectors, program_offset and include_hashes." : parsedView.error.issues.map(issue => issue.message).join(" "));
	if (
		typeof rawInput.graph_id !== "string" ||
		!rawInput.graph_id ||
		keys.some(
			(key) =>
				key !== "graph_id" &&
				key !== "graph_preview_id" &&
				key !== "graph_version_id" && key !== "program_offset" && !viewFields.includes(key),
		) ||
		(rawInput.graph_preview_id !== undefined &&
			(typeof rawInput.graph_preview_id !== "string" ||
				!rawInput.graph_preview_id)) ||
		(rawInput.graph_version_id !== undefined &&
			(typeof rawInput.graph_version_id !== "string" ||
				!rawInput.graph_version_id)) ||
		(rawInput.graph_preview_id !== undefined &&
			rawInput.graph_version_id !== undefined) ||
		(rawInput.program_offset !== undefined &&
			(!Number.isSafeInteger(rawInput.program_offset) || Number(rawInput.program_offset) < 0 ||
				(rawInput.graph_preview_id === undefined && rawInput.graph_version_id === undefined)))
	) {
		return captainGraphInputFailure(
			"captain_graph_inspect_invalid",
			"Graph inspect requires graph_id and at most one exact Preview or Version id. program_offset must be a non-negative integer copied from next_read and requires an exact graph_preview_id or graph_version_id.",
		);
	}
	const graphId = rawInput.graph_id as string;
	const previewStore = getGraphPreviewStore(context);
	const previewRevisions = (await previewStore.listByGraph(graphId))
		.filter(
			(record) =>
				record.session_id === context.sessionId && record.graph_id === graphId,
		)
		.sort(comparePreviews);
	const foundPreview = rawInput.graph_preview_id
		? await previewStore.read(rawInput.graph_preview_id as string)
		: rawInput.graph_version_id
			? null
			: previewRevisions.at(-1);
	const preview =
		foundPreview?.session_id === context.sessionId ? foundPreview : undefined;
	const facts = context.db.transaction((tx) => {
		const graph = tx.sqlite
			.prepare(
				"SELECT graph_id, selected_snapshot_id, created_at, updated_at FROM graphs WHERE graph_id=?",
			)
			.get(graphId) as
			| {
					graph_id: string;
					selected_snapshot_id: string;
					created_at: string;
					updated_at: string;
			  }
			| undefined;
		const selectedSnapshotId =
			(rawInput.graph_version_id as string | undefined) ??
			graph?.selected_snapshot_id;
		const snapshotRow = selectedSnapshotId
			? (tx.sqlite
					.prepare(
						"SELECT graph_snapshot_id, graph_id, revision_no, graph_json, created_at FROM graph_snapshots WHERE graph_snapshot_id=?",
					)
					.get(selectedSnapshotId) as
					| {
							graph_snapshot_id: string;
							graph_id: string;
							revision_no: number;
							graph_json: string;
							created_at: string;
					  }
					| undefined)
			: undefined;
		const revisionRows = tx.sqlite
			.prepare(
				"SELECT graph_snapshot_id, revision_no, graph_json, created_at FROM graph_snapshots WHERE graph_id=? ORDER BY revision_no",
			)
			.all(graphId) as Array<{
			graph_snapshot_id: string;
			revision_no: number;
			graph_json: string;
			created_at: string;
		}>;
		const snapshot = snapshotRow
			? {
					...snapshotRow,
					document: parseCaptainGraphSnapshotDocument(snapshotRow),
				}
			: undefined;
		const revisions = revisionRows.map((row) => ({
			...row,
			document: parseCaptainGraphSnapshotDocument(row),
		}));
		const snapshotEventSeq = (
			tx.sqlite
				.prepare("SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events")
				.get() as { event_seq: number }
		).event_seq;
		return { graph, snapshot, revisions, snapshotEventSeq };
	});
	if (!facts.graph && !preview && previewRevisions.length === 0) {
		return captainGraphInputFailure(
			"captain_graph_not_found",
			CAPTAIN_GRAPH_NOT_FOUND_MESSAGE(graphId),
		);
	}
	if (
		(preview && preview.graph_id !== graphId) ||
		(rawInput.graph_preview_id && !preview) ||
		(rawInput.graph_version_id && facts.snapshot?.graph_id !== graphId)
	) {
		return captainGraphInputFailure(
			"captain_graph_revision_not_found",
			"The selected revision does not belong to the explicit Graph.",
		);
	}
	const previewSnapshotIds = new Set(
		previewRevisions.map((revision) => revision.graph_snapshot_id),
	);
	const selectedSnapshot = !rawInput.graph_version_id && previewRevisions.some(
		(revision) => revision.graph_snapshot_id === facts.snapshot?.graph_snapshot_id &&
			!revision.confirmed_graph_version_id,
	) ? undefined : facts.snapshot;
	const snapshotOnlyRevisions = facts.revisions.filter(
		(revision) => !previewSnapshotIds.has(revision.graph_snapshot_id),
	);
	const totalRevisionCount = snapshotOnlyRevisions.length + previewRevisions.length;
	const recentRevisions = [
		...snapshotOnlyRevisions.map((revision) => ({
			kind: "snapshot",
			graph_snapshot_id: revision.graph_snapshot_id,
			revision_ordinal: revision.revision_no,
			name: revision.document.name,
			execution_profile: revision.document.execution_profile,
			created_at: revision.created_at,
		})),
		...previewRevisions.map(captainGraphInspectRevisionSummary),
	]
		.sort(
			(left, right) =>
				left.created_at.localeCompare(right.created_at) ||
				left.kind.localeCompare(right.kind) ||
				left.revision_ordinal - right.revision_ordinal,
		)
		.slice(-24);
	const selectedKind = rawInput.graph_version_id
		? "version"
		: preview
			? "preview"
			: selectedSnapshot
				? "version"
				: "none";
	const structured = asJsonValue({
		graph: {
			...(facts.graph ?? { graph_id: graphId }),
			...(facts.graph && !selectedSnapshot ? { selected_snapshot_id: null } : {}),
			...(previewRevisions.length
				? { latest_preview_id: previewRevisions.at(-1)?.graph_preview_id }
				: {}),
		},
		graph_id: graphId,
		status:
			preview && !preview.confirmed_graph_version_id
				? "unconfirmed"
				: "confirmed",
		selected_kind: selectedKind,
		selected_preview_id: preview?.graph_preview_id ?? null,
		selected_version_id: selectedSnapshot?.graph_snapshot_id ?? null,
		selected_snapshot_id: selectedSnapshot?.graph_snapshot_id ?? null,
		selected_preview: preview,
		selected_version: selectedSnapshot
			? {
					graph_version_id: selectedSnapshot.graph_snapshot_id,
					graph_id: selectedSnapshot.graph_id,
					revision_ordinal: selectedSnapshot.revision_no,
					name: selectedSnapshot.document.name,
					execution_profile: selectedSnapshot.document.execution_profile,
					graph: selectedSnapshot.document.graph,
					created_at: selectedSnapshot.created_at,
				}
			: null,
		recent_revisions: recentRevisions,
		total_revision_count: totalRevisionCount,
		truncated: totalRevisionCount > recentRevisions.length,
		snapshot_event_seq: facts.snapshotEventSeq,
	});
	if (project) return project(structured as Record<string, JsonValue>);
	return legacyProgram ? graphProgramReadResult(structured as Record<string, JsonValue>, rawInput.program_offset as number | undefined, rawInput.include_hashes === true)
		: graphIntrospectionReadResult(structured as Record<string, JsonValue>, parsedView.data);
}

type GraphListSummary = {
	node_count: number;
	edge_count: number;
	program_bytes: number;
	graph_id: string;
	status: "confirmed" | "unconfirmed";
	selected_snapshot_id: string | null;
	latest_preview_id?: string;
	preview_hash?: string;
	revision_ordinal: number;
	name: string;
	execution_profile: GraphPreviewRecord["execution_profile"];
	created_at: string;
	updated_at: string;
};

function comparePreviews(
	left: GraphPreviewRecord,
	right: GraphPreviewRecord,
): number {
	return (
		left.revision_ordinal - right.revision_ordinal ||
		left.graph_preview_id.localeCompare(right.graph_preview_id)
	);
}

function asJsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function captainGraphInputFailure(
	code: string,
	message: string,
	diagnostics?: readonly GraphDiagnostic[],
	repair?: JsonValue,
): ToolResult {
	const structured: JsonValue = {
		kind: "graph.input_failed",
		diagnostics: diagnostics ? asJsonValue(diagnostics) : [{ code, path: "$", message }],
		...(repair !== undefined ? { repair } : {}),
	};
	return {
		ok: false,
		summary: message,
		modelText: JSON.stringify(structured, null, 2),
		structured,
		error: { code, message, retryable: true, detail_json: structured },
	};
}

export function parseCaptainGraphSnapshotDocument(input: {
	graph_json: string;
}): GraphSnapshotDocument {
	let value: unknown;
	try {
		value = JSON.parse(input.graph_json);
	} catch {
		throw new Error("stored_graph_snapshot_json_invalid");
	}
	const parsed = parseGraphSnapshotDocumentStrict(value);
	if (!parsed.ok) throw new Error("stored_graph_snapshot_shape_invalid");
	return parsed.value;
}

export function captainGraphInspectRevisionSummary(preview: GraphPreviewRecord) {
	return {
		kind: "preview",
		graph_id: preview.graph_id,
		graph_preview_id: preview.graph_preview_id,
		preview_hash: preview.preview_hash,
		revision_ordinal: preview.revision_ordinal,
		graph_hash: preview.graph_hash,
		name: preview.name,
		execution_profile: preview.execution_profile,
		parent_preview_id: preview.parent_preview_id,
		parent_preview_hash: preview.parent_preview_hash,
		restored_from_preview_id: preview.restored_from_preview_id,
		restored_from_preview_hash: preview.restored_from_preview_hash,
		eligible_for_confirmation: preview.eligible_for_confirmation,
		confirmed_graph_version_id: preview.confirmed_graph_version_id,
		created_at: preview.created_at,
	};
}

export function graphIntrospectionReadResult(
	structured: Record<string, JsonValue>,
	options: GraphReadOptions,
): ToolResult {
	const selected = graphObject(
		structured.selected_kind === "preview"
			? structured.selected_preview
			: structured.selected_version,
	);
	const program = selected.draft_graph ?? selected.graph;
	if (!program)
		return {
			ok: false,
			summary: "No Graph revision is available.",
			error: {
				code: "captain_graph_revision_missing",
				message: "Read the Graph list and choose an available revision.",
				retryable: false,
			},
		};
	try {
		const identity = {
			graph_id: structured.graph_id!,
			name: selected.name ?? "Graph",
			revision: selected.revision_ordinal ?? 1,
			...(structured.selected_kind === "preview"
				? { graph_preview_id: selected.graph_preview_id! }
				: { graph_version_id: selected.graph_version_id! }),
		};
		const value = inspectGraphView({
			identity,
			program,
			options,
			metadata: {
				status: structured.status!,
				execution_profile: selected.execution_profile ?? null,
				total_revision_count: structured.total_revision_count ?? 1,
			},
			hashes: {
				...(selected.preview_hash
					? { preview_hash: selected.preview_hash }
					: {}),
				...(selected.graph_hash ? { graph_hash: selected.graph_hash } : {}),
			},
		});
		return {
			ok: true,
			summary: `Read Graph ${String(identity.name)} ${options.view ?? "structure"}.`,
			structured: value,
			modelText: JSON.stringify(value),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			summary: message,
			error: { code: "captain_graph_view_invalid", message, retryable: false },
		};
	}
}

/** Pages use an immutable revision and returned string offsets, never the current selection. */
export function graphProgramReadResult(
	structured: Record<string, JsonValue>,
	offset?: number,
	includeHashes = false,
): ToolResult {
	const selected = asJsonObject(
		structured.selected_kind === "preview"
			? structured.selected_preview
			: structured.selected_version,
	);
	const program = selected?.draft_graph ?? selected?.graph;
	if (!selected || !program)
		return {
			ok: true,
			summary: "Inspected the selected Graph revision authority.",
			structured,
			modelText: JSON.stringify(structured),
		};
	const selector: Record<string, JsonValue> = {
		graph_id: structured.graph_id!,
		...(structured.selected_kind === "preview"
			? { graph_preview_id: selected.graph_preview_id! }
			: { graph_version_id: selected.graph_version_id! }),
	};
	const firstRead = { ...selector, program_offset: 0 };
	if (offset === undefined) {
		// Explicit program export contains one authored program, never a database row.
		const coordinates = Object.fromEntries(
			[
				"graph_id",
				"graph_preview_id",
				"graph_version_id",
				"name",
				"execution_profile",
				"revision_ordinal",
				"parent_preview_id",
				...(includeHashes ? ["preview_hash"] : []),
			]
				.filter((key) => selected[key] !== undefined)
				.map((key) => [key, selected[key]]),
		);
		const evidence: Record<string, JsonValue> = {
			view: "program",
			program_read: {
				guidance: GRAPH_PROGRAM_READ_GUIDANCE,
				next_read: firstRead,
			},
		};
		for (const key of [
			"graph_id",
			"selected_kind",
			"status",
			"selected_preview_id",
			"selected_version_id",
			"selected_snapshot_id",
			"total_revision_count",
			"truncated",
		])
			if (structured[key] !== undefined) evidence[key] = structured[key]!;
		if (Array.isArray(structured.recent_revisions))
			evidence.recent_revisions = structured.recent_revisions.map((item) => {
				const row = graphObject(item);
				return Object.fromEntries(
					[
						"kind",
						"graph_preview_id",
						"graph_snapshot_id",
						"confirmed_graph_version_id",
						"revision_ordinal",
						"name",
					]
						.filter((key) => row[key] !== undefined)
						.map((key) => [key, row[key]!]),
				);
			});
		if (structured.selected_kind === "preview") {
			evidence.selected_preview = { ...coordinates, draft_graph: program };
			evidence.selected_version = null;
		} else evidence.selected_version = { ...coordinates, graph: program };
		return {
			ok: true,
			summary: "Exported the selected Graph program.",
			structured: evidence,
			modelText: JSON.stringify(evidence),
		};
	}
	const text = JSON.stringify(program);
	if (
		offset >= text.length ||
		(offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? ""))
	) {
		return {
			ok: false,
			summary:
				"Invalid Graph program offset. Use an exact program_offset returned by next_read, beginning at 0.",
			error: {
				code: "captain_graph_program_offset_invalid",
				message:
					"Use program_read.next_read or the preceding program_page.next_read without changing its offset.",
				retryable: false,
			},
		};
	}
	const body = utf8PrefixWithinByteLimit(text.slice(offset), 12 * 1024).text;
	const end = offset + body.length;
	const metadata: Record<string, JsonValue> = {
		graph_id: structured.graph_id!,
		selected_kind: structured.selected_kind!,
		...selector,
		name: selected.name ?? "Graph",
		...(includeHashes && typeof selected.preview_hash === "string"
			? { preview_hash: selected.preview_hash }
			: {}),
		program_page: {
			offset_chars: offset,
			end_chars: end,
			total_chars: text.length,
			...(end < text.length
				? { next_read: { ...selector, program_offset: end } }
				: {}),
			guidance: GRAPH_PROGRAM_PAGE_GUIDANCE,
		},
		truncated: end < text.length,
	};
	return {
		ok: true,
		summary: `Graph program characters ${offset}-${end} of ${text.length}.`,
		structured: metadata,
		modelText: body,
	};
}
