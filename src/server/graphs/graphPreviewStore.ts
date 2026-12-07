import type { GraphPreviewRecord, GraphPreviewStore } from "../bootstrap/contextTypes";
import {
	graphRevisionIdentitySha256,
	deriveGraphPreviewId,
	hashGraphPayload,
	type GraphSnapshotDocument,
} from "../../graph";
import { GRAPH_SOURCE_FORMAT, graphSnapshotIdForPreview } from "../../graph";
import {
	listGraphSnapshotsSync,
	publishGraphAuthoringSnapshot,
	readGraphSnapshotSync,
	type GraphSnapshotRecord,
	type SessionDbHandle,
	type StorageReader,
} from "../../storage";

/** Preview is a projection of the accepted immutable Snapshot, never another authority. */
export function createDurableGraphPreviewStore(
	db: SessionDbHandle,
): GraphPreviewStore {
	const read = (previewId: string) => {
		const snapshot = readGraphSnapshotSync(db, graphSnapshotIdForPreview(previewId));
		return snapshot ? snapshotPreview(db, snapshot) : null;
	};
	const listByGraph = (graphId: string) =>
		listGraphSnapshotsSync(db, graphId)
			.map((snapshot) => snapshotPreview(db, snapshot))
			.filter((preview): preview is GraphPreviewRecord => preview !== null);
	return {
		read,
		readLatestByGraph: (graphId) => listByGraph(graphId).at(-1) ?? null,
		listByGraph,
		listBySession(sessionId) {
			if (sessionId !== db.session.session_id) return [];
			const graphs = db.sqlite
				.prepare("SELECT graph_id FROM graphs ORDER BY created_at, graph_id")
				.all() as Array<{ graph_id: string }>;
			return graphs.flatMap((graph) => listByGraph(graph.graph_id));
		},
		write(record) {
			if (record.session_id !== db.session.session_id)
				throw new Error("Graph revision belongs to another Session.");
			if (
				!record.eligible_for_confirmation ||
				record.diagnostics.some((item) => item.severity === "error") ||
				Object.keys(record.ai_node_context_origins).length > 0
			) {
				throw new Error(
					"Only a validated fresh-context Graph revision can be saved.",
				);
			}
			publishGraphAuthoringSnapshot(db, {
				graph_id: record.graph_id,
				graph_snapshot_id: record.graph_snapshot_id,
				revision_no: record.revision_ordinal,
				document: graphSnapshotDocumentForPreview(record),
				created_at: record.created_at,
			});
		},
		markConfirmed(previewId, graphVersionId) {
			const preview = read(previewId);
			if (!preview || preview.confirmed_graph_version_id !== graphVersionId) {
				throw new Error(
					"Graph confirmation is missing its committed Snapshot selection.",
				);
			}
		},
	};
}

export function graphSnapshotDocumentForPreview(
	preview: GraphPreviewRecord,
): GraphSnapshotDocument {
	return {
		name: preview.name,
		execution_profile: preview.execution_profile,
		graph: preview.graph_payload,
		authoring: {
			draft_graph: preview.draft_graph,
			requester: preview.requester,
			created_by_actor_id: preview.created_by_actor_id,
			...(preview.created_by_model_call_id
				? { created_by_model_call_id: preview.created_by_model_call_id }
				: {}),
			...(preview.parent_preview_id
				? { parent_snapshot_id: graphSnapshotIdForPreview(preview.parent_preview_id) }
				: {}),
			...(preview.restored_from_preview_id
				? {
						restored_from_snapshot_id: graphSnapshotIdForPreview(preview.restored_from_preview_id),
					}
				: {}),
			...(preview.source_text !== undefined
				? { source: { format: GRAPH_SOURCE_FORMAT, text: preview.source_text, ...(preview.template_snapshots ? { templates: preview.template_snapshots } : {}) } }
				: {}),
		},
	};
}

function snapshotPreview(
	db: StorageReader,
	snapshot: GraphSnapshotRecord,
): GraphPreviewRecord | null {
	const source = snapshot.document.authoring;
	if (!source) return null;
	const identity = snapshotPreviewIdentity(snapshot);
	const parent = source.parent_snapshot_id
		? readGraphSnapshotSync(db, source.parent_snapshot_id)
		: null;
	const restored = source.restored_from_snapshot_id
		? readGraphSnapshotSync(db, source.restored_from_snapshot_id)
		: null;
	const parentIdentity = parent ? snapshotPreviewIdentity(parent) : undefined;
	const restoredIdentity = restored
		? snapshotPreviewIdentity(restored)
		: undefined;
	const confirmed = db.sqlite
		.prepare(`SELECT 1 FROM events WHERE event_type='graph.snapshot_selected'
		AND subject_kind='graph' AND subject_id=? AND json_extract(payload_json, '$.graph_snapshot_id')=? LIMIT 1`)
		.get(snapshot.graph_id, snapshot.graph_snapshot_id);
	const provenance = {
		kind: restored ? "restore" : parent ? "update" : "create",
		initiated_by: source.requester,
		...(parentIdentity
			? {
					parent_preview_id: parentIdentity.id,
					parent_preview_hash: parentIdentity.hash,
				}
			: {}),
		...(restoredIdentity
			? {
					restored_from_preview_id: restoredIdentity.id,
					restored_from_preview_hash: restoredIdentity.hash,
				}
			: {}),
	};
	return {
		session_id: db.session.session_id,
		graph_id: snapshot.graph_id,
		graph_snapshot_id: snapshot.graph_snapshot_id,
		graph_preview_id: identity.id,
		preview_hash: identity.hash,
		revision_ordinal: snapshot.revision_no,
		graph_hash: hashGraphPayload(snapshot.document.graph),
		// Compiler version is deliberately not a durable fact. Do not claim that
		// reopening under a newer binary recompiled an immutable revision.
		name: snapshot.document.name,
		execution_profile: snapshot.document.execution_profile,
		draft_graph: source.draft_graph,
		graph_payload: snapshot.document.graph,
		ai_node_context_origins: {},
		requester: source.requester,
		provenance,
		...(parentIdentity
			? {
					parent_preview_id: parentIdentity.id,
					parent_preview_hash: parentIdentity.hash,
				}
			: {}),
		...(restoredIdentity
			? {
					restored_from_preview_id: restoredIdentity.id,
					restored_from_preview_hash: restoredIdentity.hash,
				}
			: {}),
		diagnostics: [],
		eligible_for_confirmation: true,
		created_by_actor_id: source.created_by_actor_id,
		...(source.created_by_model_call_id
			? { created_by_model_call_id: source.created_by_model_call_id }
			: {}),
		...(source.requester.kind === "captain_tool"
			? {
					created_by_conversation_id: source.requester.captain_conversation_id,
					created_by_turn_id: source.requester.captain_turn_id,
				}
			: {}),
		created_at: snapshot.created_at,
		...(confirmed
			? { confirmed_graph_version_id: snapshot.graph_snapshot_id }
			: {}),
		...(source.source ? { source_text: source.source.text, ...(source.source.templates ? { template_snapshots: source.source.templates } : {}) } : {}),
	};
}

function snapshotPreviewIdentity(snapshot: GraphSnapshotRecord) {
	const source = snapshot.document.authoring;
	if (!source) throw new Error("Graph authoring source is missing.");
	const revision = {
		name: snapshot.document.name,
		execution_profile: snapshot.document.execution_profile,
		draft_graph: source.draft_graph,
		ai_node_context_origins: {},
	};
	const hash = graphRevisionIdentitySha256(revision);
	const id = deriveGraphPreviewId({
		graph_id: snapshot.graph_id,
		revision_ordinal: snapshot.revision_no,
		revision_identity_sha256: hash,
	});
	return { id, hash };
}
